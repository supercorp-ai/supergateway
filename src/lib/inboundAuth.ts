import type { IncomingMessage } from 'node:http'
import type { Express, RequestHandler } from 'express'
import type { VerifyClientCallbackAsync } from 'ws'
import type { CorsOptions } from 'cors'
import {
  ASYMMETRIC,
  CLOCK_SKEW,
  type JwtSettings,
  type OidcSettings,
  type PrincipalClaims,
} from '../config/jwtSettings.js'
import type { Logger } from '../types.js'
import { acceptsApiKey, requireApiKey } from './apiKey.js'
import { isLoopback } from './loopbackHost.js'
import type { Principal } from './principal.js'

/**
 * Who may use a listening server: its API keys, and the access tokens of
 * its `jwt`. A request passes if either check passes, API keys first. With
 * no `jwt`, everything here is exactly `apiKey.ts`, as before.
 *
 * With `jwt`, the server is an OAuth protected resource (RFC 9728, MCP
 * 2025-06-18 and later): it serves its metadata, and a request without a
 * usable token is answered 401 with a `WWW-Authenticate` challenge that
 * says where it is. The token checks themselves (`jose`) are in
 * jwtVerifier.ts, loaded the first time a request is checked.
 */

/** One server's `jwt`, resolved: what its clients' tokens are checked by. */
export interface InboundJwt {
  issuers: string[]
  jwksUrl?: string
  /** A token must be for one of these (`aud`). */
  audiences: string[]
  /** The URL clients reach the server at (RFC 8707, RFC 9728 `resource`). */
  resource: string
  requiredScopes: string[]
  authorizationServers: string[]
  resourceName?: string
  resourceDocumentation?: string
  algorithms: string[]
  /** ms. */
  clockSkew: number
  /** The path its resource metadata is served at, inserted (RFC 9728 §3.1). */
  metadataPath: string
  /** That metadata's URL, as clients are told it. */
  metadataUrl: string
  /** The gateway's own client at the issuer, for its connect page. */
  oidc?: OidcSettings
  /** The claim naming a user in each kind of token, if not `sub`. */
  principalClaims?: PrincipalClaims
}

/**
 * What a passed check tells the library's hooks: who, with which scopes,
 * through which client. Set only for a request a token let in; one an API
 * key let in has none in this version (keys have no names yet). Read-only:
 * a hook is given it frozen, all the way down.
 */
export interface InboundAuth {
  readonly principal: Principal
  readonly scopes: readonly string[]
  readonly clientId?: string
}

// The path every resource's metadata is under (RFC 9728 §3).
const WELL_KNOWN = '/.well-known/oauth-protected-resource'

/** The URL a client connects to, as `routesOf` lists it first. */
const endpointPath = (argv: ServerArgv) =>
  argv.outputTransport === 'sse'
    ? argv.ssePath
    : argv.outputTransport === 'ws'
      ? argv.messagePath
      : argv.streamableHttpPath

/** What resolving a server's `jwt` reads from its command line. */
export interface ServerArgv {
  jwt?: unknown
  outputTransport?: string
  baseUrl?: string
  ssePath?: string
  messagePath?: string
  streamableHttpPath?: string
}

/**
 * A server's `jwt`, resolved for its URL: none without one, or why it can't
 * be used. `resource` is configured, or `baseUrl` and the server's path,
 * never anything a request says (its `Host` would let a client choose the
 * audience its token is checked for).
 */
export function inboundJwtOf(
  argv: ServerArgv,
  node: string = process.versions.node,
): { jwt?: InboundJwt } | { error: string } {
  const settings = argv.jwt as JwtSettings | undefined
  if (!settings) return {}
  if (argv.outputTransport === 'stdio')
    return {
      error:
        'Error: "jwt" applies only when supergateway listens (SSE, WebSocket or Streamable HTTP output); a server bridged to stdio has one client, the process that started it',
    }
  if (Number(node.split('.')[0]) < 20)
    return { error: 'Error: "jwt" needs Node 20 or later' }
  const resource = settings.resource ?? resourceOf(argv)
  if (resource === undefined)
    return {
      error: `Error: "jwt" needs the URL clients reach this server at, to check that tokens are for it: set "baseUrl" (such as "https://mcp.example.com"), or "resource" in "jwt" (the whole URL, such as "https://mcp.example.com${endpointPath(argv)!}")`,
    }
  const url = new URL(resource)
  const path = url.pathname.replace(/\/$/, '')
  const metadataPath = `${WELL_KNOWN}${path}`
  const list = (value: string | string[] | undefined) =>
    value === undefined ? undefined : [value].flat()
  const issuers = list(settings.issuer)!
  return {
    jwt: {
      issuers,
      ...(settings.jwksUrl && { jwksUrl: settings.jwksUrl }),
      audiences: list(settings.audience) ?? [resource],
      resource,
      requiredScopes: (list(settings.requiredScopes) ?? []).flatMap((scope) =>
        scope.split(' '),
      ),
      authorizationServers: list(settings.authorizationServers) ?? issuers,
      ...(settings.resourceName && { resourceName: settings.resourceName }),
      ...(settings.resourceDocumentation && {
        resourceDocumentation: settings.resourceDocumentation,
      }),
      algorithms: settings.algorithms ?? ASYMMETRIC,
      clockSkew: settings.clockSkew ?? CLOCK_SKEW,
      metadataPath,
      metadataUrl: new URL(metadataPath, url.origin).href,
      ...(settings.oidc && { oidc: settings.oidc }),
      ...(settings.principalClaim !== undefined && {
        principalClaims:
          typeof settings.principalClaim === 'string'
            ? {
                accessToken: settings.principalClaim,
                idToken: settings.principalClaim,
              }
            : settings.principalClaim,
      }),
    },
  }
}

