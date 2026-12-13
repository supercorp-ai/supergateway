import type { Logger } from '../types.js'

/**
 * A server's processes for one entry (or one combined server): how many run,
 * which are kept for the next client, and when one is replaced. The rules
 * are `processSharing` and the settings around it; what a process speaks
 * (the handshake a reused one has made, the messages of several clients on
 * a shared one) is the business of the peers built on a pool.
 *
 * An exclusive pool (`none`, `sequential`) leases each process to one client
 * at a time; a shared one (`all`) gives each to every client it takes. Either
 * way a process lives in a slot. A shared slot outlives its process, which a
 * restart replaces, so the clients on it stay where they are.
 */

/** What a pool needs of a process. */
export interface PoolProcess {
  /** Its process id, to measure its memory; none if it never started. */
  readonly pid: number | undefined
  /** Stops it; resolves once it is gone. */
  stop(): Promise<void>
  /** Called once, when it ends by itself or is stopped. */
  onExit(listener: () => void): void
}

export interface PoolSettings {
  /** How many processes may run at once; unlimited when unset. */
  max?: number
  /** How many are started up front and kept running. */
  min: number
  /** How long an idle process is kept, when processes are reused. */
  idleTimeout?: number
  /** How many leases may wait for a process; unlimited when unset. */
  maxQueued?: number
  /** How long a lease waits for a process before it is refused. */
  queueTimeout: number
  /** Uses (leases, or clients on a shared process) before it is replaced. */
  maxUses?: number
  /** How long a process serves before it is replaced. */
  maxAge?: number
  /** Megabytes a process may use; past it, it is stopped. */
  maxMemory?: number
  /** Whether a process that ends by itself is started again. */
  restart: boolean
}

/** Why a client got no process: the cap was reached and stayed reached. */
export class PoolBusy extends Error {
  constructor(
    message: string,
    /** Seconds after which a retry may find a process: `Retry-After`. */
    readonly retryAfter: number,
  ) {
    super(message)
  }
}

/** A lease's client left, or the gateway is stopping. */
export class PoolAborted extends Error {}

/** A place for a process: a shared slot can see its process replaced. */
export interface Slot<P extends PoolProcess> {
  /** The process now in the slot. */
  readonly process: P
  /** The handshake it has made, once it has: reused only for the same. */
  key: string | undefined
}

export interface Lease<P extends PoolProcess> {
  readonly slot: Slot<P>
  /** Whether the process was started for this lease, rather than kept. */
  readonly fresh: boolean
  /**
   * Done with the process. `reusable` says it owes nothing and can serve
   * another client; a leased process is otherwise stopped.
   */
  release(reusable: boolean): void
}

/**
 * Room under the cap for one client, before it is known which process will
 * serve it: a session is admitted when it connects, but its handshake, which
 * decides which kept process fits, comes later.
 */
export interface Reservation<P extends PoolProcess> {
  /**
   * The process for this handshake: a kept one that made it, or a new one;
   * for a client, one of its partition only.
   */
  bind(key: string | undefined, client?: PoolClient): Lease<P>
  /** Not needed after all: the room goes to the next client. */
  cancel(): void
}

// Restarts allowed within the window before a pool gives up on a process.
export const RESTART_LIMIT = 5
export const RESTART_WINDOW_MS = 60_000
// The first restart's wait, doubled after each one up to the last.
export const RESTART_BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000]
// How often a process's memory is measured, when it has a limit.
export const MEMORY_SAMPLE_MS = 5000

interface Held<P extends PoolProcess> extends Slot<P> {
  process: P
  /** A partitioned process's env, which a restart starts it with again. */
  env?: Record<string, string>
  /** The partition it is kept to, whose restarts it counts against. */
  partition?: string
  /** Leases, or clients on a shared process, holding it now. */
  holders: number
  uses: number
  retired: boolean
  idle?: NodeJS.Timeout
  ageTimer?: NodeJS.Timeout
}

interface Waiter<P extends PoolProcess> {
  resolve: (reservation: Reservation<P>) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
  cleanup: () => void
}

