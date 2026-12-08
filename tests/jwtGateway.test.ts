import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import {
  startSupergateway,
  type Supergateway,
  type SupergatewayAuth,
  type SupergatewayConfig,
  type SupergatewayOptions,
} from 'supergateway'
import { startOAuthServer, type OAuthServer } from './helpers/oauth-server.js'
import { startGuardedMcp } from './helpers/guarded-mcp-server.js'
import { initialize, requestTimeout } from './helpers/gateway-process.js'

// A gateway with `jwt`, end to end: an OAuth protected resource in front of
// every transport, with tokens from a real authorization server on
// loopback. The gateway is the built library (dist/).

const options = { timeout: 60000 }
const mock = {
  command: process.execPath,
  args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
}
const WELL_KNOWN = '/.well-known/oauth-protected-resource'
// What clients reach the gateway at, as a proxy in front of it would say.
const BASE = 'https://gw.example'

interface Setup {
  as: OAuthServer
  gateway: Supergateway
  url: string
  lines: string[]
  warnings: string[]
}

const issuerOf = async (t: TestContext, audience?: string) => {
  const as = await startOAuthServer({ jwt: { audience } })
  t.after(() => as.close())
  return as
}

const started = async (
  t: TestContext,
  as: OAuthServer,
  config: Partial<SupergatewayConfig> & {
    mcpServers: SupergatewayConfig['mcpServers']
  },
  hooks: SupergatewayOptions = {},
): Promise<Setup> => {
  const lines: string[] = []
  const warnings: string[] = []
  const gateway = await startSupergateway(
    {
      config: {
        host: '127.0.0.1',
        port: 0,
        outputTransport: 'streamableHttp',
        ...config,
      },
    },
    {
      logger: {
        info: (...args) => lines.push(args.map(String).join(' ')),
        error: (...args) => {
          const line = args.map(String).join(' ')
          lines.push(line)
          warnings.push(line)
        },
      },
      ...hooks,
    },
  )
  t.after(() => gateway.close())
  return {
    as,
    gateway,
    url: `http://127.0.0.1:${gateway.port}`,
    lines,
    warnings,
  }
}

const post = (
  url: string,
  body: object,
  headers: Record<string, string> = {},
) =>
  fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(requestTimeout(10000)),
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  })

// The JSON-RPC messages of a Streamable HTTP answer.
const messagesOf = async (response: Response) => {
  const text = await response.text()
  return response.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => JSON.parse(line.slice(5)))
    : [JSON.parse(text)]
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

const listTools = (id = 2) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/list',
  params: {},
})

// The challenge a request with no token gets, for a resource at `path`.
const challenge = (path: string) =>
  `Bearer realm="supergateway", resource_metadata="${BASE}${WELL_KNOWN}${path}"`

const jwtFor = (as: OAuthServer, more: object = {}) => ({
  issuer: as.issuer,
  ...more,
})

for (const stateful of [false, true])
  test(
    `Streamable HTTP${stateful ? ' (stateful)' : ''}: no token, 401 and where to get one; a valid one, served`,
    options,
    async (t) => {
      const as = await issuerOf(t, `${BASE}/mcp`)
      const setup = await started(t, as, {
        baseUrl: BASE,
        stateful,
        mcpServers: { files: { ...mock, path: '/', jwt: jwtFor(as) } },
      })
      const endpoint = `${setup.url}/mcp`
      const refused = await post(endpoint, initialize())
      assert.equal(refused.status, 401)
      assert.equal(refused.headers.get('www-authenticate'), challenge('/mcp'))
      const token = await as.mint()
      const opened = await post(endpoint, initialize(), bearer(token))
      assert.equal(opened.status, 200)
      const [answer] = await messagesOf(opened)
      assert.equal(answer.result.serverInfo.name, 'mock-server')
      // A token that is no longer good: invalid_token, said.
      const expired = await as.mint({
        exp: Math.floor(Date.now() / 1000) - 3600,
      })
      const late = await post(endpoint, initialize(), bearer(expired))
      assert.equal(late.status, 401)
      assert.equal(
        late.headers.get('www-authenticate'),
        `${challenge('/mcp')}, error="invalid_token", error_description="the token has expired"`,
      )
      // The metadata, at the inserted URL and the root.
      for (const path of [`${WELL_KNOWN}/mcp`, WELL_KNOWN]) {
        const response = await fetch(`${setup.url}${path}`)
        assert.equal(response.status, 200)
        assert.deepEqual(await response.json(), {
          resource: `${BASE}/mcp`,
          authorization_servers: [as.issuer],
          bearer_methods_supported: ['header'],
        })
      }
      // Logged: the check, and no warning that anyone can use it.
      assert.ok(
        setup.lines.includes(
          `[supergateway] [files]   - Access token: required (issued by ${as.issuer} for ${BASE}/mcp)`,
        ) ||
          setup.lines.some((line) =>
            line.endsWith(
              `  - Access token: required (issued by ${as.issuer} for ${BASE}/mcp)`,
            ),
          ),
        setup.lines.join('\n'),
      )
      assert.ok(
        !setup.warnings.some((line) => /No API key is set/.test(line)),
        setup.warnings.join('\n'),
      )
      // Nothing of a token anywhere in the log.
      const all = setup.lines.join('\n')
      for (const one of [token, expired])
        assert.ok(!all.includes(one.split('.')[2]), 'a token was logged')
    },
  )

