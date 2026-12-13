import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import type { JSONRPCMessage as ModernMessage } from './modernSdk.js'
import type { Response } from 'express'
import type { Logger } from '../types.js'
import type { ProcessOptions } from '../config/configTypes.js'
import { type ChildCommand, withEnv } from './childCommand.js'
import type { OwnedChildProcesses } from './ownedChildProcesses.js'
import type { ChildOwner, Peer, StartPeer } from './peer.js'
import { isHandshake, isResponseTo } from './childLink.js'
import { canonical } from './childHandoff.js'
import { ServerProcess } from './serverProcess.js'
import {
  ProcessPool,
  PoolBusy,
  type Lease,
  type PoolClient,
  type Reservation,
  type Slot,
} from './processPool.js'
import { memoryOf } from './processMemory.js'
import { probeServer, type Health } from './serverHealth.js'
import { SharedProcess, knownVersion } from './sharedProcess.js'
import { SharedModernChild, SharedModernProcess } from './sharedModern.js'
import type { ModernChild } from './upstreamModernChild.js'

/** The protocol eras, which never share a process: see `admit`. */
export type Era = 'legacy' | 'modern'

/** A client let in: room under the cap, or its place on a shared process. */
export type Admission =
  | { reservation: Reservation<ServerProcess>; lease?: undefined }
  | { lease: Lease<ServerProcess>; reservation?: undefined }

// How long a request waits for a process past the cap, unless
// `queueTimeout` says otherwise.
export const QUEUE_TIMEOUT_MS = 30_000

// A kept process's handshake: the initialize it was sent, and its answer.
interface Handshake {
  key: string
  result: unknown
}

// A server that never started: its client is told why, and it is over.
const refused = (owner: ChildOwner, error: Error): Peer => {
  queueMicrotask(() => {
    owner.failure('process', error)
    owner.exit(null, null)
  })
  return { write() {}, end() {}, stop: async () => {}, gone: true }
}

// The owner of a kept process between clients: nothing it says reaches
// anyone. A request from it can't be answered by anyone, so the process is
// not worth keeping.
const idleOwner = (
  process: () => ServerProcess,
  logger: Logger,
): ChildOwner => ({
  message: (message) => {
    if ('method' in message && 'id' in message) void process().stop()
  },
  // What it says beside its messages is logged, as a process's always is.
  nonJson: (line) => logger.error('Child non-JSON message:', line),
  stderr: (text) => logger.error('Child stderr:', text),
  failure: (_kind, err) => logger.error('MCP child failed:', err),
  exit: () => {},
  output: () => undefined,
})

/**
 * The processes of one local server (an entry's, or a combined server's),
 * run as its settings say: how many, which are kept, which are shared. One
 * per server and process owner, for the gateway's lifetime.
 */
export class ProcessSupply {
  readonly pool: ProcessPool<ServerProcess>
  /**
   * The client this view of the supply serves (see `as`): its processes are
   * its partition's, started with its env. None for the supply itself.
   */
  client?: PoolClient
  readonly sharing: 'none' | 'sequential' | 'all'
  private readonly handshakes = new WeakMap<ServerProcess, Handshake>()
  private readonly shared = new WeakMap<Slot<ServerProcess>, SharedProcess>()
  private readonly sharedModern = new WeakMap<
    Slot<ServerProcess>,
    SharedModernProcess
  >()

  constructor(
    command: ChildCommand,
    readonly processes: ProcessOptions,
    children: OwnedChildProcesses,
    readonly logger: Logger,
    queue: { maxQueuedRequests?: number; queueTimeout?: number },
  ) {
    this.sharing = processes.processSharing ?? 'none'
    this.pool = new ProcessPool<ServerProcess>({
      spawn: (env) => {
        const server: ServerProcess = new ServerProcess(
          env ? withEnv(command, env) : command,
          children,
          processes,
          idleOwner(() => server, logger),
        )
        return server
      },
      shared: this.sharing === 'all',
      reuse: this.sharing === 'sequential',
      settings: {
        max: processes.maxProcesses,
        min: processes.minProcesses ?? 0,
        idleTimeout: processes.processIdleTimeout,
        maxQueued: queue.maxQueuedRequests,
        queueTimeout: queue.queueTimeout ?? QUEUE_TIMEOUT_MS,
        maxUses: processes.processMaxRequests,
        maxAge: processes.processMaxAge,
        maxMemory: processes.processMaxMemory,
        restart: (processes.processRestart ?? 'onFailure') === 'onFailure',
      },
      logger,
      label: 'Server',
      memoryOf,
      replaced: (slot) => this.replaced(slot),
      lost: (slot) => this.lost(slot),
    })
    children.track(() => this.pool.close())
    this.pool.prestart()
    if (this.sharing !== 'none')
      logger.info(
        `processSharing "${this.sharing}": one server process serves several clients, which share whatever it keeps`,
      )
  }

