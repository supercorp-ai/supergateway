import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import {
  startSupergateway,
  type Supergateway,
  type SupergatewayLogin,
} from 'supergateway'
import { startOAuthServer, type OAuthServer } from './helpers/oauth-server.js'
import {
  startGuardedMcp,
  type GuardedMcpServer,
} from './helpers/guarded-mcp-server.js'
import { Browser } from './helpers/browser.js'

// Each user's own account at a remote server (`tokenSharing: "user"`), end
// to end: the gateway (the built library) lets users in with `jwt`, sends
// each one with no grant a link to its connect page, and reaches the
// remote server with that user's grant alone, over every output. Two
// authorization servers on loopback: the issuer of the users' tokens, and
// the remote server's, whose `whoami` tool says whose token it was sent.

const options = { timeout: 60000 }
// What users reach the gateway at, as a proxy in front of it would say.
const BASE = 'https://gw.example'

type Output = 'stateless' | 'stateful' | 'sse' | 'ws'

const endpointOf: Record<Output, string> = {
  stateless: '/mcp',
  stateful: '/mcp',
  sse: '/sse',
  ws: '/message',
}

const principalOf = (issuer: string, subject: string) =>
  `user:${createHash('sha256').update(`sg-principal-v1\0${issuer}\0${subject}`).digest('hex')}`

interface Setup {
  idp: OAuthServer
  as: OAuthServer
  mcp: GuardedMcpServer
  gateway: Supergateway
  /** Where the gateway listens. */
  local: string
  logins: SupergatewayLogin[]
  lines: string[]
  tokens: string
  /** A token of `name`'s from the users' issuer. */
  tokenOf(name: string, audience?: string): Promise<string>
  /** `name`'s browser, signed in at both servers as them. */
  browser(name: string): Browser
}

const setUp = async (
  t: TestContext,
  entry: (mcp: GuardedMcpServer) => Record<string, unknown>,
  top: Record<string, unknown> = {},
): Promise<Setup> => {
  const idp = await startOAuthServer({ jwt: {}, metadata: 'oidc', iss: true })
  t.after(() => idp.close())
  let mcp!: GuardedMcpServer
  const as = await startOAuthServer({
    iss: true,
    prmChange: (prm) => ({ ...prm, resource: mcp.origin }),
  })
  t.after(() => as.close())
  mcp = await startGuardedMcp(
    (token) => token !== undefined && as.valid.has(token),
    () =>
      `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp"`,
    (token) => as.subjects.get(token!),
  )
  t.after(() => mcp.close())
  const dir = mkdtempSync(join(tmpdir(), 'per-user-gateway-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const tokens = join(dir, 'tokens')
  const logins: SupergatewayLogin[] = []
  const lines: string[] = []
  const record = (...args: unknown[]) => lines.push(args.map(String).join(' '))
  const gateway = await startSupergateway(
    {
      config: {
        host: '127.0.0.1',
        port: 0,
        baseUrl: BASE,
        tokenDir: tokens,
        jwt: { issuer: idp.issuer },
        ...top,
        mcpServers: { remote: entry(mcp) },
      },
    },
    {
      logger: { info: record, error: record },
      onLogin: (login) => logins.push(login),
    },
  )
  t.after(() => gateway.close())
  const local = `http://127.0.0.1:${gateway.port}`
  return {
    idp,
    as,
    mcp,
    gateway,
    local,
    logins,
    lines,
    tokens,
    tokenOf: (name, audience = `${BASE}/mcp`) =>
      idp.mint({ sub: name, aud: audience }),
    browser: (name) => {
      idp.signedIn = name
      as.signedIn = `${name}@up`
      return new Browser((url) => url.replace(BASE, local))
    },
  }
}

// A remote server that signs in each user, served at the gateway's root.
const perUser =
  (output: Output, more: object = {}) =>
  (mcp: GuardedMcpServer) => ({
    url: `${mcp.origin}/mcp`,
    type: 'streamableHttp',
    oauth: { tokenSharing: 'user' },
    path: '/',
    outputTransport:
      output === 'sse' || output === 'ws' ? output : 'streamableHttp',
    ...(output === 'stateful' && { stateful: true }),
    ...more,
  })

interface Answer {
  text?: string
  error?: { code: number; message: string; data?: any }
}

// What `whoami` answers a client with this token, in a session of its own.
async function whoami(
  setup: Setup,
  output: Output,
  token: string,
): Promise<Answer> {
  const url = `${setup.local}${endpointOf[output]}`
  if (output === 'ws') return overWebSocket(url, token)
  const headers = { authorization: `Bearer ${token}` }
  const transport =
    output === 'sse'
      ? new SSEClientTransport(new URL(url), {
          requestInit: { headers },
          eventSourceInit: {
            fetch: (input, init) =>
              fetch(input, {
                ...init,
                headers: { ...(init?.headers as object), ...headers },
              }),
          },
        })
      : new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers },
        })
  const client = new Client({ name: 'e2e', version: '1.0.0' })
  const failed = (error: unknown): Answer => {
    assert.ok(error instanceof McpError, String(error))
    return {
      error: { code: error.code, message: error.message, data: error.data },
    }
  }
  try {
    await client.connect(transport)
  } catch (error) {
    await client.close()
    return failed(error)
  }
  try {
    const result = await client.callTool({ name: 'whoami', arguments: {} })
    return { text: (result.content as { text: string }[])[0].text }
  } catch (error) {
    return failed(error)
  } finally {
    await client.close()
  }
}

