import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  ABSENT_FOR,
  defaultOAuthDir,
  KNOWN_MOST,
  REMOVAL_MOST,
  FileOAuthStorage,
  OAuthConflictError,
  OAuthStorageError,
  RACES,
  racing,
  recordId,
  oauthDirOf,
  type OAuthRecord,
} from '../src/lib/oauthStorage.js'

// FileOAuthStorage: OAuth records kept in files only their user can read,
// one per generation, put in place whole, fenced by generation, and found again only by exactly the
// record that wrote them. Anything wrong with a record is an error, never
// "no record": that would send the user to sign in again over a grant that
// may still be good.

const posix = process.platform !== 'win32'

const directory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'oauth-storage-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'oauth')
}

const grant: OAuthRecord = {
  kind: 'grant',
  key: {
    principal: 'local',
    upstream: 'kling',
    issuer: 'https://kling.ai/auth',
    resource: 'https://kling.ai/mcp/plugin',
  },
}
const tokens = { access_token: 'a1', refresh_token: 'r1', expires_in: 3600 }

// The newest written generation's file, and the name every file of the
// record starts with.
const recordFile = (dir: string) =>
  join(
    dir,
    readdirSync(dir)
      .filter((one) => /^grant-[0-9a-f]{32}\.\d+\.json$/.test(one))
      .sort((a, b) => Number(b.split('.')[1]) - Number(a.split('.')[1]))[0],
  )
const baseOf = (dir: string) => recordFile(dir).replace(/\.\d+\.json$/, '')
// The record's file, rewritten by hand.
const tamper = (dir: string, change: (stored: any) => unknown) => {
  const file = recordFile(dir)
  writeFileSync(
    file,
    JSON.stringify(change(JSON.parse(readFileSync(file, 'utf8')))),
  )
}

test('tokens live in the user’s own config directory unless told otherwise', () => {
  const ending = join('supergateway', 'oauth')
  assert.equal(
    defaultOAuthDir({}, 'linux', '/home/ann'),
    join('/home/ann', '.config', ending),
  )
  assert.equal(
    defaultOAuthDir({ XDG_CONFIG_HOME: '/xdg' }, 'darwin', '/home/ann'),
    join('/xdg', ending),
  )
  const windows = defaultOAuthDir({}, 'win32', 'C:\\Users\\ann')
  assert.ok(windows.startsWith('C:\\Users\\ann'), windows)
  assert.ok(windows.includes('AppData') && windows.includes('Roaming'))
  assert.ok(windows.endsWith(ending), windows)
  assert.equal(
    defaultOAuthDir({ APPDATA: 'D:\\Roaming' }, 'win32', 'C:\\Users\\ann'),
    join('D:\\Roaming', ending),
  )
  // With nothing said, this process's own environment and home.
  assert.match(defaultOAuthDir(), /supergateway[\\/]oauth$/)
})

test('the token directory is the one configured, else SUPERGATEWAY_OAUTH_DIR, else the default; never SUPERGATEWAY_TOKEN_DIR', (t) => {
  const was = {
    SUPERGATEWAY_OAUTH_DIR: process.env.SUPERGATEWAY_OAUTH_DIR,
    SUPERGATEWAY_TOKEN_DIR: process.env.SUPERGATEWAY_TOKEN_DIR,
  }
  t.after(() => {
    for (const [name, value] of Object.entries(was))
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
  })
  // The old name: an unknown variable, read by nothing.
  process.env.SUPERGATEWAY_TOKEN_DIR = '/old-name'
  process.env.SUPERGATEWAY_OAUTH_DIR = '/from-env'
  assert.equal(oauthDirOf('/configured'), '/configured')
  assert.equal(oauthDirOf(undefined), '/from-env')
  delete process.env.SUPERGATEWAY_OAUTH_DIR
  assert.equal(oauthDirOf(undefined), defaultOAuthDir())
})

test('each write is the next generation, read back by the same record in any field order', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  assert.equal(await storage.read(grant), undefined)
  assert.equal(await storage.write(grant, tokens, 0), 1)
  const reordered: OAuthRecord = {
    kind: 'grant',
    key: Object.fromEntries(Object.entries(grant.key).reverse()),
  }
  assert.deepEqual(await storage.read(reordered), {
    value: tokens,
    generation: 1,
  })
  const rotated = { ...tokens, refresh_token: 'r2' }
  assert.equal(await storage.write(grant, rotated, 1), 2)
  assert.deepEqual(await storage.read(grant), { value: rotated, generation: 2 })
})

test('a write over a generation it did not read is refused, and changes nothing', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  for (const stale of [0, 2, 5])
    await assert.rejects(
      storage.write(grant, { stale }, stale),
      OAuthConflictError,
    )
  assert.deepEqual(await storage.read(grant), { value: tokens, generation: 1 })
})

test('of two writers of one generation, exactly one wins', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  const writes = await Promise.allSettled(
    ['a', 'b', 'c'].map((who) => storage.write(grant, { who }, 1)),
  )
  const won = writes.filter((one) => one.status === 'fulfilled')
  assert.equal(won.length, 1)
  for (const one of writes)
    if (one.status === 'rejected')
      assert.equal(one.reason.name, 'OAuthConflictError')
  assert.equal((await storage.read(grant))?.generation, 2)
})

