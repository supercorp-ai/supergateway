import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import {
  ProcessPool,
  PoolAborted,
  PoolBusy,
  RESTART_LIMIT,
  type PoolProcess,
  type PoolSettings,
} from '../src/lib/processPool.js'

// The pool's rules with stand-in processes: how many run, which are kept for
// the next client, when one waits, and when one is replaced or restarted.

class Fake implements PoolProcess {
  static next = 1
  readonly id = Fake.next++
  pid: number | undefined = this.id
  gone = false
  stopped = false
  private readonly listeners: (() => void)[] = []
  onExit(listener: () => void) {
    this.listeners.push(listener)
  }
  async stop() {
    this.stopped = true
    this.end()
  }
  /** Ends by itself, as a crash. */
  crash() {
    this.end()
  }
  private end() {
    if (this.gone) return
    this.gone = true
    this.listeners.forEach((listener) => listener())
  }
}

const lines: string[] = []
const logger = {
  info: (line: string) => lines.push(line),
  error: (line: string) => lines.push(line),
}

const poolOf = (
  settings: Partial<PoolSettings> = {},
  extra: Partial<ConstructorParameters<typeof ProcessPool<Fake>>[0]> = {},
) => {
  const spawned: Fake[] = []
  const pool = new ProcessPool<Fake>({
    spawn: () => {
      const fake = new Fake()
      spawned.push(fake)
      return fake
    },
    shared: false,
    settings: { min: 0, queueTimeout: 1000, restart: false, ...settings },
    logger,
    label: 'test',
    backoff: [10, 20],
    memorySampleMs: 10,
    replaced: () => {},
    lost: () => {},
    ...extra,
  })
  return { pool, spawned }
}

const sharedOf = (
  settings: Partial<PoolSettings> = {},
  extra: Partial<ConstructorParameters<typeof ProcessPool<Fake>>[0]> = {},
) => poolOf(settings, { shared: true, ...extra })

test('without reuse, every lease gets a new process, stopped once released', async () => {
  const { pool, spawned } = poolOf()
  const a = await pool.lease('k', { reuse: false })
  const b = await pool.lease('k', { reuse: false })
  assert.equal(spawned.length, 2)
  assert.equal(a.fresh && b.fresh, true)
  a.release(true)
  assert.equal(spawned[0].stopped, true)
  // Released twice: once counts.
  a.release(true)
  assert.equal(pool.size, 1)
  await pool.close()
  assert.equal(spawned[1].stopped, true)
})

test('past the cap, a lease waits, and is refused when the queue is full or the wait too long', async () => {
  const { pool, spawned } = poolOf({ max: 1, maxQueued: 1, queueTimeout: 50 })
  const first = await pool.lease(undefined, { reuse: false })
  const waiting = pool.lease(undefined, { reuse: false })
  assert.equal(pool.queued, 1)
  // The queue is full: refused at once, with when to retry.
  await assert.rejects(pool.lease(undefined, { reuse: false }), (error) => {
    assert.ok(error instanceof PoolBusy)
    assert.equal(error.retryAfter, 1)
    assert.match(error.message, /1 requests are already waiting/)
    return true
  })
  // A process freed goes to the waiting lease.
  first.release(false)
  const second = await waiting
  assert.equal(second.fresh, true)
  assert.equal(spawned.length, 2)
  // Nothing frees: the wait ends.
  await assert.rejects(pool.lease(undefined, { reuse: false }), (error) => {
    assert.ok(error instanceof PoolBusy)
    assert.match(error.message, /no server process was free within 50 ms/)
    return true
  })
  assert.equal(pool.queued, 0)
  await pool.close()
})

test('a waiting lease whose client leaves is dropped from the queue', async () => {
  const { pool } = poolOf({ max: 1 })
  await pool.lease(undefined, { reuse: false })
  const gone = new AbortController()
  gone.abort()
  await assert.rejects(
    pool.lease(undefined, { reuse: false, signal: gone.signal }),
    PoolAborted,
  )
  const leaving = new AbortController()
  const waiting = pool.lease(undefined, {
    reuse: false,
    signal: leaving.signal,
  })
  assert.equal(pool.queued, 1)
  leaving.abort()
  await assert.rejects(waiting, PoolAborted)
  assert.equal(pool.queued, 0)
  // Without a limit or a signal, a lease waits as long as the timeout.
  const unlimited = poolOf({ max: 1, queueTimeout: 20 }).pool
  await unlimited.lease(undefined, { reuse: false })
  await assert.rejects(unlimited.lease(undefined, { reuse: false }), PoolBusy)
  await unlimited.close()
  await pool.close()
})