  /**
   * A client let in, or why not (PoolBusy, past the cap; PoolAborted, the
   * client left or the gateway is stopping). The eras never share a
   * process: a legacy one has made a handshake that a 2026-07-28 request
   * knows nothing of.
   */
  /**
   * The supply as one client of the library's serverProcess hook sees it:
   * the same pool, cap and settings, but only processes of its partition,
   * each started with its env.
   */
  as(client: PoolClient): ProcessSupply {
    const view = Object.create(this) as ProcessSupply
    view.client = client
    return view
  }

  async admit(era: Era, signal?: AbortSignal): Promise<Admission> {
    if (this.sharing === 'all')
      return { lease: this.pool.share(era, this.client) }
    return { reservation: await this.pool.reserve(signal) }
  }

  /** A session let in now, or why not: it waits for no one. */
  admitNow(era: Era): Admission {
    if (this.sharing === 'all')
      return { lease: this.pool.share(era, this.client) }
    return { reservation: this.pool.tryReserve() }
  }

  /**
   * Whether the server answers, without keeping a client out: through the
   * shared process (`all`), or a free or kept one. With every process busy
   * serving clients, it is taken as answering: they are.
   */
  async health(): Promise<Health> {
    if (this.pool.unhealthy)
      return { ok: false, reason: 'the server keeps stopping' }
    let admission: Admission
    try {
      admission = this.admitNow('legacy')
    } catch {
      return { ok: true }
    }
    // On whichever shared process it was let in to, at that process's
    // protocol version: a probe starts no process for a version of its own,
    // and never decides one's (see `versionedLease`).
    return probeServer(this.peer(admission, false))
  }

  /** An admitted client that never got as far as its server. */
  abandon(admission: Admission | undefined) {
    admission?.reservation?.cancel()
    admission?.lease?.release(true)
  }

  /**
   * A legacy server for one client. Admitted first, or (for a combined
   * server, whose entry admits its client as a whole) let in here, its
   * messages held until there is room. On a shared process (`all`), at
   * the protocol version its initialize asks for, unless `versioned` is
   * false (a health probe).
   */
  peer(admission: Admission | undefined, versioned = true): StartPeer {
    if (this.sharing === 'all')
      return (owner) => {
        let lease: Lease<ServerProcess>
        try {
          lease = admission?.lease ?? this.pool.share('legacy', this.client)
        } catch (error) {
          // A combined server, let in here: its pool has given up.
          return refused(owner, error as Error)
        }
        const join = (taken: Lease<ServerProcess>) =>
          this.sharedOf(taken.slot).join(
            owner,
            () => taken.release(true),
            !versioned,
          )
        const session = join(lease)
        return versioned
          ? new VersionedSession(session, lease, join, owner, (on, version) =>
              this.versionedLease(on, version),
            )
          : session
      }
    return (owner) => new LeasedPeer(this, owner, admission)
  }

  /**
   * The lease a client asking for protocol `version` needs: the one it was
   * let in on, if that process speaks it (made its handshake at it, or has
   * made none), or else one on a process of that version. A process makes
   * one handshake, so each version asked for has processes of its own,
   * shared by the clients asking for it, under the key `legacy:<version>`;
   * the first version a process (keyed `legacy`) is asked for is its own.
   * Versions are those the gateway knows (`knownVersion`), so there are
   * only so many keys, and the pool counts a version's processes with the
   * era's, and stops them once idle.
   *
   * A client is let in before its initialize says which version it wants
   * (an SSE or WebSocket connection is admitted as it opens), which is why
   * it moves here rather than being let in on the right one. Throws, as
   * `share` does, when no process of that version can be had.
   *
   * A health probe makes a process's handshake if it comes first, but no
   * client chose that version: the first client to ask for another gets a
   * new `legacy` process, and the probe's stops once free. Its start is
   * the one this client would have waited for with no probe before it.
   */
  private versionedLease(lease: Lease<ServerProcess>, version: string) {
    const shared = this.sharedOf(lease.slot)
    if (shared.speaks(version)) return lease
    if (!shared.chosen) {
      this.pool.replace(lease.slot)
      return this.pool.share('legacy', this.client)
    }
    return this.pool.share(`legacy:${knownVersion(version)}`, this.client)
  }