test('a writer killed part way leaves nothing in the next one’s way', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  // Killed after writing generation 2's file, before putting it in place.
  const killed = `${baseOf(storage.dir)}.2.${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.tmp`
  writeFileSync(killed, '{"half')
  // Never put in place, it is no generation: another process reads the
  // record as it was.
  assert.deepEqual(await new FileOAuthStorage(storage.dir).read(grant), {
    value: tokens,
    generation: 1,
  })
  assert.equal(await storage.write(grant, { next: 1 }, 1), 2)
  assert.equal(await storage.write(grant, { next: 2 }, 2), 3)
  const own = `${baseOf(storage.dir).slice(storage.dir.length + 1)}.3.json`
  const name = killed.slice(storage.dir.length + 1)
  assert.deepEqual(readdirSync(storage.dir).sort(), [name, own].sort())
  // Cleared by the look at every file, once no write could still be making
  // it; one being made now is left alone.
  const writing = killed.replace(/\.2\./, '.4.')
  writeFileSync(writing, '{"half')
  const hours = Date.now() / 1000 - 2 * 3600
  utimesSync(killed, hours, hours)
  const other: OAuthRecord = { kind: 'pending', key: { state: 's' } }
  await storage.write(other, {}, 0)
  await storage.remove(other, 1)
  const left = readdirSync(storage.dir)
  assert.ok(!left.includes(name))
  assert.ok(left.includes(own))
  assert.ok(left.includes(writing.slice(storage.dir.length + 1)))
})

test('another user, upstream, resource or kind is another record', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  for (const other of [
    { ...grant, key: { ...grant.key, principal: 'bob' } },
    { ...grant, key: { ...grant.key, upstream: 'kling-2' } },
    { ...grant, key: { ...grant.key, resource: 'https://kling.ai/other' } },
    { ...grant, key: { ...grant.key, extra: '' } },
    { kind: 'client', key: grant.key } as OAuthRecord,
  ])
    assert.equal(await storage.read(other), undefined, JSON.stringify(other))
})

test('a key field that is not a string is refused, not quietly dropped', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  const loose = { kind: 'grant', key: { principal: undefined } } as any
  await assert.rejects(storage.write(loose, tokens, 0), TypeError)
  await assert.rejects(storage.read(loose), {
    name: 'TypeError',
    message: 'Every field of an OAuth record key is a string',
  })
})

test('files are readable by their user only, and named for nothing in them', async (t) => {
  const dir = directory(t)
  const storage = new FileOAuthStorage(dir)
  await storage.write(grant, tokens, 0)
  const names = readdirSync(dir)
  assert.equal(names.length, 1)
  assert.match(names[0], /^grant-[0-9a-f]{32}\.1\.json$/)
  // Named by the record's identity, which any store can compute alike.
  assert.equal(names[0], `grant-${recordId(grant).slice(0, 32)}.1.json`)
  assert.ok(!readdirSync(dir).some((one) => one.includes('kling')))
  if (posix) {
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.equal(statSync(join(dir, names[0])).mode & 0o777, 0o600)
  }
})

test('older generations are cleared once a newer one is in place', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  for (let generation = 0; generation < 6; generation++)
    await storage.write(grant, { generation }, generation)
  assert.deepEqual(
    readdirSync(storage.dir).map((one) => one.split('.').slice(1).join('.')),
    ['6.json'],
  )
})

test('the same directory named another way is the same store', async (t) => {
  const dir = directory(t)
  await new FileOAuthStorage(dir).write(grant, tokens, 0)
  for (const other of [`${dir}/`, join(dir, '.'), join(dir, '..', 'oauth')]) {
    const storage = new FileOAuthStorage(other)
    assert.equal(storage.dir, dir)
    assert.deepEqual(await storage.read(grant), {
      value: tokens,
      generation: 1,
    })
  }
  // With a copy kept from a failed save, found through any of them.
  const rotated = { ...tokens, refresh_token: 'r2' }
  writeFileSync(
    `${baseOf(dir)}.2.unsaved`,
    readFileSync(recordFile(dir), 'utf8')
      .replace('"generation":1', '"generation":2')
      .replace('"r1"', '"r2"'),
  )
  assert.deepEqual(await new FileOAuthStorage(`${dir}/`).read(grant), {
    value: rotated,
    generation: 2,
  })
})

test('a record’s identity is its kind and key fields, in any order', () => {
  const reordered: OAuthRecord = {
    kind: 'grant',
    key: Object.fromEntries(Object.entries(grant.key).reverse()),
  }
  assert.match(recordId(grant), /^[0-9a-f]{64}$/)
  // The same in every version: it names the record's files.
  assert.equal(
    recordId(grant),
    'e0953814f25a764e0c0471a5b4ded8ffcc7490847c806889048e78c01b59ec25',
  )
  assert.equal(recordId(reordered), recordId(grant))
  assert.notEqual(recordId({ ...grant, kind: 'client' }), recordId(grant))
  assert.notEqual(
    recordId({ ...grant, key: { ...grant.key, principal: 'other' } }),
    recordId(grant),
  )
})

test('a record that is there but wrong is an error, never “no record”', async (t) => {
  const changes: Array<[string, (stored: any) => unknown, RegExp]> = [
    ['not JSON', () => undefined, /is not a record this can read/],
    ['null', () => null, /is not a record this can read/],
    ['no format', (s) => ({ ...s, format: undefined }), /is not a record/],
    ['no generation', (s) => ({ ...s, generation: 'one' }), /is not a record/],
    ['newer', (s) => ({ ...s, format: 2 }), /written by a newer supergateway/],
    [
      'encrypted',
      (s) => ({ ...s, encryption: 'aes-256-gcm' }),
      /written by a newer supergateway/,
    ],
    [
      'no encryption said',
      (s) => ({ ...s, encryption: undefined }),
      /written by a newer supergateway/,
    ],
    [
      'needing a feature',
      (s) => ({ ...s, requires: ['dpop'] }),
      /written by a newer supergateway/,
    ],
    ['another kind', (s) => ({ ...s, kind: 'client' }), /holds another record/],
    [
      'another key',
      (s) => ({ ...s, key: { ...s.key, principal: 'mallory' } }),
      /holds another record/,
    ],
    ['a key not an object', (s) => ({ ...s, key: 'x' }), /another record/],
  ]
  for (const [what, change, message] of changes) {
    const storage = new FileOAuthStorage(directory(t))
    await storage.write(grant, tokens, 0)
    if (what === 'not JSON') writeFileSync(recordFile(storage.dir), '{"form')
    else tamper(storage.dir, change)
    await assert.rejects(
      storage.read(grant),
      (error: OAuthStorageError) => {
        assert.equal(error.name, 'OAuthStorageError', what)
        assert.match(error.message, message, what)
        // Unreadable by this version, and why; another record is not.
        assert.equal(
          error.unreadable,
          /newer/.test(message.source)
            ? 'newer'
            : /another/.test(message.source)
              ? undefined
              : 'format',
          what,
        )
        return true
      },
      what,
    )
    // Nor is it written over: a newer supergateway's record stays as it is.
    await assert.rejects(storage.write(grant, tokens, 1), OAuthStorageError)
  }
})

