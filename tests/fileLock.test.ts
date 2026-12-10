import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { getEventListeners } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import {
  LockBusyError,
  LockLostError,
  MAX_LEASE,
  releaseHeld,
  withFileLock,
} from '../src/lib/fileLock.js'

// withFileLock: one holder at a time for a path, in this process and across
// processes; a lock is taken over only after its owner file stayed the same
// for a whole lease by the waiter's own clock; and a holder that lost its
// lock is told.

const directory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'file-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A lock made by "another process": its owner file, as that one writes it.
const foreign = (lock: string, owner: unknown = { id: 'other', beat: 0 }) => {
  mkdirSync(lock)
  writeFileSync(join(lock, 'owner'), JSON.stringify(owner))
}
const ownerOf = (lock: string) =>
  JSON.parse(readFileSync(join(lock, 'owner'), 'utf8'))

// The same directory by another spelling: not queued behind a caller of the
// first spelling in this process, so it contends as another process would.
const elsewhere = (lock: string) => lock.replace(/([^\\/]+)$/, './$1')

type Worker = ReturnType<typeof worker>
const worker = (t: TestContext, ...args: string[]) => {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'tests/helpers/file-lock-worker.ts', ...args],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  let said = ''
  child.stdout.on('data', (chunk) => (said += chunk))
  const exited = new Promise<number | null>((resolve) =>
    child.once('exit', resolve),
  )
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await exited
    }
  })
  const says = async (word: string, within = 20000) => {
    const deadline = Date.now() + within
    while (!said.split('\n').includes(word)) {
      assert.ok(Date.now() < deadline, `never said ${word}: ${said}`)
      await delay(10)
    }
  }
  return { child, exited, says, said: () => said }
}

test('callers in one process take turns, in order, and a failure does not stop the next', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const events: string[] = []
  const turn = (name: string, fail = false) =>
    withFileLock(lock, async () => {
      events.push(`${name} in`)
      await delay(20)
      events.push(`${name} out`)
      if (fail) throw new Error(`${name} failed`)
      return name
    })
  const results = await Promise.allSettled([
    turn('a'),
    turn('b', true),
    turn('c'),
  ])
  assert.deepEqual(events, ['a in', 'a out', 'b in', 'b out', 'c in', 'c out'])
  assert.deepEqual(
    results.map((one) =>
      one.status === 'fulfilled' ? one.value : String(one.reason),
    ),
    ['a', 'Error: b failed', 'c'],
  )
  // Released: the lock directory is gone, and the path is free again.
  assert.equal(existsSync(lock), false)
  assert.equal(await turn('d'), 'd')
})

test('taking a lock again inside itself is refused at once, not waited on forever', async (t) => {
  const dir = directory(t)
  const lock = join(dir, 'grant.lock')
  const other = join(dir, 'client.lock')
  const started = Date.now()
  const inner = await withFileLock(lock, () =>
    withFileLock(lock, async () => 'inner').catch((error: Error) => error),
  )
  assert.match(String(inner), /already held by this caller/)
  assert.ok(Date.now() - started < 5000)
  // Another lock inside one is fine, and so is the same one after it.
  assert.equal(
    await withFileLock(lock, () => withFileLock(other, async () => 'both')),
    'both',
  )
  assert.equal(await withFileLock(lock, async () => 'again'), 'again')
})

