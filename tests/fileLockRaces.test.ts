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
  const withFileLock = await fresh(t, 'late-waiter', {
    rename: (async (from: string, to: string) => {
      if (from === lock && to.endsWith('.gone') && moves.length === 0) {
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
  mkdirSync(join(dir, 'other.lock.x.gone'))
  await fs.utimes(join(dir, 'other.lock.x.gone'), old, old)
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
    ['grant.lock.d.gone', 'other.lock.x.gone'],
  )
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