test('a record file that cannot be read is an error that says why', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  const file = recordFile(storage.dir)
  rmSync(file)
  mkdirSync(file)
  await assert.rejects(storage.read(grant), (error: OAuthStorageError) => {
    assert.equal(error.name, 'OAuthStorageError')
    assert.match(error.message, /^Could not read /)
    assert.equal((error.cause as NodeJS.ErrnoException).code, 'EISDIR')
    // Not one this version can't read: one it could not read now.
    assert.equal(error.unreadable, undefined)
    return true
  })
})

test(
  'a link planted where a record should be is not followed',
  { skip: !posix && 'links need privileges on Windows' },
  async (t) => {
    const storage = new FileOAuthStorage(directory(t))
    await storage.write(grant, tokens, 0)
    const file = recordFile(storage.dir)
    const elsewhere = join(storage.dir, '..', 'planted.json')
    copyFileSync(file, elsewhere)
    rmSync(file)
    symlinkSync(elsewhere, file)
    await assert.rejects(storage.read(grant), (error: OAuthStorageError) => {
      assert.equal((error.cause as NodeJS.ErrnoException).code, 'ELOOP')
      return true
    })
  },
)

test('a kept copy older than the record is not read in its place', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  const generationOne = readFileSync(recordFile(storage.dir), 'utf8')
  await storage.write(grant, { newer: true }, 1)
  writeFileSync(`${baseOf(storage.dir)}.1.unsaved`, generationOne)
  assert.deepEqual(await storage.read(grant), {
    value: { newer: true },
    generation: 2,
  })
})

test('removing a record forgets it, yet its generations go on counting', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  await storage.write(grant, tokens, 1)
  await assert.rejects(storage.remove(grant, 1), OAuthConflictError)
  await storage.remove(grant, 2)
  assert.equal(await storage.read(grant), undefined)
  assert.deepEqual(await storage.list('grant'), [])
  await assert.rejects(storage.remove(grant, 2), OAuthConflictError)
  // Signed in again: a writer that read generation 2 before the removal
  // cannot replace the new grant.
  assert.equal(await storage.write(grant, { again: true }, 0), 4)
  await assert.rejects(storage.write(grant, { stale: true }, 2), {
    name: 'OAuthConflictError',
    message: 'The grant record changed since generation 2 was read',
  })
  assert.deepEqual(await storage.read(grant), {
    value: { again: true },
    generation: 4,
  })
})

test('a listing uses its directory snapshot and a known record reads by name', async (t) => {
  const dir = directory(t)
  await new FileOAuthStorage(dir).write(grant, tokens, 0)
  const storage = new FileOAuthStorage(dir)
  const byName = t.mock.method(storage as any, 'byName')
  const all = t.mock.method(storage as any, 'all')
  assert.equal((await storage.list('grant')).length, 1)
  assert.equal(byName.mock.callCount(), 0)
  const later = Date.now() + ABSENT_FOR
  t.mock.method(Date, 'now', () => later)
  assert.equal((await storage.read(grant))!.generation, 1)
  assert.equal(all.mock.callCount(), 1)
})

test('a writer clears every superseded generation after a failed cleanup', async (t) => {
  const dir = directory(t)
  const storage = new FileOAuthStorage(dir)
  await storage.write(grant, tokens, 0)
  const clear = t.mock.method(storage as any, 'clear', async () => {
    throw new Error('held')
  })
  await storage.write(grant, tokens, 1)
  await storage.write(grant, tokens, 2)
  assert.equal(readdirSync(dir).length, 3)
  clear.mock.restore()
  const probes = t.mock.method(storage as any, 'there')
  await storage.write(grant, tokens, 3)
  // After verifying the predecessor, walk back through older files only.
  assert.deepEqual(
    probes.mock.calls.map((call) => call.arguments[1]),
    [3, 2, 1],
  )
  assert.deepEqual(readdirSync(dir), [
    `grant-${recordId(grant).slice(0, 32)}.4.json`,
  ])
})

test('a record kept only in a copy is removed too', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  const file = recordFile(storage.dir)
  copyFileSync(file, `${baseOf(storage.dir)}.1.unsaved`)
  rmSync(file)
  await storage.remove(grant, 1)
  assert.equal(await storage.read(grant), undefined)
  assert.ok(!readdirSync(storage.dir).some((one) => one.endsWith('.unsaved')))
})

test('records are listed by kind and by any of their key’s fields', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  assert.deepEqual(await storage.list('grant'), [])
  const bob = { ...grant, key: { ...grant.key, principal: 'bob' } }
  await storage.write(grant, tokens, 0)
  await storage.write(bob, { bob: true }, 0)
  await storage.write({ kind: 'client', key: { issuer: 'x' } }, {}, 0)
  const all = await storage.list('grant')
  assert.deepEqual(all.map((one) => one.key.principal).sort(), ['bob', 'local'])
  assert.deepEqual(await storage.list('grant', { principal: 'bob' }), [
    { key: bob.key, value: { bob: true }, generation: 1 },
  ])
  assert.deepEqual(await storage.list('grant', { principal: 'eve' }), [])
  // A record that cannot be read, or of another kind under this one's name,
  // is skipped by the listing.
  const files = readdirSync(storage.dir).filter(
    (one) => one.startsWith('grant-') && one.endsWith('.json'),
  )
  writeFileSync(join(storage.dir, files[0]), 'not a record')
  const second = join(storage.dir, files[1])
  writeFileSync(
    second,
    JSON.stringify({
      ...JSON.parse(readFileSync(second, 'utf8')),
      kind: 'client',
    }),
  )
  assert.deepEqual(await storage.list('grant'), [])
})

