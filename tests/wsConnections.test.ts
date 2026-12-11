import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WsConnections } from '../src/gateways/wsConnections.js'
import { ChildHandoff } from '../src/lib/childHandoff.js'
import { OwnedChildProcesses } from '../src/lib/ownedChildProcesses.js'
import type { WebSocketServerTransport } from '../src/server/websocket.js'
import { peerCommand } from './helpers/gateway-process.js'

// The WebSocket clients' children, on their own: what a connection holds
// goes with it.

test('a connection that ends lets go of what would end it when its token expires', async (t) => {
  const logger = { info: () => {}, error: () => {} }
  const children = new OwnedChildProcesses(logger)
  t.after(() => children.close())
  const connections = new WsConnections(
    { stdioCmd: peerCommand },
    children,
    new ChildHandoff(logger, undefined, false),
    logger,
  )
  const disconnected: string[] = []
  connections.transport = {
    disconnect: (clientId: string) => void disconnected.push(clientId),
    send: async () => {},
  } as unknown as WebSocketServerTransport
  connections.open('one', {})
  assert.equal(connections.size, 1)
  assert.equal(connections['expiries'].size, 1)
  connections.end('one', 'Bye')
  assert.equal(connections.size, 0)
  assert.equal(connections['expiries'].size, 0)
  assert.deepEqual(disconnected, ['one'])
})
