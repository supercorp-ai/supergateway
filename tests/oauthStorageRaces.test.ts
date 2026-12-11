import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OAuthRecord } from '../src/lib/oauthStorage.js'

// FileOAuthStorage when the file system fails it, or another writer races
// it: node:fs/promises is replaced for one import of the module each (a
// file of its own, as module mocks need Node 22.3+).

const directory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'oauth-storage-race-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'oauth')
}

const grant: OAuthRecord = {
  kind: 'grant',
  key: { principal: 'local', issuer: 'https://as.example' },
}
const tokens = { access_token: 'a1', refresh_token: 'r1' }
const rotated = { access_token: 'a2', refresh_token: 'r2' }

const failure = (code: string) =>
  Object.assign(new Error(`refused: ${code}`), { code })

const onWindows = (t: TestContext) => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32' })
  t.after(() => Object.defineProperty(process, 'platform', platform))
}

const storageWith = async (
  t: TestContext,
  name: string,
  overrides: Partial<typeof fs>,
) => {
  t.mock.module('node:fs/promises', {
    namedExports: { ...fs, ...overrides },
  })
  return (await import(
    `../src/lib/oauthStorage.js?${name}`
  )) as typeof import('../src/lib/oauthStorage.js')
}

// The name every file of the record in `dir` starts with.
const baseIn = (dir: string) =>
  join(
    dir,
    readdirSync(dir)
      .find((one) => /\.json$/.test(one))!
      .replace(/\.\d+\.json$/, ''),
  )

test('rotated tokens that cannot be put in place are kept, read in its place, and cleared by the next save', async (t) => {
  let refuse = false
  const { FileOAuthStorage } = await storageWith(t, 'unsaved', {
    link: (async (from: string, to: string) => {
      if (refuse) throw failure('EXDEV')
      return fs.link(from, to)
    }) as typeof fs.link,
  })
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  refuse = true
  await assert.rejects(storage.write(grant, rotated, 1), (error: Error) => {
    assert.equal(error.name, 'OAuthStorageError')
    assert.match(error.message, /the new one is kept in .*\.2\.unsaved$/)
    assert.equal((error.cause as NodeJS.ErrnoException).code, 'EXDEV')
    return true
  })
  // Neither the rotated token nor its generation is lost.
  assert.deepEqual(await storage.read(grant), { value: rotated, generation: 2 })
  refuse = false
  assert.equal(await storage.write(grant, tokens, 2), 3)
  assert.ok(!readdirSync(storage.dir).some((one) => one.endsWith('.unsaved')))
  assert.deepEqual(await storage.read(grant), { value: tokens, generation: 3 })
})

test('when even keeping them fails, the caller is told they are lost, and nothing is left', async (t) => {
  const { FileOAuthStorage } = await storageWith(t, 'unsaved-too', {
    link: (async () => {
      throw failure('EXDEV')
    }) as typeof fs.link,
    rename: (async () => {
      throw failure('EROFS')
    }) as typeof fs.rename,
  })
  const storage = new FileOAuthStorage(directory(t))
  await assert.rejects(storage.write(grant, tokens, 0), (error: Error) => {
    assert.equal((error.cause as NodeJS.ErrnoException).code, 'EXDEV')
    assert.equal(
      error.message,
      'Could not save the grant record, nor keep the new one aside: it is lost',
    )
    return true
  })
  assert.deepEqual(readdirSync(storage.dir), [])
})

test('on Windows, a record held open for a moment is saved and read once it is free', async (t) => {
  onWindows(t)
  let links = 0
  let reads = 0
  const { FileOAuthStorage } = await storageWith(t, 'windows-busy', {
    link: (async (from: string, to: string) => {
      if (links++ < 2) throw failure('EPERM')
      return fs.link(from, to)
    }) as typeof fs.link,
    readFile: (async (...args: Parameters<typeof fs.readFile>) => {
      if (String(args[0]).endsWith('.json') && reads++ === 1)
        throw failure('EBUSY')
      return fs.readFile(...args)
    }) as typeof fs.readFile,
  })
  const storage = new FileOAuthStorage(directory(t))
  assert.equal(await storage.write(grant, tokens, 0), 1)
  assert.equal(links, 3)
  assert.deepEqual(await storage.read(grant), { value: tokens, generation: 1 })
})

