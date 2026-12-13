import { test } from 'node:test'
import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import {
  startSupergateway,
  type SupergatewayFlags,
  type SupergatewayOptions,
  type Logger,
} from 'supergateway'
import { initialize, rpc } from './helpers/gateway-process.js'
import { WebSocket } from 'ws'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// What the library's hooks must never allow, whatever a client or a hook
// does: one key's process or session reaching another, the caller's process
// crashing, more processes than the cap.

const whoami = (...flags: string[]) => ({
  command: process.execPath,
  args: ['tests/helpers/whoami-peer.mjs', ...flags],
})
const whoamiCommand = `"${process.execPath}" tests/helpers/whoami-peer.mjs`
const options = { timeout: 30000 }
const local = { port: 0, host: '127.0.0.1' }
const mcp = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
}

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

const byUser: SupergatewayOptions['serverProcess'] = ({ headers }) =>
  headers['x-user']
    ? { env: { ENV_PEER_VALUE: `token-of-${headers['x-user']}` } }
    : undefined

const json = async (response: Response) => {
  const text = await response.text()
  return text.startsWith('{')
    ? JSON.parse(text)
    : JSON.parse(/data: (.*)/.exec(text)![1])
}

test(
  'a client who left mid-initialize leaves its process to no one of another key',
  options,
  async (t) => {
    const gateway = await started(
      t,
      {
        ...local,
        config: {
          mcpServers: { a: { ...whoami('--slow'), outputTransport: 'sse' } },
        },
      },
      { serverProcess: byUser },
    )
    const base = `http://127.0.0.1:${gateway.port}`
    const open = async (user: string) => {
      const controller = new AbortController()
      const stream = await fetch(gateway.servers[0].url!, {
        headers: { 'x-user': user },
        signal: controller.signal,
      })
      const reader = stream.body!.getReader()
      let text = ''
      const until = async (pattern: RegExp) => {
        while (!pattern.test(text))
          text += new TextDecoder().decode((await reader.read()).value)
        return pattern.exec(text)!
      }
      const [, endpoint] = await until(/data: (\/\S+)/)
      await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-user': user },
        body: JSON.stringify(initialize()),
      })
      return { controller, until }
    }
    const ann = await open('ann')
    await delay(200)
    // She leaves before her slow server has answered.
    ann.controller.abort()
    await delay(100)
    const bob = await open('bob')
    const [, answer] = await bob.until(/data: (\{.*"instructions".*\})/)
    const { value } = JSON.parse(JSON.parse(answer).result.instructions)
    assert.equal(value, 'token-of-bob')
    bob.controller.abort()
  },
)

test(
  'a WebSocket client who left mid-initialize leaves its process to no one of another key',
  options,
  async (t) => {
    const gateway = await started(
      t,
      {
        ...local,
        config: {
          mcpServers: { a: { ...whoami('--slow'), outputTransport: 'ws' } },
        },
      },
      // The serverProcess hook alone: no onMessage.
      { serverProcess: byUser },
    )
    const [server] = gateway.servers
    const status = () => gateway.status().servers[0]
    const until = async (check: () => boolean, what: string) => {
      for (let i = 0; i < 400 && !check(); i++) await delay(25)
      assert.ok(check(), what)
    }
    const open = async (user: string) => {
      const ws = new WebSocket(server.url!, { headers: { 'x-user': user } })
      await new Promise((resolve, reject) =>
        ws.once('open', resolve).once('error', reject),
      )
      return ws
    }
    const ann = await open('ann')
    ann.send(JSON.stringify(initialize()))
    await until(() => status().processes.running === 1, "ann's process runs")
    // She leaves before her slow server has answered.
    ann.close()
    await until(() => status().connections === 0, 'ann is gone')
    const bob = await open('bob')
    const reply = new Promise<string>((resolve) =>
      bob.once('message', (data) => resolve(String(data))),
    )
    bob.send(JSON.stringify(initialize()))
    const { value } = JSON.parse(JSON.parse(await reply).result.instructions)
    assert.equal(value, 'token-of-bob')
    bob.close()
  },
)

