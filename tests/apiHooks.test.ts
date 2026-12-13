import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { connect } from 'node:net'
import { WebSocket } from 'ws'
import {
  startSupergateway,
  type SupergatewayFlags,
  type SupergatewayOptions,
  type Logger,
} from 'supergateway'
import { initialize, rpc } from './helpers/gateway-process.js'

// The library's hooks, end to end: each one seen, refusing, and failing.

const mock = {
  command: process.execPath,
  args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
}
const mockCommand = `"${process.execPath}" tests/helpers/mock-mcp-server.js stdio`
const options = { timeout: 30000 }
const local = { port: 0, host: '127.0.0.1' }

const started = async (
  t: { after: (fn: () => Promise<void>) => void },
  flags: SupergatewayFlags,
  hooks: SupergatewayOptions,
) => {
  const gateway = await startSupergateway(flags, hooks)
  t.after(() => gateway.close())
  return gateway
}

const recording = () => {
  const lines: string[] = []
  const logger: Logger = {
    info: () => {},
    error: (...args) => lines.push(args.map(String).join(' ')),
  }
  return { lines, logger }
}

const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 200 && !check(); i++) await delay(25)
  assert.ok(check(), what)
}

const call = (id: number, name = 'add') => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: { a: 1, b: 2 } },
})

const upgrade = (port: number, path: string, extra = '') =>
  new Promise<string>((resolve) => {
    const socket = connect(port, '127.0.0.1')
    let data = ''
    socket.on('data', (chunk) => (data += chunk))
    socket.on('close', () => resolve(data))
    socket.write(
      `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${extra}\r\n`,
    )
  })

test(
  'onRequest sees every request and upgrade, by server, and can refuse with a status',
  options,
  async (t) => {
    const seen: Record<string, unknown>[] = []
    const gateway = await started(
      t,
      {
        ...local,
        config: {
          mcpServers: {
            http: { ...mock, outputTransport: 'streamableHttp' },
            events: { ...mock, outputTransport: 'sse' },
            socket: { ...mock, outputTransport: 'ws' },
          },
        },
      },
      {
        onRequest: (request) => {
          seen.push(request)
          if (request.headers['x-team'] === 'b')
            return { refuse: { message: 'Not your team', code: -32042 } }
          if (request.headers['x-team'] !== 'a')
            return { refuse: { status: 401, message: 'Who are you?' } }
        },
      },
    )
    const [http, events, socket] = gateway.servers
    // Refused: an HTTP request, as JSON-RPC like the gateway's own refusals.
    const refused = await rpc(http.url!, initialize())
    assert.equal(refused.response.status, 401)
    assert.deepEqual(refused.messages, [
      {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Who are you?' },
        id: null,
      },
    ])
    // Let through.
    const allowed = await fetch(http.url!, {
      method: 'POST',
      headers: {
        'x-team': 'a',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(initialize()),
    })
    assert.equal(allowed.status, 200)
    // 403 and the code given.
    const other = await fetch(http.url!, {
      method: 'POST',
      headers: { 'x-team': 'b' },
    })
    assert.equal(other.status, 403)
    assert.match(other.headers.get('content-type')!, /^application\/json\b/)
    assert.deepEqual(await other.json(), {
      jsonrpc: '2.0',
      error: { code: -32042, message: 'Not your team' },
      id: null,
    })
    assert.equal((await fetch(events.url!)).status, 401)
    // An upgrade is refused before it is a WebSocket.
    const answer = await upgrade(gateway.port!, '/socket/message')
    assert.match(answer, /^HTTP\/1\.1 401 /)
    assert.match(answer, /Who are you\?/)
    // Refused with no status: 403.
    const otherTeam = await upgrade(
      gateway.port!,
      '/socket/message',
      'x-team: b\r\n',
    )
    assert.match(otherTeam, /^HTTP\/1\.1 403 /)
    assert.match(otherTeam, /Not your team/)
    const ws = new WebSocket(socket.url!, { headers: { 'x-team': 'a' } })
    await new Promise((resolve, reject) =>
      ws.once('open', resolve).once('error', reject),
    )
    ws.close()
    assert.deepEqual(
      seen.map(({ server, method, path }) => `${server} ${method} ${path}`),
      [
        'http POST /http/mcp',
        'http POST /http/mcp',
        'http POST /http/mcp',
        'events GET /events/sse',
        'socket GET /socket/message',
        'socket GET /socket/message',
        'socket GET /socket/message',
      ],
    )
    assert.equal(seen[0].remoteAddress, '127.0.0.1')
  },
)

test(
  'an onRequest that throws refuses with 500 and a fixed message; its error goes to the logger',
  options,
  async (t) => {
    const { lines, logger } = recording()
    const gateway = await started(
      t,
      { stdio: mockCommand, outputTransport: 'streamableHttp', ...local },
      {
        logger,
        onRequest: () => {
          throw new Error('secret-detail')
        },
      },
    )
    const { response, messages } = await rpc(
      gateway.servers[0].url!,
      initialize(),
    )
    assert.equal(response.status, 500)
    assert.deepEqual(messages, [
      {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'The request could not be checked' },
        id: null,
      },
    ])
    assert.ok(
      lines.some((line) =>
        /The onRequest hook failed: .*secret-detail/.test(line),
      ),
    )
  },
)

