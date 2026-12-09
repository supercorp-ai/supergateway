import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync } from 'node:fs'
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { busy, untilFree } from './busyFile.js'

/**
 * A lock across processes: the gateway, its per-connection children, replicas
 * on a shared volume and `supergateway oauth login` all refresh one OAuth
 * grant, and a rotating refresh token sent twice revokes the whole grant.
 *
 * Node has no kernel file lock, so this one is a directory that appears
 * whole (made aside, then renamed into place) holding an `owner` file, which
 * names the holder and never changes, and a `beat.<id>` file, which the
 * holder rewrites with a higher count while it holds it. A holder only ever
 * writes the file named for itself, so a late beat from one that lost the
 * lock lands beside the new holder's, never over it. A waiter takes the lock
 * over only once the count has not changed for a whole lease by the waiter's
 * own clock: no clocks are compared, so skew between hosts,
 * or between a laptop and its Docker VM, cannot make a live lock look dead,
 * and file times, which network volumes cache, are never read.
 *
 * Taking over moves the lock aside to a name made from what the waiter
 * watched, and leaves it there: a second waiter that watched the same
 * abandoned lock, and acts on it late, finds that name taken and moves
 * nothing, rather than moving aside the live lock made since.
 *
 * A holder can still be frozen past its lease (a laptop asleep) and wake to
 * find the lock gone. It is told: `signal` aborts once it notices, and
 * `check()` asks now. The store's generations catch whatever slips past both
 * (oauthStorage.ts): the lock keeps refreshes apart, fencing keeps writes.
 *
 * The protocol is locked [L]: every version sharing a store (unpinned
 * `npx` runs do, for years) must keep to it, or one takes another's live
 * lock. What it fixes:
 * - the lock is the directory `<path>`, made whole as `<path>.<id>.new` and
 *   renamed into place; taken over to `<path>.<name>.gone`, released
 *   through `<path>.<id>.done`; what is left of those is cleared after a day;
 * - in it, `owner` is JSON `{id, lease, beat}`, written once, never changed:
 *   the holder's id, its lease and how often it beats, in ms. Readers keep
 *   to the fields they know, so later versions may add more;
 * - `beat.<id>` holds the holder's count, a decimal number it raises, the
 *   file replaced whole, at least every `beat` ms;
 * - a waiter takes the lock over only after the count stayed the same for
 *   a lease: its own or the holder's, whichever is longer (the holder's up
 *   to MAX_LEASE), and its own if the owner file names none (as 4.5.0's
 *   pre-releases wrote it). So a later version may lengthen its lease, for
 *   a slow network volume, without older waiters taking its locks; it must
 *   still beat at least every 10 s, which those pre-releases expect. Past
 *   its wait, a waiter goes on waiting for a holder with a longer lease
 *   only while that holder has stopped beating, until it takes it over;
 * - a holder beats at least three times a lease, so a beat late by one
 *   interval never makes a live lock look abandoned.
 */
export interface FileLockOptions {
  /** How long the owner file may stay unchanged before the lock is taken over, in ms. */
  lease?: number
  /** How long to wait for the lock, counted from the call, in ms. */
  wait?: number
  /** How often a waiter looks again, in ms. */
  poll?: number
  /**
   * Stops the wait (never the holding): it rejects with the signal's
   * reason, with nothing taken and nothing run.
   */
  signal?: AbortSignal
  /** @internal A monotonic clock in ms, for tests. */
  clock?: () => number
}

export interface HeldLock {
  /** Aborts once the holder notices the lock was taken from it. */
  readonly signal: AbortSignal
  /** Throws unless the lock is still this holder's, read from the file now. */
  check(): Promise<void>
}

/** Another holder kept the lock for as long as this one was to wait. */
export class LockBusyError extends Error {
  /** `waited`: how long it was waited for, in ms. */
  constructor(path: string, waited: number) {
    super(`Waited ${waited} ms for the lock ${path}`)
    this.name = 'LockBusyError'
  }
}

/** The lock was taken from its holder, who should not act on what it guarded. */
export class LockLostError extends Error {
  constructor(path: string) {
    super(`The lock ${path} was taken over while it was held`)
    this.name = 'LockLostError'
  }
}

/** The owner file, as a holder writes it [L]. */
interface OwnerFile {
  id: string
  /** The holder's lease, in ms: how long its count may stay the same. */
  lease: number
  /** How often it raises its count, in ms. */
  beat: number
}

