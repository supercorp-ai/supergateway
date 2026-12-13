import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  startSupergateway,
  type SupergatewayLogin,
  type SupergatewayOptions,
  type SupergatewayStatus,
} from 'supergateway'
import { FileOAuthStorage } from '../src/lib/oauthStorage.js'
import { startOAuthServer, type OAuthServer } from './helpers/oauth-server.js'
import {
  startGuardedMcp,
  type GuardedMcpServer,
} from './helpers/guarded-mcp-server.js'
import { initialize, rpc } from './helpers/gateway-process.js'

// A remote server that wants a login, served over HTTP: a client's request
// is answered with where to sign in, as a JSON-RPC error, and its session
// goes on; once someone has signed in, the next request gets on. One login
// for every client, kept in the gateway. Device logins: no browser opens.

const options = { timeout: 60000 }

interface Setup {
  as: OAuthServer
  mcp: GuardedMcpServer
  tokens: string
  logins: SupergatewayLogin[]
  lines: string[]
}

const setUp = async (t: TestContext): Promise<Setup> => {
  let mcp!: GuardedMcpServer
  const as = await startOAuthServer({
    clients: { gw: '' },
    prmChange: (prm) => ({ ...prm, resource: mcp.origin }),
  })
  t.after(() => as.close())
  mcp = await startGuardedMcp(
    (token) => token !== undefined && as.valid.has(token),
    () =>
      `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp"`,
  )
  t.after(() => mcp.close())
  const dir = mkdtempSync(join(tmpdir(), 'upstream-auth-listening-'))
  // What Windows still holds of a temporary folder is left to the system.
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  return { as, mcp, tokens: join(dir, 'tokens'), logins: [], lines: [] }
}

const remote = (
  setup: Setup,
  type: 'streamableHttp' | 'sse' = 'streamableHttp',
  loginWait = 300,
) => ({
  url: `${setup.mcp.origin}/${type === 'sse' ? 'sse' : 'mcp'}`,
  type,
  oauth: { clientId: 'gw', loginMethod: 'device', loginWait },
})

const started = async (
  t: TestContext,
  setup: Setup,
  mcpServers: Record<string, object>,
  more: object = {},
  // Told each login, unless a test leaves the hook out.
  told = true,
) => {
  const record = (...args: unknown[]) => setup.lines.push(args.join(' '))
  const hooks: SupergatewayOptions = {
    logger: { info: record, error: record },
    ...(told && {
      onLogin: (login: SupergatewayLogin) => setup.logins.push(login),
    }),
  }
  const gateway = await startSupergateway(
    {
      config: {
        host: '127.0.0.1',
        port: 0,
        oauthDir: setup.tokens,
        ...more,
        mcpServers,
      },
    },
    hooks,
  )
  t.after(() => gateway.close())
  return gateway
}

// Until the user's approval has brought a grant.
const signIn = async (setup: Setup) => {
  const shown = () =>
    setup.logins.length || /enter ABCD-EFGH/.test(setup.lines.join('\n'))
  for (let i = 0; i < 500 && !shown(); i++) await delay(10)
  setup.as.approveDevices()
  const storage = new FileOAuthStorage(setup.tokens)
  for (let i = 0; i < 500; i++) {
    if ((await storage.list('grant')).length) return
    await delay(20)
  }
  assert.fail('no grant')
}

// What `read` gives once it is no longer a login under way.
const settled = async <T extends { state: string }>(read: () => T) => {
  for (let i = 0; i < 250 && read().state === 'loginRequired'; i++)
    await delay(20)
  return read()
}

const errorOf = (message: Record<string, unknown>) =>
  message.error as {
    code: number
    message: string
    data: { supergateway: Record<string, string> }
  }

