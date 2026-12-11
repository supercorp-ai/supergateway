import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import {
  ProcessPool,
  PoolAborted,
  PoolBusy,
  RESTART_LIMIT,
  type PoolProcess,
  type PoolOptions,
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

type Extra = Partial<PoolOptions<Fake>>

const poolOf = (settings: Partial<PoolSettings> = {}, extra: Extra = {}) => {
  const spawned: Fake[] = []
  const pool = new ProcessPool<Fake>({
    spawn: () => {
      const fake = new Fake()
      spawned.push(fake)
      return fake
    },
    shared: false,
    reuse: false,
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
const reusing = (settings: Partial<PoolSettings> = {}, extra: Extra = {}) =>
  poolOf(settings, { reuse: true, ...extra })
const sharing = (settings: Partial<PoolSettings> = {}, extra: Extra = {}) =>
  poolOf(settings, { shared: true, ...extra })

test('without reuse, every client gets a new process, stopped once released', async () => {
  const { pool, spawned } = poolOf()
  const a = await pool.lease('k')
  const b = await pool.lease('k')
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

test('a reservation holds room until it binds a process, or is cancelled', async () => {
  const { pool, spawned } = poolOf({ max: 1 })
  const first = await pool.reserve()
  // No process yet, but no room either.
  assert.equal(pool.size, 0)
  const second = pool.reserve()
  assert.equal(pool.queued, 1)
  first.cancel()
  // Cancelled twice, or bound after: once counts, and binding is refused.
  first.cancel()
  assert.throws(() => first.bind('k'), /bound once/)
  const lease = (await second).bind('k')
  assert.equal(lease.fresh, true)
  assert.equal(spawned.length, 1)
  lease.release(false)
  const third = await pool.reserve()
  third.bind('k')
  // Cancelled after binding: nothing changes.
  third.cancel()
  assert.equal(pool.queued, 0)
  await pool.close()
})

test('past the cap, a client waits, and is refused when the queue is full or the wait too long', async () => {
  const { pool, spawned } = poolOf({ max: 1, maxQueued: 1, queueTimeout: 50 })
  const first = await pool.lease(undefined)
  const waiting = pool.lease(undefined)
  assert.equal(pool.queued, 1)
  // The queue is full: refused at once, with when to retry.
  await assert.rejects(pool.lease(undefined), (error) => {
    assert.ok(error instanceof PoolBusy)
    assert.equal(error.retryAfter, 1)
    assert.match(error.message, /1 requests are already waiting/)
    return true
  })
  // A process freed: the waiting client gets the room.
  first.release(false)
  const second = await waiting
  assert.equal(second.fresh, true)
  assert.equal(spawned.length, 2)
  // Nothing frees: the wait ends.
  await assert.rejects(pool.lease(undefined), (error) => {
    assert.ok(error instanceof PoolBusy)
    assert.match(error.message, /no server process was free within 50 ms/)
    return true
  })
  assert.equal(pool.queued, 0)
  await pool.close()
  // A longer wait: retried after it, in whole seconds.
  const long = poolOf({ max: 1, maxQueued: 0, queueTimeout: 2500 }).pool
  await long.lease(undefined)
  await assert.rejects(
    long.lease(undefined),
    (error) => error instanceof PoolBusy && error.retryAfter === 3,
  )
  await long.close()
})

test('a waiting client that leaves is dropped from the queue', async () => {
  const { pool } = poolOf({ max: 1 })
  await pool.lease(undefined)
  const gone = new AbortController()
  gone.abort()
  const left = (error: unknown) =>
    error instanceof PoolAborted && error.message === 'The client left'
  await assert.rejects(pool.reserve(gone.signal), left)
  const leaving = new AbortController()
  const waiting = pool.reserve(leaving.signal)
  assert.equal(pool.queued, 1)
  leaving.abort()
  await assert.rejects(waiting, left)
  assert.equal(pool.queued, 0)
  // Without a limit or a signal, a client waits as long as the timeout.
  const unlimited = poolOf({ max: 1, queueTimeout: 20 }).pool
  await unlimited.lease(undefined)
  await assert.rejects(unlimited.lease(undefined), PoolBusy)
  await unlimited.close()
  await pool.close()
})

test('with reuse, a released process serves the next client that made its handshake', async () => {
  const { pool, spawned } = reusing({ max: 2 })
  const a = await pool.lease('k1')
  a.release(true)
  const again = await pool.lease('k1')
  assert.equal(again.fresh, false)
  assert.equal(again.slot.process, spawned[0])
  // Another handshake gets another process.
  const other = await pool.lease('k2')
  assert.equal(other.fresh, true)
  assert.equal(spawned.length, 2)
  again.release(true)
  other.release(true)
  // Idle processes keep no one out: at the cap, one of another handshake
  // makes room.
  const third = await pool.lease('k3')
  assert.equal(third.fresh, true)
  assert.equal(spawned.filter((fake) => fake.stopped).length, 1)
  // Not reusable: stopped rather than kept.
  third.release(false)
  assert.equal(spawned[2].stopped, true)
  // Crashed while leased: gone from the pool before its client lets go.
  const fourth = await pool.lease('k2')
  fourth.slot.process.crash()
  fourth.release(true)
  assert.equal(pool.size, 0)
  await pool.close()
})

test('a waiting client gets the room a released process frees, kept or not', async () => {
  const { pool, spawned } = reusing({ max: 1 })
  const a = await pool.lease('k1')
  const same = pool.lease('k1')
  a.release(true)
  const b = await same
  assert.equal(b.slot.process, spawned[0])
  const other = pool.lease('k2')
  b.release(true)
  const c = await other
  assert.equal(c.slot.process, spawned[1])
  assert.equal(spawned[0].stopped, true)
  await pool.close()
})

test('kept processes start up front, serve any handshake, and wait idle only so long', async () => {
  const { pool, spawned } = reusing({ min: 1, idleTimeout: 20 })
  pool.prestart()
  assert.equal(spawned.length, 1)
  const a = await pool.lease('k')
  assert.equal(a.fresh, false)
  assert.equal(a.slot.process, spawned[0])
  const b = await pool.lease('k')
  a.release(true)
  b.release(true)
  await delay(60)
  // Past the idle time one is stopped; the one kept from the start stays.
  assert.equal(pool.size, 1)
  // Kept as it is: not stopped and started again.
  assert.equal(spawned.length, 2)
  assert.deepEqual(
    spawned.map((fake) => fake.stopped),
    [true, false],
  )
  await pool.close()
})

test('a process is replaced after its uses or its age', async () => {
  const { pool, spawned } = reusing({ maxUses: 2 })
  const a = await pool.lease('k')
  a.release(true)
  const b = await pool.lease('k')
  assert.equal(b.slot.process, spawned[0])
  b.release(true)
  assert.equal(spawned[0].stopped, true)
  await pool.close()

  const aging = reusing({ maxAge: 20 })
  const busy = await aging.pool.lease('k')
  const idle = await aging.pool.lease('k')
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

test('a process retired by its uses is not retired again by its age', async () => {
  const { pool, spawned } = reusing({ maxUses: 1, maxAge: 20 })
  const lease = await pool.lease('k')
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

test('a process over its memory limit is stopped', async () => {
  const sizes = new Map<number, number | undefined>()
  const asked = new Set<number | undefined>()
  const { pool, spawned } = poolOf(
    { maxMemory: 100 },
    {
      memoryOf: async (pid) => {
        asked.add(pid)
        return sizes.get(pid)
      },
    },
  )
  const small = await pool.lease(undefined)
  const big = await pool.lease(undefined)
  const unknown = await pool.lease(undefined)
  const unstarted = await pool.lease(undefined)
  const limit = await pool.lease(undefined)
  unstarted.slot.process.pid = undefined
  sizes.set(small.slot.process.pid!, 50)
  sizes.set(big.slot.process.pid!, 150)
  sizes.set(unknown.slot.process.pid!, undefined)
  // At its limit, a process is within it.
  sizes.set(limit.slot.process.pid!, 100)
  await delay(40)
  assert.deepEqual(
    spawned.map((fake) => fake.stopped),
    [false, true, false, false, false],
  )
  // One with no PID is not measured.
  assert.equal(asked.has(undefined), false)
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
    await unmeasured.pool.lease(undefined)
    await delay(30)
    assert.equal(unmeasured.spawned[0].stopped, false)
    await unmeasured.pool.close()
  }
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
  const lease = await pool.lease(undefined)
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

test('closing stops measuring memory at once', async (t) => {
  const setInterval = t.mock.method(globalThis, 'setInterval')
  const clearInterval = t.mock.method(globalThis, 'clearInterval')
  const { pool } = poolOf({ maxMemory: 100 }, { memoryOf: async () => 1 })
  await pool.lease(undefined)
  assert.equal(setInterval.mock.callCount(), 1)
  const timer = setInterval.mock.calls[0].result
  const keepsProcessAlive = timer!.hasRef()
  await pool.close()
  assert.equal(keepsProcessAlive, false)
  assert.ok(
    clearInterval.mock.calls.some((call) => call.arguments[0] === timer),
    'the measuring interval is cleared as the pool closes',
  )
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
  await pool.lease(undefined)
  t.mock.timers.tick(4999)
  assert.equal(measured, 0)
  t.mock.timers.tick(1)
  assert.equal(measured, 1)
  await pool.close()
})

test('a process measured past its limit after it was replaced is left alone', async () => {
  // Each process's first measurement is held until the test answers it.
  const pending = new Map<number, (mb: number) => void>()
  const { pool, spawned } = sharing(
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
  const before = lines.length
  pending.get(spawned[0].pid!)!(1000)
  await delay(5)
  assert.equal(spawned[1].stopped, false)
  // Nor is the one it replaced stopped again, nor said to use too much.
  assert.equal(spawned[0].stopped, false)
  assert.deepEqual(lines.slice(before), [])
  await pool.close()
})

test('a shared process serves every client, up to `max` of them shared out', async () => {
  const { pool, spawned } = sharing({ max: 2 })
  const a = pool.share('legacy')
  const b = pool.share('legacy')
  assert.notEqual(a.slot, b.slot)
  const c = pool.share('legacy')
  assert.ok(c.slot === a.slot || c.slot === b.slot)
  // Shared out: not started for it.
  assert.equal(a.fresh && b.fresh, true)
  assert.equal(c.fresh, false)
  // Another handshake gets its own.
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

  const one = sharing()
  assert.equal(one.pool.share('k').slot, one.pool.share('k').slot)
  await one.pool.close()
})

test('the least busy shared process takes the next client', async () => {
  const { pool } = sharing({ max: 2 })
  const a = pool.share('k')
  const b = pool.share('k')
  const c = pool.share('k')
  // a and b had one each; c went to a. Now b is the least busy.
  assert.equal(c.slot, a.slot)
  assert.equal(pool.share('k').slot, b.slot)
  await pool.close()
})

test('a shared process started up front goes to the first client, of either handshake', async () => {
  const { pool, spawned } = sharing({ min: 1, max: 2 })
  pool.prestart()
  const first = pool.share('modern')
  assert.equal(first.slot.process, spawned[0])
  assert.equal(first.fresh, false)
  // While there is room, the next client of it gets a new process.
  assert.notEqual(pool.share('modern').slot, first.slot)
  assert.equal(spawned.length, 2)
  await pool.close()
})

test('a shared process past its uses takes no one new, and stops when the last leaves', async () => {
  const { pool, spawned } = sharing({ maxUses: 2 })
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
  const { pool, spawned } = sharing(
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
  assert.throws(
    () => pool.share('k'),
    (error) =>
      error instanceof PoolBusy &&
      error.retryAfter === 60 &&
      /the server keeps stopping; not taking clients/.test(error.message),
  )
  assert.match(lines.join('\n'), /stopped 6 times within 60 s/)
  await pool.close()
})

test('without restarts, or once retired, a shared process that stops is lost', async () => {
  for (const settings of [{}, { restart: true, maxUses: 1 }]) {
    const lost: unknown[] = []
    const { pool, spawned } = sharing(settings, {
      lost: (slot) => lost.push(slot),
    })
    pool.share('k')
    spawned[0].crash()
    assert.equal(lost.length, 1)
    assert.equal(pool.size, 0)
    await pool.close()
  }
})

test('restarts older than the window are not counted', async () => {
  const { pool, spawned } = sharing({ restart: true }, { restartWindowMs: 40 })
  pool.share('k')
  for (let i = 0; i < RESTART_LIMIT + 2; i++) {
    spawned[spawned.length - 1].crash()
    await delay(50)
  }
  assert.equal(pool.unhealthy, false)
  await pool.close()
})

test('restarts keep using the last configured delay', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pool, spawned } = sharing({ restart: true }, { backoff: [25] })
  pool.share('k')
  for (const index of [0, 1]) {
    spawned[index].crash()
    assert.match(lines.at(-1)!, /starting it again in 25 ms/)
    t.mock.timers.tick(25)
    assert.equal(spawned.length, index + 2)
  }
  await pool.close()
})

test('a shared process without a partition stays up when idle', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pool, spawned } = sharing({ idleTimeout: 10 })
  pool.share('k').release(true)
  t.mock.timers.tick(11)
  assert.equal(spawned[0].stopped, false)
  await pool.close()
})

test('a restart waits a second by default, and none happens once closed', async () => {
  const { pool, spawned } = sharing({ restart: true }, { backoff: undefined })
  pool.share('k')
  spawned[0].crash()
  assert.match(lines.join('\n'), /starting it again in 1000 ms/)
  await pool.close()
  await delay(1100)
  assert.equal(spawned.length, 1)
})

test('a kept process that stops is not replaced once the pool is closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pool, spawned } = reusing({ min: 1, restart: true })
  pool.prestart()
  spawned[0].crash()
  assert.match(lines.at(-1)!, /starting it again in 10 ms/)
  await pool.close()
  // The restart's wait ends after the pool closed: nothing is started.
  t.mock.timers.tick(10)
  assert.equal(spawned.length, 1)
  assert.equal(pool.size, 0)
})

test('a kept process that stops is replaced after a wait, until it keeps stopping', async () => {
  const { pool, spawned } = reusing({ min: 1, restart: true })
  pool.prestart()
  spawned[0].crash()
  assert.equal(pool.size, 0)
  await delay(30)
  assert.equal(pool.size, 1)
  for (let i = 0; i < RESTART_LIMIT; i++) {
    spawned[spawned.length - 1].crash()
    await delay(30)
  }
  assert.equal(pool.unhealthy, true)
  assert.equal(pool.size, 0)
  await pool.close()
  // Without restarts nothing is started again; nor for a crash above `min`.
  const never = reusing({ min: 1 })
  never.pool.prestart()
  never.spawned[0].crash()
  await delay(30)
  assert.equal(never.pool.size, 0)
  await never.pool.close()
  const above = reusing({ restart: true })
  const lease = await above.pool.lease('k')
  lease.slot.process.crash()
  await delay(30)
  assert.equal(above.pool.size, 0)
  await above.pool.close()
})

test('a crash frees room for a waiting client', async () => {
  const { pool } = poolOf({ max: 1 })
  const held = await pool.lease(undefined)
  const waiting = pool.lease(undefined)
  held.slot.process.crash()
  assert.equal((await waiting).fresh, true)
  await pool.close()
})

test('closing refuses what waits and stops every process', async () => {
  const closedShared = sharing().pool
  await closedShared.close()
  const shuttingDown = (error: unknown) =>
    error instanceof PoolAborted && error.message === 'Shutting down'
  assert.throws(() => closedShared.share('k'), shuttingDown)
  const { pool, spawned } = poolOf({ max: 1 })
  await pool.lease(undefined)
  const waiting = pool.reserve()
  await pool.close()
  await assert.rejects(waiting, shuttingDown)
  assert.equal(spawned[0].stopped, true)
  await assert.rejects(pool.reserve(), shuttingDown)
  assert.throws(() => pool.tryReserve(), shuttingDown)
  // A process ending after the close changes nothing.
  spawned[0].crash()
})

test('an idle process that ends frees no room: it never held any', async () => {
  const { pool } = reusing({ max: 2 })
  const kept = await pool.lease('k1')
  kept.release(true)
  await pool.lease('k2')
  // One busy, one reserved: full, beside the idle one.
  await pool.reserve()
  const waiting = pool.reserve()
  kept.slot.process.crash()
  assert.equal(pool.queued, 1)
  await pool.close()
  await assert.rejects(waiting, PoolAborted)
})

test('room now, or why not: a session waits for no one', async () => {
  const { pool } = poolOf({ max: 1 })
  const first = pool.tryReserve()
  assert.throws(
    () => pool.tryReserve(),
    (error) => {
      assert.ok(error instanceof PoolBusy)
      assert.equal(error.retryAfter, 1)
      assert.match(
        error.message,
        /every server process is busy \(maxProcesses 1\)/,
      )
      return true
    },
  )
  first.cancel()
  pool.tryReserve().cancel()
  await pool.close()
  assert.throws(() => pool.tryReserve(), PoolAborted)
})

// Partitions: the library's serverProcess hook keeps processes to one key,
// each started with its env, under the server's one cap.
const partitioned = (
  settings: Partial<PoolSettings>,
  shared: boolean,
  extra: Extra = {},
) => {
  const envs: (Record<string, string> | undefined)[] = []
  const made = poolOf(settings, {
    ...extra,
    shared,
    reuse: !shared,
    spawn: (env) => {
      envs.push(env)
      const fake = new Fake()
      made.spawned.push(fake)
      return fake
    },
  })
  return { ...made, envs }
}
const ann = { partition: 'key:ann', env: { TOKEN: 'ann' } }
const bob = { partition: 'key:bob', env: { TOKEN: 'bob' } }

test("a partition never gets a process started up front, nor another partition's", async () => {
  const { pool, envs } = partitioned({ min: 1, max: 3 }, false)
  pool.prestart()
  const anns = (await pool.reserve()).bind('h', ann)
  assert.deepEqual(envs, [undefined, { TOKEN: 'ann' }])
  anns.release(true)
  // Bob gets a process of his own, though Ann's is idle and made the same
  // handshake; Ann gets hers back.
  const bobs = (await pool.reserve()).bind('h', bob)
  assert.notEqual(bobs.slot, anns.slot)
  assert.equal((await pool.reserve()).bind('h', ann).slot, anns.slot)
  // A client with no partition takes the one started up front.
  assert.equal(envs.length, 3)
  ;(await pool.reserve()).bind('h')
  assert.equal(envs.length, 3)
  await pool.close()
})

test('a shared partition: its process stops once idle, and a restart keeps its env', async () => {
  const { pool, spawned, envs } = partitioned(
    { idleTimeout: 20, restart: true },
    true,
  )
  const first = pool.share('legacy', ann)
  // Bob is never on Ann's process.
  const other = pool.share('legacy', bob)
  assert.notEqual(other.slot, first.slot)
  spawned[0].crash()
  await delay(30)
  assert.deepEqual(envs[2], { TOKEN: 'ann' })
  first.release(true)
  other.release(true)
  await delay(60)
  assert.equal(pool.size, 0)
  await pool.close()
})

test('a partition makes room under the cap from an idle process, or is turned away', async () => {
  const { pool, spawned } = partitioned({ max: 1 }, true)
  const anns = pool.share('legacy', ann)
  assert.throws(
    () => pool.share('legacy', bob),
    (error) =>
      error instanceof PoolBusy &&
      error.retryAfter === 1 &&
      error.message === 'test: every server process is busy (maxProcesses 1)',
  )
  anns.release(true)
  pool.share('legacy', bob)
  assert.equal(spawned[0].stopped, true)
  assert.equal(pool.size, 1)
  await pool.close()
})

test('with partitions, the cap holds for everyone: a partition shares its own, others wait', async () => {
  const { pool } = partitioned({ max: 2 }, true)
  const anns = pool.share('legacy', ann)
  // Started for her, in the room under the cap.
  assert.equal(anns.fresh, true)
  pool.share('legacy', bob)
  // Ann's next client joins her process rather than being turned away.
  const joined = pool.share('legacy', ann)
  assert.equal(joined.slot, anns.slot)
  assert.equal(joined.fresh, false)
  // A client with no key would be a third process: it waits.
  assert.throws(() => pool.share('legacy'), PoolBusy)
  assert.equal(pool.size, 2)
  await pool.close()
})

test('a process restarting after its slot stopped while it waited is not started', async () => {
  const { pool, spawned } = partitioned({ idleTimeout: 5, restart: true }, true)
  const lease = pool.share('legacy', ann)
  lease.release(true)
  // It crashes, and its idle slot stops during the restart's wait (10 ms).
  spawned[0].crash()
  await delay(60)
  assert.equal(spawned.length, 1, 'no process restarted for a stopped slot')
  assert.equal(pool.size, 0)
  await pool.close()
})

test('with partitions and room under the cap, a client with no key gets a process as configured', async () => {
  const { pool, envs } = partitioned({ max: 3 }, true)
  pool.share('legacy', ann)
  pool.share('legacy')
  assert.deepEqual(envs, [{ TOKEN: 'ann' }, undefined])
  await pool.close()
})

test('with one process kept to a partition and one not, the cap still holds for everyone', async () => {
  const { pool } = partitioned({ max: 2 }, true)
  pool.share('legacy', ann)
  pool.share('legacy')
  // A third handshake with no key: no room, and nothing idle to make some.
  assert.throws(() => pool.share('modern'), PoolBusy)
  assert.equal(pool.size, 2)
  await pool.close()
})

test("a partition's clients are taken again at the very end of its give-up", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const { pool, spawned } = partitioned({ restart: true }, true, {
    restartWindowMs: 1000,
    backoff: [10],
  })
  pool.share('legacy', ann)
  // Stopped once more than restarts are allowed: given up on until 1050.
  for (let i = 0; i < RESTART_LIMIT; i++) {
    spawned.at(-1)!.crash()
    t.mock.timers.tick(10)
  }
  spawned.at(-1)!.crash()
  assert.equal(Date.now(), 50)
  assert.throws(() => pool.share('legacy', ann), PoolBusy)
  t.mock.timers.tick(999)
  assert.throws(() => pool.share('legacy', ann), PoolBusy)
  t.mock.timers.tick(1)
  assert.equal(pool.share('legacy', ann).fresh, true)
  await pool.close()
})

test('a reservation cancelled once gives its room to the client waiting', async () => {
  const { pool } = poolOf({ max: 1 })
  const first = await pool.reserve()
  const second = pool.reserve()
  first.cancel()
  assert.equal(pool.queued, 0)
  ;(await second).cancel()
  await pool.close()
})

test('a process the pool stops itself is not taken for one that stopped: nothing restarts or counts', async () => {
  // A partition's process, stopped once idle.
  const idle = partitioned({ idleTimeout: 5, restart: true }, true)
  idle.pool.share('legacy', ann).release(true)
  for (let i = 0; i < 100 && !idle.spawned[0].stopped; i++) await delay(5)
  assert.equal(idle.spawned[0].stopped, true)
  // An idle one stopped to make room for another partition's, shared...
  const shared = partitioned({ max: 1, restart: true }, true)
  shared.pool.share('legacy', ann).release(true)
  shared.pool.share('legacy', bob)
  assert.equal(shared.spawned[0].stopped, true)
  // ...or leased, past one kept from the start.
  const leased = partitioned({ min: 1, max: 1, restart: true }, false)
  leased.pool.prestart()
  ;(await leased.pool.reserve()).bind('h', ann)
  assert.equal(leased.spawned[0].stopped, true)
  // A stop taken for a failure would be counted at once.
  for (const { pool, spawned } of [idle, shared, leased]) {
    assert.equal(pool.snapshot.restarts, 0)
    assert.equal(pool.unhealthy, false)
    assert.equal(spawned.length, spawned === idle.spawned ? 1 : 2)
    await pool.close()
  }
})

test("a partition given up on is logged, and its other process's next stop is counted afresh", async () => {
  const replaced: number[] = []
  const lost: number[] = []
  const { pool, spawned } = partitioned({ max: 2, restart: true }, true, {
    replaced: (slot) => replaced.push(slot.process.id),
    lost: (slot) => lost.push(slot.process.id),
  })
  const first = pool.share('legacy', ann)
  const second = pool.share('legacy', ann)
  assert.notEqual(first.slot, second.slot)
  const before = lines.length
  for (let i = 0; i <= RESTART_LIMIT; i++) {
    const restarted = replaced.length
    first.slot.process.crash()
    for (
      let w = 0;
      w < 100 && replaced.length === restarted && !lost.length;
      w++
    )
      await delay(5)
  }
  assert.equal(lost.length, 1)
  assert.deepEqual(
    lines.slice(before).filter((line) => /6 times/.test(line)),
    [
      "test: the server stopped 6 times within 60 s for one serverProcess key; not taking that key's clients for 60 s",
    ],
  )
  // Her next client is told to come back once the window is over.
  assert.throws(
    () => pool.share('legacy', ann),
    (error) =>
      error instanceof PoolBusy &&
      error.retryAfter === 60 &&
      /keeps stopping for this client/.test(error.message),
  )
  // Ann's other process stops: started again, not given up on at once.
  const restarts = pool.snapshot.restarts
  second.slot.process.crash()
  assert.equal(lost.length, 1)
  assert.equal(pool.snapshot.restarts, restarts + 1)
  for (let w = 0; w < 100 && second.slot.process.gone; w++) await delay(5)
  assert.equal(second.slot.process, spawned.at(-1))
  await pool.close()
})

test('an idle process taken again is not stopped by the idle time it had', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pool, spawned } = reusing({ idleTimeout: 20 })
  ;(await pool.lease('k')).release(true)
  const again = await pool.lease('k')
  assert.equal(again.slot.process, spawned[0])
  t.mock.timers.tick(20)
  assert.equal(spawned[0].stopped, false)
  again.release(true)
  t.mock.timers.tick(20)
  assert.equal(spawned[0].stopped, true)
  await pool.close()
})

test('a lease released twice lets go of its shared process once', async () => {
  const { pool, spawned } = sharing({ maxUses: 2 })
  const a = pool.share('k')
  const b = pool.share('k')
  assert.equal(a.slot, b.slot)
  a.release(true)
  a.release(true)
  // b still holds it: retired by its uses, it stops only once b lets go.
  assert.equal(spawned[0].stopped, false)
  b.release(true)
  assert.equal(spawned[0].stopped, true)
  await pool.close()
})

test('a closed pool leaves no timer behind to keep the process alive or act later', async () => {
  const timers = () =>
    process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
  const before = timers()
  const { pool, spawned } = reusing({
    max: 1,
    min: 1,
    idleTimeout: 60_000,
    maxAge: 60_000,
    queueTimeout: 60_000,
  })
  pool.prestart()
  // An idle process (its idle and age timers), room reserved, and a client
  // waiting for it.
  ;(await pool.lease('k')).release(true)
  await pool.reserve()
  const waiting = pool.reserve()
  assert.equal(pool.queued, 1)
  assert.ok(timers() > before)
  await pool.close()
  await assert.rejects(waiting, PoolAborted)
  assert.equal(pool.size, 0)
  assert.equal(pool.queued, 0)
  // Its idle time, its age or the client's wait: none is left to run.
  assert.equal(timers(), before)
  assert.equal(spawned.length, 1)
})

test('a client served from the queue is gone from it: its leaving or its timeout later drops no one else', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pool } = poolOf({ max: 1, queueTimeout: 100 })
  const held = await pool.lease(undefined)
  const leaving = new AbortController()
  const first = pool.reserve(leaving.signal)
  held.release(false)
  const served = await first
  t.mock.timers.tick(50)
  const second = pool.reserve()
  assert.equal(pool.queued, 1)
  // The first client leaves after it was served, and its wait would have
  // run out: the second still waits, and gets the room once it is free.
  leaving.abort()
  t.mock.timers.tick(60)
  assert.equal(pool.queued, 1)
  served.cancel()
  ;(await second).cancel()
  await pool.close()
})

// Node 20's mocked timers keep firing an interval cleared inside its own
// callback (real timers don't, and Node 22+ mocks don't), so what this test
// measures can't be seen there.
test(
  'memory is measured again once processes run again',
  {
    skip:
      process.versions.node.startsWith('20.') &&
      "Node 20's mocked timers keep an interval cleared in its own callback",
  },
  async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    let measured = 0
    const { pool } = poolOf(
      { maxMemory: 100 },
      {
        memoryOf: async () => {
          measured++
          return 1
        },
      },
    )
    const lease = await pool.lease(undefined)
    t.mock.timers.tick(10)
    assert.equal(measured, 1)
    // Nothing runs: measuring stops.
    lease.release(false)
    t.mock.timers.tick(10)
    t.mock.timers.tick(10)
    assert.equal(measured, 1)
    // A process again, a moment later: measured once each time, as before,
    // counted from when it started rather than on the old beat.
    t.mock.timers.tick(5)
    await pool.lease(undefined)
    t.mock.timers.tick(5)
    assert.equal(measured, 1)
    t.mock.timers.tick(5)
    assert.equal(measured, 2)
    t.mock.timers.tick(10)
    assert.equal(measured, 3)
    await pool.close()
  },
)

test('a process kept with no client is counted idle; a busy one is not', async () => {
  const { pool } = reusing()
  const busy = await pool.lease('k')
  const kept = await pool.lease('k')
  kept.release(true)
  assert.equal(pool.snapshot.idle, 1)
  busy.release(true)
  assert.equal(pool.snapshot.idle, 2)
  await pool.close()
})

test('a full pool makes room for a new handshake from an idle process, never a busy one', async () => {
  const { pool, spawned } = reusing({ max: 2 })
  await pool.lease('k1')
  ;(await pool.lease('k2')).release(true)
  await pool.lease('k3')
  assert.deepEqual(
    spawned.map((fake) => fake.stopped),
    [false, true, false],
  )
  await pool.close()
})

test('a leased process that stops is started again only to keep minProcesses', async () => {
  const { pool, spawned } = reusing({ min: 1, max: 3, restart: true })
  pool.prestart()
  await pool.lease('k')
  const extra = await pool.lease('k')
  // The one kept from the start still runs: nothing to replace.
  extra.slot.process.crash()
  assert.equal(pool.snapshot.restarts, 0)
  await delay(30)
  assert.equal(spawned.length, 2)
  await pool.close()
})

test("a partition's idle process does not keep the gateway running while it waits", async () => {
  const timers = () =>
    process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length
  const { pool } = partitioned({}, true)
  const before = timers()
  pool.share('legacy', ann).release(true)
  assert.equal(pool.snapshot.idle, 1)
  assert.equal(timers(), before)
  await pool.close()
})

test('a restart exactly a window ago still counts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const { pool, spawned } = sharing(
    { restart: true },
    { restartWindowMs: 1000, backoff: [10] },
  )
  pool.share('k')
  // RESTART_LIMIT stops, each restarted 10 ms later...
  for (let i = 0; i < RESTART_LIMIT; i++) {
    spawned.at(-1)!.crash()
    t.mock.timers.tick(10)
  }
  assert.equal(spawned.length, RESTART_LIMIT + 1)
  // ...and one more when the first is exactly the window old: still within.
  t.mock.timers.tick(1000 - RESTART_LIMIT * 10)
  spawned.at(-1)!.crash()
  assert.equal(pool.unhealthy, true)
  await pool.close()
})

test('releasing an unusable process refills the minimum but leaves a crashed process alone', async () => {
  const { pool, spawned } = reusing({ min: 1 })
  pool.prestart()
  const first = await pool.lease('k')
  first.release(false)
  assert.equal(spawned[0].stopped, true)
  assert.equal(pool.size, 1)
  assert.equal(spawned.length, 2)
  const second = await pool.lease('k')
  spawned[1].crash()
  second.release(false)
  assert.equal(spawned[1].stopped, false)
  assert.equal(pool.size, 0)
  await pool.close()
})
