import type { Logger } from '../types.js'
import { belongs, forClient } from '../lib/hooks.js'
import { serverStatus } from '../lib/serverStatus.js'
import cors, { type CorsOptions } from 'cors'
import {
  type HealthCheck,
  serverHealthOf,
  healthHandler,
} from '../lib/serverHealth.js'
import { type ServerSource, startServer } from '../lib/serverSource.js'
import { onSignals } from '../lib/onSignals.js'
import { keepConnectionsAlive } from '../lib/keepConnectionsAlive.js'
import {
  listenOn,
  endpointHost,
  type ListenerOptions,
} from '../lib/listenHost.js'
import type { Mount } from '../lib/serve.js'
import { announceGateway } from '../lib/gatewayListing.js'
import { OwnedChildProcesses } from '../lib/ownedChildProcesses.js'
import {
  admitSession,
  localSupply,
  pooledHealth,
  prepareSupplies,
  refuseSession,
} from '../lib/processSupply.js'
import type { UrlLimits } from '../config/cliForEntry.js'
import { ChildHandoff } from '../lib/childHandoff.js'
import { spawn } from 'child_process'
import { type SseSessions, SseSession } from './sseSession.js'
import express from 'express'
import { escapeSseJsonSeparators } from '../lib/escapeSseJsonSeparators.js'
import { sseMessageBody } from '../lib/exactNumbers.js'
import bodyParser from 'body-parser'
import { setResponseHeaders, withoutCredentials } from '../lib/headers.js'
import {
  type InboundJwt,
  corsOptionsOf,
  guardedMount,
  jwtGuardOf,
  onExpiry,
  requireAuth,
  serveMetadata,
} from '../lib/inboundAuth.js'
import { refuseRebinding } from '../lib/browserGuard.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { getVersion } from '../lib/getVersion.js'

interface StdioToSseOptions extends ListenerOptions {
  baseUrl: string
  ssePath: string
  messagePath: string
  logger: Logger
  corsOrigin: CorsOptions['origin']
  healthEndpoints: string[]
  /** What the health endpoints check; the gateway alone by default. */
  healthCheck?: HealthCheck
  headers: Record<string, string>
  // The keys a client must present; none, or left out, means no check.
  apiKeys?: string[]
  /** The access tokens a client may present instead, from a `jwt`. */
  jwt?: InboundJwt
  /** A config file's limits on the entry's URL. */
  limits?: UrlLimits
}

/**
 * One SSE server among those a gateway serves. The port is the gateway's:
 * given, it is announced with the server's settings, as it is when the
 * server has the port to itself.
 */
/** A server and how it is served over SSE. */
export type StdioToSseArgs = ServerSource & StdioToSseOptions

export type StdioToSseMountArgs = ServerSource &
  Omit<StdioToSseOptions, 'port'> & {
    port?: number
    /** The URL path the server's requests start with; `/` by default. */
    path?: string
  }

export async function stdioToSse(args: StdioToSseArgs) {
  const { host, logger } = args
  const mount = stdioToSseMount(args)
  onSignals({ logger, cleanup: mount.close, drainStdin: true })
  keepConnectionsAlive(
    listenOn(mount.app, args, (bound) => {
      logger.info(`Listening on port ${bound.port}`)
      mount.listening(host, bound.port)
    }),
  )
}

