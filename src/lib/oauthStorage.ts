import childProcess from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { untilFree } from './busyFile.js'
import {
  withFileLock,
  type FileLockOptions,
  type HeldLock,
} from './fileLock.js'

/**
 * One thing kept for OAuth:
 * - `grant`: the tokens for one resource, for one user of the gateway;
 * - `client`: a registration with one authorization server;
 * - `pending`: a sign-in started and not yet finished;
 * - `key`: a key the gateway itself keeps;
 * - `link`: a user's link to the gateway's connect page (key `{link}`, the
 *   id in its URL), until it is used or expires;
 * - `signin`: a sign-in on the connect page under way (key `{signin}`, the
 *   state sent to the user's issuer), until it ends or expires;
 * - `user`: a user's links and sign-ins on the connect page (key `{user}`,
 *   their id), so theirs are found without listing the store.
 * `key` holds the strings that identify it; two records match only if every
 * field does, in any order (see `recordId`). A key field equal to its
 * documented default is left out, so fields can be added later without
 * changing the identity of a record written before them. A kind is
 * lowercase letters only (it starts the file's name); a reader lists only
 * the kinds it asks for, so one that does not know a kind leaves it alone.
 */
export interface OAuthRecord {
  kind: 'grant' | 'client' | 'pending' | 'key' | 'link' | 'signin' | 'user'
  key: Readonly<Record<string, string>>
}

/** A record's value, and which write made it (1 for the first). */
export interface Stored {
  value: unknown
  generation: number
}

/**
 * Where OAuth state is kept. The file store below is the default; anything
 * implementing this (a database, a secrets manager) can stand in.
 *
 * Writes are fenced: each names the generation it replaces, and fails with
 * OAuthConflictError if another writer replaced it first, even one that
 * holds the lock by mistake (a process that slept through its lease).
 * Generations are whole numbers that only ever go up, across removals too
 * (they may skip), so a writer that read a record before it was removed
 * cannot replace the one signed in after. A store may forget a removal once
 * no writer can still be acting on what it read before it (a day, here).
 * A conflict says only that the write may not be the record now: callers
 * read again and decide, and never assume their write was lost.
 */
export interface OAuthStorage {
  read(record: OAuthRecord): Promise<Stored | undefined>
  /**
   * Writes the generation after `expected` (0: there is no record), and
   * returns it.
   */
  write(record: OAuthRecord, value: unknown, expected: number): Promise<number>
  /**
   * Removes the record, if it is still at generation `expected`; nothing to
   * do if there is none (`expected` 0).
   */
  remove(record: OAuthRecord, expected: number): Promise<void>
  /**
   * Removes the record whatever it holds: one that cannot be read (half
   * written, damaged, another's, a newer version's) included, which
   * `remove` cannot name a generation for. Only for a user's own word
   * (`supergateway oauth logout`): it fences against nothing it has not read.
   * Whether there was anything to remove.
   */
  discard(record: OAuthRecord): Promise<boolean>
  /** Every record of a kind whose key has all the fields of `match`. */
  list(
    kind: OAuthRecord['kind'],
    match?: Readonly<Record<string, string>>,
  ): Promise<Array<Stored & { key: Record<string, string> }>>
  /**
   * Runs `fn` while no other holder, in any process, has this record.
   * `signal` aborts, and `check()` throws LockLostError, once the holder
   * has lost it; a store whose locks cannot be lost may never abort. A
   * store may stop waiting for another holder with LockBusyError, which
   * callers may meet by asking again. One that waits for another holder
   * stops waiting once `options.signal` aborts, with its reason.
   */
  lock<T>(
    record: OAuthRecord,
    fn: (lock: HeldLock) => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T>
}

/** Another writer replaced the record first: read it again and decide. */
export class OAuthConflictError extends Error {
  constructor(record: OAuthRecord, expected: number) {
    super(
      `The ${record.kind} record changed since generation ${expected} was read`,
    )
    this.name = 'OAuthConflictError'
  }
}

/** How many times a step that loses to another process is run, at most. */
export const RACES = 8

// Conflicts a `racing` gave up on: one that a step inside another `racing`
// passes on is that one's to say too, not run RACES times again.
const givenUp = new WeakSet<OAuthConflictError>()

/**
 * Runs `step`, which reads a record and writes what follows from it, again
 * while another process wrote it first (a conflict): a little later each
 * time, at random, so that two that keep meeting stop meeting. Past RACES
 * the conflict is the caller's, as a failure of the store would be.
 */
export async function racing<T>(step: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step()
    } catch (error) {
      if (!(error instanceof OAuthConflictError) || givenUp.has(error))
        throw error
      if (attempt === RACES) {
        givenUp.add(error)
        throw error
      }
      await delay(Math.min(5 * 2 ** attempt, 200) * (0.5 + Math.random()))
    }
  }
}

