import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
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
  type SupergatewayHooks,
  type SupergatewayLogin,
} from 'supergateway'
import {
  startOAuthServer,
  type OAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'
import {
  startGuardedMcp,
  type GuardedMcpServer,
} from './helpers/guarded-mcp-server.js'
import { Browser } from './helpers/browser.js'
import { pendingTimers } from './helpers/own-timers.js'
import {
  gatewayTimeout,
  launchGateway,
  unusedPort,
} from './helpers/gateway-process.js'
// The library's own copy, which the gateway started here keeps its users'
// views in.
import { keepUserViews, userViews } from '../dist/lib/userViews.js'
import { runLoginCommand } from '../dist/loginCommand.js'
import { PassThrough } from 'node:stream'
import { readFileSync } from 'node:fs'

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
  /**
   * Another gateway with the same configuration and token store, as a
   * replica behind a load balancer.
   */
  another(change?: Record<string, unknown>): Promise<Setup>
  /**
   * The same, as another process: the command line's gateway, where it
   * listens. Stopped by its own process id when the test ends.
   */
  process(): Promise<string>
}

type Entry = (
  mcp: GuardedMcpServer,
  idp: OAuthServer,
) => Record<string, unknown>

const setUp = async (
  t: TestContext,
  entry: Entry,
  {
    top = {},
    idp: idpOptions = {},
    others,
    hooks,
  }: {
    /** The file's top-level settings; null leaves one out. */
    top?:
      Record<string, unknown> | ((idp: OAuthServer) => Record<string, unknown>)
    idp?: OAuthServerOptions
    /** More servers, beside `remote`. */
    others?: Entry
    /** The library's hooks, beside onLogin. */
    hooks?: SupergatewayHooks
  } = {},
): Promise<Setup> => {
  const idp = await startOAuthServer({
    jwt: {},
    metadata: 'oidc',
    iss: true,
    ...idpOptions,
  })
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
  const config: Record<string, unknown> = {
    host: '127.0.0.1',
    port: 0,
    baseUrl: BASE,
    oauthDir: tokens,
    jwt: { issuer: idp.issuer },
    ...(typeof top === 'function' ? top(idp) : top),
    mcpServers: { remote: entry(mcp, idp), ...others?.(mcp, idp) },
  }
  for (const [key, value] of Object.entries(config))
    if (value === null) delete config[key]
  return start(t, { idp, as, mcp, config, tokens, hooks })
}

// A gateway with this configuration: its own logs and logins.
const start = async (
  t: TestContext,
  shared: Pick<Setup, 'idp' | 'as' | 'mcp' | 'tokens'> & {
    config: Record<string, unknown>
    hooks?: SupergatewayHooks
  },
): Promise<Setup> => {
  const { idp, as, mcp, config, tokens, hooks } = shared
  const logins: SupergatewayLogin[] = []
  const lines: string[] = []
  const record = (...args: unknown[]) => lines.push(args.map(String).join(' '))
  const gateway = await startSupergateway(
    { config },
    {
      ...hooks,
      logger: { info: record, error: record },
      onLogin: (login) => logins.push(login),
    },
  )
  t.after(() => gateway.close())
  const local = `http://127.0.0.1:${gateway.port}`
  return {
    another: (change = {}) =>
      start(t, { ...shared, config: { ...config, ...change } }),
    process: async () => {
      const port = await unusedPort()
      const file = join(tokens, '..', `replica-${port}.json`)
      writeFileSync(file, JSON.stringify({ ...config, port }))
      const cli = launchGateway(t, ['--config', file])
      await cli.ready()
      return `http://127.0.0.1:${port}`
    },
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
  path = '',
): Promise<Answer> {
  const url = `${setup.local}${path}${endpointOf[output]}`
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
          state: 'none',
          tokenSharing: 'user',
          users: {
            total: 2,
            authorized: 0,
            refreshing: 0,
            paused: 0,
            loginRequired: 2,
          },
        },
      })
      // Alice connects.
      const visit = await setup.browser('alice').connect(alicesLink)
      assert.equal(visit.response.status, 200, visit.body)
      assert.match(visit.body, /You are signed in to remote/)
      assert.deepEqual(await whoami(setup, output, alice), { text: 'alice@up' })
      // Registered at the server as a web client, its answers coming back
      // to the connect page.
      const registered = setup.as.requests.filter((r) => r.path === '/register')
      assert.equal(registered.length, 1)
      const asked = JSON.parse(registered[0].body)
      assert.equal(asked.application_type, 'web')
      assert.deepEqual(asked.redirect_uris, [
        `${BASE}/.supergateway/oauth/callback`,
      ])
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
          state: 'none',
          tokenSharing: 'user',
          users: {
            total: 2,
            authorized: 2,
            refreshing: 0,
            paused: 0,
            loginRequired: 0,
          },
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

// Each user's tokens as two providers shape them: the access token their
// client got, and the ID token the connect page gets, name them apart.
const shapes = {
  // Entra: `sub` pairwise, one for each app; `oid` the user's in both.
  entra: {
    principalClaim: 'oid',
    access: (name: string) => ({ sub: `${name}-for-client`, oid: name }),
    id: (claims: Record<string, unknown>) => {
      claims.oid = claims.sub
      claims.sub = `${claims.sub}-for-gateway`
    },
  },
  // Okta: the access token's `sub` the login name, `uid` the user's id,
  // which is the ID token's `sub`.
  okta: {
    principalClaim: { accessToken: 'uid', idToken: 'sub' },
    access: (name: string) => ({ sub: `${name}@example.com`, uid: name }),
    id: () => {},
  },
}

