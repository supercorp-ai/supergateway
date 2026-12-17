import type { Logger } from '../types.js'
import { forClient } from '../lib/hooks.js'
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
import {
  admitRequest,
  localSupply,
  prepareSupplies,
  pooledHealth,
} from '../lib/processSupply.js'
import { modernRelayFor } from '../lib/modernHttp.js'
import { streamableHttpApp } from '../lib/streamableHttpApp.js'
import { sendPlainText } from '../lib/plainText.js'
import {
  type InboundJwt,
  guardedMount,
  jwtGuardOf,
} from '../lib/inboundAuth.js'
import express from 'express'
import { spawn } from 'child_process'
import { StatelessRequest } from './statelessRequest.js'

interface StdioToStreamableHttpOptions extends ListenerOptions {
  streamableHttpPath: string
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
  protocolVersion: string
}

/** A server and how it is served over Streamable HTTP. */
export type StdioToStreamableHttpArgs = ServerSource &
  StdioToStreamableHttpOptions

export async function stdioToStatelessStreamableHttp(
  args: StdioToStreamableHttpArgs,
) {
  const { host, logger } = args
  const mount = stdioToStatelessStreamableHttpMount(args)
  onSignals({ logger, cleanup: mount.close, drainStdin: true })
  keepConnectionsAlive(
    listenOn(mount.app, args, (bound) => {
      logger.info(`Listening on port ${bound.port}`)
      mount.listening(host, bound.port)
    }),
  )
}

export function stdioToStatelessStreamableHttpMount(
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
    jwt,
    path = '/',
    protocolVersion,
  } = args

  const guard = jwtGuardOf(apiKeys, jwt, logger)

  announceGateway(logger, {
    headers,
    port,
    host,
    source: args,
    settings: [
      `streamableHttpPath: ${streamableHttpPath}`,
      `protocolVersion: ${protocolVersion}`,
    ],
    corsOrigin,
    healthEndpoints,
    healthCheck,
    apiKeys,
    jwt,
  })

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
    exposedHeaders: [],
    healthEndpoints,
    health,
    apiKeys,
    guard,
    logger,
  })

  app.post(streamableHttpPath, async (req, res) => {
    if (children.closing) {
      sendPlainText(res.status(503), 'Gateway is shutting down')
      return
    }
    if (await modern?.handle(req, res)) return
    // In stateless mode, create a new instance of transport and server for each request
    // to ensure complete isolation. A single instance would cause request ID collisions
    // when multiple clients connect concurrently.
    // Under its settings: refused with a 503 when every process is busy.
    // Its client's server: as the library's serverProcess hook chose.
    const source = forClient(args, req)
    const supply = localSupply(source, children, logger)
    const admission = supply && (await admitRequest(supply, 'legacy', res))
    if (supply && !admission) return
    try {
      await StatelessRequest.serve(
        source,
        children,
        logger,
        protocolVersion,
        req,
        res,
        admission,
      )
    } catch (error) {
      logger.error('Error handling MCP request:', error)
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: 'Internal server error',
          },
          id: null,
        })
      }
    }
  })

  // Every request is a POST: there is no session to stream from or to end.
  const notAllowed =
    (method: string) =>
    async (_req: express.Request, res: express.Response) => {
      logger.info(`Received ${method} MCP request`)
      res.writeHead(405).end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Method not allowed.',
          },
          id: null,
        }),
      )
    }
  app.get(streamableHttpPath, notAllowed('GET'))
  app.delete(streamableHttpPath, notAllowed('DELETE'))

  return {
    // Stateless: no connection outlives its request.
    status: () => serverStatus(children, 0, health, args),
    app,
    path,
    listening: (listenHost, listenPort) =>
      logger.info(
        `StreamableHttp endpoint: http://${endpointHost(listenHost)}:${listenPort}${streamableHttpPath}`,
      ),
    close: async () => {
      await Promise.all([modern?.close(), children.close()])
    },
    ...guardedMount(guard),
  }
}