/** A record that is there but cannot be used as it is: never "no record". */
export class OAuthStorageError extends Error {
  /**
   * Why, when this version can't read the record at all: `newer`, written
   * by a later version; `format`, not a record it knows. Undefined when it
   * could not be read now (no permission, a file busy), or holds another.
   */
  readonly unreadable?: 'newer' | 'format'

  constructor(
    message: string,
    options?: ErrorOptions & { unreadable?: 'newer' | 'format' },
  ) {
    super(message, options)
    this.name = 'OAuthStorageError'
    this.unreadable = options?.unreadable
  }
}

/**
 * Where tokens are kept when nothing else is said: the user's own config
 * directory, as other command-line tools keep theirs.
 */
export function defaultOAuthDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
) {
  const base =
    platform === 'win32'
      ? (env.APPDATA ?? join(home, 'AppData', 'Roaming'))
      : (env.XDG_CONFIG_HOME ?? join(home, '.config'))
  return join(base, 'supergateway', 'oauth')
}

/**
 * Where tokens are kept: `oauthDir` if the file says, else
 * SUPERGATEWAY_OAUTH_DIR, else the default.
 */
export const oauthDirOf = (oauthDir: string | undefined) =>
  oauthDir ?? process.env.SUPERGATEWAY_OAUTH_DIR ?? defaultOAuthDir()

export interface FileOAuthStorageOptions {
  lock?: FileLockOptions
  /** How long to wait out a file held open on Windows, in ms. */
  busyFor?: number
}

const FORMAT = 1
// How long a removal is remembered, in ms: far past any writer still acting
// on what it read before.
const FORGET = 24 * 3600 * 1000
// How often removals to forget are looked for, at most, in ms: this
// process's own, by name.
const FORGET_EVERY = 60_000
// How often every file is looked at for removals to forget, at most, in ms:
// those of processes that ended before they could.
const SWEEP_EVERY = 3600_000
// The most a removal's file holds, in bytes: a bigger file is a record, and
// is never read to find out.
export const REMOVAL_MOST = 4096
// How many records' newest generations are remembered, and how many of this
// process's removals: past that, the oldest are found by listing.
export const KNOWN_MOST = 20_000
// How long "no such record" is taken as so without listing again, in ms.
// Within it a record made since is found by name while its first
// generations are there; one another process has written past them (a
// login, then a refresh) is found by the listing after. Short, so a process
// that only reads is never long blind to it (a second login, a link not
// needed); a listing per absent record this often is the cost.
export const ABSENT_FOR = 2_000
// File systems without hard links say so in one of these (Linux FAT: EPERM).
const noLinkCodes = ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']
// Never follow a link planted where a record should be. Windows has no
// O_NOFOLLOW; undefined ORs to nothing there.
const noLinks = constants.O_RDONLY | constants.O_NOFOLLOW

// Directories whose access list was found to keep others out, in this
// process. Reading one takes a PowerShell (a second or so), so it is read
// once a directory, not at every write as the POSIX check is.
const keptOut = new Set<string>()

/**
 * Windows: the directory must be writable by no one but this user, SYSTEM
 * and Administrators, or a record could be swapped for another's: the POSIX
 * check's rule, read from its access list, whichever directory it is (the
 * default, under %APPDATA%, passes as made). An access list that can't be
 * read (PowerShell missing, or not allowed to run) is let be, as before:
 * refusing every directory there would refuse the default too.
 */