test('the wait counts from the call, so callers queued behind a busy lock do not wait in turn', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock)
  const started = Date.now()
  const results = await Promise.allSettled(
    [1, 2, 3, 4].map(() =>
      withFileLock(lock, async () => {}, { wait: 1000, poll: 10 }),
    ),
  )
  assert.ok(results.every((one) => one.status === 'rejected'))
  // All four gave up about when the first did, not 4 × 1000 ms later.
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`)
  assert.deepEqual(ownerOf(lock), { id: 'other', beat: 0 })
})

test('processes sharing a lock never hold it at once', async (t) => {
  const dir = directory(t)
  const counter = join(dir, 'counter')
  writeFileSync(counter, '0')
  writeFileSync(`${counter}.log`, '')
  const workers = Array.from({ length: 4 }, () =>
    worker(t, 'count', join(dir, 'counter.lock'), counter, '15'),
  )
  assert.deepEqual(
    await Promise.all(workers.map((one) => one.exited)),
    [0, 0, 0, 0],
  )
  // No increment lost, and every holder left before the next came in.
  assert.equal(readFileSync(counter, 'utf8'), '60')
  const log = readFileSync(`${counter}.log`, 'utf8').trim().split('\n')
  for (let i = 0; i < log.length; i += 2) {
    assert.match(log[i], /^in /)
    assert.equal(log[i + 1], log[i].replace('in', 'out'))
  }
})

test('a lock whose owner never changes is taken over after a lease, and not before', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'died', beat: 7 })
  const started = Date.now()
  assert.equal(
    await withFileLock(lock, async () => 'taken', { lease: 300, poll: 10 }),
    'taken',
  )
  const waited = Date.now() - started
  assert.ok(waited >= 300, `taken after only ${waited} ms`)
  assert.equal(existsSync(lock), false)
})

test('a lock with no owner to read is taken over after a lease too', async (t) => {
  const dir = directory(t)
  // Not JSON, an id that is not a string, no beat.
  for (const [index, owner] of [
    'not json',
    '{"id":1,"beat":0}',
    '{"id":"x"}',
  ].entries()) {
    const lock = join(dir, `grant-${index}.lock`)
    mkdirSync(lock)
    writeFileSync(join(lock, 'owner'), owner)
    const started = Date.now()
    await withFileLock(lock, async () => {}, { lease: 200, poll: 10 })
    assert.ok(Date.now() - started >= 200, owner)
  }
  // One with no owner at all has no name to be kept under: nothing is left.
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.startsWith('grant-0.lock.')),
    [],
  )
  // One whose id is not a string still has an owner: it is left aside under
  // a name made from it, like any other.
  for (const index of [1, 2])
    assert.match(
      readdirSync(dir)
        .filter((name) => name.startsWith(`grant-${index}.lock.`))
        .join(),
      new RegExp(`^grant-${index}\\.lock\\.[0-9a-f]{32}\\.gone$`),
    )
})

test('a lock whose count is garbled is taken over after a lease too', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  mkdirSync(lock)
  writeFileSync(join(lock, 'owner'), '{"id":"x"}')
  writeFileSync(join(lock, 'beat.x'), 'not a number')
  const started = Date.now()
  await withFileLock(lock, async () => {}, { lease: 200, poll: 10 })
  assert.ok(Date.now() - started >= 200)
  assert.equal(existsSync(lock), false)
})

test('a holder’s longer lease, in its owner file, is waited out before its lock is taken over, however short the wait', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'later', lease: 600, beat: 200 })
  const started = Date.now()
  assert.equal(
    // Waiting less than the holder's lease, and its own lease shorter:
    // taken over still, once the holder's lease is out, never before.
    await withFileLock(lock, async () => 'taken', {
      lease: 150,
      wait: 200,
      poll: 10,
    }),
    'taken',
  )
  const waited = Date.now() - started
  assert.ok(waited >= 600, `taken after only ${waited} ms`)
  // Live, and beating more slowly than this waiter's lease: refused once
  // seen beating, never taken, and waited for no longer than one beat past
  // the wait.
  foreign(lock, { id: 'later', lease: 2000, beat: 500 })
  let count = 0
  // Replaced whole, as a holder does: on Windows a file being read can't
  // be written, nor renamed onto, for a moment; that beat is skipped.
  const beating = setInterval(() => {
    try {
      const next = join(lock, `beat.later.${++count}`)
      writeFileSync(next, String(count))
      renameSync(next, join(lock, 'beat.later'))
    } catch {
      // The next beat is in 500 ms.
    }
  }, 500)
  t.after(() => clearInterval(beating))
  const begun = Date.now()
  const refused = await withFileLock(lock, async () => {}, {
    lease: 250,
    wait: 500,
    poll: 10,
  }).catch((error: Error) => error)
  const after = Date.now() - begun
  clearInterval(beating)
  assert.equal(ownerOf(lock).id, 'later')
  assert.ok(refused instanceof LockBusyError, String(refused))
  // What it says it waited is what it waited.
  const said = Number(/^Waited (\d+) ms/.exec(refused.message)![1])
  assert.ok(said >= 500 && said <= after + 1, `${said} of ${after}`)
  assert.ok(after < 2000, `refused after ${after} ms`)
})

test('past its wait, a waiter takes over a holder with a longer lease that stopped beating, and refuses one seen beating', async (t) => {
  const dir = directory(t)
  // A holder with a lease of 3000 ms beats every 1000; one of 6000 every
  // 2000.
  const beating = (lock: string, every: number, times: number) => {
    let count = 0
    const timer = setInterval(() => {
      try {
        const next = join(lock, `beat.later.${++count}`)
        writeFileSync(next, String(count))
        renameSync(next, join(lock, 'beat.later'))
      } catch {
        // As a holder does: the next beat is soon.
      }
      if (count >= times) clearInterval(timer)
    }, every)
    t.after(() => clearInterval(timer))
  }
  // Beat at 150 ms, then never again: stopped long before the wait of 2000
  // ran out, so taken over at its lease, past the wait.
  const stopped = join(dir, 'stopped.lock')
  foreign(stopped, { id: 'later', lease: 3000, beat: 1000 })
  beating(stopped, 150, 1)
  const started = Date.now()
  assert.equal(
    await withFileLock(stopped, async () => 'taken', {
      lease: 500,
      wait: 2000,
      poll: 10,
    }),
    'taken',
  )
  const taken = Date.now() - started
  assert.ok(taken >= 3000, `taken after only ${taken} ms`)
  // Beat at 2000 ms, 500 before the wait ran out, and due again at 4000:
  // refused at the wait, not at its next beat.
  const live = join(dir, 'live.lock')
  foreign(live, { id: 'later', lease: 6000, beat: 2000 })
  beating(live, 2000, 3)
  const begun = Date.now()
  await assert.rejects(
    withFileLock(live, async () => {}, { lease: 500, wait: 2500, poll: 10 }),
    LockBusyError,
  )
  const refused = Date.now() - begun
  assert.ok(refused < 3500, `refused after ${refused} ms`)
  assert.equal(ownerOf(live).id, 'later')
  // Not seen beating until 3500 ms, past the wait of 2500: waited for until
  // then, and said to have been.
  const late = join(dir, 'late.lock')
  foreign(late, { id: 'later', lease: 6000, beat: 2000 })
  beating(late, 3500, 1)
  const error = await withFileLock(late, async () => {}, {
    lease: 500,
    wait: 2500,
    poll: 10,
  }).catch((error: Error) => error)
  assert.ok(error instanceof LockBusyError, String(error))
  const waited = Number(/^Waited (\d+) ms/.exec(error.message)![1])
  assert.ok(waited >= 3490, `said to have waited ${waited} ms`)
  assert.equal(ownerOf(late).id, 'later')
})

test('past its wait, a waiter believes how often a holder says it beats, up to three times its lease', async (t) => {
  const dir = directory(t)
  const taken = async (
    index: number,
    owner: Record<string, unknown>,
    wait = 1600,
  ) => {
    const lock = join(dir, `grant-${index}.lock`)
    foreign(lock, { id: 'later', ...owner })
    // Beats once, as soon as the waiter has had its first look (it reads
    // its clock once it has read the owner), then never again: so it is
    // seen to beat however slow the machine.
    let readings = 0
    const clock = () => {
      if (++readings === 2) {
        writeFileSync(join(lock, 'beat.later.1'), '1')
        renameSync(join(lock, 'beat.later.1'), join(lock, 'beat.later'))
      }
      return performance.now()
    }
    const started = Date.now()
    const outcome = await withFileLock(lock, async () => 'taken', {
      lease: 400,
      wait,
      poll: 10,
      clock,
    }).catch((error: Error) => error.name)
    return { outcome, after: Date.now() - started }
  }
  // Said to beat every 400 ms, not 1600: silent for longer than that by the
  // end of a wait of 1600, so taken over at its lease, past the wait.
  const said = await taken(0, { lease: 4800, beat: 400 })
  assert.equal(said.outcome, 'taken')
  assert.ok(said.after >= 4800, `taken after only ${said.after} ms`)
  // Said too long: three times its lease, 1200 ms, so the same at the end
  // of a wait of 3200.
  const long = await taken(1, { lease: 3600, beat: 1e9 }, 3200)
  assert.equal(long.outcome, 'taken')
  // Nothing it could be: three times its lease, 1600 ms, the wait's whole
  // length, so a holder seen beating within it is refused.
  for (const [index, beat] of [0, -1, '600'].entries()) {
    const one = await taken(index + 2, { lease: 4800, beat })
    assert.equal(one.outcome, 'LockBusyError', String(beat))
  }
})

test('past its wait, a waiter that was itself away has not seen a stopped holder beat', async (t) => {
  const dir = directory(t)
  const lock = join(dir, 'grant.lock')
  // Said to beat every 400 ms, and never does.
  foreign(lock, { id: 'later', lease: 1200, beat: 400 })
  // Its clock moves on 10 ms a reading, and once, just before the wait of
  // 400 runs out, 60 at once: away longer than half its own lease.
  let now = 0
  let jumped = false
  const clock = () => {
    now += 10
    if (!jumped && now >= 350) {
      jumped = true
      now += 60
    }
    return now
  }
  const outcome = await withFileLock(lock, async () => 'taken', {
    lease: 100,
    wait: 400,
    poll: 1,
    clock,
  }).catch((error: Error) => error.name)
  // Away starts the lease over, so it is taken over a lease after.
  assert.equal(outcome, 'taken')
  assert.ok(now >= 410 + 1200, `taken at ${now}`)
})

// A waiter whose clock moves on 10 ms a reading: it reads it once as it is
// called, then twice a look, the look itself at every 20 ms. The holder
// `owner` beats once, as the clock reads `at`, and is seen at the next look.
const beatenOnce = async (
  t: TestContext,
  owner: Record<string, unknown>,
  at: number,
  options: { lease: number; wait: number },
) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, owner)
  let now = 0
  const clock = () => {
    now += 10
    if (now === at) {
      writeFileSync(join(lock, `beat.${owner.id}.1`), '0')
      renameSync(
        join(lock, `beat.${owner.id}.1`),
        join(lock, `beat.${owner.id}`),
      )
    }
    return now
  }
  const outcome = await withFileLock(lock, async () => 'taken', {
    ...options,
    poll: 0,
    clock,
  }).catch((error: Error) => error.name)
  return { outcome, now }
}

test('past its wait, a holder last seen beating exactly one beat before the wait ran out has stopped', async (t) => {
  // Beats every 200 ms, on a lease of 1000; the wait runs out at 520. Seen
  // to beat at 320, exactly a beat before: stopped, so taken over at its
  // lease, past the wait.
  const owner = { id: 'later', lease: 1000, beat: 200 }
  const options = { lease: 100, wait: 510 }
  const stopped = await beatenOnce(t, owner, 310, options)
  assert.equal(stopped.outcome, 'taken')
  assert.ok(stopped.now >= 320 + 1000, `taken at ${stopped.now}`)
  // Seen at 340, less than a beat before: live, and refused.
  const live = await beatenOnce(t, owner, 330, options)
  assert.equal(live.outcome, 'LockBusyError')
})

test('past its wait, a holder that does not say how often it beats is taken to beat three times a lease', async (t) => {
  // A lease of 1200, so every 400 ms: seen to beat at 40, it has stopped by
  // the end of a wait of 600, and is taken over at its lease.
  const outcome = await beatenOnce(t, { id: 'older', lease: 1200 }, 30, {
    lease: 100,
    wait: 600,
  })
  assert.equal(outcome.outcome, 'taken')
  assert.ok(outcome.now >= 40 + 1200, `taken at ${outcome.now}`)
})

test('a count that appears where there was none is a change: the lease starts over', async (t) => {
  // An owner file and no count, then a count of 0 halfway through the
  // waiter's lease: taken over a lease after the count appeared.
  const outcome = await beatenOnce(t, { id: 'x' }, 510, {
    lease: 1000,
    wait: 20000,
  })
  assert.equal(outcome.outcome, 'taken')
  assert.ok(outcome.now >= 520 + 1000, `taken at ${outcome.now}`)
})

// As beatenOnce, but the lock is made by `make` and changed by `change` as
// the clock reads 510, halfway through a lease of 1000: whether the waiter
// saw that as a change, so took the lock over a lease after it.
const changedHalfway = async (
  t: TestContext,
  make: (lock: string) => void,
  change: (lock: string) => void,
) => {
  const lock = join(directory(t), 'grant.lock')
  mkdirSync(lock)
  make(lock)
  let now = 0
  await withFileLock(lock, async () => {}, {
    lease: 1000,
    wait: 20000,
    poll: 0,
    clock: () => {
      now += 10
      if (now === 510) change(lock)
      return now
    },
  })
  return now >= 520 + 1000
}

test('an empty count is no count, a garbled one appearing is a change, and so is an owner whose id is not a string replaced', async (t) => {
  const owner = (text: string) => (lock: string) =>
    writeFileSync(join(lock, 'owner'), text)
  const count = (text: string) => (lock: string) =>
    writeFileSync(join(lock, 'beat.x'), text)
  // An empty count, then 0.
  assert.ok(
    await changedHalfway(
      t,
      (lock) => (owner('{"id":"x"}')(lock), count('')(lock)),
      count('0'),
    ),
    'empty, then 0',
  )
  // No count, then a garbled one.
  assert.ok(
    await changedHalfway(t, owner('{"id":"x"}'), count('garbled')),
    'none, then garbled',
  )
  // An owner of id 1, then one of id 2.
  assert.ok(
    await changedHalfway(t, owner('{"id":1}'), owner('{"id":2}')),
    'id 1, then 2',
  )
})

test('a waiter that looks exactly every half a lease was never away, and takes the lock over exactly a lease after its first look', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock)
  // A quarter of a lease a reading, two readings a look: the first look at
  // 500, the third at 1500, exactly a lease on, which takes it over (and
  // reads the clock once more, at 1750, before it is in).
  let now = 0
  await withFileLock(lock, async () => {}, {
    lease: 1000,
    wait: 20000,
    poll: 0,
    clock: () => (now += 250),
  })
  assert.ok(now <= 1750, `taken at ${now}`)
})

test('an owner file without a lease longer than the waiter’s own (as 4.5.0’s pre-releases write it) is given the waiter’s own', async (t) => {
  const dir = directory(t)
  // None; shorter; not a number, though it reads as a longer one.
  for (const [index, owner] of [
    { id: 'older' },
    { id: 'shorter', lease: 50 },
    { id: 'garbled', lease: '600000' },
  ].entries()) {
    const lock = join(dir, `grant-${index}.lock`)
    foreign(lock, owner)
    const started = Date.now()
    await withFileLock(lock, async () => {}, {
      lease: 200,
      poll: 10,
      signal: AbortSignal.timeout(20000),
    })
    assert.ok(Date.now() - started >= 200, JSON.stringify(owner))
  }
})

test('a lease past MAX_LEASE in an owner file is given MAX_LEASE, no more', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'garbled', lease: 1e12 })
  // A clock that runs 2.4 s a reading, two a look: never away (half its own
  // lease), and past MAX_LEASE in some hundred looks.
  let now = 0
  await withFileLock(lock, async () => {}, {
    lease: 10000,
    wait: 10000,
    poll: 0,
    clock: () => (now += 2400),
    signal: AbortSignal.timeout(60000),
  })
  assert.ok(now >= MAX_LEASE, `taken at ${now}`)
  assert.ok(now < MAX_LEASE + 20000, `taken at ${now}`)
})

test('a live holder in another process with a longer lease than the waiter’s keeps its lock', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  // It beats every 500 ms; this waiter's own lease is 200.
  const holder = worker(t, 'hold', lock, '2500', '1500')
  await holder.says('in')
  const entered = await withFileLock(lock, async () => holder.said(), {
    lease: 200,
    poll: 10,
  })
  assert.deepEqual(entered.trim().split('\n'), ['in', 'out'])
  assert.equal(await holder.exited, 0)
})

test('a waiter that was itself away starts watching again, so it never takes a lock it did not watch', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock)
  // Its clock jumps a lease at every look, as after one sleep after another.
  let now = 0
  const clock = () => (now += 1000)
  await assert.rejects(
    withFileLock(lock, async () => {}, {
      lease: 1000,
      wait: 20000,
      poll: 1,
      clock,
    }),
    /Waited 20000 ms/,
  )
  assert.deepEqual(ownerOf(lock), { id: 'other', beat: 0 })
})

test('a live holder in another process keeps its lock past many leases', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const holder = worker(t, 'hold', lock, '10000', '2000')
  await holder.says('in')
  const entered = await withFileLock(lock, async () => holder.said(), {
    lease: 2000,
    poll: 10,
  })
  // Only after the holder was done, and it never lost the lock.
  assert.deepEqual(entered.trim().split('\n'), ['in', 'out'])
  assert.equal(await holder.exited, 0)
})

test(
  'a holder stopped past its lease loses the lock, and is told when it wakes',
  { skip: process.platform === 'win32' && 'no SIGSTOP on Windows' },
  async (t) => {
    const lock = join(directory(t), 'grant.lock')
    const lease = 300
    const zombie = worker(t, 'zombie', lock, String(lease))
    await zombie.says('in')
    zombie.child.kill('SIGSTOP')
    t.after(() => zombie.child.kill('SIGCONT'))
    await withFileLock(
      elsewhere(lock),
      async () => {
        zombie.child.kill('SIGCONT')
        // Asked while this one holds it: not its lock any more.
        await zombie.says('LockLostError true')
      },
      { lease, poll: 10 },
    )
    assert.equal(await zombie.exited, 0)
  },
)

test('a process that exits holding a lock releases it on the way out', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const leaving = worker(t, 'exit', lock)
  await leaving.says('in')
  assert.equal(await leaving.exited, 0)
  assert.equal(existsSync(lock), false)
})

test('a process that exits while letting a lock go still lets it go: the next one takes it at once', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const leaving = worker(t, 'exit-releasing', lock)
  await leaving.says('in')
  assert.equal(await leaving.exited, 0)
  assert.equal(existsSync(lock), false)
  // Not a lease (30 s) later: now.
  assert.equal(
    await withFileLock(lock, async () => 'mine', { wait: 1000, poll: 10 }),
    'mine',
  )
})

test('what a process does on its way out: release the locks it still owns, and only those', async (t) => {
  const dir = directory(t)
  // Holding none, there is nothing to do.
  releaseHeld()
  const mine = join(dir, 'mine.lock')
  const lost = join(dir, 'lost.lock')
  const gone = join(dir, 'gone.lock')
  const garbled = join(dir, 'garbled.lock')
  await withFileLock(mine, () =>
    withFileLock(lost, () =>
      withFileLock(gone, () =>
        withFileLock(garbled, async () => {
          rmSync(lost, { recursive: true })
          foreign(lost, { id: 'other', beat: 0 })
          rmSync(gone, { recursive: true })
          writeFileSync(join(garbled, 'owner'), 'not json')
          releaseHeld()
          assert.equal(existsSync(mine), false)
          // Removed, not left aside.
          assert.deepEqual(
            readdirSync(dir).filter((name) => name.startsWith('mine.lock')),
            [],
          )
          assert.deepEqual(ownerOf(lost), { id: 'other', beat: 0 })
          assert.equal(readFileSync(join(garbled, 'owner'), 'utf8'), 'not json')
        }),
      ),
    ),
  )
  assert.deepEqual(ownerOf(lost), { id: 'other', beat: 0 })
})

test('on the way out, a lock taken over or already gone is left as it is', async (t) => {
  const dir = directory(t)
  const lost = join(dir, 'lost.lock')
  const leaving = worker(t, 'exit-lost', lost)
  assert.equal(await leaving.exited, 0)
  assert.deepEqual(ownerOf(lost), { id: 'other', beat: 0 })
  const gone = join(dir, 'gone.lock')
  const vanished = worker(t, 'exit-gone', gone)
  assert.equal(await vanished.exited, 0)
  assert.equal(existsSync(gone), false)
})

test('a lock held elsewhere is waited for until the limit, then refused', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock)
  let ran = false
  const begun = Date.now()
  const refused = await withFileLock(lock, async () => (ran = true), {
    wait: 100,
    poll: 10,
    lease: 60000,
  }).catch((error: Error) => error)
  const after = Date.now() - begun
  assert.ok(refused instanceof LockBusyError, String(refused))
  // How long it was waited for, from the call: the wait, and the last look.
  const [, waited, path] = /^Waited (\d+) ms for the lock (.*)$/.exec(
    refused.message,
  )!
  assert.ok(+waited >= 100 && +waited <= after + 1, `${waited} of ${after}`)
  assert.equal(path, lock)
  assert.equal(ran, false)
  assert.deepEqual(ownerOf(lock), { id: 'other', beat: 0 })
})

test('a lock that can never be made is refused at once, not waited for', async (t) => {
  const lock = join(directory(t), 'missing', 'grant.lock')
  const started = Date.now()
  await assert.rejects(
    withFileLock(lock, async () => {}),
    { code: 'ENOENT' },
  )
  assert.ok(Date.now() - started < 5000)
})

test('a holder whose lock was taken over is told, and leaves the new holder’s lock alone', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const lease = 90
  const seen = await withFileLock(
    lock,
    async (held) => {
      await held.check()
      // As if this holder slept past its lease and another took over.
      rmSync(lock, { recursive: true })
      foreign(lock, { id: 'the new holder', beat: 0 })
      const checked = await held.check().catch((error: unknown) => error)
      // The next renewal notices too, and says so on the signal.
      for (let i = 0; i < 500 && !held.signal.aborted; i++) await delay(10)
      return { checked, aborted: held.signal.aborted }
    },
    { lease },
  )
  assert.ok(seen.checked instanceof LockLostError)
  assert.equal(
    seen.checked.message,
    `The lock ${lock} was taken over while it was held`,
  )
  assert.equal(seen.aborted, true)
  assert.deepEqual(ownerOf(lock), { id: 'the new holder', beat: 0 })
})

test('a holder renews by counting up in the file named for it, and never rewrites its owner file', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const beatOf = (id: string) =>
    Number(readFileSync(join(lock, `beat.${id}`), 'utf8'))
  const seen = await withFileLock(
    lock,
    async () => {
      const owner = readFileSync(join(lock, 'owner'), 'utf8')
      const { id } = JSON.parse(owner)
      // Its id, lease and how often it beats, for every version's waiters.
      assert.deepEqual(JSON.parse(owner), { id, lease: 60, beat: 20 })
      assert.match(id, /^[0-9a-f-]{36}$/)
      const first = beatOf(id)
      // Until it has beaten three times. On Windows a beat being replaced
      // can't be read for a moment: read again.
      const now = () => {
        try {
          return beatOf(id)
        } catch {
          return 0
        }
      }
      for (let i = 0; i < 500 && now() < 3; i++) await delay(10)
      return {
        first,
        later: beatOf(id),
        same: readFileSync(join(lock, 'owner'), 'utf8') === owner,
      }
    },
    { lease: 60 },
  )
  assert.equal(seen.first, 0)
  assert.ok(seen.later >= 3, `beat ${seen.later}`)
  assert.ok(seen.same)
})

test('renewing a lock that is gone is not an error', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const failures: unknown[] = []
  const record = (error: unknown) => failures.push(error)
  process.on('unhandledRejection', record)
  t.after(() => process.off('unhandledRejection', record))
  const result = await withFileLock(
    lock,
    async (held) => {
      rmSync(lock, { recursive: true })
      // Several renewals fall due while it is gone: the first says so on
      // the signal, and more come after it.
      for (let i = 0; i < 500 && !held.signal.aborted; i++) await delay(10)
      await delay(100)
      return held.signal.aborted
    },
    { lease: 30 },
  )
  assert.equal(result, true)
  assert.deepEqual(failures, [])
  assert.equal(existsSync(lock), false)
})

test('a wait for a lock held elsewhere stops when its signal aborts, with its reason, nothing run', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock)
  let ran = false
  const stop = new AbortController()
  const started = Date.now()
  // Between looks: a look is five seconds away, and the limit not much
  // later.
  const waiting = withFileLock(lock, async () => (ran = true), {
    wait: 6000,
    poll: 5000,
    lease: 60000,
    signal: stop.signal,
  })
  await delay(100)
  const stopped = new Error('Caught SIGINT')
  stop.abort(stopped)
  await assert.rejects(waiting, (error) => error === stopped)
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`)
  assert.equal(ran, false)
  assert.deepEqual(ownerOf(lock), { id: 'other', beat: 0 })
  // Stopped before the call: nothing is made, and nothing run.
  const free = join(directory(t), 'free.lock')
  await assert.rejects(
    withFileLock(free, async () => (ran = true), {
      signal: AbortSignal.abort(stopped),
    }),
    (error) => error === stopped,
  )
  assert.equal(ran, false)
  assert.equal(existsSync(free), false)
})

