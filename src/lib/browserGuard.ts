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
 * Both apply only to connections that arrive on a loopback address, which is
 * where a page in the visitor's browser reaches this machine, and only to
 * requests a browser made: clients that are not browsers send neither
 * `Origin` nor `Sec-Fetch-Site`, so they are never affected. LAN, Docker and
 * remote connections are not loopback, and are not affected either.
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

/** This machine's own addresses, as its interfaces have them now. */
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
 * `null`),
 * where `Host` is not a name of this machine nor `--baseUrl`'s, and `--cors`
 * does not allow its origin. A page legitimately served on that same name
 * through a tunnel or proxy here is allowed with `--baseUrl` or `--cors`.
 * Nothing is refused when an API key or `jwt` is set, since a page can't
 * supply either: an authenticated request is never refused for its origin
 * alone (SEP-3609).
 */
export function rebindingRefusal(
  req: IncomingMessage,
  { cors, baseUrl }: { cors: Cors; baseUrl?: string },
): string | undefined {
  if (!onLoopback(req)) return undefined
  const { host, origin } = req.headers
  const name = hostnameOf(host)
  if (name === undefined || localName(name)) return undefined
  // A page's request can carry `Origin: null`, as WebKit sends for a
  // same-origin request with no referrer. It is taken as the page at Host.
  const opaque = origin === 'null'
  const sameOrigin =
    req.headers['sec-fetch-site'] === 'same-origin' ||
    (origin !== undefined && (opaque || hostnameOf(origin) === name))
  if (!sameOrigin) return undefined
  if (baseUrl !== undefined && hostnameOf(baseUrl) === name) return undefined
  const atHost = [`http://${host}`, `https://${host}`]
  // `--cors` allows it by the page's origin at Host, or by "null" itself.
  const origins = !origin ? atHost : opaque ? [origin, ...atHost] : [origin]
  if (origins.some((each) => corsAllows(cors, each))) return undefined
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
      logger.info(rebindingLog(name, baseUrl !== undefined))
    }
    res.status(403).type('application/json').send(FORBIDDEN('host not allowed'))
  }
}

export const rebindingLog = (name: string, sse = false) =>
  `Refused a web page's request for ${name}, which reached this machine on a loopback address (DNS rebinding). If a page served at ${name} uses this gateway, add ${sse ? `--baseUrl https://${name} or ` : ''}--cors with its origin.`

const extension = /^(chrome|moz|safari-web|ms-browser)-extension:\/\//

/**
 * B1: without `--cors` or a key, a web page on another site can't open a
 * WebSocket that arrived on loopback. Allowed: no `Origin` (every client that
 * is not a browser), the gateway's own name, pages on this machine or a
 * network it is on (localhost, *.localhost, a private, shared, link-local or
 * unique local address, or one of this machine's) and browser extensions.
 */
export function crossSiteRefusal(
  req: IncomingMessage,
  own = ownAddresses,
): boolean {
  const { origin, host } = req.headers
  if (origin === undefined || !onLoopback(req)) return false
  if (extension.test(origin)) return false
  const from = hostnameOf(origin)
  if (from === undefined) return true
  return !nearbyHost(from, own) && from !== hostnameOf(host)
}

export const FORBIDDEN_HOST = FORBIDDEN('host not allowed')
export const FORBIDDEN_ORIGIN = FORBIDDEN('origin not allowed')