export async function windowsAccess(dir: string) {
  if (keptOut.has(dir)) return
  if (othersWrite((await accessList(dir)) ?? ''))
    throw new OAuthStorageError(
      `Others can write to ${dir}; tokens are not kept there (only you, SYSTEM and Administrators may have write access to it)`,
    )
  keptOut.add(dir)
}

// The access list of `dir`, as `othersWrite` reads it; undefined if it
// can't be read. The path goes in a quoted PowerShell string, encoded with
// the script, so nothing in it is read as a command.
const accessList = (dir: string) =>
  new Promise<string | undefined>((resolve) => {
    const path = dir.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      `(Get-Acl -LiteralPath '${path}').GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { '{0} {1} {2}' -f $_.AccessControlType, [int64]$_.FileSystemRights, $_.IdentityReference.Value }`,
    ].join('\n')
    childProcess.execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(script, 'utf16le').toString('base64'),
      ],
      { windowsHide: true, timeout: 10_000 },
      (error, stdout) => resolve(error ? undefined : String(stdout)),
    )
  })

// What lets a principal change what a directory holds: adding a file or a
// folder, deleting one, deleting it, changing its access list or owner, and
// the generic all and write rights.
const WRITES =
  0x2 | 0x4 | 0x40 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000
// SYSTEM, Administrators, and the creator owner and owner rights, which
// stand for whoever owns a file: this user, for those it writes.
const TRUSTED = new Set(['S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4'])

/**
 * Whether anyone else may write to a directory, from its access list: the
 * SID of this user, then one rule a line (`Allow` or `Deny`, the rights as a
 * number, the SID). Rules that only reach what is inside count, as files
 * written there take them. False if the list can't be read.
 */
export function othersWrite(listing: string) {
  const [me, ...rules] = listing.trim().split(/\s*\n\s*/)
  if (!/^S-1-[\d-]+$/.test(me)) return false
  return rules.some((rule) => {
    const [type, rights, sid] = rule.split(' ')
    return (
      type === 'Allow' &&
      (Number(rights) & WRITES) !== 0 &&
      sid !== me &&
      !TRUSTED.has(sid)
    )
  })
}

/**
 * OAuth state in files, readable by their user only. Each write of a record
 * is a file of its own, `<record>.<generation>.json`, and the highest
 * generation is the record:
 * - a write goes to a new file, is synced to disk, and is then linked to its
 *   generation's name. Linking fails if the name is taken, so of two writers
 *   of one generation exactly one wins, and a reader sees a whole record or
 *   none. A writer killed at any point leaves nothing in anyone's way.
 * - where the file system has no links (FAT, some network shares), the
 *   generation's file is created exclusively and written in place: still
 *   one winner, but a reader can meet a file half written, and one whose
 *   writer was killed stays so. Such a file is waited on briefly, then
 *   passed over for the generation before it; its number still counts.
 * - a write that cannot be linked is kept as `<record>.<generation>.unsaved`
 *   and read in its place: with refresh tokens that rotate, losing the new
 *   one would lose the grant.
 * - a removal is one more generation, saying the record is gone, forgotten
 *   a day later.
 * - older generations are removed once a newer one is in place, oldest
 *   first, so the generations there are always a run up to the newest.
 *
 * The files are all in the one directory, under names made from the record
 * (no format change from earlier versions). A record is read, written and
 * removed by name, from the generation last found, with the run saying where
 * it ends: what that costs does not grow with the number of records. The
 * directory is listed only for a record not yet known here, a list, or what
 * a name cannot say (a file half written).
 *
 * The directory must be this user's and writable by no one else, except a
 * group directory marked setgid (a Kubernetes volume with fsGroup, a
 * directory shared on purpose) whose group this process is in.
 */