test('a 2026-07-28 request is checked as any other', options, async (t) => {
  const as = await issuerOf(t, `${BASE}/mcp`)
  const setup = await started(t, as, {
    baseUrl: BASE,
    mcpServers: { files: { ...mock, path: '/', jwt: jwtFor(as) } },
  })
  const response = await post(
    `${setup.url}/mcp`,
    { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} },
    { 'mcp-method': 'server/discover', 'mcp-protocol-version': '2026-07-28' },
  )
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('www-authenticate'), challenge('/mcp'))
})

test(
  'the health endpoint stays open; the body of a request with no token is never read',
  options,
  async (t) => {
    const as = await issuerOf(t, `${BASE}/mcp`)
    const setup = await started(t, as, {
      baseUrl: BASE,
      healthEndpoint: '/healthz',
      mcpServers: { files: { ...mock, path: '/', jwt: jwtFor(as) } },
    })
    const health = await fetch(`${setup.url}/healthz`)
    assert.equal(health.status, 200)
    assert.equal(await health.text(), 'ok')
    // Not JSON, and too big: 401 all the same, not 400 or 413.
    const response = await fetch(`${setup.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{${'x'.repeat(5 * 1024 * 1024)}`,
    })
    assert.equal(response.status, 401)
  },
)

test('SSE: the stream and its messages need a token', options, async (t) => {
  const as = await issuerOf(t, `${BASE}/sse`)
  const setup = await started(t, as, {
    baseUrl: BASE,
    outputTransport: 'sse',
    mcpServers: { files: { ...mock, path: '/', jwt: jwtFor(as) } },
  })
  const refused = await fetch(`${setup.url}/sse`)
  assert.equal(refused.status, 401)
  assert.equal(refused.headers.get('www-authenticate'), challenge('/sse'))
  assert.equal(
    (await post(`${setup.url}/message?sessionId=x`, initialize())).status,
    401,
  )
  const token = await as.mint()
  const controller = new AbortController()
  t.after(() => controller.abort())
  const stream = await fetch(`${setup.url}/sse`, {
    headers: bearer(token),
    signal: controller.signal,
  })
  assert.equal(stream.status, 200)
  const reader = stream.body!.getReader()
  let text = ''
  while (!/data: (.*sessionId=[^\s]+)/.test(text))
    text += new TextDecoder().decode((await reader.read()).value)
  const path = /data: (\S+)/.exec(text)![1]
  const message = new URL(path, setup.url).href
  assert.equal(
    (await post(message, initialize(), bearer(await as.mint()))).status,
    202,
  )
  // Another user's token, for this session: as if there were none.
  const stranger = await as.mint({ sub: 'mallory' })
  const taken = await post(message, listTools(), bearer(stranger))
  assert.equal(taken.status, 503)
  assert.match(await taken.text(), /No active SSE connection/)
  // No token at all: the challenge.
  assert.equal((await post(message, listTools())).status, 401)
})

