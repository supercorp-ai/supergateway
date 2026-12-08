import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { FileOAuthStorage } from '../src/lib/oauthStorage.js'
import { startOAuthServer, type OAuthServer } from './helpers/oauth-server.js'
import {
  startGuardedMcp,
  type GuardedMcpServer,
} from './helpers/guarded-mcp-server.js'

// A remote server that wants a login, bridged to stdio from a config file:
// the client's request waits for the login a while, then is told where to
// sign in; the bridge keeps going, and once the user has signed in, the
// same client gets on. Device logins, so no browser opens.

interface Setup {
  as: OAuthServer
  mcp: GuardedMcpServer
  dir: string
  tokens: string
}

const setUp = async (t: TestContext): Promise<Setup> => {
  let mcp!: GuardedMcpServer
  const as = await startOAuthServer({
    clients: { gw: '' },
    // The resource is the MCP server, at its own origin.
    prmChange: (prm) => ({ ...prm, resource: mcp.origin }),
  })
  t.after(() => as.close())
  mcp = await startGuardedMcp(
    (token) => token !== undefined && as.valid.has(token),
    () =>
      `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp"`,
  )
  t.after(() => mcp.close())
  const dir = mkdtempSync(join(tmpdir(), 'upstream-auth-e2e-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { as, mcp, dir, tokens: join(dir, 'tokens') }
}

const configFor = (
  setup: Setup,
  type: 'streamableHttp' | 'sse',
  loginWait = 3000,
) => {
  const file = join(setup.dir, `${type}.json`)
  writeFileSync(
    file,
    JSON.stringify({
      tokenDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/${type === 'sse' ? 'sse' : 'mcp'}`,
          type,
          oauth: { clientId: 'gw', loginMethod: 'device', loginWait },
        },
      },
    }),
  )
  return file
}

interface Gateway {
  send(message: object): void
  next(): Promise<Record<string, unknown>>
  exited: Promise<number | null>
  stderr: () => string
}

const gateway = (t: TestContext, config: string): Gateway => {
  const child = spawn(process.execPath, ['dist/index.js', '--config', config], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => {
    if (child.exitCode === null) child.kill()
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return {
    send: (message) =>
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'),
    next: async () => {
      const { value } = await lines.next()
      return JSON.parse(value as string)
    },
    exited: new Promise((resolve) => child.on('exit', resolve)),
    stderr: () => stderr,
  }
}

const initialize = (id: number, capabilities: object = {}) => ({
  id,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities,
    clientInfo: { name: 'client', version: '1' },
  },
})

// Until the user's approval has brought a grant.
const signedIn = async (setup: Setup) => {
  const storage = new FileOAuthStorage(setup.tokens)
  for (let i = 0; i < 500; i++) {
    if ((await storage.list('grant')).length) return
    await delay(20)
  }
  assert.fail('no grant')
}

test('Streamable HTTP: an initialize that needs a login is told where to sign in, and the next one gets on', async (t) => {
  const setup = await setUp(t)
  const gw = gateway(t, configFor(setup, 'streamableHttp'))
  gw.send(initialize(1))
  const denied = await gw.next()
  assert.equal(denied.id, 1)
  const error = denied.error as {
    code: number
    message: string
    data: { supergateway: Record<string, string> }
  }
  assert.equal(error.code, -31401)
  assert.match(
    error.message,
    /^Login required: sign in to .* for remote: open http.*\/activate and enter ABCD-EFGH$/,
  )
  assert.equal(error.data.supergateway.reason, 'loginRequired')
  assert.equal(error.data.supergateway.userCode, 'ABCD-EFGH')
  assert.equal(error.data.supergateway.server, 'remote')
  assert.match(
    gw.stderr(),
    /remote: sign in to .*: open .* and enter ABCD-EFGH/,
  )
  // Still running: the login goes on, and the client can ask again.
  await delay(200)
  setup.as.approveDevices()
  await signedIn(setup)
  gw.send(initialize(2))
  const ready = await gw.next()
  assert.equal(ready.id, 2)
  assert.equal(
    (ready.result as { serverInfo: { name: string } }).serverInfo.name,
    'guarded',
  )
  // The denied initialize is not sent again: the server saw this one only.
  assert.equal(setup.mcp.initializes, 1)
  gw.send({ method: 'notifications/initialized' })
  gw.send({
    id: 3,
    method: 'tools/call',
    params: { name: 'echo', arguments: { text: 'hi' } },
  })
  const called = await gw.next()
  assert.deepEqual(called.result, { content: [{ type: 'text', text: 'hi' }] })
})

test('Streamable HTTP: a client that can show an address is told with MCP’s own error', async (t) => {
  const setup = await setUp(t)
  const gw = gateway(t, configFor(setup, 'streamableHttp'))
  gw.send(initialize(1, { elicitation: { url: {} } }))
  const error = (await gw.next()).error as {
    code: number
    data: { elicitations: { mode: string; url: string }[] }
  }
  assert.equal(error.code, -32042)
  assert.equal(error.data.elicitations[0].mode, 'url')
  assert.match(error.data.elicitations[0].url, /activate\?user_code=ABCD-EFGH$/)
})

test('SSE: a handshake that needs a login answers with where to sign in, then exits; the next start finds the login', async (t) => {
  const setup = await setUp(t)
  // Long enough for the sign-in address, on a slow machine too.
  const first = gateway(t, configFor(setup, 'sse', 3000))
  first.send(initialize(1))
  const error = (await first.next()).error as {
    code: number
    data: { supergateway: Record<string, string> }
  }
  assert.equal(error.code, -31401)
  assert.equal(error.data.supergateway.userCode, 'ABCD-EFGH')
  assert.equal(await first.exited, 1)
  setup.as.approveDevices()
  // The pending device login is resumed by the next start, which waits for
  // its polls longer, on a slow machine too: it answers once signed in.
  const second = gateway(t, configFor(setup, 'sse', 15000))
  second.send(initialize(1))
  const ready = await second.next()
  assert.ok(ready.result, JSON.stringify(ready))
  await signedIn(setup)
  second.send({ method: 'notifications/initialized' })
  second.send({
    id: 2,
    method: 'tools/call',
    params: { name: 'echo', arguments: { text: 'sse' } },
  })
  assert.deepEqual((await second.next()).result, {
    content: [{ type: 'text', text: 'sse' }],
  })
})

test('SSE: a request denied after the handshake is answered, and the bridge stays', async (t) => {
  const setup = await setUp(t)
  // Long enough for the device login's first poll.
  const gw = gateway(t, configFor(setup, 'sse', 15000))
  gw.send(initialize(1))
  // Signed in at the handshake, once the code is shown.
  for (let i = 0; i < 500 && !/enter ABCD-EFGH/.test(gw.stderr()); i++)
    await delay(20)
  setup.as.approveDevices()
  const ready = await gw.next()
  assert.ok(ready.result, JSON.stringify(ready))
  gw.send({ method: 'notifications/initialized' })
  // The server stops taking the token, and refreshing fails for now.
  setup.as.valid.clear()
  setup.as.options.tokenFailures = [
    { status: 500, body: { error: 'server_error' } },
  ]
  gw.send({
    id: 2,
    method: 'tools/call',
    params: { name: 'echo', arguments: { text: 'x' } },
  })
  const denied = (await gw.next()) as {
    id: number
    error: { code: number; data: { supergateway: { reason: string } } }
  }
  assert.equal(denied.id, 2)
  assert.equal(denied.error.code, -31401)
  assert.equal(denied.error.data.supergateway.reason, 'loginFailed')
  const exited = await Promise.race([gw.exited, delay(500, 'running')])
  assert.equal(exited, 'running')
})
