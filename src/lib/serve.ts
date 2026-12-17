import type { IncomingMessage, Server, ServerResponse } from 'http'
import type { Duplex } from 'node:stream'
import type { AddressInfo } from 'node:net'
import { createServer } from 'http'
import express from 'express'
import type { Logger } from '../types.js'
import type { ServerStatus } from './serverStatus.js'
import type { InboundAuth } from './inboundAuth.js'
import { keepConnectionsAlive } from './keepConnectionsAlive.js'
import { sendPlainText } from './plainText.js'
import { listenOn, type ListenerOptions } from './listenHost.js'

/**
 * Where the gateway serves its own pages, outside every server's routes:
 * the connect page of `tokenSharing: "user"`, under `baseUrl`.
 */
export const CONNECT_PATH = '/.supergateway'

/** The gateway's own pages: what they don't answer is passed on. */
export type OwnPages = (
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
) => void

/**
 * One server's part of a listening gateway: its routes, ready to be served on
 * a port it shares with others, or has to itself.
 */
export interface Mount {
  /**
   * The server's routes, at their full paths. An Express app, so it can be
   * listened on directly when it is the only one.
   */
  app: express.Express
  /** The URL path its requests start with; `/` takes every request. */
  path: string
  /** For a WebSocket server: the path it upgrades, and how. */
  upgrade?: {
    path: string
    handle: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
  }
  /** Logs the server's URLs, once the port is open. */
  listening: (host: string | undefined, port: number) => void
  /** Stops its sessions and children, for the gateway's shutdown. */
  close: () => Promise<void>
  /** What it is doing now, for `status()`. */
  status: () => ServerStatus
  /**
   * With `jwt`: the URLs of its resource metadata, which are outside its
   * path (RFC 9728 puts them at the root), the root's last.
   */
  metadataPaths?: string[]
  /** With `jwt`: who a request is from, if its token lets it in. */
  authenticate?: (req: IncomingMessage) => Promise<InboundAuth | undefined>
}

/**
 * The mount a request belongs to: the one with the longest path the request's
 * path starts with, segment by segment, so `/git` takes `/git/sse` but not
 * `/github/sse`.
 */
export function mountFor<M extends Pick<Mount, 'path'>>(
  mounts: M[],
  path: string,
): M | undefined {
  let found: M | undefined
  for (const mount of mounts) {
    const inside =
      mount.path === '/' ||
      path === mount.path ||
      path.startsWith(`${mount.path}/`)
    if (
      inside &&
      (found === undefined || mount.path.length > found.path.length)
    )
      found = mount
  }
  return found
}

export type ServeOptions = ListenerOptions & {
  logger: Logger
  mounts: Mount[]
  /** The gateway's own health endpoints. */
  healthEndpoints: string[]
  /** The gateway's own pages, if it has any (the connect page). */
  pages?: OwnPages
  /** Told where the port opened, after the mounts have logged it. */
  onListening?: (bound: AddressInfo) => void
  /** What the `listening` event says about the port: see `announce`. */
  describe?: Describe
}

/** The `listening` event's data, once the port is known. */
export type Describe = (port: number) => Record<string, unknown>

/**
 * The line that says the port is open. A logger with events (JSON) gets it
 * as the `listening` event, with what `describe` says; any other gets the
 * same text it always has.
 */
const announce = (logger: Logger, port: number, describe?: Describe) => {
  const msg = `Listening on port ${port}`
  if (logger.event && describe) logger.event('listening', msg, describe(port))
  else logger.info(msg)
}

/**
 * Listens on `port` for several servers, and owns what is the gateway's
 * rather than one server's: keep-alive and the gateway's own health
 * endpoints. One Express app answers those and sends every other request to
 * its mount; a request no mount takes gets Express's 404. The shutdown is the
 * caller's (see launch.ts).
 */
