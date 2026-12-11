import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import {
  JwtGuard,
  authOf,
  corsOptionsOf,
  guardedMount,
  inboundJwtOf,
  insecureResource,
  jwtGuardOf,
  logJwt,
  metadataDocument,
  metadataPaths,
  onExpiry,
  requireAuth,
  serveMetadata,
  type InboundAuth,
  type InboundJwt,
  type ServerArgv,
  type TokenVerdict,
  type TokenVerifier,
} from '../src/lib/inboundAuth.js'
import { ASYMMETRIC, CLOCK_SKEW } from '../src/config/jwtSettings.js'
import { metadataOwners, type Mount } from '../src/lib/serve.js'
import type { HookRequest } from '../src/lib/hooks.js'

// The `jwt` check around a server, with a verifier the test answers for:
// how a server's settings resolve, its resource metadata, the challenges,
// and how API keys and tokens combine. jwtVerifier.test.ts has the token
// checks themselves.

const issuer = 'https://as.example'
const WELL_KNOWN = '/.well-known/oauth-protected-resource'

const resolved = (argv: ServerArgv, node = '24.0.0') => {
  const result = inboundJwtOf(argv, node)
  assert.ok('jwt' in result && result.jwt, JSON.stringify(result))
  return result.jwt
}

const http = (jwt: object, more: Partial<ServerArgv> = {}): ServerArgv => ({
  jwt,
  outputTransport: 'streamableHttp',
  streamableHttpPath: '/mcp',
  ssePath: '/sse',
  messagePath: '/message',
  ...more,
})

const auth: InboundAuth = {
  principal: {
    id: 'user:abc',
    type: 'user',
    issuer,
    subject: 'alice',
    claims: { sub: 'alice' },
  },
  scopes: ['read'],
  clientId: 'c',
}

// A verdict letting `auth` in, with an hour to go.
const letIn = (who: InboundAuth = auth): TokenVerdict => ({
  auth: who,
  expires: Date.now() + 3600000,
})

test('no jwt: nothing to resolve', () => {
  assert.deepEqual(inboundJwtOf({ outputTransport: 'sse' }), {})
})

test('the resource: configured, or baseUrl and the endpoint the transport serves', () => {
  const at = (more: Partial<ServerArgv>, settings: object = { issuer }) =>
    resolved(http(settings, more)).resource
  assert.equal(at({ baseUrl: 'https://gw.example' }), 'https://gw.example/mcp')
  assert.equal(at({ baseUrl: 'https://gw.example/' }), 'https://gw.example/mcp')
  assert.equal(
    at({ baseUrl: 'https://gw.example/base//' }),
    'https://gw.example/base/mcp',
  )
  assert.equal(
    at({ baseUrl: 'https://gw.example', outputTransport: 'sse' }),
    'https://gw.example/sse',
  )
  assert.equal(
    at({ baseUrl: 'https://gw.example', outputTransport: 'ws' }),
    'https://gw.example/message',
  )
  assert.equal(
    at({ baseUrl: 'http://127.0.0.1:8000' }),
    'http://127.0.0.1:8000/mcp',
  )
  // A configured one wins over baseUrl.
  assert.equal(
    at(
      { baseUrl: 'https://gw.example' },
      { issuer, resource: 'https://public.example/x/mcp' },
    ),
    'https://public.example/x/mcp',
  )
})

test('no resource can be said: an error that says what to set', () => {
  for (const baseUrl of [undefined, '', 'not a url', 'ftp://gw.example'])
    assert.deepEqual(
      inboundJwtOf(http({ issuer }, { baseUrl }), '24.0.0'),
      {
        error:
          'Error: "jwt" needs the URL clients reach this server at, to check that tokens are for it: set "baseUrl" (such as "https://mcp.example.com"), or "resource" in "jwt" (the whole URL, such as "https://mcp.example.com/mcp")',
      },
      String(baseUrl),
    )
  assert.match(
    (
      inboundJwtOf(http({ issuer }, { outputTransport: 'sse' }), '24.0.0') as {
        error: string
      }
    ).error,
    /such as "https:\/\/mcp\.example\.com\/sse"/,
  )
})

