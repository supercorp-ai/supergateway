import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { answered } from '../src/lib/requestErrors.js'

// A route that fails takes its own request down, never the gateway: Express 4
// drops an async route's promise, and Node ends a process whose promise
// rejects with no one to hear it.

test('a route that fails answers its own request, and the others go on', async (t) => {
  const logged: unknown[][] = []
  const logger = {
    info: () => {},
    error: (...args: unknown[]) => logged.push(args),
  }
  const failure = new Error('planted')
  const unheard: unknown[] = []
  const hear = (error: unknown) => unheard.push(error)
  process.on('unhandledRejection', hear)
  const app = express()
  app.get(
    '/before',
    answered(logger, async () => {
      throw failure
    }),
  )
  app.get(
    '/begun',
    answered(logger, async (_req, res) => {
      res.write('some')
      throw failure
    }),
  )
  app.get(
    '/after',
    answered(logger, async (_req, res) => {
      res.status(503).end('all of it')
      throw failure
    }),
  )
  app.get(
    '/fine',
    answered(logger, async (_req, res) => res.send('fine')),
  )
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    process.off('unhandledRejection', hear)
    server.closeAllConnections()
    server.close()
  })
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const before = await fetch(`${at}/before`)
  assert.equal(before.status, 500)
  assert.deepEqual(await before.json(), {
    jsonrpc: '2.0',
    error: { code: -32603, message: 'Internal server error' },
    id: null,
  })
  // Cut off, so its client doesn't wait for the rest.
  await assert.rejects(fetch(`${at}/begun`).then((begun) => begun.text()))
  // Left as it was given.
  const after = await fetch(`${at}/after`)
  assert.equal(after.status, 503)
  assert.equal(await after.text(), 'all of it')
  assert.deepEqual(
    logged,
    Array(3).fill(['Error handling MCP request:', failure]),
  )

  assert.equal(await (await fetch(`${at}/fine`)).text(), 'fine')
  assert.equal(logged.length, 3)
  assert.deepEqual(unheard, [])
})