for (const [provider, shape] of Object.entries(shapes))
  test(
    `${provider}: each user signs in once "principalClaim" names them as both their tokens do; not before`,
    options,
    async (t) => {
      for (const named of [false, true]) {
        const setup = await setUp(t, perUser('stateless'), {
          top: (idp) => ({
            jwt: {
              issuer: idp.issuer,
              ...(named && { principalClaim: shape.principalClaim }),
            },
          }),
          idp: { idTokenChange: shape.id },
        })
        const alice = await setup.idp.mint({
          ...shape.access('alice'),
          aud: `${BASE}/mcp`,
        })
        const link = linkOf(await whoami(setup, 'stateless', alice))
        const visit = await setup.browser('alice').connect(link)
        const asked = setup.idp.requests.find(
          (one) => one.path === '/authorize',
        )
        if (!named) {
          // Never matched: said so, not that she is someone else.
          assert.equal(visit.response.status, 403, visit.body)
          assert.match(
            visit.body,
            /could not be matched to the user this link was made for/,
          )
          assert.ok(!/someone other/.test(visit.body))
          continue
        }
        assert.equal(visit.response.status, 200, visit.body)
        assert.deepEqual(await whoami(setup, 'stateless', alice), {
          text: 'alice@up',
        })
        // Entra's `oid` is in the ID token with the profile scope only.
        assert.equal(
          new URLSearchParams(asked!.query).get('scope'),
          provider === 'entra' ? 'openid profile' : 'openid',
        )
        // Bob is his own, with a token naming him the same way.
        const bob = await setup.idp.mint({
          ...shape.access('bob'),
          aud: `${BASE}/mcp`,
        })
        assert.equal(
          (await whoami(setup, 'stateless', bob)).error?.code,
          -31401,
        )
        // A token that names no one by that claim is turned away.
        const nobody = await setup.idp.mint({ aud: `${BASE}/mcp` })
        const refused = await fetch(`${setup.local}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${nobody}` },
        })
        assert.equal(refused.status, 401)
      }
    },
  )

test(
  'a user logged out with supergateway oauth logout --user is sent a link by a gateway running meanwhile',
  options,
  async (t) => {
    const setup = await setUp(t, perUser('stateless'))
    const alice = await setup.tokenOf('alice')
    const bob = await setup.tokenOf('bob')
    for (const [name, token] of [
      ['alice', alice],
      ['bob', bob],
    ] as const) {
      const visit = await setup
        .browser(name)
        .connect(linkOf(await whoami(setup, 'stateless', token)))
      assert.equal(visit.response.status, 200, visit.body)
    }
    assert.deepEqual(await whoami(setup, 'stateless', alice), {
      text: 'alice@up',
    })
    let said = ''
    const code = await runLoginCommand(
      [
        'logout',
        '--all',
        '--user',
        setup.idp.issuer,
        'alice',
        '--oauthDir',
        setup.tokens,
      ],
      {
        env: {},
        stdin: new PassThrough(),
        stderr: { write: (text: string) => (said += text) },
        readFile: (path: string) => readFileSync(path, 'utf8'),
      },
    )
    assert.equal(code, 0, said)
    assert.match(said, /Removed the login for /)
    // Revoked at the server, and gone from the store: her next request is
    // sent a link, as one who never signed in; Bob's goes on.
    linkOf(await whoami(setup, 'stateless', alice))
    assert.deepEqual(await whoami(setup, 'stateless', bob), { text: 'bob@up' })
  },
)

test(
  'an issuer configured with or without its trailing slash is one issuer: each user keeps their grant, and logout --user finds them by either spelling',
  options,
  async (t) => {
    // As Auth0 names itself, with the slash, beside a gateway configured
    // without it; the same tokens reach both, on one token store.
    const slashed = await setUp(t, perUser('stateless'), {
      top: (idp) => ({ jwt: { issuer: `${idp.issuer}/` } }),
    })
    const { issuer } = slashed.idp
    const plain = await slashed.another({ jwt: { issuer } })
    const alice = await slashed.tokenOf('alice')
    const bob = await slashed.tokenOf('bob')
    // Alice signs in through one, Bob through the other: each is sent their
    // grant by both.
    for (const [setup, name, token] of [
      [slashed, 'alice', alice],
      [plain, 'bob', bob],
    ] as const) {
      const visit = await setup
        .browser(name)
        .connect(linkOf(await whoami(setup, 'stateless', token)))
      assert.equal(visit.response.status, 200, visit.body)
    }
    for (const setup of [slashed, plain]) {
      assert.deepEqual(await whoami(setup, 'stateless', alice), {
        text: 'alice@up',
      })
      assert.deepEqual(await whoami(setup, 'stateless', bob), {
        text: 'bob@up',
      })
    }
    // Each logged out by the spelling their gateway wasn't configured with.
    for (const [spelling, name] of [
      [issuer, 'alice'],
      [`${issuer}/`, 'bob'],
    ]) {
      let said = ''
      const code = await runLoginCommand(
        [
          'logout',
          '--all',
          '--user',
          spelling,
          name,
          '--oauthDir',
          slashed.tokens,
        ],
        {
          env: {},
          stdin: new PassThrough(),
          stderr: { write: (text: string) => (said += text) },
          readFile: (path: string) => readFileSync(path, 'utf8'),
        },
      )
      assert.equal(code, 0, said)
      assert.match(said, /Removed the login for /)
    }
    for (const setup of [slashed, plain])
      for (const token of [alice, bob])
        linkOf(await whoami(setup, 'stateless', token))
  },
)

test('a request with an API key reaches no one’s grant', options, async (t) => {
  const setup = await setUp(t, perUser('stateless'), {
    top: { apiKey: 'k-123' },
  })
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
        state: 'none',
        tokenSharing: 'user',
        users: {
          total: 0,
          authorized: 0,
          refreshing: 0,
          paused: 0,
          loginRequired: 0,
        },
      },
    })
  },
)

// A 2026-07-28 tools/call, as a client of that version sends it.
const modern = (
  setup: Setup,
  token: string | undefined,
  tool = 'whoami',
  more: Record<string, string> = {},
) =>
  modernRequest(
    setup,
    token,
    'tools/call',
    { name: tool, arguments: {} },
    tool,
    more,
  )