test('on Windows, the directory is never opened to sync it', async (t) => {
  onWindows(t)
  const opened: string[] = []
  const { FileOAuthStorage } = await storageWith(t, 'windows-no-sync', {
    open: (async (...args: Parameters<typeof fs.open>) => {
      opened.push(String(args[0]))
      return fs.open(...args)
    }) as typeof fs.open,
  })
  const storage = new FileOAuthStorage(directory(t))
  assert.equal(await storage.write(grant, tokens, 0), 1)
  assert.ok(opened.length > 0)
  assert.ok(!opened.includes(storage.dir), String(opened))
})

test('on Windows, one held open for longer than allowed is kept beside it', async (t) => {
  onWindows(t)
  const { FileOAuthStorage } = await storageWith(t, 'windows-held', {
    link: (async () => {
      throw failure('EBUSY')
    }) as typeof fs.link,
  })
  const storage = new FileOAuthStorage(directory(t), { busyFor: 60 })
  await assert.rejects(
    storage.write(grant, tokens, 0),
    /kept in .*\.1\.unsaved/,
  )
  assert.deepEqual(await storage.read(grant), { value: tokens, generation: 1 })
})

// Runs `meanwhile` once, as the writer opens its file for generation `at`.
const pausedAt = async (
  t: TestContext,
  name: string,
  at: number,
  meanwhile: (
    modules: typeof import('../src/lib/oauthStorage.js'),
  ) => Promise<void>,
) => {
  let paused = false
  const modules = await storageWith(t, name, {
    open: (async (...args: Parameters<typeof fs.open>) => {
      if (
        !paused &&
        String(args[0]).includes(`.${at}.`) &&
        String(args[0]).endsWith('.tmp')
      ) {
        paused = true
        await meanwhile(modules)
      }
      return fs.open(...args)
    }) as typeof fs.open,
  })
  return modules
}

test('a writer that slept while others wrote finds the record moved on, even with its generation cleared', async (t) => {
  const dir = directory(t)
  const { FileOAuthStorage } = await pausedAt(
    t,
    'slept',
    2,
    async ({ FileOAuthStorage }) => {
      // Meanwhile another writer saved generations 2 to 5, clearing the older
      // ones behind it, generation 2 among them.
      const other = new FileOAuthStorage(dir)
      for (let generation = 1; generation < 5; generation++)
        await other.write(grant, { generation }, generation)
    },
  )
  const storage = new FileOAuthStorage(dir)
  await storage.write(grant, tokens, 0)
  await assert.rejects(storage.write(grant, rotated, 1), {
    name: 'OAuthConflictError',
  })
  assert.deepEqual(await storage.read(grant), {
    value: { generation: 4 },
    generation: 5,
  })
  // What it put in place, long after its generation was cleared, is gone:
  // the generations left run up to the newest.
  assert.deepEqual(
    readdirSync(dir).map((one) => one.split('.').slice(1).join('.')),
    ['5.json'],
  )
})

test('a writer that loses its generation to another removes what it wrote', async (t) => {
  const dir = directory(t)
  const { FileOAuthStorage } = await pausedAt(
    t,
    'lost',
    2,
    ({ FileOAuthStorage }) =>
      new FileOAuthStorage(dir).write(grant, { other: true }, 1).then(() => {}),
  )
  const storage = new FileOAuthStorage(dir)
  await storage.write(grant, tokens, 0)
  await assert.rejects(storage.write(grant, rotated, 1), {
    name: 'OAuthConflictError',
  })
  assert.deepEqual(await storage.read(grant), {
    value: { other: true },
    generation: 2,
  })
  assert.deepEqual(
    readdirSync(dir).map((one) => one.split('.').slice(1).join('.')),
    ['2.json'],
  )
})

