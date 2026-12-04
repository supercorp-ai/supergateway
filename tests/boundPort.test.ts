import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  gatewayTimeout,
  initialize,
  launchGateway,
  peerCommand,
  rpc,
} from './helpers/gateway-process.js'

// With --port 0 the system chooses the port. The log names the one it chose,
// so a launcher can read where to connect instead of finding a free port
// itself (and racing for it).
const options = { timeout: gatewayTimeout(20000) }

const boundPort = (log: string) => {
  const port = Number(/Listening on port (\d+)/.exec(log)?.[1])
  assert.ok(port > 0, log)
  return port
}

for (const [name, args, endpoint] of [
  ['SSE', [], '/sse'],
  ['WebSocket', ['--outputTransport', 'ws'], '/message'],
  ['Streamable HTTP', ['--outputTransport', 'streamableHttp'], '/mcp'],
  [
    'stateful Streamable HTTP',
    ['--outputTransport', 'streamableHttp', '--stateful'],
    '/mcp',
  ],
] as const)
  test(`${name} on --port 0 logs the port it bound`, options, async (t) => {
    const gateway = launchGateway(t, [
      '--stdio',
      peerCommand,
      ...args,
      '--port',
      '0',
      '--host',
      '127.0.0.1',
    ])
    await gateway.ready()
    // The endpoint line follows "Listening on port", and can arrive later.
    await gateway.waitFor(
      () => /endpoint: \S+\n/.test(gateway.output() + gateway.errors()),
      'log its endpoint',
    )
    const log = gateway.output() + gateway.errors()
    const port = boundPort(log)
    // The startup listing still shows the setting as given.
    assert.match(log, /- port: 0\n/)
    assert.match(
      log,
      new RegExp(`(http|ws)://127\\.0\\.0\\.1:${port}${endpoint}\\n`),
    )
    assert.doesNotMatch(log, /:0\//)
    if (endpoint === '/mcp') {
      const { response } = await rpc(
        `http://127.0.0.1:${port}/mcp`,
        initialize(),
      )
      assert.equal(response.status, 200)
    }
  })

test(
  'several servers on --port 0 log the port they share',
  options,
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'sg-bound-'))
    const file = join(dir, 'servers.json')
    const [command, ...rest] = peerCommand.split(' ')
    writeFileSync(
      file,
      JSON.stringify({
        port: 0,
        host: '127.0.0.1',
        outputTransport: 'streamableHttp',
        mcpServers: {
          a: { command, args: rest },
          b: { command, args: rest },
        },
      }),
    )
    const gateway = launchGateway(t, ['--config', file])
    await gateway.ready()
    await gateway.waitFor(
      // The endpoint line, not the `streamableHttpPath:` setting before it.
      () =>
        /endpoint: http:\S+\/b\/mcp\n/.test(
          gateway.output() + gateway.errors(),
        ),
      'log both endpoints',
    )
    const log = gateway.output() + gateway.errors()
    const port = boundPort(log)
    for (const path of ['/a/mcp', '/b/mcp']) {
      assert.match(log, new RegExp(`http://127\\.0\\.0\\.1:${port}${path}\\n`))
      const { response } = await rpc(
        `http://127.0.0.1:${port}${path}`,
        initialize(),
      )
      assert.equal(response.status, 200)
    }
  },
)