test('a listing reads the directory once, however many records there are', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  for (let i = 0; i < 20; i++)
    await storage.write({ kind: 'signin', key: { signin: `s${i}` } }, i, 0)
  // Records of other kinds, and removed ones, are in the directory too.
  await storage.write(grant, tokens, 0)
  await storage.remove({ kind: 'signin', key: { signin: 's0' } }, 1)
  const all = storage['all'].bind(storage)
  let reads = 0
  storage['all'] = () => (reads++, all())
  const listed = await storage.list('signin')
  assert.equal(listed.length, 19)
  assert.equal(reads, 1)
})

test('a record is read, written and removed by name: what it costs does not grow with the store', async (t) => {
  const dir = directory(t)
  const storage = new FileOAuthStorage(dir)
  const other = new FileOAuthStorage(dir)
  for (let i = 0; i < 300; i++)
    await other.write({ kind: 'grant', key: { principal: `u${i}` } }, i, 0)
  await storage.write(grant, tokens, 0)
  // This process's first removal looks at every file, once an hour.
  const first: OAuthRecord = { kind: 'pending', key: { state: 'first' } }
  await storage.write(first, {}, 0)
  await storage.remove(first, 1)
  const all = storage['all'].bind(storage)
  const readFile = storage['readFile'].bind(storage)
  let listed = 0
  let opened = 0
  storage['all'] = () => (listed++, all())
  storage['readFile'] = (...args: Parameters<typeof readFile>) => (
    opened++,
    readFile(...args)
  )
  const cost = async (what: () => Promise<unknown>) => {
    listed = opened = 0
    await what()
    return { listed, opened }
  }
  // Its newest generation, and that there is none after it.
  assert.deepEqual(await cost(() => storage.read(grant)), {
    listed: 0,
    opened: 3,
  })
  assert.deepEqual(await cost(() => storage.write(grant, { next: 1 }, 1)), {
    listed: 0,
    opened: 3,
  })
  // Moved on by another process, the generation this one knew cleared: read
  // on from it.
  await other.write(grant, tokens, 2)
  assert.deepEqual(await cost(() => storage.read(grant)), {
    listed: 0,
    opened: 5,
  })
  assert.deepEqual(await storage.read(grant), { value: tokens, generation: 3 })
  assert.deepEqual(await cost(() => storage.remove(grant, 3)), {
    listed: 0,
    opened: 3,
  })
  assert.equal(await storage.read(grant), undefined)
  // One found missing is missing still, for a moment, without listing.
  const missing: OAuthRecord = { kind: 'grant', key: { principal: 'none' } }
  assert.equal((await cost(() => storage.read(missing))).listed, 1)
  assert.deepEqual(await cost(() => storage.read(missing)), {
    listed: 0,
    opened: 4,
  })
  // Made since by another process: found by name.
  await other.write(missing, 'made', 0)
  assert.deepEqual(await storage.read(missing), {
    value: 'made',
    generation: 1,
  })
  // Found missing a few seconds ago: the directory says, as another process
  // may have moved one made since past where it starts.
  const gone: OAuthRecord = { kind: 'grant', key: { principal: 'gone' } }
  assert.equal(await storage.read(gone), undefined)
  for (let generation = 0; generation < 3; generation++)
    await other.write(gone, generation, generation)
  assert.equal(await storage.read(gone), undefined)
  // Exactly ABSENT_FOR ago is a few seconds ago already.
  const known = storage['known'] as Map<string, { at: number }>
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (const one of known.values()) one.at = now - ABSENT_FOR
  assert.deepEqual(await storage.read(gone), { value: 2, generation: 3 })
})

test('the newest generations of only so many records are remembered', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  const known = storage['known'] as Map<string, unknown>
  for (let i = 0; i <= KNOWN_MOST; i++) storage['remember'](`r${i}`, 1)
  assert.equal(known.size, KNOWN_MOST)
  assert.ok(!known.has('r0'))
  // The most recently used is kept.
  storage['remember']('r1', 2)
  storage['remember']('extra', 1)
  assert.ok(known.has('r1'))
  assert.ok(!known.has('r2'))
  const removals = storage['removals'] as Map<string, number>
  for (let i = 0; i < KNOWN_MOST - 1; i++) removals.set(`x${i}`, Date.now())
  storage['forgotAt'] = Date.now()
  // Up to the most, all are kept; past it, the oldest goes.
  await storage['forgetRemoved']('y', 1)
  assert.equal(removals.size, KNOWN_MOST)
  assert.ok(removals.has('x0'))
  await storage['forgetRemoved']('z', 1)
  assert.equal(removals.size, KNOWN_MOST)
  assert.ok(!removals.has('x0'))
})

test('a record written again while it is listed is listed as it is now', async (t) => {
  const dir = directory(t)
  const storage = new FileOAuthStorage(dir)
  const other = new FileOAuthStorage(dir)
  const record: OAuthRecord = { kind: 'signin', key: { signin: 'one' } }
  await storage.write(record, 'before', 0)
  // Another process writes it just after this one read the directory: the
  // generation it read is cleared before it is opened.
  const all = storage['all'].bind(storage)
  let reads = 0
  storage['all'] = async () => {
    const names = await all()
    if (reads++ === 0) await other.write(record, 'after', 1)
    return names
  }
  assert.deepEqual(await storage.list('signin'), [
    { key: record.key, value: 'after', generation: 2 },
  ])
})