async function overWebSocket(url: string, token: string): Promise<Answer> {
  const socket = new WebSocket(url.replace('http', 'ws'), {
    headers: { authorization: `Bearer ${token}` },
  })
  const answers = new Map<number, (message: any) => void>()
  socket.on('message', (data) => {
    const message = JSON.parse(String(data))
    answers.get(message.id)?.(message)
  })
  const ask = (id: number, method: string, params: object) =>
    new Promise<any>((resolve) => {
      answers.set(id, resolve)
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
  try {
    await new Promise((resolve, reject) => {
      socket.on('open', resolve)
      socket.on('error', reject)
    })
    const initialized = await ask(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'e2e', version: '1.0.0' },
    })
    if (initialized.error) return { error: initialized.error }
    socket.send(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    )
    const called = await ask(2, 'tools/call', { name: 'whoami', arguments: {} })
    return called.error
      ? { error: called.error }
      : { text: called.result.content[0].text }
  } finally {
    socket.close()
  }
}

// The link a denial carries, checked to be one.
const linkOf = (answer: Answer) => {
  assert.equal(answer.error?.code, -31401, JSON.stringify(answer))
  const denial = answer.error!.data.supergateway
  assert.equal(denial.reason, 'loginRequired')
  assert.match(
    denial.url,
    /^https:\/\/gw\.example\/\.supergateway\/login\/[\w-]{43}$/,
  )
  return denial.url as string
}

for (const output of ['stateless', 'stateful', 'sse', 'ws'] as const)
  test(
    `${output}: each user is sent their own link, and reaches the server as themselves`,
    options,
    async (t) => {
      const setup = await setUp(t, perUser(output))
      const audience = `${BASE}${endpointOf[output]}`
      const alice = await setup.tokenOf('alice', audience)
      const bob = await setup.tokenOf('bob', audience)
      const alicesLink = linkOf(await whoami(setup, output, alice))
      const bobsLink = linkOf(await whoami(setup, output, bob))
      assert.notEqual(alicesLink, bobsLink)
      // Both are counted as to sign in, until each has.
      assert.deepEqual(setup.gateway.status().servers[0].logins, {
        remote: {
          state: 'perUser',
          users: { total: 2, authorized: 0, refreshing: 0, loginRequired: 2 },
        },
      })
      // Alice connects.
      const visit = await setup.browser('alice').connect(alicesLink)
      assert.equal(visit.response.status, 200, visit.body)
      assert.match(visit.body, /You are signed in to remote/)
      assert.deepEqual(await whoami(setup, output, alice), { text: 'alice@up' })
      // Bob is not sent Alice's grant: he is still told to connect.
      assert.equal(linkOf(await whoami(setup, output, bob)), bobsLink)
      await setup.browser('bob').connect(bobsLink)
      assert.deepEqual(await whoami(setup, output, bob), { text: 'bob@up' })
      assert.deepEqual(await whoami(setup, output, alice), { text: 'alice@up' })
      // Told once each, with whose link it is: their id.
      assert.deepEqual(
        setup.logins.map(({ server, url, principal }) => ({
          server,
          url,
          principal,
        })),
        [
          {
            server: 'remote',
            url: alicesLink,
            principal: principalOf(setup.idp.issuer, 'alice'),
          },
          {
            server: 'remote',
            url: bobsLink,
            principal: principalOf(setup.idp.issuer, 'bob'),
          },
        ],
      )
      // Status counts them, and says nothing of who.
      const status = setup.gateway.status()
      assert.deepEqual(status.servers[0].logins, {
        remote: {
          state: 'perUser',
          users: { total: 2, authorized: 2, refreshing: 0, loginRequired: 0 },
        },
      })
      const shown = JSON.stringify(status)
      assert.ok(!/alice|bob|user:|\.supergateway\/login/.test(shown), shown)
      // The log may carry a denial as the client got it (link included: it
      // opens only for the user it names), and messages as debug output (the
      // server's own answers name them), never the user's id.
      const logged = setup.lines.join('\n')
      assert.ok(!/user:[0-9a-f]{64}/.test(logged), logged)
    },
  )