test('a caller stopped while it waits its turn in this process leaves at once, and the next still waits for the one holding it', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const events: string[] = []
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let holding!: () => void
  const taken = new Promise<void>((resolve) => (holding = resolve))
  const first = withFileLock(lock, async () => {
    holding()
    await held
    events.push('first out')
  })
  await taken
  const stop = new AbortController()
  const stopped = withFileLock(lock, async () => events.push('stopped in'), {
    signal: stop.signal,
  })
  // Queued behind the first, not polling the file beside it: so it is not
  // refused once its own short wait is up, as a poller would be.
  const next = withFileLock(lock, async () => events.push('next in'), {
    wait: 50,
    poll: 10,
  })
  stop.abort(new Error('Caught SIGINT'))
  // At once, while the first still holds it.
  const left = await Promise.race([
    stopped.then(
      () => 'ran',
      (error: Error) => error.message,
    ),
    delay(2000).then(() => 'still waiting'),
  ])
  const listening = getEventListeners(stop.signal, 'abort').length
  await delay(100)
  // The next has not run beside the first.
  const before = [...events]
  release()
  assert.equal(left, 'Caught SIGINT')
  assert.deepEqual(before, [])
  // Stopped, it let go of its signal at once, not once the turn came.
  assert.equal(listening, 0)
  await Promise.all([first, next])
  assert.deepEqual(events, ['first out', 'next in'])
  // A signal never raised is let go of once the turn comes: it holds no
  // listener after.
  const kept = new AbortController()
  const holder = withFileLock(lock, () => delay(20))
  await withFileLock(lock, async () => {}, { signal: kept.signal })
  await holder
  assert.equal(getEventListeners(kept.signal, 'abort').length, 0)
  // Holding is not stopped: only the wait is.
  const late = new AbortController()
  assert.equal(
    await withFileLock(
      lock,
      async () => {
        late.abort(new Error('Caught SIGINT'))
        await delay(20)
        return 'done'
      },
      { signal: late.signal },
    ),
    'done',
  )
  assert.equal(existsSync(lock), false)
})