test('only a listening server, and only on Node 20 or later', () => {
  assert.deepEqual(
    inboundJwtOf(http({ issuer }, { outputTransport: 'stdio' }), '24.0.0'),
    {
      error:
        'Error: "jwt" applies only when supergateway listens (SSE, WebSocket or Streamable HTTP output); a server bridged to stdio has one client, the process that started it',
    },
  )
  const argv = http({ issuer, resource: 'https://gw.example/mcp' })
  assert.deepEqual(inboundJwtOf(argv, '18.20.4'), {
    error: 'Error: "jwt" needs Node 20 or later',
  })
  assert.deepEqual(inboundJwtOf(argv, '19.9.0'), {
    error: 'Error: "jwt" needs Node 20 or later',
  })
  assert.ok('jwt' in inboundJwtOf(argv, '20.0.0'))
  // This process's own version, by default.
  assert.ok('jwt' in inboundJwtOf(argv))
})

test('the defaults: audience the resource, servers the issuers, every asymmetric algorithm, a minute', () => {
  assert.deepEqual(
    resolved(http({ issuer }, { baseUrl: 'https://gw.example' })),
    {
      issuers: [issuer],
      audiences: ['https://gw.example/mcp'],
      resource: 'https://gw.example/mcp',
      requiredScopes: [],
      authorizationServers: [issuer],
      algorithms: ASYMMETRIC,
      clockSkew: CLOCK_SKEW,
      metadataPath: `${WELL_KNOWN}/mcp`,
      metadataUrl: `https://gw.example${WELL_KNOWN}/mcp`,
    },
  )
})

test('every setting, as resolved', () => {
  assert.deepEqual(
    resolved(
      http({
        issuer: [issuer, 'https://b.example'],
        audience: 'api://gw',
        jwksUrl: 'https://as.example/keys',
        requiredScopes: ['a', 'b c'],
        resource: 'https://gw.example:8443/team/mcp/',
        authorizationServers: 'https://login.example',
        resourceName: 'Files',
        resourceDocumentation: 'https://docs.example',
        algorithms: ['RS256'],
        clockSkew: 0,
      }),
    ),
    {
      issuers: [issuer, 'https://b.example'],
      jwksUrl: 'https://as.example/keys',
      audiences: ['api://gw'],
      resource: 'https://gw.example:8443/team/mcp/',
      requiredScopes: ['a', 'b', 'c'],
      authorizationServers: ['https://login.example'],
      resourceName: 'Files',
      resourceDocumentation: 'https://docs.example',
      algorithms: ['RS256'],
      clockSkew: 0,
      // The path inserted, without its trailing slash (RFC 9728 §3.1).
      metadataPath: `${WELL_KNOWN}/team/mcp`,
      metadataUrl: `https://gw.example:8443${WELL_KNOWN}/team/mcp`,
    },
  )
})

test('a resource at the root has its metadata at the root alone', () => {
  for (const resource of ['https://gw.example', 'https://gw.example/']) {
    const jwt = resolved(http({ issuer, resource }))
    assert.equal(jwt.metadataPath, WELL_KNOWN)
    assert.deepEqual(metadataPaths(jwt), [WELL_KNOWN])
  }
  assert.deepEqual(
    metadataPaths(resolved(http({ issuer, resource: 'https://gw.example/a' }))),
    [`${WELL_KNOWN}/a`, WELL_KNOWN],
  )
})