export class FileOAuthStorage implements OAuthStorage {
  readonly dir: string
  // Whether this file system was found to have no hard links.
  private unlinked = false
  // When this looked for removals to forget last, in ms since the epoch.
  private forgotAt = -Infinity
  // When this looked at every file for them last.
  private sweptAt = -Infinity
  // The newest generation found of each record, by its file's base name (0:
  // none, then), and when: where reading it by name starts.
  private readonly known = new Map<string, { generation: number; at: number }>()
  // This process's removals, by file, and when they were made.
  private readonly removals = new Map<string, number>()

  constructor(
    dir: string,
    private readonly options: FileOAuthStorageOptions = {},
  ) {
    this.dir = resolve(dir)
  }

  async read(record: OAuthRecord) {
    const latest = await this.latest(this.base(record), record)
    return latest && !latest.removed
      ? { value: latest.value, generation: latest.generation }
      : undefined
  }

  async write(record: OAuthRecord, value: unknown, expected: number) {
    return this.save(record, expected, { value })
  }

  async remove(record: OAuthRecord, expected: number) {
    const generation = await this.save(record, expected, { removed: true })
    if (generation) await this.forgetRemoved(this.base(record), generation)
  }

  async discard(record: OAuthRecord) {
    // Written meanwhile: whatever it is now goes too.
    return racing(async () => {
      let stored: Stored | undefined
      try {
        stored = await this.read(record)
      } catch (error) {
        if (!(error instanceof OAuthStorageError)) throw error
        await this.discardUnreadable(record)
        return true
      }
      // Never there, or removed already: nothing to remove.
      if (!stored) return false
      await this.remove(record, stored.generation)
      return true
    })
  }

  // A removal past the newest generation there is, read or not: what the
  // record holds is never parsed, and what it supersedes is cleared.
  private async discardUnreadable(record: OAuthRecord) {
    const base = this.base(record)
    return racing(async () => {
      const newest = (await this.generations(base))[0].generation
      const generation = await this.commit(record, base, newest, newest, {
        removed: true,
      })
      return this.forgetRemoved(base, generation)
    })
  }

  async list(
    kind: OAuthRecord['kind'],
    match: Readonly<Record<string, string>> = {},
  ) {
    const found: Array<Stored & { key: Record<string, string> }> = []
    // Read once: each record's generations are found in it, so a listing
    // costs a read of each record's file, however many there are.
    const names = await this.all()
    const bases = new Set(
      names
        .map((name) => committed.exec(name)?.[1])
        .filter((base) => base?.startsWith(`${kind}-`)),
    )
    for (const base of bases) {
      // A record that cannot be read is skipped here; reading it by its key
      // says what is wrong with it.
      const latest = await this.latest(
        join(this.dir, base!),
        undefined,
        names,
      ).catch(() => undefined)
      if (latest?.kind !== kind || latest.removed) continue
      const key = Object(latest.key) as Record<string, string>
      if (Object.entries(match).every(([field, want]) => key[field] === want))
        found.push({ key, value: latest.value, generation: latest.generation })
    }
    return found
  }

  async lock<T>(
    record: OAuthRecord,
    fn: (lock: HeldLock) => Promise<T>,
    options: { signal?: AbortSignal } = {},
  ) {
    const base = this.base(record)
    await this.made()
    return withFileLock(`${base}.lock`, fn, {
      ...this.options.lock,
      signal: options.signal,
    })
  }

  private get busyFor() {
    return this.options.busyFor ?? 10000
  }

  private async save(
    record: OAuthRecord,
    expected: number,
    content: { value?: unknown; removed?: true },
  ) {
    const base = this.base(record)
    await this.made()
    try {
      const latest = await this.latest(base, record)
      if (live(latest) !== expected)
        throw new OAuthConflictError(record, expected)
      // Removing what is not there: nothing to say.
      if (content.removed && !live(latest)) return 0
      return await this.commit(
        record,
        base,
        expected,
        latest?.generation ?? 0,
        content,
      )
    } catch (error) {
      // What this process remembers of the record may be what lost (a
      // record remembered absent that another process has written since):
      // the next read looks at the directory.
      if (error instanceof OAuthConflictError) this.known.delete(base)
      throw error
    }
  }

