import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import {
  gatewayTimeout,
  initialize,
  launchGateway,
  unusedPort,
} from './helpers/gateway-process.js'

// How many processes a server runs, and who gets one: the cap and its queue,
// a kept process serving the next client (`sequential`), and the sessions an
// entry takes (`maxSessions`), on every transport, end to end.

const options = { timeout: gatewayTimeout(60000) }
const counting = resolve('tests/helpers/stubborn-peer.mjs')
const slow = resolve('tests/helpers/slow-start-peer.mjs')

// A directory the counting server leaves a file in per process it starts.
const pidDirectory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-admit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  return dir
}
const startedIn = (dir: string) => readdirSync(dir).length

// A gateway serving one entry, `s`, with these settings.
async function gateway(t: TestContext, entry: Record<string, unknown>) {
  const port = await unusedPort()
  const file = join(mkdtempSync(join(tmpdir(), 'sg-admit-cfg-')), 'c.json')
  writeFileSync(
    file,
    JSON.stringify({ port, host: '127.0.0.1', mcpServers: { s: entry } }),
  )
  const launched = launchGateway(t, ['--config', file])
  await launched.ready()
  return { port, gateway: launched, base: `http://127.0.0.1:${port}/s` }
}

const countingServer = (dir: string) => ({
  command: process.execPath,
  args: [counting],
  env: { CLEANUP_PIDS: dir },
})
const slowServer = (ms: number) => ({
  command: process.execPath,
  args: [slow, String(ms)],
})

const post = (url: string, body: unknown, headers = {}) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  })

const MODERN = '2026-07-28'
const modernCall = (url: string, id: number) =>
  post(
    url,
    {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name: 'ping',
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': { name: 'admit', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    },
    {
      'mcp-protocol-version': MODERN,
      'mcp-method': 'tools/call',
      'mcp-name': 'ping',
    },
  )

const busy = async (response: Response) => {
  assert.equal(response.status, 503)
  assert.ok(Number(response.headers.get('retry-after')) >= 1)
  const body = (await response.json()) as { error: { message: string } }
  return body.error.message
}

test(
  'stateless: past maxProcesses a request waits, and one whose client leaves is dropped',
  options,
  async (t) => {
    // With room to wait, both are served, one after the other.
    const waiting = await gateway(t, {
      ...slowServer(300),
      outputTransport: 'streamableHttp',
      maxProcesses: 1,
    })
    const both = await Promise.all([
      post(`${waiting.base}/mcp`, initialize(1)),
      post(`${waiting.base}/mcp`, initialize(2)),
    ])
    assert.deepEqual(
      both.map((response) => response.status),
      [200, 200],
    )
    // A client that leaves while it waits: its request is dropped, and no
    // server is started or asked for it, so nothing fails over it.
    const leaving = new AbortController()
    const holder = post(`${waiting.base}/mcp`, initialize(1))
    await delay(100)
    const left = fetch(`${waiting.base}/mcp`, {
      method: 'POST',
      signal: leaving.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(initialize(2)),
    }).catch(() => undefined)
    await delay(100)
    leaving.abort()
    assert.equal(await left, undefined)
    assert.equal((await holder).status, 200)
    assert.equal((await post(`${waiting.base}/mcp`, initialize(3))).status, 200)
    const said = waiting.gateway.output() + waiting.gateway.errors()
    assert.doesNotMatch(said, /Child process failure|ERR_HTTP_HEADERS_SENT/)
  },
)

test(
  'stateless: a request whose client left while it waited never gets a process later',
  options,
  async (t) => {
    const dir = pidDirectory(t)
    const { base } = await gateway(t, {
      ...countingServer(dir),
      outputTransport: 'streamableHttp',
      maxProcesses: 1,
    })
    const leave = (body: unknown) => {
      const leaving = new AbortController()
      const sent = fetch(`${base}/mcp`, {
        method: 'POST',
        signal: leaving.signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(body),
      }).catch(() => undefined)
      return () => {
        leaving.abort()
        return sent
      }
    }
    // A call answered after a while holds the one process.
    const holder = post(`${base}/mcp`, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'slow', arguments: {} },
    })
    for (let i = 0; i < 200 && startedIn(dir) < 1; i++) await delay(25)
    assert.equal(startedIn(dir), 1)
    // Another waits for it, and leaves.
    const left = leave(initialize(2))
    await delay(200)
    await left()
    // Room is freed: the next request is served by the process started for
    // it, and none was started for the one that left.
    const held = await holder
    assert.equal(held.status, 200)
    assert.match(await held.text(), /pong/)
    const next = await post(`${base}/mcp`, initialize(3))
    assert.equal(next.status, 200)
    await next.text()
    assert.equal(startedIn(dir), 2)
  },
)

