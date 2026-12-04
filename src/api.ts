// supergateway as a library: `import { startSupergateway } from 'supergateway'`.
//
// Its first argument is the command line: the same flags, by the same names,
// with the values they take. It is turned into that command line and read by
// the very parser and resolver the command line is, so the two can't differ.
//
// Everything exported here follows semver, as the command line does. The
// rest of dist/ can be imported too, but is the gateway's own.
import './lib/webCrypto.js'
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { parseCli, sessionTimeoutOf } from './cli.js'
import {
  type Invocation,
  type Sources,
  checkRun,
  resolveInvocation,
  routesOf,
} from './invocation.js'
import {
  type Host,
  type Launched,
  isOnStdio,
  launch,
  prepare,
} from './launch.js'
import { argsOf, CLI_ONLY, misread } from './flags.js'
import { endpointHost } from './lib/listenHost.js'
import { jsonLine } from './lib/jsonLogger.js'
import { watchProcess } from './lib/exitWithProcess.js'
import { printableConfig } from './config/printableConfig.js'
import type { ServerStatus } from './lib/serverStatus.js'
import { streamableHttpToStdio as streamableHttpBridge } from './gateways/streamableHttpToStdio.js'
import { sseToStdio as sseBridge } from './gateways/sseToStdio.js'
import type { Logger } from './types.js'

export type { Logger }

/**
 * The command line's flags, by their own names. A flag given once per value
 * takes one string or a list; a flag given without a value takes `true`.
 * Unset, each has the command line's default. See `supergateway --help`.
 */
export interface SupergatewayFlags {
  /** `--stdio`: the command that runs an MCP server on stdio. */
  stdio?: string
  /** `--sse`: the URL of a remote SSE server. */
  sse?: string
  /** `--streamableHttp`: the URL of a remote Streamable HTTP server. */
  streamableHttp?: string
  /**
   * `--outputTransport`: "sse" by default for `stdio`, "stdio" for `sse` and
   * `streamableHttp`, which then serve on this process's stdin and stdout.
   */
  outputTransport?: 'stdio' | 'sse' | 'ws' | 'streamableHttp'
  /** `--port`: 8000 by default; 0 for any free port, reported back. */
  port?: number
  host?: string
  baseUrl?: string
  ssePath?: string
  messagePath?: string
  streamableHttpPath?: string
  logLevel?: 'debug' | 'info' | 'none'
  logFormat?: 'text' | 'json'
  /** `--cors`: `true` for any origin, as a bare `--cors`, or the origins. */
  cors?: true | string | string[]
  healthEndpoint?: string | string[]
  toolPrefix?: string
  tools?: string | string[]
  toolName?: string | string[]
  healthCheck?: 'gateway' | 'server'
  header?: string | string[]
  oauth2Bearer?: string
  apiKey?: string | string[]
  apiKeyFile?: string
  stateful?: boolean
  sessionTimeout?: number
  protocolVersion?: string
  /**
   * `--config`: a config file's path, or the config itself, as the file
   * holds it. Beside it go only the flags the command line allows there.
   */
  config?: string | SupergatewayConfig
  /** `--exitWithProcess`: close the gateway when process <pid> exits. */
  exitWithProcess?: number
}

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
   * Where `${VAR}` in a config, `SUPERGATEWAY_API_KEY` and
   * `SUPERGATEWAY_API_KEY_FILE` are read from, as the command line reads
   * them. `process.env` by default.
   */
  env?: Record<string, string | undefined>
  /**
   * Receives the lines the command line would log, warnings included, as
   * `logLevel` and `logFormat` have them. Nothing is logged without it.
   */
  logger?: Logger
}

/** A server the gateway serves, and where. */
export interface SupergatewayServer {
  name: string
  /** The path its URLs start with: `/` for a command line, `/<name>` in a config unless it sets `path`. */
  path: string
  outputTransport: 'stdio' | 'sse' | 'ws' | 'streamableHttp'
  /**
   * The URL a client connects to: its SSE, WebSocket or Streamable HTTP
   * endpoint. None for a server on stdio.
   */
  url?: string
}

