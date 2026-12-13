import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type JSONRPCMessage,
} from '@modelcontextprotocol/sdk/types.js'
import type { ChildOwner, Peer } from './peer.js'
import type { ServerProcess } from './serverProcess.js'
import type { Logger } from '../types.js'
import { getVersion } from './getVersion.js'

/**
 * One server process that every session of an entry shares
 * (`processSharing: "all"`), for the legacy protocol (2024-11-05 to
 * 2025-11-25), where a connection is one session.
 *
 * The process sees one client, the gateway: it made one handshake, with the
 * gateway's own name and no client capabilities, so it never expects the
 * client to answer for roots, sampling or elicitation it can't route. Each
 * session sees a server of its own:
 *
 * - its initialize is answered from the process's answer, its initialized
 *   is not sent again;
 * - its requests are renumbered into a namespace of the gateway's, so two
 *   sessions' ids never meet, and answers go back under the session's own;
 *   its progress tokens the same; its cancellations are translated, and one
 *   for a request that isn't its own goes nowhere;
 * - what the process asks a client goes to the one session with a request
 *   in flight, which is the session it is asking during a call; with none or
 *   several, the process is told no client can answer. A request its session
 *   cancelled, or left behind, still counts until the process answers it or
 *   GIVEN_UP_MS passes: what the process sends just after the cancellation
 *   may still be that call's, so it doesn't go to another session (a guard
 *   against that race, not a guarantee: see GIVEN_UP_MS). If that session
 *   has left, the process is told no client can answer. Its pings are
 *   answered here;
 * - resource subscriptions are counted: the process is subscribed while any
 *   session is, and an update goes to the sessions subscribed to it;
 * - each session's log level is its own: the process sends at the most
 *   verbose any session asked for, and a log message, which says nothing of
 *   whom it is for, goes to the one session with a request in flight (by
 *   the same count), at its level, or to none;
 * - list changes go to every session; tasks belong to the session that
 *   started them;
 * - when the process stops, every request in flight fails; once it is
 *   started again, it makes its handshake, is subscribed and set to its log
 *   level again, and the sessions carry on.
 */

type Id = string | number
// A message as it travels: any JSON-RPC message, read loosely.
type Message = { [key: string]: any }

const LEVELS = [
  'debug',
  'info',
  'notice',
  'warning',
  'error',
  'critical',
  'alert',
  'emergency',
]

const INTERNAL_ERROR = -32603

/**
 * How long a request its session gave up on (cancelled, or left with) still
 * counts as that session's request in flight, unless the process answers
 * it first. The process is told of the cancellation, and a server SHOULD
 * NOT answer a cancelled request; SDK servers don't, and stop what the
 * call sends through its own request context. What the guard covers is
 * the race: the call's last question or log, sent before the server read
 * the cancellation, arriving after it. 5 s is far more than that takes,
 * and is all an SDK server that stops on cancel costs other sessions:
 * meanwhile, what the process asks while another session is busy finds no
 * single client and is refused, and its logs reach no one.
 *
 * It is a guard, not a guarantee. A handler that ignores the cancellation
 * and asks or logs through the server object itself (`createMessage`,
 * `sendLoggingMessage`), past the window, is sent to whichever session is
 * busy then. Those sessions are one trust group: with `jwt`, a shared
 * process is one principal's (each has its own partition), and without
 * it, they hold the same API key, or the gateway is open, and share the
 * process's state by the operator's choice.
 */
export const GIVEN_UP_MS = 5_000

/**
 * The version a session asking for `version` is answered at, and the
 * handshake made for it: one this gateway's SDK knows, or else its latest,
 * as a server negotiating the version answers a client asking for one it
 * doesn't know. So the versions a shared process can be asked for, and the
 * processes they need (see processSupply.ts), are only those.
 */
export const knownVersion = (version: unknown): string =>
  SUPPORTED_PROTOCOL_VERSIONS.includes(version as string)
    ? (version as string)
    : LATEST_PROTOCOL_VERSION
const LIST_CHANGES = new Set([
  'notifications/tools/list_changed',
  'notifications/prompts/list_changed',
  'notifications/resources/list_changed',
])

/** A request a session sent, now at the process under the gateway's id. */
interface Outbound {
  session: SharedSession
  id: Id
  method: string
  /** The session's own progress token, if it gave one. */
  progressToken?: Id
  /** A subscription's resource, counted once the process has answered. */
  subscribe?: string
}

