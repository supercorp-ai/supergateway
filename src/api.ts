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
} from './invocation.js'
import {
  type Host,
  type Launched,
  isOnStdio,
  launch,
  prepare,
} from './launch.js'
import { argsOf, CLI_ONLY, misread } from './flags.js'
import { jsonEvent, jsonLine } from './lib/jsonLogger.js'
import { reportedServers, type SupergatewayServer } from './reportedServers.js'
import { watchProcess } from './lib/exitWithProcess.js'
import { printableConfig } from './config/printableConfig.js'
import type { ServerStatus } from './lib/serverStatus.js'
import type { LoginEvent as SupergatewayLogin } from './lib/loginDenial.js'
import type {
  HookRequest,
  ProcessChoice,
  Refusal,
  ServerHooks,
} from './lib/hooks.js'
import type { OAuthSettings } from './config/oauthSettings.js'
import type { JwtSettings } from './config/jwtSettings.js'
import type { InboundAuth } from './lib/inboundAuth.js'
import type { Principal } from './lib/principal.js'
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
  /**
   * `--oauth`, and `--oauth<Field>` for a field of `oauth` (see
   * `SupergatewayOAuthConfig`): signs in to the remote server. Any of them
   * turns it on. `oauthResource: "false"` names no resource.
   */
  oauth?: boolean
  oauthClientId?: string
  oauthClientSecret?: string
  oauthClientSecretFile?: string
  oauthClientPrivateKeyFile?: string
  oauthTokenEndpointAuthMethod?: string
  oauthClientMetadataUrl?: string
  oauthRegistration?: string
  oauthGrant?: string
  oauthLoginMethod?: string
  oauthScopes?: string
  oauthAuthServerMetadataUrl?: string
  oauthTokenUrl?: string
  oauthAuthorizationUrl?: string
  oauthIssuer?: string
  oauthResource?: string
  oauthRedirectUrl?: string
  oauthCallbackPort?: number
  oauthCallbackHost?: string
  oauthCallbackListen?: string
  oauthLoginTimeout?: number
  oauthLoginWait?: number
  oauthTokenSharing?: string
  /** `--tokenDir`: where OAuth logins are kept. */
  tokenDir?: string
  /** Shorthands for `oauthLoginMethod`: "print" and "device". */
  noBrowser?: boolean
  deviceCode?: boolean
  /** `--jwt<Field>` for a field of `jwt` (see `SupergatewayJwtConfig`). */
  jwtIssuer?: string
  jwtAudience?: string
  jwtJwksUrl?: string
  jwtRequiredScopes?: string
  jwtResource?: string
  jwtAuthorizationServers?: string
  jwtResourceName?: string
  jwtResourceDocumentation?: string
  jwtAlgorithms?: string | string[]
  jwtClockSkew?: number
  jwtPrincipalClaim?: string
}

/** How a server's tools are served, and to whom. Any may be set at the top level. */
export interface SupergatewayEndpointConfig
  extends SupergatewayProcessConfig, SupergatewayLimitConfig {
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
  /** The access tokens clients may present instead: see `SupergatewayJwtConfig`. */
  jwt?: SupergatewayJwtConfig
  stateful?: boolean
  sessionTimeout?: number
  protocolVersion?: string
}

/** How a server's processes run: see the README's "Server processes". */
export interface SupergatewayProcessConfig {
  processSharing?: 'none' | 'sequential' | 'all'
  maxProcesses?: number
  minProcesses?: number
  processIdleTimeout?: number
  processMaxRequests?: number
  processMaxAge?: number
  processMaxMemory?: number
  processRestart?: 'onFailure' | 'never'
  processStartTimeout?: number
  processStopTimeout?: number
}

/** Limits on a server's URL: see the README's "Server processes". */
export interface SupergatewayLimitConfig {
  maxSessions?: number
  maxQueuedRequests?: number
  queueTimeout?: number
  requestTimeout?: number
}