test(
  'WebSocket: an upgrade with no token is refused with the challenge; with one, served',
  options,
  async (t) => {
    const as = await issuerOf(t, `${BASE}/message`)
    const setup = await started(t, as, {
      baseUrl: BASE,
      outputTransport: 'ws',
      mcpServers: { files: { ...mock, path: '/', jwt: jwtFor(as) } },
    })
    // A token is what a web page can't have: no warning that any page can
    // use the server, as without a key or --cors.
    assert.ok(
      !setup.warnings.some((line) => /Neither (--cors|"cors") nor/.test(line)),
      setup.warnings.join('\n'),
    )
    const ws = setup.url.replace('http', 'ws')
    const refusal = await new Promise<{ status: number; header: unknown }>(
      (resolve) => {
        const socket = new WebSocket(`${ws}/message`)
        socket.on('unexpected-response', (_req, res) =>
          resolve({
            status: res.statusCode!,
            header: res.headers['www-authenticate'],
          }),
        )
        socket.on('error', () => {})
      },
    )
    assert.deepEqual(refusal, { status: 401, header: challenge('/message') })
    const socket = new WebSocket(`${ws}/message`, {
      headers: bearer(await as.mint()),
    })
    t.after(() => socket.close())
    const answer = await new Promise<Record<string, any>>((resolve, reject) => {
      socket.on('error', reject)
      socket.on('open', () => socket.send(JSON.stringify(initialize())))
      socket.on('message', (data) => resolve(JSON.parse(String(data))))
    })
    assert.equal(answer.result.serverInfo.name, 'mock-server')
    // A page with a token is not refused for its origin (SEP-3609).
    const page = new WebSocket(`${ws}/message`, {
      headers: { ...bearer(await as.mint()), origin: 'https://evil.example' },
    })
    t.after(() => page.close())
    await new Promise((resolve, reject) => {
      page.on('open', resolve)
      page.on('unexpected-response', (_req, res) =>
        reject(new Error(String(res.statusCode))),
      )
    })
  },
)

test(
  'an authenticated request is not refused for its Host (SEP-3609)',
  options,
  async (t) => {
    const as = await issuerOf(t, `${BASE}/mcp`)
    const setup = await started(t, as, {
      baseUrl: BASE,
      mcpServers: { files: { ...mock, path: '/', jwt: jwtFor(as) } },
    })
    // As a page reaching the gateway by DNS rebinding would send it. Without
    // a token, it is the token it is refused for; with one, which no such
    // page can have, it is served.
    const { request } = await import('node:http')
    const statusWith = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const req = request(
          `${setup.url}/mcp`,
          {
            method: 'POST',
            headers: {
              host: 'attacker.example',
              origin: 'http://attacker.example',
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              ...headers,
            },
          },
          (res) => {
            res.resume()
            resolve(res.statusCode!)
          },
        )
        req.on('error', reject)
        req.end(JSON.stringify(initialize()))
      })
    assert.equal(await statusWith({}), 401)
    assert.equal(await statusWith(bearer(await as.mint())), 200)
  },
)

test('an API key or a token, on one server', options, async (t) => {
  const as = await issuerOf(t, `${BASE}/mcp`)
  const setup = await started(t, as, {
    baseUrl: BASE,
    mcpServers: {
      files: { ...mock, path: '/', apiKey: 'the-key', jwt: jwtFor(as) },
    },
  })
  const endpoint = `${setup.url}/mcp`
  assert.equal(
    (await post(endpoint, initialize(), bearer('the-key'))).status,
    200,
  )
  assert.equal(
    (await post(endpoint, initialize(), { 'x-api-key': 'the-key' })).status,
    200,
  )
  assert.equal(
    (await post(endpoint, initialize(), bearer(await as.mint()))).status,
    200,
  )
  const refused = await post(endpoint, initialize(), bearer('wrong-key'))
  assert.equal(refused.status, 401)
  assert.deepEqual((await refused.json()).error, {
    code: -32001,
    message: 'Unauthorized: the token is not a signed JWT',
  })
  assert.ok(
    setup.lines.some((line) =>
      line.includes(
        'Rejected a request without a valid API key or access token: POST /mcp (the token is not a signed JWT)',
      ),
    ),
  )
  assert.ok(!setup.lines.join('\n').includes('wrong-key'))
})