test('a writer whose file was cleared before it could put it in place lost too', async (t) => {
  const { FileOAuthStorage } = await storageWith(t, 'cleared', {
    link: (async () => {
      throw failure('ENOENT')
    }) as typeof fs.link,
  })
  const storage = new FileOAuthStorage(directory(t))
  await assert.rejects(storage.write(grant, tokens, 0), {
    name: 'OAuthConflictError',
  })
  assert.deepEqual(readdirSync(storage.dir), [])
})

test('a write that fails before it is put in place is that error', async (t) => {
  const { FileOAuthStorage } = await storageWith(t, 'open-fails', {
    open: (async () => {
      throw failure('ENOSPC')
    }) as typeof fs.open,
  })
  await assert.rejects(
    new FileOAuthStorage(directory(t)).write(grant, tokens, 0),
    { code: 'ENOSPC' },
  )
})

test('once a write is in place, failing to clear what it superseded does not fail it', async (t) => {
  let refuse = false
  const { FileOAuthStorage } = await storageWith(t, 'clear-fails', {
    rm: (async (...args: Parameters<typeof fs.rm>) => {
      if (refuse) throw failure('EPERM')
      return fs.rm(...args)
    }) as typeof fs.rm,
  })
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  refuse = true
  assert.equal(await storage.write(grant, rotated, 1), 2)
  assert.deepEqual(await storage.read(grant), { value: rotated, generation: 2 })
  // The next write clears all it supersedes, the oldest first. (The
  // temporary file the refused clearing left goes with the hourly sweep.)
  refuse = false
  assert.equal(await storage.write(grant, tokens, 2), 3)
  assert.deepEqual(
    readdirSync(storage.dir)
      .filter((one) => !one.endsWith('.tmp'))
      .map((one) => one.split('.').slice(1).join('.')),
    ['3.json'],
  )
})

test('a file that cannot be looked at, as a write checks it followed the newest, is taken as there: the write in place stands', async (t) => {
  onWindows(t)
  let refuse = false
  let looks = 0
  const { FileOAuthStorage } = await storageWith(t, 'lstat-fails', {
    lstat: (async (...args: Parameters<typeof fs.lstat>) => {
      if (refuse) {
        looks++
        throw failure('EPERM')
      }
      return fs.lstat(...args)
    }) as typeof fs.lstat,
  })
  const storage = new FileOAuthStorage(directory(t), { busyFor: 50 })
  await storage.write(grant, tokens, 0)
  refuse = true
  assert.equal(await storage.write(grant, rotated, 1), 2)
  // Looked at again while it might be let go, then taken as there.
  assert.ok(looks > 2, String(looks))
  refuse = false
  assert.deepEqual(await storage.read(grant), { value: rotated, generation: 2 })
  // A file that is not there is not, whatever else is.
  assert.equal(
    await new FileOAuthStorage(storage.dir).read({
      ...grant,
      key: { ...grant.key, principal: 'other' },
    }),
    undefined,
  )
})

test('a superseded generation that cannot be cleared stops the clearing there: the generations left are one run, and a reader by name finds the newest', async (t) => {
  let stuck = ''
  const { FileOAuthStorage } = await storageWith(t, 'clear-stuck', {
    rm: (async (...args: Parameters<typeof fs.rm>) => {
      if (stuck && String(args[0]).endsWith(stuck)) throw failure('EPERM')
      return fs.rm(...args)
    }) as typeof fs.rm,
  })
  const dir = directory(t)
  const writer = new FileOAuthStorage(dir)
  const reader = new FileOAuthStorage(dir)
  await writer.write(grant, tokens, 0)
  // The reader remembers generation 1.
  assert.equal((await reader.read(grant))!.generation, 1)
  stuck = '.1.json'
  await writer.write(grant, rotated, 1)
  await writer.write(grant, { access_token: 'a3' }, 2)
  const generations = () =>
    readdirSync(dir)
      .filter((one) => /\.json$/.test(one))
      .map((one) => Number(one.split('.')[1]))
      .sort()
  assert.deepEqual(generations(), [1, 2, 3])
  assert.deepEqual(await reader.read(grant), {
    value: { access_token: 'a3' },
    generation: 3,
  })
  // Its write follows the newest; once the file can go, the next clears all.
  stuck = ''
  assert.equal(await reader.write(grant, tokens, 3), 4)
  assert.deepEqual(generations(), [4])
})