/** What a waiter sees of a holder: its owner file's id and lease, and its count. */
interface Owner {
  id: unknown
  count: number
  lease: unknown
  beat: unknown
}

/**
 * The longest lease a waiter gives a holder that asks for more than its
 * own, in ms: an owner file that says more (by mistake, or garbled) holds
 * everyone up no longer than this.
 */
export const MAX_LEASE = 10 * 60 * 1000

// Callers in this process take turns here, so they never poll each other.
const turns = new Map<string, Promise<unknown>>()
// The locks this async context holds: taking one again would wait forever.
const holding = new AsyncLocalStorage<ReadonlySet<string>>()
// The locks this process holds, released on the way out if it exits holding
// them. Node runs 'exit' for process.exit(), which the gateway's own SIGINT
// and SIGTERM handlers call (onSignals.ts); a command that holds locks must
// stop that way too, or a stopped one holds everyone up a lease.
const held = new Map<string, string>()
let exitHook = false

export function withFileLock<T>(
  path: string,
  fn: (lock: HeldLock) => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  if (holding.getStore()?.has(path))
    return Promise.reject(
      new Error(`The lock ${path} is already held by this caller`),
    )
  const settings = {
    lease: options.lease ?? 30000,
    wait: options.wait ?? 60000,
    poll: options.poll ?? 25,
    signal: options.signal,
    clock: options.clock ?? (() => performance.now()),
  }
  const deadline = settings.clock() + settings.wait
  // A turn settles but never rejects, so the queue goes on after a failure.
  const previous = turns.get(path) ?? Promise.resolve()
  const mine = untilTurn(previous, settings.signal).then(() =>
    holding.run(new Set([...(holding.getStore() ?? []), path]), () =>
      take(path, fn, settings, deadline),
    ),
  )
  // One that stopped waiting still holds the queue until the turn before
  // it ends: the next one waits for that one, never beside it.
  const settled = Promise.all([previous, mine.catch(ignore)]).then(ignore)
  turns.set(path, settled)
  void settled.then(() => {
    if (turns.get(path) === settled) turns.delete(path)
  })
  return mine
}

type Settings = Required<Omit<FileLockOptions, 'signal'>> &
  Pick<FileLockOptions, 'signal'>

// Once the turn before this one ends; or, if `signal` aborts first, at once,
// with its reason.
function untilTurn(previous: Promise<unknown>, signal?: AbortSignal) {
  if (!signal) return previous
  return new Promise<void>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) return stop()
    signal.addEventListener('abort', stop, { once: true })
    void previous.then(() => {
      signal.removeEventListener('abort', stop)
      resolve()
    })
  })
}

async function take<T>(
  path: string,
  fn: (lock: HeldLock) => Promise<T>,
  settings: Settings,
  deadline: number,
): Promise<T> {
  const id = randomUUID()
  const watch = new Watch(settings)
  const { signal } = settings
  while (!(await made(path, id, settings.lease))) {
    if (watch.abandoned(await ownerOf(path, settings.lease / 3)))
      await takeOver(path, watch.observed, settings)
    // Past the wait, a holder with a longer lease is waited for only while
    // it has stopped beating: else a waiter that gives up first would never
    // take over its lock, should it be abandoned. One seen beating is live,
    // and refused then.
    const now = settings.clock()
    if (now >= deadline && !watch.stopped(deadline))
      throw new LockBusyError(path, Math.round(now - deadline + settings.wait))
    await delay(settings.poll, undefined, { signal }).catch(() => {
      throw signal!.reason
    })
  }
  holdOnExit(path, id)
  const lost = new AbortController()
  // Lost only if the lock is gone or another's: a file that cannot be read
  // now (busy, too many open) is an error, not a loss.
  const check = async () => {
    if ((await ownerOf(path, settings.lease / 3))?.id !== id) {
      lost.abort(new LockLostError(path))
      throw lost.signal.reason
    }
  }
  let beat = 0
  let renewing: Promise<void> = Promise.resolve()
  const renew = setInterval(() => {
    renewing = check().then(
      () =>
        untilFree(() => writeBeat(path, id, ++beat), settings.lease / 3).catch(
          ignore,
        ),
      ignore,
    )
  }, settings.lease / 3)
  renew.unref()
  try {
    return await fn({ signal: lost.signal, check })
  } finally {
    clearInterval(renew)
    // A beat still being written would land in whatever lock is there next.
    await renewing
    await release(path, id, settings.lease).catch(ignore)
    // Only now: an exit while it was being let go still lets it go.
    held.delete(path)
  }
}