export interface PoolOptions<P extends PoolProcess> {
  /**
   * Starts a process: with a client's env, for a process kept to that
   * client's partition, or as configured.
   */
  spawn: (env?: Record<string, string>) => P
  /** Whether every client shares the processes (`all`). */
  shared: boolean
  /** Whether a released process is kept for the next client (`sequential`). */
  reuse: boolean
  settings: PoolSettings
  logger: Logger
  /** Names the pool in its log lines: the entry, or entry and server. */
  label: string
  /** A process's memory in MB, if it can be told. */
  memoryOf?: (pid: number) => Promise<number | undefined>
  /** A shared slot's new process, after a restart. */
  replaced: (slot: Slot<P>) => void
  /** A shared slot the pool gave up on: its clients are on their own. */
  lost: (slot: Slot<P>) => void
  /** Waits before each restart, in order; the last repeats. */
  backoff?: number[]
  /** How long restarts are counted for. */
  restartWindowMs?: number
  /** How often memory is measured. */
  memorySampleMs?: number
}

/**
 * Who a process may serve, when the library's serverProcess hook said: only
 * clients of the same partition, and started with its env.
 */
export interface PoolClient {
  partition: string
  env: Record<string, string>
}

// How long a process kept to one client's partition, or to one protocol
// version, waits for another client, when processIdleTimeout doesn't say:
// such processes are not the ones minProcesses keeps, and none may be held
// forever.
export const PARTITION_IDLE_MS = 60_000

// A key within a client's partition. Without a client, keys are as always,
// and a process nobody has claimed (one started up front) is anyone's.
const within = (key: string | undefined, client?: PoolClient) =>
  // A key that is undefined is "undefined" there: still the partition's own.
  client ? `${client.partition}\0${key}` : key

// A shared pool's keys are an era (`legacy`, `modern`), or an era and the
// protocol version its processes made their handshake at
// (`legacy:<version>`), each within a partition if it has one. A version's
// processes are its era's: they count with it against `max`, stand in for
// it when the cap is reached, and stop once idle. A partition's name may
// hold anything, so only a version after it is cut.
const eraOf = (key: string | undefined) => String(key).replace(/:[^:\0]*$/, '')
const isVersion = (key: string | undefined) => eraOf(key) !== String(key)

// Whether a client may claim a process started up front that no client has
// claimed: anyone without a partition, as always, and a partition's client
// that needs no env of its own, since such a process has served no one and
// was started as configured. One that needs its env never gets a process
// started without it.
const mayClaim = (client?: PoolClient) =>
  !client || Object.keys(client.env).length === 0

export class ProcessPool<P extends PoolProcess> {
  private readonly held = new Set<Held<P>>()
  private readonly waiting: Waiter<P>[] = []
  // Room given to clients that have not yet bound a process.
  private reserved = 0
  // Restarts within the window, by partition: a client key's processes
  // count against their own, so they can't use up everyone else's.
  private readonly restarts = new Map<string | undefined, number[]>()
  // Partitions given up on, until when.
  private readonly givenUp = new Map<string, number>()
  private restarted = 0
  private memoryTimer?: NodeJS.Timeout
  private closed = false
  /** Whether restarts have failed past their limit: no new clients. */
  unhealthy = false

  constructor(private readonly options: PoolOptions<P>) {}

  /** How many processes run now: busy, idle and starting. */
  get size() {
    return this.held.size
  }

  /** How many leases wait for a process. */
  get queued() {
    return this.waiting.length
  }

  /** Its processes kept with no client, waiting clients and restarts so far. */
  get snapshot() {
    return {
      idle: [...this.held].filter((slot) => slot.holders === 0).length,
      queued: this.waiting.length,
      restarts: this.restarted,
      unhealthy: this.unhealthy,
    }
  }

  private get settings() {
    return this.options.settings
  }

  // Busy processes and reservations against the cap. An idle process never
  // keeps a client out: it is reused, or stopped to make room.
  private get full() {
    const { max } = this.settings
    const busy = [...this.held].filter((slot) => slot.holders > 0).length
    return max !== undefined && busy + this.reserved >= max
  }

  private get window() {
    return this.options.restartWindowMs ?? RESTART_WINDOW_MS
  }

  /** Starts the processes kept from the start (`min`). */
  prestart() {
    this.refill()
  }