/** What a server runs, or where it is. */
export interface SupergatewayServerSource extends SupergatewayProcessConfig {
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

/**
 * How the gateway signs in to a remote server (`oauth` on a `url` entry, or
 * at the top level for every one): see the README's "Signing in".
 */
export type SupergatewayOAuthConfig = OAuthSettings

/**
 * Which OAuth access tokens (JWTs) a server takes from its clients, as an
 * OAuth protected resource: on a listening entry, or at the top level for
 * every one.
 */
export type SupergatewayJwtConfig = JwtSettings

/**
 * Who sent a request, when its access token let it in (`jwt`): the
 * principal, the token's scopes, and the client it was issued to. A request
 * an API key let in has none. Read-only, and frozen all the way down: who
 * sent a request is the gateway's to say, and no hook can change it.
 */
export type SupergatewayAuth = InboundAuth

/** Who a valid access token is for: see `SupergatewayAuth`. */
export type SupergatewayPrincipal = Principal

/** One entry of `mcpServers`: a server, or several combined on one URL. */
export interface SupergatewayServerConfig
  extends SupergatewayServerSource, SupergatewayEndpointConfig {
  path?: string
  /** A remote server's sign-in; `false` opts out of the top level's. */
  oauth?: boolean | SupergatewayOAuthConfig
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
  /** Defaults for every remote server's sign-in, and turns it on for them. */
  oauth?: boolean | SupergatewayOAuthConfig
  /** Where sign-ins are kept, if not the user's own config directory. */
  tokenDir?: string
  mcpServers: Record<string, SupergatewayServerConfig>
  [clientOnlyKey: string]: unknown
}

/** What a hook that can refuse returns to refuse; nothing to let it pass. */
export type SupergatewayVerdict =
  | void
  | undefined
  | {
      refuse: {
        /** For a request: the HTTP status, 403 unless given. */
        status?: number
        /** For a message: the JSON-RPC error code, -32000 unless given. */
        code?: number
        message: string
      }
    }

/**
 * Functions the gateway calls as it serves, given with the options. None is
 * a command-line flag. Each is told which server it is about by name.
 *
 * `onRequest` and `onMessage` can refuse, and are awaited: what they are
 * about waits for them. A hook that throws refuses with a fixed message,
 * never its own error's, which could hold a secret. The others only observe:
 * what they throw is logged.
 */
export interface SupergatewayHooks {
  /**
   * Every HTTP request to a server's routes, and every WebSocket upgrade,
   * before anything is done with it. The gateway's own health endpoints,
   * shared by several servers, are no server's and are not shown. With
   * `tokenSharing: "user"`, each step of a user's sign-in on the connect
   * page is shown as the server's, once the link or sign-in it is for is
   * found (one for none is turned away without it).
   */
  onRequest?(request: {
    server: string
    method: string
    path: string
    headers: Record<string, string | string[] | undefined>
    remoteAddress: string | undefined
    /** With `jwt`: who sent it, if its access token is valid; read-only. */
    readonly auth?: SupergatewayAuth
  }): SupergatewayVerdict | Promise<SupergatewayVerdict>
  /**
   * Every JSON-RPC message between a client and a server, both ways, as the
   * client sees it (tool names renamed). One to the server can be refused: a
   * request is then answered with an error under its id, and a notification
   * dropped. Messages to the server wait for it, in order; messages to the
   * client are delivered without waiting, and can't be refused or changed.
   * A server on stdio output is shown too.
   */
  onMessage?(message: {
    server: string
    direction: 'toServer' | 'toClient'
    message: Record<string, unknown>
  }): SupergatewayVerdict | Promise<SupergatewayVerdict>
  /** One of a server's processes exited. */
  onProcessExit?(exit: {
    server: string
    pid: number | undefined
    code: number | null
    signal: string | null
  }): void
  /**
   * The health check (`healthCheck: "server"`) found a server healthy or
   * unhealthy, as it last was not: its first result, then each change.
   */
  onHealthChange?(health: {
    server: string
    healthy: boolean
    error?: string
  }): void
  /**
   * What happens to a remote server's logins, by `type` (ignore a type you
   * do not know; more will be added). `prompt`: a server with `oauth` needs
   * someone to sign in: where, and with which code for a device login.
   * Observe-only; the login goes on whatever this does. `server` is the entry's name, or `entry/member` when combined.
   * For one that signs in each user (`tokenSharing: "user"`), told once per
   * link made: `url` is the user's link to the connect page, and
   * `principal` their id, to send it to them some other way too.
   */
  onLogin?(login: SupergatewayLogin): void
  /**
   * What a server process started for this request's client gets, for
   * credentials per user or per tenant: `env` is added to its environment,
   * and `key` says which processes it may share or reuse. Clients with
   * different keys never share or reuse a process; with no key, the env is
   * the key, so clients given different env never do either. Clients with
   * the same key should get the same env: a process already running for the
   * key keeps the env it started with.
   *
   * Asked for every request to a server's routes and every WebSocket
   * upgrade, before it is served, and synchronously: what it needs from
   * elsewhere, fetch in `onRequest`. Nothing returned, or `{}`, starts the
   * process as without the hook. One that throws refuses the request with
   * 500. A remote server has no process: what it returns there is unused.
   * Not asked for a server on stdio output, or a health check's process.
   */
  serverProcess?(request: {
    server: string
    method: string
    path: string
    headers: Record<string, string | string[] | undefined>
    remoteAddress: string | undefined
    /** With `jwt`: who sent it, if its access token is valid; read-only. */
    readonly auth?: SupergatewayAuth
  }): { env?: Record<string, string>; key?: string } | void
}

export interface SupergatewayOptions extends SupergatewayHooks {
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

export type { SupergatewayServer }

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
export type {
  LoginEvent as SupergatewayLogin,
  LoginPromptEvent as SupergatewayLoginPrompt,
  LoginCode as SupergatewayLoginCode,
  LoginStatus as SupergatewayLoginStatus,
  UserLoginCounts as SupergatewayUserLoginCounts,
} from './lib/loginDenial.js'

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
      event: (name, msg, data) =>
        logger.info(jsonEvent(name, msg, data, undefined, server)),
    }
  // Text has no events: a caller's own `event` is never called, and the
  // listening line reaches `info` as it always has.
  if (server === undefined)
    return {
      info: (...args) => logger.info(...args),
      error: (...args) => logger.error(...args),
    }
  return {
    info: (...args) => logger.info(`[${server}]`, ...args),
    error: (...args) => logger.error(`[${server}]`, ...args),
  }
}