export class SharedProcess {
  private next = 0
  private readonly sessions = new Set<SharedSession>()
  private readonly outbound = new Map<string, Outbound>()
  // Requests given up on, by the process's id: their sessions, still busy
  // with them (see GIVEN_UP_MS).
  private readonly givenUp = new Map<
    string,
    { session: SharedSession; timer: NodeJS.Timeout }
  >()
  private readonly progress = new Map<
    string,
    { session: SharedSession; token: Id }
  >()
  // Requests the process asked a session, by the process's id.
  private readonly asked = new Map<string, SharedSession>()
  private readonly elicitations = new Map<string, SharedSession>()
  private readonly tasks = new Map<string, SharedSession>()
  private readonly subscribers = new Map<string, Set<SharedSession>>()
  // The gateway's own requests (handshake, subscriptions, log level).
  private readonly own = new Map<string, (message: Message) => void>()
  private handshake?: Promise<Message>
  // Settles the handshake once the process answers it.
  private handshaken?: (answer: Message) => void
  // Stopped, and not yet started again: nothing is written to it.
  private down = false
  // The version the handshake asks for: the first session's, which every
  // session on this process asked for (see `speaks`).
  private version?: string
  /**
   * Whether a client's initialize asked for the handshake's version, not
   * only a health probe's: a probe never decides it (see processSupply.ts).
   */
  chosen = false
  private initialized?: Message
  private ready = false
  private held: Message[] = []
  private level?: string
  process: ServerProcess

  constructor(
    process: ServerProcess,
    private readonly logger: Logger,
  ) {
    this.process = process
    this.attach()
  }

  private nextId(prefix: string) {
    return `sg:${prefix}${++this.next}`
  }

  // The process's output, read by this shared process.
  private attach() {
    this.process.owner = {
      message: (message) => this.fromProcess(message),
      nonJson: (line) => this.logger.error(`Child non-JSON: ${line}`),
      stderr: (text) => this.logger.error(`Child stderr: ${text}`),
      failure: (_kind, err) =>
        this.logger.error('Shared server process failure:', err),
      exit: (code, signal) => this.stopped(code, signal),
      output: () => undefined,
    }
  }

  /** A session that joins: its own view of the process. */
  join(owner: ChildOwner, leave: () => void, probe = false): SharedSession {
    const session = new SharedSession(this, owner, leave, probe)
    this.sessions.add(session)
    return session
  }

  /**
   * Whether a session asking for protocol `version` can be answered from
   * this process's handshake: it was made, or will be, at that version, or
   * none has been asked for yet. A process makes one handshake, so a
   * session asking for another version is moved to a process of its own
   * version (see processSupply.ts).
   */
  speaks(version: string) {
    return this.version === undefined || this.version === knownVersion(version)
  }

  /**
   * The handshake, made once per process with the first session's protocol
   * version; every session's initialize is answered from it. `chooses` is
   * false for a health probe's.
   */
  handshakeFor(version: string, chooses = true): Promise<Message> {
    this.version ??= knownVersion(version)
    if (chooses) this.chosen = true
    if (!this.handshake) {
      this.handshake = new Promise<Message>(
        (resolve) => (this.handshaken = resolve),
      )
      // A process that is down makes it once it is started again.
      if (!this.down) this.shake()
    }
    return this.handshake
  }

  // Sends the handshake to the process; its answer settles the one waited on.
  private shake() {
    const id = this.nextId('init')
    this.own.set(id, (answer) => {
      this.initialized = answer
      this.logs = Boolean(answer.result?.capabilities?.logging)
      this.ready = true
      this.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      // Subscriptions and the log level the sessions still hold.
      this.subscribers.forEach((_sessions, uri) => this.subscribe(uri))
      if (this.level) this.setLevel(this.level)
      const held = this.held
      this.held = []
      held.forEach((message) => this.send(message))
      this.handshaken!(answer)
    })
    void this.process
      .write({
        jsonrpc: '2.0',
        id,
        method: 'initialize',
        params: {
          protocolVersion: this.version,
          capabilities: {},
          clientInfo: { name: 'supergateway', version: getVersion() },
        },
      } as JSONRPCMessage)
      .catch(() => {})
  }

  /** Whether the process advertised `logging`, so it takes a level. */
  private logs = false

  // A message for the process: held while it makes its handshake again.
  send(message: Message) {
    if (!this.ready) {
      this.held.push(message)
      return
    }
    void this.process.write(message as JSONRPCMessage).catch(() => {})
  }