test(
  'onMessage sees both ways, refuses a request with an error under its id, and fails closed',
  options,
  async (t) => {
    const seen: string[] = []
    const { lines, logger } = recording()
    const gateway = await started(
      t,
      {
        stdio: mockCommand,
        outputTransport: 'streamableHttp',
        stateful: true,
        ...local,
      },
      {
        logger,
        onMessage: async ({ server, direction, message }) => {
          seen.push(
            `${server} ${direction} ${message.method ?? `answer ${message.id}`}`,
          )
          await delay(10)
          const params = message.params as { name?: string } | undefined
          if (params?.name === 'denied')
            return { refuse: { code: -32010, message: 'Not on your plan' } }
          if (params?.name === 'broken') throw new Error('secret-detail')
        },
      },
    )
    const url = gateway.servers[0].url!
    const { response } = await rpc(url, initialize())
    const session = response.headers.get('mcp-session-id')!
    await rpc(
      url,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      session,
    )
    const allowed = await rpc(url, call(2), session)
    assert.equal(
      (allowed.messages[0] as { result: { content: { text: string }[] } })
        .result.content[0].text,
      'The sum of 1 and 2 is 3.',
    )
    const denied = await rpc(url, call(3, 'denied'), session)
    assert.deepEqual(denied.messages, [
      {
        jsonrpc: '2.0',
        id: 3,
        error: { code: -32010, message: 'Not on your plan' },
      },
    ])
    const broken = await rpc(url, call(4, 'broken'), session)
    assert.deepEqual(broken.messages, [
      {
        jsonrpc: '2.0',
        id: 4,
        error: { code: -32603, message: 'The message could not be checked' },
      },
    ])
    assert.ok(
      lines.some((line) =>
        /The onMessage hook failed: .*secret-detail/.test(line),
      ),
    )
    assert.deepEqual(seen, [
      'default toServer initialize',
      'default toClient answer 1',
      'default toServer notifications/initialized',
      'default toServer tools/call',
      'default toClient answer 2',
      'default toServer tools/call',
      'default toServer tools/call',
    ])
  },
)

