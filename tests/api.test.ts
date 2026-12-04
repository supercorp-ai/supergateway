import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import { WebSocket } from 'ws'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
// By the package's own name, as a dependent imports it.
import {
  startSupergateway,
  type Supergateway,
  type SupergatewayConfig,
  type Logger,
} from 'supergateway'
import { initialize, rpc } from './helpers/gateway-process.js'

const mock = {
  command: process.execPath,
  args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
}
const identity = {
  command: process.execPath,
  args: ['tests/helpers/lifecycle-identity-peer.mjs'],
}
const options = { timeout: 30000 }

const recording = () => {
  const lines: string[] = []
  const logger: Logger = {
    info: (...args) => lines.push(args.join(' ')),
    error: (...args) => lines.push(`error: ${args.join(' ')}`),
  }
  return { lines, logger }
}

const started = async (
  t: { after: (fn: () => Promise<void>) => void },
  config: SupergatewayConfig,
  ...rest: Parameters<typeof startSupergateway> extends [unknown, ...infer R]
    ? R
    : never
) => {
  const gateway = await startSupergateway(config, ...rest)
  t.after(() => gateway.close())
  return gateway
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test(
  'serves every output on the port the system chose, at the URLs it reports',
  options,
  async (t) => {
    const { lines, logger } = recording()
    const gateway = await started(
      t,
      {
        port: 0,
        host: '127.0.0.1',
        healthEndpoint: '/healthz',
        mcpServers: {
          http: { ...mock, outputTransport: 'streamableHttp' },
          events: { ...mock, outputTransport: 'sse' },
          socket: { ...mock, outputTransport: 'ws', apiKey: 'key' },
        },
      },
      { logger },
    )
    assert.ok(gateway.port > 0)
    const base = `127.0.0.1:${gateway.port}`
    assert.deepEqual(gateway.servers, [
      {
        name: 'http',
        path: '/http',
        outputTransport: 'streamableHttp',
        url: `http://${base}/http/mcp`,
      },
      {
        name: 'events',
        path: '/events',
        outputTransport: 'sse',
        url: `http://${base}/events/sse`,
      },
      {
        name: 'socket',
        path: '/socket',
        outputTransport: 'ws',
        url: `ws://${base}/socket/message`,
      },
    ])
    const [http, events, socket] = gateway.servers
    assert.equal((await rpc(http.url, initialize())).response.status, 200)
    const stream = await fetch(events.url)
    const reader = stream.body!.getReader()
    assert.match(
      new TextDecoder().decode((await reader.read()).value),
      /event: endpoint/,
    )
    await reader.cancel()
    const ws = new WebSocket(socket.url, {
      headers: { authorization: 'Bearer key' },
    })
    await new Promise((resolve, reject) =>
      ws.once('open', resolve).once('error', reject),
    )
    ws.close()
    assert.equal(await (await fetch(`http://${base}/healthz`)).text(), 'ok')
    // The command line's lines, each server's named, as with several servers.
    assert.ok(
      lines.includes(`Listening on port ${gateway.port}`),
      lines.join('\n'),
    )
    assert.ok(
      lines.includes(`[http] StreamableHttp endpoint: ${http.url}`),
      lines.join('\n'),
    )
  },
)

test(
  'one server is served at its own path, and its lines are not named',
  options,
  async (t) => {
    const { lines, logger } = recording()
    const gateway = await started(
      t,
      {
        port: 0,
        host: '127.0.0.1',
        outputTransport: 'streamableHttp',
        mcpServers: { git: mock },
      },
      { logger },
    )
    assert.equal(
      gateway.servers[0].url,
      `http://127.0.0.1:${gateway.port}/git/mcp`,
    )
    assert.ok(
      lines.includes(`StreamableHttp endpoint: ${gateway.servers[0].url}`),
      lines.join('\n'),
    )
  },
)

test(
  'close stops listening and every child, once however often it is called',
  options,
  async () => {
    const gateway = await startSupergateway({
      port: 0,
      host: '127.0.0.1',
      mcpServers: {
        a: { ...identity, outputTransport: 'streamableHttp', stateful: true },
      },
    })
    const { messages } = await rpc(gateway.servers[0].url, initialize())
    const pid = Number(
      (messages as { result: { serverInfo: { version: string } } }[])[0].result
        .serverInfo.version,
    )
    assert.ok(alive(pid))
    await Promise.all([gateway.close(), gateway.close()])
    await gateway.close()
    for (let i = 0; i < 100 && alive(pid); i++) await delay(50)
    assert.equal(alive(pid), false, 'the session child outlived close()')
    // The port is free again.
    const again = createServer()
    await new Promise<void>((resolve, reject) =>
      again.once('error', reject).listen(gateway.port, '127.0.0.1', resolve),
    )
    again.close()
  },
)

test(
  '${VAR} and the API key variables are read from env, as the command line reads them',
  options,
  async (t) => {
    const gateway = await started(
      t,
      {
        port: 0,
        host: '127.0.0.1',
        outputTransport: 'streamableHttp',
        mcpServers: {
          a: {
            command: process.execPath,
            args: ['tests/helpers/env-peer.mjs'],
            env: { ENV_PEER_VALUE: '${TOKEN}' },
          },
        },
      },
      { env: { TOKEN: 'from-env', SUPERGATEWAY_API_KEY: 'key' } },
    )
    const { url } = gateway.servers[0]
    assert.equal((await rpc(url, initialize())).response.status, 401)
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer key',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(initialize()),
    })
    assert.match(await response.text(), /\\"value\\":\\"from-env\\"/)
  },
)