test('this process’s removals are forgotten a day on by name, at most once a minute, without listing', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  const pending = (state: string): OAuthRecord => ({
    kind: 'pending',
    key: { state },
  })
  // Made long ago, by this process: its time is remembered with its name.
  await storage.write(pending('old'), {}, 0)
  await storage.remove(pending('old'), 1)
  const [removal] = readdirSync(storage.dir)
  const day = Date.now() / 1000 - 25 * 3600
  utimesSync(join(storage.dir, removal), day, day)
  const removals = storage['removals'] as Map<string, number>
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  for (const path of removals.keys()) removals.set(path, now - 24 * 3600_000)
  const all = storage['all'].bind(storage)
  let listed = 0
  storage['all'] = () => (listed++, all())
  // Within the minute: the day-old removal is still there.
  await storage.write(pending('new'), {}, 0)
  await storage.remove(pending('new'), 1)
  assert.ok(readdirSync(storage.dir).includes(removal))
  // A minute on, it is forgotten, by its name: the directory is not read.
  storage['forgotAt'] -= 60_000
  await storage.write(pending('next'), {}, 0)
  await storage.remove(pending('next'), 1)
  assert.ok(!readdirSync(storage.dir).includes(removal))
  // Nor kept in mind to be looked for again.
  assert.ok(!removals.has(join(storage.dir, removal)))
  assert.equal(removals.size, 2)
  // A recent one of this process's is not.
  assert.equal(readdirSync(storage.dir).length, 2)
  // Each write of a new record looked at the directory twice (to find it,
  // then to be sure it is the newest): no removal did.
  assert.equal(listed, 4)
})

test('removals another process made are forgotten by a look at every file, at most once an hour', async (t) => {
  const dir = directory(t)
  const storage = new FileOAuthStorage(dir)
  const other = new FileOAuthStorage(dir)
  const pending = (state: string): OAuthRecord => ({
    kind: 'pending',
    key: { state },
  })
  // This process's first removal looks at every file.
  await storage.write(pending('first'), {}, 0)
  await storage.remove(pending('first'), 1)
  await other.write(pending('theirs'), {}, 0)
  await other.remove(pending('theirs'), 1)
  // Too big to be a removal: never read to find out.
  const big = pending('x'.repeat(REMOVAL_MOST))
  await other.write(big, {}, 0)
  await other.remove(big, 1)
  const day = Date.now() / 1000 - 25 * 3600
  for (const name of readdirSync(dir)) utimesSync(join(dir, name), day, day)
  const before = readdirSync(dir).length
  // A minute on, not an hour: this process forgets its own only.
  storage['forgotAt'] -= 60_000
  await storage.write(pending('second'), {}, 0)
  await storage.remove(pending('second'), 1)
  assert.equal(readdirSync(dir).length, before + 1)
  // An hour on: every file is looked at.
  storage['forgotAt'] -= 60_000
  storage['sweptAt'] -= 3600_000
  await storage.write(pending('third'), {}, 0)
  await storage.remove(pending('third'), 1)
  const left = readdirSync(dir).map(
    (name) => JSON.parse(readFileSync(join(dir, name), 'utf8')).key.state,
  )
  assert.deepEqual(left.sort(), ['second', 'third', big.key.state].sort())
})

test('removals are looked for again exactly a minute on, every file exactly an hour on, and a day on is a day on', async (t) => {
  const dir = directory(t)
  const storage = new FileOAuthStorage(dir)
  const other = new FileOAuthStorage(dir)
  const pending = (state: string): OAuthRecord => ({
    kind: 'pending',
    key: { state },
  })
  await storage.write(pending('first'), {}, 0)
  await storage.remove(pending('first'), 1)
  await other.write(pending('theirs'), {}, 0)
  await other.remove(pending('theirs'), 1)
  // Exactly the most a removal holds.
  const most = join(dir, `pending-${'2'.repeat(32)}.1.json`)
  const removal = {
    format: 1,
    kind: 'pending',
    key: { state: '' },
    generation: 1,
    encryption: 'none',
    removed: true,
  }
  removal.key.state = 'x'.repeat(REMOVAL_MOST - JSON.stringify(removal).length)
  writeFileSync(most, JSON.stringify(removal))
  assert.equal(statSync(most).size, REMOVAL_MOST)
  // What a writer killed part way left.
  const killed = join(
    dir,
    `pending-${'3'.repeat(32)}.1.${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}.tmp`,
  )
  writeFileSync(killed, '{"half')
  // In whole seconds, which every file system keeps exactly: all a day old
  // to the millisecond, the one being written an hour.
  const now = Math.floor(Date.now() / 2000) * 2000
  for (const name of readdirSync(dir)) {
    const at = (now - 24 * 3600_000) / 1000
    utimesSync(join(dir, name), at, at)
  }
  utimesSync(killed, (now - 3600_000) / 1000, (now - 3600_000) / 1000)
  const clock = t.mock.method(Date, 'now', () => now)
  storage['forgotAt'] = now - 60_000
  storage['sweptAt'] = now - 3600_000
  await storage['forgetRemoved'](join(dir, 'pending-none'), 1)
  clock.mock.restore()
  // Forgotten: this process's, the other's, and the one of the most size.
  // Left: the file a writer may still be writing.
  assert.deepEqual(readdirSync(dir), [basename(killed)])
})

