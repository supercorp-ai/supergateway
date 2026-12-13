import type { JSONRPCMessage } from './modernSdk.js'
import type { ModernChild } from './upstreamModernChild.js'
import type { ServerProcess } from './serverProcess.js'
import type { Logger } from '../types.js'
import { GIVEN_UP_MS } from './sharedProcess.js'

/**
 * One server process that every 2026-07-28 request of an entry shares
 * (`processSharing: "all"`). That revision is built for it: a connection is
 * not a session, each request carries its own version, capabilities and log
 * level, and a server asks nothing of a client except in the answer to its
 * request. So what is shared is only the pipe:
 *
 * - each request's id is renumbered into a namespace of the gateway's, and
 *   its answer goes back under its own; so are its progress token and, for
 *   `subscriptions/listen`, the subscription id its notifications carry;
 * - a cancellation is translated, and reaches only the request it names;
 * - a log message, which says nothing of whom it is for, goes to the one
 *   request in flight, or to none. A request cancelled, or closed with
 *   calls in flight, still counts while the process may be at them, until
 *   it answers or GIVEN_UP_MS passes (see sharedProcess.ts), so what it
 *   says meanwhile never goes to another request;
 * - when the process stops, every request on it fails.
 *
 * The one place this gives up transparency: the server sees the gateway's
 * ids, not the client's.
 */

type Message = { [key: string]: any }
const SUBSCRIPTION = 'io.modelcontextprotocol/subscriptionId'

interface Outbound {
  child: SharedModernChild
  id: string | number
  progressToken?: string
}

export class SharedModernProcess {
  private next = 0
  private readonly outbound = new Map<string, Outbound>()
  // Calls given up on, by the process's id: the requests still busy with
  // them (see GIVEN_UP_MS).
  private readonly givenUp = new Map<
    string,
    { child: SharedModernChild; timer: NodeJS.Timeout }
  >()
  private readonly progress = new Map<
    string,
    { child: SharedModernChild; token: string | number }
  >()
  private readonly children = new Set<SharedModernChild>()
  process: ServerProcess

  constructor(
    process: ServerProcess,
    private readonly logger: Logger,
  ) {
    this.process = process
    this.attach()
  }

  private attach() {
    this.process.owner = {
      message: (message) => this.fromProcess(message),
      nonJson: (line) => this.logger.error(`Child non-JSON: ${line}`),
      stderr: (text) => this.logger.error(`Child stderr: ${text}`),
      failure: (_kind, err) =>
        this.logger.error('Shared server process failure:', err),
      exit: (code, signal) =>
        this.stopped(new Error(`Child exited: code=${code}, signal=${signal}`)),
      output: () => undefined,
    }
  }

  /** A request joining the process. */
  join(child: SharedModernChild) {
    this.children.add(child)
  }

  /** A request's message, renumbered for the process. */
  send(child: SharedModernChild, message: Message): Promise<void> {
    // A 2026-07-28 client sends requests and notifications only: the
    // server asks it nothing, so it answers nothing.
    if (message.id !== undefined) {
      const id = `sg:${++this.next}`
      const entry: Outbound = { child, id: message.id }
      let params = message.params
      const token = params?._meta?.progressToken
      if (token !== undefined) {
        entry.progressToken = `sg:p${++this.next}`
        this.progress.set(entry.progressToken, { child, token })
        params = {
          ...params,
          _meta: { ...params._meta, progressToken: entry.progressToken },
        }
      }
      this.outbound.set(id, entry)
      message = { ...message, id, params }
    } else if (message.method === 'notifications/cancelled') {
      const found = [...this.outbound].find(
        ([, entry]) =>
          entry.child === child && entry.id === message.params?.requestId,
      )
      // Only a request of its own can be cancelled.
      if (!found) return Promise.resolve()
      this.giveUp(found[0], found[1])
      message = {
        ...message,
        params: { ...message.params, requestId: found[0] },
      }
    }
    return this.process.write(message as JSONRPCMessage)
  }