test(
  "a session is its key's: another key's client is told it does not exist",
  options,
  async (t) => {
    const gateway = await started(
      t,
      {
        ...local,
        config: {
          mcpServers: {
            http: {
              ...whoami(),
              outputTransport: 'streamableHttp',
              stateful: true,
            },
            events: { ...whoami(), outputTransport: 'sse' },
          },
        },
      },
      { serverProcess: byUser },
    )
    const [http, events] = gateway.servers
    const opened = await fetch(http.url!, {
      method: 'POST',
      headers: { ...mcp, 'x-user': 'ann' },
      body: JSON.stringify(initialize()),
    })
    await opened.text()
    const session = opened.headers.get('mcp-session-id')!
    const asUser = (user: string, method = 'POST') =>
      fetch(http.url!, {
        method,
        headers: { ...mcp, 'x-user': user, 'mcp-session-id': session },
        ...(method === 'POST' && {
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        }),
      })
    assert.equal((await asUser('bob')).status, 404)
    assert.equal((await asUser('bob', 'GET')).status, 404)
    assert.equal((await asUser('bob', 'DELETE')).status, 404)
    const own = await asUser('ann')
    assert.equal(own.status, 200)
    await own.text()

    // SSE: the session's message URL is its key's too.
    const controller = new AbortController()
    const stream = await fetch(events.url!, {
      headers: { 'x-user': 'ann' },
      signal: controller.signal,
    })
    const reader = stream.body!.getReader()
    const endpoint = /data: (\/\S+)/.exec(
      new TextDecoder().decode((await reader.read()).value),
    )![1]
    const post = (user: string) =>
      fetch(`http://127.0.0.1:${gateway.port}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-user': user },
        body: JSON.stringify(initialize()),
      })
    assert.equal((await post('bob')).status, 503)
    assert.equal((await post('ann')).status, 202)
    controller.abort()
  },
)

test("a 2026-07-28 continuation is its key's", options, async (t) => {
  const gateway = await started(
    t,
    {
      stdio: `"${process.execPath}" tests/helpers/signed-continuation-peer.mjs`,
      outputTransport: 'streamableHttp',
      ...local,
    },
    { serverProcess: byUser },
  )
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'safety', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': { roots: {} },
  }
  const call = async (user: string, id: number, more: object = {}) =>
    json(
      await fetch(gateway.servers[0].url!, {
        method: 'POST',
        headers: {
          ...mcp,
          'x-user': user,
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': 'roots',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { _meta: meta, name: 'roots', arguments: {}, ...more },
        }),
      }),
    )
  const first = await call('ann', 1)
  const { requestState } = first.result
  const next = {
    inputResponses: {
      locations: { roots: [{ uri: 'file:///scratch', name: 'scratch' }] },
    },
    requestState,
  }
  const stolen = await call('bob', 2, next)
  assert.match(
    stolen.error.message,
    /Continuation expired or backend unavailable/,
  )
  const own = await call('ann', 3, next)
  assert.ok(own.result.content, JSON.stringify(own))
})

test(
  'no hook can crash the caller: what they return is checked',
  options,
  async (t) => {
    const { lines, logger } = recording()
    const refusals: unknown[] = [
      { message: 'x', status: 1000 },
      { message: 'x', status: '403\r\nSet-Cookie: a=1' },
      { message: 'x', status: 403.5 },
      { message: 'x', status: 399 },
      { message: 42 },
      { message: 'x', code: 1.5 },
      null,
    ]
    let next = 0
    const gateway = await started(
      t,
      { stdio: whoamiCommand, outputTransport: 'streamableHttp', ...local },
      {
        logger,
        onRequest: () =>
          ({ refuse: refusals[next++] }) as ReturnType<
            NonNullable<SupergatewayOptions['onRequest']>
          >,
      },
    )
    for (const _ of refusals) {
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
    }
    assert.equal(
      lines.filter((line) =>
        /The onRequest hook refused with .*: a refusal is/.test(line),
      ).length,
      refusals.length,
      lines.join('\n'),
    )
    // A valid refusal, at the edges of what is allowed, is sent as given.
    const statuses = [400, 599]
    let edge = 0
    const edges = await started(
      t,
      { stdio: whoamiCommand, outputTransport: 'streamableHttp', ...local },
      {
        onRequest: () => ({
          refuse: { message: 'edge', status: statuses[edge++], code: 7 },
        }),
      },
    )
    for (const status of statuses)
      assert.equal(
        (await rpc(edges.servers[0].url!, initialize())).response.status,
        status,
      )

    const choices: unknown[] = [
      { env: null },
      { env: { A: 1 } },
      { key: 5 },
      'a string',
      // Neither an object nor anything with keys of its own.
      7,
      true,
      { env: 'a string' },
      ['an array'],
      { envs: { A: 'misspelt' } },
      { env: { 'A=B': 'x' } },
      { env: { A: 'nul\0inside' } },
      // Partly right is wrong.
      { env: { A: 'fine', 'B=C': 'x' } },
      Promise.resolve({ env: { A: 'async' } }),
    ]
    let choice = 0
    const processes = await started(
      t,
      { stdio: whoamiCommand, outputTransport: 'streamableHttp', ...local },
      {
        logger,
        serverProcess: () =>
          choices[choice++] as ReturnType<
            NonNullable<SupergatewayOptions['serverProcess']>
          >,
      },
    )
    for (const _ of choices)
      assert.equal(
        (await rpc(processes.servers[0].url!, initialize())).response.status,
        500,
      )
    // Each said to be what it is: none taken for a hook that failed.
    assert.equal(
      lines.filter((line) =>
        /serverProcess hook returned what is not/.test(line),
      ).length,
      choices.length,
      lines.join('\n'),
    )
  },
)

test(
  "a refused onMessage refusal is a fixed error; a hook can't change the message sent",
  options,
  async (t) => {
    const { lines, logger } = recording()
    const gateway = await started(
      t,
      { stdio: whoamiCommand, outputTransport: 'streamableHttp', ...local },
      {
        logger,
        onMessage: ({ direction, message }) => {
          if (direction !== 'toServer') return
          // Changing what it was shown changes nothing.
          ;(message.params as Record<string, unknown>).name = 'other'
          if (message.method === 'tools/call')
            return { refuse: { message: 7 } } as never
        },
      },
    )
    const url = gateway.servers[0].url!
    const answer = await json(
      await fetch(url, {
        method: 'POST',
        headers: mcp,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'whoami', arguments: {} },
        }),
      }),
    )
    assert.deepEqual(answer.error, {
      code: -32603,
      message: 'The message could not be checked',
    })
    assert.ok(lines.some((line) => /onMessage hook refused with/.test(line)))
    // The initialize reached the server unchanged: it answered as itself.
    const { messages } = await rpc(url, initialize())
    assert.equal(
      (messages[0] as { result: { serverInfo: { name: string } } }).result
        .serverInfo.name,
      'whoami-peer',
    )
  },
)

test(
  'a WebSocket upgrade reset while onRequest decides leaves the caller running',
  options,
  async (t) => {
    const gateway = await started(
      t,
      { stdio: whoamiCommand, outputTransport: 'ws', ...local },
      {
        onRequest: async () => {
          await delay(100)
        },
      },
    )
    const socket = connect(gateway.port!, '127.0.0.1')
    await new Promise((resolve) => socket.once('connect', resolve))
    socket.write(
      'GET /message HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    )
    await delay(20)
    socket.resetAndDestroy()
    await delay(300)
    // Still serving.
    assert.equal(gateway.status().state, 'running')
  },
)

test(
  'health endpoints are never shown to the hooks, alone or beside others',
  options,
  async (t) => {
    const seen: string[] = []
    const hooks: SupergatewayOptions = {
      onRequest: ({ method, path }) => {
        seen.push(`${method} ${path}`)
        return { refuse: { message: 'no' } }
      },
    }
    const alone = await started(
      t,
      {
        stdio: whoamiCommand,
        outputTransport: 'streamableHttp',
        healthEndpoint: '/healthz',
        ...local,
      },
      hooks,
    )
    const several = await started(
      t,
      {
        ...local,
        healthEndpoint: '/healthz',
        config: {
          mcpServers: {
            a: {
              ...whoami(),
              outputTransport: 'streamableHttp',
              healthEndpoint: '/up',
            },
            b: { ...whoami(), outputTransport: 'sse' },
          },
        },
      },
      hooks,
    )
    const at = (gateway: { port?: number }, path: string, method = 'GET') =>
      fetch(`http://127.0.0.1:${gateway.port}${path}`, { method })
    assert.equal((await at(alone, '/healthz')).status, 200)
    assert.equal((await at(several, '/healthz')).status, 200)
    assert.equal((await at(several, '/a/up')).status, 200)
    // Not a health check: a POST to the same path, and any other route.
    assert.equal((await at(alone, '/healthz', 'POST')).status, 403)
    assert.equal((await at(alone, '/mcp')).status, 403)
    assert.deepEqual(seen, ['POST /healthz', 'GET /mcp'])
  },
)

test(
  'processes kept to keys: one cap for the server, and none kept forever',
  { timeout: 60000 },
  async (t) => {
    const pooled = (sharing: 'sequential' | 'all') =>
      started(
        t,
        {
          ...local,
          config: {
            mcpServers: {
              a: {
                ...whoami(),
                outputTransport: 'streamableHttp',
                processSharing: sharing,
                maxProcesses: 1,
                minProcesses: 1,
                processIdleTimeout: 300,
              },
            },
          },
        },
        {
          serverProcess: ({ headers }) => ({
            key: headers['x-user'] as string,
            env: { ENV_PEER_VALUE: headers['x-user'] as string },
          }),
        },
      )
    // "all" takes no processIdleTimeout in a config file; its partitions'
    // idle processes are covered in processPool.test.ts.
    for (const sharing of ['sequential'] as const) {
      const gateway = await pooled(sharing)
      const url = gateway.servers[0].url!
      const as = async (user: string) => {
        const answer = await json(
          await fetch(url, {
            method: 'POST',
            headers: { ...mcp, 'x-user': user },
            body: JSON.stringify(initialize()),
          }),
        )
        return JSON.parse(answer.result.instructions) as {
          pid: number
          value: string
        }
      }
      // Never the process kept from the start, which has the server's env.
      const ann = await as('ann')
      assert.equal(ann.value, 'ann', sharing)
      // The cap is on the processes the pool holds: one it stopped to make
      // room may still be exiting (taskkill on Windows takes a moment), so
      // the count settles rather than holding at every instant.
      const settles = async (count: number) => {
        for (let i = 0; i < 400; i++) {
          if (gateway.status().servers[0].processes.running === count) return
          await delay(25)
        }
        assert.fail(
          `${sharing}: ${JSON.stringify(gateway.status().servers[0].processes)}`,
        )
      }
      let last = ann
      for (const user of ['bob', 'cy', 'dee']) {
        last = await as(user)
        assert.equal(last.value, user, sharing)
        await settles(1)
      }
      // A key's process with no client left stops after the idle timeout; the
      // one minProcesses keeps for clients with no key comes back.
      const alive = () => {
        try {
          process.kill(last.pid, 0)
          return true
        } catch {
          return false
        }
      }
      for (let i = 0; i < 400 && alive(); i++) await delay(25)
      assert.ok(!alive(), `${sharing}: the last key's process was kept`)
      await settles(1)
      assert.equal(gateway.status().servers[0].processes.idle, 1, sharing)
    }
  },
)

test(
  'a busy key leaves no room under the cap: another key is told to retry',
  options,
  async (t) => {
    const gateway = await started(
      t,
      {
        ...local,
        config: {
          mcpServers: {
            a: {
              command: process.execPath,
              args: ['tests/helpers/slow-peer.mjs'],
              outputTransport: 'streamableHttp',
              processSharing: 'all',
              maxProcesses: 1,
            },
          },
        },
      },
      {
        serverProcess: ({ headers }) => ({ key: headers['x-user'] as string }),
      },
    )
    const url = gateway.servers[0].url!
    const slow = fetch(url, {
      method: 'POST',
      headers: { ...mcp, 'x-user': 'ann' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'slow', arguments: { ms: 1000 } },
      }),
    })
    await delay(300)
    const other = await fetch(url, {
      method: 'POST',
      headers: { ...mcp, 'x-user': 'bob' },
      body: JSON.stringify(initialize()),
    })
    assert.equal(other.status, 503)
    assert.equal(other.headers.get('retry-after'), '1')
    await (await slow).text()
  },
)