// `baseUrl` and the server's path, if `baseUrl` is an http(s) URL.
function resourceOf(argv: ServerArgv) {
  if (!argv.baseUrl) return undefined
  try {
    const base = new URL(argv.baseUrl)
    if (base.protocol !== 'https:' && base.protocol !== 'http:')
      return undefined
  } catch {
    return undefined
  }
  // As the SSE endpoint is built from it: without its trailing slash.
  return `${argv.baseUrl.replace(/\/+$/, '')}${endpointPath(argv)!}`
}

/**
 * Why a resource is not safe to send tokens to (SEP-3602), if it isn't:
 * plain http to another machine lets anyone on the way read them.
 */
export const insecureResource = ({ resource }: InboundJwt) => {
  const url = new URL(resource)
  return url.protocol === 'http:' && !isLoopback(url.hostname)
    ? `WARNING: "jwt" protects ${resource}, which is not https: the tokens clients send it can be read by anyone on the way. Serve it behind https and set "baseUrl" or "resource" to the https URL.`
    : undefined
}

/** The startup line for the check, said only when there is one. */
export function logJwt(logger: Logger, jwt: InboundJwt | undefined) {
  if (!jwt) return
  logger.info(
    `  - Access token: required (issued by ${jwt.issuers.join(', ')} for ${jwt.audiences.join(', ')}${jwt.requiredScopes.length ? `, with scope ${jwt.requiredScopes.join(' ')}` : ''})`,
  )
}

/** The paths a server's metadata is served at: inserted, then the root. */
export const metadataPaths = (jwt: InboundJwt) =>
  jwt.metadataPath === WELL_KNOWN
    ? [WELL_KNOWN]
    : [jwt.metadataPath, WELL_KNOWN]

/** The resource's metadata (RFC 9728 §2), as served. */
export const metadataDocument = (jwt: InboundJwt) => ({
  resource: jwt.resource,
  authorization_servers: jwt.authorizationServers,
  ...(jwt.requiredScopes.length && { scopes_supported: jwt.requiredScopes }),
  bearer_methods_supported: ['header'],
  ...(jwt.resourceName && { resource_name: jwt.resourceName }),
  ...(jwt.resourceDocumentation && {
    resource_documentation: jwt.resourceDocumentation,
  }),
})

/**
 * Serves the resource's metadata, before anything else on the app: it is
 * public, read by clients (browser ones too, so any origin may) before they
 * have a token. Its paths are compared as they are, never as Express route
 * patterns, which a resource's path could otherwise turn into one.
 */