  /** A session's request, renumbered for the process. */
  request(session: SharedSession, message: Message) {
    const id = this.nextId('')
    const entry: Outbound = {
      session,
      id: message.id,
      method: message.method,
    }
    let params = message.params
    const token = (params ?? {})._meta?.progressToken
    if (token !== undefined) {
      const own = this.nextId('p')
      this.progress.set(own, { session, token })
      entry.progressToken = own
      params = { ...params, _meta: { ...params._meta, progressToken: own } }
    }
    if (message.method === 'resources/subscribe')
      entry.subscribe = (params ?? {}).uri
    this.outbound.set(id, entry)
    this.send({ ...message, id, params })
  }

  /** A session's cancellation, for its own request only. */
  cancel(session: SharedSession, message: Message) {
    const found = [...this.outbound].find(
      ([, entry]) =>
        entry.session === session &&
        entry.id === (message.params ?? {}).requestId,
    )
    if (!found) return
    const [id, entry] = found
    // A cancelled request may never be answered: it is over for its
    // session, though the process may still be at it.
    this.giveUp(id, entry)
    this.send({ ...message, params: { ...message.params, requestId: id } })
  }

  // A request of a session's that is over, answered or not.
  private settle(id: string, entry: Outbound) {
    this.outbound.delete(id)
    if (entry.progressToken !== undefined)
      this.progress.delete(String(entry.progressToken))
  }

  // A request its session gave up on: over for it, so its answer and
  // progress reach no one, but its session stays busy with it until the
  // process answers it or GIVEN_UP_MS passes.
  private giveUp(id: string, entry: Outbound) {
    this.settle(id, entry)
    const timer = setTimeout(() => this.givenUp.delete(id), GIVEN_UP_MS)
    timer.unref()
    this.givenUp.set(id, { session: entry.session, timer })
  }

  /** A session's answer to what the process asked it. */
  answer(session: SharedSession, message: Message) {
    if (this.asked.get(String(message.id)) !== session) return
    this.asked.delete(String(message.id))
    this.send(message)
  }

  /** Whether a session may use this task: it started it. */
  owns(session: SharedSession, taskId: unknown) {
    return this.tasks.get(String(taskId)) === session
  }

  /** A session's resource subscription, counted. */
  subscribed(session: SharedSession, uri: string) {
    const sessions = this.subscribers.get(uri)
    if (sessions) {
      sessions.add(session)
      return true
    }
    return false
  }

  /** A session's unsubscription: the process's ends with the last one. */
  unsubscribed(session: SharedSession, uri: string) {
    const sessions = this.subscribers.get(uri)
    sessions?.delete(session)
    if (sessions?.size === 0) {
      this.subscribers.delete(uri)
      this.call('resources/unsubscribe', { uri })
    }
  }

  // A request of the gateway's own, whose answer nothing waits for: as an
  // id no session sent, it goes nowhere.
  private call(method: string, params: object) {
    const id = this.nextId('own')
    this.send({ jsonrpc: '2.0', id, method, params })
  }

  private subscribe(uri: string) {
    this.call('resources/subscribe', { uri })
  }

  /** The level the process sends at: the most verbose any session asked. */
  levelChanged() {
    const levels = [...this.sessions]
      .map((session) => session.level)
      .filter((level): level is string => level !== undefined)
    // Called once a session set a level, so there is at least one.
    const most = levels.reduce((a, b) =>
      LEVELS.indexOf(b) < LEVELS.indexOf(a) ? b : a,
    )
    if (most === this.level) return
    this.level = most
    if (this.ready) this.setLevel(most)
  }

  private setLevel(level: string) {
    if (this.logs) this.call('logging/setLevel', { level })
  }