  /**
   * Room for one client under the cap, now or once some is freed; refused
   * when too many already wait, the wait is too long, or the client leaves.
   */
  reserve(signal?: AbortSignal): Promise<Reservation<P>> {
    if (this.closed) return Promise.reject(new PoolAborted('Shutting down'))
    if (!this.full) return Promise.resolve(this.grant())
    return this.wait(signal)
  }

  /**
   * Room for one client now, or why not: a session lasts too long for
   * another client to wait for its room.
   */
  tryReserve(): Reservation<P> {
    if (this.closed) throw new PoolAborted('Shutting down')
    if (this.full)
      throw new PoolBusy(
        `${this.options.label}: every server process is busy (maxProcesses ${this.settings.max})`,
        1,
      )
    return this.grant()
  }

  /** A process for one client alone, with this handshake. */
  async lease(key: string | undefined, signal?: AbortSignal) {
    return (await this.reserve(signal)).bind(key)
  }

  /**
   * A shared process for one more client: one started up front and not yet
   * claimed, a new one while there are fewer than `max` (one by default) for
   * this handshake, or else the least busy of them.
   */
  share(
    given: string | undefined,
    client?: PoolClient,
    leaving?: Slot<P>,
  ): Lease<P> {
    const key = within(given, client)
    if (this.closed) throw new PoolAborted('Shutting down')
    // Given up on with the server's own env: clients of a key or env of
    // their own have budgets of their own, and are not refused for it.
    if (this.unhealthy && !client)
      throw new PoolBusy(
        `${this.options.label}: the server keeps stopping; not taking clients`,
        Math.ceil(this.window / 1000),
      )
    const until = client && this.givenUp.get(client.partition)
    if (until !== undefined) {
      if (Date.now() < until)
        throw new PoolBusy(
          `${this.options.label}: the server keeps stopping for this client; not taking it for now`,
          Math.ceil((until - Date.now()) / 1000),
        )
      this.givenUp.delete(client!.partition)
    }
    const open = [...this.held].filter(
      (slot) =>
        !slot.retired &&
        ((mayClaim(client) && slot.key === undefined) || slot.key === key),
    )
    const unclaimed = open.find((slot) => slot.key === undefined)
    if (unclaimed) return this.take(unclaimed, key, false, client)
    const least = () => open.reduce((a, b) => (b.holders < a.holders ? b : a))
    if (open.length >= (this.settings.max ?? 1))
      return this.take(least(), key, false)
    // Without partitions, as always: a new process per handshake up to max,
    // with a version's processes counted together with their era's. Past
    // it, the client shares one of its key's, or an idle one of its era
    // makes way, or it shares the least busy of its era: never refused.
    if (!client && !this.partitioned) {
      if (this.roomInEra(key)) return this.take(this.start(key), key, true)
      if (open.length > 0) return this.take(least(), key, false)
      if (this.stopIdle(leaving, key))
        return this.take(this.start(key), key, true)
      // The era is full of busy processes: the client shares one of them.
      return this.take(this.leastOfEra(key)!, undefined, false)
    }
    // With them, max counts every process of the server: room comes from an
    // idle one, or this client shares its partition's least busy (of its
    // key, or else of its era), or waits.
    if (this.roomForOne(leaving))
      return this.take(this.start(key, client), key, true)
    if (open.length > 0) return this.take(least(), key, false)
    const kin = this.leastOfEra(key)
    if (kin) return this.take(kin, undefined, false)
    throw new PoolBusy(
      `${this.options.label}: every server process is busy (maxProcesses ${this.settings.max})`,
      1,
    )
  }

  // Whether any process is kept to a partition.
  private get partitioned() {
    return [...this.held].some((slot) => slot.env !== undefined)
  }

  // Whether the era of a shared key may have one more process: `max` counts
  // all of an era's, whatever version they made their handshake at.
  private roomInEra(key: string | undefined) {
    const { max } = this.settings
    if (max === undefined) return true
    const era = [...this.held].filter(
      (slot) => !slot.retired && eraOf(slot.key) === eraOf(key),
    )
    return era.length < max
  }

