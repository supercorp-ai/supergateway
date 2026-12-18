import { type Cli, sessionTimeoutOf } from './cli.js'
import type { ChildCommand } from './lib/childCommand.js'
import type { Logger } from './types.js'
import type { ServerSource } from './lib/serverSource.js'
import { remoteConnect, remotesOf, signsInEachUser } from './lib/redirects.js'
import type { ConnectPage } from './lib/connectPage.js'
import type { MemberServer } from './config/cliConfig.js'
import { requestOf, type ServerHooks } from './lib/hooks.js'
import type { EntryOAuth, UrlLimits } from './config/cliForEntry.js'
import type { ProcessOptions } from './config/configTypes.js'
import { parseUpstreamUrl } from './lib/urlCredentials.js'
import { headers } from './lib/headers.js'
import { ToolNames } from './lib/toolNames.js'
import { corsOrigin } from './lib/corsOrigin.js'
import type { HealthCheck } from './lib/serverHealth.js'
import type { ListenerOptions } from './lib/listenHost.js'
import { orExit } from './exits.js'
import type { Mount } from './lib/serve.js'
import type { InboundJwt } from './lib/inboundAuth.js'
import { stdioToSseMount } from './gateways/stdioToSse.js'
import { stdioToWsMount } from './gateways/stdioToWs.js'
import { stdioToStatefulStreamableHttpMount } from './gateways/stdioToStatefulStreamableHttp.js'
import { stdioToStatelessStreamableHttpMount } from './gateways/stdioToStatelessStreamableHttp.js'

// What a listening gateway takes beyond the command line, once checked:
// `host` is the address `--host` names, or undefined for every interface, and
// `apiKeys` is empty when no source gives a key, and `jwt` is left out
// without one; with neither, authentication is off.
export type Listening = Omit<ListenerOptions, 'port'> & {
  apiKeys: string[]
  jwt?: InboundJwt
}

// A config file can start a server without a shell (`command` + `args`), or
// with its own environment and directory; it puts that here in place of the
// `--stdio` string. See cliForEntry.
const stdioCommand = (argv: Cli) => argv.stdio! as ChildCommand

// What a stdio server's gateway takes beyond the port, in either form: alone
// on the port, or mounted at `path` beside others.
type ServerOptions = Listening & {
  path?: string
  /** Announced with the server's settings when it has the port to itself. */
  port?: number
  /** The library's hooks, bound to this server. */
  hooks?: ServerHooks
  /**
   * The gateway's connect page, where a remote server signs in each user
   * (`tokenSharing: "user"`): there is one when one does, with `jwt`.
   */
  connect?: ConnectPage
}

// The server a listening gateway serves: the --stdio command, or the --sse
// or --streamableHttp server, with --header and --oauth2Bearer as what the
// gateway sends it.
export const serverOf = (argv: Cli, logger: Logger): ServerSource => {
  const written = writtenOf(argv)
  const source: ServerSource = {
    ...sourceOf(argv, logger, written),
    ...(written && { written }),
  }
  // A config file's `requestTimeout`, for whatever the server is.
  const { requestTimeout } = (argv.limits ?? {}) as UrlLimits
  return requestTimeout === undefined ? source : { ...source, requestTimeout }
}

/**
 * A config file's values as it wrote them (see `Config.written`), which
 * `servedEntries` gives each entry's command line. A command line's own
 * `--written`, if typed, is an unknown option, and not one of these.
 */
export const writtenOf = (argv: Cli) =>
  argv.written instanceof Map
    ? (argv.written as Map<string, string>)
    : undefined

const sourceOf = (
  argv: Cli,
  logger: Logger,
  written: Map<string, string> | undefined,
): ServerSource => {
  const url = argv.sse ?? argv.streamableHttp
  const toolNames = toolNamesOf(argv, logger)
  // A combined entry's servers, which no command line can name.
  const members = argv.combined as MemberServer[] | undefined
  if (members)
    return {
      combined: {
        name: argv.stdio!,
        members: members.map((member) => memberSource(member, logger, written)),
        warned: new Set(),
      },
      toolNames,
    }
  if (url === undefined)
    return {
      stdioCmd: stdioCommand(argv),
      toolNames,
      // Only a config file sets these; without them, nothing changes.
      ...(argv.processes
        ? { processes: argv.processes as ProcessOptions }
        : {}),
    }
  return {
    upstream: {
      url: parseUpstreamUrl(url, written),
      type: argv.sse ? 'sse' : 'streamableHttp',
      headers: headers({ argv, logger }),
      ...(argv.signIn ? { oauth: argv.signIn as EntryOAuth } : {}),
    },
    toolNames,
  }
}

