import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import express from 'express'
import type { StartPeer } from './peer.js'
import type { ModernChild } from './upstreamModernChild.js'
import type { JSONRPCMessage as ModernMessage } from './modernSdk.js'
import type { Mount } from './serve.js'
import type { ServerSource } from './serverSource.js'
import type { LoginEvent } from './loginDenial.js'
import { withEnv } from './childCommand.js'
import { type InboundAuth, authOf } from './inboundAuth.js'
import { remoteFor, remotesOf, signsInEachUser } from './redirects.js'
import type { Principal } from './principal.js'
import { userViews } from './userViews.js'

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
    // Of either protocol era.
    message: object,
  ) => Promise<Refusal | undefined>
  /** One of the server's processes exited. */
  processExit?: (exit: {
    pid: number | undefined
    code: number | null
    signal: string | null
  }) => void
  /** The health check found the server healthy or unhealthy, as it was not. */
  healthChange?: (health: { healthy: boolean; error?: string }) => void
  /** A remote server needs someone to sign in. */
  login?: (event: LoginEvent) => void
  /**
   * What a process started for this request's client gets: env added to
   * its environment, and the key of the processes it may share or reuse.
   * Throws when the hook failed, and the request is refused.
   */
  serverProcess?: (request: HookRequest) => ProcessChoice | undefined
}

/** The library's `serverProcess` answer for one client. */
export interface ProcessChoice {
  env?: Record<string, string>
  key?: string
}

// Each request's client, as its serverProcess answer made it, for whatever
// starts a process for it; none for a request with no choice.
const clients = new WeakMap<object, Client>()

/**
 * Which processes a client may share or reuse, and the env a process
 * started for it gets. The partition is its key, or else its env, each in a
 * namespace of its own so that a key can never equal an env.
 */
export interface Client {
  partition: string
  env: Record<string, string>
}

const clientOf = ({ env = {}, key }: ProcessChoice): Client | undefined => {
  const entries = Object.entries(env)
  // Nothing chosen: as without the hook.
  if (key === undefined && entries.length === 0) return undefined
  return {
    partition:
      key === undefined
        ? `env:${JSON.stringify(entries.sort(([a], [b]) => (a < b ? -1 : 1)))}`
        : `key:${key}`,
    env,
  }
}

// A server as one client gets it: a process started for it has the client's
// env, and a pool hands it only processes of its partition. `base` is the
// server itself, whose pool it is.
const sourceFor = (source: ServerSource, client: Client): ServerSource => {
  if (source.stdioCmd !== undefined)
    return {
      ...source,
      stdioCmd: withEnv(source.stdioCmd, client.env),
      client,
      // The one each client's view is of: views are only made of it.
      base: source,
    }
  if (source.combined)
    return {
      ...source,
      combined: {
        ...source.combined,
        members: source.combined.members.map((member) =>
          sourceFor(member, client),
        ) as typeof source.combined.members,
      },
    }
  // A remote server has no process to give it to.
  return source
}

// Who owns a session: the partition of the client that opened it, and,
// with `jwt`, the principal whose token it opened it with.
const owners = new WeakMap<object, string>()

/**
 * Who a request is from, as one string: the partition the serverProcess
 * hook chose for it, and, with `jwt`, the principal its token is for. The
 * same for every request without the hook or `jwt`.
 */
export const ownerOf = (request: object) =>
  JSON.stringify([partitionOf(request), authOf(request)?.principal.id ?? ''])

/** A request's partition: '' unless the serverProcess hook chose one. */
export const partitionOf = (request: object) =>
  clients.get(request)?.partition ?? ''

/**
 * Records that `session` (a stateful session's transport, an SSE session,
 * a kept 2026-07-28 child) is the client of `request`'s.
 */
export const claim = (session: object, request: object) => {
  owners.set(session, ownerOf(request))
}

/**
 * Whether `request` may use `session`: only a client of the partition that
 * opened it, with a token for the same principal if it opened it with one.
 * Someone who learns another key's or user's session id is told it does
 * not exist, as for any id that doesn't. Without the hook or `jwt`,
 * everyone is in one partition, as always.
 */