  // Whether a process is idle: no client holds it, or only the one asking,
  // which is leaving it (a client moving to a process of its version).
  private idle(slot: Held<P>, leaving?: Slot<P>) {
    return slot.holders === (slot === leaving ? 1 : 0)
  }

  // Stops an idle process of the key's era, if there is one, to make room.
  private stopIdle(leaving: Slot<P> | undefined, key: string | undefined) {
    const idle = [...this.held].find(
      (slot) => this.idle(slot, leaving) && eraOf(slot.key) === eraOf(key),
    )
    if (!idle) return false
    this.remove(idle)
    void idle.process.stop()
    return true
  }

  // The least busy process of the key's era (and partition), if any.
  private leastOfEra(key: string | undefined) {
    const kin = [...this.held].filter(
      (slot) => !slot.retired && eraOf(slot.key) === eraOf(key),
    )
    return kin.length
      ? kin.reduce((a, b) => (b.holders < a.holders ? b : a))
      : undefined
  }

  private grant(): Reservation<P> {
    this.reserved++
    let used = false
    const done = () => {
      if (used) return false
      used = true
      this.reserved--
      return true
    }
    return {
      bind: (given, client) => {
        const key = within(given, client)
        if (!done()) throw new Error('A reservation is bound once')
        const kept = this.options.reuse
          ? this.idleFor(key, mayClaim(client))
          : undefined
        if (kept) return this.take(kept, key, false, client)
        // Busy and reserved processes are within the cap, so when the pool
        // holds as many as it may, one of them is idle and can go.
        const { max } = this.settings
        if (max !== undefined && this.held.size >= max) this.evictIdle()
        return this.take(this.start(key, client), key, true)
      },
      cancel: () => {
        if (done()) this.serveWaiting()
      },
    }
  }

  // An idle, reusable process that made this handshake, or none yet.
  private idleFor(key: string | undefined, unclaimed: boolean) {
    const idle = [...this.held].filter(
      (slot) => slot.holders === 0 && !slot.retired,
    )
    return (
      idle.find((slot) => slot.key !== undefined && slot.key === key) ??
      (unclaimed ? idle.find((slot) => slot.key === undefined) : undefined)
    )
  }

  // Whether there is room under the cap for one more process: there is, or
  // an idle one is stopped to make it.
  private roomForOne(leaving?: Slot<P>) {
    const { max } = this.settings
    if (max === undefined || this.held.size < max) return true
    const idle = [...this.held].find((slot) => this.idle(slot, leaving))
    if (!idle) return false
    this.remove(idle)
    void idle.process.stop()
    return true
  }

  // Stops an idle process to make room for another. Only `bind` asks, when
  // the pool holds as many as it may: busy and reserved are within the cap,
  // so one of them is idle.
  private evictIdle() {
    const idle = [...this.held].find((slot) => slot.holders === 0)!
    this.remove(idle)
    void idle.process.stop()
  }

  private start(key: string | undefined, client?: PoolClient): Held<P> {
    const slot: Held<P> = {
      process: this.options.spawn(client?.env),
      env: client?.env,
      partition: client?.partition,
      key,
      holders: 0,
      uses: 0,
      retired: false,
    }
    this.held.add(slot)
    this.watch(slot)
    const { maxAge } = this.settings
    if (maxAge !== undefined)
      slot.ageTimer = setTimeout(() => this.retire(slot, 'its age'), maxAge)
    this.sampleMemory()
    return slot
  }

  // What happens when a slot's process ends by itself. One the pool stops
  // has left its slot first, so only a failure gets here.
  private watch(slot: Held<P>) {
    slot.process.onExit(() => {
      if (this.closed || !this.held.has(slot)) return
      const { restart, min } = this.settings
      if (this.options.shared) {
        // A shared slot keeps its clients: its process is started again.
        if (restart && !slot.retired)
          this.afterBackoff(
            slot.partition,
            () => {
              // Stopped while it waited (idle, evicted, retired): not again.
              if (!this.held.has(slot)) return
              slot.process = this.options.spawn(slot.env)
              this.watch(slot)
              this.options.replaced(slot)
            },
            () => {
              this.remove(slot)
              this.options.lost(slot)
            },
          )
        else {
          this.remove(slot)
          this.options.lost(slot)
        }
        return
      }
      // A leased process's client failed with it: the slot goes, and a
      // process kept from the start is replaced, after the same backoff.
      this.remove(slot)
      if (restart && this.held.size < min)
        this.afterBackoff(
          undefined,
          () => this.refill(),
          () => {},
        )
      this.serveWaiting()
    })
  }