  // Writes the generation after `after`, if no one else has: one winner.
  // A conflict names the generation the caller expected.
  private async commit(
    record: OAuthRecord,
    base: string,
    expected: number,
    after: number,
    content: { value?: unknown; removed?: true },
  ) {
    const generation = after + 1
    const text = JSON.stringify({
      format: FORMAT,
      kind: record.kind,
      key: record.key,
      generation,
      encryption: 'none',
      ...content,
    })
    const name = `${base}.${generation}.json`
    if (this.unlinked) await this.create(record, expected, name, text)
    else await this.link(record, expected, base, generation, text)
    // A writer that slept from its read until now can link a generation long
    // since cleared: then it is not the record, and its file goes, so that
    // what is left is a run of generations up to the newest.
    if (!(await this.newest(base, generation))) {
      await this.clear(base, generation).catch(ignore)
      throw new OAuthConflictError(record, expected)
    }
    this.remember(base, generation)
    await this.synced()
    // What this write supersedes, oldest first, stopping at the first that
    // cannot be cleared (held open on Windows, say): so what is left is
    // always one unbroken run of generations up to the newest, which is
    // what a reader by name, and `newest`, rely on. The next write clears
    // the rest. Nothing after the write is in place may fail it: another
    // writer may be clearing the same files.
    let oldest = generation - 1
    while (oldest > 1 && (await this.there(base, oldest - 1))) oldest--
    try {
      for (let one = oldest; one < generation; one++)
        await this.clear(base, one)
    } catch {
      // Left for the next write.
    }
    return generation
  }

  // Whether `generation`, just put in place, followed the record's newest,
  // and is not a name cleared long since. Every generation is cleared only
  // once a newer one is in place, oldest first: so the one before still
  // there means this name was not cleared to make room for a newer one.
  // The first has none before it, and the directory says.
  private async newest(base: string, generation: number) {
    if (generation === 1)
      return (await this.generations(base))[0].generation === 1
    return this.there(base, generation - 1)
  }

  // Whether a generation's file is there, written or kept.
  private async there(base: string, generation: number) {
    for (const ending of ['json', 'unsaved'])
      if (await present(`${base}.${generation}.${ending}`, this.busyFor))
        return true
    return false
  }

  // Removes a generation's files.
  private async clear(base: string, generation: number) {
    for (const ending of ['json', 'unsaved'])
      await rm(`${base}.${generation}.${ending}`, { force: true })
  }

  // Remembers a record's newest generation, as the most recently used.
  private remember(base: string, generation: number) {
    this.known.delete(base)
    this.known.set(base, { generation, at: Date.now() })
    if (this.known.size > KNOWN_MOST)
      this.known.delete(this.known.keys().next().value!)
  }

  // Writes a synced temporary file and links it to the generation's name.
  private async link(
    record: OAuthRecord,
    expected: number,
    base: string,
    generation: number,
    text: string,
  ) {
    const temporary = `${base}.${generation}.${randomUUID()}.tmp`
    await writeSynced(temporary, text)
    try {
      await untilFree(
        () => link(temporary, `${base}.${generation}.json`),
        this.busyFor,
      )
    } catch (error) {
      // Taken by another writer of this generation, or, while this one slept,
      // cleared as superseded: either way this write lost.
      const code = String((error as NodeJS.ErrnoException).code)
      if (code === 'EEXIST' || code === 'ENOENT') {
        await rm(temporary, { force: true }).catch(ignore)
        throw new OAuthConflictError(record, expected)
      }
      if (
        noLinkCodes.includes(code) ||
        (code === 'EPERM' && process.platform !== 'win32')
      ) {
        this.unlinked = true
        await rm(temporary, { force: true }).catch(ignore)
        return this.create(record, expected, `${base}.${generation}.json`, text)
      }
      throw await this.keep(record, base, generation, temporary, error)
    }
    await rm(temporary, { force: true }).catch(ignore)
  }

  // Creates the generation's file, only if no one else has, and writes it in
  // place: for file systems without links.
  private async create(
    record: OAuthRecord,
    expected: number,
    name: string,
    text: string,
  ) {
    try {
      await writeSynced(name, text)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new OAuthConflictError(record, expected)
      throw new OAuthStorageError(`Could not save the ${record.kind} record`, {
        cause: error,
      })
    }
  }

