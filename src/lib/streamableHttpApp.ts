import type { CorsOptions } from 'cors'
import type { Express, NextFunction, Request, Response } from 'express'
import type { Logger } from '../types.js'
import { escapeSseJsonSeparators } from './escapeSseJsonSeparators.js'
import {
  isCredentialLike,
  setResponseHeaders,
  withholdUntilAdmitted,
} from './headers.js'
import { jsonBodyErrors } from './jsonBodyErrors.js'
import {
  type JwtGuard,
  corsOptionsOf,
  endAtExpiry,
  requireAuth,
  serveMetadata,
} from './inboundAuth.js'
import { refuseRebinding } from './browserGuard.js'
import { healthHandler, type ServerHealth } from './serverHealth.js'
import { numberReviver, routingPlain } from './exactNumbers.js'

/**
 * The Express app both Streamable HTTP gateways start from, with everything
 * that comes before their routes: the DNS rebinding check, the resource
 * metadata (with `jwt`), SSE-safe JSON, --header on every response, body
 * parsing, CORS, the health endpoints and the API key or token check, in
 * that order.
 *
 * `express` and `cors` are the gateway's own, which tests replace per test.
 */
export function streamableHttpApp(
  express: typeof import('express'),
  cors: typeof import('cors'),
  {
    headers,
    corsOrigin,
    exposedHeaders,
    healthEndpoints,
    health,
    apiKeys,
    guard,
    logger,
  }: {
    headers: Record<string, string>
    corsOrigin: CorsOptions['origin']
    /** Response headers a browser client may read, such as the session id. */
    exposedHeaders: string[]
    healthEndpoints: string[]
    /** The server the health endpoints check, if not the gateway alone. */
    health?: ServerHealth
    apiKeys: string[]
    /** The access tokens it takes, if it has a `jwt`. */
    guard?: JwtGuard
    logger: Logger
  },
): Express {
  const app = express()
  // With keys or tokens, an answer to a request that has not passed the
  // check (a refusal, a preflight, a health check) goes without the
  // configured headers that may hold a credential; the others it has.
  const guarded = apiKeys.length > 0 || guard !== undefined
  const withheld = guarded ? Object.keys(headers).filter(isCredentialLike) : []
  const admit = new WeakMap<Response, () => void>()
  // First: a page reaching this machine by DNS rebinding gets nothing.
  app.use(
    refuseRebinding({ cors: corsOrigin, apiKeys, jwt: guard?.jwt, logger }),
  )
  serveMetadata(app, guard?.jwt)
  app.use((_req, res, next) => {
    escapeSseJsonSeparators(res)
    // --header applies to every response, as it does in SSE mode. It used to
    // reach only the health endpoint.
    setResponseHeaders(res, headers)
    if (withheld.length) admit.set(res, withholdUntilAdmitted(res, withheld))
    next()
  })
  // Same ceiling the SDK applies to SSE messages; express defaults to 100 kB.
  // Numbers in a body are kept as sent where Node can (exactNumbers.ts),
  // except those the gateway routes by.
  const parseJson = [
    express.json({ limit: '4mb', reviver: numberReviver }),
    jsonBodyErrors,
    (req: Request, _res: Response, next: NextFunction) => {
      routingPlain(req.body)
      next()
    },
  ]
  // Without keys, bodies are read here, as they always were. With keys or
  // tokens, not until the request has presented one: an unauthenticated
  // caller must not make the gateway read and parse up to 4 MB, and gets
  // 401, not 400 or 413.
  if (!guarded) app.use(parseJson)

  if (corsOrigin)
    app.use(cors(corsOptionsOf(corsOrigin, exposedHeaders, guard?.jwt)))

  for (const ep of healthEndpoints) app.get(ep, healthHandler(health))

  // After CORS and the health endpoints, which stay open; before POST, GET
  // and DELETE on the path, modern 2026-07-28 requests included.
  const check = requireAuth(apiKeys, guard, logger)
  app.use((req, res, next) =>
    check(req, res, (err?: unknown) => {
      admit.get(res)?.()
      next(err)
    }),
  )
  if (guard) app.use(endAtExpiry(logger))
  if (guarded) app.use(parseJson)
  return app
}