test(
  'the command line flags sign in as a file does: --oauth<Field>, kept where SUPERGATEWAY_OAUTH_DIR says, the server named by its URL',
  options,
  async (t) => {
    const setup = await setUp(t)
    // As the command line's environment: the process's own.
    const before = process.env.SUPERGATEWAY_OAUTH_DIR
    process.env.SUPERGATEWAY_OAUTH_DIR = setup.tokens
    t.after(() => {
      if (before === undefined) delete process.env.SUPERGATEWAY_OAUTH_DIR
      else process.env.SUPERGATEWAY_OAUTH_DIR = before
    })
    const record = (...args: unknown[]) => setup.lines.push(args.join(' '))
    const server = `${setup.mcp.origin}/mcp`
    const gateway = await startSupergateway(
      {
        streamableHttp: server,
        outputTransport: 'streamableHttp',
        host: '127.0.0.1',
        port: 0,
        oauthClientId: 'gw',
        oauthLoginMethod: 'device',
      },
      {
        logger: { info: record, error: record },
        onLogin: (login) => setup.logins.push(login),
      },
    )
    t.after(() => gateway.close())
    const url = gateway.servers[0].url!
    assert.deepEqual(gateway.status().servers[0].logins, {
      [server]: { state: 'none' },
    })
    // The request waits for the login (loginWait is a file's only), which
    // is a device login named by the URL; signed in, it goes through.
    const waiting = rpc(url, initialize())
    // Kept where SUPERGATEWAY_OAUTH_DIR says.
    await signIn(setup)
    assert.equal(setup.logins[0].server, server)
    assert.equal(setup.logins[0].userCode, 'ABCD-EFGH')
    const ready = await waiting
    assert.equal(
      (ready.messages[0].result as { serverInfo: { name: string } }).serverInfo
        .name,
      'guarded',
    )
  },
)

test(
  "an onLogin hook that throws is told to the logger under its server's name, and the login goes on",
  options,
  async (t) => {
    const setup = await setUp(t)
    const record = (...args: unknown[]) => setup.lines.push(args.join(' '))
    const gateway = await startSupergateway(
      {
        config: {
          host: '127.0.0.1',
          port: 0,
          oauthDir: setup.tokens,
          mcpServers: {
            remote: {
              ...remote(setup, 'streamableHttp', 2000),
              outputTransport: 'streamableHttp',
            },
          },
        },
      },
      {
        logger: { info: record, error: record },
        onLogin: (login) => {
          setup.logins.push(login)
          throw new Error('observer broke')
        },
      },
    )
    t.after(() => gateway.close())
    const url = gateway.servers[0].url!
    const denied = await rpc(url, initialize())
    assert.equal(
      errorOf(denied.messages[0]).data.supergateway.userCode,
      'ABCD-EFGH',
    )
    await signIn(setup)
    assert.ok(
      setup.lines.some((line) =>
        /^\[remote\] The onLogin hook failed: .*observer broke/.test(line),
      ),
      setup.lines.join('\n'),
    )
    const ready = await rpc(url, initialize(2))
    assert.equal(
      (ready.messages[0].result as { serverInfo: { name: string } }).serverInfo
        .name,
      'guarded',
    )
  },
)