export function stdioToSseMount(args: StdioToSseMountArgs): Mount {
  const {
    port,
    host,
    baseUrl,
    ssePath,
    messagePath,
    logger,
    corsOrigin,
    healthEndpoints,
    healthCheck,
    headers,
    apiKeys = [],
    jwt,
    path = '/',
    limits = {},
  } = args
  const guard = jwtGuardOf(apiKeys, jwt, logger)

  announceGateway(logger, {
    headers,
    port,
    host,
    source: args,
    settings: [
      ...(baseUrl ? [`baseUrl: ${baseUrl}`] : []),
      `ssePath: ${ssePath}`,
      `messagePath: ${messagePath}`,
    ],
    corsOrigin,
    healthEndpoints,
    healthCheck,
    apiKeys,
    jwt,
  })

  const children = new OwnedChildProcesses(logger, args.hooks?.processExit)
  prepareSupplies(args, children, logger)
  const handoff = new ChildHandoff(
    logger,
    undefined,
    !args.hooks?.message && !args.hooks?.serverProcess,
  )
  const health = serverHealthOf(
    healthCheck,
    children,
    (quiet) => startServer(spawn, args, children, quiet, 'Health check'),
    logger,
    pooledHealth(args, children, logger),
    args.hooks?.healthChange,
  )

  // One `Server` per session, not one per process.
  //
  // `Protocol.connect` assigns `this._transport`, and from SDK 1.26 it throws
  // `Already connected to a transport` when that field is already set. A single
  // shared `Server` therefore served exactly one connection per process
  // lifetime: the second client crashed it, and so did the same client
  // reconnecting after a dropped stream — the throw lands in an async Express
  // handler with nothing to catch it, and the unhandled rejection takes the
  // process down. Reconnecting is ordinary, not an edge case, which is what
  // made this the most reported crash in the tracker (#112, #138, #153).
  //
  // The shape is taken from @sfasching's #113.
  const sessions: SseSessions = new Map()

  const app = express()
  // First: a page reaching this machine by DNS rebinding gets nothing.
  app.use(refuseRebinding({ cors: corsOrigin, baseUrl, apiKeys, jwt, logger }))
  serveMetadata(app, jwt)
  app.use((_req, res, next) => {
    escapeSseJsonSeparators(res)
    next()
  })

  if (corsOrigin) {
    app.use(cors(corsOptionsOf(corsOrigin, [], jwt)))
  }

  app.use((req, res, next) => {
    if (req.path === messagePath) return next()
    return bodyParser.json()(req, res, next)
  })

  // With keys or tokens, a health check passes no check, so it goes without
  // the configured headers that may hold a credential; the others it has.
  const healthHeaders =
    apiKeys.length > 0 || guard !== undefined
      ? withoutCredentials(headers)
      : headers
  for (const ep of healthEndpoints)
    app.get(
      ep,
      healthHandler(health, (res) => setResponseHeaders(res, healthHeaders)),
    )

  // After CORS and the health endpoints, which stay open; before the stream
  // and the message endpoint.
  app.use(requireAuth(apiKeys, guard, logger))

  // A new connection's transport and the session's own `Server`, connected; or
  // nothing, when either failed or the client was gone before it finished.
  const openSseTransport = async (res: express.Response) => {
    // Without its trailing slash, `https://host/` would give `//message`,
    // which a client reads as a URL on a host named "message".
    const sseTransport = new SSEServerTransport(
      `${baseUrl.replace(/\/+$/, '')}${messagePath}`,
      res,
    )
    const sessionServer = new Server(
      { name: 'supergateway', version: getVersion() },
      { capabilities: {} },
    )
    try {
      await sessionServer.connect(sseTransport)
    } catch (err) {
      logger.error('Failed to open SSE session:', err)
      await sessionServer
        .close()
        .catch((closeErr) =>
          logger.error('Failed to close rejected SSE session:', closeErr),
        )
      if (!res.headersSent) res.status(500).end()
      else res.destroy()
      return undefined
    }
    // A client can disappear while the SDK is starting the transport. Never
    // launch a child for a response that has already gone away.
    if (children.closing || res.destroyed || res.writableEnded) {
      await sessionServer
        .close()
        .catch((err) =>
          logger.error('Failed to close abandoned SSE session:', err),
        )
      return undefined
    }
    return { sseTransport, sessionServer }
  }

  app.get(ssePath, async (req, res) => {
    logger.info(`New SSE connection from ${req.ip}`)

    setResponseHeaders(res, headers)
    if (children.closing) {
      res.status(503).send('Gateway is shutting down')
      return
    }

    const { maxSessions } = limits
    if (maxSessions !== undefined && sessions.size >= maxSessions) {
      refuseSession(res, maxSessions)
      return
    }
    // Under its settings: a session waits for no one, so past the cap it is
    // refused with a 503 at once.
    // Its client's server: as the library's serverProcess hook chose.
    const source = forClient(args, req)
    const supply = localSupply(source, children, logger)
    const admission = supply && admitSession(supply, res)
    if (supply && !admission) return

    const opened = await openSseTransport(res)
    if (!opened) {
      supply?.abandon(admission)
      return
    }
    const { sseTransport, sessionServer } = opened
    const session = new SseSession(
      sessions,
      sseTransport,
      sessionServer,
      req,
      res,
      startServer(
        spawn,
        source,
        children,
        logger,
        `Session ${sseTransport.sessionId}`,
        admission,
      ),
      handoff,
      logger,
    )
    // The stream outlives the request that opened it, but not its token.
    res.on(
      'close',
      onExpiry(req, () => session.expire()),
    )
  })

  // @ts-ignore
  app.post(messagePath, async (req, res) => {
    const sessionId = req.query.sessionId as string

    setResponseHeaders(res, headers)

    if (!sessionId) {
      return res.status(400).send('Missing sessionId parameter')
    }

    const session = sessions.get(sessionId)
    // A session is stored with its transport, and kept only while it is
    // open; another key's or user's is not this client's to use.
    if (session && belongs(session.transport, req)) {
      logger.info(`POST to SSE transport (session ${sessionId})`)
      await session.transport.handlePostMessage(
        req,
        res,
        await sseMessageBody(req),
      )
    } else {
      res.status(503).send(`No active SSE connection for session ${sessionId}`)
    }
  })

  return {
    status: () => serverStatus(children, sessions.size, health, args),
    app,
    path,
    listening: (listenHost, listenPort) => {
      logger.info(
        `SSE endpoint: http://${endpointHost(listenHost)}:${listenPort}${ssePath}`,
      )
      logger.info(
        `POST messages: http://${endpointHost(listenHost)}:${listenPort}${messagePath}`,
      )
    },
    close: () => children.close(),
    ...guardedMount(guard),
  }
}