test(
  'several servers on a port: each its own check, a top-level jwt overridden per server',
  options,
  async (t) => {
    const as = await issuerOf(t)
    const other = await issuerOf(t)
    const setup = await started(t, as, {
      baseUrl: BASE,
      jwt: jwtFor(as),
      healthEndpoint: '/healthz',
      mcpServers: {
        a: mock,
        b: { ...mock, jwt: jwtFor(other) },
        c: {
          ...mock,
          apiKey: 'k',
          jwt: jwtFor(as, { resource: `${BASE}/c/mcp` }),
        },
      },
    })
    const at = (server: string) => `${setup.url}/${server}/mcp`
    // Each server's own audience: the resource it is at.
    const forA = await as.mint({ aud: `${BASE}/a/mcp` })
    assert.equal((await post(at('a'), initialize(), bearer(forA))).status, 200)
    // A token for one is not for another.
    const wrong = await post(at('c'), initialize(), bearer(forA))
    assert.equal(wrong.status, 401)
    assert.equal(
      wrong.headers.get('www-authenticate'),
      `Bearer realm="supergateway", resource_metadata="${BASE}${WELL_KNOWN}/c/mcp", error="invalid_token", error_description="the token is not for this server"`,
    )
    // b takes tokens from its own issuer only.
    assert.equal(
      (
        await post(
          at('b'),
          initialize(),
          bearer(await as.mint({ aud: `${BASE}/b/mcp` })),
        )
      ).status,
      401,
    )
    assert.equal(
      (
        await post(
          at('b'),
          initialize(),
          bearer(await other.mint({ aud: `${BASE}/b/mcp` })),
        )
      ).status,
      200,
    )
    assert.equal(
      (await post(at('c'), initialize(), { 'x-api-key': 'k' })).status,
      200,
    )
    // Each one's metadata at its own URL; the root is no one's.
    for (const [server, issuer] of [
      ['a', as.issuer],
      ['b', other.issuer],
      ['c', as.issuer],
    ]) {
      const response = await fetch(`${setup.url}${WELL_KNOWN}/${server}/mcp`)
      assert.deepEqual((await response.json()).authorization_servers, [issuer])
    }
    assert.equal((await fetch(`${setup.url}${WELL_KNOWN}`)).status, 404)
    assert.equal((await fetch(`${setup.url}/healthz`)).status, 200)
  },
)

test(
  'one server with jwt among others: the root metadata is its own',
  options,
  async (t) => {
    const as = await issuerOf(t)
    const setup = await started(t, as, {
      baseUrl: BASE,
      mcpServers: {
        open: { ...mock, apiKey: 'k' },
        guarded: { ...mock, jwt: jwtFor(as) },
      },
    })
    const response = await fetch(`${setup.url}${WELL_KNOWN}`)
    assert.equal((await response.json()).resource, `${BASE}/guarded/mcp`)
  },
)

test(
  'a root metadata URL two servers have goes to neither, nor to a server at /',
  options,
  async (t) => {
    const as = await issuerOf(t)
    const setup = await started(t, as, {
      baseUrl: BASE,
      mcpServers: {
        home: { ...mock, path: '/', apiKey: 'k' },
        a: { ...mock, jwt: jwtFor(as) },
        b: { ...mock, jwt: jwtFor(as) },
      },
    })
    assert.equal((await fetch(`${setup.url}${WELL_KNOWN}`)).status, 404)
    // Each one's own still goes to it, past the server at /.
    const own = await fetch(`${setup.url}${WELL_KNOWN}/b/mcp`)
    assert.equal((await own.json()).resource, `${BASE}/b/mcp`)
  },
)

