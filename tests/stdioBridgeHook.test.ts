import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { bridgeStdioMessages } from '../src/lib/stdioBridge.js'

// The library's message hook on a bridge to stdio, on its own: a refused
// request is answered on stdout, a refused notification dropped, and the
// client's answer to the server always passed; decisions keep their order.
test('a bridge asks the hook first, in order, and refuses as it says', async (t) => {
  const events: object[] = []
  t.mock.method(process.stdout, 'write', (line: string) => {
    // The test runner writes here too: only the bridge's JSON-RPC lines.
    if (String(line).startsWith('{"jsonrpc"'))
      events.push({ written: JSON.parse(line) })
    return true
  })
  const transport = {} as { onmessage: (message: object) => Promise<void> }
  let first = true
  bridgeStdioMessages(transport as never, {
    label: 'Test',
    logger: { info() {}, error() {} },
    request: async () => ({}),
    failed: () => {},
    send: () => async (message) => {
      events.push({ relayed: message })
    },
    hook: async (_direction, message) => {
      // The first decision is slow: the rest still wait their turn.
      if (first) {
        first = false
        await delay(30)
      }
      return { message: 'no' }
    },
  })
  const handled = [
    transport.onmessage({ jsonrpc: '2.0', id: 1, method: 'tools/call' }),
    transport.onmessage({ jsonrpc: '2.0', method: 'notifications/x' }),
    transport.onmessage({ jsonrpc: '2.0', id: 'server-1', result: {} }),
  ]
  await Promise.all(handled)
  // Only the refused request was answered, and before the answer went to
  // the server, though its decision took longest.
  assert.deepEqual(events, [
    {
      written: {
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32000, message: 'no' },
      },
    },
    { relayed: { jsonrpc: '2.0', id: 'server-1', result: {} } },
  ])
})
