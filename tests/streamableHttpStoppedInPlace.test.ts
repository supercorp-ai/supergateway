import { test } from 'node:test'
import assert from 'node:assert/strict'
import { initialize } from './helpers/gateway-process.js'

// A Streamable HTTP bridge the library stopped in place says nothing more:
// an older SDK (1.23.1) still reports, after close, the event stream it is
// giving up on reconnecting.
test('a bridge stopped in place logs no error its upstream reports after', async (t) => {
  let stdio: any
  const remotes: any[] = []
  class Client {
    async connect() {
      await this.request(initialize(0))
    }
    async request(message: any) {
      return {
        protocolVersion: message.params?.protocolVersion ?? '2024-11-05',
      }
    }
    async close() {}
  }
  class Remote {
    onclose?: () => void
    onerror?: (error: Error) => void
    sessionId = undefined
    constructor() {
      remotes.push(this)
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
  const errors: string[] = []
  const logger = {
    info() {},
    error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
  }
  let stop!: () => Promise<void>
  const { streamableHttpToStdio } =
    await import('../src/gateways/streamableHttpToStdio.js?stopped')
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
  remotes[0].onerror(new Error('before'))
  assert.deepEqual(errors, ['Streamable HTTP error: Error: before'])
  await stop()
  remotes[0].onerror(new Error('Failed to reconnect SSE stream'))
  assert.deepEqual(errors, ['Streamable HTTP error: Error: before'])
})