test(
  'what can’t start: a jwt the gateway can’t honour, or whose metadata URL is taken',
  options,
  async (t) => {
    const as = await issuerOf(t)
    // One that starts after all is stopped, so the test can fail and end.
    const refused = async (config: object, message: RegExp) =>
      assert.rejects(
        startSupergateway({
          config: {
            host: '127.0.0.1',
            port: 0,
            outputTransport: 'streamableHttp',
            ...config,
          } as SupergatewayConfig,
        }).then(async (gateway) => {
          await gateway.close()
          return gateway
        }),
        message,
      )
    await refused(
      { mcpServers: { a: { ...mock, jwt: jwtFor(as) } } },
      /"jwt" needs the URL clients reach this server at/,
    )
    await assert.rejects(
      startSupergateway({
        config: {
          baseUrl: BASE,
          outputTransport: 'stdio',
          mcpServers: {
            a: {
              url: 'https://r.example/mcp',
              type: 'streamableHttp',
              jwt: jwtFor(as),
            },
          },
        },
      }),
      /"jwt" applies only when supergateway listens/,
    )
    await refused(
      {
        baseUrl: BASE,
        healthEndpoint: `${WELL_KNOWN}/a/mcp`,
        mcpServers: { a: { ...mock, jwt: jwtFor(as) }, b: mock },
      },
      /"jwt" serves the resource metadata at \/\.well-known\/oauth-protected-resource\/a\/mcp, which is also the gateway's health endpoint/,
    )
    await refused(
      {
        baseUrl: BASE,
        mcpServers: {
          a: { ...mock, path: '/', jwt: jwtFor(as) },
          b: { ...mock, path: '/.well-known/oauth-protected-resource' },
        },
      },
      /"jwt" serves the resource metadata at \/\.well-known\/oauth-protected-resource\/mcp, which "b" also serves/,
    )
    await refused(
      {
        baseUrl: BASE,
        mcpServers: {
          a: {
            ...mock,
            path: '/',
            healthEndpoint: `${WELL_KNOWN}/mcp`,
            jwt: jwtFor(as),
          },
        },
      },
      /"jwt" serves the resource metadata at \/\.well-known\/oauth-protected-resource\/mcp, which this server also serves/,
    )
    await refused(
      {
        mcpServers: {
          a: {
            ...mock,
            jwt: jwtFor(as, { resource: 'https://x.example/mcp' }),
          },
          b: {
            ...mock,
            jwt: jwtFor(as, { resource: 'https://y.example/mcp' }),
          },
        },
      },
      /"jwt" serves the resource metadata at \/\.well-known\/oauth-protected-resource\/mcp, as "b" does: their resources have the same path/,
    )
  },
)

test(
  'http to another machine: warned about, even with logs off (SEP-3602)',
  options,
  async (t) => {
    const as = await issuerOf(t)
    const setup = await started(t, as, {
      baseUrl: 'http://gw.example',
      logLevel: 'none',
      mcpServers: { files: { ...mock, path: '/', jwt: jwtFor(as) } },
    })
    assert.deepEqual(
      setup.warnings.filter((line) => /not https/.test(line)),
      [
        'WARNING: "jwt" protects http://gw.example/mcp, which is not https: the tokens clients send it can be read by anyone on the way. Serve it behind https and set "baseUrl" or "resource" to the https URL.',
      ],
    )
  },
)

test(
  'the hooks are told who sent each request; never for the metadata',
  options,
  async (t) => {
    const as = await issuerOf(t, `${BASE}/mcp`)
    const requests: { path: string; auth?: SupergatewayAuth }[] = []
    const processes: (SupergatewayAuth | undefined)[] = []
    const setup = await started(
      t,
      as,
      {
        baseUrl: BASE,
        mcpServers: {
          files: { ...mock, path: '/', apiKey: 'k', jwt: jwtFor(as) },
        },
      },
      {
        onRequest: (request) => {
          requests.push({ path: request.path, auth: request.auth })
          // What a hook does with it changes nothing for the gateway.
          if (request.auth) request.auth.principal.id = 'changed'
        },
        serverProcess: (request) => {
          processes.push(request.auth)
          return request.auth ? { key: request.auth.principal.id } : undefined
        },
      },
    )
    const token = await as.mint({ sub: 'alice', scope: 'read write' })
    await post(`${setup.url}/mcp`, initialize(), bearer(token))
    await post(`${setup.url}/mcp`, initialize(), { 'x-api-key': 'k' })
    await post(`${setup.url}/mcp`, initialize())
    await fetch(`${setup.url}${WELL_KNOWN}/mcp`)
    await fetch(`${setup.url}${WELL_KNOWN}`, { method: 'OPTIONS' })
    assert.deepEqual(
      requests.map(({ path }) => path),
      ['/mcp', '/mcp', '/mcp'],
    )
    const [withToken, withKey, without] = requests
    assert.equal(withKey.auth, undefined)
    assert.equal(without.auth, undefined)
    assert.equal(withToken.auth!.principal.id, 'changed')
    // serverProcess has its own copy, untouched by what onRequest did.
    const told = processes[0]!
    assert.match(told.principal.id, /^user:[0-9a-f]{64}$/)
    assert.deepEqual(
      { ...told, principal: { ...told.principal, id: '', claims: undefined } },
      {
        principal: {
          id: '',
          type: 'user',
          issuer: as.issuer,
          subject: 'alice',
          claims: undefined,
        },
        scopes: ['read', 'write'],
        clientId: 'client-1',
      },
    )
    assert.equal(told.principal.claims?.sub, 'alice')
    // Asked for every request, as with an API key: the refusal comes after.
    assert.deepEqual(processes.slice(1), [undefined, undefined])
  },
)

