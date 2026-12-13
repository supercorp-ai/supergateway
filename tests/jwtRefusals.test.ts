import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import {
  JwtGuard,
  inboundJwtOf,
  type TokenVerdict,
} from '../src/lib/inboundAuth.js'
import { loadConfig } from '../src/config/configFile.js'

// How a `jwt` server answers a refusal when what it says, or saying it,
// goes wrong: a reason with characters a challenge can't carry, a claim
// name that would put them there, and an answer that fails on the way,
// which must never end the process.

const resource = 'https://gw.example/mcp'
const WELL_KNOWN = '/.well-known/oauth-protected-resource'

const jwt = (() => {
  const result = inboundJwtOf(
    {
      jwt: { issuer: 'https://as.example', resource },
      outputTransport: 'streamableHttp',
      streamableHttpPath: '/mcp',
    },
    '24.0.0',
  )
  assert.ok('jwt' in result && result.jwt)
  return result.jwt
})()

// A guard whose verifier gives `verdict`, logging to `lines`; `info` as
// given (a logger that fails, for one test).
const guardOf = (
  verdict: TokenVerdict,
  info: (line: string) => void = () => {},
) => {
  const lines: string[] = []
  const guard = new JwtGuard(
    jwt,
    [],
    {
      info: (line: string) => {
        lines.push(line)
        info(line)
      },
      error: (...args: unknown[]) => lines.push(args.map(String).join(' ')),
    },
    async () => ({ verify: async () => verdict }),
  )
  return { guard, lines }
}

const invalid = (reason: string): TokenVerdict => ({
  refusal: { status: 401, error: 'invalid_token', reason },
})

// An app whose one route the guard protects, on loopback.
const served = async (t: TestContext, guard: JwtGuard) => {
  const app = express()
  app.use(guard.require)
  app.post('/mcp', (_req, res) => void res.json({ passed: true }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(resolve)
      }),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
}

const post = (url: string) =>
  fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer a.b.c' },
    signal: AbortSignal.timeout(10_000),
  })

test('a refusal’s reason keeps in the challenge only what RFC 6750 lets error_description hold', async (t) => {
  for (const [reason, described] of [
    // As the verifier says them: a claim's name in quotes.
    [
      'the token names no oid, the claim "principalClaim" names users by',
      'the token names no oid, the claim principalClaim names users by',
    ],
    [
      `the token's "aud" claim is not valid`,
      `the token's aud claim is not valid`,
    ],
    // A backslash, control characters and anything not ASCII are left out.
    ['a\\b\r\nc\u0007d\u007fe ïf', 'abcde f'],
  ]) {
    const { guard } = guardOf(invalid(reason))
    const response = await post(await served(t, guard))
    assert.equal(response.status, 401)
    assert.equal(
      response.headers.get('www-authenticate'),
      `Bearer realm="supergateway", resource_metadata="https://gw.example${WELL_KNOWN}/mcp", error="invalid_token", error_description="${described}"`,
    )
    // The body, which is JSON, says it whole.
    assert.equal(
      (await response.json()).error.message,
      `Unauthorized: ${reason}`,
    )
  }
})

test('a refusal that fails to be answered is answered 500, and the process goes on', async (t) => {
  // Saying why it is refused fails (any rejection on the way would do).
  const { guard, lines } = guardOf(invalid('the token has expired'), () => {
    throw new Error('log failed')
  })
  const url = await served(t, guard)
  for (let i = 0; i < 2; i++) {
    const response = await post(url)
    assert.equal(response.status, 500)
    assert.equal(response.headers.get('content-type'), 'application/json')
    assert.equal(response.headers.get('www-authenticate'), null)
    assert.deepEqual(await response.json(), {
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message:
          'The access token could not be checked: the request could not be answered',
      },
      id: null,
    })
  }
  assert.equal(
    lines.filter((line) => line.startsWith('Could not answer a request:'))
      .length,
    2,
  )
  assert.match(lines.join('\n'), /Error: log failed/)
})