test('a caller that comes once the one before has let go still waits its turn behind the one holding it now', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let holding!: () => void
  const second = new Promise<void>((resolve) => (holding = resolve))
  const events: string[] = []
  const first = withFileLock(lock, async () => events.push('first'))
  const next = withFileLock(lock, async () => {
    events.push('second')
    holding()
    await held
  })
  await first
  await second
  // No wait at all: queued, it is never refused, as one polling the file
  // beside the second would be.
  const last = withFileLock(lock, async () => events.push('last'), { wait: 0 })
  // Long enough for one polling it to look, and give up; one queued is not
  // hurried by it.
  await delay(200)
  release()
  await Promise.all([next, last])
  assert.deepEqual(events, ['first', 'second', 'last'])
})

test('a holder’s renewals never keep the process up, and stop when it lets go', async (t) => {
  const started = t.mock.method(globalThis, 'setInterval')
  const cleared = t.mock.method(globalThis, 'clearInterval')
  const lock = join(directory(t), 'grant.lock')
  // A lease no other timer here shares: its renewals are every 7001 ms.
  const renewal = await withFileLock(
    lock,
    async () => {
      const call = started.mock.calls.find((one) => one.arguments[1] === 7001)!
      const timer = call.result as NodeJS.Timeout
      return { timer, kept: timer.hasRef() }
    },
    { lease: 21003 },
  )
  assert.equal(renewal.kept, false)
  assert.ok(
    cleared.mock.calls.some((one) => one.arguments[0] === renewal.timer),
  )
})