test('the metadata document: what RFC 9728 asks, and only what is set', () => {
  const minimal = resolved(http({ issuer, resource: 'https://gw.example/mcp' }))
  assert.deepEqual(metadataDocument(minimal), {
    resource: 'https://gw.example/mcp',
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
  })
  const full = resolved(
    http({
      issuer,
      resource: 'https://gw.example/mcp',
      requiredScopes: 'mcp:read mcp:write',
      authorizationServers: ['https://a.example', 'https://b.example'],
      resourceName: 'Files',
      resourceDocumentation: 'https://docs.example/files',
    }),
  )
  assert.deepEqual(metadataDocument(full), {
    resource: 'https://gw.example/mcp',
    authorization_servers: ['https://a.example', 'https://b.example'],
    scopes_supported: ['mcp:read', 'mcp:write'],
    bearer_methods_supported: ['header'],
    resource_name: 'Files',
    resource_documentation: 'https://docs.example/files',
  })
})

test('a resource on plain http to another machine is warned about (SEP-3602)', () => {
  const of = (resource: string) =>
    insecureResource(resolved(http({ issuer, resource })))
  for (const resource of [
    'https://gw.example/mcp',
    'http://127.0.0.1:8000/mcp',
    'http://localhost/mcp',
    'http://[::1]:8000/mcp',
  ])
    assert.equal(of(resource), undefined, resource)
  assert.equal(
    of('http://gw.example/mcp'),
    'WARNING: "jwt" protects http://gw.example/mcp, which is not https: the tokens clients send it can be read by anyone on the way. Serve it behind https and set "baseUrl" or "resource" to the https URL.',
  )
})

test('the startup line: issuers, audiences, and scopes when some are required', () => {
  const lines: string[] = []
  const logger = { info: (line: string) => lines.push(line), error() {} }
  logJwt(logger, undefined)
  logJwt(logger, resolved(http({ issuer, resource: 'https://gw.example/mcp' })))
  logJwt(
    logger,
    resolved(
      http({
        issuer: [issuer, 'https://b.example'],
        audience: ['x', 'y'],
        requiredScopes: 'r w',
        resource: 'https://gw.example/mcp',
      }),
    ),
  )
  assert.deepEqual(lines, [
    '  - Access token: required (issued by https://as.example for https://gw.example/mcp)',
    '  - Access token: required (issued by https://as.example, https://b.example for x, y, with scope r w)',
  ])
})

// An app with the metadata, and a route the guard protects, on loopback.
const served = async (
  t: TestContext,
  jwt: InboundJwt | undefined,
  middleware: express.RequestHandler,
) => {
  const app = express()
  serveMetadata(app, jwt)
  app.use(middleware)
  app.post('/mcp', (req, res) => {
    res.json({ auth: authOf(req) ?? null })
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(resolve)
      }),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

// A guard whose verifier gives `verdict`, counting what it is asked.
const guarded = (
  jwt: InboundJwt,
  apiKeys: string[],
  verdict: TokenVerdict | (() => Promise<TokenVerdict>),
) => {
  const lines: string[] = []
  const asked: (string | undefined)[] = []
  let loads = 0
  const verifier: TokenVerifier = {
    verify: async (authorization) => {
      asked.push(authorization)
      return typeof verdict === 'function' ? verdict() : verdict
    },
  }
  const guard = new JwtGuard(
    jwt,
    apiKeys,
    {
      info: (line: string) => lines.push(line),
      error: (...a: unknown[]) => lines.push(a.join(' ')),
    },
    async () => {
      loads++
      return verifier
    },
  )
  return { guard, lines, asked, loads: () => loads }
}

const jwtAt = (settings: object = {}) =>
  resolved(http({ issuer, resource: 'https://gw.example/mcp', ...settings }))

test('the metadata is served at the inserted URL and the root, to any origin, before any check', async (t) => {
  const jwt = jwtAt({ requiredScopes: 'read' })
  const { guard } = guarded(jwt, [], { refusal: { status: 401, reason: 'x' } })
  const url = await served(t, jwt, guard.require)
  for (const path of [`${WELL_KNOWN}/mcp`, WELL_KNOWN]) {
    const response = await fetch(`${url}${path}`, {
      headers: { origin: 'https://claude.ai' },
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('access-control-allow-origin'), '*')
    assert.equal(response.headers.get('cache-control'), 'max-age=3600')
    assert.match(response.headers.get('content-type')!, /^application\/json/)
    assert.deepEqual(await response.json(), metadataDocument(jwt))
    const preflight = await fetch(`${url}${path}`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://claude.ai',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'mcp-protocol-version',
      },
    })
    assert.equal(preflight.status, 204)
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*')
    assert.equal(
      preflight.headers.get('access-control-allow-methods'),
      'GET, OPTIONS',
    )
    assert.equal(preflight.headers.get('access-control-allow-headers'), '*')
  }
  const head = await fetch(`${url}${WELL_KNOWN}`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('access-control-allow-origin'), '*')
  // Another method on it is the guard's.
  assert.equal(
    (await fetch(`${url}${WELL_KNOWN}/mcp`, { method: 'POST' })).status,
    401,
  )
})