  // The shared process in a slot, as its sessions see it.
  private sharedOf(slot: Slot<ServerProcess>) {
    let shared = this.shared.get(slot)
    if (!shared)
      this.shared.set(
        slot,
        (shared = new SharedProcess(slot.process, this.logger)),
      )
    return shared
  }

  /**
   * A 2026-07-28 server for one request: admitted first, or (for a combined
   * server) let in as it starts.
   */
  modernChild(admission?: Admission): ModernChild {
    if (this.sharing === 'all') {
      const lease = admission?.lease ?? this.pool.share('modern', this.client)
      const { slot } = lease
      return new SharedModernChild(
        () => this.sharedModernOf(slot),
        () => lease.release(true),
      )
    }
    return new LeasedModernChild(this, admission)
  }

  // The shared process in a slot, as 2026-07-28 requests see it.
  private sharedModernOf(slot: Slot<ServerProcess>) {
    let shared = this.sharedModern.get(slot)
    if (!shared)
      this.sharedModern.set(
        slot,
        (shared = new SharedModernProcess(slot.process, this.logger)),
      )
    return shared
  }

  /** The handshake a kept process made, if it made one. */
  handshakeOf(process: ServerProcess) {
    return this.handshakes.get(process)
  }

  /** Records a process's handshake, once it has answered it. */
  remember(process: ServerProcess, handshake: Handshake) {
    this.handshakes.set(process, handshake)
  }

  /** A process done with its client: kept (`sequential`), or stopped. */
  release(lease: Lease<ServerProcess>, reusable: boolean) {
    const { process } = lease.slot
    process.owner = idleOwner(() => process, this.logger)
    lease.release(reusable)
  }

  // A shared process started again in its slot, or given up on.
  private replaced(slot: Slot<ServerProcess>) {
    this.shared.get(slot)?.replaced(slot.process)
    this.sharedModern.get(slot)?.replaced(slot.process)
  }

  // Requests on it failed when it stopped; new ones get a new slot.
  private lost(slot: Slot<ServerProcess>) {
    this.shared.get(slot)?.lost()
  }
}

/**
 * One legacy client on a shared process (`all`), moved by its initialize to
 * a process of the protocol version it asks for (see `versionedLease`).
 * The move is made before the initialize reaches any process, and only an
 * initialize moves it. Before it, a client may send only pings, which are
 * answered here: one sent to the process it may be about to leave would
 * lose its answer, and the gateway, its server, is there to answer. The
 * process it leaves sees it leave, and its place there is given back.
 */
class VersionedSession implements Peer {
  private initialized = false

  constructor(
    private session: Peer,
    private lease: Lease<ServerProcess>,
    private readonly join: (lease: Lease<ServerProcess>) => Peer,
    private readonly owner: ChildOwner,
    private readonly leaseFor: (
      on: Lease<ServerProcess>,
      version: string,
    ) => Lease<ServerProcess>,
  ) {}

  get gone() {
    return this.session.gone
  }

  write(message: JSONRPCMessage) {
    if (isHandshake(message)) {
      let lease: Lease<ServerProcess>
      try {
        lease = this.leaseFor(this.lease, message.params.protocolVersion)
      } catch (error) {
        // No process of its version can be had (its key's pool has given
        // up, or none is free): the client is told, as one never let in.
        void this.session.stop()
        queueMicrotask(() => {
          this.owner.failure('process', error as Error)
          this.owner.exit(null, null)
        })
        return
      }
      if (lease !== this.lease) {
        void this.session.stop()
        this.lease = lease
        this.session = this.join(lease)
      }
      this.initialized = true
    } else if (
      !this.initialized &&
      (message as { method?: string }).method === 'ping' &&
      'id' in message
    ) {
      const answer = { jsonrpc: '2.0' as const, id: message.id!, result: {} }
      queueMicrotask(() => this.owner.message(answer, JSON.stringify(answer)))
      return
    }
    this.session.write(message)
  }