test('a sweep recognizes only complete store filenames and keeps recent removals', async (t) => {
  const dir = directory(t)
  const storage = new FileOAuthStorage(dir)
  mkdirSync(dir)
  const base = `pending-${'a'.repeat(32)}`
  const old = `${base}.12.json`
  const recent = `${base}.13.json`
  const other = [`_${old}`, `${old}.bak`, `_${base}.1.tmp`, `${base}.1.tmp.bak`]
  const now = Math.floor(Date.now() / 2000) * 2000
  for (const name of [old, recent, ...other]) {
    const path = join(dir, name)
    writeFileSync(
      path,
      JSON.stringify({ format: 1, generation: 12, removed: true }),
    )
    const at = (now - (name === recent ? 12 : 25) * 3600_000) / 1000
    utimesSync(path, at, at)
  }
  storage['sweptAt'] = 0
  storage['forgotAt'] = 0
  await storage['forgetRemoved'](join(dir, 'pending-none'), 1)
  assert.deepEqual(readdirSync(dir).sort(), [recent, ...other].sort())
})

test('removing what is not there forgets no removal either', async (t) => {
  const dir = directory(t)
  const other = new FileOAuthStorage(dir)
  const theirs: OAuthRecord = { kind: 'pending', key: { state: 'theirs' } }
  await other.write(theirs, {}, 0)
  await other.remove(theirs, 1)
  const day = Date.now() / 1000 - 25 * 3600
  for (const name of readdirSync(dir)) utimesSync(join(dir, name), day, day)
  const storage = new FileOAuthStorage(dir)
  await storage.remove(grant, 0)
  assert.equal(readdirSync(dir).length, 1)
  assert.equal((storage['removals'] as Map<string, number>).size, 0)
})

test('a write that fails for anything but a conflict leaves what this process knows of the record', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  const file = recordFile(storage.dir)
  const whole = readFileSync(file, 'utf8')
  tamper(storage.dir, (stored) => ({ ...stored, kind: 'client' }))
  await assert.rejects(storage.write(grant, tokens, 1), {
    name: 'OAuthStorageError',
  })
  writeFileSync(file, whole)
  // Still read by name, from the generation it knew.
  const all = storage['all'].bind(storage)
  let listed = 0
  storage['all'] = () => (listed++, all())
  assert.deepEqual(await storage.read(grant), { value: tokens, generation: 1 })
  assert.equal(listed, 0)
})

test('a record with an empty key is a record too, and something that cannot be read is not listed', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  const only: OAuthRecord = { kind: 'key', key: {} }
  assert.equal(await storage.write(only, { secret: 'k' }, 0), 1)
  assert.deepEqual(await storage.read(only), {
    value: { secret: 'k' },
    generation: 1,
  })
  mkdirSync(join(storage.dir, `key-${'0'.repeat(32)}.1.json`))
  assert.deepEqual(await storage.list('key'), [
    { key: {}, value: { secret: 'k' }, generation: 1 },
  ])
})

test('files of other sorts beside the records are left alone', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.lock(grant, async () => {
    await storage.write(grant, tokens, 0)
    writeFileSync(join(storage.dir, 'notes.txt'), 'hello')
    assert.deepEqual(await storage.read(grant), {
      value: tokens,
      generation: 1,
    })
    assert.equal(await storage.write(grant, tokens, 1), 2)
    assert.equal((await storage.list('grant')).length, 1)
  })
  assert.ok(readdirSync(storage.dir).includes('notes.txt'))
})

test('at one generation, the record put in place is read over a copy kept beside it', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  await storage.write(grant, { written: true }, 1)
  const written = readFileSync(recordFile(storage.dir), 'utf8')
  writeFileSync(
    `${baseOf(storage.dir)}.2.unsaved`,
    written.replace('"written":true', '"written":false'),
  )
  assert.deepEqual(await storage.read(grant), {
    value: { written: true },
    generation: 2,
  })
})

test('a directory that is not one cannot be listed, and says so', async (t) => {
  const dir = directory(t)
  writeFileSync(dir, '')
  await assert.rejects(new FileOAuthStorage(dir).list('grant'), {
    code: 'ENOTDIR',
  })
})

test('a record’s lock is held by one caller at a time, and made where it is kept', async (t) => {
  const dir = directory(t)
  const storage = new FileOAuthStorage(dir, { lock: { poll: 5 } })
  const events: string[] = []
  const hold = (name: string) =>
    storage.lock(grant, async (held) => {
      events.push(`${name} in`)
      assert.ok(readdirSync(dir).some((one) => one.endsWith('.lock')))
      await held.check()
      await delay(20)
      events.push(`${name} out`)
      return name
    })
  assert.deepEqual(await Promise.all([hold('a'), hold('b')]), ['a', 'b'])
  // Either may go first (each makes sure of the directory before queueing);
  // never both at once.
  assert.ok(
    ['a in,a out,b in,b out', 'b in,b out,a in,a out'].includes(String(events)),
    String(events),
  )
})

test('a directory removed since is made again', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  rmSync(storage.dir, { recursive: true })
  assert.equal(await storage.write(grant, tokens, 0), 1)
})

test(
  'a directory others can read is tightened; one they can write to is refused',
  { skip: !posix && 'POSIX modes' },
  async (t) => {
    const dir = directory(t)
    mkdirSync(dir)
    chmodSync(dir, 0o755)
    await new FileOAuthStorage(dir).write(grant, tokens, 0)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    for (const mode of [0o775, 0o777, 0o733]) {
      chmodSync(dir, mode)
      await assert.rejects(new FileOAuthStorage(dir).write(grant, tokens, 1), {
        name: 'OAuthStorageError',
        message: `Others can write to ${dir}; tokens are not kept there (to share it with a group, make it setgid: chmod g+s)`,
      })
      assert.equal(statSync(dir).mode & 0o777, mode)
    }
  },
)

