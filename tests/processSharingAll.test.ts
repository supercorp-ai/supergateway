import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
// The `ws` client: `WebSocket` is not global on Node 18 and 20.
import { WebSocket } from 'ws'
import {
  gatewayTimeout,
  initialize,
  launchGateway,
  unusedPort,
} from './helpers/gateway-process.js'

// processSharing "all": one server process for every client of an entry,
// end to end. Each client still sees a server of its own: its ids, its
// answers, its handshake; and a process that stops is started again.

const options = { timeout: gatewayTimeout(60000) }
const counting = resolve('tests/helpers/stubborn-peer.mjs')

const pidDirectory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-all-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  return dir
}
const startedIn = (dir: string) => readdirSync(dir).length

async function gateway(t: TestContext, entry: Record<string, unknown>) {
  const port = await unusedPort()
  const file = join(mkdtempSync(join(tmpdir(), 'sg-all-cfg-')), 'c.json')
  writeFileSync(
    file,
    JSON.stringify({ port, host: '127.0.0.1', mcpServers: { s: entry } }),
  )
  const launched = launchGateway(t, ['--config', file])
  await launched.ready()
  return { gateway: launched, base: `http://127.0.0.1:${port}/s` }
}

const shared = (dir: string, extra: Record<string, unknown> = {}) => ({
  command: process.execPath,
  args: [counting],
  env: { CLEANUP_PIDS: dir },
  processSharing: 'all',
  ...extra,
})

const post = async (url: string, body: unknown, headers = {}) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  const data = text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5)))
  return {
    response,
    messages: data.length ? data : text ? [JSON.parse(text)] : [],
  }
}

const call = (id: number | string, name = 'ping') => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: {} },
})

// A stateful session: initialized, ready for calls.
async function session(base: string) {
  const { response, messages } = await post(`${base}/mcp`, initialize(1))
  const id = response.headers.get('mcp-session-id')!
  assert.ok(id)
  await post(
    `${base}/mcp`,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { 'mcp-session-id': id },
  )
  return {
    id,
    serverVersion: messages[0].result.serverInfo.version as string,
    call: (body: unknown) =>
      post(`${base}/mcp`, body, { 'mcp-session-id': id }),
  }
}

test(
  'stateful sessions share one process, each with its own ids and answers',
  options,
  async (t) => {
    const dir = pidDirectory(t)
    const { base } = await gateway(t, {
      ...shared(dir),
      outputTransport: 'streamableHttp',
      stateful: true,
    })
    const sessions = await Promise.all([1, 2, 3].map(() => session(base)))
    // One process answered every handshake.
    assert.equal(new Set(sessions.map((s) => s.serverVersion)).size, 1)
    assert.equal(startedIn(dir), 1)
    // The same id from every session at once: each gets its own answer.
    const answers = await Promise.all(sessions.map((s) => s.call(call(7))))
    for (const { messages } of answers) {
      assert.equal(messages.length, 1)
      assert.equal(messages[0].id, 7)
      assert.equal(messages[0].result.content[0].text, 'pong')
    }
    assert.equal(startedIn(dir), 1)
  },
)

test(
  '2026-07-28 requests share one process, each answered under its own id',
  options,
  async (t) => {
    const dir = pidDirectory(t)
    const { base } = await gateway(t, {
      ...shared(dir),
      outputTransport: 'streamableHttp',
    })
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'all', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    }
    const answers = await Promise.all(
      [1, 2, 3].map(() =>
        post(
          `${base}/mcp`,
          { ...call(9), params: { ...call(9).params, _meta: meta } },
          {
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': 'tools/call',
            'mcp-name': 'ping',
          },
        ),
      ),
    )
    for (const { response, messages } of answers) {
      assert.equal(response.status, 200)
      assert.equal(messages[0].id, 9)
    }
    assert.equal(startedIn(dir), 1)
  },
)

// Accepted, and its process kept for the requests after it.
for (const processSharing of ['all', 'sequential'])
  test(
    `processSharing "${processSharing}": a 2026-07-28 notification is answered 202`,
    options,
    async (t) => {
      const dir = pidDirectory(t)
      const { base, gateway: launched } = await gateway(t, {
        ...shared(dir, { processSharing }),
        outputTransport: 'streamableHttp',
      })
      const modern = (body: { method: string; params: object }, headers = {}) =>
        post(
          `${base}/mcp`,
          {
            ...body,
            params: {
              ...body.params,
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientInfo': {
                  name: 'notifier',
                  version: '1',
                },
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          },
          {
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': body.method,
            ...headers,
          },
        )
      const ping = () => modern(call(1), { 'mcp-name': 'ping' })
      assert.equal((await ping()).messages[0].result.content[0].text, 'pong')
      for (const [method, params] of [
        ['notifications/cancelled', { requestId: 99 }],
        ['notifications/roots/list_changed', {}],
      ] as const) {
        const { response, messages } = await modern({
          jsonrpc: '2.0',
          method,
          params,
        } as { method: string; params: object })
        assert.equal(response.status, 202, method)
        assert.deepEqual(messages, [])
      }
      assert.equal((await ping()).messages[0].result.content[0].text, 'pong')
      assert.equal(startedIn(dir), 1)
      assert.doesNotMatch(launched.errors(), /MCP child request failed/)
    },
  )

