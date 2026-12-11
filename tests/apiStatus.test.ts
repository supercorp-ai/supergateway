import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import {
  startSupergateway,
  type SupergatewayFlags,
  type SupergatewayStatus,
} from 'supergateway'
import { gatewayTimeout, initialize, rpc } from './helpers/gateway-process.js'
import { readyTimeout } from './helpers/slow-host.js'

// gateway.status(): what each server is doing, read from what the gateway
// keeps. Each case drives a gateway and reads it back.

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
) => {
  const gateway = await startSupergateway(flags)
  t.after(() => gateway.close())
  return gateway
}

const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 200 && !check(); i++) await delay(25)
  assert.ok(check(), what)
}

const idle = { running: 0, idle: 0, queued: 0, restarts: 0 }

test(
  'before any client: running, nothing started, nothing known',
  options,
  async (t) => {
    const gateway = await started(t, {
      stdio: mockCommand,
      outputTransport: 'streamableHttp',
      ...local,
    })
    const status: SupergatewayStatus = gateway.status()
    assert.deepEqual(status, {
      state: 'running',
      port: gateway.port,
      host: '127.0.0.1',
      servers: [
        {
          ...gateway.servers[0],
          connections: 0,
          health: { state: 'unknown' },
          processes: idle,
        },
      ],
    })
    // Plain JSON, the same once serialized.
    assert.deepEqual(JSON.parse(JSON.stringify(status)), status)
  },
)

test(
  'a stateful session: one connection and its process; after close, none and how it exited',
  options,
  async () => {
    const gateway = await startSupergateway({
      stdio: mockCommand,
      outputTransport: 'streamableHttp',
      stateful: true,
      ...local,
    })
    const url = gateway.servers[0].url!
    assert.equal((await rpc(url, initialize())).response.status, 200)
    const [server] = gateway.status().servers
    assert.equal(server.connections, 1)
    assert.equal(server.processes.running, 1)
    assert.equal(server.processes.lastExit, undefined)
    const closing = gateway.close()
    assert.equal(gateway.status().state, 'closing')
    await closing
    const after = gateway.status()
    assert.equal(after.state, 'closed')
    assert.equal(after.servers[0].connections, 0)
    assert.equal(after.servers[0].processes.running, 0)
    const { lastExit } = after.servers[0].processes
    assert.ok(lastExit, 'the stopped process is reported')
    assert.equal(typeof lastExit.at, 'string')
    assert.ok(!Number.isNaN(Date.parse(lastExit.at)))
  },
)

test(
  'stateless: no connection outlives its request, nor does its process',
  options,
  async (t) => {
    const gateway = await started(t, {
      stdio: mockCommand,
      outputTransport: 'streamableHttp',
      ...local,
    })
    await rpc(gateway.servers[0].url!, initialize())
    await until(
      () => gateway.status().servers[0].processes.lastExit !== undefined,
      'the request process exited',
    )
    const [server] = gateway.status().servers
    assert.equal(server.connections, 0)
    assert.equal(server.processes.running, 0)
  },
)

test(
  'SSE and WebSocket connections are counted while open',
  options,
  async (t) => {
    const gateway = await started(t, {
      ...local,
      config: {
        mcpServers: {
          events: { ...mock, outputTransport: 'sse' },
          socket: { ...mock, outputTransport: 'ws' },
        },
      },
    })
    const [events, socket] = gateway.servers
    const stream = await fetch(events.url!)
    const reader = stream.body!.getReader()
    await reader.read()
    const ws = new WebSocket(socket.url!)
    await new Promise((resolve, reject) =>
      ws.once('open', resolve).once('error', reject),
    )
    await until(
      () =>
        gateway.status().servers.every((server) => server.connections === 1),
      'both connections counted',
    )
    assert.ok(
      gateway
        .status()
        .servers.every((server) => server.processes.running === 1),
    )
    await reader.cancel()
    ws.close()
    await until(
      () =>
        gateway.status().servers.every((server) => server.connections === 0),
      'both connections gone',
    )
  },
)

