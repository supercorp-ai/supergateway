import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialize } from './helpers/gateway-process.js'
import { enableFakeTimers } from './helpers/fake-timers.js'

// A Streamable HTTP bridge the library stops in place leaves nothing behind
// upstream: its session is ended, its client closed, and a reconnect still
// waiting is never made.
test('a bridge stopped in place ends its upstream session and never reconnects', async (t) => {
  let stdio: any
  const remotes: any[] = []
  const clients: any[] = []
  class Client {
    closed = false
    constructor() {
      clients.push(this)
    }
    async connect() {
      await this.request(initialize(0))
    }
    async request(message: any) {
      return {
        protocolVersion: message.params?.protocolVersion ?? '2024-11-05',
      }
    }
    async close() {
      this.closed = true
    }
  }
  class Remote {
    onclose?: () => void
    onerror?: (error: Error) => void
    sessionId = `upstream-${remotes.length}`
    terminated = false
    constructor() {
      remotes.push(this)
    }
    async terminateSession() {
      this.terminated = true
    }
  }
  t.mock.module('@modelcontextprotocol/sdk/client/index.js', {
    namedExports: { Client },
  })
  t.mock.module('@modelcontextprotocol/sdk/client/streamableHttp.js', {
    namedExports: { StreamableHTTPClientTransport: Remote },
  })
  t.mock.module('@modelcontextprotocol/sdk/server/index.js', {
    namedExports: {
      Server: class {
        transport: any
        async connect(transport: any) {
          stdio = this.transport = transport
        }
        async close() {}
      },
    },
  })
  t.mock.module('@modelcontextprotocol/sdk/server/stdio.js', {
    namedExports: { StdioServerTransport: class {} },
  })
  t.mock.method(process.stdout, 'write', () => true)
  const logger = { info() {}, error() {} }
  const { streamableHttpToStdio } =
    await import('../src/gateways/streamableHttpToStdio.js?ended')
  // A bridge, stopped in place by the library.
  const bridge = async () => {
    let stop!: () => Promise<void>
    await streamableHttpToStdio({
      streamableHttpUrl: 'http://127.0.0.1:19000/mcp',
      logger,
      headers: {},
      lifecycle: {
        register() {},
        exit() {},
        stopWith: (given: () => Promise<void>) => {
          stop = given
        },
      },
    })
    await stdio.onmessage(initialize(1))
    return { stop, remote: remotes.at(-1), client: clients.at(-1) }
  }

  // Connected: stopping ends the upstream session, then closes its client.
  const connected = await bridge()
  await connected.stop()
  assert.equal(connected.remote.terminated, true)
  assert.equal(connected.client.closed, true)

  // Lost, with a reconnect waiting: stopping drops it for good.
  const lost = await bridge()
  enableFakeTimers(t)
  lost.remote.onerror(new Error('Maximum reconnection attempts (2) exceeded'))
  const opened = remotes.length
  await lost.stop()
  t.mock.timers.tick(60_000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(remotes.length, opened, 'a reconnect after the stop')
})
