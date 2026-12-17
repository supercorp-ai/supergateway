import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { startSupergateway, type SupergatewayConfig } from 'supergateway'
import {
  isCredentialLike,
  withholdUntilAdmitted,
  withoutCredentials,
} from '../src/lib/headers.js'
import { startOAuthServer } from './helpers/oauth-server.js'
import {
  gatewayTimeout,
  initialize,
  launchGateway,
  peerCommand,
  requestTimeout,
  unusedPort,
} from './helpers/gateway-process.js'

/**
 * A server with keys or tokens answers some requests before its check has
 * let them in: the refusal itself (401, or 403 and the others with `jwt`),
 * a CORS preflight, a health check. Those answers go without the configured
 * headers (--header, --oauth2Bearer, `headers`) that may hold a credential,
 * matched broadly, and keep every other one, so a browser client can still
 * read a refusal through the CORS headers configured for it. An answer to a
 * request the check let in has every configured header, as before; and a
 * server without keys or tokens is exactly as before.
 */

const options = { timeout: gatewayTimeout(60000) }
const KEY = 'the-key'
const BEARER = 'configured-bearer'

// Configured as an operator might: credentials the segment rule misses,
// and the headers a browser client needs to read a refusal.
const CREDENTIALS: Record<string, string> = {
  'X-JFrog-Art-Api': 'art',
  'X-Honeycomb-Team': 'hc',
  'X-AccessToken': 'at',
  'X-JWT': 'jwt',
  'X-Api-Key': 'upstream',
}
const OTHERS: Record<string, string> = {
  'X-Deployment': 'blue',
  'Access-Control-Allow-Credentials': 'true',
  'Access-Control-Max-Age': '600',
}
const headerFlags = Object.entries({ ...CREDENTIALS, ...OTHERS }).flatMap(
  ([name, value]) => ['--header', `${name}: ${value}`],
)

const timeout = () => AbortSignal.timeout(requestTimeout(10000))

// Every configured header but those that may hold a credential.
const withheld = (response: Response, label: string) => {
  assert.equal(response.headers.get('authorization'), null, label)
  for (const name of Object.keys(CREDENTIALS))
    assert.equal(response.headers.get(name), null, `${label}: ${name}`)
  for (const [name, value] of Object.entries(OTHERS))
    assert.equal(response.headers.get(name), value, `${label}: ${name}`)
}

// Every configured header, as before.
const everyOne = (response: Response, label: string, bearer = BEARER) => {
  assert.equal(response.headers.get('authorization'), `Bearer ${bearer}`, label)
  for (const [name, value] of Object.entries({ ...CREDENTIALS, ...OTHERS }))
    assert.equal(response.headers.get(name), value, `${label}: ${name}`)
}

const post = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(initialize()),
    signal: timeout(),
  })

const preflight = (url: string) =>
  fetch(url, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, x-api-key',
    },
    signal: timeout(),
  })

test('which configured headers may hold a credential', () => {
  for (const name of [
    'Authorization',
    'authorization',
    'X-API-Key',
    'x_api_key',
    'X-JFrog-Art-Api',
    'X-Honeycomb-Team',
    'X-AccessToken',
    'X-JWT',
    'Cookie',
    'Set-Cookie',
    'X-Session',
    'X-Signature',
    'X-Password',
    'X-Bearer',
    'X-Private-Thing',
    'X-Client-Secret',
  ])
    assert.equal(isCredentialLike(name), true, name)
  for (const name of [
    'X-Deployment',
    'Cache-Control',
    'Content-Security-Policy',
    // What a browser reads to use a refusal: kept, whatever it contains.
    'Access-Control-Allow-Origin',
    'Access-Control-Allow-Credentials',
    'access-control-expose-headers',
    'WWW-Authenticate',
    'Proxy-Authenticate',
  ])
    assert.equal(isCredentialLike(name), false, name)
  assert.deepEqual(
    withoutCredentials({
      'X-Deployment': 'blue',
      'X-JWT': 'jwt',
      'Access-Control-Allow-Origin': '*',
    }),
    { 'X-Deployment': 'blue', 'Access-Control-Allow-Origin': '*' },
  )
})