test('with reuse, a released process serves the next client that made its handshake', async () => {
  const { pool, spawned } = poolOf({ max: 2 })
  const a = await pool.lease('k1', { reuse: true })
  a.release(true)
  const again = await pool.lease('k1', { reuse: true })
  assert.equal(again.fresh, false)
  assert.equal(again.slot.process, spawned[0])
  // Another handshake gets another process.
  const other = await pool.lease('k2', { reuse: true })
  assert.equal(other.fresh, true)
  assert.equal(spawned.length, 2)
  again.release(true)
  other.release(true)
  // At the cap, an idle process of another handshake makes room.
  const third = await pool.lease('k3', { reuse: true })
  assert.equal(third.fresh, true)
  assert.equal(spawned.filter((fake) => fake.stopped).length, 1)
  // Not reusable, or gone: stopped rather than kept.
  third.release(false)
  assert.equal(spawned[2].stopped, true)
  const fourth = await pool.lease('k2', { reuse: true })
  fourth.slot.process.crash()
  fourth.release(true)
  assert.equal(pool.size, 0)
  await pool.close()
})

test('a waiting lease gets a released process, kept or replaced to fit its handshake', async () => {
  const { pool, spawned } = poolOf({ max: 1 })
  const a = await pool.lease('k1', { reuse: true })
  const same = pool.lease('k1', { reuse: true })
  a.release(true)
  const b = await same
  assert.equal(b.slot.process, spawned[0])
  const other = pool.lease('k2', { reuse: true })
  b.release(true)
  const c = await other
  assert.equal(c.slot.process, spawned[1])
  assert.equal(spawned[0].stopped, true)
  await pool.close()
})

test('kept processes start up front, serve any handshake, and wait idle only so long', async () => {
  const { pool, spawned } = poolOf({ min: 1, idleTimeout: 20 })
  pool.prestart()
  assert.equal(spawned.length, 1)
  const a = await pool.lease('k', { reuse: true })
  assert.equal(a.fresh, false)
  assert.equal(a.slot.process, spawned[0])
  const b = await pool.lease('k', { reuse: true })
  a.release(true)
  b.release(true)
  await delay(60)
  // Past the idle time one is stopped; the one kept from the start stays.
  assert.equal(pool.size, 1)
  await pool.close()
})

test('a process is replaced after its uses or its age', async () => {
  const { pool, spawned } = poolOf({ maxUses: 2 })
  const a = await pool.lease('k', { reuse: true })
  a.release(true)
  const b = await pool.lease('k', { reuse: true })
  assert.equal(b.slot.process, spawned[0])
  b.release(true)
  assert.equal(spawned[0].stopped, true)
  await pool.close()

  const aging = poolOf({ maxAge: 20 })
  const busy = await aging.pool.lease('k', { reuse: true })
  const idle = await aging.pool.lease('k', { reuse: true })
  idle.release(true)
  await delay(40)
  // Idle: stopped at its age. Busy: kept for its client, then stopped.
  assert.equal(aging.spawned[1].stopped, true)
  assert.equal(aging.spawned[0].stopped, false)
  assert.match(
    lines.join('\n'),
    /replacing a server process because of its age/,
  )
  busy.release(true)
  assert.equal(aging.spawned[0].stopped, true)
  await aging.pool.close()
})

test('a process over its memory limit is stopped', async () => {
  const sizes = new Map<number, number | undefined>()
  const { pool, spawned } = poolOf(
    { maxMemory: 100 },
    { memoryOf: async (pid) => sizes.get(pid) },
  )
  const small = await pool.lease(undefined, { reuse: false })
  const big = await pool.lease(undefined, { reuse: false })
  const unknown = await pool.lease(undefined, { reuse: false })
  const unstarted = await pool.lease(undefined, { reuse: false })
  unstarted.slot.process.pid = undefined
  sizes.set(small.slot.process.pid!, 50)
  sizes.set(big.slot.process.pid!, 150)
  sizes.set(unknown.slot.process.pid!, undefined)
  await delay(40)
  assert.deepEqual(
    spawned.map((fake) => fake.stopped),
    [false, true, false, false],
  )
  assert.match(
    lines.join('\n'),
    /uses 150 MB, more than processMaxMemory \(100\)/,
  )
  await pool.close()
  // Nothing measured without a limit, or a way to measure.
  for (const unmeasured of [
    poolOf({}, { memoryOf: async () => 1e9 }),
    poolOf({ maxMemory: 1 }),
  ]) {
    await unmeasured.pool.lease(undefined, { reuse: false })
    await delay(30)
    assert.equal(unmeasured.spawned[0].stopped, false)
    await unmeasured.pool.close()
  }
})