test('a generation cleared between listing and reading it is read again from the newer one', async (t) => {
  let race = false
  const dir = directory(t)
  const modules = await storageWith(t, 'cleared-while-read', {
    readFile: (async (...args: Parameters<typeof fs.readFile>) => {
      if (race && String(args[0]).endsWith('.1.json')) {
        race = false
        await new modules.FileOAuthStorage(dir).write(grant, rotated, 1)
      }
      return fs.readFile(...args)
    }) as typeof fs.readFile,
  })
  const storage = new modules.FileOAuthStorage(dir)
  await storage.write(grant, tokens, 0)
  race = true
  assert.deepEqual(await storage.read(grant), { value: rotated, generation: 2 })
})

test('a kept copy listed but never found is passed over', async (t) => {
  let phantom = ''
  const { FileOAuthStorage } = await storageWith(t, 'phantom', {
    readdir: (async (...args: Parameters<typeof fs.readdir>) => {
      const names = (await fs.readdir(...args)) as string[]
      return phantom ? [...names, phantom] : names
    }) as typeof fs.readdir,
  })
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  phantom = `${baseIn(storage.dir).slice(storage.dir.length + 1)}.9.unsaved`
  // Read by a process that has not written it: the directory is listed.
  const reader = new FileOAuthStorage(storage.dir)
  assert.deepEqual(await reader.read(grant), { value: tokens, generation: 1 })
})

test('a record is on disk before it is put in place, and its name is on disk before the save returns', async (t) => {
  if (process.platform === 'win32') return
  const synced: string[] = []
  // And every file opened for it closed again, the directory too.
  const unclosed = new Set<string>()
  const { FileOAuthStorage } = await storageWith(t, 'synced', {
    open: (async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args)
      const sync = handle.sync.bind(handle)
      handle.sync = async () => {
        synced.push(String(args[0]).endsWith('.tmp') ? 'record' : 'directory')
        return sync()
      }
      unclosed.add(String(args[0]))
      const close = handle.close.bind(handle)
      handle.close = async () => {
        unclosed.delete(String(args[0]))
        return close()
      }
      return handle
    }) as typeof fs.open,
    link: (async (from: string, to: string) => {
      synced.push('linked')
      return fs.link(from, to)
    }) as typeof fs.link,
  })
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  assert.deepEqual(synced, ['record', 'linked', 'directory'])
  assert.deepEqual([...unclosed], [])
})

test('at one generation, the record put in place wins in whatever order the directory lists them', async (t) => {
  const { FileOAuthStorage } = await storageWith(t, 'listed-backwards', {
    readdir: (async (...args: Parameters<typeof fs.readdir>) =>
      ((await fs.readdir(...args)) as string[]).reverse()) as typeof fs.readdir,
  })
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  await storage.write(grant, rotated, 1)
  const base = baseIn(storage.dir)
  writeFileSync(
    `${base}.2.unsaved`,
    readFileSync(`${base}.2.json`, 'utf8').replace('"a2"', '"stale"'),
  )
  // Read by a process that has not written it: the directory is listed.
  const reader = new FileOAuthStorage(storage.dir)
  assert.deepEqual(await reader.read(grant), { value: rotated, generation: 2 })
})

