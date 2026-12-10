import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// The races and failures withFileLock allows for, made to happen:
// node:fs/promises is replaced for one import of the module each, so the
// rest of the file system is the real one.

const fresh = async (
  t: TestContext,
  name: string,
  overrides: Partial<typeof fs>,
) => {
  t.mock.module('node:fs/promises', {
    namedExports: { ...fs, ...overrides },
  })
  const module: typeof import('../src/lib/fileLock.js') = await import(
    `../src/lib/fileLock.js?${name}`
  )
  return module.withFileLock
}

const directory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'file-lock-race-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const foreign = (lock: string, owner: object) => {
  mkdirSync(lock)
  writeFileSync(join(lock, 'owner'), JSON.stringify(owner))
}
const ownerOf = (lock: string) =>
  JSON.parse(readFileSync(join(lock, 'owner'), 'utf8'))

const failure = (code: string) =>
  Object.assign(new Error(`refused: ${code}`), { code })

const as = (value: NodeJS.Platform) => (t: TestContext) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value })
  t.after(() => Object.defineProperty(process, 'platform', platform))
}
const onWindows = as('win32')
// Where EPERM is no busy file: every test meets it as Linux would, Windows too.
const elsewhere = as('linux')

// A clock that moves on 1 ms each time it is read. A waiter reads it twice a
// look, so a lease lasts as many looks on a slow disk (Windows) as on a fast
// one, and never counts as the waiter having been away.
const ticking = () => {
  let now = 0
  return () => ++now
}

// Date.now, which a busy file's budget is counted by, as it is but moved on
// by hand: a budget then allows as many tries on a slow runner as on a fast
// one. Returns what moves it on, in ms.
const skipping = (t: TestContext) => {
  const real = Date.now.bind(Date)
  let skipped = 0
  t.mock.method(Date, 'now', () => real() + skipped)
  return (ms: number) => (skipped += ms)
}