export interface Supergateway {
  /** The port it listens on, as bound; none when nothing listens. */
  port?: number
  host?: string
  servers: SupergatewayServer[]
  /** Stops listening and stops every server and child; resolves when all have. */
  close(): Promise<void>
  /** Resolves once the gateway has stopped, however it stopped. */
  closed: Promise<void>
  /**
   * What the gateway is doing now: a plain JSON snapshot, read from what it
   * already keeps. It starts and probes nothing, and holds no secrets.
   */
  status(): SupergatewayStatus
}

/** `status()`: the gateway, and what each server is doing. */
export interface SupergatewayStatus {
  state: 'running' | 'closing' | 'closed'
  /** As in the gateway's own fields. */
  port?: number
  host?: string
  servers: (SupergatewayServer & ServerStatus)[]
}

export type { ServerStatus as SupergatewayServerStatus }

const silent: Logger = { info() {}, error() {} }

// The name an inline config's errors give it, as a file's give its path.
const CONFIG_NAME = 'config'

const failure = (message: string) => new Error(message.replace(/^Error: /, ''))

// The caller's logger, as the command line's settings have it.
const loggerOf = (
  logger: Logger | undefined,
  { logLevel, logFormat }: { logLevel: string; logFormat: string },
  server?: string,
): Logger => {
  if (!logger || logLevel === 'none') return silent
  if (logFormat === 'json')
    return {
      info: (...args) => logger.info(jsonLine('info', args, undefined, server)),
      error: (...args) =>
        logger.error(jsonLine('error', args, undefined, server)),
    }
  if (server === undefined) return logger
  return {
    info: (...args) => logger.info(`[${server}]`, ...args),
    error: (...args) => logger.error(`[${server}]`, ...args),
  }
}

/**
 * The flags read as the command line would read them, and checked as it
 * checks them before starting anything. Throws the command line's error.
 */
function resolved(
  flags: SupergatewayFlags,
  { env = process.env, logger }: SupergatewayOptions,
  extra: string[] = [],
) {
  const cliOnly = CLI_ONLY.find(
    (name) => (flags as Record<string, unknown> | null)?.[name] !== undefined,
  )
  if (cliOnly)
    throw failure(
      `--${cliOnly} is the command line's; configOf(flags) gives the config the flags stand for`,
    )
  const inline = flags?.config
  const text =
    typeof inline === 'object' && inline !== null
      ? JSON.stringify(inline, null, 2)
      : undefined
  const given = argsOf(
    text === undefined ? flags : { ...flags, config: CONFIG_NAME },
  )
  if ('error' in given) throw failure(given.error)
  const args = [...given.args, ...extra]
  const cli = parseCli(args, { library: true })
  const wrong = misread(flags as Record<string, unknown>, cli)
  if (wrong) throw failure(wrong)
  const files = (path: string) => readFileSync(path, 'utf8')
  const sources: Sources = {
    env,
    readFile: (path) => (text === undefined ? files(path) : text),
  }
  const cliLogger = loggerOf(logger, cli)
  const resolution = resolveInvocation(args, cli, sources)
  for (const warning of resolution.warnings)
    cliLogger.error(`Warning: ${warning}`)
  if ('error' in resolution) throw failure(resolution.error)
  return { args, cli, sources, resolution, files }
}

/**
 * Starts a gateway, as `supergateway` with these flags would, in this
 * process. Resolves once it listens, with the port it bound; rejects with the
 * command line's error for flags it refuses, or for a port in use.
 *
 * The process stays the caller's: no signal handlers, no exit, nothing
 * printed. A remote server on stdio output (`{ sse: url }` or
 * `{ streamableHttp: url }`) is served on this process's stdin and stdout;
 * the end of stdin closes the gateway. Call `close()` to stop it.
 */