// What a waiter has seen of the owner file, and since when, by its own
// clock. An owner it cannot read counts as one more state: a lock left with
// none (a crash, a hand-made directory) is taken over after a lease too.
class Watch {
  observed: Partial<Owner> | undefined
  /** The lease given the holder last seen. */
  lease: number
  /** How often the holder last seen beats, as far as is believed. */
  private beat: number
  private seen: string | undefined
  private since = 0
  private last = 0
  /** How many owners and counts it has seen, the first included. */
  private states = 0
  /** When it last saw the owner or its count change. */
  private changed = 0

  constructor(private readonly settings: Settings) {
    this.lease = settings.lease
    this.beat = settings.lease / 3
  }

  // Whether the same owner, at the same count, has been seen for a lease.
  // A waiter that was itself asleep saw nothing meanwhile, and starts over.
  abandoned(owner: Partial<Owner> | undefined) {
    const now = this.settings.clock()
    const away = now - this.last > this.settings.lease / 2
    this.last = now
    const seen = said(owner)
    if (away || seen !== this.seen) {
      // Away, it starts the lease over, but has not seen the holder beat.
      if (seen !== this.seen) {
        this.states++
        this.changed = now
      }
      this.observed = owner
      this.seen = seen
      this.since = now
      this.lease = honoured(owner?.lease, this.settings.lease)
      this.beat = beating(owner?.beat, this.lease)
      return false
    }
    return now - this.since >= this.lease
  }

  // Whether a holder given a longer lease than the waiter's own had stopped
  // beating by `deadline`: not seen to beat since the first look, or not
  // for longer than it beats.
  stopped(deadline: number) {
    return (
      this.lease > this.settings.lease &&
      (this.states === 1 || this.changed <= deadline - this.beat)
    )
  }
}

// The lease a waiter gives a holder: the one in its owner file where that
// is longer than the waiter's own, up to MAX_LEASE; else its own, as for
// an owner file that names none.
const honoured = (theirs: unknown, own: number) =>
  typeof theirs === 'number' && theirs > own ? Math.min(theirs, MAX_LEASE) : own

// How often a holder beats: as its owner file says, up to three times its
// lease, which every holder beats at least; else (none said, as by 4.5.0's
// pre-releases, or one that is no length) three times its lease. Only how
// long a waiter goes on past its wait hangs on it, never a takeover.
const beating = (said: unknown, lease: number) =>
  typeof said === 'number' && said > 0 ? Math.min(said, lease / 3) : lease / 3

