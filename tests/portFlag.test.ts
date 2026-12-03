import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCli, portOf } from '../src/cli.js'

const error = { error: 'Error: --port must be a whole number from 0 to 65535' }

test('--port is refused only where the gateway listens on it', () => {
  // Listening: a port from 0 to 65535 is used as given.
  for (const port of ['0', '8000', '65535'])
    assert.deepEqual(portOf(parseCli(['--stdio', 'x', '--port', port])), {})
  assert.deepEqual(portOf(parseCli(['--stdio', 'x'])), {})
  for (const port of ['65536', '-1', '80.5', 'abc'])
    assert.deepEqual(
      portOf(parseCli(['--stdio', 'x', '--port', port])),
      error,
      port,
    )
  // A bridge on stdio listens on nothing: the port is unused, as before.
  for (const input of ['--sse', '--streamableHttp'])
    assert.deepEqual(
      portOf(parseCli([input, 'http://127.0.0.1:1/mcp', '--port', '70000'])),
      {},
    )
})