test('a request with an API key reaches no one’s grant', options, async (t) => {
  const setup = await setUp(t, perUser('stateless'), { apiKey: 'k-123' })
  const alice = await setup.tokenOf('alice')
  await setup
    .browser('alice')
    .connect(linkOf(await whoami(setup, 'stateless', alice)))
  assert.deepEqual(await whoami(setup, 'stateless', alice), {
    text: 'alice@up',
  })
  const response = await fetch(`${setup.local}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'x-api-key': 'k-123',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'e2e', version: '1.0.0' },
      },
    }),
  })
  const text = await response.text()
  const message = JSON.parse(
    text.startsWith('event:')
      ? text
          .split('\n')
          .find((line) => line.startsWith('data:'))!
          .slice(5)
      : text,
  )
  assert.equal(message.error.code, -31401)
  assert.equal(message.error.data.supergateway.reason, 'userRequired')
  assert.equal(message.error.data.supergateway.url, undefined)
  // Only Alice's own sign-in ever reached the server.
  assert.equal(setup.as.grants.authorization_code, 1)
})

test(
  'a health check finds the server up, and signs no one in',
  options,
  async (t) => {
    const setup = await setUp(
      t,
      perUser('stateless', {
        healthEndpoint: ['/healthz'],
        healthCheck: 'server',
      }),
    )
    const res = await fetch(`${setup.local}/healthz`)
    assert.deepEqual(
      { status: res.status, text: await res.text() },
      { status: 200, text: 'ok' },
    )
    assert.deepEqual(setup.logins, [])
    assert.ok(
      !setup.as.requests.some(
        (r) => r.path === '/authorize' || r.path === '/token',
      ),
    )
    // Nothing kept for anyone.
    let kept: string[] = []
    try {
      kept = readdirSync(setup.tokens, { recursive: true }) as string[]
    } catch {}
    assert.ok(!kept.some((name) => /grant|pending/.test(name)), kept.join(' '))
    assert.deepEqual(setup.gateway.status().servers[0].logins, {
      remote: {
        state: 'perUser',
        users: { total: 0, authorized: 0, refreshing: 0, loginRequired: 0 },
      },
    })
  },
)

// A 2026-07-28 request, as a client of that version sends it.
const modern = async (setup: Setup, token: string) => {
  const res = await fetch(`${setup.local}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': 'whoami',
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
        name: 'whoami',
        arguments: {},
      },
    }),
  })
  const body = await res.text()
  return {
    status: res.status,
    message: JSON.parse(
      body.startsWith('event:')
        ? body
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .at(-1)!
            .slice(5)
        : body,
    ) as Record<string, any>,
  }
}

test(
  '2026-07-28: each user’s requests are relayed with their own grant',
  options,
  async (t) => {
    const setup = await setUp(t, (mcp) => ({
      ...perUser('stateless')(mcp),
      url: `${mcp.origin}/modern`,
    }))
    const alice = await setup.tokenOf('alice')
    const bob = await setup.tokenOf('bob')
    const carol = await setup.tokenOf('carol')
    // Each is sent their link as a client of the version before (the server
    // turns them away before it would answer one).
    await setup
      .browser('alice')
      .connect(linkOf(await whoami(setup, 'stateless', alice)))
    await setup
      .browser('bob')
      .connect(linkOf(await whoami(setup, 'stateless', bob)))
    const hers = await modern(setup, alice)
    assert.deepEqual(hers.message.result, {
      content: [{ type: 'text', text: 'alice@up' }],
    })
    const his = await modern(setup, bob)
    assert.deepEqual(his.message.result, {
      content: [{ type: 'text', text: 'bob@up' }],
    })
    // Carol, with no grant, is relayed no one's: told the version is not
    // spoken for her, as a server that turns her away does not, her client
    // falls back, and is sent her link.
    const hersNot = await modern(setup, carol)
    assert.equal(hersNot.message.result, undefined, JSON.stringify(hersNot))
    assert.ok(hersNot.message.error, JSON.stringify(hersNot))
    linkOf(await whoami(setup, 'stateless', carol))
    assert.deepEqual(
      setup.logins.map(({ principal }) => principal),
      ['alice', 'bob', 'carol'].map((sub) =>
        principalOf(setup.idp.issuer, sub),
      ),
    )
  },
)