test(
  'health: unknown until the health check runs, then what it found',
  options,
  async (t) => {
    const healthy = await started(t, {
      stdio: mockCommand,
      outputTransport: 'streamableHttp',
      healthCheck: 'server',
      healthEndpoint: '/healthz',
      ...local,
    })
    assert.deepEqual(healthy.status().servers[0].health, { state: 'unknown' })
    await fetch(`http://127.0.0.1:${healthy.port}/healthz`)
    const health = healthy.status().servers[0].health
    assert.equal(health.state, 'healthy')
    assert.ok(!Number.isNaN(Date.parse(health.checkedAt!)))

    const broken = await started(t, {
      stdio: `"${process.execPath}" -e "process.exit(3)"`,
      outputTransport: 'streamableHttp',
      healthCheck: 'server',
      healthEndpoint: '/healthz',
      ...local,
    })
    const answer = await fetch(`http://127.0.0.1:${broken.port}/healthz`)
    assert.equal(answer.status, 503)
    const failed = broken.status().servers[0].health
    assert.equal(failed.state, 'unhealthy')
    assert.equal(
      failed.error,
      (await answer.text()).replace(/^unhealthy: /, ''),
    )
  },
)

test(
  'pooled processes: kept idle, and clients queued past the cap',
  options,
  async (t) => {
    const kept = await started(t, {
      ...local,
      config: {
        mcpServers: {
          a: {
            ...mock,
            outputTransport: 'streamableHttp',
            processSharing: 'sequential',
            minProcesses: 1,
          },
        },
      },
    })
    await until(
      () => kept.status().servers[0].processes.running === 1,
      'the process kept from the start runs',
    )
    assert.equal(kept.status().servers[0].processes.idle, 1)

    const capped = await started(t, {
      ...local,
      config: {
        mcpServers: {
          slow: {
            command: process.execPath,
            args: ['tests/helpers/slow-peer.mjs'],
            outputTransport: 'streamableHttp',
            processSharing: 'sequential',
            maxProcesses: 1,
          },
        },
      },
    })
    const url = capped.servers[0].url!
    const call = (id: number) =>
      rpc(url, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'slow', arguments: { ms: 1500 } },
      })
    const calls = [call(1), call(2)]
    await until(
      () => capped.status().servers[0].processes.queued === 1,
      'the second client waits for the one process',
    )
    await Promise.all(calls)
    assert.equal(capped.status().servers[0].processes.queued, 0)
  },
)

test(
  'a shared process that stops by itself is restarted, and counted',
  { timeout: 60000 },
  async (t) => {
    const gateway = await started(t, {
      ...local,
      config: {
        mcpServers: {
          dies: {
            command: process.execPath,
            args: ['-e', 'setTimeout(() => process.exit(1), 50)'],
            outputTransport: 'streamableHttp',
            processSharing: 'all',
            minProcesses: 1,
          },
        },
      },
    })
    await until(
      () => gateway.status().servers[0].processes.restarts >= 1,
      'a restart is counted',
    )
    assert.ok(gateway.status().servers[0].processes.lastExit)
  },
)

test(
  'status holds no secrets: no env, arguments, headers or keys',
  options,
  async (t) => {
    const gateway = await started(t, {
      ...local,
      apiKey: 'secret-key',
      config: {
        mcpServers: {
          a: {
            ...mock,
            env: { TOKEN: 'secret-env' },
            headers: { Authorization: 'Bearer secret-header' },
            outputTransport: 'sse',
          },
        },
      },
    })
    const text = JSON.stringify(gateway.status())
    for (const secret of [
      'secret-key',
      'secret-env',
      'secret-header',
      'mock-mcp-server',
    ])
      assert.ok(!text.includes(secret), `${secret} in ${text}`)
  },
)