// A response as the middleware sees it, whose writeHead or end fails as
// asked; what was done to it, in order.
const response = (fails: 'writeHead' | 'end') => {
  const done: unknown[][] = []
  let finished!: () => void
  const over = new Promise<void>((resolve) => (finished = resolve))
  const res = {
    headersSent: false,
    writeHead(status: number, headers: object) {
      if (fails === 'writeHead' && done.length === 0) {
        done.push(['writeHead failed'])
        throw new TypeError('Invalid character in header content')
      }
      done.push(['writeHead', status, headers])
      res.headersSent = true
      return res
    },
    end(body: string) {
      if (fails === 'end' && done.length === 1) {
        done.push(['end failed'])
        throw new Error('end failed')
      }
      done.push(['end', JSON.parse(body).error.code])
      finished()
    },
    destroy() {
      done.push(['destroy'])
      finished()
    },
  }
  return { res: res as unknown as ServerResponse, done, over }
}

test('an answer whose headers fail is answered 500; one already begun is ended', async () => {
  const req = {
    method: 'POST',
    url: '/mcp',
    headers: { authorization: 'Bearer a.b.c' },
  } as IncomingMessage
  const next = () => assert.fail('let in')
  // Its headers refused before any was sent: answered 500 instead.
  const headers = response('writeHead')
  guardOf(invalid('x')).guard.require(req as never, headers.res as never, next)
  await headers.over
  assert.deepEqual(headers.done, [
    ['writeHead failed'],
    ['writeHead', 500, { 'Content-Type': 'application/json' }],
    ['end', -32000],
  ])
  // Sent, then failing: nothing more can be said on it, so it is ended.
  const begun = response('end')
  guardOf(invalid('x')).guard.require(
    { ...req } as never,
    begun.res as never,
    next,
  )
  await begun.over
  assert.deepEqual(begun.done.slice(1), [['end failed'], ['destroy']])
})

test('a WebSocket upgrade whose refusal fails to be answered is refused 500', async () => {
  const { guard, lines } = guardOf(invalid('the token has expired'), () => {
    throw new Error('log failed')
  })
  const args = await new Promise<unknown[]>((resolve) =>
    guard.verifyClient(
      {
        req: {
          method: 'GET',
          url: '/message',
          headers: { authorization: 'Bearer a.b.c' },
        } as IncomingMessage,
        origin: '',
        secure: false,
      },
      (...args: unknown[]) => resolve(args),
    ),
  )
  const [ok, status, body, headers] = args
  assert.equal(ok, false)
  assert.equal(status, 500)
  assert.deepEqual(JSON.parse(body as string).error.code, -32000)
  assert.deepEqual(headers, { 'Content-Type': 'application/json' })
  assert.match(lines.join('\n'), /Could not answer a request:.*log failed/)
})

test('"principalClaim" names a claim in printable ASCII, without spaces or dots', () => {
  const load = (principalClaim: unknown) =>
    loadConfig(
      'servers.json',
      JSON.stringify({
        baseUrl: 'https://gw.example',
        mcpServers: {
          a: {
            command: 'node',
            args: ['server.js'],
            jwt: { issuer: 'https://as.example', principalClaim },
          },
        },
      }),
      {},
    )
  for (const name of ['oid', 'uid', 'custom:user_id', 'https://x/uid', '~!'])
    for (const claim of [name, { accessToken: name, idToken: 'sub' }])
      assert.ok('config' in load(claim), JSON.stringify(claim))
  for (const name of [
    'o\nid',
    'o\r\nWWW-Authenticate: x',
    'o\u0000id',
    'oid\u007f',
    'o\tid',
    'o id',
    'ïd',
    'oid ',
    'a.b',
  ])
    for (const [claim, at] of [
      [name, 'principalClaim'],
      [{ accessToken: 'sub', idToken: name }, 'principalClaim\\.idToken'],
    ] as const) {
      const loaded = load(claim)
      assert.ok('error' in loaded, JSON.stringify(claim))
      assert.match(
        loaded.error,
        new RegExp(
          `jwt\\.${at}: Expected the name of a top-level claim, such as "oid": printable ASCII, without spaces or dots`,
        ),
      )
    }
})