test(
  'warns where the command line warns: no key off loopback, a WebSocket any page can use',
  options,
  async (t) => {
    const { lines, logger } = recording()
    await started(
      t,
      {
        port: 0,
        host: '0.0.0.0',
        mcpServers: {
          open: { ...mock, outputTransport: 'ws', autoApprove: [] },
          allowed: {
            ...mock,
            outputTransport: 'ws',
            cors: ['https://app.example'],
          },
        },
      },
      { logger },
    )
    const warnings = lines.filter((line) => line.startsWith('error: '))
    assert.equal(warnings.length, 3, warnings.join('\n'))
    assert.match(warnings[0], /Warning: .*autoApprove/)
    assert.match(warnings[1], /No API key is set for "open" and "allowed"/)
    assert.match(
      warnings[2],
      /Neither "cors" nor an API key is set for "open",/,
    )
    // One server: the command line's wording, without names.
    const one = recording()
    await started(
      t,
      {
        port: 0,
        host: '0.0.0.0',
        mcpServers: { a: { ...mock, outputTransport: 'ws' } },
      },
      { logger: one.logger },
    )
    assert.match(one.lines.join('\n'), /No API key is set, so anyone/)
    assert.match(one.lines.join('\n'), /Neither --cors nor an API key is set/)
  },
)

test('refuses what the command line refuses, before starting anything', async () => {
  const refused = async (config: unknown, message: RegExp, env = {}) => {
    const outcome = startSupergateway(config as SupergatewayConfig, { env })
    // Stopped if it started after all, so a failure doesn't hold the test open.
    outcome.then(
      (gateway) => gateway.close(),
      () => {},
    )
    await assert.rejects(outcome, message)
  }
  await refused(undefined, /^Error: The config must be an object$/)
  await refused(
    { mcpServers: {} },
    /^Error: config:2:3: mcpServers: There is no enabled server to serve$/,
  )
  await refused(
    { port: 65536, mcpServers: { a: { ...mock, outputTransport: 'sse' } } },
    /^Error: config: port: Expected a whole number from 0 to 65535$/,
  )
  await refused(
    {
      healthEndpoint: '/a/sse',
      mcpServers: { a: { ...mock, outputTransport: 'sse' } },
    },
    /^Error: config: "a" serves \/a\/sse, which is also the gateway's health endpoint$/,
  )
  await refused(
    {
      mcpServers: {
        a: {
          url: 'http://127.0.0.1:1/mcp',
          type: 'http',
          outputTransport: 'stdio',
        },
      },
    } as unknown,
    /"a" is served on stdio\. startSupergateway serves over HTTP/,
  )
  await refused(
    { mcpServers: { a: { ...mock, outputTransport: 'sse' } } },
    /SUPERGATEWAY_API_KEY_FILE/,
    {
      SUPERGATEWAY_API_KEY_FILE: '/nonexistent/keys',
    },
  )
})

test(
  'a port already in use rejects, and stops what it started',
  options,
  async (t) => {
    const first = await started(t, {
      port: 0,
      host: '127.0.0.1',
      mcpServers: { a: { ...mock, outputTransport: 'sse' } },
    })
    await assert.rejects(
      startSupergateway({
        port: first.port,
        host: '127.0.0.1',
        mcpServers: { a: { ...mock, outputTransport: 'sse' } },
      }),
      { code: 'EADDRINUSE' },
    )
  },
)

// The bridges take their process over, so each runs in a child of its own.
for (const [kind, output] of [
  ['sse', 'sse'],
  ['http', 'streamableHttp'],
] as const)
  for (const key of [undefined, 'bridge-key'])
    test(
      `the ${kind} bridge serves a remote server on stdio${key ? ', with headers' : ''}`,
      options,
      async (t) => {
        const upstream: Supergateway = await started(t, {
          port: 0,
          host: '127.0.0.1',
          mcpServers: {
            a: {
              ...mock,
              outputTransport: output,
              ...(key && { apiKey: key }),
            },
          },
        })
        const client = new Client({ name: 'api-test', version: '1.0.0' })
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [
              'tests/helpers/api-bridge.mjs',
              kind,
              upstream.servers[0].url,
              ...(key ? [`Bearer ${key}`] : []),
            ],
            stderr: 'ignore',
          }),
        )
        const { tools } = await client.listTools()
        assert.ok(tools.length > 0)
        await client.close()
      },
    )