test('taking locks again and again watches for the way out once', async (t) => {
  const dir = directory(t)
  await withFileLock(join(dir, 'a.lock'), async () => {})
  const listening = process.listenerCount('exit')
  await withFileLock(join(dir, 'b.lock'), async () => {})
  await withFileLock(join(dir, 'a.lock'), async () => {})
  assert.equal(process.listenerCount('exit'), listening)
})

test('a holder with the same lease as a waiter’s own, past MAX_LEASE, is given that lease, not MAX_LEASE', async (t) => {
  const lease = MAX_LEASE + 60000
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'same', lease })
  // 50 s a reading, two a look: never away, and the first look at 100 s.
  let now = 0
  await withFileLock(lock, async () => {}, {
    lease,
    wait: 10 * lease,
    poll: 0,
    clock: () => (now += 50000),
    signal: AbortSignal.timeout(60000),
  })
  assert.ok(now >= 100000 + lease, `taken at ${now}`)
})

test('a waiter looks again only as often as it was told to', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock)
  // Gone just after the first look: taken at the next, a poll later.
  let readings = 0
  const started = performance.now()
  await withFileLock(lock, async () => {}, {
    poll: 2000,
    clock: () => {
      if (++readings === 2) rmSync(lock, { recursive: true })
      return performance.now()
    },
  })
  const after = performance.now() - started
  assert.ok(after >= 1900, `taken after ${after} ms`)
})
