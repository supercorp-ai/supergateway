import { test } from 'node:test'
import assert from 'node:assert/strict'

// serverStatus from what it reads: the pools' snapshots, the processes the
// mount owns, and the health check's last result. The end-to-end cases are
// in apiStatus.test.ts; these are the ones too slow to reach that way, such
// as a pool that has given up after its restarts.

const pool = (snapshot: object) => ({
  pool: {
    snapshot: {
      idle: 0,
      queued: 0,
      restarts: 0,
      unhealthy: false,
      ...snapshot,
    },
  },
})

const load = async (t: import('node:test').TestContext, pools: object[]) => {
  t.mock.module(new URL('../src/lib/processSupply.js', import.meta.url).href, {
    namedExports: { suppliesOf: () => pools },
  })
  return import(`../src/lib/serverStatus.js?${Math.random()}`)
}

const children = (running: number, lastExit?: object) =>
  ({ running, lastExit }) as never

test('sums every pool, and reports the last exit', async (t) => {
  const { serverStatus } = await load(t, [
    pool({ idle: 1, queued: 2, restarts: 3 }),
    pool({ idle: 4, queued: 5, restarts: 6 }),
  ])
  const exit = { code: 1, signal: null, at: '2026-12-05T00:00:00.000Z' }
  assert.deepEqual(serverStatus(children(7, exit), 2, undefined), {
    connections: 2,
    health: { state: 'unknown' },
    processes: { running: 7, idle: 5, queued: 7, restarts: 9, lastExit: exit },
  })
})

test('a pool that gave up is unhealthy, whatever the health check said', async (t) => {
  const { serverStatus } = await load(t, [pool({}), pool({ unhealthy: true })])
  const health = { latest: { at: 0, health: { ok: true } } }
  assert.deepEqual(serverStatus(children(0), 0, health as never).health, {
    state: 'unhealthy',
    error: 'the server keeps stopping; not taking clients',
  })
})

test('the health check decides otherwise, as of when it ran', async (t) => {
  const { serverStatus } = await load(t, [])
  const at = Date.parse('2026-12-05T01:02:03.000Z')
  const of = (health: object) =>
    serverStatus(children(0), 0, { latest: { at, health } } as never).health
  assert.deepEqual(of({ ok: true }), {
    state: 'healthy',
    checkedAt: '2026-12-05T01:02:03.000Z',
  })
  assert.deepEqual(of({ ok: false, reason: 'no answer' }), {
    state: 'unhealthy',
    checkedAt: '2026-12-05T01:02:03.000Z',
    error: 'no answer',
  })
  // A health check that has not run yet.
  assert.deepEqual(
    serverStatus(children(0), 0, { latest: undefined } as never).health,
    { state: 'unknown' },
  )
})