export const belongs = (session: object, request: object) =>
  // Every session is claimed before its id is out; one that somehow is not
  // belongs to no one.
  owners.get(session) === ownerOf(request)

/**
 * The server as this request's client gets it: a process started for it as
 * the library's `serverProcess` hook chose, if it did; and, of a remote
 * server that signs in each user (`tokenSharing: "user"`), the view of the
 * request's user, with their own grant. Otherwise `source` itself. Nothing
 * is kept per client: what is, is in the pool, with its processes, or the
 * user's view.
 */
export function forClient<S extends ServerSource>(
  source: S,
  request: object,
): S {
  const client = requestClient(request)
  const chosen = client ? (sourceFor(source, client) as S) : source
  return userSource(chosen, authOf(request)?.principal) as S
}

/**
 * Whose processes a request's client may share or reuse. With `jwt`, only
 * those of the same principal (and the same hook partition, if the hook
 * chose one), so that a pool that keeps processes (`sequential`) or shares
 * them (`all`) never gives one user a process another user's client has
 * used: whatever the server keeps in it is that user's. A process started
 * for the principal alone gets no env of its own, as without `jwt`.
 * Without a principal, the hook's choice, as always.
 */
const requestClient = (request: object): Client | undefined => {
  const chosen = clients.get(request)
  if (!authOf(request)) return chosen
  return { partition: ownerOf(request), env: chosen?.env ?? {} }
}

// A source as `principal` reaches it: itself, unless a remote server of it
// signs in each user; then the user's view of it, kept with their other
// views (see UserViews). A service is no user: it has none.
function userSource(
  source: ServerSource,
  principal: Principal | undefined,
): ServerSource {
  if (
    !principal ||
    principal.type === 'service' ||
    !remotesOf(source).some(signsInEachUser)
  )
    return source
  return userViews().of(principal.id, source, () => userView(source, principal))
}

function userView(source: ServerSource, principal: Principal): ServerSource {
  if (source.upstream) {
    const upstream = remoteFor(source.upstream, principal)
    return upstream === source.upstream ? source : { ...source, upstream }
  }
  // Servers combined, one of which signs in each user: each member as the
  // user reaches it, the others as they are.
  if (source.combined)
    return {
      ...source,
      combined: {
        ...source.combined,
        members: source.combined.members.map((member) =>
          userView(member, principal),
        ) as typeof source.combined.members,
      },
    }
  return source
}

export interface HookRequest {
  method: string
  /** Without the query. */
  path: string
  headers: IncomingMessage['headers']
  remoteAddress: string | undefined
  /** With `jwt`: who sent it, if its access token is valid. */
  auth?: InboundAuth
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
    // Once stopped, what is still waiting for the hook is not sent: its
    // client is gone, and its process may be serving another.
    let stopped = false
    const peer = start({
      ...owner,
      message: (message, line) => {
        void hook('toClient', message as JSONRPCMessage)
        owner.message(message, line)
      },
    })
    // A step that throws (a process that can't be started for the client)
    // fails the client's server, as a failed spawn does; the queue goes on.
    const after = (step: () => Promise<void> | void) => {
      queue = queue
        .then(() => (stopped ? undefined : step()))
        .catch((error: Error) => owner.failure('process', error))
    }
    return {
      write: (message) => {
        after(async () => {
          const refusal = await hook('toServer', message)
          if (stopped) return
          if (passes(message, refusal)) peer.write(message)
          else if (isRequest(message)) {
            const answer = refused(message, refusal!)
            owner.message(answer, JSON.stringify(answer))
          }
        })
      },
      end: () => after(() => peer.end()),
      stop: () => {
        stopped = true
        return peer.stop()
      },
      get gone() {
        return peer.gone
      },
    }
  }