// What a refusing hook may return as its refusal.
const validRefusal = (refusal: unknown): refusal is Refusal => {
  const { message, status, code } = (refusal ?? {}) as Record<string, unknown>
  return (
    typeof message === 'string' &&
    (status === undefined ||
      (Number.isInteger(status) &&
        (status as number) >= 400 &&
        (status as number) <= 599)) &&
    (code === undefined || Number.isInteger(code))
  )
}

// What a process's environment can hold: no NUL, and no "=" in a name.
const envName = /^[^=\0]+$/
const envValue = /^[^\0]*$/

/**
 * What serverProcess may return: `{ env?, key? }` and nothing else, env as
 * strings by name. Anything else (a promise, a misspelt `envs`) is a hook
 * that failed, never "no choice": that would start the client's process
 * with the server's own env.
 */
const validChoice = (choice: unknown) => {
  if (
    // Never null: what the hook returns is taken `?? undefined` first.
    typeof choice !== 'object' ||
    Array.isArray(choice) ||
    // A promise has no keys of its own: it would pass as "no choice".
    typeof (choice as { then?: unknown }).then === 'function'
  )
    return false
  const { env, key, ...rest } = choice as Record<string, unknown>
  return (
    Object.keys(rest).length === 0 &&
    (key === undefined || typeof key === 'string') &&
    (env === undefined ||
      (typeof env === 'object' &&
        env !== null &&
        Object.entries(env).every(
          ([name, value]) =>
            envName.test(name) &&
            typeof value === 'string' &&
            envValue.test(value),
        )))
  )
}