export function serveMetadata(app: Express, jwt: InboundJwt | undefined) {
  if (!jwt) return
  const paths = metadataPaths(jwt)
  const body = JSON.stringify(metadataDocument(jwt))
  app.use((req, res, next) => {
    if (!paths.includes(req.path)) return next()
    if (req.method === 'OPTIONS') {
      res
        .set({
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        })
        .status(204)
        .end()
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    res
      .set({
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'max-age=3600',
        'Content-Type': 'application/json',
      })
      .send(body)
  })
}

/** Why a request is refused, and how it is answered. */
export interface Refusal {
  status: 401 | 403 | 500 | 503
  /** For people: says what is wrong with the token, never what is in it. */
  reason: string
  /** `error` in the challenge (RFC 6750 §3.1), when a token was sent. */
  error?: 'invalid_token' | 'insufficient_scope'
  /** Seconds, for a 503. */
  retryAfter?: number
}

/** What checking a request's token found. */
export type TokenVerdict =
  | {
      auth: InboundAuth
      /** When the token stops being taken (its `exp`, the skew past), in ms. */
      expires: number
    }
  | { refusal: Refusal }

/** What checking a request found: an API key, a token, or why neither. */
export type Verdict = TokenVerdict | { key: true }

/** What jwtVerifier.ts gives: one check per call, of one header value. */
export interface TokenVerifier {
  verify(authorization: string | undefined): Promise<TokenVerdict>
}

// Requests a token let in, who sent them and until when: for the hooks,
// for keeping each session to the one who opened it, and for ending a
// connection when its token expires.
const authenticated = new WeakMap<
  object,
  { auth: InboundAuth; expires: number }
>()

/** Who a request is from, if a token let it in. */
export const authOf = (request: object) => authenticated.get(request)?.auth

// The longest wait setTimeout takes (about 24.8 days); past it, it fires at
// once.
const LONGEST_WAIT = 2 ** 31 - 1

/**
 * Calls `expired` when the token `request` was let in with expires: a
 * connection that outlives the request that opened it (a WebSocket, an SSE
 * stream) must not outlive its token, which every later request would be
 * refused with. Never, for a request no token let in. Returns what cancels
 * it, for a connection that ends first.
 */
export function onExpiry(request: object, expired: () => void) {
  const until = authenticated.get(request)?.expires
  if (until === undefined) return () => {}
  let timer: ReturnType<typeof setTimeout>
  // Checked again when the timer fires: it can fire a millisecond before the
  // clock says the time has come, and it is capped at its longest wait.
  const wait = () => {
    timer = setTimeout(
      () => (until > Date.now() ? wait() : expired()),
      Math.min(until - Date.now(), LONGEST_WAIT),
    )
  }
  wait()
  return () => clearTimeout(timer)
}

/**
 * Ends a Streamable HTTP response a token let in when the token expires,
 * the skew past: a session's GET stream, a POST answered with events, a
 * 2026-07-28 stream, any of which can outlast it. One an API key let in,
 * or that ends first, never.
 */
export const endAtExpiry =
  (logger: Logger): RequestHandler =>
  (req, res, next) => {
    res.on(
      'close',
      onExpiry(req, () => {
        logger.info(
          `The access token of a ${req.method} ${req.path} request has expired: closing its response`,
        )
        res.destroy()
      }),
    )
    next()
  }

/**
 * A server's CORS options: with `jwt`, a browser client may read the
 * challenge too, which says where to get a token; without, as always.
 */
export const corsOptionsOf = (
  origin: CorsOptions['origin'],
  exposed: string[],
  jwt: InboundJwt | undefined,
): CorsOptions => {
  const exposedHeaders = jwt ? [...exposed, 'WWW-Authenticate'] : exposed
  return exposedHeaders.length ? { origin, exposedHeaders } : { origin }
}

/**
 * A server's check, shared by its routes, its WebSocket upgrades and the
 * library's hooks, so that each request is checked once however many ask.
 */
export class JwtGuard {
  private verifier?: Promise<TokenVerifier>
  private readonly verdicts = new WeakMap<IncomingMessage, Promise<Verdict>>()
  private readonly accepts?: ReturnType<typeof acceptsApiKey>
  private readonly wanted: string

  constructor(
    readonly jwt: InboundJwt,
    apiKeys: string[],
    private readonly logger: Logger,
    // How the verifier is loaded: jwtVerifier.ts, unless a test says.
    private readonly load: () => Promise<TokenVerifier> = () =>
      import('./jwtVerifier.js').then(
        ({ JwtVerifier }) => new JwtVerifier(jwt, logger),
      ),
  ) {
    if (apiKeys.length) this.accepts = acceptsApiKey(apiKeys)
    this.wanted = apiKeys.length
      ? 'a valid API key or access token'
      : 'a valid access token'
  }

  /** The verdict on a request: an API key, a token, or why neither. */
  verdict(req: IncomingMessage): Promise<Verdict> {
    let verdict = this.verdicts.get(req)
    if (!verdict) {
      verdict = this.check(req)
      this.verdicts.set(req, verdict)
    }
    return verdict
  }

  private async check(req: IncomingMessage): Promise<Verdict> {
    // A key's request has no principal: keys have no names yet.
    if (this.accepts?.(req.headers)) return { key: true }
    let verdict: TokenVerdict
    try {
      this.verifier ??= this.load()
      verdict = await (await this.verifier).verify(req.headers.authorization)
    } catch (error) {
      // What could not be checked is never let in.
      this.logger.error('Could not check an access token:', error)
      verdict = {
        refusal: { status: 500, reason: 'the token could not be checked' },
      }
    }
    if ('auth' in verdict) authenticated.set(req, verdict)
    return verdict
  }

  /** Who a request is from, if a token lets it in; for the hooks. */
  async authenticate(req: IncomingMessage) {
    const verdict = await this.verdict(req)
    return 'auth' in verdict ? verdict.auth : undefined
  }

  /**
   * The middleware: on to the routes, or the refusal answered. Anything
   * that fails on the way is answered 500 (or, with the answer begun, the
   * connection ended), never left to end the process.
   */
  readonly require: RequestHandler = (req, res, next) => {
    void this.verdict(req)
      .then((verdict) => {
        if (!('refusal' in verdict)) return next()
        this.refuse(req, verdict.refusal)
        const { status, headers, body } = this.answer(verdict.refusal)
        res.writeHead(status, headers).end(body)
      })
      .catch((error: unknown) => {
        this.logger.error('Could not answer a request:', error)
        if (res.headersSent) return void res.destroy()
        const { status, headers, body } = this.answer(UNANSWERED)
        res.writeHead(status, headers).end(body)
      })
  }

  /** The same for a WebSocket upgrade, which `ws` answers. */
  readonly verifyClient: VerifyClientCallbackAsync = ({ req }, done) => {
    void this.verdict(req)
      .then((verdict) => {
        if (!('refusal' in verdict)) return done(true)
        this.refuse(req, verdict.refusal)
        const { status, headers, body } = this.answer(verdict.refusal)
        done(false, status, body, headers)
      })
      .catch((error: unknown) => {
        this.logger.error('Could not answer a request:', error)
        const { status, headers, body } = this.answer(UNANSWERED)
        done(false, status, body, headers)
      })
  }

  // The path only, and the reason: never the token, nor anything in it.
  private refuse(req: IncomingMessage, refusal: Refusal) {
    this.logger.info(
      `Rejected a request without ${this.wanted}: ${req.method} ${String(req.url).split('?')[0]} (${refusal.reason})`,
    )
  }

  /** A refusal as an HTTP answer: its challenge, and a JSON-RPC error. */
  answer(refusal: Refusal) {
    const { status, reason, error, retryAfter } = refusal
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (status === 401 || status === 403)
      headers['WWW-Authenticate'] = this.challenge(refusal)
    if (retryAfter !== undefined) headers['Retry-After'] = String(retryAfter)
    const message =
      status === 401
        ? `Unauthorized: ${error ? reason : `${this.wanted} is required`}`
        : status === 403
          ? `Forbidden: ${reason}`
          : `The access token could not be checked: ${reason}`
    return {
      status,
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        error: {
          code: status === 401 || status === 403 ? -32001 : -32000,
          message,
        },
        id: null,
      }),
    }
  }

  /**
   * `WWW-Authenticate` (RFC 6750 §3, RFC 9728 §5.1): where the metadata is,
   * the scopes needed, and what was wrong with a token sent. Every value is
   * the gateway's own: a URL it built, scopes it was configured with (no
   * `"` or `\`, checked when read), and fixed words. The reason can hold
   * `"` (and a claim's configured name): `error_description` keeps only the
   * characters RFC 6750 §3 allows it.
   */
  challenge({ reason, error }: Refusal) {
    const scope = this.jwt.requiredScopes.join(' ')
    return [
      'Bearer realm="supergateway"',
      `resource_metadata="${this.jwt.metadataUrl}"`,
      ...(scope ? [`scope="${scope}"`] : []),
      ...(error
        ? [`error="${error}"`, `error_description="${described(reason)}"`]
        : []),
    ].join(', ')
  }
}