for (const stateful of [false, true])
  test(
    `Streamable HTTP${stateful ? ' (stateful)' : ''}: a client is told where to sign in, and gets on once someone has`,
    options,
    async (t) => {
      const setup = await setUp(t)
      const gateway = await started(
        t,
        setup,
        // Long enough for the code to be known, on a slow machine too.
        {
          remote: {
            ...remote(setup, 'streamableHttp', 2000),
            outputTransport: 'streamableHttp',
          },
        },
        { stateful },
      )
      const url = gateway.servers[0].url!
      assert.deepEqual(gateway.status().servers[0].logins, {
        remote: { state: 'none' },
      })
      const denied = await rpc(url, initialize())
      assert.equal(denied.response.status, 200)
      const error = errorOf(denied.messages[0])
      assert.equal(error.code, -31401)
      assert.equal(error.data.supergateway.reason, 'loginRequired')
      assert.equal(error.data.supergateway.userCode, 'ABCD-EFGH')
      assert.equal(error.data.supergateway.server, 'remote')
      const pending = gateway.status().servers[0].logins!.remote
      assert.equal(pending.state, 'loginRequired')
      assert.equal(pending.userCode, 'ABCD-EFGH')
      assert.match(pending.url!, /activate\?user_code=ABCD-EFGH$/)
      await signIn(setup)
      assert.equal(setup.logins.length, 1)
      assert.equal(setup.logins[0].server, 'remote')
      assert.equal(setup.logins[0].userCode, 'ABCD-EFGH')
      assert.match(setup.logins[0].verificationUri!, /\/activate$/)
      const ready = await rpc(url, initialize(2))
      assert.equal(
        (ready.messages[0].result as { serverInfo: { name: string } })
          .serverInfo.name,
        'guarded',
      )
      const session = ready.response.headers.get('mcp-session-id') ?? undefined
      if (session)
        await rpc(
          url,
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          session,
        )
      const called = await rpc(
        url,
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'echo', arguments: { text: 'hi' } },
        },
        session,
      )
      assert.deepEqual(called.messages[0].result, {
        content: [{ type: 'text', text: 'hi' }],
      })
      // The login's own end (its record let go) may come just after.
      const now = await settled(
        () => gateway.status().servers[0].logins!.remote,
      )
      assert.equal(now.state, 'authorized')
      assert.ok(Date.parse(now.expiresAt!) > Date.now())
      // A 202 acknowledges the client's notification before the upstream
      // receives it. An echo can overtake it. Revoking the token early can
      // make initialized a third denied message.
      if (stateful) await setup.mcp.initialized
      // The server stops taking the token, and refreshing fails for now: a
      // call is told, in the same session, and (stateful: a stateless
      // gateway keeps clients' notifications) a notification is not sent.
      setup.as.valid.clear()
      setup.as.options.tokenFailures = [
        { status: 500, body: { error: 'server_error' } },
      ]
      const dropped = () =>
        setup.lines.filter((line) => line.includes('not sent to the upstream:'))
      const expectDrops = async (count: number) => {
        for (let i = 0; i < 500 && dropped().length < count; i++)
          await delay(10)
        assert.equal(dropped().length, count, dropped().join('\n'))
      }
      if (stateful) assert.deepEqual(dropped(), [])
      await rpc(
        url,
        { jsonrpc: '2.0', method: 'notifications/roots/list_changed' },
        session,
      )
      if (stateful) await expectDrops(1)
      // An answer to a server's request is dropped the same way.
      await rpc(url, { jsonrpc: '2.0', id: 'asked', result: {} }, session)
      if (stateful) await expectDrops(2)
      const after = await rpc(
        url,
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'echo', arguments: { text: 'later' } },
        },
        session,
      )
      assert.equal(errorOf(after.messages[0]).code, -31401)
      assert.equal(
        errorOf(after.messages[0]).data.supergateway.reason,
        'loginFailed',
      )
      if (stateful) assert.equal(dropped().length, 2)
    },
  )

// Stateful only: a stateless gateway takes clients' capabilities out of
// initialize, so its clients are told with ours.
test(
  'a client that can open an address is told with MCP’s own error',
  options,
  async (t) => {
    const setup = await setUp(t)
    const gateway = await started(t, setup, {
      remote: {
        ...remote(setup),
        // Long enough for the address to be known.
        oauth: { clientId: 'gw', loginMethod: 'device', loginWait: 2000 },
        outputTransport: 'streamableHttp',
        stateful: true,
      },
    })
    const asked = initialize()
    asked.params.capabilities = { elicitation: { url: {} } }
    const { messages } = await rpc(gateway.servers[0].url!, asked)
    const error = messages[0].error as {
      code: number
      data: { elicitations: { url: string }[] }
    }
    assert.equal(error.code, -32042)
    assert.match(error.data.elicitations[0].url, /user_code=ABCD-EFGH$/)
  },
)

test(
  'an SSE server that needs a login: the session is told, then ends; the next one gets on',
  options,
  async (t) => {
    const setup = await setUp(t)
    // No onLogin: the address is in the log alone.
    const gateway = await started(
      t,
      setup,
      {
        remote: { ...remote(setup, 'sse'), outputTransport: 'streamableHttp' },
      },
      {},
      false,
    )
    const url = gateway.servers[0].url!
    const error = errorOf((await rpc(url, initialize())).messages[0])
    assert.equal(error.code, -31401)
    await signIn(setup)
    const ready = await rpc(url, initialize(2))
    assert.ok(ready.messages[0].result, JSON.stringify(ready.messages))
  },
)