  private settle(id: string, entry: Outbound) {
    this.outbound.delete(id)
    if (entry.progressToken !== undefined)
      this.progress.delete(entry.progressToken)
  }

  // A call its request gave up on: owed nothing more, but its request stays
  // busy with it until the process answers it or GIVEN_UP_MS passes.
  private giveUp(id: string, entry: Outbound) {
    this.settle(id, entry)
    const timer = setTimeout(() => this.givenUp.delete(id), GIVEN_UP_MS)
    timer.unref()
    this.givenUp.set(id, { child: entry.child, timer })
  }

  /** A request over: whatever it still had in flight is cancelled. */
  leave(child: SharedModernChild) {
    this.children.delete(child)
    this.outbound.forEach((entry, id) => {
      if (entry.child !== child) return
      this.giveUp(id, entry)
      void this.process
        .write({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: id, reason: 'The client left' },
        } as JSONRPCMessage)
        .catch(() => {})
    })
  }

  /** Whether a request still waits for anything from the process. */
  owes(child: SharedModernChild) {
    return [...this.outbound.values()].some((entry) => entry.child === child)
  }

  private fromProcess(message: Message) {
    // An answer.
    if (message.id !== undefined && !('method' in message)) {
      const entry = this.outbound.get(String(message.id))
      if (!entry) {
        // Given up on, and answered after all: for no one, and no longer
        // keeping its request busy.
        clearTimeout(this.givenUp.get(String(message.id))?.timer)
        this.givenUp.delete(String(message.id))
        return
      }
      this.settle(String(message.id), entry)
      entry.child.deliver({ ...message, id: entry.id })
      return
    }
    const meta = message.params?._meta
    // A subscription's notification names the listen request it is for.
    if (meta?.[SUBSCRIPTION] !== undefined) {
      const entry = this.outbound.get(String(meta[SUBSCRIPTION]))
      entry?.child.deliver({
        ...message,
        params: {
          ...message.params,
          _meta: { ...meta, [SUBSCRIPTION]: entry.id },
        },
      })
      return
    }
    if (message.method === 'notifications/progress') {
      const entry = this.progress.get(String(message.params?.progressToken))
      entry?.child.deliver({
        ...message,
        params: { ...message.params, progressToken: entry.token },
      })
      return
    }
    // Anything else says nothing of whom it is for: the one request in
    // flight, counting calls given up on, or none. One that has closed
    // hears nothing, and no other in its place.
    const busy = new Set(
      [...this.outbound.values(), ...this.givenUp.values()].map(
        ({ child }) => child,
      ),
    )
    if (busy.size === 1) [...busy][0].deliver(message)
  }

  private stopped(error: Error) {
    this.outbound.clear()
    this.givenUp.forEach(({ timer }) => clearTimeout(timer))
    this.givenUp.clear()
    this.progress.clear()
    this.children.forEach((child) => child.failed(error))
  }

  /** Started again in its slot: new requests reach the new process. */
  replaced(process: ServerProcess) {
    this.process = process
    this.attach()
  }
}

/** One 2026-07-28 request on a shared process, as a ModernChild. */
export class SharedModernChild implements ModernChild {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  private closed = false
  private joined = false

  constructor(
    private readonly shared: () => SharedModernProcess,
    private readonly release: () => void,
  ) {}

  async start() {
    this.shared().join(this)
    this.joined = true
  }

  deliver(message: Message) {
    if (!this.closed) this.onmessage?.(message as JSONRPCMessage)
  }

  failed(error: Error) {
    if (this.closed) return
    this.onerror?.(error)
    void this.close()
  }

  async send(message: JSONRPCMessage) {
    if (this.closed || !this.joined) throw new Error('MCP child is closed')
    await this.shared().send(this, message as Message)
  }

  // A notification has no answer: nothing more is owed.
  async finish() {
    await this.close()
  }

  hold(drained: Promise<void> | undefined) {
    this.shared().process.hold(drained)
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.onclose?.()
    if (this.joined) this.shared().leave(this)
    this.release()
  }
}