// A 2026-07-28 request, named (`Mcp-Name`) as its method's are.
const modernRequest = async (
  setup: Setup,
  token: string | undefined,
  method: string,
  params: Record<string, unknown>,
  name: string,
  more: Record<string, string> = {},
  path = '',
) => {
  const res = await fetch(`${setup.local}${path}/mcp`, {
    method: 'POST',
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      'mcp-name': name,
      ...more,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method,
      params: {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': {
            name: 'modern',
            version: '1',
          },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
        ...params,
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
    // Alice, with no grant, speaks the version first: asking whether the
    // server speaks it as her starts nothing, and her request is turned
    // away with her link, sent once.
    const first = await modern(setup, alice)
    assert.equal(first.status, 200, JSON.stringify(first))
    assert.equal(setup.logins.length, 1)
    assert.equal(linkOf(first.message), setup.logins[0].url)
    await setup.browser('alice').connect(setup.logins[0].url)
    // Bob is sent his as a client of the version before.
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
    // Whether it speaks the version was asked as each, not taken from hers.
    assert.deepEqual(setup.mcp.discovers, ['alice@up', 'bob@up'])
    // Carol, with no grant, is relayed no one's: she is sent her own link.
    const hersNot = await modern(setup, carol)
    assert.equal(linkOf(hersNot.message), setup.logins[2].url)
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
    // Left out of her session until she connects: a call to its tool is
    // answered with her link, which the library's onLogin is told too.
    const before = await whoami(setup, 'stateful', alice)
    assert.equal(setup.logins.length, 1)
    assert.equal(linkOf(before), setup.logins[0].url)
    assert.equal(before.error!.data.supergateway.server, 'remote/up')
    assert.equal(setup.logins[0].server, 'remote/up')
    assert.equal(
      setup.logins[0].principal,
      principalOf(setup.idp.issuer, 'alice'),
    )
    await setup.browser('alice').connect(setup.logins[0].url)
    assert.deepEqual(await whoami(setup, 'stateful', alice), {
      text: 'alice@up',
    })
    // Bob's session is without it, never with hers: he gets his own link.
    const his = await whoami(setup, 'stateful', bob)
    assert.equal(linkOf(his), setup.logins[1].url)
    assert.equal(
      setup.logins[1].principal,
      principalOf(setup.idp.issuer, 'bob'),
    )
    assert.deepEqual(setup.gateway.status().servers[0].logins, {
      'remote/up': {
        state: 'none',
        tokenSharing: 'user',
        users: {
          total: 2,
          authorized: 1,
          refreshing: 0,
          paused: 0,
          loginRequired: 1,
        },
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
    // The command line's gateway, which has no hooks, serves it too.
    const port = await unusedPort()
    const file = join(setup.tokens, '..', 'cli.json')
    writeFileSync(
      file,
      JSON.stringify({
        host: '127.0.0.1',
        port,
        baseUrl: BASE,
        oauthDir: join(setup.tokens, '..', 'cli-tokens'),
        jwt: { issuer: setup.idp.issuer },
        mcpServers: { remote: perUser('stateless')(setup.mcp) },
      }),
    )
    const cli = launchGateway(t, ['--config', file])
    await cli.ready()
    const its = await fetch(
      `http://127.0.0.1:${port}/.supergateway/login/${'x'.repeat(43)}`,
    )
    assert.equal(its.status, 404)
    assert.match(await its.text(), /This link has expired, or was used already/)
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
    // A gateway that starts anyway is stopped, and the start fails the test.
    const refused = (config: Record<string, unknown>) =>
      start(config).then(async (gateway) => {
        await gateway.close()
        assert.fail('started')
      })
    await assert.rejects(
      refused({
        jwt: { issuer: idp.issuer },
        mcpServers: { a: remote, b: { ...local, path: '/.supergateway' } },
      }),
      /\/\.supergateway is where the gateway's connect page is, for "tokenSharing": "user": give this server another path/,
    )
    await assert.rejects(
      refused({
        jwt: { issuer: idp.issuer },
        healthEndpoint: ['/.supergateway/health'],
        mcpServers: { a: remote, b: local },
      }),
      /The gateway's health endpoint \/\.supergateway\/health is where its connect page is/,
    )
    await assert.rejects(
      refused({
        jwt: { issuer: idp.issuer },
        mcpServers: {
          a: { ...remote, path: '/', streamableHttpPath: '/.supergateway/mcp' },
        },
      }),
      /\/\.supergateway\/mcp is where the gateway's connect page is/,
    )
    // Any of a server's paths: SSE's messages too.
    await assert.rejects(
      refused({
        jwt: { issuer: idp.issuer },
        mcpServers: {
          a: {
            ...remote,
            outputTransport: 'sse',
            path: '/',
            messagePath: '/.supergateway/message',
          },
        },
      }),
      /\/\.supergateway\/message is where the gateway's connect page is/,
    )
    // Without jwt, no page: the same paths start.
    const without = await start({
      mcpServers: { a: remote, b: { ...local, path: '/.supergateway' } },
    })
    await without.close()
    // With jwt but no server that signs in each user, no page either.
    const shared = await start({
      jwt: { issuer: idp.issuer },
      mcpServers: {
        a: { ...remote, oauth: { tokenSharing: 'shared' } },
        b: { ...local, path: '/.supergateway' },
      },
    })
    await shared.close()
  },
)

// An initialize to `url`, with `headers`: what it is answered.
const initialize = async (url: string, headers: Record<string, string>) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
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
  const text = await res.text()
  return JSON.parse(
    text.startsWith('event:')
      ? text
          .split('\n')
          .find((line) => line.startsWith('data:'))!
          .slice(5)
      : text,
  ) as Record<string, any>
}

test(
  'on a port with other servers, the connect page is the gateway’s, and each server keeps its own sign-in',
  options,
  async (t) => {
    const local = {
      command: process.execPath,
      args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
    }
    const setup = await setUp(
      t,
      (mcp, idp) => ({
        ...perUser('stateless')(mcp),
        path: '/a',
        jwt: { issuer: idp.issuer },
      }),
      {
        top: { jwt: null },
        others: (mcp, idp) => ({
          // One account for everyone who comes with a token.
          shared: {
            url: `${mcp.origin}/mcp`,
            type: 'streamableHttp',
            path: '/b',
            outputTransport: 'streamableHttp',
            jwt: { issuer: idp.issuer },
            oauth: { tokenSharing: 'shared' },
          },
          // Each user's, with no users to tell apart.
          nobody: {
            url: `${mcp.origin}/mcp`,
            type: 'streamableHttp',
            path: '/c',
            outputTransport: 'streamableHttp',
            oauth: { tokenSharing: 'user' },
          },
          // Local servers combined, for users.
          both: {
            path: '/d',
            outputTransport: 'streamableHttp',
            jwt: { issuer: idp.issuer },
            mcpServers: { one: local, two: local },
          },
        }),
      },
    )
    const alice = await setup.tokenOf('alice', `${BASE}/a/mcp`)
    const link = linkOf(await whoami(setup, 'stateless', alice, '/a'))
    // Served by the port's listener, beside the servers.
    const visit = await setup.browser('alice').connect(link)
    assert.equal(visit.response.status, 200, visit.body)
    assert.deepEqual(await whoami(setup, 'stateless', alice, '/a'), {
      text: 'alice@up',
    })
    // A server that signs in each user, with no "jwt" to say who: its
    // requests are told why, never sent a link.
    const nobody = await initialize(`${setup.local}/c/mcp`, {})
    assert.equal(nobody.error.data.supergateway.reason, 'loginFailed')
    assert.match(
      nobody.error.message,
      /"tokenSharing": "user" reaches the server as each user "jwt" lets in, and this server has no "jwt"/,
    )
    // The combined local servers answer her as ever.
    const both = await initialize(`${setup.local}/d/mcp`, {
      authorization: `Bearer ${await setup.tokenOf('alice', `${BASE}/d/mcp`)}`,
    })
    assert.equal(
      both.result.serverInfo.name,
      'supergateway',
      JSON.stringify(both),
    )
    assert.equal(setup.logins.length, 1)
    const logged = setup.lines.join('\n')
    assert.ok(!/user:[0-9a-f]{64}/.test(logged), logged)
  },
)

test(
  '2026-07-28, servers combined: whether they speak it is asked as each user, and each is relayed as themselves',
  options,
  async (t) => {
    const setup = await setUp(
      t,
      (mcp) => ({
        path: '/',
        outputTransport: 'streamableHttp',
        mcpServers: {
          up: {
            url: `${mcp.origin}/modern`,
            type: 'streamableHttp',
            oauth: { tokenSharing: 'user' },
          },
        },
      }),
      { top: { apiKey: 'k-123' } },
    )
    const alice = await setup.tokenOf('alice')
    const bob = await setup.tokenOf('bob')
    // Left out of her session of the version before: her link is told to
    // the library's onLogin.
    assert.ok((await whoami(setup, 'stateless', alice)).error)
    assert.equal(
      setup.logins[0].principal,
      principalOf(setup.idp.issuer, 'alice'),
    )
    // As a client of 2026-07-28, she is sent the same link.
    const before = await modern(setup, alice, 'whoami')
    assert.equal(linkOf(before.message), setup.logins[0].url)
    assert.equal(setup.logins.length, 1)
    await setup.browser('alice').connect(setup.logins[0].url)
    const hers = await modern(setup, alice, 'whoami')
    assert.deepEqual(
      hers.message.result,
      { content: [{ type: 'text', text: 'alice@up' }] },
      JSON.stringify(hers),
    )
    // Signed in, a name no server has is unknown, not a sign-in.
    const unknown = await modern(setup, alice, 'nothing')
    assert.equal(unknown.message.error?.code, -32602, JSON.stringify(unknown))
    assert.match(unknown.message.error.message, /Unknown tool: nothing/)
    // Bob, with no grant, is sent his link: asking whether the server
    // speaks the version as him started nothing.
    const his = await modern(setup, bob, 'whoami')
    assert.equal(setup.logins.length, 2)
    assert.equal(linkOf(his.message), setup.logins[1].url)
    assert.equal(
      setup.logins[1].principal,
      principalOf(setup.idp.issuer, 'bob'),
    )
    // A request from no user is told a user's token is needed.
    const nobodys = await modern(setup, undefined, 'whoami', {
      'x-api-key': 'k-123',
    })
    assert.equal(
      nobodys.message.error?.data?.supergateway?.reason,
      'userRequired',
      JSON.stringify(nobodys),
    )
    assert.equal(setup.logins.length, 2)
    // Only Alice signed in.
    assert.equal(setup.as.grants.authorization_code, 1)
  },
)

test(
  '2026-07-28, servers combined: one server that signs in each user is enough for each to be relayed as themselves',
  options,
  async (t) => {
    // A remote server that signs in no one: another gateway.
    const openPort = await unusedPort()
    const open = launchGateway(
      t,
      [
        '--stdio',
        'node tests/helpers/modern-bridge-peer.mjs',
        '--outputTransport',
        'streamableHttp',
        '--port',
        String(openPort),
      ],
      { MODERN_WIRE: '1' },
    )
    await open.ready()
    const setup = await setUp(t, (mcp) => ({
      path: '/',
      outputTransport: 'streamableHttp',
      mcpServers: {
        up: {
          url: `${mcp.origin}/modern`,
          type: 'streamableHttp',
          oauth: { tokenSharing: 'user' },
        },
        open: {
          url: `http://127.0.0.1:${openPort}/mcp`,
          type: 'streamableHttp',
          toolPrefix: 'open_',
        },
      },
    }))
    const alice = await setup.tokenOf('alice')
    assert.ok((await whoami(setup, 'stateless', alice)).error)
    await setup.browser('alice').connect(setup.logins[0].url)
    const hers = await modern(setup, alice, 'whoami')
    assert.deepEqual(
      hers.message.result,
      { content: [{ type: 'text', text: 'alice@up' }] },
      JSON.stringify(hers),
    )
  },
)

test(
  '2026-07-28, servers combined: one user’s answer to whether they speak it is not another’s',
  options,
  async (t) => {
    // A server of the version before only: as Alice, signed in, it says it
    // does not speak 2026-07-28.
    const setup = await setUp(t, (mcp) => ({
      path: '/',
      outputTransport: 'streamableHttp',
      mcpServers: {
        up: {
          url: `${mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: { tokenSharing: 'user' },
        },
      },
    }))
    const alice = await setup.tokenOf('alice')
    const bob = await setup.tokenOf('bob')
    assert.ok((await whoami(setup, 'stateless', alice)).error)
    await setup.browser('alice').connect(setup.logins[0].url)
    const hers = await modern(setup, alice, 'whoami')
    assert.equal(hers.status, 400, JSON.stringify(hers))
    assert.match(hers.message.error.message, /Unsupported protocol version/)
    // Bob, with no grant, cannot be asked yet: taken to speak it, he is
    // sent his own link.
    const his = await modern(setup, bob, 'whoami')
    assert.equal(linkOf(his.message), setup.logins.at(-1)!.url)
    assert.equal(
      setup.logins.at(-1)!.principal,
      principalOf(setup.idp.issuer, 'bob'),
    )
  },
)

test(
  'a client registered in advance at the users’ issuer is used, and its secret is never shown',
  options,
  async (t) => {
    const setup = await setUp(t, perUser('stateless'), {
      idp: { clients: { 'gw-oidc': 'oidc-secret' } },
      top: (idp) => ({
        jwt: {
          issuer: idp.issuer,
          oidc: { clientId: 'gw-oidc', clientSecret: 'oidc-secret' },
        },
      }),
    })
    const alice = await setup.tokenOf('alice')
    const visit = await setup
      .browser('alice')
      .connect(linkOf(await whoami(setup, 'stateless', alice)))
    assert.equal(visit.response.status, 200, visit.body)
    assert.deepEqual(await whoami(setup, 'stateless', alice), {
      text: 'alice@up',
    })
    // Not registered again: the code exchanged as that client.
    assert.ok(!setup.idp.requests.some((r) => r.path === '/register'))
    const exchanged = setup.idp.requests.find(
      (r) => r.path === '/token' && r.body.includes('authorization_code'),
    )!
    assert.equal(
      exchanged.headers.authorization,
      `Basic ${Buffer.from('gw-oidc:oidc-secret').toString('base64')}`,
    )
    const said = JSON.stringify(setup.gateway.status()) + setup.lines.join('\n')
    assert.ok(!said.includes('oidc-secret'), said)
  },
)

test(
  'two gateways on one token store: a link made by one is completed through the other, and the first sends the grant',
  options,
  async (t) => {
    const here = await setUp(t, perUser('stateless'))
    const there = await here.another()
    const alice = await here.tokenOf('alice')
    const link = linkOf(await whoami(here, 'stateless', alice))
    // The other gateway hands out the same link while it lives.
    assert.equal(linkOf(await whoami(there, 'stateless', alice)), link)
    assert.equal(here.logins.length + there.logins.length, 1)
    // Every step of hers reaches the other gateway.
    here.browser('alice')
    const visit = await new Browser((url) =>
      url.replace(BASE, there.local),
    ).connect(link)
    assert.equal(visit.response.status, 200, visit.body)
    assert.match(visit.body, /You are signed in to remote/)
    // This one's next request sends the grant the other's login brought.
    assert.deepEqual(await whoami(here, 'stateless', alice), {
      text: 'alice@up',
    })
    assert.deepEqual(await whoami(there, 'stateless', alice), {
      text: 'alice@up',
    })
    assert.equal(here.as.grants.authorization_code, 1)
  },
)

test(
  'two processes on one token store: the button pressed in one, the issuer’s answer taken in the other, the server’s back in the first',
  { timeout: gatewayTimeout(60_000) },
  async (t) => {
    const here = await setUp(t, perUser('stateless'))
    const there = await here.process()
    const alice = await here.tokenOf('alice')
    const link = linkOf(await whoami(here, 'stateless', alice))
    here.browser('alice')
    // The issuer's answer reaches the other process, which starts the
    // server's login; the server's answer comes back to this one.
    const reached: string[] = []
    const browser = new Browser((url) => {
      if (!url.startsWith(BASE)) return url
      const at = new URL(url).pathname.startsWith('/.supergateway/oidc/')
        ? there
        : here.local
      reached.push(
        `${at === there ? 'there' : 'here'} ${new URL(url).pathname}`,
      )
      return url.replace(BASE, at)
    })
    const visit = await browser.connect(link)
    assert.equal(visit.response.status, 200, visit.body)
    assert.match(visit.body, /You are signed in to remote/)
    assert.deepEqual(reached, [
      `here ${new URL(link).pathname}`,
      `here ${new URL(link).pathname}`,
      'there /.supergateway/oidc/callback',
      'here /.supergateway/oauth/callback',
    ])
    // Its grant, for both.
    for (const local of [here.local, there])
      assert.deepEqual(await whoami({ ...here, local }, 'stateless', alice), {
        text: 'alice@up',
      })
    assert.equal(here.as.grants.authorization_code, 1)
  },
)

test(
  'two processes on one token store: a link pressed four times at once, in either, is used once',
  { timeout: gatewayTimeout(60_000) },
  async (t) => {
    const here = await setUp(t, perUser('stateless'))
    const there = await here.process()
    const link = linkOf(
      await whoami(here, 'stateless', await here.tokenOf('alice')),
    )
    here.browser('alice')
    const statuses = await Promise.all(
      [here.local, there, here.local, there].map(async (at) => {
        const response = await new Browser((url) =>
          url.replace(BASE, at),
        ).request(link, { method: 'POST', headers: { origin: BASE } })
        await response.body?.cancel()
        return response.status
      }),
    )
    assert.deepEqual(statuses.sort(), [303, 404, 404, 404])
  },
)

test(
  'a user’s views go when idle or past the cap; back, they need no new login',
  options,
  async (t) => {
    let now = Date.now()
    t.after(keepUserViews({ idle: 60_000, kept: 1 }, () => now))
    const setup = await setUp(t, perUser('stateless'))
    const alice = await setup.tokenOf('alice')
    const bob = await setup.tokenOf('bob')
    for (const [name, token] of [
      ['alice', alice],
      ['bob', bob],
    ])
      await setup
        .browser(name)
        .connect(linkOf(await whoami(setup, 'stateless', token)))
    const counted = () =>
      (setup.gateway.status().servers[0].logins as Record<string, any>).remote
        .users
    assert.deepEqual(await whoami(setup, 'stateless', bob), { text: 'bob@up' })
    // One kept: the user last active.
    assert.deepEqual(counted(), {
      total: 1,
      authorized: 1,
      refreshing: 0,
      paused: 0,
      loginRequired: 0,
    })
    const signedIn = setup.as.grants.authorization_code
    const told = setup.logins.length
    // Alice, gone past the cap, is back: her grant, from the store.
    assert.deepEqual(await whoami(setup, 'stateless', alice), {
      text: 'alice@up',
    })
    // Idle past the limit, Bob is gone too; back, his own grant.
    now += 60_000
    assert.deepEqual(await whoami(setup, 'stateless', bob), { text: 'bob@up' })
    assert.equal(counted().total, 1)
    assert.equal(setup.as.grants.authorization_code, signedIn)
    assert.equal(setup.logins.length, told)
  },
)

// A stateful session over plain HTTP, as any client speaks it: its
// initialize declaring `capabilities`, and each request's one answer.
const session = async (
  setup: Setup,
  token: string,
  capabilities: object = {},
) => {
  let id: string | undefined
  let next = 0
  const send = async (message: object) => {
    const response = await fetch(`${setup.local}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(id && {
          'mcp-session-id': id,
          'mcp-protocol-version': '2025-06-18',
        }),
      },
      body: JSON.stringify(message),
    })
    id ??= response.headers.get('mcp-session-id') ?? undefined
    const body = await response.text()
    const data = body
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .at(-1)
    return data
      ? JSON.parse(data.slice(5))
      : body
        ? JSON.parse(body)
        : undefined
  }
  const ask = (method: string, params: object = {}) =>
    send({ jsonrpc: '2.0', id: ++next, method, params })
  const initialized = await ask('initialize', {
    protocolVersion: '2025-06-18',
    capabilities,
    clientInfo: { name: 'e2e', version: '1.0.0' },
  })
  await send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  return { initialized, ask }
}

test(
  'combined: a server left out until the user signs in is named, with their link, from the start',
  options,
  async (t) => {
    // A remote server every user shares, beside: reached as it is.
    const shared = await startSupergateway({
      config: {
        host: '127.0.0.1',
        port: 0,
        mcpServers: {
          files: {
            command: process.execPath,
            args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
            outputTransport: 'streamableHttp',
            path: '/',
          },
        },
      },
    })
    t.after(() => shared.close())
    const setup = await setUp(t, (mcp) => ({
      path: '/',
      outputTransport: 'streamableHttp',
      stateful: true,
      mcpServers: {
        local: {
          command: process.execPath,
          args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
        },
        shared: {
          url: `http://127.0.0.1:${shared.port}/mcp`,
          type: 'streamableHttp',
          toolPrefix: 'shared_',
        },
        up: {
          url: `${mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: { tokenSharing: 'user' },
          toolPrefix: 'up_',
        },
      },
    }))
    const alice = await setup.tokenOf('alice')
    // Her client declares URL elicitation: told as one.
    const { initialized, ask } = await session(setup, alice, {
      elicitation: { url: {} },
    })
    assert.equal(setup.logins.length, 1)
    const link = setup.logins[0].url
    // Said in initialize's instructions, under the server's name.
    assert.match(
      initialized.result.instructions,
      new RegExp(
        `## up\\n\\nLogin required: sign in to .* for remote/up with your own account: open ${link}`,
      ),
    )
    // Its tool, by its prefix, is answered with where to sign in.
    const called = await ask('tools/call', { name: 'up_whoami', arguments: {} })
    assert.equal(called.error.code, -32042, JSON.stringify(called))
    assert.equal(called.error.data.elicitations[0].url, link)
    assert.equal(called.error.data.supergateway.server, 'remote/up')
    // The other servers' tools are their own as ever.
    const listed = await ask('tools/list')
    assert.ok(listed.result.tools.length > 0)
    assert.ok(
      listed.result.tools.some((tool: { name: string }) =>
        tool.name.startsWith('shared_'),
      ),
    )
    assert.ok(
      listed.result.tools.every(
        (tool: { name: string }) => !tool.name.startsWith('up_'),
      ),
    )
    // A prompt or resource none of them has is the left-out server's too:
    // it may be.
    const prompt = await ask('prompts/get', { name: 'nothing' })
    assert.equal(prompt.error.code, -32042, JSON.stringify(prompt))
    const resource = await ask('resources/read', { uri: 'up://nothing' })
    assert.equal(resource.error.code, -32042, JSON.stringify(resource))
    // Once she signs in, her next session has it.
    await setup.browser('alice').connect(link)
    const after = await session(setup, alice)
    assert.ok(!after.initialized.result.instructions?.includes(link))
    const own = await after.ask('tools/call', {
      name: 'up_whoami',
      arguments: {},
    })
    assert.equal(own.result.content[0].text, 'alice@up')
  },
)

test(
  'a code the server will not exchange fails that login alone: the next request is sent a new link',
  options,
  async (t) => {
    const setup = await setUp(t, perUser('stateless'))
    const alice = await setup.tokenOf('alice')
    const link = linkOf(await whoami(setup, 'stateless', alice))
    setup.as.options.tokenFailures = [
      { status: 400, body: { error: 'invalid_grant' } },
    ]
    const visit = await setup.browser('alice').connect(link)
    assert.equal(visit.response.status, 502, visit.body)
    // Not for good, and not for anyone else.
    const again = linkOf(await whoami(setup, 'stateless', alice))
    assert.notEqual(again, link)
    linkOf(await whoami(setup, 'stateless', await setup.tokenOf('bob')))
    await setup.browser('alice').connect(again)
    assert.deepEqual(await whoami(setup, 'stateless', alice), {
      text: 'alice@up',
    })
  },
)

// `name`'s browser, through their link's page and the issuer, sent on to
// the server's authorization server, where their login waits.
const toServer = async (setup: Setup, name: string, link: string) => {
  const browser = setup.browser(name)
  await (await browser.request(link)).text()
  const posted = await browser.request(link, {
    method: 'POST',
    headers: { origin: BASE },
  })
  const atIssuer = await browser.request(posted.headers.get('location')!)
  const proven = await browser.request(atIssuer.headers.get('location')!)
  const upstream = new URL(proven.headers.get('location')!)
  assert.equal(upstream.origin, setup.as.origin)
  return { browser, upstream }
}

// Back from the server's authorization server, which says `error`.
const backWith = async (
  setup: Setup,
  name: string,
  link: string,
  error: string,
) => {
  const { browser, upstream } = await toServer(setup, name, link)
  const back = new URL(`${BASE}/.supergateway/oauth/callback`)
  back.searchParams.set('error', error)
  back.searchParams.set('state', upstream.searchParams.get('state')!)
  back.searchParams.set('iss', setup.as.issuer)
  return browser.follow(back.href)
}

test(
  'an error the server sends back to the gateway fails that login alone: the next request is sent a new link',
  options,
  async (t) => {
    const setup = await setUp(t, perUser('stateless'))
    const alice = await setup.tokenOf('alice')
    const link = linkOf(await whoami(setup, 'stateless', alice))
    const visit = await backWith(
      setup,
      'alice',
      link,
      'temporarily_unavailable',
    )
    assert.equal(visit.response.status, 502, visit.body)
    const again = linkOf(await whoami(setup, 'stateless', alice))
    await setup.browser('alice').connect(again)
    assert.deepEqual(await whoami(setup, 'stateless', alice), {
      text: 'alice@up',
    })
  },
)

test(
  'what comes back in the redirect fails that user’s sign-in alone, whatever it says, and is said with their next link',
  options,
  async (t) => {
    // A request waits for a login under way this long.
    const setup = await setUp(
      t,
      perUser('stateless', {
        oauth: { tokenSharing: 'user', loginWait: 2000 },
      }),
    )
    const alice = await setup.tokenOf('alice')
    const bob = await setup.tokenOf('bob')
    // Errors that, from the server itself, would be the gateway's
    // configuration's: from the redirect, anyone holding the sign-in could
    // have written them (here, Bob, at his own sign-in).
    for (const error of [
      'invalid_scope',
      'unauthorized_client',
      'unsupported_response_type',
    ]) {
      const his = linkOf(await whoami(setup, 'stateless', bob))
      const visit = await backWith(setup, 'bob', his, error)
      assert.equal(visit.response.status, 502, visit.body)
      assert.match(visit.body, new RegExp(error))
      // Alice is still sent her link.
      linkOf(await whoami(setup, 'stateless', alice))
      // Bob is sent a new one, told why the last failed.
      const told = await whoami(setup, 'stateless', bob)
      assert.notEqual(linkOf(told), his)
      assert.match(
        told.error!.message,
        new RegExp(
          `Login required \\(your last sign-in failed: The authorization server .* did not sign you in \\(${error}\\)\\): sign in to `,
        ),
      )
    }
    assert.deepEqual(setup.gateway.status().servers[0].logins, {
      remote: {
        state: 'none',
        tokenSharing: 'user',
        users: {
          total: 2,
          authorized: 0,
          refreshing: 0,
          paused: 0,
          loginRequired: 2,
        },
      },
    })
    // Once he starts again, the failure is no longer said.
    const last = linkOf(await whoami(setup, 'stateless', bob))
    await toServer(setup, 'bob', last)
    const meanwhile = await whoami(setup, 'stateless', bob)
    linkOf(meanwhile)
    assert.doesNotMatch(meanwhile.error!.message, /last sign-in failed/)
    await setup.browser('bob').connect(linkOf(meanwhile))
    assert.deepEqual(await whoami(setup, 'stateless', bob), { text: 'bob@up' })
  },
)

test(
  'a registration the server could not make just then fails that sign-in alone',
  options,
  async (t) => {
    const setup = await setUp(t, perUser('stateless'))
    const alice = await setup.tokenOf('alice')
    const link = linkOf(await whoami(setup, 'stateless', alice))
    setup.as.options.registrationChange = () => ({
      status: 503,
      body: { error: 'temporarily_unavailable' },
    })
    const visit = await setup.browser('alice').connect(link)
    assert.equal(visit.response.status, 502, visit.body)
    // Not for good, and not for anyone else.
    linkOf(await whoami(setup, 'stateless', await setup.tokenOf('bob')))
    const told = await whoami(setup, 'stateless', alice)
    assert.match(
      told.error!.message,
      /your last sign-in failed: The registration endpoint at .* answered 503: try again later\)/,
    )
    setup.as.options.registrationChange = undefined
    await setup.browser('alice').connect(linkOf(told))
    assert.deepEqual(await whoami(setup, 'stateless', alice), {
      text: 'alice@up',
    })
  },
)

test(
  'a login the gateway’s configuration fails is failed for every user, and said to be the configuration’s',
  options,
  async (t) => {
    const setup = await setUp(t, perUser('stateless'))
    const alice = await setup.tokenOf('alice')
    const link = linkOf(await whoami(setup, 'stateless', alice))
    setup.as.options.tokenFailures = [
      { status: 400, body: { error: 'unauthorized_client' } },
    ]
    const visit = await setup.browser('alice').connect(link)
    assert.equal(visit.response.status, 502, visit.body)
    // Bob, who never tried, is told so too: no link would help him.
    for (const token of [alice, await setup.tokenOf('bob')]) {
      const told = await whoami(setup, 'stateless', token)
      const denial = told.error!.data.supergateway
      assert.equal(denial.reason, 'loginFailed', JSON.stringify(told))
      assert.match(
        denial.message,
        /signing in fails for every user, as the gateway is configured: .*unauthorized_client/,
      )
      assert.equal(denial.url, undefined)
    }
    assert.equal(setup.logins.length, 1)
  },
)

test(
  'a client the gateway registered that the server no longer knows is registered again at the next login',
  options,
  async (t) => {
    const setup = await setUp(t, perUser('stateless'))
    const alice = await setup.tokenOf('alice')
    const link = linkOf(await whoami(setup, 'stateless', alice))
    setup.as.options.tokenFailures = [
      { status: 401, body: { error: 'invalid_client' } },
    ]
    const visit = await setup.browser('alice').connect(link)
    assert.equal(visit.response.status, 502, visit.body)
    const again = linkOf(await whoami(setup, 'stateless', alice))
    await setup.browser('alice').connect(again)
    assert.deepEqual(await whoami(setup, 'stateless', alice), {
      text: 'alice@up',
    })
    assert.equal(
      setup.as.requests.filter(({ path }) => path.endsWith('/register')).length,
      2,
    )
  },
)

test(
  'a token a service got for itself is told a user’s is needed, and is never sent a link; a user is, where none of a combined server’s servers started for them',
  options,
  async (t) => {
    const setup = await setUp(t, perUser('stateless'), {
      others: (mcp) => ({
        both: {
          path: '/both',
          outputTransport: 'streamableHttp',
          mcpServers: {
            up: {
              url: `${mcp.origin}/mcp`,
              type: 'streamableHttp',
              oauth: { tokenSharing: 'user' },
            },
          },
        },
      }),
    })
    const service = await setup.idp.mint({
      sub: 'reporting-job',
      client_id: 'reporting-job',
      aud: `${BASE}/mcp`,
    })
    const atBoth = await setup.idp.mint({
      sub: 'reporting-job',
      client_id: 'reporting-job',
      aud: `${BASE}/both/mcp`,
    })
    // No user's view is made for it, as for no user.
    const users = userViews().size
    for (const told of [
      await whoami(setup, 'stateless', service),
      (await modern(setup, service)).message,
      await whoami(setup, 'stateless', atBoth, '/both'),
      (
        await modernRequest(
          setup,
          atBoth,
          'tools/call',
          { name: 'whoami', arguments: {} },
          'whoami',
          {},
          '/both',
        )
      ).message,
    ]) {
      const denial = (told.error?.data ?? assert.fail(JSON.stringify(told)))
        .supergateway
      assert.equal(denial.reason, 'userRequired', JSON.stringify(told))
      assert.match(
        denial.message,
        /this request is from no user \(no access token, an API key, or a token a service got for itself\): send it with a user's access token that "jwt" accepts/,
      )
      assert.equal(denial.url, undefined)
    }
    assert.deepEqual(setup.logins, [])
    assert.equal(userViews().size, users)
    // A user is sent their link, though no server of it started for them.
    const alice = await setup.tokenOf('alice', `${BASE}/both/mcp`)
    assert.equal(
      linkOf(await whoami(setup, 'stateless', alice, '/both')),
      setup.logins[0].url,
    )
  },
)

test(
  'each step of the connect page passes the server’s request hook, as its routes do',
  options,
  async (t) => {
    let blocked = false
    // Steps refused once each, then let through.
    const once = new Set<string>()
    const seen: string[] = []
    const setup = await setUp(t, perUser('stateless'), {
      hooks: {
        onRequest: ({ server, method, path }) => {
          if (path.startsWith('/.supergateway')) {
            seen.push(`${server} ${path}`)
            // A status, or 403.
            if (blocked || once.delete(path.replace(/\?.*/, '')))
              return {
                refuse: {
                  message: 'Not from <here>',
                  ...(method === 'POST' && { status: 451 }),
                },
              }
          }
        },
      },
    })
    const alice = await setup.tokenOf('alice')
    const link = linkOf(await whoami(setup, 'stateless', alice))
    blocked = true
    const browser = setup.browser('alice')
    for (const [init, status] of [
      [{}, 403],
      [{ method: 'POST', headers: { origin: BASE } }, 451],
    ] as const) {
      const refused = await browser.request(link, init)
      assert.equal(refused.status, status)
      const body = await refused.text()
      assert.match(body, /Not from &lt;here&gt;/)
    }
    // Refused, the link was left for when the hook lets it through; and so
    // is each sign-in's step back from the issuer and from the server.
    blocked = false
    once.add('/.supergateway/oidc/callback')
    once.add('/.supergateway/oauth/callback')
    const proving = await browser.connect(link)
    assert.equal(proving.response.status, 403)
    assert.match(proving.body, /Not from &lt;here&gt;/)
    assert.equal(new URL(proving.url).pathname, '/.supergateway/oidc/callback')
    const back = await browser.follow(proving.url)
    assert.equal(back.response.status, 403)
    assert.equal(new URL(back.url).pathname, '/.supergateway/oauth/callback')
    const visit = await browser.follow(back.url)
    assert.equal(visit.response.status, 200, visit.body)
    const id = new URL(link).pathname
    assert.deepEqual(
      seen.map((line) => line.replace(/\?.*/, '')),
      [
        `remote ${id}`,
        `remote ${id}`,
        `remote ${id}`,
        `remote ${id}`,
        'remote /.supergateway/oidc/callback',
        'remote /.supergateway/oidc/callback',
        'remote /.supergateway/oauth/callback',
        'remote /.supergateway/oauth/callback',
      ],
    )
    assert.deepEqual(await whoami(setup, 'stateless', alice), {
      text: 'alice@up',
    })
  },
)

test(
  '2026-07-28, servers combined: a server left out until the user signs in answers what none has, with their link; its own by its prefix',
  options,
  async (t) => {
    const setup = await setUp(t, (mcp) => ({
      path: '/',
      outputTransport: 'streamableHttp',
      mcpServers: {
        up: {
          url: `${mcp.origin}/modern`,
          type: 'streamableHttp',
          oauth: { tokenSharing: 'user' },
          toolPrefix: 'up_',
        },
        plain: {
          url: `${mcp.origin}/modern`,
          type: 'streamableHttp',
          oauth: { tokenSharing: 'user' },
        },
      },
    }))
    const alice = await setup.tokenOf('alice')
    const serverOf = (answer: { message: Record<string, any> }) => {
      assert.equal(answer.message.error?.code, -31401, JSON.stringify(answer))
      return answer.message.error.data.supergateway.server
    }
    // By its prefix, the server with it; else the one without a prefix.
    assert.equal(serverOf(await modern(setup, alice, 'up_whoami')), 'remote/up')
    assert.equal(serverOf(await modern(setup, alice, 'whoami')), 'remote/plain')
    // A prompt or resource: the first left out.
    const prompt = await modernRequest(
      setup,
      alice,
      'prompts/get',
      { name: 'nothing' },
      'nothing',
    )
    assert.equal(serverOf(prompt), 'remote/up')
    const read = () =>
      modernRequest(
        setup,
        alice,
        'resources/read',
        { uri: 'up://nothing' },
        'up://nothing',
      )
    assert.equal(serverOf(await read()), 'remote/up')
    // One sign-in, at the one resource both are, and they are hers.
    await setup.browser('alice').connect(setup.logins[0].url)
    const hers = await modern(setup, alice, 'up_whoami')
    assert.deepEqual(hers.message.result, {
      content: [{ type: 'text', text: 'alice@up' }],
    })
    const after = await read()
    assert.equal(after.message.error?.code, -32002, JSON.stringify(after))
  },
)

test(
  'a sign-in page waiting on its login is let go when the library closes: nothing of the page’s keeps looking',
  options,
  async (t) => {
    const setup = await setUp(t, perUser('stateless'))
    const alice = await setup.tokenOf('alice')
    const link = linkOf(await whoami(setup, 'stateless', alice))
    const { browser, upstream } = await toServer(setup, 'alice', link)
    // The code is never exchanged, so the page waits on the login's outcome.
    setup.as.options.tokenFailures = [{ hang: true }]
    const approved = await browser.request(upstream.href)
    const back = approved.headers.get('location')!
    const pending = pendingTimers(t, /[\\/]lib[\\/]connectPage\./)
    const visit = browser.request(back).catch(() => {})
    while (!setup.as.grants.hung || pending.size === 0)
      await new Promise((resolve) => setTimeout(resolve, 10))
    await setup.gateway.close()
    await visit
    // Over several of its looks at the store, none is waited for.
    for (const until = Date.now() + 1000; Date.now() < until;) {
      assert.equal(pending.size, 0)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  },
)