test('a resource path is matched as it is, never as a route pattern', async (t) => {
  const jwt = resolved(
    http({ issuer, resource: 'https://gw.example/:tenant/(mcp)*' }),
  )
  const { guard } = guarded(jwt, [], { refusal: { status: 401, reason: 'x' } })
  const url = await served(t, jwt, guard.require)
  assert.equal(jwt.metadataPath, `${WELL_KNOWN}/:tenant/(mcp)*`)
  assert.equal((await fetch(`${url}${jwt.metadataPath}`)).status, 200)
  for (const path of [`${WELL_KNOWN}/acme/(mcp)*`, `${WELL_KNOWN}/:tenant/mcp`])
    assert.equal((await fetch(`${url}${path}`)).status, 401, path)
})

test('without jwt, no metadata is served', async (t) => {
  const url = await served(t, undefined, (_req, _res, next) => next())
  assert.equal((await fetch(`${url}${WELL_KNOWN}`)).status, 404)
})

test('no token: 401 with the challenge that says where the metadata is', async (t) => {
  const jwt = jwtAt()
  const { guard, lines } = guarded(jwt, [], {
    refusal: { status: 401, reason: 'no access token was sent' },
  })
  const url = await served(t, jwt, guard.require)
  const response = await fetch(`${url}/mcp?token=SECRET`, { method: 'POST' })
  assert.equal(response.status, 401)
  assert.equal(
    response.headers.get('www-authenticate'),
    `Bearer realm="supergateway", resource_metadata="https://gw.example${WELL_KNOWN}/mcp"`,
  )
  assert.equal(response.headers.get('retry-after'), null)
  assert.deepEqual(await response.json(), {
    jsonrpc: '2.0',
    error: {
      code: -32001,
      message: 'Unauthorized: a valid access token is required',
    },
    id: null,
  })
  // The path only, and why.
  assert.deepEqual(lines, [
    'Rejected a request without a valid access token: POST /mcp (no access token was sent)',
  ])
})

test('a bad token: 401 invalid_token, with what is wrong; scopes needed are named', async (t) => {
  const jwt = jwtAt({ requiredScopes: 'mcp:read mcp:write' })
  const { guard } = guarded(jwt, [], {
    refusal: {
      status: 401,
      error: 'invalid_token',
      reason: 'the token has expired',
    },
  })
  const url = await served(t, jwt, guard.require)
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { authorization: 'Bearer SECRET.TOKEN.HERE' },
  })
  assert.equal(response.status, 401)
  assert.equal(
    response.headers.get('www-authenticate'),
    `Bearer realm="supergateway", resource_metadata="https://gw.example${WELL_KNOWN}/mcp", scope="mcp:read mcp:write", error="invalid_token", error_description="the token has expired"`,
  )
  assert.deepEqual((await response.json()).error, {
    code: -32001,
    message: 'Unauthorized: the token has expired',
  })
})