test(
  'onMessage sees 2026-07-28 requests too, and refuses them',
  options,
  async (t) => {
    const seen: string[] = []
    const gateway = await started(
      t,
      {
        stdio: `"${process.execPath}" tests/helpers/modern-sdk-peer.mjs`,
        outputTransport: 'streamableHttp',
        ...local,
      },
      {
        onMessage: ({ direction, message }) => {
          seen.push(`${direction} ${message.method ?? 'answer'}`)
          if (
            (message.params as { name?: string } | undefined)?.name === 'probe'
          )
            return { refuse: { message: 'No probing' } }
        },
      },
    )
    const { Client, StreamableHTTPClientTransport } =
      await import('@modelcontextprotocol/client')
    const client = new Client(
      { name: 'hooks', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    )
    t.after(() => client.close())
    await client.connect(
      new StreamableHTTPClientTransport(new URL(gateway.servers[0].url!)),
    )
    assert.deepEqual(
      (await client.listTools()).tools.map((tool) => tool.name),
      ['probe'],
    )
    await assert.rejects(
      client.callTool({ name: 'probe', arguments: {} }),
      /No probing/,
    )
    assert.ok(seen.includes('toServer tools/list'), seen.join('\n'))
    assert.ok(seen.includes('toClient answer'), seen.join('\n'))
    assert.ok(seen.includes('toServer tools/call'), seen.join('\n'))
  },
)

test(
  'onProcessExit: each server process that exits, and how',
  options,
  async (t) => {
    const exits: Record<string, unknown>[] = []
    const gateway = await started(
      t,
      { stdio: mockCommand, outputTransport: 'streamableHttp', ...local },
      { onProcessExit: (exit) => exits.push(exit) },
    )
    await rpc(gateway.servers[0].url!, initialize())
    await until(() => exits.length === 1, 'the request process exited')
    assert.equal(exits[0].server, 'default')
    assert.equal(typeof exits[0].pid, 'number')
    assert.ok('code' in exits[0] && 'signal' in exits[0])
  },
)

test(
  'onHealthChange: the first result, then each change; a throwing observer is only logged',
  options,
  async (t) => {
    const changes: Record<string, unknown>[] = []
    const { lines, logger } = recording()
    const healthy = await started(
      t,
      {
        stdio: mockCommand,
        outputTransport: 'streamableHttp',
        healthCheck: 'server',
        healthEndpoint: '/healthz',
        ...local,
      },
      { onHealthChange: (health) => changes.push(health) },
    )
    await fetch(`http://127.0.0.1:${healthy.port}/healthz`)
    // Again within the interval: the same result, no change.
    await fetch(`http://127.0.0.1:${healthy.port}/healthz`)
    assert.deepEqual(changes, [{ server: 'default', healthy: true }])

    const broken = await started(
      t,
      {
        stdio: `"${process.execPath}" -e "process.exit(3)"`,
        outputTransport: 'streamableHttp',
        healthCheck: 'server',
        healthEndpoint: '/healthz',
        ...local,
      },
      {
        logger,
        onHealthChange: (health) => {
          changes.push(health)
          throw new Error('observer broke')
        },
        onProcessExit: () => {
          throw new Error('exit observer broke')
        },
      },
    )
    assert.equal(
      (await fetch(`http://127.0.0.1:${broken.port}/healthz`)).status,
      503,
    )
    assert.equal(changes[1].healthy, false)
    assert.equal(typeof changes[1].error, 'string')
    assert.ok(
      lines.some((line) =>
        /The onHealthChange hook failed: .*observer broke/.test(line),
      ),
    )
    // The health check can answer before the exited child's exit event
    // reaches the observer.
    const exitLogged = () =>
      lines.some((line) =>
        /The onProcessExit hook failed: .*exit observer broke/.test(line),
      )
    for (let i = 0; i < 200 && !exitLogged(); i++) await delay(25)
    assert.ok(exitLogged())
  },
)

test(
  'onMessage on SSE and WebSocket servers: refusing a call on each',
  options,
  async (t) => {
    const refusing: SupergatewayOptions = {
      onMessage: ({ direction, message }) => {
        if (direction === 'toServer' && message.method === 'tools/call')
          return { refuse: { message: 'No calls' } }
      },
    }
    const gateway = await started(
      t,
      {
        ...local,
        config: {
          mcpServers: {
            events: { ...mock, outputTransport: 'sse' },
            socket: { ...mock, outputTransport: 'ws' },
          },
        },
      },
      refusing,
    )
    const [events, socket] = gateway.servers
    const toolCall = {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'add', arguments: { a: 1, b: 2 } },
    }
    // SSE: the refusal comes back on the event stream.
    const stream = await fetch(events.url!)
    const reader = stream.body!.getReader()
    let text = new TextDecoder().decode((await reader.read()).value)
    const endpoint = /data: (\/\S+)/.exec(text)![1]
    await fetch(`http://127.0.0.1:${gateway.port}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(toolCall),
    })
    while (!text.includes('No calls'))
      text += new TextDecoder().decode((await reader.read()).value)
    assert.match(text, /"id":7,"error":\{"code":-32000,"message":"No calls"\}/)
    await reader.cancel()
    // WebSocket: on the socket.
    const ws = new WebSocket(socket.url!)
    await new Promise((resolve, reject) =>
      ws.once('open', resolve).once('error', reject),
    )
    const reply = new Promise<string>((resolve) =>
      ws.once('message', (data) => resolve(String(data))),
    )
    ws.send(JSON.stringify(toolCall))
    assert.deepEqual(JSON.parse(await reply), {
      jsonrpc: '2.0',
      id: 7,
      error: { code: -32000, message: 'No calls' },
    })
    ws.close()
  },
)

test(
  'a client that resets a refused upgrade cannot crash the caller',
  options,
  async (t) => {
    const gateway = await started(
      t,
      { stdio: mockCommand, outputTransport: 'ws', ...local },
      { onRequest: async () => ({ refuse: { status: 401, message: 'no' } }) },
    )
    const uncaught: unknown[] = []
    const record = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', record)
    t.after(() => process.off('uncaughtException', record))
    for (let i = 0; i < 5; i++) {
      await new Promise<void>((resolve) => {
        const socket = connect(gateway.port!, '127.0.0.1', () =>
          socket.write(
            'GET /message HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
          ),
        )
        socket.on('error', () => {})
        socket.once('data', () => {
          // Reset as soon as the refusal arrives: the gateway is still
          // writing or closing its side.
          socket.resetAndDestroy()
          resolve()
        })
      })
    }
    await delay(300)
    assert.deepEqual(uncaught, [])
  },
)

test(
  'a client that resets its upgrade while the onRequest hook decides cannot crash the caller',
  options,
  async (t) => {
    const asked: (() => void)[] = []
    const gateway = await started(
      t,
      { stdio: mockCommand, outputTransport: 'ws', ...local },
      {
        onRequest: (request) =>
          request.path === '/message'
            ? new Promise((resolve) => asked.push(() => resolve(undefined)))
            : undefined,
      },
    )
    const uncaught: unknown[] = []
    const record = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', record)
    t.after(() => process.off('uncaughtException', record))
    const socket = connect(gateway.port!, '127.0.0.1', () =>
      socket.write(
        'GET /message HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      ),
    )
    socket.on('error', () => {})
    await until(() => asked.length === 1, 'the hook was asked')
    // Reset while the hook decides: the gateway reads the reset first.
    socket.resetAndDestroy()
    await new Promise((resolve) => socket.once('close', resolve))
    // A request after the reset is served once the reset was read.
    const ws = new WebSocket(`ws://127.0.0.1:${gateway.port}/message`)
    ws.on('error', () => {})
    await until(() => asked.length === 2, 'the next upgrade was asked')
    asked.forEach((allow) => allow())
    await new Promise((resolve) => ws.once('open', resolve))
    ws.close()
    assert.deepEqual(uncaught, [])
  },
)

test(
  'close() ends an upgrade whose onRequest hook never settles',
  options,
  async () => {
    let asked = false
    const gateway = await startSupergateway(
      { stdio: mockCommand, outputTransport: 'ws', ...local },
      {
        onRequest: () => {
          asked = true
          return new Promise(() => {})
        },
      },
    )
    const answer = upgrade(gateway.port!, '/message')
    await until(() => asked, 'the hook was asked')
    const started = Date.now()
    await gateway.close()
    assert.ok(Date.now() - started < 1000, 'close() waited for the hook')
    // The client is let go, with no answer.
    assert.equal(await answer, '')
  },
)

test(
  'an upgrade the onRequest hook lets in after close() is not served',
  options,
  async () => {
    let asked = false
    let allow!: () => void
    const gateway = await startSupergateway(
      { stdio: mockCommand, outputTransport: 'ws', ...local },
      {
        onRequest: () => {
          asked = true
          return new Promise((resolve) => (allow = () => resolve(undefined)))
        },
      },
    )
    const answer = upgrade(gateway.port!, '/message')
    await until(() => asked, 'the hook was asked')
    await gateway.close()
    allow()
    assert.equal(await answer, '')
    await delay(50)
    assert.equal(gateway.status().servers[0].processes.running, 0)
  },
)

test(
  'a WebSocket the onRequest hook let in is closed by close() as without the hook',
  options,
  async () => {
    const codes: number[] = []
    for (const hooks of [{}, { onRequest: async () => undefined }]) {
      const gateway = await startSupergateway(
        { stdio: mockCommand, outputTransport: 'ws', ...local },
        hooks,
      )
      const ws = new WebSocket(gateway.servers[0].url!)
      await new Promise((resolve, reject) =>
        ws.once('open', resolve).once('error', reject),
      )
      const closed = new Promise<number>((resolve) =>
        ws.once('close', (code) => resolve(code)),
      )
      await gateway.close()
      codes.push(await closed)
    }
    // Told why, with a close frame, both times: not cut off as if the
    // network failed (1006), as a socket still counted as deciding would be.
    assert.deepEqual(codes, [1011, 1011])
  },
)

test(
  'close() is not held up by a refused client that keeps its side open',
  options,
  async (t) => {
    const gateway = await startSupergateway(
      { stdio: mockCommand, outputTransport: 'ws', ...local },
      { onRequest: async () => ({ refuse: { status: 401, message: 'no' } }) },
    )
    // A client that reads the refusal and never ends its side.
    const socket = connect({
      port: gateway.port!,
      host: '127.0.0.1',
      allowHalfOpen: true,
    })
    t.after(() => socket.destroy())
    socket.on('error', () => {})
    socket.write(
      'GET /message HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    )
    let refusal = ''
    socket.on('data', (chunk) => (refusal += chunk))
    await until(() => refusal.includes('401'), 'the refusal arrived')
    const closed = await Promise.race([
      gateway.close().then(() => true),
      delay(2000).then(() => false),
    ])
    assert.ok(closed, 'close() waited for the client')
  },
)

// A server whose client left during initialize is kept for a retry, unless
// a hook is set that may tell clients apart: then it is stopped at once.
for (const transport of ['sse', 'ws'] as const)
  for (const hook of ['onMessage', 'serverProcess'] as const)
    test(
      `${transport}, ${hook}: a server whose client left during initialize is stopped, not kept for another`,
      options,
      async (t) => {
        const lines: string[] = []
        const line = (...args: unknown[]) =>
          lines.push(args.map(String).join(' '))
        const exits: unknown[] = []
        const gateway = await started(
          t,
          {
            stdio: `"${process.execPath}" tests/helpers/slow-start-peer.mjs 3000`,
            outputTransport: transport,
            ...local,
          },
          {
            logger: { info: line, error: line },
            onProcessExit: (exit) => exits.push(exit),
            ...(hook === 'onMessage'
              ? { onMessage: () => undefined }
              : { serverProcess: () => undefined }),
          },
        )
        const url = gateway.servers[0].url!
        const message = JSON.stringify(initialize())
        if (transport === 'sse') {
          const abort = new AbortController()
          const response = await fetch(url, { signal: abort.signal })
          const reader = response.body!.getReader()
          let text = ''
          while (!/event: endpoint\ndata: .+\n/.test(text))
            text += Buffer.from((await reader.read()).value!).toString()
          const endpoint = /event: endpoint\ndata: (.+)\n/.exec(text)![1]
          const posted = await fetch(new URL(endpoint.trim(), url), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: message,
          })
          assert.equal(posted.status, 202)
          abort.abort()
        } else {
          const ws = new WebSocket(url)
          await new Promise((resolve, reject) =>
            ws.once('open', resolve).once('error', reject),
          )
          ws.send(message)
          await delay(100)
          ws.close()
        }
        // Stopped long before the 30 s a kept server waits for a retry.
        await until(() => exits.length === 1, 'the server stopped at once')
        assert.ok(
          !lines.some((each) => /keeping the server/.test(each)),
          lines.join('\n'),
        )
      },
    )