test(
  'stateless: a kept process serves the next request that made its handshake',
  options,
  async (t) => {
    const dir = pidDirectory(t)
    const { base } = await gateway(t, {
      ...countingServer(dir),
      outputTransport: 'streamableHttp',
      processSharing: 'sequential',
    })
    // Each answered in full before the next: the status alone arrives before
    // the server has answered.
    const answered = async (body: unknown) => {
      const response = await post(`${base}/mcp`, body)
      assert.equal(response.status, 200)
      assert.match(await response.text(), /"result"/)
    }
    for (let id = 1; id <= 3; id++) await answered(initialize(id))
    assert.equal(startedIn(dir), 1)
    // Another handshake: another process.
    const other = initialize(4) as { params: { clientInfo: { name: string } } }
    other.params.clientInfo.name = 'someone else'
    await answered(other)
    assert.equal(startedIn(dir), 2)
  },
)

test(
  '2026-07-28: a kept process serves the next request, and none keeps none',
  options,
  async (t) => {
    for (const [sharing, expected] of [
      ['sequential', 1],
      ['none', 3],
    ] as const) {
      const dir = pidDirectory(t)
      const { base } = await gateway(t, {
        ...countingServer(dir),
        outputTransport: 'streamableHttp',
        processSharing: sharing,
        maxProcesses: 4,
      })
      for (let id = 1; id <= 3; id++) {
        const response = await modernCall(`${base}/mcp`, id)
        assert.equal(response.status, 200, await response.clone().text())
        await response.text()
      }
      assert.equal(startedIn(dir), expected, sharing)
    }
  },
)

// An SSE client holding its stream open.
async function sseOpen(base: string) {
  const abort = new AbortController()
  const response = await fetch(`${base}/sse`, { signal: abort.signal })
  return { response, close: () => abort.abort() }
}

test(
  'SSE: past maxSessions, or past maxProcesses, a session is refused with 503 at once',
  options,
  async (t) => {
    for (const limit of [{ maxSessions: 1 }, { maxProcesses: 1 }]) {
      const { base, gateway: launched } = await gateway(t, {
        ...countingServer(pidDirectory(t)),
        outputTransport: 'sse',
        ...limit,
      })
      const first = await sseOpen(base)
      assert.equal(first.response.status, 200)
      const started = Date.now()
      const second = await fetch(`${base}/sse`)
      assert.ok(Date.now() - started < 2000, 'refused without waiting')
      const message = await busy(second)
      assert.match(
        message,
        'maxSessions' in limit
          ? /already serves 1 sessions \(maxSessions\)/
          : /every server process is busy \(maxProcesses 1\)/,
      )
      // Once the first leaves, there is room again.
      first.close()
      let third: Response | undefined
      for (let i = 0; i < 40; i++) {
        third = await fetch(`${base}/sse`)
        if (third.status === 200) break
        await third.text()
        await delay(100)
      }
      assert.equal(third!.status, 200)
      await third!.body!.cancel()
      // The refused session was answered and nothing more: none was opened.
      assert.doesNotMatch(
        launched.output() + launched.errors(),
        /Failed to open SSE session/,
      )
    }
  },
)

