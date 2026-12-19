import type { IncomingMessage } from 'node:http'
import { BlockList, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import type { CorsOptions } from 'cors'
import type { RequestHandler } from 'express'
import type { Logger } from '../types.js'

/**
 * The two ways a web page could use a gateway on its visitor's own machine
 * that has no API key, and the checks that stop them without touching anyone
 * else.
 *
 * Both apply to connections that arrive on a loopback address, which is where
 * a page in the visitor's browser usually reaches this machine, and only to
 * requests a browser made: clients that are not browsers send neither
 * `Origin` nor `Sec-Fetch-Site`, so they are never affected.
 *
 * A page can also reach this machine on one of its own other addresses (its
 * LAN or tailnet address, or its mDNS name). Such a connection comes from
 * this machine itself, so each check also covers it, narrowed to what only a
 * browser talking straight to the gateway sends, so that a proxy or tunnel on
 * this machine that forwards to that address is never affected:
 * - DNS rebinding: only when `Host` names the very port the connection
 *   arrived on. A proxy forwards a `Host` with no port or with its own.
 * - Another site's WebSocket: only when `Host` is an address or a name of the
 *   local network. A proxy forwards its public name.
 *
 * Connections from other machines and containers come from addresses that
 * are not this machine's, and are not affected. This machine's addresses are
 * read only once a request would otherwise be refused, so no other request
 * pays for it.
 */

/** `--cors` as `corsOrigin.ts` gives it: off, any origin, or a list. */
type Cors = CorsOptions['origin']

/** Whether `--cors` allows `origin`, as the `cors` package decides it. */
export const corsAllows = (cors: Cors, origin: string) =>
  cors === '*' ||
  cors === true ||
  (Array.isArray(cors) &&
    (cors as (string | RegExp)[]).some((item) =>
      typeof item === 'string' ? item === origin : item.test(origin),
    ))

const unbracketed = (hostname: string) => hostname.replace(/^\[|\]$/g, '')

/** A connection that reached this machine on a loopback address. */
export const onLoopback = (req: IncomingMessage) => {
  const address = (req.socket.localAddress ?? '').replace(/^::ffff:/, '')
  return address === '::1' || /^127\./.test(address)
}

/** A name only this machine answers to: localhost, *.localhost or an address. */
export const localName = (hostname: string) =>
  hostname === 'localhost' ||
  hostname.endsWith('.localhost') ||
  isIP(unbracketed(hostname)) !== 0

// Addresses of this machine and of the networks it is usually on: loopback,
// private (RFC 1918), shared (100.64/10, which Tailscale uses), link-local,
// unique local (fc00::/7, Tailscale's IPv6) and unspecified. IPv4-mapped IPv6
// addresses are checked against the IPv4 ranges.
const nearby = new BlockList()
// Never empty, so not `for` loops with a zero-iteration case.
;(
  [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.168.0.0', 16],
  ] as const
).forEach(([address, prefix]) => nearby.addSubnet(address, prefix, 'ipv4'))
;(
  [
    ['::', 128],
    ['::1', 128],
    ['fc00::', 7],
    ['fe80::', 10],
  ] as const
).forEach(([address, prefix]) => nearby.addSubnet(address, prefix, 'ipv6'))

/**
 * This machine's own addresses, as its interfaces have them now: each call
 * reads the interfaces, so only call it once a request would be refused.
 */
const ownAddresses = () =>
  Object.values(networkInterfaces()).flatMap((each) =>
    // Its type allows a missing list; Node never gives one.
    each!.map(({ address }) => address.replace(/%.*$/, '')),
  )

/**
 * Where a page this machine's browser could trust is served from: a name only
 * this machine answers to, or an address of this machine or of a network it
 * is on. A public address that is not this machine's is a site elsewhere.
 */
export const nearbyHost = (hostname: string, own = ownAddresses) => {
  if (!localName(hostname)) return false
  const address = unbracketed(hostname)
  const family = isIP(address)
  if (family === 0) return true
  return (
    nearby.check(address, family === 4 ? 'ipv4' : 'ipv6') ||
    own().includes(address)
  )
}

/**
 * Where a connection came from, as `ownAddresses` lists addresses: an
 * IPv4-mapped IPv6 address as IPv4, and without an IPv6 zone.
 */
const peerOf = (req: IncomingMessage) =>
  (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '').replace(/%.*$/, '')

/**
 * A connection that came from one of this machine's own addresses but
 * reached it on one that is not loopback: a page in this machine's browser
 * at its LAN address or mDNS name, or a proxy here that forwards there.
 */
const fromOwn = (req: IncomingMessage, own: () => string[]) =>
  own().includes(peerOf(req))

/**
 * Whether `Host` names the port this connection arrived on, as a browser
 * talking straight to the gateway does. A proxy or tunnel forwards a `Host`
 * with no port or with its own: two programs can't listen on one port of
 * one address. A browser sends no port for port 80, so there it can't tell.
 */
const atOwnPort = (req: IncomingMessage) =>
  /:(\d+)$/.exec(req.headers.host ?? '')?.[1] === String(req.socket.localPort)

/**
 * A name a page on the local network is reached at, not one a proxy serves
 * publicly: an address, localhost or *.localhost, *.local (mDNS), *.lan,
 * *.home.arpa, or a single label with no dot.
 */
const localNetworkName = (hostname: string) => {
  const name = hostname.replace(/\.$/, '')
  return (
    localName(name) ||
    /\.(local|lan|home\.arpa)$/.test(name) ||
    !name.includes('.')
  )
}

/** The host name in a `Host` header or an origin, lower case; or undefined. */
export const hostnameOf = (value: string | undefined) => {
  if (!value) return undefined
  try {
    return new URL(value.includes('://') ? value : 'http://' + value).hostname
  } catch {
    return undefined
  }
}

const FORBIDDEN = (message: string) =>
  JSON.stringify({
    jsonrpc: '2.0',
    error: { code: -32001, message: `Forbidden: ${message}` },
    id: null,
  })

/**
 * A1, DNS rebinding: a page at a name of its own that now points at this
 * machine, asking it same-origin. Its browser sends that name as `Host`.
 *
 * Refused: a browser request on a loopback connection that is same-origin
 * (`Sec-Fetch-Site: same-origin`, or an `Origin` with the `Host`'s name or
 * `null`), or that comes from a page on another origin straight to the
 * gateway (an `Origin`, and a `Host` naming the port it arrived on),
 * where `Host` is not a name of this machine nor `--baseUrl`'s, and `--cors`
 * does not allow its origin. A page legitimately served on that same name
 * through a tunnel or proxy here is allowed with `--baseUrl` or `--cors`.
 * Nothing is refused when an API key or `jwt` is set, since a page can't
 * supply either: an authenticated request is never refused for its origin
 * alone (SEP-3609).
 *
 * The same is refused on a connection from one of this machine's own other
 * addresses, but only when `Host` names the port it arrived on: the page's
 * browser is talking straight to the gateway, not through a proxy here.
 */
export function rebindingRefusal(
  req: IncomingMessage,
  { cors, baseUrl }: { cors: Cors; baseUrl?: string },
  own = ownAddresses,
): string | undefined {
  const loopback = onLoopback(req)
  if (!loopback && !atOwnPort(req)) return undefined
  const { host, origin } = req.headers
  const name = hostnameOf(host)
  if (name === undefined || localName(name)) return undefined
  // A page's request can carry `Origin: null`, as WebKit sends for a
  // same-origin request with no referrer. It is taken as the page at Host.
  const opaque = origin === 'null'
  const sameOrigin =
    req.headers['sec-fetch-site'] === 'same-origin' ||
    (origin !== undefined && (opaque || hostnameOf(origin) === name))
  // A page on another origin is left to CORS, which the gateway answers only
  // with --cors; a proxy or tunnel in front may answer it itself. But a
  // browser that kept a preflight answer from the page's own server, from
  // before its name pointed here, asks nothing and sends the request
  // straight to this port. So one that talks straight to the gateway is
  // checked like a same-origin page: without --cors it could never read an
  // answer anyway.
  const straight = origin !== undefined && atOwnPort(req)
  if (!sameOrigin && !straight) return undefined
  if (baseUrl !== undefined && hostnameOf(baseUrl) === name) return undefined
  const atHost = [`http://${host}`, `https://${host}`]
  // `--cors` allows it by the page's origin at Host, or by "null" itself.
  const origins = !origin ? atHost : opaque ? [origin, ...atHost] : [origin]
  if (origins.some((each) => corsAllows(cors, each))) return undefined
  // Last, as it reads the interfaces: only once all else says refuse.
  if (!loopback && !fromOwn(req, own)) return undefined
  return name
}

/** A1 for the HTTP routes: before everything else on the app. */
export function refuseRebinding({
  cors,
  baseUrl,
  apiKeys,
  jwt,
  logger,
}: {
  cors: Cors
  baseUrl?: string
  apiKeys: string[]
  /** The server's `jwt`, if it has one. */
  jwt?: object
  logger: Logger
}): RequestHandler {
  const told = new Set<string>()
  return (req, res, next) => {
    const name =
      apiKeys.length || jwt
        ? undefined
        : rebindingRefusal(req, { cors, baseUrl })
    if (name === undefined) return next()
    if (!told.has(name)) {
      told.add(name)
      logger.info(rebindingLog(name, baseUrl !== undefined, onLoopback(req)))
    }
    res.status(403).type('application/json').send(FORBIDDEN('host not allowed'))
  }
}

export const rebindingLog = (name: string, sse = false, loopback = true) =>
  `Refused a web page's request for ${name}, which reached this machine ${loopback ? 'on a loopback address' : 'from one of its own addresses'} (DNS rebinding). If a page served at ${name} uses this gateway, add ${sse ? `--baseUrl https://${name} or ` : ''}--cors with its origin.`

const extension = /^(chrome|moz|safari-web|ms-browser)-extension:\/\//

/**
 * B1: without `--cors` or a key, a web page on another site can't open a
 * WebSocket that arrived on loopback. Allowed: no `Origin` (every client that
 * is not a browser), the gateway's own name, pages on this machine or a
 * network it is on (localhost, *.localhost, a private, shared, link-local or
 * unique local address, or one of this machine's) and browser extensions.
 *
 * The same is refused on a connection from one of this machine's own other
 * addresses, but only when `Host` is an address or a local network name
 * (`localNetworkName`): a page opening the gateway at this machine's LAN
 * address or mDNS name. A proxy here forwards its public name, so a page on
 * another site using the gateway through it is never refused.
 */
export function crossSiteRefusal(
  req: IncomingMessage,
  own = ownAddresses,
): boolean {
  const { origin, host } = req.headers
  if (origin === undefined) return false
  const loopback = onLoopback(req)
  const at = hostnameOf(host)
  if (!loopback && (at === undefined || !localNetworkName(at))) return false
  if (extension.test(origin)) return false
  // Read once, and only if asked: by nearbyHost or fromOwn below.
  let mine: string[] | undefined
  const once = () => (mine ??= own())
  const from = hostnameOf(origin)
  if (from !== undefined && (from === at || nearbyHost(from, once)))
    return false
  // Last, as it reads the interfaces: only once all else says refuse.
  return loopback || fromOwn(req, once)
}

export const FORBIDDEN_HOST = FORBIDDEN('host not allowed')
export const FORBIDDEN_ORIGIN = FORBIDDEN('origin not allowed')
