// supergateway as a library: `import { startSupergateway } from 'supergateway'`.
//
// Everything here is public API and follows semver, as the command line does.
// The modules under dist/ are not: they can change in any release.
import './lib/webCrypto.js'
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { loadConfig } from './config/configFile.js'
import {
  routesOf,
  servedEntries,
  sharedPortConflict,
  unusablePort,
} from './invocation.js'
import { apiKeysOf } from './lib/apiKey.js'
import { mountOf } from './serverOptions.js'
import { serveMounts } from './lib/serve.js'
import { endpointHost } from './lib/listenHost.js'
import { corsOrigin } from './lib/corsOrigin.js'
import {
  browserWarning,
  unauthenticatedWarning,
} from './lib/unauthenticatedWarning.js'
import { streamableHttpToStdio as streamableHttpBridge } from './gateways/streamableHttpToStdio.js'
import { sseToStdio as sseBridge } from './gateways/sseToStdio.js'
import type { Logger } from './types.js'

export type { Logger }

/** How a server's tools are served, and to whom. Any may be set at the top level. */
export interface SupergatewayEndpointConfig {
  outputTransport?: 'sse' | 'ws' | 'streamableHttp'
  baseUrl?: string
  ssePath?: string
  messagePath?: string
  streamableHttpPath?: string
  cors?: boolean | string[]
  healthEndpoint?: string | string[]
  healthCheck?: 'gateway' | 'server'
  toolPrefix?: string
  tools?: string[]
  toolNames?: Record<string, string>
  headers?: Record<string, string>
  oauth2Bearer?: string
  apiKey?: string | string[]
  apiKeyFile?: string
  stateful?: boolean
  sessionTimeout?: number
  protocolVersion?: string
}

/** What a server runs, or where it is. */
export interface SupergatewayServerSource {
  command?: string
  args?: string[]
  stdio?: string
  url?: string
  type?: 'sse' | 'http' | 'streamableHttp'
  env?: Record<string, string>
  cwd?: string
  disabled?: boolean
  enabled?: boolean
}

/** One entry of `mcpServers`: a server, or several combined on one URL. */
export interface SupergatewayServerConfig
  extends SupergatewayServerSource, SupergatewayEndpointConfig {
  path?: string
  mcpServers?: Record<
    string,
    SupergatewayServerSource &
      Pick<
        SupergatewayEndpointConfig,
        'headers' | 'oauth2Bearer' | 'toolPrefix' | 'tools' | 'toolNames'
      >
  >
}

/**
 * A config, exactly as a `--config` file holds it (see the README's
 * "Config file"). `${VAR}` in a value is read from `env`.
 */
export interface SupergatewayConfig extends SupergatewayEndpointConfig {
  $schema?: string
  port?: number
  host?: string
  mcpServers: Record<string, SupergatewayServerConfig>
  [clientOnlyKey: string]: unknown
}

export interface SupergatewayOptions {
  /**
   * Where `${VAR}` in the config, `SUPERGATEWAY_API_KEY` and
   * `SUPERGATEWAY_API_KEY_FILE` are read from, as the command line reads them.
   * `process.env` by default.
   */
  env?: Record<string, string | undefined>
  /**
   * Receives the lines the command line would log, warnings included.
   * Nothing is logged without it.
   */
  logger?: Logger
}

/** A server the gateway serves, and where. */
export interface SupergatewayServer {
  name: string
  /** The path its URLs start with, `/<name>` unless the config sets `path`. */
  path: string
  outputTransport: 'sse' | 'ws' | 'streamableHttp'
  /** The URL a client connects to: its SSE, WebSocket or Streamable HTTP endpoint. */
  url: string
}

export interface Supergateway {
  /** The port it listens on: the one in the config, or the system's choice for 0. */
  port: number
  servers: SupergatewayServer[]
  /** Stops listening and stops every server's sessions and children. */
  close(): Promise<void>
}

const silent: Logger = { info() {}, error() {} }

// The config's errors read as the command line's do, about a file named this.
const CONFIG_NAME = 'config'

const failure = (message: string) => new Error(message.replace(/^Error: /, ''))

/**
 * Starts a gateway from a config, as `supergateway --config <file>` would,
 * in this process: resolves once it listens, and rejects for an invalid
 * config or a port it can't listen on. Every server listens: a config that
 * serves one on stdio is refused (the bridges below are for that).
 *
 * Unlike the command line, it leaves the process to its caller: no signal
 * handlers, no exit, stdin untouched. Call `close()` to stop it.
 */