test('a shared process serves every client, up to `max` of them shared out', async () => {
  const { pool, spawned } = sharedOf({ max: 2 })
  const a = pool.share('legacy')
  const b = pool.share('legacy')
  assert.notEqual(a.slot, b.slot)
  const c = pool.share('legacy')
  // The least busy takes the next client.
  assert.ok(c.slot === a.slot || c.slot === b.slot)
  // Another era gets its own.
  const modern = pool.share('modern')
  assert.equal(spawned.length, 3)
  assert.equal(modern.fresh, true)
  a.release(true)
  b.release(true)
  c.release(true)
  modern.release(true)
  // A shared process stays when its clients leave.
  assert.equal(pool.size, 3)
  await pool.close()

  const one = sharedOf()
  assert.equal(one.pool.share('k').slot, one.pool.share('k').slot)
  await one.pool.close()
})

test('a shared process started up front goes to the first client, of either era', async () => {
  const { pool, spawned } = sharedOf({ min: 1, max: 2 })
  pool.prestart()
  const first = pool.share('modern')
  assert.equal(first.slot.process, spawned[0])
  assert.equal(first.fresh, false)
  // While there is room, the next client of the era gets a new process.
  assert.notEqual(pool.share('modern').slot, first.slot)
  assert.equal(spawned.length, 2)
  await pool.close()
})

test('a shared process past its uses takes no one new, and stops when the last leaves', async () => {
  const { pool, spawned } = sharedOf({ maxUses: 2 })
  const a = pool.share('k')
  const b = pool.share('k')
  const c = pool.share('k')
  assert.equal(a.slot, b.slot)
  assert.notEqual(c.slot, a.slot)
  a.release(true)
  assert.equal(spawned[0].stopped, false)
  b.release(true)
  assert.equal(spawned[0].stopped, true)
  await pool.close()
})

test('a shared process that stops is restarted in its place, until it keeps stopping', async () => {
  const replaced: number[] = []
  const lost: number[] = []
  const { pool, spawned } = sharedOf(
    { restart: true },
    {
      replaced: (slot) => replaced.push(slot.process.id),
      lost: (slot) => lost.push(slot.process.id),
    },
  )
  const client = pool.share('k')
  spawned[0].crash()
  await delay(30)
  assert.deepEqual(replaced, [spawned[1].id])
  assert.equal(client.slot.process, spawned[1])
  for (let i = 0; i < RESTART_LIMIT; i++) {
    client.slot.process.crash()
    await delay(30)
  }
  assert.equal(lost.length, 1)
  assert.equal(pool.unhealthy, true)
  assert.throws(() => pool.share('k'), PoolBusy)
  assert.match(lines.join('\n'), /stopped 6 times within 60 s/)
  await pool.close()
})

test('without restarts, a shared process that stops is lost', async () => {
  const lost: unknown[] = []
  const { pool, spawned } = sharedOf({}, { lost: (slot) => lost.push(slot) })
  pool.share('k')
  spawned[0].crash()
  assert.equal(lost.length, 1)
  assert.equal(pool.size, 0)
  await pool.close()
})

test('a kept exclusive process that stops is replaced after a wait', async () => {
  const { pool, spawned } = poolOf({ min: 1, restart: true })
  pool.prestart()
  spawned[0].crash()
  assert.equal(pool.size, 0)
  await delay(30)
  assert.equal(pool.size, 1)
  // A leased one that crashes fails its client: nothing restarts in its
  // place while the kept one is there.
  const lease = await pool.lease('k', { reuse: true })
  lease.slot.process.crash()
  lease.release(true)
  await delay(30)
  assert.equal(pool.size, 1)
  await pool.close()
  // Without restarts, a waiting lease still gets the room.
  const once = poolOf({ max: 1 })
  const held = await once.pool.lease(undefined, { reuse: false })
  const waiting = once.pool.lease(undefined, { reuse: false })
  held.slot.process.crash()
  assert.equal((await waiting).fresh, true)
  await once.pool.close()
})

test('closing refuses what waits and stops every process', async () => {
  const sharedClosed = sharedOf().pool
  await sharedClosed.close()
  const { pool, spawned } = poolOf({ max: 1 })
  await pool.lease(undefined, { reuse: false })
  const waiting = pool.lease(undefined, { reuse: false })
  await pool.close()
  await assert.rejects(waiting, PoolAborted)
  assert.equal(spawned[0].stopped, true)
  await assert.rejects(pool.lease(undefined, { reuse: false }), PoolAborted)
  assert.throws(() => sharedClosed.share('k'), PoolAborted)
  // A process ending after the close changes nothing.
  spawned[0].crash()
})

test('the least busy shared process takes the next client', async () => {
  const { pool } = sharedOf({ max: 2 })
  const a = pool.share('k')
  const b = pool.share('k')
  const c = pool.share('k')
  // a and b each had one; c went to a. Now b is the least busy.
  assert.equal(c.slot, a.slot)
  assert.equal(pool.share('k').slot, b.slot)
  await pool.close()
})