export async function startSupergateway(
  flags: SupergatewayFlags,
  options: SupergatewayOptions = {},
): Promise<Supergateway> {
  const { env = process.env, logger: given } = options
  const { resolution, files } = resolved(flags, options)
  const run = (resolution as { run: Invocation }).run
  // The gateway-wide settings, which every entry's command line carries alike.
  const argv = 'argv' in run ? run.argv : run.servers[0].argv
  const logger = loggerOf(given, argv)

  let closing: Promise<void> | undefined
  let state: SupergatewayStatus['state'] = 'running'
  const close = () => (closing ??= stop())
  const host: Host = {
    fail: (_logger, message) => {
      throw failure(message)
    },
    // Nothing to register: the caller stops it with close().
    registerShutdown: () => {},
    // The server on stdio stopped serving: the gateway closes, as the
    // command line exits.
    bridgeExited: () => void close(),
  }
  const prepared = prepare(
    run,
    argv,
    { env, readFile: files },
    {
      logger,
      loggerFor: (server) => loggerOf(given, argv, server),
      // The warnings the command line gives even with its logs off.
      warn: loggerOf(given, { ...argv, logLevel: 'info' }).error,
    },
    host,
  )
  // The command line checks this as it starts the server, and exits; the
  // library refuses it before starting anything instead.
  const timeout = prepared.servers
    .filter(
      (server) =>
        server.argv.outputTransport === 'streamableHttp' &&
        server.argv.stateful,
    )
    .map((server) => sessionTimeoutOf(server.argv))
    .find((checked) => 'error' in checked)
  if (timeout) throw failure((timeout as { error: string }).error)

  let launched: Launched | undefined
  let watcher: NodeJS.Timeout | undefined
  let done!: () => void
  const closed = new Promise<void>((resolve) => {
    done = resolve
  })
  const endOfStdin = () => void close()
  async function stop() {
    state = 'closing'
    if (watcher) clearInterval(watcher)
    process.stdin.off('end', endOfStdin)
    const listener = launched?.listener
    const stopped =
      listener &&
      new Promise<void>((resolve) => listener.close(() => resolve()))
    listener?.closeAllConnections()
    await Promise.all([launched?.shutdown(), launched?.stopBridge()])
    await stopped
    state = 'closed'
    done()
  }

  const bridged = prepared.servers.some(isOnStdio)
  if (bridged) process.stdin.once('end', endOfStdin)
  let bound: AddressInfo | undefined
  try {
    launched = await launch(prepared, host)
    const { listener, listening } = launched
    if (listening)
      bound = await new Promise<AddressInfo>((resolve, reject) => {
        listener!.once('error', reject)
        void listening.then(resolve)
      })
  } catch (error) {
    await close()
    throw error
  }

  const { pid } = prepared.checked
  if (pid !== undefined)
    watcher = watchProcess(pid, {
      logger,
      onExit: () => {
        logger.info(`Process ${pid} exited. Closing...`)
        void close()
      },
    })

  const { host: listenHost } = prepared.checked
  const urlHost = endpointHost(listenHost)
  const where = {
    ...(bound && { port: bound.port }),
    ...(listenHost !== undefined && { host: listenHost }),
  }
  const servers = prepared.servers.map((server) => {
    const { name, path, argv: settings } = server
    const output =
      settings.outputTransport as SupergatewayServer['outputTransport']
    if (output === 'stdio')
      return { server, reported: { name, path, outputTransport: output } }
    const scheme = output === 'ws' ? 'ws' : 'http'
    return {
      server,
      reported: {
        name,
        path,
        outputTransport: output,
        url: `${scheme}://${urlHost}:${bound!.port}${routesOf(settings)[0]}`,
      },
    }
  })
  const { status: statusOf } = launched!
  return {
    ...where,
    servers: servers.map(({ reported }) => reported),
    status: () => ({
      state,
      ...where,
      servers: servers.map(({ server, reported }) => ({
        ...reported,
        ...statusOf(server),
      })),
    }),
    close,
    closed,
  }
}

/**
 * The config the flags stand for, as a `--config` file would hold it, with
 * nothing redacted: what `--printConfig` prints. Rejects as the gateway would
 * refuse to start, without starting anything.
 */
export async function configOf(
  flags: SupergatewayFlags,
  { env }: Pick<SupergatewayOptions, 'env'> = {},
): Promise<SupergatewayConfig> {
  const options = { env }
  const { resolution, sources, files } = resolved(flags, options)
  const run = (resolution as { run: Invocation }).run
  const argv = 'argv' in run ? run.argv : run.servers[0].argv
  const checked = checkRun(run, argv, { ...sources, readFile: files })
  if ('error' in checked) throw failure(checked.error)
  const printed = resolved(flags, options, ['--printConfig']).resolution
  return printableConfig(
    (printed as { print: Parameters<typeof printableConfig>[0] }).print,
    false,
  ) as SupergatewayConfig
}

/**
 * The older form of `startSupergateway({ streamableHttp: url })`, kept for the
 * dependents that import it.
 *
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
 * The older form of `startSupergateway({ sse: url })`, kept for the
 * dependents that import it.
 *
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
