import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isListenerPort } from '../src/lib/listenHost.js'

test('a listener port is a whole number from 0 to 65535', () => {
  for (const port of [0, 8000, 65535]) assert.equal(isListenerPort(port), true)
  // Each condition on its own: not whole, below 0, above 65535.
  for (const port of [80.5, Number.NaN, '8000', -1, 65536])
    assert.equal(isListenerPort(port), false, String(port))
})
