import type { Logger } from '../types.js'
import { serverStatus } from '../lib/serverStatus.js'
import cors, { type CorsOptions } from 'cors'
import {
  type HealthCheck,
  serverHealthOf,
  healthHandler,
} from '../lib/serverHealth.js'
import { type ServerSource, startServer } from '../lib/serverSource.js'
import { keepConnectionsAlive } from '../lib/keepConnectionsAlive.js'
import { createServer } from 'http'
import { onSignals } from '../lib/onSignals.js'
import {
  listenOn,
  endpointHost,
  type ListenerOptions,
} from '../lib/listenHost.js'
import type { Mount } from '../lib/serve.js'
import { announceGateway } from '../lib/gatewayListing.js'
import { OwnedChildProcesses } from '../lib/ownedChildProcesses.js'
import { pooledHealth, prepareSupplies } from '../lib/processSupply.js'
import type { UrlLimits } from '../config/cliForEntry.js'
import { WsConnections } from './wsConnections.js'
import { ChildHandoff } from '../lib/childHandoff.js'
import express from 'express'
import { spawn } from 'child_process'
import {
  type InboundJwt,
  corsOptionsOf,
  guardedMount,
  jwtGuardOf,
  requireAuth,
  serveMetadata,
} from '../lib/inboundAuth.js'
import { verifyWebSocket } from '../lib/websocketOrigin.js'
import { refuseRebinding } from '../lib/browserGuard.js'
import { WebSocketServerTransport } from '../server/websocket.js'

interface StdioToWsOptions extends ListenerOptions {
  messagePath: string
  logger: Logger
  corsOrigin: CorsOptions['origin']
  healthEndpoints: string[]
  /** What the health endpoints check; the gateway alone by default. */
  healthCheck?: HealthCheck
  /** A config file's limits on the entry's URL. */
  limits?: UrlLimits
  // The keys a client must present; none, or left out, means no check.
  apiKeys?: string[]
  /** The access tokens a client may present instead, from a `jwt`. */
  jwt?: InboundJwt
}

/**
 * One WebSocket server among those a gateway serves. The port is the
 * gateway's: given, it is announced with the server's settings, as it is
 * when the server has the port to itself.
 */
/** A server and how it is served over WebSocket. */
export type StdioToWsArgs = ServerSource & StdioToWsOptions

export type StdioToWsMountArgs = ServerSource &
  Omit<StdioToWsOptions, 'port'> & {
    port?: number
    /** The URL path the server's requests start with; `/` by default. */
    path?: string
  }

export async function stdioToWs(args: StdioToWsArgs) {
  const { host, logger } = args
  const mount = stdioToWsMount(args)
  // @types/express declares RequestHandler as returning `void | Promise<void>`,
  // and Application extends it, so the rule sees a possibly-async handler.
  // Express 4's app is not one: it is `function (req, res, next) {
  // app.handle(req, res, next) }` — arity 3, returns undefined. Passing it to
  // http.createServer is the documented pattern, so this is a declaration
  // artifact rather than a floating promise.
  // eslint-disable-next-line @typescript-eslint/no-misused-promises
  const httpServer = keepConnectionsAlive(createServer(mount.app))
  httpServer.on('upgrade', mount.upgrade.handle)
  onSignals({ logger, cleanup: mount.close, drainStdin: true })
  listenOn(httpServer, args, (bound) => {
    logger.info(`Listening on port ${bound.port}`)
    mount.listening(host, bound.port)
  })
}

export function stdioToWsMount(
  args: StdioToWsMountArgs,
): Mount & Required<Pick<Mount, 'upgrade'>> {
  const {
    port,
    host,
    messagePath,
    logger,
    healthEndpoints,
    healthCheck,
    corsOrigin,
    apiKeys = [],
    jwt,
    path = '/',
  } = args
  const guard = jwtGuardOf(apiKeys, jwt, logger)
  announceGateway(logger, {
    port,
    host,
    source: args,
    settings: [`messagePath: ${messagePath}`],
    corsOrigin,
    healthEndpoints,
    healthCheck,
    apiKeys,
    jwt,
  })

  const children = new OwnedChildProcesses(logger, args.hooks?.processExit)
  prepareSupplies(args, children, logger)
  const connections = new WsConnections(
    args,
    children,
    new ChildHandoff(
      logger,
      undefined,
      !args.hooks?.message && !args.hooks?.serverProcess,
    ),
    logger,
    args.limits,
  )

  const app = express()
  // First: a page reaching this machine by DNS rebinding gets nothing. The
  // upgrade is checked the same way by `verifyClient`.
  app.use(refuseRebinding({ cors: corsOrigin, apiKeys, jwt, logger }))
  serveMetadata(app, jwt)

  if (corsOrigin) {
    app.use(cors(corsOptionsOf(corsOrigin, [], jwt)))
  }

  // With no process-wide child, the gateway alone is up, or, with
  // --healthCheck server, a server started for the check answers.
  const health = serverHealthOf(
    healthCheck,
    children,
    (quiet) => startServer(spawn, args, children, quiet, 'Health check'),
    logger,
    pooledHealth(args, children, logger),
    args.hooks?.healthChange,
  )
  for (const ep of healthEndpoints) app.get(ep, healthHandler(health))

  // Plain HTTP requests; the upgrade itself is checked by `verifyClient`.
  app.use(requireAuth(apiKeys, guard, logger))

  const wsTransport = new WebSocketServerTransport(
    {
      path: messagePath,
      verifyClient: verifyWebSocket(corsOrigin, apiKeys, logger, guard),
    },
    {
      onconnection: (clientId, request) => connections.open(clientId, request),
      onmessage: (message, clientId) =>
        connections.fromClient(message, clientId),
      ondisconnection: (clientId) => {
        logger.info(`WebSocket connection closed: ${clientId}`)
        connections.end(clientId, 'Client disconnected', true)
      },
      onerror: (err) => {
        logger.error(`WebSocket error: ${err.message}`)
      },
    },
  )
  connections.transport = wsTransport

  wsTransport.start()

  return {
    status: () => serverStatus(children, connections.size, health, args),
    app,
    path,
    upgrade: {
      path: messagePath,
      handle: (req, socket, head) =>
        wsTransport.handleUpgrade(req, socket, head),
    },
    listening: (listenHost, listenPort) =>
      logger.info(
        `WebSocket endpoint: ws://${endpointHost(listenHost)}:${listenPort}${messagePath}`,
      ),
    close: async () => {
      // The WebSocket server is closed once every client has gone.
      const transportClosed = wsTransport.close()
      await children.close()
      // A connection's own child ends it as it stops; a process every
      // connection shares ends none, so those still open end as if theirs
      // had: the same close a client sees without sharing.
      connections.endAll('MCP server process exited')
      await transportClosed
    },
    ...guardedMount(guard),
  }
}