test(
  'a setgid directory of this process’s group is shared with that group on purpose, and with no one else',
  { skip: !posix && 'POSIX modes' },
  async (t) => {
    const dir = directory(t)
    mkdirSync(dir)
    // As Kubernetes leaves a volume with fsGroup.
    chmodSync(dir, 0o2775)
    await new FileOAuthStorage(dir).write(grant, tokens, 0)
    assert.equal(statSync(dir).mode & 0o7777, 0o2770)
    chmodSync(dir, 0o2777)
    await assert.rejects(new FileOAuthStorage(dir).write(grant, tokens, 1), {
      message: /^Others can write to /,
    })
    // A group this process is not in shares nothing with it.
    chmodSync(dir, 0o2770)
    const real = process.getgroups!
    const gid = process.getgid!
    t.after(() => {
      process.getgroups = real
      process.getgid = gid
    })
    process.getgroups = () => []
    process.getgid = () => statSync(dir).gid + 1
    await assert.rejects(new FileOAuthStorage(dir).write(grant, tokens, 1), {
      message: /^Others can write to /,
    })
    process.getgroups = () => [statSync(dir).gid]
    assert.equal(await new FileOAuthStorage(dir).write(grant, tokens, 1), 2)
  },
)

test(
  'a directory of another user is refused, unless this process is root',
  { skip: !posix && 'POSIX owners' },
  async (t) => {
    const dir = directory(t)
    const real = process.getuid!
    const as = (uid: number | undefined) => {
      process.getuid = uid === undefined ? (undefined as any) : () => uid
    }
    t.after(() => (process.getuid = real))
    as(real() + 1)
    await assert.rejects(new FileOAuthStorage(dir).write(grant, tokens, 0), {
      name: 'OAuthStorageError',
      message: `${dir} belongs to another user; tokens are not kept there`,
    })
    as(0)
    assert.equal(await new FileOAuthStorage(dir).write(grant, tokens, 0), 1)
    // Where there are no users to compare (Windows), the access list is
    // read instead; with none to read here, nothing is checked.
    as(undefined)
    chmodSync(dir, 0o777)
    assert.equal(await new FileOAuthStorage(dir).write(grant, tokens, 1), 2)
  },
)

test('a reader lists only the kinds it asks for: links and sign-ins beside grants are left alone', async (t) => {
  // As a gateway that keeps no links (4.5.0) uses a store one that does
  // shares: it asks only for its own kinds, and forgets only removals.
  const storage = new FileOAuthStorage(directory(t))
  const link: OAuthRecord = { kind: 'link', key: { link: 'a'.repeat(43) } }
  const signin: OAuthRecord = {
    kind: 'signin',
    key: { signin: 'b'.repeat(43) },
  }
  const used: OAuthRecord = { kind: 'link', key: { link: 'c'.repeat(43) } }
  await storage.write(link, { server: 's' }, 0)
  await storage.write(signin, { server: 's' }, 0)
  await storage.write(used, { server: 's' }, 0)
  await storage.remove(used, 1)
  const day = Date.now() / 1000 - 25 * 3600
  for (const name of readdirSync(storage.dir))
    utimesSync(join(storage.dir, name), day, day)
  for (const kind of ['grant', 'client', 'pending', 'key'] as const)
    assert.deepEqual(await storage.list(kind), [])
  storage['forgotAt'] -= 60_000
  storage['sweptAt'] -= 3600_000
  await storage.write(grant, tokens, 0)
  await storage.remove(grant, 1)
  // The live ones are as they were; the day-old removal is forgotten.
  assert.deepEqual(await storage.read(link), {
    value: { server: 's' },
    generation: 1,
  })
  assert.deepEqual(await storage.read(signin), {
    value: { server: 's' },
    generation: 1,
  })
  assert.deepEqual(
    readdirSync(storage.dir)
      .filter((name) => name.startsWith('link-'))
      .map(
        (name) =>
          JSON.parse(readFileSync(join(storage.dir, name), 'utf8')).key.link,
      ),
    ['a'.repeat(43)],
  )
  assert.deepEqual(
    (await storage.list('link')).map((one) => one.key),
    [link.key],
  )
})

// discard: a user's own `supergateway oauth logout`, which must work on whatever
// the record holds.

test('discarding removes a record, and its generations go on counting', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  // Nothing there: nothing to do, nothing written, and said so.
  assert.equal(await storage.discard(grant), false)
  assert.equal(existsSync(storage.dir), false)
  await storage.write(grant, tokens, 0)
  await storage.write(grant, tokens, 1)
  assert.equal(await storage.discard(grant), true)
  assert.equal(await storage.read(grant), undefined)
  assert.deepEqual(await storage.list('grant'), [])
  // A writer that read the discarded record cannot bring it back.
  await assert.rejects(storage.write(grant, tokens, 2), OAuthConflictError)
  assert.equal(await storage.write(grant, { again: true }, 0), 4)
  assert.equal(await storage.discard(grant), true)
  // Discarding what is already gone changes nothing, and says so.
  assert.equal(await storage.discard(grant), false)
  assert.equal(await storage.discard(grant), false)
  assert.equal(await storage.read(grant), undefined)
  assert.equal(await storage.write(grant, tokens, 0), 6)
})

test('a record that cannot be read is discarded unread, and is gone for good', async (t) => {
  const changes: Array<[string, (stored: any) => unknown]> = [
    ['not JSON', () => undefined],
    ['newer', (s) => ({ ...s, format: 2 })],
    ['encrypted', (s) => ({ ...s, encryption: 'aes-256-gcm' })],
    ['another key', (s) => ({ ...s, key: { ...s.key, principal: 'mallory' } })],
  ]
  for (const [what, change] of changes) {
    const storage = new FileOAuthStorage(directory(t))
    await storage.write(grant, tokens, 0)
    await storage.write(grant, tokens, 1)
    if (what === 'not JSON') writeFileSync(recordFile(storage.dir), '{"form')
    else tamper(storage.dir, change)
    await assert.rejects(storage.read(grant), OAuthStorageError, what)
    await storage.discard(grant)
    assert.equal(await storage.read(grant), undefined, what)
    // Only the removal is left, past the generation that could not be read.
    assert.deepEqual(
      readdirSync(storage.dir).map((name) => name.replace(/^.*?\./, '')),
      ['3.json'],
      what,
    )
    assert.equal(await storage.write(grant, tokens, 0), 4, what)
  }
})