test(
  'combined: a server that signs in each user is each user’s own',
  options,
  async (t) => {
    const setup = await setUp(t, (mcp) => ({
      path: '/',
      outputTransport: 'streamableHttp',
      stateful: true,
      mcpServers: {
        local: {
          command: process.execPath,
          args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
        },
        up: {
          url: `${mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: { tokenSharing: 'user' },
        },
      },
    }))
    const alice = await setup.tokenOf('alice')
    const bob = await setup.tokenOf('bob')
    // Left out of her session until she connects: her link is told to the
    // library's onLogin.
    const before = await whoami(setup, 'stateful', alice)
    assert.ok(before.error, JSON.stringify(before))
    assert.equal(setup.logins.length, 1)
    assert.equal(setup.logins[0].server, 'remote/up')
    assert.equal(
      setup.logins[0].principal,
      principalOf(setup.idp.issuer, 'alice'),
    )
    await setup.browser('alice').connect(setup.logins[0].url)
    assert.deepEqual(await whoami(setup, 'stateful', alice), {
      text: 'alice@up',
    })
    // Bob's session is without it, never with hers.
    const his = await whoami(setup, 'stateful', bob)
    assert.ok(his.error, JSON.stringify(his))
    assert.equal(
      setup.logins[1].principal,
      principalOf(setup.idp.issuer, 'bob'),
    )
    assert.deepEqual(setup.gateway.status().servers[0].logins, {
      'remote/up': {
        state: 'perUser',
        users: { total: 2, authorized: 1, refreshing: 0, loginRequired: 1 },
      },
    })
  },
)

test(
  'the connect page is served only where a server signs in each user',
  options,
  async (t) => {
    const setup = await setUp(t, perUser('stateless'))
    const page = await fetch(
      `${setup.local}/.supergateway/login/${'x'.repeat(43)}`,
    )
    assert.equal(page.status, 404)
    assert.match(
      await page.text(),
      /This link has expired, or was used already/,
    )
    assert.equal(page.headers.get('x-frame-options'), 'DENY')
    // Another gateway, with no such server: its paths are the servers'.
    const plain = await startSupergateway({
      config: {
        host: '127.0.0.1',
        port: 0,
        mcpServers: {
          files: {
            command: process.execPath,
            args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
            path: '/',
          },
        },
      },
    })
    t.after(() => plain.close())
    const none = await fetch(
      `http://127.0.0.1:${plain.port}/.supergateway/login/${'x'.repeat(43)}`,
    )
    assert.equal(none.status, 404)
    assert.doesNotMatch(await none.text(), /This link has expired/)
  },
)

test(
  'a server path or health endpoint where the connect page is fails the start, only when there is one',
  options,
  async (t) => {
    const idp = await startOAuthServer({ jwt: {} })
    t.after(() => idp.close())
    const remote = {
      url: 'https://r.example/mcp',
      type: 'streamableHttp',
      oauth: { tokenSharing: 'user' },
      outputTransport: 'streamableHttp',
    }
    const local = {
      command: process.execPath,
      args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
      outputTransport: 'streamableHttp',
    }
    const start = (config: Record<string, unknown>) =>
      startSupergateway({
        config: { host: '127.0.0.1', port: 0, baseUrl: BASE, ...config },
      })
    await assert.rejects(
      start({
        jwt: { issuer: idp.issuer },
        mcpServers: { a: remote, b: { ...local, path: '/.supergateway' } },
      }),
      /\/\.supergateway is where the gateway's connect page is, for "tokenSharing": "user": give this server another path/,
    )
    await assert.rejects(
      start({
        jwt: { issuer: idp.issuer },
        healthEndpoint: ['/.supergateway/health'],
        mcpServers: { a: remote, b: local },
      }),
      /The gateway's health endpoint \/\.supergateway\/health is where its connect page is/,
    )
    await assert.rejects(
      start({
        jwt: { issuer: idp.issuer },
        mcpServers: {
          a: { ...remote, path: '/', streamableHttpPath: '/.supergateway/mcp' },
        },
      }),
      /\/\.supergateway\/mcp is where the gateway's connect page is/,
    )
    // Without jwt, no page: the same paths start.
    const without = await start({
      mcpServers: { a: remote, b: { ...local, path: '/.supergateway' } },
    })
    await without.close()
  },
)