/** The caller's hooks for one server: named, and with their errors handled. */
function hooksOf(
  hooks: SupergatewayHooks,
  server: string,
  logger: Logger,
): ServerHooks {
  const {
    onRequest,
    onMessage,
    onProcessExit,
    onHealthChange,
    onLogin,
    serverProcess,
  } = hooks
  // A hook's error is the caller's to see, in its logger; a client is told
  // only that it was refused, never the error, which could hold a secret.
  const refusing = async (
    hook: string,
    call: () => SupergatewayVerdict | Promise<SupergatewayVerdict>,
    failure: Refusal,
  ): Promise<Refusal | undefined> => {
    let refusal: unknown
    try {
      // Anything else returned lets it pass, as nothing does.
      refusal = ((await call()) as { refuse?: unknown } | undefined)?.refuse
    } catch (error) {
      logger.error(`The ${hook} hook failed:`, error)
      return failure
    }
    if (refusal === undefined || validRefusal(refusal)) return refusal
    // A refusal the gateway can't send as given is still a refusal.
    logger.error(
      `The ${hook} hook refused with ${JSON.stringify(refusal)}: a refusal is { message: string, status?: 400 to 599, code?: an integer }`,
    )
    return failure
  }
  const observing = (hook: string, call: () => void) => {
    try {
      call()
    } catch (error) {
      logger.error(`The ${hook} hook failed:`, error)
    }
  }
  return {
    ...(onRequest && {
      request: (request: HookRequest) =>
        refusing('onRequest', () => onRequest({ server, ...request }), {
          status: 500,
          message: 'The request could not be checked',
        }),
    }),
    ...(onMessage && {
      message: (direction: 'toServer' | 'toClient', message: object) =>
        refusing(
          'onMessage',
          // A copy: what the hook does with it never changes what is sent.
          () =>
            onMessage({
              server,
              direction,
              message: structuredClone(message) as Record<string, unknown>,
            }),
          { code: -32603, message: 'The message could not be checked' },
        ),
    }),
    ...(onProcessExit && {
      processExit: (exit: {
        pid: number | undefined
        code: number | null
        signal: string | null
      }) =>
        observing('onProcessExit', () => onProcessExit({ server, ...exit })),
    }),
    ...(serverProcess && {
      serverProcess: (request: HookRequest) => {
        let choice: unknown
        try {
          choice = serverProcess({ server, ...request }) ?? undefined
        } catch (error) {
          logger.error('The serverProcess hook failed:', error)
          throw error
        }
        if (choice === undefined) return undefined
        if (validChoice(choice)) {
          // A copy: what the caller later does with its object changes no
          // process, as it was checked.
          const { env, key } = choice as ProcessChoice
          return {
            ...(env && { env: { ...env } }),
            ...(key !== undefined && { key }),
          }
        }
        logger.error(
          'The serverProcess hook returned what is not { env?: { [name]: string }, key?: string } (it must not be async)',
        )
        throw new Error('serverProcess: not a process choice')
      },
    }),
    ...(onHealthChange && {
      healthChange: (health: { healthy: boolean; error?: string }) =>
        observing('onHealthChange', () =>
          onHealthChange({ server, ...health }),
        ),
    }),
    ...(onLogin && {
      login: (login: SupergatewayLogin) =>
        observing('onLogin', () => onLogin(login)),
    }),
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
    hooksFor: (server) =>
      hooksOf(options, server, loggerOf(given, argv, server)),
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
  const where = {
    ...(bound && { port: bound.port }),
    ...(listenHost !== undefined && { host: listenHost }),
  }
  const reported = reportedServers(prepared.servers, listenHost, bound?.port)
  const servers = prepared.servers.map((server, index) => ({
    server,
    reported: reported[index],
  }))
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