test('on a file system without links, each generation is created whole by one writer only', async (t) => {
  let code = ''
  let links = 0
  const { FileOAuthStorage, OAuthConflictError } = await storageWith(
    t,
    'no-links',
    {
      link: (async () => {
        links++
        throw failure(code)
      }) as typeof fs.link,
    },
  )
  // EPERM says so only off Windows, where it is a file held open (the test
  // after this one); the store is not run as another system here, since it
  // syncs folders only where that can be done.
  const codes = ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']
  if (process.platform !== 'win32') codes.push('EPERM')
  for (code of codes) {
    links = 0
    const storage = new FileOAuthStorage(directory(t))
    assert.equal(await storage.write(grant, tokens, 0), 1)
    assert.equal(await storage.write(grant, rotated, 1), 2)
    // Found out once, then never tried again.
    assert.equal(links, 1)
    assert.deepEqual(await storage.read(grant), {
      value: rotated,
      generation: 2,
    })
    assert.deepEqual(readdirSync(storage.dir), [
      `${baseIn(storage.dir).slice(storage.dir.length + 1)}.2.json`,
    ])
    // Two writers of one generation: one wins.
    const both = await Promise.allSettled([
      storage.write(grant, tokens, 2),
      new FileOAuthStorage(storage.dir).write(grant, tokens, 2),
    ])
    assert.equal(both.filter((one) => one.status === 'fulfilled').length, 1)
    const lost = both.find((one) => one.status === 'rejected')!
    assert.ok(
      (lost as PromiseRejectedResult).reason instanceof OAuthConflictError,
    )
  }
})

test('on Windows, a link refused for permission is a busy file, not a file system without links', async (t) => {
  onWindows(t)
  const { FileOAuthStorage } = await storageWith(t, 'windows-eperm', {
    link: (async () => {
      throw failure('EPERM')
    }) as typeof fs.link,
  })
  const storage = new FileOAuthStorage(directory(t), { busyFor: 30 })
  await assert.rejects(storage.write(grant, tokens, 0), {
    name: 'OAuthStorageError',
    message: /kept in .*\.1\.unsaved$/,
  })
})

test('a generation that cannot be created where links are missing is an error, and loses to one already there', async (t) => {
  let fail = 'ENOSPC'
  const { FileOAuthStorage, OAuthConflictError } = await storageWith(
    t,
    'no-links-create',
    {
      link: (async () => {
        throw failure('ENOTSUP')
      }) as typeof fs.link,
      open: (async (...args: Parameters<typeof fs.open>) => {
        if (String(args[0]).endsWith('.json') && fail) throw failure(fail)
        return fs.open(...args)
      }) as typeof fs.open,
    },
  )
  const storage = new FileOAuthStorage(directory(t))
  await assert.rejects(storage.write(grant, tokens, 0), (error: Error) => {
    assert.equal(error.name, 'OAuthStorageError')
    assert.equal(error.message, 'Could not save the grant record')
    assert.equal((error.cause as NodeJS.ErrnoException).code, 'ENOSPC')
    return true
  })
  fail = 'EEXIST'
  await assert.rejects(storage.write(grant, tokens, 0), OAuthConflictError)
})

test('a newest generation half written, or left so, is waited on, then passed over at its number', async (t) => {
  const { FileOAuthStorage } = await import('../src/lib/oauthStorage.js')
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  const base = baseIn(storage.dir)
  // Kept back from being cleared as superseded, as a writer killed part way
  // through writing the next would leave it.
  writeFileSync(`${base}.2.json`, '{"format":1,"gener')
  // Finished while a reader waits: read whole.
  setTimeout(
    () =>
      writeFileSync(
        `${base}.2.json`,
        JSON.stringify({
          format: 1,
          encryption: 'none',
          kind: 'grant',
          key: grant.key,
          generation: 2,
          value: rotated,
        }),
      ),
    60,
  )
  assert.deepEqual(await storage.read(grant), { value: rotated, generation: 2 })
  // Never finished: the one before, at the newer number, found in the one
  // look at the directory.
  writeFileSync(`${base}.3.json`, '')
  const all = storage['all'].bind(storage)
  let listed = 0
  storage['all'] = () => (listed++, all())
  assert.deepEqual(await storage.read(grant), { value: rotated, generation: 3 })
  assert.equal(listed, 1)
  assert.equal(await storage.write(grant, tokens, 3), 4)
  assert.deepEqual(await storage.read(grant), { value: tokens, generation: 4 })
})