test(
  'a combined server that needs a login is left out of the session until someone signs in',
  options,
  async (t) => {
    const setup = await setUp(t)
    const gateway = await started(t, setup, {
      combo: {
        outputTransport: 'streamableHttp',
        stateful: true,
        mcpServers: {
          local: {
            command: process.execPath,
            args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
          },
          remote: remote(setup),
          // Signs in to nothing: not in status.
          plain: {
            url: `${setup.mcp.origin}/mcp`,
            type: 'streamableHttp',
            oauth: false,
          },
        },
      },
    })
    const url = gateway.servers[0].url!
    const tools = async () => {
      const ready = await rpc(url, initialize())
      assert.ok(ready.messages[0].result, JSON.stringify(ready.messages))
      const session = ready.response.headers.get('mcp-session-id')!
      await rpc(
        url,
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        session,
      )
      const listed = await rpc(
        url,
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        session,
      )
      return (
        listed.messages[0].result as { tools: { name: string }[] }
      ).tools.map((tool) => tool.name)
    }
    assert.ok(!(await tools()).includes('echo'))
    assert.match(
      setup.lines.join('\n'),
      /server "remote" is left out of this session: .*Login required: sign in to .* for combo\/remote/,
    )
    const logins = gateway.status().servers[0].logins!
    assert.deepEqual(Object.keys(logins), ['combo/remote'])
    assert.equal(logins['combo/remote'].state, 'loginRequired')
    await signIn(setup)
    assert.equal(setup.logins[0].server, 'combo/remote')
    assert.ok((await tools()).includes('echo'))
  },
)

test(
  'a health check says a login is needed, starts none, and is healthy once signed in',
  options,
  async (t) => {
    const setup = await setUp(t)
    const entry = {
      ...remote(setup),
      outputTransport: 'streamableHttp',
      healthEndpoint: ['/healthz'],
      healthCheck: 'server',
    }
    const health = async (gateway: { servers: { url?: string }[] }) => {
      const res = await fetch(
        new URL('/remote/healthz', gateway.servers[0].url),
      )
      return { status: res.status, text: await res.text() }
    }
    const first = await started(t, setup, { remote: entry })
    const unhealthy = await health(first)
    assert.equal(unhealthy.status, 503)
    assert.match(
      unhealthy.text,
      /Login required: sign in to .* for remote: a client's request starts the login$/,
    )
    assert.equal(setup.logins.length, 0)
    // Asked, with no login kept and none started: no address yet.
    const login = first.status().servers[0].logins!.remote
    assert.equal(login.state, 'loginRequired')
    assert.equal(login.code, 'notLoggedIn')
    assert.equal(login.url, undefined)
    // A client starts the login, and someone signs in.
    await rpc(first.servers[0].url!, initialize())
    await signIn(setup)
    // Another gateway, with the token kept.
    const second = await started(t, setup, { remote: entry })
    assert.deepEqual(await health(second), { status: 200, text: 'ok' })
    assert.equal(setup.logins.length, 1)
  },
)

// A server on stdio output: in a child of its own, which says each login
// and its status a while after it starts.
const onStdio = async (mcpServers: object, tokens: string) => {
  const child = spawn(
    process.execPath,
    [
      'tests/helpers/api-start.mjs',
      JSON.stringify({ config: { oauthDir: tokens, mcpServers } }),
    ],
    { env: { ...process.env, LOGINS: '1', STATUS_AFTER_MS: '4000' } },
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  child.stdin.write(`${JSON.stringify(initialize())}\n`)
  for (let i = 0; i < 1500 && !/status /.test(stderr); i++) await delay(10)
  child.kill()
  await new Promise((resolve) => child.once('exit', resolve))
  const line = (name: string) =>
    JSON.parse(new RegExp(`${name} (.*)\n`).exec(stderr)![1])
  return {
    login: line('login') as SupergatewayLogin,
    status: line('status') as SupergatewayStatus,
  }
}

test(
  'a server on stdio: each login is told, and status says where it stands',
  options,
  async (t) => {
    const setup = await setUp(t)
    // Waited for past the status, so the login is under way then.
    const oauth = { clientId: 'gw', loginMethod: 'device', loginWait: 10000 }
    const cases = {
      remote: { ...remote(setup), oauth },
      sse: { ...remote(setup, 'sse'), oauth },
      combo: {
        outputTransport: 'stdio',
        mcpServers: { remote: { ...remote(setup), oauth } },
      },
    }
    for (const [name, entry] of Object.entries(cases)) {
      const server = name === 'combo' ? 'combo/remote' : name
      const { login, status } = await onStdio({ [name]: entry }, setup.tokens)
      assert.equal(login.server, server, name)
      assert.equal(login.userCode, 'ABCD-EFGH', name)
      const now = status.servers[0].logins![server]
      assert.equal(now.state, 'loginRequired', name)
      assert.equal(now.userCode, 'ABCD-EFGH', name)
    }
  },
)

// A 2026-07-28 request, as a client of that version sends it.
const modern = async (url: string, text: string) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'echo',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': {
            name: 'modern',
            version: '1',
          },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
        name: 'echo',
        arguments: { text },
      },
    }),
  })
  const body = await res.text()
  const data = body.startsWith('event:')
    ? body
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .at(-1)!
        .slice(5)
    : body
  return JSON.parse(data) as Record<string, unknown>
}