test(
  'stateful: past maxSessions, or past maxProcesses, an initialize is refused with 503',
  options,
  async (t) => {
    for (const limit of [{ maxSessions: 1 }, { maxProcesses: 1 }]) {
      const { base } = await gateway(t, {
        ...countingServer(pidDirectory(t)),
        outputTransport: 'streamableHttp',
        stateful: true,
        ...limit,
      })
      const first = await post(`${base}/mcp`, initialize(1))
      assert.equal(first.status, 200)
      await first.text()
      const second = await post(`${base}/mcp`, initialize(2))
      assert.match(
        await busy(second),
        'maxSessions' in limit ? /maxSessions/ : /maxProcesses 1/,
      )
      // Ended by DELETE, the session frees its room.
      const session = first.headers.get('mcp-session-id')!
      await fetch(`${base}/mcp`, {
        method: 'DELETE',
        headers: { 'mcp-session-id': session },
      })
      let third: Response | undefined
      for (let i = 0; i < 40; i++) {
        third = await post(`${base}/mcp`, initialize(3))
        await third.text()
        if (third.status === 200) break
        await delay(100)
      }
      assert.equal(third!.status, 200)
    }
  },
)

// A WebSocket client: how it closed, and what it was sent.
function wsOpen(url: string, send?: unknown) {
  const socket = new WebSocket(url)
  const received: unknown[] = []
  const closed = new Promise<{ code: number; reason: string }>((done) =>
    socket.on('close', (code, reason) =>
      done({ code, reason: reason.toString() }),
    ),
  )
  socket.on('message', (data) => received.push(JSON.parse(String(data))))
  if (send) socket.on('open', () => socket.send(JSON.stringify(send)))
  return { socket, closed, received }
}

test(
  'WebSocket: past maxSessions, or past maxProcesses, a connection is closed with 1013',
  options,
  async (t) => {
    for (const limit of [{ maxSessions: 1 }, { maxProcesses: 1 }]) {
      const { port } = await gateway(t, {
        ...countingServer(pidDirectory(t)),
        outputTransport: 'ws',
        ...limit,
      })
      const url = `ws://127.0.0.1:${port}/s/message`
      // What a client sends at once, before it is let in, still arrives.
      const first = wsOpen(url, initialize(1))
      for (let i = 0; i < 100 && first.received.length === 0; i++)
        await delay(50)
      assert.equal((first.received[0] as { id: number }).id, 1)
      const second = wsOpen(url)
      const { code, reason } = await second.closed
      assert.equal(code, 1013)
      assert.match(
        reason,
        'maxSessions' in limit ? /maxSessions/ : /maxProcesses 1/,
      )
      first.socket.close()
      await first.closed
    }
  },
)

test(
  'SSE: a kept process serves the next session that made its handshake',
  options,
  async (t) => {
    const dir = pidDirectory(t)
    const { base } = await gateway(t, {
      ...countingServer(dir),
      outputTransport: 'sse',
      processSharing: 'sequential',
    })
    for (let session = 1; session <= 3; session++) {
      const abort = new AbortController()
      const response = await fetch(`${base}/sse`, { signal: abort.signal })
      const reader = response.body!.getReader()
      let text = ''
      while (!/event: endpoint\ndata: (.+)\n/.test(text))
        text += Buffer.from((await reader.read()).value!).toString()
      const endpoint = new URL(
        text.match(/event: endpoint\ndata: (.+)\n/)![1].trim(),
        base,
      )
      await post(String(endpoint), initialize(session))
      // The answer arrives on the stream.
      while (!/"id":\s*\d+,?\s*"result"|"result".*"id":\s*\d+/.test(text))
        text += Buffer.from((await reader.read()).value!).toString()
      abort.abort()
      await delay(200)
    }
    assert.equal(startedIn(dir), 1)
  },
)