  /** A session gone: its requests cancelled, its subscriptions given up. */
  leave(session: SharedSession) {
    this.sessions.delete(session)
    this.outbound.forEach((entry, id) => {
      if (entry.session !== session) return
      this.giveUp(id, entry)
      this.send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: id, reason: 'The client left' },
      })
    })
    // Its progress tokens went with its requests (giveUp).
    this.subscribers.forEach((sessions, uri) => {
      if (sessions.has(session)) this.unsubscribed(session, uri)
    })
    ;[this.asked, this.elicitations, this.tasks].forEach((map) =>
      map.forEach((owner, key) => {
        if (owner === session) map.delete(key)
      }),
    )
  }

  // The single session with a request in flight, if exactly one has any:
  // counting those given up on, and sessions that have left.
  private busySession() {
    const busy = new Set(
      [...this.outbound.values(), ...this.givenUp.values()].map(
        ({ session }) => session,
      ),
    )
    return busy.size === 1 ? [...busy][0] : undefined
  }

  private fromProcess(received: Message) {
    let message = received
    const params = message.params ?? {}
    const id = message.id === undefined ? undefined : String(message.id)
    // An answer.
    if (id !== undefined && !('method' in message)) {
      const own = this.own.get(id)
      if (own) {
        this.own.delete(id)
        own(message)
        return
      }
      const entry = this.outbound.get(id)
      if (!entry) {
        // Given up on, and answered after all: for no one, and no longer
        // keeping its session busy.
        clearTimeout(this.givenUp.get(id)?.timer)
        this.givenUp.delete(id)
        return
      }
      this.settle(id, entry)
      if (entry.subscribe !== undefined && 'result' in message) {
        const sessions = this.subscribers.get(entry.subscribe) ?? new Set()
        sessions.add(entry.session)
        this.subscribers.set(entry.subscribe, sessions)
      }
      const taskId = message.result?.task?.taskId
      if (taskId !== undefined) this.tasks.set(String(taskId), entry.session)
      // Every session's tasks are the process's: each sees its own.
      if (entry.method === 'tasks/list' && Array.isArray(message.result?.tasks))
        message = {
          ...message,
          result: {
            ...message.result,
            tasks: message.result.tasks.filter((task: Message) =>
              this.owns(entry.session, task.taskId),
            ),
          },
        }
      entry.session.deliver({ ...message, id: entry.id })
      return
    }
    // A request of the process's.
    if (id !== undefined) {
      if (message.method === 'ping') {
        this.send({ jsonrpc: '2.0', id: message.id, result: {} })
        return
      }
      const session = this.busySession()
      // None, several, or one that has left with a request it gave up on:
      // there is no client to ask, and never another in its place.
      if (!session || !this.sessions.has(session)) {
        this.send({
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: INTERNAL_ERROR,
            message:
              'This server is shared by several clients (processSharing "all"); there is no single client to ask',
          },
        })
        return
      }
      this.asked.set(id, session)
      const elicitation = params.elicitationId
      if (elicitation !== undefined)
        this.elicitations.set(String(elicitation), session)
      session.deliver(message)
      return
    }
    // A notification.
    const { method } = message
    if (method === 'notifications/progress') {
      const entry = this.progress.get(String(params.progressToken))
      if (entry)
        entry.session.deliver({
          ...message,
          params: { ...params, progressToken: entry.token },
        })
      return
    }
    if (method === 'notifications/resources/updated') {
      this.subscribers
        .get(params.uri)
        ?.forEach((session) => session.deliver(message))
      return
    }
    if (LIST_CHANGES.has(method)) {
      this.sessions.forEach((session) => session.deliver(message))
      return
    }
    // A task's status, for the session that started it.
    if (method === 'notifications/tasks/status') {
      this.tasks.get(String(params.taskId))?.deliver(message)
      return
    }
    if (method === 'notifications/elicitation/complete') {
      this.elicitations.get(String(params.elicitationId))?.deliver(message)
      return
    }
    if (method === 'notifications/cancelled') {
      // The process gave up on something it asked a client.
      const session = this.asked.get(String(params.requestId))
      this.asked.delete(String(params.requestId))
      session?.deliver(message)
      return
    }
    // A log message, or anything else: for the one session it can be for.
    const session = this.busySession()
    if (method === 'notifications/message' && session) {
      if (session.hears(params.level)) session.deliver(message)
      return
    }
    session?.deliver(message)
  }

  // The process stopped: every request in flight fails, and nothing more
  // reaches it until it is started again (replaced) or given up on (lost).
  private stopped(code: number | null, signal: string | null) {
    this.down = true
    // A handshake that was made is made again; one still waited on is kept,
    // and made on the replacement, so the sessions waiting are answered.
    if (this.ready) this.handshake = undefined
    this.ready = false
    this.outbound.forEach((entry) => {
      entry.session.deliver({
        jsonrpc: '2.0',
        id: entry.id,
        error: {
          code: INTERNAL_ERROR,
          message: `The shared server process stopped (code=${code}, signal=${signal})`,
        },
      })
    })
    this.outbound.clear()
    // Nor will what was given up on be answered; a new process's questions
    // are its own.
    this.givenUp.forEach(({ timer }) => clearTimeout(timer))
    this.givenUp.clear()
    this.progress.clear()
    this.asked.clear()
    this.own.clear()
    // Tasks and elicitations were the stopped process's: a new one may use
    // the same ids for other sessions'.
    this.tasks.clear()
    this.elicitations.clear()
    // What waited for this process is over with it: its requests were just
    // failed, and a later process must not run them.
    this.held = []
  }

  /** Started again in its slot: the handshake again, then the sessions. */
  replaced(process: ServerProcess) {
    this.process = process
    this.down = false
    this.attach()
    // A handshake cut off, or asked for while it was down, is made now; a
    // process that made its handshake makes it again; one that never did
    // waits for its first session's initialize.
    if (this.handshake) this.shake()
    else if (this.version !== undefined) void this.handshakeFor(this.version)
  }

  /** Given up on: every session ends, as its own process would. */
  lost() {
    this.sessions.forEach((session) => session.ended())
  }
}