test('a retired shared process that stops is not restarted', async () => {
  const lost: unknown[] = []
  const { pool, spawned } = sharedOf(
    { restart: true, maxUses: 1 },
    { lost: (slot) => lost.push(slot) },
  )
  pool.share('k')
  spawned[0].crash()
  assert.equal(lost.length, 1)
  await pool.close()
})

test('a kept process that keeps stopping makes the pool unhealthy', async () => {
  const { pool, spawned } = poolOf({ min: 1, restart: true })
  pool.prestart()
  for (let i = 0; i <= RESTART_LIMIT; i++) {
    spawned[spawned.length - 1].crash()
    await delay(30)
  }
  assert.equal(pool.unhealthy, true)
  assert.equal(pool.size, 0)
  await pool.close()
  // With room under `min` and no restarts, nothing is started again.
  const never = poolOf({ min: 1, restart: false })
  never.pool.prestart()
  never.spawned[0].crash()
  await delay(30)
  assert.equal(never.pool.size, 0)
  await never.pool.close()
  // A crash above `min` starts nothing either.
  const above = poolOf({ min: 0, restart: true })
  const lease = await above.pool.lease('k', { reuse: true })
  lease.slot.process.crash()
  await delay(30)
  assert.equal(above.pool.size, 0)
  await above.pool.close()
})

test('restarts older than the window are not counted', async () => {
  const { pool, spawned } = sharedOf({ restart: true }, { restartWindowMs: 40 })
  pool.share('k')
  for (let i = 0; i < RESTART_LIMIT + 2; i++) {
    spawned[spawned.length - 1].crash()
    await delay(50)
  }
  assert.equal(pool.unhealthy, false)
  await pool.close()
})

test('a restart waits a second by default, and none happens once closed', async () => {
  const { pool, spawned } = sharedOf({ restart: true }, { backoff: undefined })
  pool.share('k')
  spawned[0].crash()
  assert.match(lines.join('\n'), /starting it again in 1000 ms/)
  await pool.close()
  await delay(1100)
  assert.equal(spawned.length, 1)
})

test('a process retired by its uses is not retired again by its age', async () => {
  const { pool, spawned } = poolOf({ maxUses: 1, maxAge: 20 })
  const lease = await pool.lease('k', { reuse: true })
  const before = lines.length
  await delay(40)
  assert.equal(
    lines.slice(before).some((line) => /its age/.test(line)),
    false,
  )
  lease.release(true)
  assert.equal(spawned[0].stopped, true)
  await pool.close()
})

test('a process measured past its limit after it was replaced is left alone', async () => {
  // Each process's first measurement is held until the test answers it.
  const pending = new Map<number, (mb: number) => void>()
  const { pool, spawned } = sharedOf(
    { maxMemory: 1, restart: true },
    {
      memoryOf: (pid) =>
        new Promise((resolve) => {
          if (!pending.has(pid)) pending.set(pid, resolve)
        }),
    },
  )
  pool.share('k')
  await delay(15)
  // Being measured; meanwhile the process stops and is replaced.
  spawned[0].crash()
  await delay(30)
  pending.get(spawned[0].pid!)!(1000)
  await delay(5)
  assert.equal(spawned[1].stopped, false)
  await pool.close()
})

test('memory is measured only while processes run, and not for one stopped meanwhile', async () => {
  let measured = 0
  const pending: ((mb: number) => void)[] = []
  const { pool, spawned } = poolOf(
    { maxMemory: 100 },
    {
      memoryOf: () => {
        measured++
        return new Promise((resolve) => pending.push(resolve))
      },
    },
  )
  const lease = await pool.lease(undefined, { reuse: false })
  await delay(15)
  // Released (and so stopped) while being measured: the answer is moot.
  lease.release(false)
  const before = lines.length
  pending.forEach((answer) => answer(1000))
  await delay(5)
  assert.equal(
    lines.slice(before).some((line) => /MB/.test(line)),
    false,
  )
  // With nothing running, measuring stops.
  await delay(30)
  const after = measured
  await delay(30)
  assert.equal(measured, after)
  assert.equal(spawned.length, 1)
  await pool.close()
})

test('memory is measured every five seconds by default', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let measured = 0
  const { pool } = poolOf(
    { maxMemory: 100 },
    {
      memorySampleMs: undefined,
      memoryOf: async () => {
        measured++
        return 1
      },
    },
  )
  await pool.lease(undefined, { reuse: false })
  t.mock.timers.tick(4999)
  assert.equal(measured, 0)
  t.mock.timers.tick(1)
  assert.equal(measured, 1)
  await pool.close()
})