  // Keeps a write that could not be linked where reads find it, and says
  // where it is: a rotated refresh token is not dropped while it can be kept.
  private async keep(
    record: OAuthRecord,
    base: string,
    generation: number,
    temporary: string,
    cause: unknown,
  ) {
    const kept = `${base}.${generation}.unsaved`
    const saved = await untilFree(
      () => rename(temporary, kept),
      this.busyFor,
    ).then(yes, no)
    if (!saved) await rm(temporary, { force: true }).catch(ignore)
    return new OAuthStorageError(
      saved
        ? `Could not save the ${record.kind} record; the new one is kept in ${kept}`
        : `Could not save the ${record.kind} record, nor keep the new one aside: it is lost`,
      { cause },
    )
  }

  // Makes the directory, or checks the one there, every time: one removed
  // or remounted since is made again. It must be this user's (or the process
  // root's) and writable by no one else, or a record could be swapped for
  // another's. One others can read is tightened.
  private async made() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const uid = process.getuid?.()
    // Windows, which has no owner ids or mode bits: its access list.
    if (uid === undefined) return windowsAccess(this.dir)
    const info = await stat(this.dir)
    if (uid !== 0 && info.uid !== uid)
      throw new OAuthStorageError(
        `${this.dir} belongs to another user; tokens are not kept there`,
      )
    // A setgid directory of one of this process's groups is shared with
    // that group on purpose; any other a group can write to is a mistake.
    const shared =
      (info.mode & 0o2000) !== 0 &&
      [process.getgid!(), ...process.getgroups!()].includes(info.gid)
    if (info.mode & 0o002 || (info.mode & 0o020 && !shared))
      throw new OAuthStorageError(
        `Others can write to ${this.dir}; tokens are not kept there (to share it with a group, make it setgid: chmod g+s)`,
      )
    const keep = shared ? 0o2770 : 0o700
    if (info.mode & 0o777 & ~keep) await chmod(this.dir, info.mode & keep)
  }

  // Forgets removals made a day ago or more, so removed records, a sign-in
  // each, do not pile up: this process's own (`base`'s `generation` the
  // newest), by name, looked for at most once a FORGET_EVERY; every file,
  // for those of processes that ended first, at most once a SWEEP_EVERY. A
  // file that cannot be read is left alone.
  private async forgetRemoved(base: string, generation: number) {
    this.removals.set(`${base}.${generation}.json`, Date.now())
    if (this.removals.size > KNOWN_MOST)
      this.removals.delete(this.removals.keys().next().value!)
    const now = Date.now()
    if (now - this.forgotAt < FORGET_EVERY) return
    this.forgotAt = now
    let paths = [...this.removals]
      .filter(([, at]) => now - at >= FORGET)
      .map(([path]) => path)
    paths.forEach((path) => this.removals.delete(path))
    if (now - this.sweptAt >= SWEEP_EVERY) {
      this.sweptAt = now
      const names = await this.all()
      paths = names
        .filter((name) => committed.test(name))
        .map((name) => join(this.dir, name))
      // What a writer killed part way left: no write takes an hour.
      await Promise.all(
        names
          .filter((name) => ownFile.exec(name)?.[3] === 'tmp')
          .map((name) =>
            clearIfOlder(join(this.dir, name), now - SWEEP_EVERY).catch(ignore),
          ),
      )
    }
    // One cleared meanwhile, or a link planted here, is left alone.
    await Promise.all(
      paths.map((path) => forgetIfRemoved(path, now).catch(ignore)),
    )
  }

  // Syncs the directory, so the link itself survives a power cut. Windows
  // cannot open a directory for this, and does not need to.
  private async synced() {
    if (process.platform === 'win32') return
    const directory = await open(this.dir, 'r')
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  }

  // The newest generation of a record, written or kept; at one generation,
  // the one written. Read, and checked against `record` if given; found in
  // `names`, the directory as just read, if given; else by name from the
  // generation last found, the directory read only if that cannot say.
  private async latest(
    base: string,
    record?: OAuthRecord,
    names?: string[],
  ): Promise<Envelope | undefined> {
    if (!names) {
      const found = await this.byName(base, record)
      if (found) return found.latest
    }
    const latest = await this.listed(base, record, names)
    if (latest) this.remember(base, latest.generation)
    else this.remember(base, 0)
    return latest
  }

  // The newest generation, read by name from the one last found: the
  // generations there are a run up to the newest (see `newest`), so the
  // first missing after one found ends it. The one last found may have been
  // cleared for a newer one; past that, or a file half written, the
  // directory says (undefined). A record found missing a moment ago is
  // missing still, if its first generations are.
  private async byName(base: string, record?: OAuthRecord) {
    const known = this.known.get(base)
    if (!known) return undefined
    const { generation: from, at } = known
    if (from === 0 && Date.now() - at >= ABSENT_FOR) return undefined
    let latest: Envelope | undefined
    for (let generation = Math.max(from, 1); ; generation++) {
      let stored = await this.readFile(
        `${base}.${generation}.json`,
        record,
        true,
      )
      if (stored === undefined)
        stored = await this.readFile(
          `${base}.${generation}.unsaved`,
          record,
          true,
        )
      if (stored === null) return undefined
      if (stored === undefined) {
        if (latest || generation > Math.max(from, 1)) break
        continue
      }
      latest = { ...stored, generation }
    }
    if (!latest) return from === 0 ? { latest } : undefined
    this.remember(base, latest.generation)
    return { latest }
  }

  // The newest generation, as the directory says.
  private async listed(
    base: string,
    record?: OAuthRecord,
    names?: string[],
  ): Promise<Envelope | undefined> {
    for (;;) {
      let cleared = false
      // The newest generation there is, read or not.
      let top: number | undefined
      const all = await this.generations(base, names)
      // Looked at again, the directory is read again.
      names = undefined
      for (const [index, { name, generation }] of all.entries()) {
        const stored = await this.readFile(
          join(this.dir, name),
          record,
          index < all.length - 1,
        )
        if (stored !== undefined) top ??= generation
        // Half written, or left so: the one before it is the record, at
        // this one's generation, so the next write goes past it.
        if (stored === null) continue
        if (stored) return { ...stored, generation: top! }
        // Cleared since it was listed, so a newer one is in place: look
        // again. One still listed that cannot be found is passed over.
        if (!(await this.all()).includes(name)) {
          cleared = true
          break
        }
      }
      if (!cleared) return undefined
    }
  }

  private async generations(base: string, names?: string[]) {
    const own = base.slice(this.dir.length + 1)
    return (names ?? (await this.all()))
      .map((name) => ({ name, file: ownFile.exec(name) }))
      .filter(({ file }) => file?.[1] === own && file[3] !== 'tmp')
      .map(({ name, file }) => ({
        name,
        generation: Number(file![2]),
        written: file![3] === 'json',
      }))
      .sort(
        (a, b) =>
          b.generation - a.generation || Number(b.written) - Number(a.written),
      )
  }

  // A record's file, checked; undefined if it is gone; null if it cannot be
  // parsed after a moment's wait and `passable` says an older one is there.
  private async readFile(
    path: string,
    record: OAuthRecord | undefined,
    passable: boolean,
  ): Promise<Envelope | null | undefined> {
    let stored: Envelope | undefined
    for (let attempt = 0; ; attempt++) {
      let text: string
      try {
        text = await untilFree(
          () => readFile(path, { encoding: 'utf8', flag: noLinks }),
          this.busyFor,
        )
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw new OAuthStorageError(`Could not read ${path}`, { cause: error })
      }
      stored = parse(text)
      // Perhaps still being written in place.
      if (stored || attempt === HALF_WRITTEN_TRIES) break
      await delay(25)
    }
    if (!stored && passable) return null
    if (!stored)
      throw new OAuthStorageError(`${path} is not a record this can read`, {
        unreadable: 'format',
      })
    // A later version may encrypt values, or add features a reader must
    // understand (`requires`, written only when there are any): either way
    // this one cannot use the record, and must not write over it.
    if (
      stored.format > FORMAT ||
      stored.encryption !== 'none' ||
      stored.requires !== undefined
    )
      throw new OAuthStorageError(
        `${path} was written by a newer supergateway; it is left as it is`,
        { unreadable: 'newer' },
      )
    if (
      record &&
      (stored.kind !== record.kind ||
        identity(stored.key) !== identity(record.key))
    )
      throw new OAuthStorageError(`${path} holds another record`)
    return stored
  }

  private async all(): Promise<string[]> {
    return readdir(this.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
  }

  // The file names say nothing about the record (an issuer, a user's id):
  // only a digest of it, so listing the directory gives nothing away.
  private base(record: OAuthRecord) {
    if (Object.values(record.key).some((value) => typeof value !== 'string'))
      throw new TypeError('Every field of an OAuth record key is a string')
    return join(this.dir, `${record.kind}-${recordId(record).slice(0, 32)}`)
  }
}