/** One session's view of a shared process, as a peer. */
export class SharedSession implements Peer {
  level?: string
  private initializing?: Id
  private left = false
  private over = false

  constructor(
    private readonly shared: SharedProcess,
    private readonly owner: ChildOwner,
    private readonly leaveSlot: () => void,
    // A health probe's: its initialize doesn't choose the version.
    private readonly probe: boolean,
  ) {}

  get gone() {
    return this.over
  }

  /** Whether a log message at `level` is one this session asked for. */
  hears(level: unknown) {
    if (this.level === undefined) return true
    return LEVELS.indexOf(String(level)) >= LEVELS.indexOf(this.level)
  }

  deliver(message: Message) {
    if (this.left) return
    this.owner.message(message, JSON.stringify(message))
  }

  // An answer of the gateway's, under the session's own id.
  private reply(id: Id, result: object) {
    queueMicrotask(() => this.deliver({ jsonrpc: '2.0', id, result }))
  }

  private refuse(id: Id, message: string) {
    queueMicrotask(() =>
      this.deliver({
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message },
      }),
    )
  }

  write(message: JSONRPCMessage) {
    if (this.left) return
    const m = message as Message
    const params = m.params ?? {}
    const isRequest = 'method' in m && m.id !== undefined
    if (!isRequest) {
      if ('method' in m) this.notification(m)
      else this.shared.answer(this, m)
      return
    }
    switch (m.method) {
      case 'initialize':
        this.initializing = m.id
        void this.shared
          .handshakeFor(params.protocolVersion, !this.probe)
          .then((answer) => {
            if (this.initializing !== m.id) return
            this.deliver({ ...answer, id: m.id })
          })
        return
      case 'logging/setLevel':
        // A level the protocol doesn't have is refused, as a server would.
        if (!LEVELS.includes(params.level)) {
          this.refuse(m.id, `Invalid log level: ${params.level}`)
          return
        }
        this.level = params.level
        this.shared.levelChanged()
        this.reply(m.id, {})
        return
      case 'resources/subscribe':
        if (this.shared.subscribed(this, params.uri)) {
          this.reply(m.id, {})
          return
        }
        break
      case 'resources/unsubscribe':
        this.shared.unsubscribed(this, params.uri)
        this.reply(m.id, {})
        return
      case 'tasks/get':
      case 'tasks/result':
      case 'tasks/cancel':
        if (!this.shared.owns(this, params.taskId)) {
          this.refuse(m.id, 'No such task')
          return
        }
        break
    }
    this.shared.request(this, m)
  }

  private notification(m: Message) {
    // The process was initialized by the gateway, once.
    if (m.method === 'notifications/initialized') return
    if (m.method === 'notifications/cancelled') {
      this.shared.cancel(this, m)
      return
    }
    // Roots changed for one client: the process asked no client for roots.
    if (m.method === 'notifications/roots/list_changed') return
    this.shared.send(m)
  }

  /** The process was given up on: this session ends. */
  ended() {
    if (this.over) return
    this.over = true
    this.owner.exit(null, null)
  }

  end() {
    this.leave()
  }

  async stop() {
    this.leave()
  }

  private leave() {
    if (this.left) return
    this.left = true
    this.shared.leave(this)
    this.leaveSlot()
  }
}