/** A 2026-07-28 server whose messages pass the `message` hook. */
export class HookedModernChild implements ModernChild {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: ModernMessage) => void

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

  private closed = false
  // Each message waits for the ones before it: a slow decision on one never
  // lets a later one (its cancellation, say) reach the server first.
  private queue: Promise<unknown> = Promise.resolve()

  send(message: ModernMessage) {
    const step = this.queue.then(() => this.pass(message))
    this.queue = step.catch(() => {})
    return step
  }

  private async pass(message: ModernMessage) {
    const refusal = await this.hook('toServer', message)
    // Closed while the hook decided: there is no one to send it for.
    if (this.closed) return
    if (passes(message, refusal)) return this.child.send(message)
    if (isRequest(message))
      this.onmessage?.(refused(message, refusal!) as ModernMessage)
  }

  finish() {
    return this.child.finish()
  }

  close() {
    this.closed = true
    return this.child.close()
  }

  hold(drained: Promise<void> | undefined) {
    this.child.hold(drained)
  }
}

// Frozen all the way down.
const frozen = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null)
    for (const inner of Object.values(Object.freeze(value))) frozen(inner)
  return value
}

/** A request as the `request` hook is shown it. */
export const requestOf = (
  req: IncomingMessage,
  auth?: InboundAuth,
): HookRequest => ({
  method: req.method!,
  path: req.url!.split('?')[0],
  // A copy: what a hook does with it never changes the request.
  headers: structuredClone(req.headers),
  remoteAddress: req.socket.remoteAddress,
  // Who sent it is the gateway's to say: no hook can change it, for the
  // next hook or for the session it opens.
  ...(auth && { auth: frozen(structuredClone(auth)) }),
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
 * and its WebSocket upgrades, which never reach its app. With `jwt`, the
 * token is checked first, so the hooks know who sent it; a request it
 * doesn't let in still reaches them, as one without its API key does, and
 * is refused after, by the mount.
 */
export function hookedMount(
  mount: Mount,
  { request = async () => undefined, serverProcess }: ServerHooks,
  /** Its health endpoints, never shown to the hooks: probes aren't clients. */
  healthEndpoints: string[],
): Mount {
  // Nor is a client's reading of its resource metadata, public and the
  // gateway's own: a hook that refuses what has no token would hide it.
  const open = (req: express.Request) =>
    (req.method === 'GET' && healthEndpoints.includes(req.path)) ||
    (['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      mount.metadataPaths?.includes(req.path))
  // Whether the request goes on: refused by the request hook, or by a
  // serverProcess hook that failed; otherwise its answer is kept for it.
  const check = async (req: IncomingMessage) => {
    const asked = requestOf(req, await mount.authenticate?.(req))
    const refusal = await request(asked)
    if (refusal || !serverProcess) return refusal
    try {
      const choice = serverProcess(asked)
      const client = choice && clientOf(choice)
      if (client) clients.set(req, client)
      return undefined
    } catch {
      return {
        status: 500,
        message: 'The server process could not be prepared',
      }
    }
  }
  const app = express()
  app.use((req, res, next) => {
    if (open(req)) {
      void mount.app(req, res, next)
      return
    }
    void check(req).then((refusal) => {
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
  // Upgrades whose hook is still deciding: a stop ends them, rather than
  // waiting for a hook that may never settle.
  const deciding = new Set<Duplex>()
  return {
    ...mount,
    app,
    close: async () => {
      // A socket destroyed here is not upgraded once its hook settles: ws
      // takes only a socket it can still read and write.
      deciding.forEach((socket) => socket.destroy())
      await mount.close()
    },
    ...(upgrade && {
      upgrade: {
        path: upgrade.path,
        handle: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
          // Node takes its own error listener off an upgrade's socket: one
          // reset while the hook decides, or while a refusal is written,
          // would otherwise be uncaught.
          const ignore = () => {}
          socket.on('error', ignore)
          deciding.add(socket)
          void check(req).then((refusal) => {
            deciding.delete(socket)
            if (refusal === undefined) {
              socket.off('error', ignore)
              upgrade.handle(req, socket, head)
              return
            }
            const body = refusalBody(refusal)
            // Once the refusal is written the socket goes; its listener stays.
            socket.once('finish', () => socket.destroy())
            socket.end(
              `HTTP/1.1 ${refusal.status ?? 403} Refused\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
            )
          })
        },
      },
    }),
  }
}