test('a record file that cannot be opened is discarded past it', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  const file = recordFile(storage.dir)
  rmSync(file)
  mkdirSync(file)
  await assert.rejects(storage.read(grant), OAuthStorageError)
  await storage.discard(grant)
  assert.equal(await storage.read(grant), undefined)
  assert.equal(await storage.write(grant, tokens, 0), 3)
})

test('a record written while it is discarded is discarded too; one that keeps changing is an error', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  // Another process writes between each read and its removal.
  const remove = storage.remove.bind(storage)
  let races = 2
  storage.remove = async (record, expected) => {
    if (races-- > 0) {
      const now = (await storage.read(record))!.generation
      await storage.write(record, { meanwhile: races }, now)
    }
    return remove(record, expected)
  }
  await storage.discard(grant)
  assert.equal(await storage.read(grant), undefined)
  assert.equal(races, -1)

  await storage.write(grant, tokens, 0)
  races = RACES
  await assert.rejects(storage.discard(grant), OAuthConflictError)
  // The record is the last one written, untouched.
  assert.deepEqual((await storage.read(grant))?.value, { meanwhile: 0 })
  assert.equal(races, 0)
})

test('an unreadable record written past while it is discarded is discarded past that too', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  tamper(storage.dir, (s) => ({ ...s, format: 2 }))
  // Another process puts the next generation in place between the look at
  // the newest generation and the removal written after it.
  type Commit = (
    record: OAuthRecord,
    base: string,
    expected: number,
    after: number,
    content: object,
  ) => Promise<number>
  const inner = storage as unknown as { commit: Commit }
  const commit = inner.commit.bind(storage)
  let races = 2
  inner.commit = async (record, base, expected, after, content) => {
    if (races-- > 0) writeFileSync(`${base}.${after + 1}.json`, '{"form')
    return commit(record, base, expected, after, content)
  }
  await storage.discard(grant)
  assert.equal(await storage.read(grant), undefined)
  // Generations 2 and 3 were put in its way; the removal is 4.
  assert.equal(await storage.write(grant, tokens, 0), 5)

  tamper(storage.dir, (s) => ({ ...s, format: 2 }))
  races = RACES
  await assert.rejects(storage.discard(grant), OAuthConflictError)
  await assert.rejects(storage.read(grant), OAuthStorageError)
})

test('a store that fails while discarding says so, rather than trying again', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  const failing = (error: Error) => async () => {
    throw error
  }
  // Reading, removing, and writing past a record that cannot be read.
  const read = storage.read.bind(storage)
  storage.read = failing(new TypeError('read failed'))
  await assert.rejects(storage.discard(grant), /read failed/)
  storage.read = read
  const remove = storage.remove.bind(storage)
  let removes = 0
  storage.remove = async () => {
    removes++
    throw new TypeError('remove failed')
  }
  await assert.rejects(storage.discard(grant), /remove failed/)
  assert.equal(removes, 1)
  storage.remove = remove
  tamper(storage.dir, (s) => ({ ...s, format: 2 }))
  const inner = storage as unknown as { commit: () => Promise<number> }
  let commits = 0
  inner.commit = async () => {
    commits++
    throw new TypeError('write failed')
  }
  await assert.rejects(storage.discard(grant), /write failed/)
  assert.equal(commits, 1)
})

test('a record remembered absent that another process has since written twice: the write that conflicts looks again, and the next succeeds', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oauth-storage-absent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const record: OAuthRecord = { kind: 'user', key: { user: 'u1' } }
  const mine = new FileOAuthStorage(dir)
  const theirs = new FileOAuthStorage(dir)
  assert.equal(await mine.read(record), undefined)
  let generation = 0
  for (const n of [1, 2, 3])
    generation = await theirs.write(record, { n }, generation)
  // Still remembered absent: the write conflicts, and forgets that.
  assert.equal(await mine.read(record), undefined)
  await assert.rejects(mine.write(record, { n: 'mine' }, 0), OAuthConflictError)
  assert.deepEqual(await mine.read(record), { value: { n: 3 }, generation: 3 })
  assert.equal(await mine.write(record, { n: 'mine' }, 3), 4)
})

test('a step lost to another process is tried again, after a pause that grows, at most RACES times; any other failure is not', async () => {
  const conflict = new OAuthConflictError(
    { kind: 'user', key: { user: 'user:a' } },
    1,
  )
  // Lost twice, then done: the pauses between grow.
  const at: number[] = []
  const done = await racing(async () => {
    at.push(performance.now())
    if (at.length < 4) throw conflict
    return 'done'
  })
  assert.equal(done, 'done')
  const pauses = at.slice(1).map((one, index) => one - at[index])
  // 5 * 2 ** attempt ms, from half to one and a half times that.
  for (const [index, pause] of pauses.entries())
    assert.ok(pause >= 5 * 2 ** (index + 1) * 0.5 - 1, String(pauses))
  // Lost every time: given up on after RACES tries, the conflict said.
  let tries = 0
  await assert.rejects(
    racing(async () => {
      tries++
      throw conflict
    }),
    (error) => error === conflict,
  )
  assert.equal(tries, RACES)
  // Any other failure is said at once.
  tries = 0
  const broken = new Error('disk')
  await assert.rejects(
    racing(async () => {
      tries++
      throw broken
    }),
    (error) => error === broken,
  )
  assert.equal(tries, 1)
})

test('a half-written backup leaves the last value readable at the newer generation', async (t) => {
  const storage = new FileOAuthStorage(directory(t))
  await storage.write(grant, tokens, 0)
  await storage.read(grant)
  writeFileSync(`${baseOf(storage.dir)}.2.unsaved`, '{')
  assert.deepEqual(await storage.read(grant), { value: tokens, generation: 2 })
})
