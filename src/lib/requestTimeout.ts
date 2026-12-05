import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import type { ChildOwner, StartPeer } from './peer.js'
import type { ModernChild } from './upstreamModernChild.js'
import type { JSONRPCMessage as ModernMessage } from './modernSdk.js'

/**
 * `requestTimeout`: a client's request that gets no answer in time is
 * cancelled at the server, and the client is answered with an error under
 * its own id. An answer that comes after is dropped: the client has had
 * one. Initialize is left alone; `processStartTimeout` is for a server that
 * is slow to start.
 */

// The error a timed-out request is answered with.
export const TIMED_OUT = -32001

type Id = string | number
type Message = { [key: string]: any }

const timedOut = (id: Id, ms: number) => ({
  jsonrpc: '2.0' as const,
  id,
  error: {
    code: TIMED_OUT,
    message: `Request timed out after ${ms} ms (requestTimeout)`,
  },
})

const cancelled = (id: Id, ms: number) =>
  ({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: id, reason: `Timed out after ${ms} ms` },
  }) as JSONRPCMessage

// What a request to time looks like: one with an id, but not initialize.
const timed = (message: Message) =>
  'method' in message &&
  message.id !== undefined &&
  message.method !== 'initialize'

/** The clock each request runs on, and the answers past it, dropped. */
class Clock {
  private readonly timers = new Map<Id, NodeJS.Timeout>()
  private readonly expired = new Set<Id>()

  constructor(
    private readonly ms: number,
    private readonly expire: (id: Id) => void,
  ) {}

  start(message: Message) {
    if (!timed(message)) return
    const { id } = message
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id)
        this.expired.add(id)
        this.expire(id)
      }, this.ms),
    )
  }

  /** Whether an answer from the server is one the client should get. */
  answered(message: Message) {
    if ('method' in message || message.id === undefined) return true
    const timer = this.timers.get(message.id)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(message.id)
      return true
    }
    if (!this.expired.has(message.id)) return true
    this.expired.delete(message.id)
    return false
  }

  stop() {
    this.timers.forEach((timer) => clearTimeout(timer))
    this.timers.clear()
  }
}

/** A legacy server whose requests time out after `ms`. */
export const timedPeer =
  (start: StartPeer, ms: number): StartPeer =>
  (owner: ChildOwner) => {
    const clock = new Clock(ms, (id) => {
      peer.write(cancelled(id, ms))
      const error = timedOut(id, ms)
      owner.message(error, JSON.stringify(error))
    })
    const peer = start({
      ...owner,
      message: (message, line) => {
        if (clock.answered(message)) owner.message(message, line)
      },
      exit: (code, signal) => {
        clock.stop()
        owner.exit(code, signal)
      },
    })
    return {
      write: (message) => {
        clock.start(message)
        peer.write(message)
      },
      end: () => peer.end(),
      stop: () => {
        clock.stop()
        return peer.stop()
      },
      get gone() {
        return peer.gone
      },
    }
  }

/** A 2026-07-28 server whose requests time out after `ms`. */
export class TimedModernChild implements ModernChild {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: ModernMessage) => void
  private readonly clock: Clock

  constructor(
    private readonly child: ModernChild,
    ms: number,
  ) {
    this.clock = new Clock(ms, (id) => {
      void child.send(cancelled(id, ms)).catch(() => {})
      this.onmessage?.(timedOut(id, ms) as ModernMessage)
    })
    child.onmessage = (message) => {
      if (this.clock.answered(message)) this.onmessage?.(message)
    }
    child.onerror = (error) => this.onerror?.(error)
    child.onclose = () => {
      this.clock.stop()
      this.onclose?.()
    }
  }

  start() {
    return this.child.start()
  }

  send(message: ModernMessage) {
    this.clock.start(message)
    return this.child.send(message)
  }

  finish() {
    return this.child.finish()
  }

  close() {
    this.clock.stop()
    return this.child.close()
  }

  hold(drained: Promise<void> | undefined) {
    this.child.hold(drained)
  }
}