  end() {
    this.session.end()
  }

  stop() {
    return this.session.stop()
  }
}

/**
 * A legacy server for one client, on a process of the pool: a new one, or
 * one kept from an earlier client that made the same handshake. A kept one
 * has answered its initialize already, so that answer is given again under
 * this client's id, and its `notifications/initialized` is not sent twice.
 *
 * Once the client is done, the process is kept only if it owes nothing:
 * every request answered both ways, its handshake done, and not failed.
 */
class LeasedPeer implements Peer {
  private lease?: Lease<ServerProcess>
  private held: JSONRPCMessage[] = []
  private reserving?: Promise<Admission>
  private reservation?: Reservation<ServerProcess>
  private initialize?: { id: string | number; key: string }
  private answered = false
  private replayed = false
  private failed = false
  private done = false
  // Aborts its wait for room when the client leaves first.
  private readonly leaving = new AbortController()
  // Requests each way still waiting for their answers.
  private readonly fromClient = new Set<string | number>()
  private readonly fromServer = new Set<string | number>()

  constructor(
    private readonly supply: ProcessSupply,
    private readonly owner: ChildOwner,
    admission: Admission | undefined,
  ) {
    if (admission) this.reservation = admission.reservation
    else {
      this.reserving = supply.admit('legacy', this.leaving.signal)
      this.reserving.then(
        (granted) => {
          this.reservation = granted.reservation
          if (this.done) {
            this.reservation!.cancel()
            return
          }
          const held = this.held
          this.held = []
          held.forEach((message) => this.write(message))
        },
        (error: Error) => {
          // Left while it waited: there is no one to tell.
          if (this.done) return
          this.failed = true
          this.owner.failure('process', error)
          this.owner.exit(null, null)
        },
      )
    }
  }

  get gone() {
    return this.lease?.slot.process.gone ?? this.failed
  }

  write(message: JSONRPCMessage) {
    // Let in by its server, and still waiting for room.
    if (!this.reservation) {
      this.held.push(message)
      return
    }
    if (!this.lease) this.bind(message)
    const process = this.lease!.slot.process
    if (isHandshake(message) && this.replay(message)) return
    // The kept process was initialized by the client it first served.
    if (
      this.replayed &&
      (message as { method?: string }).method === 'notifications/initialized'
    )
      return
    // `in` leaves the SDK's notification shape (`id?: undefined`) in the
    // type; a present id is never undefined at runtime.
    if ('method' in message && 'id' in message) this.fromClient.add(message.id!)
    else if ('id' in message) this.fromServer.delete(message.id!)
    // A failed write is the process's failure, reported by its stdin.
    void process.write(message).catch(() => {})
  }

  // The first message, an initialize in every legacy path, picks the
  // process: a kept one that made this handshake, or a new one.
  private bind(message: JSONRPCMessage) {
    const key = isHandshake(message) ? canonical(message.params) : undefined
    if (isHandshake(message)) this.initialize = { id: message.id, key: key! }
    this.lease = this.reservation!.bind(key, this.supply.client)
    this.lease.slot.process.owner = this.ownerOfProcess()
  }

  // A kept process that answered this handshake answers it again here.
  private replay(message: JSONRPCMessage & { id: string | number }) {
    const made = this.supply.handshakeOf(this.lease!.slot.process)
    // A process that recorded a handshake was bound by its key, and is bound
    // again only for the same: this client made it.
    if (!made) return false
    this.replayed = true
    this.answered = true
    const answer = {
      jsonrpc: '2.0' as const,
      id: message.id,
      result: made.result,
    }
    queueMicrotask(() => this.owner.message(answer, JSON.stringify(answer)))
    return true
  }

  // What the process says, on its way to this client.
  private ownerOfProcess(): ChildOwner {
    const process = () => this.lease!.slot.process
    return {
      message: (message, line) => {
        if (isResponseTo(message, this.initialize?.id) && !this.answered) {
          this.answered = true
          if ('result' in message)
            this.supply.remember(process(), {
              key: this.initialize!.key,
              result: message.result,
            })
        }
        if ('method' in message && 'id' in message)
          this.fromServer.add(message.id)
        else if ('id' in message) this.fromClient.delete(message.id)
        this.owner.message(message, line)
      },
      nonJson: (line) => this.owner.nonJson(line),
      stderr: (text) => this.owner.stderr(text),
      failure: (kind, err) => {
        this.failed = true
        this.owner.failure(kind, err)
      },
      exit: (code, signal) => this.owner.exit(code, signal),
      output: () => this.owner.output(),
    }
  }