test(
  'a stateful session is its user’s: another’s token can’t use or end it',
  options,
  async (t) => {
    const as = await issuerOf(t, `${BASE}/mcp`)
    const setup = await started(t, as, {
      baseUrl: BASE,
      stateful: true,
      mcpServers: {
        files: { ...mock, path: '/', apiKey: 'k', jwt: jwtFor(as) },
      },
    })
    const endpoint = `${setup.url}/mcp`
    const alice = bearer(await as.mint({ sub: 'alice' }))
    const opened = await post(endpoint, initialize(), alice)
    const session = opened.headers.get('mcp-session-id')!
    await opened.text()
    const as2 = { 'mcp-session-id': session }
    for (const other of [
      bearer(await as.mint({ sub: 'bob' })),
      { 'x-api-key': 'k' },
    ]) {
      assert.equal(
        (await post(endpoint, listTools(), { ...other, ...as2 })).status,
        404,
      )
      const ended = await fetch(endpoint, {
        method: 'DELETE',
        headers: { ...other, ...as2 },
      })
      assert.equal(ended.status, 404)
    }
    // Alice, with another of her tokens, goes on.
    const again = await post(endpoint, listTools(), {
      ...bearer(await as.mint({ sub: 'alice', jti: 'second' })),
      ...as2,
    })
    assert.equal(again.status, 200)
    assert.ok((await messagesOf(again))[0].result.tools.length > 0)
  },
)

test(
  'a client’s token is never passed to the server behind the gateway',
  options,
  async (t) => {
    const as = await issuerOf(t, `${BASE}/mcp`)
    const seen: (string | undefined)[] = []
    const upstream = await startGuardedMcp(
      (token) => {
        seen.push(token)
        return true
      },
      () => 'Bearer',
    )
    t.after(() => upstream.close())
    const setup = await started(t, as, {
      baseUrl: BASE,
      mcpServers: {
        remote: {
          url: `${upstream.origin}/mcp`,
          type: 'streamableHttp',
          path: '/',
          jwt: jwtFor(as),
        },
      },
    })
    const token = await as.mint()
    const opened = await post(`${setup.url}/mcp`, initialize(), bearer(token))
    assert.equal(opened.status, 200)
    await opened.text()
    const listed = await post(`${setup.url}/mcp`, listTools(), bearer(token))
    assert.equal((await messagesOf(listed))[0].result.tools[0].name, 'echo')
    assert.ok(seen.length > 0)
    assert.deepEqual(new Set(seen), new Set([undefined]))
  },
)

test(
  'the issuer’s keys can’t be had: 503 with Retry-After, then served once they can',
  options,
  async (t) => {
    const as = await startOAuthServer({
      jwt: { audience: `${BASE}/mcp` },
      jwksFailures: [{ status: 500 }],
    })
    t.after(() => as.close())
    const setup = await started(t, as, {
      baseUrl: BASE,
      mcpServers: { files: { ...mock, path: '/', jwt: jwtFor(as) } },
    })
    const token = await as.mint()
    const down = await post(`${setup.url}/mcp`, initialize(), bearer(token))
    assert.equal(down.status, 503)
    assert.equal(down.headers.get('retry-after'), '30')
    assert.ok(
      setup.lines.some((line) =>
        line.includes(
          `Could not fetch the keys to check access tokens with from ${as.issuer}/jwks: it answered 500 without a key set`,
        ),
      ),
    )
    // The retry comes after a few seconds.
    let status = 503
    for (let i = 0; i < 100 && status === 503; i++) {
      await delay(100)
      const response = await post(
        `${setup.url}/mcp`,
        initialize(),
        bearer(token),
      )
      status = response.status
      await response.text()
    }
    assert.equal(status, 200)
  },
)