// A record's own files: written, kept from a failed save, or being written.
const ownFile =
  /^([a-z]+-[0-9a-f]{32})\.(\d+)\.(?:[0-9a-f-]{36}\.)?(json|unsaved|tmp)$/
// A record's files reads can find, by the record's name.
const committed = /^([a-z]+-[0-9a-f]{32})\.\d+\.(?:json|unsaved)$/

/**
 * A record's identity, the same for the same kind and key fields in any
 * order: what the file store names its files by, and what any other store
 * should key on, so that every store agrees on which record is which.
 */
export function recordId(record: OAuthRecord) {
  return createHash('sha256')
    .update(identity(record.key))
    .update(`\0${record.kind}`)
    .digest('hex')
}

// The same fields, in any order, are the same record.
const identity = (key: unknown) =>
  JSON.stringify(
    Object.entries(Object(key)).sort(([a], [b]) => (a < b ? -1 : 1)),
  )

// The generation a writer must name: that of the record, or 0 for none.
const live = (latest: Envelope | undefined) =>
  latest && !latest.removed ? latest.generation : 0

const ignore = () => {}
const yes = () => true
const no = () => false
// How many more times a file that does not parse is read, 25 ms apart.
const HALF_WRITTEN_TRIES = 8

// Removes a record's file if it says the record was removed, a day ago or
// more. A file too big to say so is not read.
async function forgetIfRemoved(path: string, now: number) {
  const info = await stat(path)
  if (now - info.mtimeMs < FORGET || info.size > REMOVAL_MOST) return
  const text = await readFile(path, { encoding: 'utf8', flag: noLinks })
  if (parse(text)?.removed) await rm(path, { force: true })
}