  private get clean() {
    return (
      !this.failed &&
      this.answered &&
      this.fromClient.size === 0 &&
      this.fromServer.size === 0
    )
  }

  // The client is done sending: a kept process that owes nothing goes back.
  end() {
    this.finish()
  }

  async stop() {
    this.finish()
  }

  private finish() {
    if (this.done) return
    this.done = true
    if (this.lease) this.supply.release(this.lease, this.clean)
    else if (this.reservation) this.reservation.cancel()
    // Still waiting for room: its place in the queue goes now.
    else this.leaving.abort()
  }
}

/**
 * A 2026-07-28 server for one request, on a process of the pool. There is
 * no handshake: a kept process serves any request. It is kept once the
 * request is over if it owes nothing and has not failed.
 */
class LeasedModernChild implements ModernChild {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: ModernMessage) => void
  private lease?: Lease<ServerProcess>
  private failed = false
  private closed = false
  private readonly pending = new Set<string | number>()

  private reservation?: Reservation<ServerProcess>
  // Aborts its wait for room when it is closed first.
  private readonly leaving = new AbortController()

  constructor(
    private readonly supply: ProcessSupply,
    admission: Admission | undefined,
  ) {
    this.reservation = admission?.reservation
  }

  async start() {
    if (!this.reservation) {
      let reservation: Reservation<ServerProcess>
      try {
        // Leased, not "all": admitted with a reservation.
        reservation = (await this.supply.admit('modern', this.leaving.signal))
          .reservation!
      } catch (error) {
        // Closed while it waited: its place in the queue went with it.
        if (this.closed) return
        throw error
      }
      // Closed as room came: the room goes back.
      if (this.closed) {
        reservation.cancel()
        return
      }
      this.reservation = reservation
    }
    this.lease = this.reservation!.bind('modern', this.supply.client)
    const { process } = this.lease.slot
    // Closing hands the process to its idle owner at once, so a failure
    // reaches this request only while it is open.
    const fail = (error: Error) => {
      this.failed = true
      this.onerror?.(error)
      void this.close()
    }
    process.owner = {
      message: (message) => {
        if ('id' in message && !('method' in message))
          this.pending.delete(message.id)
        this.onmessage?.(message)
      },
      nonJson: (line) =>
        this.supply.logger.error('Child non-JSON message:', line),
      stderr: (text) => this.supply.logger.error('Child stderr:', text),
      failure: (_kind, error) => fail(error),
      exit: (code, signal) =>
        fail(new Error(`Child exited: code=${code}, signal=${signal}`)),
      output: () => undefined,
    }
  }

  async send(message: ModernMessage) {
    if (this.closed || !this.lease) throw new Error('MCP child is closed')
    // A 2026-07-28 client asks; it answers nothing.
    if ('id' in message) this.pending.add(message.id!)
    await this.lease.slot.process.write(message)
  }

  // A notification has no answer: nothing more is owed.
  async finish() {
    await this.close()
  }

  hold(drained: Promise<void> | undefined) {
    this.lease?.slot.process.hold(drained)
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.onclose?.()
    if (this.lease)
      this.supply.release(this.lease, !this.failed && this.pending.size === 0)
    else if (this.reservation) this.reservation.cancel()
    // Still waiting for room: its place in the queue goes now.
    else this.leaving.abort()
  }
}

// The supply of each local server, by the process owner that runs it.
// A Map inside, so a mount's supplies can be listed for its status.
const supplies = new WeakMap<
  OwnedChildProcesses,
  Map<ChildCommand & object, ProcessSupply>
>()

/** The supplies of the processes `children` owns: one per pooled server. */
export const suppliesOf = (children: OwnedChildProcesses) => [
  ...(supplies.get(children)?.values() ?? []),
]

/**
 * The supply of a local server's processes, if its settings need one: a
 * mode other than `none`, a cap, or a memory limit. Without, its processes
 * are started as they always were, one per client, and none is kept.
 */