test('a token without a scope it needs: 403 insufficient_scope', async (t) => {
  const jwt = jwtAt({ requiredScopes: 'admin' })
  const { guard, lines } = guarded(jwt, ['k'], {
    refusal: {
      status: 403,
      error: 'insufficient_scope',
      reason: 'the token lacks the scope admin',
    },
  })
  const url = await served(t, jwt, guard.require)
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { authorization: 'Bearer a.b.c' },
  })
  assert.equal(response.status, 403)
  assert.equal(
    response.headers.get('www-authenticate'),
    `Bearer realm="supergateway", resource_metadata="https://gw.example${WELL_KNOWN}/mcp", scope="admin", error="insufficient_scope", error_description="the token lacks the scope admin"`,
  )
  assert.deepEqual((await response.json()).error, {
    code: -32001,
    message: 'Forbidden: the token lacks the scope admin',
  })
  assert.deepEqual(lines, [
    'Rejected a request without a valid API key or access token: POST /mcp (the token lacks the scope admin)',
  ])
})

test('keys that can’t be had: 503 with Retry-After and no challenge', async (t) => {
  const jwt = jwtAt()
  const { guard } = guarded(jwt, [], {
    refusal: {
      status: 503,
      reason: "the issuer's keys can't be had",
      retryAfter: 30,
    },
  })
  const url = await served(t, jwt, guard.require)
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { authorization: 'Bearer a.b.c' },
  })
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('retry-after'), '30')
  assert.equal(response.headers.get('www-authenticate'), null)
  assert.deepEqual((await response.json()).error, {
    code: -32000,
    message:
      "The access token could not be checked: the issuer's keys can't be had",
  })
})

test('a verifier that fails, or can’t be loaded: 500, never let in', async (t) => {
  const jwt = jwtAt()
  const failing = guarded(jwt, [], async () => {
    throw new Error('SECRET boom')
  })
  const url = await served(t, jwt, failing.guard.require)
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { authorization: 'Bearer a.b.c' },
  })
  assert.equal(response.status, 500)
  assert.equal(response.headers.get('www-authenticate'), null)
  assert.deepEqual((await response.json()).error, {
    code: -32000,
    message:
      'The access token could not be checked: the token could not be checked',
  })
  assert.match(
    failing.lines[0],
    /^Could not check an access token: Error: SECRET boom/,
  )
  assert.equal(
    failing.lines[1],
    'Rejected a request without a valid access token: POST /mcp (the token could not be checked)',
  )

  const lines: string[] = []
  const unloadable = new JwtGuard(
    jwt,
    [],
    {
      info: (line: string) => lines.push(line),
      error: (line: string) => lines.push(line),
    },
    () => Promise.reject(new Error('no jose')),
  )
  const verdict = await unloadable.verdict({ headers: {} } as IncomingMessage)
  assert.deepEqual(verdict, {
    refusal: { status: 500, reason: 'the token could not be checked' },
  })
})

test('a token let in: on to the route, which knows who sent it', async (t) => {
  const jwt = jwtAt()
  const { guard, asked } = guarded(jwt, [], letIn())
  const url = await served(t, jwt, guard.require)
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: { authorization: 'Bearer a.b.c' },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { auth })
  assert.deepEqual(asked, ['Bearer a.b.c'])
})

test('an API key or a token: a key is taken first, with no verifier loaded and no principal', async (t) => {
  const jwt = jwtAt()
  const { guard, asked, loads } = guarded(jwt, ['the-key'], letIn())
  const url = await served(t, jwt, guard.require)
  for (const headers of [
    { authorization: 'Bearer the-key' },
    { 'x-api-key': 'the-key' },
  ]) {
    const response = await fetch(`${url}/mcp`, { method: 'POST', headers })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { auth: null })
  }
  assert.equal(loads(), 0)
  assert.deepEqual(asked, [])
  // Not a key: the token is checked, by a verifier loaded once.
  for (let i = 0; i < 2; i++) {
    const response = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer a.b.c', 'x-api-key': 'wrong' },
    })
    assert.deepEqual(await response.json(), { auth })
  }
  assert.equal(loads(), 1)
})