// Removes a file last written before `before` (ms since the epoch).
async function clearIfOlder(path: string, before: number) {
  if ((await lstat(path)).mtimeMs < before) await rm(path, { force: true })
}

// Whether a file is there (a link planted there counts: it is in the way).
// One that cannot be looked at, once a busy file has had `busyFor` ms to be
// let go (Windows: held open, or being deleted), is taken as there: then a
// write already in place is never said to have failed for it, and a run of
// generations is never cut short.
const present = (path: string, busyFor: number) =>
  untilFree(() => lstat(path), busyFor).then(
    yes,
    (error: NodeJS.ErrnoException) => error.code !== 'ENOENT',
  )

// Writes a new file, readable by its user only, and syncs it to disk.
async function writeSynced(path: string, text: string) {
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(text)
    await file.sync()
  } finally {
    await file.close()
  }
}

interface Envelope {
  format: number
  encryption?: unknown
  requires?: unknown
  kind: unknown
  key: unknown
  generation: number
  removed?: true
  value: unknown
}

// A record as this or a later format wrote it, or undefined.
const parse = (text: string): Envelope | undefined => {
  try {
    const stored = JSON.parse(text) as Partial<Envelope>
    return Number.isInteger(stored.format) &&
      Number.isInteger(stored.generation)
      ? (stored as Envelope)
      : undefined
  } catch {
    return undefined
  }
}
