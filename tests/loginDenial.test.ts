import { test } from 'node:test'
import assert from 'node:assert/strict'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import {
  deliveredTo,
  LOGIN_WAIT,
  isLoginDenial,
  LOGIN_REQUIRED,
  LoginDenialError,
} from '../src/lib/loginDenial.js'
import { upstreamFetch, type Fetch } from '../src/lib/upstreamFetch.js'
import { errorResponse } from '../src/lib/bridgeResponses.js'
import { openSseTransport } from '../src/gateways/sseUpstream.js'
import type { EntryOAuth } from '../src/config/cliForEntry.js'
import type { OAuthSettings } from '../src/config/oauthSettings.js'
import type { JSONRPCRequest } from '@modelcontextprotocol/sdk/types.js'

// How a client is told its request needs a login: our code, outside
// JSON-RPC's reserved range, with what to do in `data.supergateway`; or MCP's
// own URL elicitation error, for a client that said it can show one.

const denial = new LoginDenialError({
  reason: 'loginRequired',
  message: 'Login required: open https://as/authorize',
  url: 'https://as/authorize',
  server: 'remote',
})

const initialize = (capabilities: object): JSONRPCRequest => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-11-25',
    capabilities,
    clientInfo: { name: 'c', version: '1' },
  },
})

test('a denial reaches the client with our code and what to do, through the bridge’s reply', () => {
  assert.equal(LOGIN_REQUIRED, -31401)
  const reply = errorResponse(
    { jsonrpc: '2.0', id: 7, method: 'tools/list' },
    denial,
  )
  assert.deepEqual(reply, {
    jsonrpc: '2.0',
    id: 7,
    error: {
      code: -31401,
      message: 'Login required: open https://as/authorize',
      data: { supergateway: denial.denial },
    },
  })
  assert.ok(isLoginDenial(denial))
})

test('a client that can show an address gets MCP’s own error for it', () => {
  const delivered = deliveredTo(
    denial,
    initialize({ elicitation: { url: {} } }),
  )
  assert.ok(delivered instanceof McpError)
  assert.equal(delivered.code, -32042)
  const data = delivered.data as {
    elicitations: {
      mode: string
      elicitationId: string
      url: string
      message: string
    }[]
    supergateway: unknown
  }
  assert.equal(data.elicitations.length, 1)
  assert.equal(data.elicitations[0].mode, 'url')
  assert.equal(data.elicitations[0].url, 'https://as/authorize')
  assert.equal(data.elicitations[0].message, denial.denial.message)
  assert.match(data.elicitations[0].elicitationId, /^[0-9a-f-]{36}$/)
  assert.deepEqual(data.supergateway, denial.denial)
  assert.ok(isLoginDenial(delivered))
})

test('anyone else, and a denial with no address, get ours; other errors pass as they are', () => {
  for (const asked of [
    undefined,
    initialize({}),
    initialize({ elicitation: {} }),
    { jsonrpc: '2.0', id: 1, method: 'initialize' } as JSONRPCRequest,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
  ])
    assert.equal(deliveredTo(denial, asked), denial)
  const noUrl = new LoginDenialError({ reason: 'loginFailed', message: 'no' })
  assert.equal(
    deliveredTo(noUrl, initialize({ elicitation: { url: {} } })),
    noUrl,
  )
  const other = new Error('x')
  assert.equal(
    deliveredTo(other, initialize({ elicitation: { url: {} } })),
    other,
  )
  assert.ok(!isLoginDenial(other))
  assert.ok(!isLoginDenial(new McpError(-32000, 'x')))
  assert.ok(!isLoginDenial(new McpError(-32000, 'x', { other: 1 })))
})

const logger = (logs: string[]) => ({
  info: () => {},
  error: (...args: unknown[]) => logs.push(args.join(' ')),
})

test('a server that asks for a login, sent no token, is warned about once, and its answer passed on', async () => {
  const logs: string[] = []
  const statuses = [401, 200, 401]
  const send: Fetch = async () =>
    new Response(null, { status: statuses.shift() })
  const url = new URL('https://user:pw@r.example/mcp?k=1')
  const wrapped = upstreamFetch(send, {
    url,
    headers: { 'x-a': '1' },
    logger: logger(logs),
  })
  assert.equal((await wrapped(url)).status, 401)
  assert.equal((await wrapped(url)).status, 200)
  assert.equal((await wrapped(url)).status, 401)
  assert.equal(logs.length, 1)
  assert.match(
    logs[0],
    /^https:\/\/redacted:redacted@r\.example\/mcp\?k=1 answered 401 Unauthorized: it needs a login\. To have supergateway sign in to it, give its entry "oauth": \{\} in a config file; or send a token with --oauth2Bearer$/,
  )
})

test('a server sent a token of the user’s own is not warned about', async () => {
  const logs: string[] = []
  const send: Fetch = async () => new Response(null, { status: 401 })
  const wrapped = upstreamFetch(send, {
    url: new URL('https://other.example/mcp'),
    headers: { Authorization: 'Bearer mine' },
    logger: logger(logs),
  })
  assert.equal(wrapped, send)
  assert.equal((await wrapped('https://other.example/mcp')).status, 401)
  assert.deepEqual(logs, [])
})

test('with oauth set, OAuth is loaded when first needed, once', async () => {
  const seen: (string | null)[] = []
  const send: Fetch = async (_input, init = {}) => {
    seen.push(new Headers(init.headers).get('authorization'))
    return new Response('ok')
  }
  const wrapped = upstreamFetch(send, {
    url: new URL('https://r.example/mcp'),
    headers: {},
    logger: logger([]),
    oauth: {
      settings: {},
      problems: [],
      server: 'a',
      oauthDir: '/nonexistent/never-used',
    },
  })
  assert.notEqual(wrapped, send)
  assert.equal((await wrapped('https://r.example/mcp')).status, 200)
  assert.equal((await wrapped('https://r.example/mcp')).status, 200)
  assert.deepEqual(seen, [null, null])
})

test('an SSE handshake that may need a login waits for it as well', () => {
  const open = (oauth?: EntryOAuth) =>
    openSseTransport(
      new URL('http://127.0.0.1:1/sse'),
      {},
      logger([]),
      () => {},
      () => {},
      oauth,
    ).stream.within
  const oauth = (settings: OAuthSettings): EntryOAuth => ({
    settings,
    problems: [],
    server: 'a',
  })
  // The handshake's own 30 s, as before.
  const SSE_HANDSHAKE_TIMEOUT_MS = 30_000
  assert.equal(open(), SSE_HANDSHAKE_TIMEOUT_MS)
  assert.equal(open(oauth({})), SSE_HANDSHAKE_TIMEOUT_MS + LOGIN_WAIT)
  assert.equal(open(oauth({ loginWait: 10 })), SSE_HANDSHAKE_TIMEOUT_MS + 10)
})

test('an SSE event stream that cannot open for another reason is not a denial', async (t) => {
  // Nothing listens on port 1.
  const { transport, stream } = openSseTransport(
    new URL('http://127.0.0.1:1/sse'),
    {},
    logger([]),
    () => {},
    () => {},
  )
  t.after(() => transport.close())
  await assert.rejects(transport.start())
  assert.equal(stream.denial, undefined)
  assert.equal(stream.opened, false)
})