export function serveMounts({
  logger,
  mounts,
  healthEndpoints,
  pages,
  onListening: told,
  describe,
  ...listener
}: ServeOptions): Server {
  const { host } = listener
  const handler = shared(mounts, healthEndpoints, pages)

  const onListening = (bound: AddressInfo) => {
    announce(logger, bound.port, describe)
    // Never empty: a gateway serves at least one server.
    mounts.forEach((mount) => mount.listening(host, bound.port))
    told?.(bound)
  }

  const sockets = mounts.filter((mount) => mount.upgrade !== undefined)
  if (sockets.length === 0)
    return keepConnectionsAlive(listenOn(handler, listener, onListening))
  // @types/express declares RequestHandler as returning `void | Promise<void>`,
  // and Application extends it, so the rule sees a possibly-async handler.
  // Express 4's app is not one: it is `function (req, res, next) {
  // app.handle(req, res, next) }` — arity 3, returns undefined. Passing it to
  // http.createServer is the documented pattern, so this is a declaration
  // artifact rather than a floating promise.
  // eslint-disable-next-line @typescript-eslint/no-misused-promises
  const httpServer: Server = keepConnectionsAlive(createServer(handler))
  // An upgrade for no WebSocket path still goes to one, which refuses it the
  // way a WebSocket server alone on the port always has.
  httpServer.on('upgrade', (req, socket, head) => {
    // Always set on a request a server received; only a client's own
    // IncomingMessage lacks it.
    const path = req.url!.split('?')[0]
    const target =
      sockets.find((mount) => mount.upgrade!.path === path) ?? sockets[0]
    target.upgrade!.handle(req, socket, head)
  })
  return listenOn(httpServer, listener, onListening)
}

/**
 * A server alone on the port, listened on exactly as each gateway's own
 * function listens for it: its own app, and its own upgrades for WebSocket.
 */
export function listenAlone(
  mount: Mount,
  listener: ListenerOptions,
  logger: Logger,
  onListening: (bound: AddressInfo) => void,
  describe?: Describe,
  pages?: OwnPages,
): Server {
  const ready = (bound: AddressInfo) => {
    announce(logger, bound.port, describe)
    mount.listening(listener.host, bound.port)
    onListening(bound)
  }
  // The gateway's own pages first; without any, the server's app as ever.
  const app = pages ? withPages(mount.app, pages) : mount.app
  if (!mount.upgrade)
    return keepConnectionsAlive(listenOn(app, listener, ready))
  // See the createServer note in serveMounts.
  // eslint-disable-next-line @typescript-eslint/no-misused-promises
  const httpServer = keepConnectionsAlive(createServer(app))
  httpServer.on('upgrade', mount.upgrade.handle)
  return listenOn(httpServer, listener, ready)
}

// An app that answers the gateway's own pages, and passes the rest to
// `app`, as several servers' shared one does.
function withPages(app: express.Express, pages: OwnPages) {
  const outer = express()
  outer.use(pages)
  // See the note on Express 4's app in `shared`.
  outer.use((req, res, next) => void app(req, res, next))
  return outer
}

/**
 * Which mount answers each resource metadata URL. Each server's own URL
 * (the first: its resource's path inserted, which the startup checks keep
 * to one server) is its own; the root one too, if only one server has it.
 * When several do, it is `undefined`, served by none: which resource the
 * origin is can't be said, and clients use the URL their challenge names.
 */
export function metadataOwners(mounts: Mount[]) {
  const owners = new Map<string, Mount | undefined>()
  for (const mount of mounts)
    if (mount.metadataPaths) owners.set(mount.metadataPaths[0], mount)
  const named = new Set(owners.keys())
  for (const mount of mounts)
    for (const path of mount.metadataPaths?.slice(1) ?? [])
      if (!named.has(path))
        owners.set(path, owners.has(path) ? undefined : mount)
  return owners
}

function shared(
  mounts: Mount[],
  healthEndpoints: string[],
  pages: OwnPages | undefined,
) {
  const app = express()
  for (const ep of healthEndpoints)
    app.get(ep, (_req, res) => {
      sendPlainText(res, 'ok')
    })
  if (pages) app.use(pages)
  const metadata = metadataOwners(mounts)
  app.use((req, res, next) => {
    // A metadata URL more than one server has goes to none of them.
    const mount = metadata.has(req.path)
      ? metadata.get(req.path)
      : mountFor(mounts, req.path)
    if (!mount) return next()
    // An Express 4 app returns nothing; @types/express says it may return a
    // promise (see the createServer note in serveMounts).
    void mount.app(req, res, next)
  })
  return app
}

/**
 * Why several servers can't share the port as configured, if they can't: a
 * URL one of them serves that its requests would never reach, because the
 * gateway's health endpoint answers it, or another server's path holds it.
 */
export function routeConflict(
  servers: { name: string; path: string; routes: string[] }[],
  healthEndpoints: string[],
): string | undefined {
  for (const server of servers)
    for (const route of server.routes) {
      if (healthEndpoints.includes(route))
        return `"${server.name}" serves ${route}, which is also the gateway's health endpoint`
      // Every route is under its server's own path, so some server holds it.
      const owner = mountFor(servers, route)!
      if (owner !== server)
        return `"${server.name}" serves ${route}, but "${owner.name}" at ${owner.path} would receive it. Give one of them a different "path"`
    }
  return undefined
}
