import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import express from 'express'
import type { StartPeer } from './peer.js'
import type { ModernChild } from './upstreamModernChild.js'
import type { Mount } from './serve.js'

/**
 * The library's hooks, as one server sees them: bound to its name, with the
 * caller's errors already turned into refusals or log lines (see api.ts).
 * The command line has none, so nothing here runs for it.
 */
export interface ServerHooks {
  /** Every HTTP request and upgrade to the server's routes. */
  request?: (request: HookRequest) => Promise<Refusal | undefined>
  /** Every JSON-RPC message, both ways; one to the server can be refused. */
  message?: (
    direction: 'toServer' | 'toClient',
    message: JSONRPCMessage,
  ) => Promise<Refusal | undefined>
  /** One of the server's processes exited. */
  processExit?: (exit: {
    pid: number | undefined
    code: number | null
    signal: string | null
  }) => void
  /** The health check found the server healthy or unhealthy, as it was not. */
  healthChange?: (health: { healthy: boolean; error?: string }) => void
}

export interface HookRequest {
  method: string
  /** Without the query. */
  path: string
  headers: IncomingMessage['headers']
  remoteAddress: string | undefined
}

/** Why a request or message is refused, as the client is told. */
export interface Refusal {
  /** The HTTP status a refused request gets: 403 unless given. */
  status?: number
  /** The JSON-RPC error code a refused message gets: -32000 unless given. */
  code?: number
  message: string
}

type Message = { [key: string]: any }

const isRequest = (message: Message) =>
  'method' in message && message.id !== undefined
const isNotification = (message: Message) =>
  'method' in message && message.id === undefined

// What a client is answered for a refused request: an error under its id.
const refused = (message: Message, refusal: Refusal) => ({
  jsonrpc: '2.0' as const,
  id: message.id as string | number,
  error: { code: refusal.code ?? -32000, message: refusal.message },
})

/**
 * Whether a message to the server is passed on: a refused request is
 * answered instead, a refused notification dropped. A response, the client
 * answering the server, is never refused: the server is waiting for it.
 */
const passes = (message: Message, refusal: Refusal | undefined) =>
  refusal === undefined || !(isRequest(message) || isNotification(message))

/**
 * A server whose messages pass the `message` hook: each one to the server is
 * held until the hook has decided, in order, so nothing overtakes what came
 * before it; each one from the server is shown to it and delivered at once.
 */
export const hookedPeer =
  (start: StartPeer, hook: NonNullable<ServerHooks['message']>): StartPeer =>
  (owner) => {
    let queue = Promise.resolve()
    const peer = start({
      ...owner,
      message: (message, line) => {
        void hook('toClient', message as JSONRPCMessage)
        owner.message(message, line)
      },
    })
    return {
      write: (message) => {
        queue = queue
          .then(() => hook('toServer', message))
          .then((refusal) => {
            if (passes(message, refusal)) peer.write(message)
            else if (isRequest(message)) {
              const answer = refused(message, refusal!)
              owner.message(answer, JSON.stringify(answer))
            }
          })
      },
      end: () => {
        queue = queue.then(() => peer.end())
      },
      stop: () => peer.stop(),
      get gone() {
        return peer.gone
      },
    }
  }

/** A 2026-07-28 server whose messages pass the `message` hook. */
export class HookedModernChild implements ModernChild {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void

  constructor(
    private readonly child: ModernChild,
    private readonly hook: NonNullable<ServerHooks['message']>,
  ) {
    child.onmessage = (message) => {
      void hook('toClient', message)
      this.onmessage?.(message)
    }
    child.onerror = (error) => this.onerror?.(error)
    child.onclose = () => this.onclose?.()
  }

  start() {
    return this.child.start()
  }

  async send(message: JSONRPCMessage) {
    const refusal = await this.hook('toServer', message)
    if (passes(message, refusal)) return this.child.send(message)
    if (isRequest(message))
      this.onmessage?.(refused(message, refusal!) as JSONRPCMessage)
  }

  finish() {
    return this.child.finish()
  }

  close() {
    return this.child.close()
  }

  hold(drained: Promise<void> | undefined) {
    this.child.hold(drained)
  }
}

const requestOf = (req: IncomingMessage): HookRequest => ({
  method: req.method!,
  path: req.url!.split('?')[0],
  headers: req.headers,
  remoteAddress: req.socket.remoteAddress,
})

// What a refused request is answered: JSON-RPC, as the gateway's own refusals.
const refusalBody = (refusal: Refusal) =>
  JSON.stringify({
    jsonrpc: '2.0',
    error: { code: refusal.code ?? -32000, message: refusal.message },
    id: null,
  })

/**
 * A mount whose requests pass the `request` hook first: its HTTP requests,
 * and its WebSocket upgrades, which never reach its app.
 */
export function hookedMount(
  mount: Mount,
  hook: NonNullable<ServerHooks['request']>,
): Mount {
  const app = express()
  app.use((req, res, next) => {
    void hook(requestOf(req)).then((refusal) => {
      if (refusal === undefined) {
        // See the createServer note in serve.ts.
        void mount.app(req, res, next)
        return
      }
      res
        .status(refusal.status ?? 403)
        .type('application/json')
        .send(refusalBody(refusal))
    })
  })
  const { upgrade } = mount
  return {
    ...mount,
    app,
    ...(upgrade && {
      upgrade: {
        path: upgrade.path,
        handle: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
          void hook(requestOf(req)).then((refusal) => {
            if (refusal === undefined) {
              upgrade.handle(req, socket, head)
              return
            }
            const body = refusalBody(refusal)
            socket.end(
              `HTTP/1.1 ${refusal.status ?? 403} Refused\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
            )
          })
        },
      },
    }),
  }
}