// How a request is answered when answering it failed.
const UNANSWERED: Refusal = {
  status: 500,
  reason: 'the request could not be answered',
}

/**
 * A reason as `error_description` may hold it (RFC 6750 §3): %x20-21,
 * %x23-5B and %x5D-7E only, so no `"`, `\`, control or non-ASCII
 * character; any other is left out.
 */
const described = (reason: string) =>
  reason.replace(/[^\x20-\x21\x23-\x5b\x5d-\x7e]/g, '')

/** A server's check, if it has a `jwt`. */
export const jwtGuardOf = (
  apiKeys: string[],
  jwt: InboundJwt | undefined,
  logger: Logger,
) => (jwt ? new JwtGuard(jwt, apiKeys, logger) : undefined)

/**
 * The middleware for a server's routes: the guard's, or with no `jwt`
 * exactly the API key check there always was.
 */
export const requireAuth = (
  apiKeys: string[],
  guard: JwtGuard | undefined,
  logger: Logger,
): RequestHandler => guard?.require ?? requireApiKey(apiKeys, logger)

/** What a mount with a guard tells the gateway around it. */
export const guardedMount = (guard: JwtGuard | undefined) =>
  guard
    ? {
        metadataPaths: metadataPaths(guard.jwt),
        authenticate: (req: IncomingMessage) => guard.authenticate(req),
      }
    : {}