  // Runs `again` after the restart backoff, or `giveUp` once restarts have
  // failed too often: the pool is then unhealthy, or, for a partition, its
  // clients are refused for the window.
  private afterBackoff(
    partition: string | undefined,
    again: () => void,
    giveUp: () => void,
  ) {
    const now = Date.now()
    // Only restarts within the window count, and only partitions with some
    // are kept: one per key ever seen would grow for good.
    this.restarts.forEach((times, key) => {
      while (times.length && now - times[0] > this.window) times.shift()
      if (!times.length) this.restarts.delete(key)
    })
    this.givenUp.forEach((until, key) => {
      if (now >= until) this.givenUp.delete(key)
    })
    const restarts = this.restarts.get(partition) ?? []
    this.restarts.set(partition, restarts)
    if (restarts.length >= RESTART_LIMIT) {
      this.restarts.delete(partition)
      if (partition === undefined) {
        this.options.logger.error(
          `${this.options.label}: the server stopped ${RESTART_LIMIT + 1} times within ${this.window / 1000} s; not starting it again`,
        )
        this.unhealthy = true
      } else {
        this.options.logger.error(
          `${this.options.label}: the server stopped ${RESTART_LIMIT + 1} times within ${this.window / 1000} s for one serverProcess key; not taking that key's clients for ${this.window / 1000} s`,
        )
        this.givenUp.set(partition, now + this.window)
      }
      giveUp()
      return
    }
    const backoff = this.options.backoff ?? RESTART_BACKOFF_MS
    const wait = backoff[Math.min(restarts.length, backoff.length - 1)]
    restarts.push(now)
    this.restarted++
    this.options.logger.error(
      `${this.options.label}: the server stopped; starting it again in ${wait} ms`,
    )
    setTimeout(() => {
      if (!this.closed) again()
    }, wait).unref()
  }

  private take(
    slot: Held<P>,
    key: string | undefined,
    fresh: boolean,
    client?: PoolClient,
  ): Lease<P> {
    clearTimeout(slot.idle)
    // A process started up front, claimed by a partition's client: its
    // partition's from now on, as one started for it would be.
    if (client && slot.key === undefined) {
      slot.partition = client.partition
      slot.env = client.env
    }
    slot.holders++
    slot.uses++
    if (key !== undefined) slot.key = key
    const { maxUses } = this.settings
    if (maxUses !== undefined && slot.uses >= maxUses)
      // Serves this client, then no other: replaced once it is free.
      slot.retired = true
    let released = false
    return {
      slot,
      fresh,
      release: (reusable: boolean) => {
        if (released) return
        released = true
        this.release(slot, reusable)
      },
    }
  }

  private release(slot: Held<P>, reusable: boolean) {
    slot.holders--
    // Gone already: it ended, or was stopped for its memory.
    if (!this.held.has(slot)) return
    if (this.options.shared) {
      if (slot.holders > 0) return
      if (slot.retired) this.stopSlot(slot)
      // A partition's process, or a version's, with no client left waits a
      // while for one.
      else if (slot.env || isVersion(slot.key)) this.idleThenStop(slot)
      return
    }
    if (!this.options.reuse || !reusable || slot.retired) {
      this.stopSlot(slot)
      return
    }
    const { idleTimeout, min } = this.settings
    if (slot.env) this.idleThenStop(slot)
    else if (idleTimeout !== undefined)
      slot.idle = setTimeout(() => {
        if (this.held.size > min) this.stopSlot(slot)
      }, idleTimeout)
    // Kept, and the room it held is free for a waiting client.
    this.serveWaiting()
  }

  // A partition's idle process, stopped unless a client takes it first.
  private idleThenStop(slot: Held<P>) {
    slot.idle = setTimeout(
      () => this.stopSlot(slot),
      this.settings.idleTimeout ?? PARTITION_IDLE_MS,
    )
    slot.idle.unref()
  }