// A server on stdio output: in a child of its own, which prints its status.
const onStdio = async (
  t: TestContext,
  flags: SupergatewayFlags,
  send: object[],
) => {
  const statusDelay = 1500
  const child = spawn(
    process.execPath,
    ['tests/helpers/api-start.mjs', JSON.stringify(flags)],
    { env: { ...process.env, STATUS_AFTER_MS: String(statusDelay) } },
  )
  const exited = once(child, 'exit').then(
    ([code, signal]) => code ?? signal,
    (error: Error) => error.message,
  )
  t.after(async () => {
    child.stdin.end()
    await Promise.race([exited, delay(6500, undefined, { ref: false })])
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL')
    await exited
  })
  child.stdout.resume()
  let stderr = ''
  child.stdin.on('error', (error) => (stderr += `${error.message}\n`))
  const status = new Promise<string>((resolve) => {
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
      const line = /^status (.*)\r?\n/m.exec(stderr)
      if (line) resolve(line[1])
    })
  })
  for (const message of send) child.stdin.write(`${JSON.stringify(message)}\n`)
  const snapshot = await Promise.race([
    status,
    exited.then((result) => {
      stderr += `stdio child exited (${result})\n`
      return undefined
    }),
    delay(readyTimeout() + statusDelay, undefined, { ref: false }),
  ])
  assert.ok(snapshot, `stdio child did not report status:\n${stderr}`)
  child.stdin.end()
  assert.equal(await exited, 0, `stdio child failed:\n${stderr}`)
  return JSON.parse(snapshot) as SupergatewayStatus
}

test(
  "a server on stdio: its client, and a combined one's processes",
  { timeout: gatewayTimeout(30000) },
  async (t) => {
    const upstream = await started(t, {
      stdio: mockCommand,
      outputTransport: 'streamableHttp',
      ...local,
    })
    const remote = await onStdio(
      t,
      { streamableHttp: upstream.servers[0].url },
      [],
    )
    assert.deepEqual(remote, {
      state: 'running',
      servers: [
        {
          name: 'default',
          path: '/',
          outputTransport: 'stdio',
          connections: 1,
          health: { state: 'unknown' },
          processes: idle,
        },
      ],
    })
    const combined = await onStdio(
      t,
      {
        config: {
          mcpServers: {
            both: {
              outputTransport: 'stdio',
              mcpServers: { a: mock, b: mock },
            },
          },
        },
      },
      [initialize()],
    )
    assert.equal(combined.servers[0].processes.running, 2)
    // Nothing of it signs in: no logins to report.
    assert.equal('logins' in combined.servers[0], false)
  },
)

// Each listening transport, as a config file entry.
const transports = {
  sse: { outputTransport: 'sse' },
  ws: { outputTransport: 'ws' },
  stateless: { outputTransport: 'streamableHttp' },
  stateful: { outputTransport: 'streamableHttp', stateful: true },
} as const

test(
  'health on every listening transport: a server that exits is unhealthy',
  options,
  async (t) => {
    for (const [name, transport] of Object.entries(transports)) {
      const broken = await started(t, {
        ...local,
        config: {
          healthEndpoint: '/healthz',
          mcpServers: {
            [name]: {
              command: process.execPath,
              args: ['-e', 'process.exit(3)'],
              healthCheck: 'server',
              ...transport,
            },
          },
        },
      })
      const answer = await fetch(`http://127.0.0.1:${broken.port}/healthz`)
      assert.equal(answer.status, 503, name)
      await answer.text()
      assert.equal(broken.status().servers[0].health.state, 'unhealthy', name)
    }
  },
)

test(
  "a combined server's kept processes start with the gateway, on every listening transport",
  options,
  async (t) => {
    for (const [name, transport] of Object.entries(transports)) {
      const gateway = await started(t, {
        ...local,
        config: {
          mcpServers: {
            [name]: {
              ...transport,
              mcpServers: {
                a: { ...mock, processSharing: 'sequential', minProcesses: 1 },
              },
            },
          },
        },
      })
      // Before any client.
      await until(
        () => gateway.status().servers[0].processes.running === 1,
        `${name}: the process kept from the start runs`,
      )
      assert.equal(gateway.status().servers[0].processes.idle, 1, name)
    }
  },
)
