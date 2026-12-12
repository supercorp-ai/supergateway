import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Upstream } from '../src/gateways/streamableHttpUpstream.js'

// The stdio bridge's connection to a remote Streamable HTTP server, against a
// scripted `fetch`: what it logs when stopped, and which initialize it
// presents when it connects again.

type Message = Record<string, any>

// A remote server that answers every POST with JSON, and that can be made
// unreachable.
const remote = (t: TestContext) => {
  const state = { down: false, posted: [] as Message[] }
  t.mock.method(
    globalThis,
    'fetch',
    async (_url: unknown, init: RequestInit = {}) => {
      if (state.down) throw new TypeError('fetch failed')
      if (init.method !== 'POST')
        return new Response(null, { status: init.method === 'GET' ? 405 : 200 })
      const message = JSON.parse(String(init.body))
      state.posted.push(message)
      if (message.id === undefined) return new Response(null, { status: 202 })
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: message.params.protocolVersion,
              capabilities: {},
              serverInfo: { name: 'remote', version: '1' },
            }
          : {}
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: message.id, result }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'mcp-session-id': 'remote-session',
          },
        },
      )
    },
  )
  return state
}

const logs = () => {
  const info: string[] = []
  const errors: unknown[][] = []
  return {
    info,
    errors,
    logger: {
      info: (line: string) => void info.push(line),
      error: (...args: unknown[]) => void errors.push(args),
    },
  }
}

const initialize = (name: string, id = 1) => ({
  jsonrpc: '2.0' as const,
  id,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name, version: '1' },
  },
})

const upstreamOf = (logger: ReturnType<typeof logs>['logger']) => {
  const exits: number[] = []
  const upstream = new Upstream(
    new URL('http://remote.test/mcp'),
    {},
    logger,
    (code) => void exits.push(code),
    () => {},
  )
  return { upstream, exits }
}

test('the bridge reports an upstream error while it is running', async (t) => {
  remote(t)
  const { logger, errors } = logs()
  const { upstream } = upstreamOf(logger)
  await upstream.request(
    initialize('stdio-client'),
    new AbortController().signal,
    {},
  )
  const problem = new Error('interrupted')
  upstream.connection!.transport.onerror!(problem)
  await upstream.close()
  assert.ok(errors.some((args) => args.includes(problem)))
})

test('stopped by the library, the bridge reports no lost connection', async (t) => {
  remote(t)
  const { logger, errors } = logs()
  const { upstream, exits } = upstreamOf(logger)
  const signal = new AbortController().signal
  await upstream.request(initialize('stdio-client'), signal, {})
  await upstream.close()
  assert.deepEqual(errors, [])
  assert.deepEqual(exits, [])
})

test("a reconnect that fails keeps the stdio client's initialize for the next one", async (t) => {
  // The scheduled reconnects are left to wait: the requests below connect.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const server = remote(t)
  const { logger, info } = logs()
  const { upstream } = upstreamOf(logger)
  const signal = new AbortController().signal
  await upstream.request(initialize('stdio-client'), signal, {})
  // The remote server goes away: the request on the connection fails, and
  // so does connecting again.
  server.down = true
  const attempt = {}
  const lost = await upstream
    .request({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, signal, attempt)
    .then(
      () => assert.fail('not lost'),
      (error: unknown) => error,
    )
  upstream.failed(lost, attempt)
  await assert.rejects(
    upstream.request(
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      signal,
      {},
    ),
  )
  // Back: the next connection presents the client's own initialize.
  server.down = false
  server.posted.length = 0
  await upstream.request(
    { jsonrpc: '2.0', id: 4, method: 'tools/list' },
    signal,
    {},
  )
  const presented = server.posted.find((m) => m.method === 'initialize')!
  assert.equal(presented.params.clientInfo.name, 'stdio-client')
  assert.deepEqual(
    info.filter((line) => /client/.test(line)),
    [
      'Reconnecting Streamable HTTP client',
      'Reconnecting Streamable HTTP client',
    ],
  )
  t.mock.timers.reset()
  await upstream.close()
})