// Makes the lock whole, owner file and all, aside, then renames it into
// place: renaming a directory onto one that exists, and is not empty, fails
// everywhere, so only one maker gets it and no one sees it half made.
async function made(path: string, id: string, lease: number) {
  const staging = `${path}.${id}.new`
  await mkdir(staging)
  const owner: OwnerFile = { id, lease, beat: lease / 3 }
  try {
    await writeFile(join(staging, 'owner'), JSON.stringify(owner))
    await writeBeat(staging, id, 0)
    await rename(staging, path)
    return true
  } catch (error) {
    // Taken by another: renaming onto a directory that is not empty fails
    // with ENOTEMPTY or EEXIST, or on Windows EPERM, as a file briefly held
    // open by a scanner also does. All mean try again. Anything else (no
    // permission, a full disk) would never clear.
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOTEMPTY' || code === 'EEXIST' || busy(error)) return false
    throw error
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

// Moves the abandoned lock aside, to a name made from what was watched, and
// leaves it there: a waiter that watched the same lock and comes late cannot
// move a live one aside to that name, which is taken (a directory cannot be
// renamed onto one that is not empty). A lock with no owner has no name of
// its own, and is moved to a fresh one. One taken meanwhile, live, is put
// back if its place is still free; if not, its holder finds it gone at its
// next check and stops.
async function takeOver(
  path: string,
  watched: Partial<Owner> | undefined,
  settings: Settings,
) {
  const name = watched
    ? createHash('sha256').update(said(watched)).digest('hex').slice(0, 32)
    : randomUUID()
  const aside = `${path}.${name}.gone`
  const moved = await untilFree(() => rename(path, aside), settings.lease).then(
    yes,
    no,
  )
  if (!moved) return
  const there = await ownerOf(aside, settings.lease / 3).catch(() => null)
  if (there === null || said(there) !== said(watched))
    return rename(aside, path).catch(ignore)
  if (!watched) await rm(aside, { recursive: true, force: true })
  // Dated now, so it is kept a day from now, not from its last beat.
  else await writeFile(join(aside, 'gone'), '').catch(ignore)
  await clearLeftovers(path)
}

// What locks left behind long ago: abandoned locks moved aside, and the
// remains of processes killed while making or releasing one. A day is long
// past any lease, and any waiter still acting on what it saw then.
async function clearLeftovers(path: string) {
  const now = Date.now()
  const own = basename(path)
  const parent = dirname(path)
  const names = await readdir(parent)
  await Promise.all(
    names
      .filter(
        (name) =>
          name.startsWith(`${own}.`) && /\.(?:gone|done|new)$/.test(name),
      )
      .map(async (name) => {
        const left = join(parent, name)
        const info = await stat(left).catch(() => undefined)
        if (info && now - info.mtimeMs > LEFTOVER)
          await rm(left, { recursive: true, force: true }).catch(ignore)
      }),
  )
}

/** How old what a lock left behind must be to be cleared, in ms. */
export const LEFTOVER = 24 * 3600 * 1000

// Removes the lock if it is still this holder's, by moving it aside first so
// a lock taken over in between is not the one removed. On Windows a waiter
// reading the owner file can hold the move up for a moment: it is retried.
// The owner is read in one go, so no file in the lock is left open across a
// wait: a process that exits meanwhile can still move it aside on its way
// out, which Windows refuses while any file in it is open.
async function release(path: string, id: string, budget: number) {
  const owner = await untilFree(async () => ownerNow(path), budget)
  if (owner?.id !== id) return
  const aside = `${path}.${id}.done`
  await untilFree(() => rename(path, aside), budget)
  if ((await ownerOf(aside, budget).catch(() => undefined))?.id === id)
    await rm(aside, { recursive: true, force: true })
  else await rename(aside, path).catch(ignore)
}

function holdOnExit(path: string, id: string) {
  held.set(path, id)
  if (exitHook) return
  exitHook = true
  process.on('exit', releaseHeld)
}

/**
 * Releases, at once, every lock this process holds and still owns: what it
 * does on its way out. Exported for tests, which cannot exit to see it.
 */
export function releaseHeld() {
  for (const [path, id] of held)
    try {
      if (parseOwner(readFileSync(join(path, 'owner'), 'utf8'))?.id !== id)
        continue
      const aside = `${path}.${id}.done`
      renameSync(path, aside)
      rmSync(aside, { recursive: true, force: true })
    } catch {
      // Exiting: a lock left behind is taken over after its lease.
    }
}

// The holder's count, in the file named for it, replaced whole.
async function writeBeat(dir: string, id: string, beat: number) {
  const temporary = join(dir, `beat.${id}.${randomUUID()}`)
  await writeFile(temporary, String(beat))
  await rename(temporary, join(dir, `beat.${id}`))
}

// Who holds the lock, its lease and its count, or undefined if there is no
// owner. A count that is missing is one more state a waiter watches. A file
// there that cannot be read (busy on Windows past `budget`, too many files
// open) throws: it is no answer either way.
async function ownerOf(
  dir: string,
  budget: number,
): Promise<Partial<Owner> | undefined> {
  const owner = parseOwner(await readIfThere(join(dir, 'owner'), budget))
  if (typeof owner?.id !== 'string') return owner && { id: owner.id }
  const beat = await readIfThere(join(dir, `beat.${owner.id}`), budget)
  return {
    id: owner.id,
    count: beat === '' ? undefined : Number(beat),
    lease: owner.lease,
    beat: owner.beat,
  }
}

// Who holds the lock, read at once. No owner file throws, as any failure to
// read it does: either way the lock is not this holder's to remove.
const ownerNow = (dir: string) =>
  parseOwner(readFileSync(join(dir, 'owner'), 'utf8'))

// A file's text, or '' if there is no such file.
const readIfThere = (path: string, budget: number) =>
  untilFree(() => readFile(path, 'utf8'), budget).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    },
  )

// What an owner file says. It is only compared with what a holder wrote,
// never trusted, so it is not checked: one of another shape matches no
// holder, and is taken over after a lease like any other.
function parseOwner(text: string): Partial<OwnerFile> | undefined {
  try {
    return Object(JSON.parse(text)) as Partial<OwnerFile>
  } catch {
    return undefined
  }
}

// What a waiter compares: a count that is not a number (NaN) still equals
// itself here, so a lock with a garbled count is taken over too.
const said = (owner: Partial<Owner> | undefined) =>
  owner ? `${String(owner.id)} ${owner.count}` : ''

const yes = () => true
const no = () => false
const ignore = () => {}
