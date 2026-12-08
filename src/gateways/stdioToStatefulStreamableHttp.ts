import type { Logger } from '../types.js'
import { serverStatus } from '../lib/serverStatus.js'
import cors, { type CorsOptions } from 'cors'
import { type HealthCheck, serverHealthOf } from '../lib/serverHealth.js'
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
import { pooledHealth, prepareSupplies } from '../lib/processSupply.js'
import type { UrlLimits } from '../config/cliForEntry.js'
import { modernRelayFor } from '../lib/modernHttp.js'
import { streamableHttpApp } from '../lib/streamableHttpApp.js'
import express from 'express'
import { spawn } from 'child_process'
import { StatefulSessions } from './statefulSessions.js'

interface StdioToStreamableHttpOptions extends ListenerOptions {
  streamableHttpPath: string
  logger: Logger
  corsOrigin: CorsOptions['origin']
  healthEndpoints: string[]
  /** What the health endpoints check; the gateway alone by default. */
  healthCheck?: HealthCheck
  /** A config file's limits on the entry's URL. */
  limits?: UrlLimits
  headers: Record<string, string>
  // The keys a client must present; none, or left out, means no check.
  apiKeys?: string[]
  sessionTimeout: number | null
}

/** A server and how it is served over Streamable HTTP. */
export type StdioToStreamableHttpArgs = ServerSource &
  StdioToStreamableHttpOptions

export async function stdioToStatefulStreamableHttp(
  args: StdioToStreamableHttpArgs,
) {
  const { host, logger } = args
  const mount = stdioToStatefulStreamableHttpMount(args)
  onSignals({ logger, cleanup: mount.close, drainStdin: true })
  keepConnectionsAlive(
    listenOn(mount.app, args, (bound) => {
      logger.info(`Listening on port ${bound.port}`)
      mount.listening(host, bound.port)
    }),
  )
}

export function stdioToStatefulStreamableHttpMount(
  args: ServerSource &
    Omit<StdioToStreamableHttpOptions, 'port'> & {
      port?: number
      /** The URL path the server's requests start with; `/` by default. */
      path?: string
    },
): Mount {
  const {
    port,
    host,
    streamableHttpPath,
    logger,
    corsOrigin,
    healthEndpoints,
    healthCheck,
    headers,
    apiKeys = [],
    path = '/',
    sessionTimeout,
  } = args

  announceGateway(logger, {
    headers,
    port,
    host,
    source: args,
    settings: [`streamableHttpPath: ${streamableHttpPath}`],
    corsOrigin,
    healthEndpoints,
    healthCheck,
    apiKeys,
  })
  logger.info(
    `  - Session timeout: ${sessionTimeout ? `${sessionTimeout}ms` : 'disabled'}`,
  )

  const children = new OwnedChildProcesses(logger, args.hooks?.processExit)
  prepareSupplies(args, children, logger)
  const modern = modernRelayFor(args, children, logger)

  const health = serverHealthOf(
    healthCheck,
    children,
    (quiet) => startServer(spawn, args, children, quiet, 'Health check'),
    logger,
    pooledHealth(args, children, logger),
    args.hooks?.healthChange,
  )
  const app = streamableHttpApp(express, cors, {
    headers,
    corsOrigin,
    exposedHeaders: ['Mcp-Session-Id'],
    healthEndpoints,
    health,
    apiKeys,
    logger,
  })

  const sessions = new StatefulSessions(
    args,
    children,
    logger,
    sessionTimeout,
    args.limits,
  )

  // Handle POST requests for client-to-server communication
  app.post(streamableHttpPath, async (req, res) => {
    if (children.closing) {
      res.status(503).send('Gateway is shutting down')
      return
    }
    if (await modern?.handle(req, res)) return
    await sessions.post(req, res)
  })

  // Handle GET requests for server-to-client notifications via SSE
  app.get(streamableHttpPath, (req, res) => sessions.request(req, res))

  // Handle DELETE requests for session termination
  app.delete(streamableHttpPath, (req, res) => sessions.request(req, res))

  return {
    status: () => serverStatus(children, sessions.size, health, args),
    app,
    path,
    listening: (listenHost, listenPort) =>
      logger.info(
        `StreamableHttp endpoint: http://${endpointHost(listenHost)}:${listenPort}${streamableHttpPath}`,
      ),
    close: async () => {
      await Promise.all([modern?.close(), children.close()])
    },
  }
}