test(
  'a 2026-07-28 request to a server that needs a login is told where to sign in',
  options,
  async (t) => {
    const setup = await setUp(t)
    const gateway = await started(t, setup, {
      remote: {
        ...remote(setup),
        url: `${setup.mcp.origin}/modern`,
        outputTransport: 'streamableHttp',
      },
    })
    const url = gateway.servers[0].url!
    // A client of the version before starts the login; someone signs in.
    await rpc(url, initialize())
    await signIn(setup)
    const first = await modern(url, 'hi')
    assert.deepEqual(
      first.result,
      { content: [{ type: 'text', text: 'hi' }] },
      JSON.stringify(first),
    )
    // The server stops taking the token, and refreshing fails for now.
    setup.as.valid.clear()
    setup.as.options.tokenFailures = [
      { status: 500, body: { error: 'server_error' } },
    ]
    const error = errorOf(await modern(url, 'again'))
    assert.equal(error.code, -31401)
    assert.equal(error.data.supergateway.reason, 'loginFailed')
    assert.equal(error.data.supergateway.server, 'remote')
  },
)

test(
  'an SSE server that cannot be reached fails the session as before, not as a login',
  options,
  async (t) => {
    const setup = await setUp(t)
    const gateway = await started(t, setup, {
      // Nothing listens on port 1.
      remote: {
        url: 'http://127.0.0.1:1/sse',
        type: 'sse',
        outputTransport: 'streamableHttp',
      },
    })
    const { messages } = await rpc(gateway.servers[0].url!, initialize())
    const error = messages[0].error as { code: number }
    assert.equal(error.code, -32603)
    // Why, in the log: the connection, not a later send.
    assert.match(setup.lines.join('\n'), /ECONNREFUSED|fetch failed/)
  },
)

test(
  'a stateful session whose initialize was refused goes on (Streamable HTTP) or ends (SSE)',
  options,
  async (t) => {
    for (const type of ['streamableHttp', 'sse'] as const) {
      const setup = await setUp(t)
      const gateway = await started(t, setup, {
        remote: {
          ...remote(setup, type),
          outputTransport: 'streamableHttp',
          stateful: true,
        },
      })
      const url = gateway.servers[0].url!
      const denied = await rpc(url, initialize())
      assert.equal(errorOf(denied.messages[0]).code, -31401, type)
      const session = denied.response.headers.get('mcp-session-id')!
      const connections = async () => {
        for (let i = 0; i < 100; i++) {
          if (
            type === 'streamableHttp' ||
            !gateway.status().servers[0].connections
          )
            break
          await delay(20)
        }
        return gateway.status().servers[0].connections
      }
      if (type === 'sse') {
        // Its event stream cannot open again: the client starts anew.
        assert.equal(await connections(), 0)
        continue
      }
      assert.equal(await connections(), 1)
      // The next request in it is not held behind the refused initialize.
      const next = await rpc(
        url,
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        session,
      )
      assert.equal(errorOf(next.messages[0]).code, -31401)
    }
  },
)