test('each request is checked once, however many ask', async () => {
  const jwt = jwtAt()
  const { guard, asked } = guarded(jwt, [], letIn())
  const req = { headers: { authorization: 'Bearer a.b.c' } } as IncomingMessage
  const [a, b, c] = await Promise.all([
    guard.verdict(req),
    guard.authenticate(req),
    guard.verdict(req),
  ])
  assert.equal((a as { auth: InboundAuth }).auth, auth)
  assert.deepEqual(b, auth)
  assert.equal(a, c)
  assert.equal(asked.length, 1)
  assert.equal(authOf(req), auth)
  // Refused, or let in by a key: no one.
  const refused = guarded(jwt, ['k'], { refusal: { status: 401, reason: 'x' } })
  const other = { headers: {} } as IncomingMessage
  assert.equal(await refused.guard.authenticate(other), undefined)
  assert.equal(authOf(other), undefined)
  const keyed = { headers: { 'x-api-key': 'k' } } as IncomingMessage
  assert.equal(await refused.guard.authenticate(keyed), undefined)
})

test('a WebSocket upgrade: let in, or refused with the same answer', async () => {
  const jwt = jwtAt({ requiredScopes: 'read' })
  const upgrade = (guard: JwtGuard) =>
    new Promise<unknown[]>((resolve) =>
      guard.verifyClient(
        {
          req: {
            method: 'GET',
            url: '/message?x=1',
            headers: { authorization: 'Bearer a.b.c' },
          } as IncomingMessage,
          origin: '',
          secure: false,
        },
        (...args: unknown[]) => resolve(args),
      ),
    )
  assert.deepEqual(await upgrade(guarded(jwt, [], letIn()).guard), [true])
  const refused = guarded(jwt, [], {
    refusal: {
      status: 401,
      error: 'invalid_token',
      reason: 'the token has expired',
    },
  })
  const [ok, status, body, headers] = await upgrade(refused.guard)
  assert.equal(ok, false)
  assert.equal(status, 401)
  assert.deepEqual(JSON.parse(body as string).error, {
    code: -32001,
    message: 'Unauthorized: the token has expired',
  })
  assert.deepEqual(headers, {
    'Content-Type': 'application/json',
    'WWW-Authenticate': `Bearer realm="supergateway", resource_metadata="https://gw.example${WELL_KNOWN}/mcp", scope="read", error="invalid_token", error_description="the token has expired"`,
  })
  assert.deepEqual(refused.lines, [
    'Rejected a request without a valid access token: GET /message (the token has expired)',
  ])
})

test('without jwt: the API key check there always was, and nothing for the mount', async (t) => {
  const lines: string[] = []
  const logger = { info: (line: string) => lines.push(line), error() {} }
  assert.equal(jwtGuardOf(['k'], undefined, logger), undefined)
  assert.deepEqual(guardedMount(undefined), {})
  const url = await served(t, undefined, requireAuth(['k'], undefined, logger))
  const response = await fetch(`${url}/mcp`, { method: 'POST' })
  assert.equal(response.status, 401)
  assert.equal(
    response.headers.get('www-authenticate'),
    'Bearer realm="supergateway"',
  )
  assert.deepEqual(
    (await response.json()).error.message,
    'Unauthorized: a valid API key is required',
  )
  assert.deepEqual(lines, [
    'Rejected a request without a valid API key: POST /mcp',
  ])
  // With jwt, the guard's own.
  const guard = jwtGuardOf([], jwtAt(), logger)!
  assert.ok(guard instanceof JwtGuard)
  assert.equal(requireAuth([], guard, logger), guard.require)
  const mount = guardedMount(guard)
  assert.deepEqual(mount.metadataPaths, [`${WELL_KNOWN}/mcp`, WELL_KNOWN])
})