test('errors about a secret flag never repeat its value', async () => {
  for (const [flags, secret] of [
    [{ stdio: 'x', apiKey: 12345 }, '12345'],
    [{ stdio: 'x', oauth2Bearer: 98765 }, '98765'],
    [{ stdio: 'x', header: '1e3' }, '1e3'],
  ] as const)
    await assert.rejects(
      startSupergateway(flags as unknown as SupergatewayFlags),
      (error: Error) => !error.message.includes(secret),
    )
})

test(
  'a stateful 2026-07-28 request given up while it waits past the cap leaves the caller running',
  options,
  async (t) => {
    const uncaught: unknown[] = []
    const record = (error: unknown) => uncaught.push(error)
    process.on('uncaughtException', record)
    process.on('unhandledRejection', record)
    t.after(() => {
      process.off('uncaughtException', record)
      process.off('unhandledRejection', record)
    })
    const pids = mkdtempSync(join(tmpdir(), 'sg-refused-'))
    t.after(() =>
      rmSync(pids, { recursive: true, force: true, maxRetries: 10 }),
    )
    const gateway = await started(
      t,
      {
        ...local,
        config: {
          mcpServers: {
            s: {
              command: process.execPath,
              args: ['tests/helpers/stubborn-peer.mjs'],
              env: { CLEANUP_PIDS: pids },
              outputTransport: 'streamableHttp',
              stateful: true,
              maxProcesses: 1,
            },
          },
        },
      },
      {},
    )
    const url = gateway.servers[0].url!
    const modern = (id: number, name: string, signal?: AbortSignal) =>
      fetch(url, {
        method: 'POST',
        signal,
        headers: {
          ...mcp,
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': name,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name,
            arguments: {},
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'c', version: '1' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      })
    // One request holds the only process, and never gets an answer.
    const holding = new AbortController()
    t.after(() => holding.abort())
    void modern(1, 'hang', holding.signal).catch(() => {})
    for (
      let i = 0;
      i < 200 && gateway.status().servers[0].processes.running < 1;
      i++
    )
      await delay(25)
    // Another waits for it, and its client leaves while it waits.
    const leaving = new AbortController()
    const waiting = modern(2, 'ping', leaving.signal).catch(() => undefined)
    const queued = () => gateway.status().servers[0].processes.queued
    for (let i = 0; i < 200 && queued() < 1; i++) await delay(25)
    assert.equal(queued(), 1)
    leaving.abort()
    assert.equal(await waiting, undefined)
    for (let i = 0; i < 200 && queued() > 0; i++) await delay(25)
    assert.equal(queued(), 0)
    // Dropped, and nothing tried to answer it.
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(uncaught, [])
  },
)