// One of a combined entry's servers: local or remote, with its own tools.
const memberSource = (
  {
    name,
    command,
    upstream,
    toolPrefix,
    tools,
    toolNames,
    processes,
  }: MemberServer,
  logger: Logger,
  written: Map<string, string> | undefined,
): ServerSource & { name: string } => {
  const names = ToolNames.of({ toolPrefix, tools, toolNames }, logger)
  const shown = written && { written }
  return upstream
    ? {
        name,
        upstream: {
          ...upstream,
          url: parseUpstreamUrl(upstream.url, written),
        },
        toolNames: names,
        ...shown,
      }
    : // The loader gives a server a command or a url.
      {
        name,
        stdioCmd: command!,
        toolNames: names,
        ...(processes ? { processes } : {}),
        ...shown,
      }
}

// The tools a client sees of the server: none rewritten unless --toolPrefix,
// --tools or a file's toolNames is given.
export const toolNamesOf = (argv: Cli, logger: Logger) =>
  ToolNames.of(
    {
      toolPrefix: argv.toolPrefix,
      tools: argv.tools as string[] | undefined,
      // --toolName's, or a config file's.
      toolNames: argv.toolNames as Record<string, string> | undefined,
    },
    logger,
  )

// What the gateway's own responses carry: --header for a local server. For a
// remote one, --header is what the gateway sends it; returning that to every
// client could hand them the remote server's credentials.
const responseHeaders = (source: ServerSource, argv: Cli, logger: Logger) =>
  source.upstream ? {} : headers({ argv, logger })

// What every listening gateway takes, whichever output it serves. `source`
// is kept apart, so a gateway that answers with headers can tell whether its
// server is remote.
const listenerArgs = (
  argv: Cli,
  logger: Logger,
  {
    host,
    apiKeys,
    jwt,
    path,
    warnUnauthenticated,
    warnBrowsers,
    hooks,
    connect,
  }: ServerOptions,
) => {
  const source = { ...serverOf(argv, logger), hooks }
  for (const remote of remotesOf(source)) {
    remote.onLogin = hooks?.login
    // Its users sign in at the gateway's URL, proving who they are to the
    // issuer of the tokens that let them in.
    if (connect && jwt && signsInEachUser(remote))
      remote.connect = connect.site({
        server: remote.oauth!.server,
        baseUrl: argv.baseUrl!,
        jwt,
        oauthDir: remote.oauth!.oauthDir,
        // Through the user's view of it, in whichever process the page's
        // step reached.
        start: (user, challenge) =>
          remoteConnect(remote, user, challenge, logger),
        // Its steps are requests to the server, as its routes are.
        ...(hooks?.request && {
          request: (req) => hooks.request!(requestOf(req)),
        }),
      })
  }
  return {
    source,
    shared: {
      ...source,
      host,
      path,
      warnUnauthenticated,
      warnBrowsers,
      logger,
      corsOrigin: corsOrigin({ argv }),
      healthEndpoints: argv.healthEndpoint as string[],
      healthCheck: argv.healthCheck as HealthCheck,
      apiKeys,
      jwt,
      // A config file's URL limits: none from a command line.
      limits: (argv.limits ?? {}) as UrlLimits,
    },
  }
}

export const sseArgs = (argv: Cli, logger: Logger, options: ServerOptions) => {
  const { source, shared } = listenerArgs(argv, logger, options)
  return {
    ...shared,
    baseUrl: argv.baseUrl,
    ssePath: argv.ssePath,
    messagePath: argv.messagePath,
    headers: responseHeaders(source, argv, logger),
  }
}

export const wsArgs = (argv: Cli, logger: Logger, options: ServerOptions) => ({
  ...listenerArgs(argv, logger, options).shared,
  messagePath: argv.messagePath,
})

// Announces the mode and checks the timeout before building the arguments,
// so header diagnostics keep their place in the log.
export const streamableHttpArgs = (
  argv: Cli,
  logger: Logger,
  options: ServerOptions,
) => {
  const common = () => {
    const { source, shared } = listenerArgs(argv, logger, options)
    return {
      ...shared,
      streamableHttpPath: argv.streamableHttpPath,
      headers: responseHeaders(source, argv, logger),
    }
  }
  if (!argv.stateful) {
    logger.info('Running stateless server')
    return {
      stateful: false as const,
      args: { ...common(), protocolVersion: argv.protocolVersion },
    }
  }
  logger.info('Running stateful server')
  const { sessionTimeout } = orExit(logger, sessionTimeoutOf(argv))
  return {
    stateful: true as const,
    args: { ...common(), sessionTimeout },
  }
}

/**
 * A stdio server mounted at its path, to share the port with others, or at
 * `/` with the port to itself.
 */
export function mountOf(
  argv: Cli,
  logger: Logger,
  options: ServerOptions,
): Mount {
  const { port } = options
  if (argv.outputTransport === 'sse')
    return stdioToSseMount({ ...sseArgs(argv, logger, options), port })
  if (argv.outputTransport === 'ws')
    return stdioToWsMount({ ...wsArgs(argv, logger, options), port })
  // The loader gives every entry here a listening output.
  const { stateful, args } = streamableHttpArgs(argv, logger, options)
  return stateful
    ? stdioToStatefulStreamableHttpMount({ ...args, port })
    : stdioToStatelessStreamableHttpMount({ ...args, port })
}