test('which server answers each metadata URL on a shared port', () => {
  const mount = (name: string, paths?: string[]) =>
    ({ path: `/${name}`, metadataPaths: paths, name }) as unknown as Mount
  const a = mount('a', [`${WELL_KNOWN}/a/mcp`, WELL_KNOWN])
  const b = mount('b', [`${WELL_KNOWN}/b/mcp`, WELL_KNOWN])
  const plain = mount('plain')
  // One: the root is its too.
  assert.deepEqual(
    [...metadataOwners([a, plain])],
    [
      [`${WELL_KNOWN}/a/mcp`, a],
      [WELL_KNOWN, a],
    ],
  )
  // Two: the root is no one's.
  assert.deepEqual(
    [...metadataOwners([a, b])],
    [
      [`${WELL_KNOWN}/a/mcp`, a],
      [`${WELL_KNOWN}/b/mcp`, b],
      [WELL_KNOWN, undefined],
    ],
  )
  // A server whose resource is the root keeps it, whoever else would have it.
  const root = mount('root', [WELL_KNOWN])
  for (const mounts of [
    [a, root, b],
    [root, a],
    [a, root],
  ])
    assert.equal(metadataOwners(mounts).get(WELL_KNOWN), root)
  assert.equal(metadataOwners([plain]).size, 0)
  assert.equal(metadataOwners([]).size, 0)
})

test('a session is its opener’s: the same principal, in the same partition', async () => {
  const { claim, belongs } = await import('../src/lib/hooks.js')
  const jwt = jwtAt()
  const as = (subject: string): InboundAuth => ({
    ...auth,
    principal: { ...auth.principal, id: `user:${subject}`, subject },
  })
  const request = async (who?: string) => {
    const req = { headers: {} } as IncomingMessage
    if (who) await guarded(jwt, [], letIn(as(who))).guard.verdict(req)
    return req
  }
  const session = {}
  claim(session, await request('alice'))
  assert.equal(belongs(session, await request('alice')), true)
  assert.equal(belongs(session, await request('bob')), false)
  assert.equal(belongs(session, await request()), false)
  // One opened with no token, by a key or on an open server, is no user's.
  const open = {}
  claim(open, await request())
  assert.equal(belongs(open, await request()), true)
  assert.equal(belongs(open, await request('alice')), false)
  assert.equal(belongs({}, await request()), false)
})

test('the hooks around a mount: told who, and never shown its metadata', async (t) => {
  const { hookedMount } = await import('../src/lib/hooks.js')
  const jwt = jwtAt()
  const who: InboundAuth = {
    ...auth,
    principal: {
      ...auth.principal,
      claims: { sub: 'alice', groups: ['a', { b: null }], roles: [] },
    },
  }
  const { guard } = guarded(jwt, [], async () => letIn(who))
  const inner = express()
  serveMetadata(inner, jwt)
  inner.use((_req, res) => {
    res.send('served')
  })
  const seen: { method: string; path: string; auth?: InboundAuth }[] = []
  const chosen: HookRequest[] = []
  const tries: string[] = []
  const mount = hookedMount(
    {
      app: inner,
      path: '/',
      listening() {},
      close: async () => {},
      status: () => ({}) as never,
      ...guardedMount(guard),
    },
    {
      request: async (request) => {
        seen.push(request)
        request.headers['x-chosen'] = 'by the request hook'
        // Who sent it can't be changed, however deep.
        if (request.auth)
          for (const change of [
            () => (request.auth!.principal.id = 'user:mallory'),
            () => request.auth!.scopes.push('admin'),
            () =>
              ((request.auth!.principal.claims!.groups as string[])[0] = 'x'),
            () => {
              ;(
                (request.auth!.principal.claims!.groups as object[])[1] as {
                  b: unknown
                }
              ).b = 1
            },
          ])
            tries.push(
              assert.throws(change, TypeError) === undefined ? 'refused' : '',
            )
        return undefined
      },
      serverProcess: (request) => {
        chosen.push(request)
        return undefined
      },
    },
    ['/healthz'],
  )
  const url = await served(t, undefined, mount.app)
  for (const [method, path] of [
    ['GET', '/healthz'],
    ['POST', '/healthz'],
    ['GET', `${WELL_KNOWN}/mcp`],
    ['HEAD', `${WELL_KNOWN}/mcp`],
    ['OPTIONS', `${WELL_KNOWN}/mcp`],
    ['GET', WELL_KNOWN],
    ['HEAD', WELL_KNOWN],
    ['POST', WELL_KNOWN],
    ['POST', '/mcp'],
  ])
    await (await fetch(`${url}${path}`, { method })).text()
  assert.deepEqual(
    seen.map(({ method, path }) => `${method} ${path}`),
    ['POST /healthz', `POST ${WELL_KNOWN}`, 'POST /mcp'],
  )
  assert.deepEqual(tries, Array(12).fill('refused'))
  // One request for both hooks, as always: what the request hook added
  // reaches the serverProcess hook; who sent it is as the token said.
  assert.equal(chosen[2], seen[2])
  assert.equal(chosen[2].headers['x-chosen'], 'by the request hook')
  assert.deepEqual(chosen[2].auth, who)
  assert.notEqual(chosen[2].auth, who)
})