test(
  'a shared process that stops fails what it was doing, and serves again once restarted',
  options,
  async (t) => {
    const dir = pidDirectory(t)
    const { base, gateway: launched } = await gateway(t, {
      ...shared(dir),
      outputTransport: 'streamableHttp',
      stateful: true,
    })
    const a = await session(base)
    const b = await session(base)
    const crashed = await a.call(call(1, 'crash'))
    assert.equal(crashed.messages[0].id, 1)
    assert.match(
      crashed.messages[0].error.message,
      /shared server process stopped/,
    )
    await launched.waitFor(
      () =>
        /starting it again in 1000 ms/.test(
          launched.output() + launched.errors(),
        ),
      'restart the process',
    )
    // Restarted (after a second), the other session is served by the new one.
    let answer: Awaited<ReturnType<typeof b.call>> | undefined
    for (let i = 0; i < 50; i++) {
      answer = await b.call(call(2))
      if (answer.messages[0]?.result) break
      await delay(200)
    }
    assert.equal(answer!.messages[0].result.content[0].text, 'pong')
    assert.equal(startedIn(dir), 2)
  },
)

test(
  'WebSocket connections share one process, and the health check pings it',
  options,
  async (t) => {
    const dir = pidDirectory(t)
    const { base } = await gateway(t, {
      ...shared(dir),
      outputTransport: 'ws',
      healthEndpoint: '/healthz',
      healthCheck: 'server',
    })
    const sockets = await Promise.all([1, 2].map(() => connected(t, base)))
    const versions = await Promise.all(
      sockets.map(async (socket) => {
        const answer = once(socket, 'message')
        socket.send(JSON.stringify(initialize(1)))
        const [data] = await answer
        return JSON.parse(String(data)).result.serverInfo.version as string
      }),
    )
    assert.equal(new Set(versions).size, 1)
    await (await fetch(`${base}/healthz`)).text()
    assert.equal(startedIn(dir), 1)
    // Gone before the gateway is stopped: see the next test.
    await Promise.all(sockets.map(disconnected))
  },
)

// Stopped with a client connected, a WebSocket gateway closes it as it does
// when the client's own process stops: a process every client shares ends no
// connection by stopping, and its WebSocket server waits for every client to
// go. The client sees the same close in both, and the gateway exits at once.
test(
  'a WebSocket gateway sharing one process stops when told to, with a client connected',
  { timeout: gatewayTimeout(20000) },
  async (t) => {
    const stopped = async (sharing: Record<string, unknown>) => {
      const dir = pidDirectory(t)
      const { base, gateway: launched } = await gateway(t, {
        ...shared(dir),
        ...sharing,
        outputTransport: 'ws',
      })
      const socket = await connected(t, base)
      const answer = once(socket, 'message')
      socket.send(JSON.stringify(initialize(1)))
      await answer
      const [code, reason] = (await Promise.all([
        once(socket, 'close'),
        launched.interrupt('SIGTERM'),
      ]).then(([event]) => event)) as [number, Buffer]
      assert.deepEqual(await launched.exited, { code: 0, signal: null })
      return { code, reason: String(reason) }
    }
    const alone = await stopped({ processSharing: undefined })
    assert.deepEqual(alone, { code: 1011, reason: 'MCP server process exited' })
    assert.deepEqual(await stopped({}), alone)
  },
)

const connected = async (t: TestContext, base: string) => {
  const socket = new WebSocket(`${base.replace('http', 'ws')}/message`)
  t.after(() => socket.terminate())
  await once(socket, 'open')
  return socket
}

const disconnected = async (socket: WebSocket) => {
  const closed = once(socket, 'close')
  socket.terminate()
  await closed
}

test('SSE sessions share one process', options, async (t) => {
  const dir = pidDirectory(t)
  const { base } = await gateway(t, { ...shared(dir), outputTransport: 'sse' })
  const open = async () => {
    const abort = new AbortController()
    t.after(() => abort.abort())
    const response = await fetch(`${base}/sse`, { signal: abort.signal })
    const reader = response.body!.getReader()
    let text = ''
    while (!/event: endpoint\ndata: (.+)\n/.test(text))
      text += Buffer.from((await reader.read()).value!).toString()
    const endpoint = new URL(
      text.match(/event: endpoint\ndata: (.+)\n/)![1].trim(),
      base,
    )
    // SSE answers the POST with "Accepted"; the answer comes on the stream.
    await fetch(String(endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(initialize(1)),
    })
    while (!/"result"/.test(text))
      text += Buffer.from((await reader.read()).value!).toString()
    return text
  }
  const first = await open()
  const second = await open()
  const version = (text: string) => /"version":"(\d+)"/.exec(text)![1]
  assert.equal(version(first), version(second))
  assert.equal(startedIn(dir), 1)
})