export async function startSupergateway(
  config: SupergatewayConfig,
  { env = process.env, logger = silent }: SupergatewayOptions = {},
): Promise<Supergateway> {
  const text = JSON.stringify(config, null, 2)
  // Undefined for what JSON can't hold, such as a function.
  if (text === undefined) throw failure('The config must be an object')
  const loaded = loadConfig(CONFIG_NAME, text, env)
  loaded.warnings.forEach((warning) => logger.error(`Warning: ${warning}`))
  if ('error' in loaded) throw failure(loaded.error)
  const { config: read } = loaded
  const served = servedEntries(
    { config: read, extraKeys: [], extraKeyFiles: [], notes: [] },
    true,
  )
  const onStdio = served.find(({ argv }) => argv.outputTransport === 'stdio')
  if (onStdio)
    throw failure(
      `"${onStdio.name}" is served on stdio. startSupergateway serves over HTTP; use streamableHttpToStdio or sseToStdio for stdio`,
    )
  const healthEndpoints = read.gateway.healthEndpoint ?? []
  const badPort = unusablePort(
    read.gateway.port,
    served,
    new Set(),
    CONFIG_NAME,
  )
  if (badPort) throw failure(badPort)
  const conflict = sharedPortConflict(served, healthEndpoints)
  if (conflict) throw failure(`${CONFIG_NAME}: ${conflict}`)
  const several = served.length > 1
  const servers = served.map((server) => {
    const keys = apiKeysOf(server.argv, env, (path) =>
      readFileSync(path, 'utf8'),
    )
    if ('error' in keys) throw failure(keys.error)
    return {
      ...server,
      apiKeys: keys.keys,
      logger: several ? named(logger, server.name) : logger,
    }
  })
  const open = servers.filter((server) => server.apiKeys.length === 0)
  const names = (list: typeof servers) =>
    several ? list.map((server) => server.name) : undefined
  const browsable = open.filter(
    (server) =>
      server.argv.outputTransport === 'ws' &&
      !corsOrigin({ argv: server.argv }),
  )
  const { host } = read.gateway
  const mounts = servers.map((server) =>
    mountOf(server.argv, server.logger, {
      host,
      apiKeys: server.apiKeys,
      path: server.path,
    }),
  )
  let listener: Server | undefined
  const bound = await new Promise<AddressInfo>((resolve, reject) => {
    listener = serveMounts({
      logger,
      mounts,
      healthEndpoints,
      // As the command line gives it: the config's, or its default.
      port: served[0].argv.port,
      host,
      warnUnauthenticated:
        open.length === 0
          ? undefined
          : (at) => logger.error(unauthenticatedWarning(at, names(open))),
      warnBrowsers:
        browsable.length === 0
          ? undefined
          : () => logger.error(browserWarning(names(browsable))),
      onListening: resolve,
    })
    listener.once('error', reject)
  }).catch(async (error: Error) => {
    await Promise.all(mounts.map((mount) => mount.close()))
    throw error
  })
  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= (async () => {
      const stopped = new Promise<void>((resolve) =>
        listener!.close(() => resolve()),
      )
      listener!.closeAllConnections()
      await Promise.all(mounts.map((mount) => mount.close()))
      await stopped
    })())
  const urlHost = endpointHost(host)
  return {
    port: bound.port,
    servers: servers.map(({ name, path, argv }) => {
      const output =
        argv.outputTransport as SupergatewayServer['outputTransport']
      const scheme = output === 'ws' ? 'ws' : 'http'
      return {
        name,
        path,
        outputTransport: output,
        url: `${scheme}://${urlHost}:${bound.port}${routesOf(argv)[0]}`,
      }
    }),
    close,
  }
}

const named = (logger: Logger, name: string): Logger => ({
  info: (...args) => logger.info(`[${name}]`, ...args),
  error: (...args) => logger.error(`[${name}]`, ...args),
})

/**
 * Serves a remote Streamable HTTP server to a client on this process's stdin
 * and stdout, as `supergateway --streamableHttp <url>` does. It takes the
 * process over: it stops at SIGINT, SIGTERM or the end of stdin, and exits.
 */
export function streamableHttpToStdio({
  streamableHttpUrl,
  headers = {},
  logger = silent,
}: {
  streamableHttpUrl: string
  headers?: Record<string, string>
  /** Never stdout, which carries the messages. Nothing is logged without it. */
  logger?: Logger
}): Promise<void> {
  return streamableHttpBridge({ streamableHttpUrl, headers, logger })
}

/**
 * Serves a remote SSE server to a client on this process's stdin and stdout,
 * as `supergateway --sse <url>` does. It takes the process over: it stops at
 * SIGINT, SIGTERM or the end of stdin, and exits.
 */
export function sseToStdio({
  sseUrl,
  headers = {},
  logger = silent,
}: {
  sseUrl: string
  headers?: Record<string, string>
  /** Never stdout, which carries the messages. Nothing is logged without it. */
  logger?: Logger
}): Promise<void> {
  return sseBridge({ sseUrl, headers, logger })
}