export function supplyOf(
  source: {
    stdioCmd: ChildCommand
    processes?: ProcessOptions
    /** One client's view of a server: its pool is the server's. */
    client?: PoolClient
    base?: { stdioCmd?: ChildCommand }
  },
  children: OwnedChildProcesses,
  logger: Logger,
  queue: { maxQueuedRequests?: number; queueTimeout?: number } = {},
): ProcessSupply | undefined {
  const { processes } = source
  if (
    !processes ||
    ((processes.processSharing ?? 'none') === 'none' &&
      processes.maxProcesses === undefined &&
      processes.processMaxMemory === undefined)
  )
    return undefined
  let bySource = supplies.get(children)
  if (!bySource) supplies.set(children, (bySource = new Map()))
  // Keyed by the server's source object, which a mount builds once; a
  // client's view of it shares its pool.
  const server = source.base ?? source
  const key = server as unknown as ChildCommand & object
  let supply = bySource.get(key)
  if (!supply)
    bySource.set(
      key,
      (supply = new ProcessSupply(
        server.stdioCmd!,
        processes,
        children,
        logger,
        queue,
      )),
    )
  return source.client ? supply.as(source.client) : supply
}

/**
 * Admits a client, or answers its HTTP request with why not and returns
 * undefined: 503 with `Retry-After` when every process is busy, or the
 * gateway is stopping or the client left (then there is no one to tell).
 */
export async function admitOrRefuse(
  supply: ProcessSupply,
  era: Era,
  res: Response,
  signal?: AbortSignal,
): Promise<Admission | undefined> {
  try {
    return await supply.admit(era, signal)
  } catch (error) {
    refuse(res, error as Error)
    return undefined
  }
}

// A client turned away, told why if it is still there: 503, with
// `Retry-After` when processes are busy (not when it left, or the gateway
// is stopping).
function refuse(res: Response, error: Error) {
  if (res.headersSent || res.destroyed) return
  if (error instanceof PoolBusy)
    res.setHeader('Retry-After', String(error.retryAfter))
  res.status(503).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: error.message },
    id: null,
  })
}

/** A session let in now, or refused with a 503: it waits for no one. */
export function admitSession(
  supply: ProcessSupply,
  res: Response,
): Admission | undefined {
  try {
    return supply.admitNow('legacy')
  } catch (error) {
    refuse(res, error as Error)
    return undefined
  }
}

/** Admits an HTTP request's client, as long as it stays connected. */
export async function admitRequest(
  supply: ProcessSupply,
  era: Era,
  res: Response,
) {
  const leaving = new AbortController()
  const left = () => leaving.abort()
  res.once('close', left)
  try {
    return await admitOrRefuse(supply, era, res, leaving.signal)
  } finally {
    res.off('close', left)
  }
}

/** A local server's supply, if its settings need one; none for others. */
export const localSupply = (
  source: {
    stdioCmd?: ChildCommand
    processes?: ProcessOptions
    queue?: { maxQueuedRequests?: number; queueTimeout?: number }
  },
  children: OwnedChildProcesses,
  logger: Logger,
) =>
  source.stdioCmd === undefined
    ? undefined
    : supplyOf(
        source as { stdioCmd: ChildCommand; processes?: ProcessOptions },
        children,
        logger,
        source.queue,
      )

/**
 * Creates a mount's supplies as it starts, so processes kept from the start
 * (`minProcesses`) are started then: its own server's, or each combined
 * server's.
 */
export function prepareSupplies(
  source: {
    stdioCmd?: ChildCommand
    combined?: { members: Parameters<typeof localSupply>[0][] }
  },
  children: OwnedChildProcesses,
  logger: Logger,
) {
  const servers = source.combined ? source.combined.members : [source]
  servers.forEach((server) => localSupply(server, children, logger))
}

/**
 * Refuses a session past `maxSessions`, with a 503 a client can retry: the
 * gateway serves as many as it was told to.
 */
export function refuseSession(res: Response, maxSessions: number) {
  res.setHeader('Retry-After', '1')
  res.status(503).json({
    jsonrpc: '2.0',
    error: {
      code: -32000,
      message: `The gateway already serves ${maxSessions} sessions (maxSessions)`,
    },
    id: null,
  })
}

/** How a local server with pooled processes is probed, if it has them. */
export const pooledHealth = (
  source: Parameters<typeof localSupply>[0],
  children: OwnedChildProcesses,
  logger: Logger,
) => {
  const supply = localSupply(source, children, logger)
  return supply && (() => supply.health())
}