  private retire(slot: Held<P>, why: string) {
    // Retired already by its uses: it stops once free, as it would now.
    if (slot.retired) return
    slot.retired = true
    this.options.logger.info(
      `${this.options.label}: replacing a server process because of ${why}`,
    )
    if (slot.holders === 0) this.stopSlot(slot)
  }

  private stopSlot(slot: Held<P>) {
    this.remove(slot)
    void slot.process.stop()
    this.refill()
    this.serveWaiting()
  }

  private remove(slot: Held<P>) {
    this.held.delete(slot)
    clearTimeout(slot.idle)
    clearTimeout(slot.ageTimer)
  }

  // Processes kept from the start are started again once one is gone. The
  // config keeps `min` within `max`, so there is always room for them.
  private refill() {
    while (this.held.size < this.settings.min) this.start(undefined)
  }

  private wait(signal?: AbortSignal) {
    const { maxQueued, queueTimeout } = this.settings
    const retryAfter = Math.max(1, Math.ceil(queueTimeout / 1000))
    if (maxQueued !== undefined && this.waiting.length >= maxQueued)
      return Promise.reject(
        new PoolBusy(
          `${this.options.label}: every server process is busy and ${maxQueued} requests are already waiting`,
          retryAfter,
        ),
      )
    if (signal?.aborted)
      return Promise.reject(new PoolAborted('The client left'))
    return new Promise<Reservation<P>>((resolve, reject) => {
      const waiter: Waiter<P> = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.dequeue(waiter)
          reject(
            new PoolBusy(
              `${this.options.label}: no server process was free within ${queueTimeout} ms`,
              retryAfter,
            ),
          )
        }, queueTimeout),
        cleanup: () => {},
      }
      if (signal) {
        const aborted = () => {
          this.dequeue(waiter)
          reject(new PoolAborted('The client left'))
        }
        signal.addEventListener('abort', aborted, { once: true })
        waiter.cleanup = () => signal.removeEventListener('abort', aborted)
      }
      this.waiting.push(waiter)
    })
  }

  private dequeue(waiter: Waiter<P>) {
    clearTimeout(waiter.timer)
    waiter.cleanup()
    this.waiting.splice(this.waiting.indexOf(waiter), 1)
  }

  // Room was freed: waiting clients get it, first come first served.
  private serveWaiting() {
    while (this.waiting.length && !this.full) {
      const [next] = this.waiting
      this.dequeue(next)
      next.resolve(this.grant())
    }
  }

  // Measures each process while any runs, if a limit is set.
  private sampleMemory() {
    const { maxMemory } = this.settings
    const { memoryOf } = this.options
    if (maxMemory === undefined || !memoryOf || this.memoryTimer) return
    this.memoryTimer = setInterval(() => {
      if (this.held.size === 0) {
        clearInterval(this.memoryTimer)
        this.memoryTimer = undefined
        return
      }
      this.held.forEach((slot) => {
        const { process } = slot
        if (process.pid === undefined) return
        void memoryOf(process.pid).then((mb) => {
          if (mb === undefined || mb <= maxMemory) return
          // Measured, then replaced or stopped: not this process any more.
          if (slot.process !== process || !this.held.has(slot)) return
          this.options.logger.error(
            `${this.options.label}: a server process uses ${mb} MB, more than processMaxMemory (${maxMemory}); stopping it`,
          )
          // A limit against running out of memory acts at once: what the
          // process was doing fails, as when it crashes.
          void process.stop()
        })
      })
    }, this.options.memorySampleMs ?? MEMORY_SAMPLE_MS)
    this.memoryTimer.unref()
  }

  /** Stops everything: waiting leases are refused, every process stopped. */
  async close() {
    this.closed = true
    clearInterval(this.memoryTimer)
    ;[...this.waiting].forEach((waiter) => {
      this.dequeue(waiter)
      waiter.reject(new PoolAborted('Shutting down'))
    })
    const slots = [...this.held]
    slots.forEach((slot) => this.remove(slot))
    await Promise.all(slots.map((slot) => slot.process.stop()))
  }
}