test('a token’s connection ends when the token expires, the skew past; never without one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000000 })
  const jwt = jwtAt()
  const ended: string[] = []
  const opened = async (expires: number, name: string) => {
    const req = { headers: {} } as IncomingMessage
    await guarded(jwt, [], { auth, expires }).guard.verdict(req)
    return onExpiry(req, () => ended.push(name))
  }
  await opened(1000000 + 5000, 'soon')
  const cancel = await opened(1000000 + 5000, 'cancelled')
  // Past setTimeout's longest wait, which would otherwise fire at once.
  const waits = t.mock.method(globalThis, 'setTimeout')
  await opened(1000000 + 2 ** 31 + 5000, 'late')
  assert.equal(waits.mock.calls.at(-1)!.arguments[1], 2 ** 31 - 1)
  waits.mock.restore()
  // No token, as with an API key: nothing.
  onExpiry({}, () => ended.push('no token'))
  cancel()
  t.mock.timers.tick(4999)
  assert.deepEqual(ended, [])
  t.mock.timers.tick(1)
  assert.deepEqual(ended, ['soon'])
  t.mock.timers.tick(2 ** 31 - 1)
  assert.deepEqual(ended, ['soon'])
  t.mock.timers.tick(5000)
  assert.deepEqual(ended, ['soon', 'late'])
  t.mock.timers.tick(2 ** 31)
  assert.deepEqual(ended, ['soon', 'late'])
})

test('a token’s connection is not ended before it expires, though the timer fires early', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let now = 1000000
  t.mock.method(Date, 'now', () => now)
  const req = { headers: {} } as IncomingMessage
  await guarded(jwtAt(), [], { auth, expires: now + 5000 }).guard.verdict(req)
  const ended: string[] = []
  onExpiry(req, () => ended.push('ended'))
  // The timer is due, but the clock is a millisecond short of the expiry.
  now += 4999
  t.mock.timers.tick(5000)
  assert.deepEqual(ended, [])
  now += 1
  t.mock.timers.tick(1)
  assert.deepEqual(ended, ['ended'])
})

test('CORS: with jwt, a browser client may read the challenge; without, as always', () => {
  const origin = ['https://app.example']
  assert.deepEqual(corsOptionsOf(origin, [], undefined), { origin })
  assert.deepEqual(corsOptionsOf(origin, ['Mcp-Session-Id'], undefined), {
    origin,
    exposedHeaders: ['Mcp-Session-Id'],
  })
  assert.deepEqual(corsOptionsOf(origin, [], jwtAt()), {
    origin,
    exposedHeaders: ['WWW-Authenticate'],
  })
  assert.deepEqual(corsOptionsOf(origin, ['Mcp-Session-Id'], jwtAt()), {
    origin,
    exposedHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'],
  })
})