test('a lock taken by another just before this waiter moved it aside is put back, not removed', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'died', beat: 7 })
  const withFileLock = await fresh(t, 'replaced', {
    rename: (async (from: string, to: string) => {
      // Between this waiter's last look and its move, the dead lock was
      // cleared by another waiter, which took the lock itself.
      if (to.endsWith('.gone') && ownerOf(from).id === 'died') {
        rmSync(from, { recursive: true })
        foreign(from, { id: 'B', beat: 0 })
      }
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  await assert.rejects(
    withFileLock(lock, async () => {}, {
      lease: 150,
      wait: 250,
      poll: 5,
      clock: ticking(),
    }),
    /Waited 250 ms/,
  )
  // B's lock is where it was, whole.
  assert.deepEqual(ownerOf(lock), { id: 'B', beat: 0 })
  assert.deepEqual(readdirSync(join(lock, '..')), ['grant.lock'])
})

test('one that cannot be put back is left to its holder to notice, and the place is taken', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'died', beat: 7 })
  let moved = ''
  const withFileLock = await fresh(t, 'not-put-back', {
    rename: (async (from: string, to: string) => {
      if (to.endsWith('.gone') && ownerOf(from).id === 'died') {
        rmSync(from, { recursive: true })
        foreign(from, { id: 'B', beat: 0 })
        moved = to
      }
      if (from === moved) throw failure('ENOTEMPTY')
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  // The place is free, so this waiter takes it; B, moved aside, finds its
  // lock gone at its next renewal and stops.
  assert.equal(
    await withFileLock(lock, async () => 'taken', { lease: 150, poll: 5 }),
    'taken',
  )
  assert.deepEqual(ownerOf(moved), { id: 'B', beat: 0 })
})

test('an abandoned lock another waiter cleared first is not cleared twice', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'died', beat: 7 })
  const withFileLock = await fresh(t, 'cleared-first', {
    rename: (async (from: string, to: string) => {
      if (to.endsWith('.gone')) {
        // The other waiter moved it away just before this one could.
        rmSync(from, { recursive: true, force: true })
        throw failure('ENOENT')
      }
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  assert.equal(
    await withFileLock(lock, async () => 'taken', { lease: 100, poll: 5 }),
    'taken',
  )
})

test('a release that cannot move the lock aside still returns what was done under it', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const withFileLock = await fresh(t, 'release-busy', {
    rename: (async (from: string, to: string) => {
      if (to.endsWith('.done')) throw failure('EBUSY')
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  assert.equal(await withFileLock(lock, async () => 'rotated'), 'rotated')
  // Left for waiters to take over after its lease.
  assert.equal(existsSync(lock), true)
})

test('a lock taken over between the release’s look and its move is put back', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const withFileLock = await fresh(t, 'release-raced', {
    rename: (async (from: string, to: string) => {
      if (to.endsWith('.done')) {
        rmSync(from, { recursive: true })
        foreign(from, { id: 'C', beat: 0 })
      }
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  await withFileLock(lock, async () => {})
  assert.deepEqual(ownerOf(lock), { id: 'C', beat: 0 })
  assert.deepEqual(readdirSync(join(lock, '..')), ['grant.lock'])
})

test('a lock that cannot be written whole is refused, and leaves nothing behind', async (t) => {
  const dir = directory(t)
  const lock = join(dir, 'grant.lock')
  const withFileLock = await fresh(t, 'disk-full', {
    writeFile: (async () => {
      throw failure('ENOSPC')
    }) as typeof fs.writeFile,
  })
  await assert.rejects(
    withFileLock(lock, async () => {}),
    { code: 'ENOSPC' },
  )
  assert.deepEqual(readdirSync(dir), [])
})

test('on Windows, a lock briefly held open while being put in place is tried again', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  onWindows(t)
  let refused = 0
  const withFileLock = await fresh(t, 'windows-busy', {
    rename: (async (from: string, to: string) => {
      if (from.endsWith('.new') && refused++ === 0) throw failure('EPERM')
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  assert.equal(await withFileLock(lock, async () => 'in', { poll: 5 }), 'in')
  assert.equal(refused, 2)
})

test('elsewhere, a lock that cannot be put in place for want of permission is refused at once', async (t) => {
  elsewhere(t)
  const lock = join(directory(t), 'grant.lock')
  const withFileLock = await fresh(t, 'posix-eperm', {
    rename: (async (from: string, to: string) => {
      if (from.endsWith('.new')) throw failure('EPERM')
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  await assert.rejects(
    withFileLock(lock, async () => {}),
    { code: 'EPERM' },
  )
  assert.equal(basename(lock), 'grant.lock')
  assert.equal(existsSync(lock), false)
})

test('a lock another process put in place first, reported as EEXIST, is waited for', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  let refused = 0
  const withFileLock = await fresh(t, 'eexist', {
    rename: (async (from: string, to: string) => {
      if (from.endsWith('.new') && refused++ === 0) throw failure('EEXIST')
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  assert.equal(await withFileLock(lock, async () => 'in', { poll: 5 }), 'in')
  assert.equal(refused, 2)
})

test('a release that finds no owner in what it moved aside puts it back', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const withFileLock = await fresh(t, 'release-ownerless', {
    rename: (async (from: string, to: string) => {
      if (to.endsWith('.done')) {
        rmSync(join(from, 'owner'))
      }
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  await withFileLock(lock, async () => {})
  assert.equal(existsSync(lock), true)
  assert.equal(existsSync(join(lock, 'owner')), false)
})

test('a holder whose lock was taken over leaves it alone on release, without moving it even for a moment', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const moved: string[] = []
  const withFileLock = await fresh(t, 'release-not-mine', {
    rename: (async (from: string, to: string) => {
      if (from === lock) moved.push(to)
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  await withFileLock(lock, async () => {
    rmSync(lock, { recursive: true })
    foreign(lock, { id: 'the new holder', beat: 0 })
  })
  assert.deepEqual(moved, [])
  assert.deepEqual(ownerOf(lock), { id: 'the new holder', beat: 0 })
})

test('a beat written just after the lock was taken over lands beside the new holder’s, never over it', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  let swapped = false
  const withFileLock = await fresh(t, 'late-beat', {
    writeFile: (async (...args: Parameters<typeof fs.writeFile>) => {
      // The holder has checked it still holds the lock, and is about to
      // write its beat: just then, another takes it over.
      const path = String(args[0])
      if (
        !swapped &&
        dirname(path) === lock &&
        basename(path).startsWith('beat.')
      ) {
        swapped = true
        rmSync(lock, { recursive: true })
        foreign(lock, { id: 'the new holder' })
        writeFileSync(join(lock, 'beat.the new holder'), '7')
      }
      return fs.writeFile(...args)
    }) as typeof fs.writeFile,
  })
  const lost = await withFileLock(
    lock,
    async (held) => {
      while (!swapped) await delay(5)
      await assert.rejects(held.check(), { name: 'LockLostError' })
      return held.signal.aborted
    },
    { lease: 30, poll: 5 },
  )
  assert.equal(lost, true)
  assert.deepEqual(ownerOf(lock), { id: 'the new holder' })
  assert.equal(readFileSync(join(lock, 'beat.the new holder'), 'utf8'), '7')
})

test('on Windows, a release held up for a moment by a waiter reading the lock still releases it', async (t) => {
  onWindows(t)
  const lock = join(directory(t), 'grant.lock')
  let refused = 0
  const withFileLock = await fresh(t, 'release-windows', {
    rename: (async (from: string, to: string) => {
      if (to.endsWith('.done') && refused++ < 2) throw failure('EPERM')
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  assert.equal(await withFileLock(lock, async () => 'rotated'), 'rotated')
  assert.equal(refused, 3)
  assert.equal(existsSync(lock), false)
})

test('a waiter that comes late to a lock another already took over moves nothing, not even the live lock made since', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'died' })
  const moves: Array<Promise<unknown>> = []
  let aside = ''
  const withFileLock = await fresh(t, 'late-waiter', {
    rename: (async (from: string, to: string) => {
      if (from === lock && to.endsWith('.gone') && moves.length === 0) {
        aside = to
        // Another waiter that watched the same dead lock took it over, to
        // the same name, and a third made a live lock in its place.
        await fs.rename(lock, to)
        foreign(lock, { id: 'live' })
        const late = fs.rename(from, to)
        moves.push(late.catch((error: NodeJS.ErrnoException) => error.code))
        return late
      }
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  await assert.rejects(
    withFileLock(lock, async () => {}, {
      lease: 150,
      wait: 250,
      poll: 5,
      clock: ticking(),
    }),
    /Waited 250 ms/,
  )
  assert.equal(moves.length, 1)
  assert.match(String(await moves[0]), /^(ENOTEMPTY|EEXIST|EPERM)$/)
  assert.deepEqual(ownerOf(lock), { id: 'live' })
  // What the other moved aside is the other's: left as it left it.
  assert.deepEqual(readdirSync(aside), ['owner'])
})

test('a lock taken over is left aside, dated, and what locks left a day ago is cleared', async (t) => {
  const dir = directory(t)
  const lock = join(dir, 'grant.lock')
  foreign(lock, { id: 'died' })
  const old = Date.now() / 1000 - 2 * 24 * 3600
  for (const name of ['a.gone', 'b.done', 'c.new', 'd.gone']) {
    mkdirSync(`${lock}.${name}`)
    writeFileSync(join(`${lock}.${name}`, 'owner'), '{}')
  }
  await Promise.all(
    ['a.gone', 'b.done', 'c.new'].map((name) =>
      fs.utimes(`${lock}.${name}`, old, old),
    ),
  )
  // Not a lock's, though named alike.
  for (const name of ['other.lock.x.gone', 'grant.lock.x.done.bak']) {
    mkdirSync(join(dir, name))
    await fs.utimes(join(dir, name), old, old)
  }
  const { withFileLock } = await import('../src/lib/fileLock.js')
  await withFileLock(lock, async () => {}, { lease: 60, poll: 5 })
  const left = readdirSync(dir).sort()
  const gone = left.filter((name) =>
    /^grant\.lock\.[0-9a-f]{32}\.gone$/.test(name),
  )
  assert.equal(gone.length, 1)
  assert.deepEqual(readdirSync(join(dir, gone[0])).sort(), ['gone', 'owner'])
  assert.deepEqual(
    left.filter((name) => !gone.includes(name)),
    ['grant.lock.d.gone', 'grant.lock.x.done.bak', 'other.lock.x.gone'],
  )
})

test('what a lock left exactly a day ago is kept; a moment older, it is cleared', async (t) => {
  const dir = directory(t)
  const lock = join(dir, 'grant.lock')
  foreign(lock, { id: 'died' })
  // Whole seconds, which every file system keeps exactly.
  const now = Math.floor(Date.now() / 2000) * 2000
  const { LEFTOVER, withFileLock } = await import('../src/lib/fileLock.js')
  // A day is a day: one left 23 hours ago is kept too.
  assert.equal(LEFTOVER, 24 * 3600 * 1000)
  for (const [name, age] of [
    ['day.gone', LEFTOVER],
    ['older.gone', LEFTOVER + 2000],
    ['hours.gone', 23 * 3600 * 1000],
  ] as const) {
    mkdirSync(`${lock}.${name}`)
    await fs.utimes(`${lock}.${name}`, (now - age) / 1000, (now - age) / 1000)
  }
  t.mock.method(Date, 'now', () => now)
  await withFileLock(lock, async () => {}, { lease: 60, poll: 5 })
  const left = readdirSync(dir)
  assert.ok(left.includes('grant.lock.day.gone'), String(left))
  assert.ok(left.includes('grant.lock.hours.gone'), String(left))
  assert.ok(!left.includes('grant.lock.older.gone'), String(left))
})

test('an owner that cannot be read now is an error, not a lost lock; on Windows a busy one is read again', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  let fail: string | undefined
  const withFileLock = await fresh(t, 'unreadable-owner', {
    readFile: (async (path: string, options: unknown) => {
      if (fail && String(path).endsWith('owner')) {
        const code = fail
        if (code === 'EBUSY') fail = undefined
        throw failure(code)
      }
      return fs.readFile(path, options as 'utf8')
    }) as typeof fs.readFile,
  })
  const seen = await withFileLock(
    lock,
    async (held) => {
      fail = 'EMFILE'
      const error = await held.check().catch((error: unknown) => error)
      fail = undefined
      return { error, aborted: held.signal.aborted }
    },
    { lease: 3000 },
  )
  assert.equal((seen.error as NodeJS.ErrnoException).code, 'EMFILE')
  assert.equal(seen.aborted, false)
  assert.equal(existsSync(lock), false)
  onWindows(t)
  const busy = await withFileLock(
    lock,
    async (held) => {
      fail = 'EBUSY'
      await held.check()
      return 'still held'
    },
    { lease: 3000 },
  )
  assert.equal(busy, 'still held')
  // A waiter that cannot read the lock it waits on says why.
  foreign(lock, { id: 'other' })
  fail = 'EIO'
  await assert.rejects(
    withFileLock(lock, async () => {}, { lease: 3000, wait: 100 }),
    { code: 'EIO' },
  )
})

test('a lock moved aside that cannot be read is put back; one that vanishes while being looked at is left', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'died' })
  const old = Date.now() / 1000 - 2 * 24 * 3600
  mkdirSync(`${lock}.x.done`)
  await fs.utimes(`${lock}.x.done`, old, old)
  let unreadable = true
  const withFileLock = await fresh(t, 'aside-unreadable', {
    readFile: (async (path: string, options: unknown) => {
      if (unreadable && /\.gone[\\/]owner$/.test(String(path))) {
        unreadable = false
        throw failure('EIO')
      }
      return fs.readFile(path, options as 'utf8')
    }) as typeof fs.readFile,
    stat: (async (path: string) => {
      // Cleared by another waiter just after it was listed.
      if (String(path).endsWith('.x.done')) {
        rmSync(path, { recursive: true })
        throw failure('ENOENT')
      }
      return fs.stat(path)
    }) as typeof fs.stat,
  })
  // Put back at first, then taken over at the next look.
  assert.equal(
    await withFileLock(lock, async () => 'taken', { lease: 60, poll: 5 }),
    'taken',
  )
  assert.equal(unreadable, false)
  assert.equal(existsSync(`${lock}.x.done`), false)
})

test('a release that cannot read what it moved aside puts it back', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  const withFileLock = await fresh(t, 'release-unreadable', {
    readFile: (async (path: string, options: unknown) => {
      if (/\.done[\\/]owner$/.test(String(path))) throw failure('EIO')
      return fs.readFile(path, options as 'utf8')
    }) as typeof fs.readFile,
  })
  await withFileLock(lock, async () => {}, { lease: 3000 })
  // Not known to be its own: left where it was, for a lease.
  assert.equal(existsSync(lock), true)
})

test('a process that exits while its release is moving the lock aside still lets it go', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  let moving!: () => void
  const moved = new Promise<void>((resolve) => (moving = resolve))
  // The release's move is under way and never finishes before the exit.
  t.mock.module('node:fs/promises', {
    namedExports: {
      ...fs,
      rename: async (from: string, to: string) => {
        if (from !== lock) return fs.rename(from, to)
        moving()
        return new Promise<void>(() => {})
      },
    },
  })
  const { withFileLock, releaseHeld }: typeof import('../src/lib/fileLock.js') =
    await import('../src/lib/fileLock.js?exit-while-releasing')
  void withFileLock(lock, async () => {})
  await moved
  // What the process does on its way out.
  releaseHeld()
  assert.equal(existsSync(lock), false)
})

test('a lock with no owner, moved aside and then unreadable, is put back, never removed unread', async (t) => {
  const lock = join(directory(t), 'grant.lock')
  mkdirSync(lock)
  writeFileSync(join(lock, 'owner'), 'not json')
  const withFileLock = await fresh(t, 'ownerless-unreadable', {
    readFile: (async (path: string, options: unknown) => {
      if (/\.gone[\\/]owner$/.test(String(path))) throw failure('EIO')
      return fs.readFile(path, options as 'utf8')
    }) as typeof fs.readFile,
  })
  await assert.rejects(
    withFileLock(lock, async () => {}, {
      lease: 40,
      wait: 80,
      poll: 5,
      clock: ticking(),
    }),
    /Waited 80 ms/,
  )
  assert.equal(readFileSync(join(lock, 'owner'), 'utf8'), 'not json')
})

test('a lock with no owner that another waiter clears just after this one moved it aside is no error', async (t) => {
  const dir = directory(t)
  const lock = join(dir, 'grant.lock')
  // Not empty, or it is simply renamed over.
  mkdirSync(lock)
  writeFileSync(join(lock, 'stray'), '')
  const withFileLock = await fresh(t, 'ownerless-cleared', {
    rm: (async (path: string, options: Parameters<typeof fs.rm>[1]) => {
      // Cleared first by one that took it for a day-old leftover.
      if (String(path).endsWith('.gone')) rmSync(path, { recursive: true })
      return fs.rm(path, options)
    }) as typeof fs.rm,
  })
  assert.equal(
    await withFileLock(lock, async () => 'taken', { lease: 60, poll: 5 }),
    'taken',
  )
  assert.deepEqual(readdirSync(dir), [])
})

test('on Windows, a waiter gives up on an owner file held open for a third of its lease', async (t) => {
  onWindows(t)
  const skip = skipping(t)
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'other' })
  let tries = 0
  const withFileLock = await fresh(t, 'waiter-busy-owner', {
    readFile: (async (path: string, options: unknown) => {
      if (String(path) === join(lock, 'owner')) {
        tries++
        // A sixth of the lease each time: given up on at the second.
        skip(100)
        throw failure('EBUSY')
      }
      return fs.readFile(path, options as 'utf8')
    }) as typeof fs.readFile,
  })
  await assert.rejects(
    withFileLock(lock, async () => {}, { lease: 600, poll: 5 }),
    { code: 'EBUSY' },
  )
  assert.ok(tries <= 2, `tried ${tries} times`)
})

test('on Windows, a lock moved aside whose owner stays held open for a third of a lease is put back', async (t) => {
  onWindows(t)
  const skip = skipping(t)
  const lock = join(directory(t), 'grant.lock')
  foreign(lock, { id: 'died' })
  let busy = 4
  let putBack = 0
  const withFileLock = await fresh(t, 'aside-busy-owner', {
    readFile: (async (path: string, options: unknown) => {
      if (/\.gone[\\/]owner$/.test(String(path)) && busy > 0) {
        busy--
        // A sixth of the lease each time: put back by the second.
        skip(25)
        throw failure('EBUSY')
      }
      return fs.readFile(path, options as 'utf8')
    }) as typeof fs.readFile,
    rename: (async (from: string, to: string) => {
      if (from.endsWith('.gone') && to === lock) putBack++
      return fs.rename(from, to)
    }) as typeof fs.rename,
  })
  assert.equal(
    await withFileLock(lock, async () => 'taken', {
      lease: 150,
      poll: 5,
      clock: ticking(),
    }),
    'taken',
  )
  assert.ok(putBack >= 2, `put back ${putBack} times`)
})

test('on Windows, a beat held open for a third of the lease is given up on until the next', async (t) => {
  onWindows(t)
  const skip = skipping(t)
  const lock = join(directory(t), 'grant.lock')
  // Each renewal reads the owner file, then tries its beat: how many times
  // each renewal tried.
  const tries: number[] = []
  const withFileLock = await fresh(t, 'beat-busy', {
    readFile: (async (path: string, options: unknown) => {
      if (String(path) === join(lock, 'owner')) tries.push(0)
      return fs.readFile(path, options as 'utf8')
    }) as typeof fs.readFile,
    writeFile: (async (...args: Parameters<typeof fs.writeFile>) => {
      const path = String(args[0])
      if (dirname(path) === lock && basename(path).startsWith('beat.')) {
        tries[tries.length - 1]++
        // A sixth of the lease each time: given up on at the second.
        skip(100)
        throw failure('EBUSY')
      }
      return fs.writeFile(...args)
    }) as typeof fs.writeFile,
  })
  await withFileLock(
    lock,
    async () => {
      // Until the second renewal.
      while (tries.length < 2) await delay(5)
    },
    { lease: 600 },
  )
  assert.ok(tries[0] >= 1 && tries[0] <= 2, `tried ${tries}`)
})

test('on Windows, a holder’s check gives up on an owner file held open for a third of its lease', async (t) => {
  onWindows(t)
  const skip = skipping(t)
  const lock = join(directory(t), 'grant.lock')
  let busy = false
  let tries = 0
  const withFileLock = await fresh(t, 'check-busy-owner', {
    readFile: (async (path: string, options: unknown) => {
      if (busy && String(path) === join(lock, 'owner')) {
        tries++
        // A sixth of the lease each time: given up on at the second.
        skip(10000)
        throw failure('EBUSY')
      }
      return fs.readFile(path, options as 'utf8')
    }) as typeof fs.readFile,
  })
  // A lease of a minute: no renewal falls due meanwhile.
  const error = await withFileLock(
    lock,
    async (held) => {
      busy = true
      const error = await held.check().catch((error: unknown) => error)
      busy = false
      return error
    },
    { lease: 60000 },
  )
  assert.equal((error as NodeJS.ErrnoException).code, 'EBUSY')
  assert.ok(tries <= 2, `tried ${tries} times`)
})