test('withheld headers go only from an answer written before admission', async (t) => {
  const server = createServer((req, res: ServerResponse) => {
    res.setHeader('X-Before', 'b')
    res.setHeader('X-Secret', 's')
    res.setHeader('X-After', 'a')
    const admit = withholdUntilAdmitted(res, ['X-Secret'])
    if (req.url === '/admitted') admit()
    // A refusal names its own headers; any other answer leaves Node to.
    if (req.url === '/refused') res.writeHead(401, { 'X-Own': 'o' }).end('no')
    else res.end('ok')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const answer = async (path: string) => {
    const response = await fetch(`${base}${path}`, { signal: timeout() })
    return {
      status: response.status,
      body: await response.text(),
      // Sorted by fetch.
      headers: [...response.headers].filter(([name]) => name.startsWith('x-')),
    }
  }

  assert.deepEqual(await answer('/refused'), {
    status: 401,
    body: 'no',
    headers: [
      ['x-after', 'a'],
      ['x-before', 'b'],
      ['x-own', 'o'],
    ],
  })
  assert.deepEqual(await answer('/implicit'), {
    status: 200,
    body: 'ok',
    headers: [
      ['x-after', 'a'],
      ['x-before', 'b'],
    ],
  })
  assert.deepEqual(await answer('/admitted'), {
    status: 200,
    body: 'ok',
    headers: [
      ['x-after', 'a'],
      ['x-before', 'b'],
      ['x-secret', 's'],
    ],
  })
})

for (const stateful of [false, true])
  test(
    `Streamable HTTP${stateful ? ' (stateful)' : ''} with --apiKey: a refusal, a preflight and a health check go without credential headers`,
    options,
    async (t) => {
      const port = await unusedPort()
      const gateway = launchGateway(t, [
        '--stdio',
        peerCommand,
        '--outputTransport',
        'streamableHttp',
        ...(stateful ? ['--stateful'] : []),
        '--port',
        String(port),
        '--apiKey',
        KEY,
        '--oauth2Bearer',
        BEARER,
        '--cors',
        '--healthEndpoint',
        '/healthz',
        ...headerFlags,
      ])
      await gateway.ready()
      const base = `http://127.0.0.1:${port}`

      const refused = await post(`${base}/mcp`)
      assert.equal(refused.status, 401)
      assert.equal(
        refused.headers.get('www-authenticate'),
        'Bearer realm="supergateway"',
      )
      await refused.text()
      withheld(refused, 'a refusal')

      const wrong = await post(`${base}/mcp`, { 'x-api-key': 'not-it' })
      assert.equal(wrong.status, 401)
      await wrong.text()
      withheld(wrong, 'a refusal of the wrong key')

      const health = await fetch(`${base}/healthz`, { signal: timeout() })
      assert.equal(health.status, 200)
      await health.text()
      withheld(health, 'a health check')

      const preflighted = await preflight(`${base}/mcp`)
      assert.equal(preflighted.status, 204)
      await preflighted.text()
      withheld(preflighted, 'a preflight')

      const served = await post(`${base}/mcp`, { 'x-api-key': KEY })
      assert.equal(served.status, 200)
      await served.text()
      everyOne(served, 'a request with the key')
    },
  )

test(
  'Streamable HTTP without a key: every configured header on every answer, as before',
  options,
  async (t) => {
    const port = await unusedPort()
    const gateway = launchGateway(t, [
      '--stdio',
      peerCommand,
      '--outputTransport',
      'streamableHttp',
      '--port',
      String(port),
      '--oauth2Bearer',
      BEARER,
      '--cors',
      '--healthEndpoint',
      '/healthz',
      ...headerFlags,
    ])
    await gateway.ready()
    const base = `http://127.0.0.1:${port}`
    const health = await fetch(`${base}/healthz`, { signal: timeout() })
    await health.text()
    everyOne(health, 'a health check')
    const preflighted = await preflight(`${base}/mcp`)
    await preflighted.text()
    everyOne(preflighted, 'a preflight')
    const served = await post(`${base}/mcp`)
    assert.equal(served.status, 200)
    await served.text()
    everyOne(served, 'a request')
  },
)

for (const keyed of [false, true])
  test(
    `SSE ${keyed ? 'with' : 'without'} --apiKey: the health check ${keyed ? 'goes without' : 'has'} credential headers`,
    options,
    async (t) => {
      const port = await unusedPort()
      const gateway = launchGateway(t, [
        '--stdio',
        peerCommand,
        '--port',
        String(port),
        ...(keyed ? ['--apiKey', KEY] : []),
        '--healthEndpoint',
        '/healthz',
        '--oauth2Bearer',
        BEARER,
        ...headerFlags,
      ])
      await gateway.ready()
      const base = `http://127.0.0.1:${port}`
      const health = await fetch(`${base}/healthz`, { signal: timeout() })
      assert.equal(health.status, 200)
      await health.text()
      if (keyed) withheld(health, 'a health check')
      else everyOne(health, 'a health check')

      // The stream, let in: every configured header, as before.
      const controller = new AbortController()
      t.after(() => controller.abort())
      const stream = await fetch(`${base}/sse`, {
        headers: keyed ? { 'x-api-key': KEY } : {},
        signal: controller.signal,
      })
      assert.equal(stream.status, 200)
      everyOne(stream, 'the stream')
      controller.abort()

      if (keyed) {
        // A refusal here never had configured headers, and still has none.
        const refused = await fetch(`${base}/sse`, { signal: timeout() })
        assert.equal(refused.status, 401)
        await refused.text()
        assert.equal(refused.headers.get('authorization'), null)
        assert.equal(refused.headers.get('x-deployment'), null)
      }
    },
  )

// --- With `jwt`, through the library. ---

const BASE = 'https://gw.example'

const startedWithJwt = async (
  t: TestContext,
  outputTransport: 'streamableHttp' | 'sse',
  path: string,
) => {
  const as = await startOAuthServer({ jwt: { audience: `${BASE}${path}` } })
  t.after(() => as.close())
  const config: SupergatewayConfig = {
    host: '127.0.0.1',
    port: 0,
    outputTransport,
    baseUrl: BASE,
    healthEndpoint: '/healthz',
    headers: { ...CREDENTIALS, ...OTHERS },
    oauth2Bearer: BEARER,
    mcpServers: {
      files: {
        command: process.execPath,
        args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
        path: '/',
        jwt: { issuer: as.issuer },
      },
    },
  }
  const quiet = { info: () => {}, error: () => {} }
  const gateway = await startSupergateway({ config }, { logger: quiet })
  t.after(() => gateway.close())
  return { as, url: `http://127.0.0.1:${gateway.port}` }
}

test(
  'Streamable HTTP with jwt: refusals and the health check go without credential headers; a token gets every one',
  options,
  async (t) => {
    const { as, url } = await startedWithJwt(t, 'streamableHttp', '/mcp')

    const refused = await post(`${url}/mcp`)
    assert.equal(refused.status, 401)
    assert.match(refused.headers.get('www-authenticate')!, /resource_metadata/)
    await refused.text()
    withheld(refused, 'no token')

    const expired = await as.mint({ exp: Math.floor(Date.now() / 1000) - 3600 })
    const late = await post(`${url}/mcp`, {
      authorization: `Bearer ${expired}`,
    })
    assert.equal(late.status, 401)
    await late.text()
    withheld(late, 'an expired token')

    const health = await fetch(`${url}/healthz`, { signal: timeout() })
    assert.equal(health.status, 200)
    await health.text()
    withheld(health, 'a health check')

    const served = await post(`${url}/mcp`, {
      authorization: `Bearer ${await as.mint()}`,
    })
    assert.equal(served.status, 200)
    await served.text()
    everyOne(served, 'a valid token')
  },
)

test(
  'SSE with jwt: the health check goes without credential headers',
  options,
  async (t) => {
    const { url } = await startedWithJwt(t, 'sse', '/sse')
    const health = await fetch(`${url}/healthz`, { signal: timeout() })
    assert.equal(health.status, 200)
    await health.text()
    withheld(health, 'a health check')
  },
)

// --- A config file: a remote server's top-level credential and a local
// entry with a key. ---

test(
  "a local entry's refusal goes without a top-level credential the segment rule misses",
  options,
  async (t) => {
    const upstreamPort = await unusedPort()
    const upstream = launchGateway(t, [
      '--stdio',
      peerCommand,
      '--outputTransport',
      'streamableHttp',
      '--port',
      String(upstreamPort),
    ])
    await upstream.ready()
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = mkdtempSync(join(tmpdir(), 'sg-withheld-'))
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
    const port = await unusedPort()
    const file = join(dir, 'servers.json')
    writeFileSync(
      file,
      JSON.stringify({
        port,
        outputTransport: 'streamableHttp',
        headers: { 'X-JFrog-Art-Api': 'art', 'X-Deployment': 'blue' },
        mcpServers: {
          tools: {
            command: process.execPath,
            args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
            apiKey: [KEY],
          },
          remote: {
            url: `http://127.0.0.1:${upstreamPort}/mcp`,
            type: 'streamable-http',
          },
        },
      }),
    )
    const gateway = launchGateway(t, ['--config', file])
    await gateway.ready()
    const endpoint = `http://127.0.0.1:${port}/tools/mcp`

    const refused = await post(endpoint)
    assert.equal(refused.status, 401)
    await refused.text()
    assert.equal(refused.headers.get('x-jfrog-art-api'), null)
    assert.equal(refused.headers.get('x-deployment'), 'blue')

    // Let in: as before.
    const served = await post(endpoint, { 'x-api-key': KEY })
    assert.equal(served.status, 200)
    await served.text()
    assert.equal(served.headers.get('x-jfrog-art-api'), 'art')
    assert.equal(served.headers.get('x-deployment'), 'blue')
  },
)