test('removing what is not there writes nothing; a removal is forgotten a day on', async (t) => {
  const { FileOAuthStorage } = await import('../src/lib/oauthStorage.js')
  const storage = new FileOAuthStorage(directory(t))
  await storage.remove(grant, 0)
  assert.deepEqual(readdirSync(storage.dir), [])
  const pending = (state: string): OAuthRecord => ({
    kind: 'pending',
    key: { state },
  })
  for (const state of ['old', 'new']) {
    await storage.write(pending(state), { state }, 0)
    await storage.remove(pending(state), 1)
    // Removed already: nothing more to do.
    await storage.remove(pending(state), 0)
  }
  await storage.write(grant, tokens, 0)
  const files = readdirSync(storage.dir)
  assert.equal(files.length, 3)
  const day = Date.now() / 1000 - 25 * 3600
  for (const name of files) utimesSync(join(storage.dir, name), day, day)
  const recent = files.find(
    (name) =>
      JSON.parse(readFileSync(join(storage.dir, name), 'utf8')).key.state ===
      'new',
  )!
  utimesSync(join(storage.dir, recent), Date.now() / 1000, Date.now() / 1000)
  // Unreadable, and old: left alone.
  writeFileSync(join(storage.dir, `pending-${'0'.repeat(32)}.1.json`), 'x')
  utimesSync(join(storage.dir, `pending-${'0'.repeat(32)}.1.json`), day, day)
  // A minute on, removals are looked for again.
  storage['forgotAt'] -= 60_000
  storage['sweptAt'] -= 3600_000
  await storage.write(pending('next'), {}, 0)
  await storage.remove(pending('next'), 1)
  const left = readdirSync(storage.dir)
  // The old removal is forgotten; the grant, the recent removal, the
  // unreadable file and this removal stay.
  assert.equal(left.length, 4)
  assert.ok(left.includes(recent))
  assert.equal(await storage.read(pending('old')), undefined)
  assert.equal(await storage.write(pending('old'), {}, 0), 1)
  assert.deepEqual(await storage.read(grant), { value: tokens, generation: 1 })
})

test('forgetting removals leaves a link planted among the records alone', async (t) => {
  if (process.platform === 'win32') return
  const { FileOAuthStorage } = await import('../src/lib/oauthStorage.js')
  const storage = new FileOAuthStorage(directory(t))
  const pending: OAuthRecord = { kind: 'pending', key: { state: 's' } }
  await storage.write(pending, {}, 0)
  await storage.remove(pending, 1)
  const [removal] = readdirSync(storage.dir)
  const day = Date.now() / 1000 - 25 * 3600
  utimesSync(join(storage.dir, removal), day, day)
  const planted = `pending-${'1'.repeat(32)}.1.json`
  symlinkSync(join(storage.dir, removal), join(storage.dir, planted))
  storage['forgotAt'] -= 60_000
  storage['sweptAt'] -= 3600_000
  await storage.write({ kind: 'pending', key: { state: 't' } }, {}, 0)
  await storage.remove({ kind: 'pending', key: { state: 't' } }, 1)
  const left = readdirSync(storage.dir)
  assert.ok(left.includes(planted))
  assert.ok(!left.includes(removal))
})

test('conflict retries double their delay up to the cap before jitter', async (t) => {
  const delays: number[] = []
  t.mock.module('node:timers/promises', {
    namedExports: {
      ...(await import('node:timers/promises')),
      setTimeout: async (ms: number) => {
        delays.push(ms)
      },
    },
  })
  const { racing, OAuthConflictError } = await storageWith(t, 'backoff', {})
  t.mock.method(Math, 'random', () => 0)
  await assert.rejects(
    racing(async () => {
      throw new OAuthConflictError(grant, 0)
    }),
    OAuthConflictError,
  )
  assert.deepEqual(delays, [5, 10, 20, 40, 80, 100, 100])
})

test(
  'an owner-only directory needs no change of permissions',
  { skip: !process.getuid },
  async (t) => {
    const { FileOAuthStorage } = await storageWith(t, 'owner-only', {
      chmod: async () => {
        assert.fail('unexpected chmod')
      },
    })
    await new FileOAuthStorage(directory(t)).write(grant, tokens, 0)
  },
)
