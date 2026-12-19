import {
  type Cli,
  type InputTransport,
  inputTransportOf,
  hostOf,
  portOf,
  parseCli,
  givenOptions,
  toolRenamesOf,
} from './cli.js'
import { exitWithProcessOf } from './lib/exitWithProcess.js'
import type { Logger } from './types.js'
import { exitWithError, printAndExit } from './exits.js'
import {
  printableConfig,
  configFromCli,
  overrideFromCli,
  cliForEntry,
  entryFlagBesideConfig,
} from './config/cliConfig.js'
import {
  type Config,
  loadConfig,
  effectiveTransport,
} from './config/configFile.js'
import {
  authFromCli,
  JWT_FLAGS,
  OAUTH_FLAGS,
  VISIBLE_SECRET,
} from './config/cliAuth.js'
import { readFileSync } from 'node:fs'
import { CONNECT_PATH, routeConflict } from './lib/serve.js'
import type { EntryOAuth } from './config/cliForEntry.js'
import type { MemberServer } from './config/cliConfig.js'
import { apiKeysOf } from './lib/apiKey.js'
import {
  type InboundJwt,
  inboundJwtOf,
  metadataPaths,
} from './lib/inboundAuth.js'
import { announceHost, isListenerPort } from './lib/listenHost.js'

// The URLs each listening output answers, beside its health endpoints.
const outputRoutes: Record<string, (argv: Cli) => string[]> = {
  sse: (argv) => [argv.ssePath, argv.messagePath],
  ws: (argv) => [argv.messagePath],
  streamableHttp: (argv) => [argv.streamableHttpPath],
}

// The URLs a server answers, as its command line sets them: none for one on
// stdio, which listens on nothing.
export const routesOf = (argv: Cli) =>
  argv.outputTransport === 'stdio'
    ? []
    : [
        ...outputRoutes[argv.outputTransport!](argv),
        ...(argv.healthEndpoint as string[]),
      ]

// A flag's setting in a file: the flags given once per value are plural.
const settingOf = (flag: string) =>
  flag === 'header' ? 'headers' : flag === 'toolName' ? 'toolNames' : flag

// Where an `oauth` or `jwt` flag's setting is in a file, if it is one.
function fieldOf(flag: string) {
  if (flag === 'oauth') return '"oauth": {}'
  if (flag in OAUTH_FLAGS)
    return `"oauth": {"${OAUTH_FLAGS[flag as keyof typeof OAUTH_FLAGS]}": ...}`
  if (flag in JWT_FLAGS)
    return `"jwt": {"${JWT_FLAGS[flag as keyof typeof JWT_FLAGS]}": ...}`
  return undefined
}

// Where a flag refused beside --config belongs in the file.
function besideHint(flag: string, file: string) {
  if (flag === 'stdio')
    return `Put the server under "mcpServers" in ${file}, with "command" and "args", or "stdio"`
  if (flag === 'sse' || flag === 'streamableHttp')
    return `Put the server under "mcpServers" in ${file}, with "url" and "type": "${flag}"`
  const field = fieldOf(flag)
  if (field) return `Set ${field} in ${file}, on a server or at the top level`
  return `Set "${settingOf(flag)}" in ${file}, on a server or at the top level`
}

// Why the port can't be listened on, if it can't. A port nothing listens
// on (a file serving one remote server on stdio) is left unused, as before.
export function unusablePort(
  port: number | undefined,
  served: Served[],
  given: Set<string>,
  file: string,
) {
  if (port === undefined || isListenerPort(port)) return undefined
  if (served.every(({ argv }) => argv.outputTransport === 'stdio'))
    return undefined
  return given.has('port')
    ? 'Error: --port must be a whole number from 0 to 65535'
    : `Error: ${file}: port: Expected a whole number from 0 to 65535`
}

// One entry of several served on one port: its command line, as cliForEntry
// gives it, and where its requests start.
export type Served = { name: string; path: string; argv: Cli }

export type Invocation =
  | { argv: Cli; notes: string[]; entry?: Omit<Served, 'argv'> }
  | { servers: Served[]; healthEndpoints: string[]; notes: string[] }

/** Where the resolver reads what a command line names. */
export interface Sources {
  /** Where `${VAR}` and `SUPERGATEWAY_API_KEY*` are read from. */
  env: Record<string, string | undefined>
  /** Reads `--config` and `--apiKeyFile`. */
  readFile: (path: string) => string
}

/**
 * What a command line asks for, with the config file's warnings: an error,
 * a config to print (`--printConfig`, with what a start would refuse its
 * `jwt` for, if anything), a file found valid (`--checkConfig`), or servers
 * to run.
 */
export type Resolution = { warnings: string[] } & (
  | { error: string }
  | { print: Config; problem?: string }
  | { check: { file: string; config: Config } }
  | { run: Invocation }
)

// Keys of the parsed command line that only the gateway sets, from its own
// flags or a config file. yargs keeps unknown options, a dotted one as an
// object (`--jwt.issuer x` is `jwt: { issuer: 'x' }`), and the gateway logs
// them as ignored: so they are. `toolNames` and `combined` are kept as
// 4.4.0 left them.
const SET_BY_THE_GATEWAY = ['jwt', 'signIn', 'processes', 'limits'] as const

// A command line without `--config` runs as given; `--printConfig` prints the
// config it is equivalent to.
function withoutConfig(
  cli: Cli,
  given: Set<string>,
  env: Sources['env'],
): Resolution {
  // forEach: a list that is never empty has no zero-iteration case.
  SET_BY_THE_GATEWAY.forEach((key) => delete cli[key])
  if (cli.checkConfig)
    return {
      warnings: [],
      error: 'Error: --checkConfig checks the file given with --config',
    }
  // As a file gives them: argv.toolNames is what every server reads.
  const renames = toolRenamesOf(cli)
  if ('error' in renames) return { warnings: [], error: renames.error }
  if (renames.toolNames) cli.toolNames = renames.toolNames
  // As a file's `oauth` and `jwt`, which is what every server reads.
  const auth = authFromCli(cli, given, env)
  const { warnings } = auth
  if ('error' in auth) return { warnings, error: auth.error }
  if (cli.printConfig) {
    // As without it: a command line that names no server describes none.
    const input = inputTransportOf(cli)
    if ('error' in input) return { warnings, error: input.error }
    const { oauth, oauthAsWritten, jwt } = auth
    return {
      warnings,
      print: configFromCli(cli, given, {
        ...(oauth && { oauth, oauthAsWritten }),
        ...(jwt && { jwt }),
      }),
      ...(jwt &&
        jwtProblem([{ name: 'default', path: '/', argv: { ...cli, jwt } }])),
    }
  }
  if (auth.oauth) cli.signIn = auth.oauth
  if (auth.jwt) cli.jwt = auth.jwt
  return { warnings, run: { argv: cli, notes: [] } }
}

/**
 * What a start would refuse a `jwt` for, as `checkRun` checks it (its
 * `baseUrl` or `resource`, its output, Node), for `--printConfig` to say
 * beside the config it prints. Asked only of a config with a `jwt`, so that
 * every other prints as it always has.
 */
function jwtProblem(served: Served[]): { problem?: string } {
  const reads = served.map(({ argv }) => inboundJwtOf(argv))
  const failed = reads.findIndex((read) => 'error' in read)
  if (failed === -1) return {}
  const { error } = reads[failed] as { error: string }
  return {
    // Named as a start's log line names it, among several.
    problem:
      served.length > 1
        ? `Error: ${served[failed].name}: ${error.slice('Error: '.length)}`
        : error,
  }
}

// Whether any of a config's entries has a `jwt`, its own or the top level's.
const hasJwt = (config: Config) =>
  config.defaults.jwt !== undefined ||
  config.entries.some((entry) => entry.jwt !== undefined)

// The file `--config` names, read and checked, with its warnings whether or
// not it holds an error.
function readConfigFile(
  file: string,
  { env, readFile }: Sources,
): { warnings: string[] } & ({ config: Config } | { error: string }) {
  let text: string
  try {
    text = readFile(file)
  } catch (err) {
    return {
      warnings: [],
      error: `Error: Cannot read ${file}: ${(err as Error).message}`,
    }
  }
  return loadConfig(file, text, env)
}

// The command line each entry is equivalent to. A combined entry's selects
// the mode and its settings; its servers ride along, as a command does.
export function servedEntries(
  { config, extraKeys, extraKeyFiles }: ReturnType<typeof overrideFromCli>,
  several: boolean,
) {
  return config.entries.map((entry): Served => {
    const run = cliForEntry(config, entry, extraKeys, extraKeyFiles, several)
    const argv = parseCli(run.args)
    if (run.command) argv.stdio = run.command as string
    if (run.members) argv.combined = run.members
    if (run.toolNames) argv.toolNames = run.toolNames
    if (run.processes) argv.processes = run.processes
    if (run.limits) argv.limits = run.limits
    if (run.oauth) argv.signIn = run.oauth
    if (run.jwt) argv.jwt = run.jwt
    // Only for what is printed: the server gets the values expanded.
    if (config.written) argv.written = config.written
    return { name: entry.name, path: entry.path, argv }
  })
}

// `--checkConfig`'s report: each entry with its path and output transport.
function reportValid(file: string, config: Config): undefined {
  const count = config.entries.length
  process.stdout.write(
    `${file} is valid: ${count} ${count === 1 ? 'server' : 'servers'}\n` +
      config.entries
        .map(
          (entry) =>
            `  ${entry.path}  ${entry.name} (${effectiveTransport(entry, config.defaults)})\n`,
        )
        .join(''),
  )
}

// Why several entries can't share the port as configured, if they can't.
export const sharedPortConflict = (
  served: Served[],
  healthEndpoints: string[],
) =>
  routeConflict(
    served.map(({ name, path, argv }) => ({
      name,
      path,
      routes: routesOf(argv),
    })),
    healthEndpoints,
  )

/**
 * What a command line asks for: itself, or, with `--config`, the command
 * line each of the file's entries is equivalent to, so a file runs through
 * exactly the code a command line does. The command line and the library
 * both resolve here; neither exits nor prints in it.
 */
export function resolveInvocation(
  args: string[],
  cli: Cli,
  sources: Sources,
): Resolution {
  const given = givenOptions(args)
  if (!cli.config) return withoutConfig(cli, given, sources.env)
  const file = cli.config
  // The `oauth` and `jwt` flags are new: beside --config they are ignored,
  // as they were before there were any, and said where they go.
  const auth = [...given].filter((flag) => fieldOf(flag) !== undefined)
  const beside = entryFlagBesideConfig(
    new Set([...given].filter((flag) => !auth.includes(flag))),
  )
  if (beside !== undefined)
    return {
      warnings: [],
      error: `Error: --${beside} can't be combined with --config. ${besideHint(beside, file)}`,
    }
  const read = readConfigFile(file, sources)
  const warnings = [
    ...auth.map(
      (flag) =>
        `Ignored --${flag}: it can't be combined with --config. ${besideHint(flag, file)}`,
    ),
    ...read.warnings,
  ]
  if ('error' in read) return { warnings, error: read.error }
  const overridden = overrideFromCli(read.config, cli, given)
  const { config, notes } = overridden
  const several = config.entries.length > 1
  if (cli.printConfig)
    return {
      warnings,
      print: config,
      ...(hasJwt(config) ? jwtProblem(servedEntries(overridden, several)) : {}),
    }
  const served = servedEntries(overridden, several)
  const portError = unusablePort(config.gateway.port, served, given, file)
  if (portError) return { warnings, error: portError }
  const healthEndpoints = config.gateway.healthEndpoint ?? []
  const conflict = several && sharedPortConflict(served, healthEndpoints)
  if (conflict) return { warnings, error: `Error: ${file}: ${conflict}` }
  if (cli.checkConfig) return { warnings, check: { file, config } }
  if (!several) {
    const [{ argv, ...entry }] = served
    return { warnings, run: { argv, notes, entry } }
  }
  return { warnings, run: { servers: served, healthEndpoints, notes } }
}

const fileSources: Sources = {
  env: process.env,
  readFile: (path) => readFileSync(path, 'utf8'),
}

/**
 * The command line to run, as resolved above. Exits for `--printConfig`,
 * `--checkConfig` and errors, having logged the config file's warnings.
 */
export function invocation(
  args: string[],
  cli: Cli,
  logger: Logger,
): Invocation | undefined {
  const resolved = resolveInvocation(args, cli, fileSources)
  // A library's flags are in no process list.
  if (givenOptions(args).has('oauthClientSecret'))
    resolved.warnings.unshift(VISIBLE_SECRET)
  for (const warning of resolved.warnings) logger.error(`Warning: ${warning}`)
  if ('error' in resolved) exitWithError(logger, resolved.error)
  if ('print' in resolved) {
    printAndExit(printableConfig(resolved.print))
    if (resolved.problem === undefined) return undefined
    // As --checkConfig refuses a file: said, and exit 1; once the config is
    // out, so that a pipe still takes all of it.
    logger.error(resolved.problem)
    process.exitCode = 1
    return undefined
  }
  if ('check' in resolved)
    return reportValid(resolved.check.file, resolved.check.config)
  return resolved.run
}

// The servers a run starts: one, `default` at `/`, for a command line.
// A config's one entry keeps its own name and path.
export const runServers = (run: Invocation, argv: Cli): Served[] =>
  'servers' in run
    ? run.servers
    : [{ ...(run.entry ?? { name: 'default', path: '/' }), argv }]

/**
 * What the checks after resolving found: a run's settings, and each
 * server's keys and `jwt`.
 */
export type Checked = {
  input: InputTransport
  host: string | undefined
  pid: number | undefined
  apiKeys: string[][]
  jwts: (InboundJwt | undefined)[]
}

/**
 * The checks a run passes before anything starts, in the order the command
 * line has always made them. A failure names the server it is about, when
 * several are served, so it is logged as that server's.
 */
export function checkRun(
  run: Invocation,
  argv: Cli,
  { env, readFile }: Sources,
): Checked | { error: string; server?: string } {
  const input = inputTransportOf(argv)
  if ('error' in input) return input
  const host = hostOf(argv)
  if ('error' in host) return host
  const port = portOf(argv)
  if ('error' in port) return port
  // Every server has its keys read; the first that fails is reported.
  const servers = runServers(run, argv)
  const keys = servers.map((server) => apiKeysOf(server.argv, env, readFile))
  const failed = keys.findIndex((read) => 'error' in read)
  if (failed !== -1)
    return {
      error: (keys[failed] as { error: string }).error,
      server: 'servers' in run ? servers[failed].name : undefined,
    }
  const apiKeys = keys.map((read) => (read as { keys: string[] }).keys)
  const name = (index: number) =>
    'servers' in run ? servers[index].name : undefined
  // Then every server's `jwt`, the same way.
  const resolved = servers.map((server) => inboundJwtOf(server.argv))
  const refused = resolved.findIndex((read) => 'error' in read)
  if (refused !== -1)
    return {
      error: (resolved[refused] as { error: string }).error,
      server: name(refused),
    }
  const jwts = resolved.map((read) => (read as { jwt?: InboundJwt }).jwt)
  const taken = metadataConflict(servers, jwts, run)
  if (taken)
    return { error: `Error: ${taken.error}`, server: name(taken.index) }
  const pages = connectConflict(servers, jwts, run)
  if (pages)
    return { error: `Error: ${pages.error}`, server: name(pages.index) }
  const exitWith = exitWithProcessOf(argv)
  if ('error' in exitWith) return exitWith
  return {
    input: input.input,
    host: host.host,
    pid: exitWith.pid,
    apiKeys,
    jwts,
  }
}

/**
 * Why a server's resource metadata can't be served at its URL, if it can't:
 * a URL that one of the port's servers, or the gateway's health endpoint,
 * already answers, or the URL another server's challenge names (its
 * inserted one). The root URL is also served by a server alone in having
 * it (see `metadataOwners`); several may, and then none serves it.
 */
function metadataConflict(
  servers: Served[],
  jwts: (InboundJwt | undefined)[],
  run: Invocation,
): { error: string; index: number } | undefined {
  const gateway = 'servers' in run ? run.healthEndpoints : []
  // Why one server's metadata can't be served, if it can't.
  const taken = (jwt: InboundJwt, index: number) => {
    const health = metadataPaths(jwt).find((path) => gateway.includes(path))
    if (health !== undefined)
      return `"jwt" serves the resource metadata at ${health}, which is also the gateway's health endpoint`
    const routed = metadataPaths(jwt)
      .map((path) => ({
        path,
        server: servers.find((server) => routesOf(server.argv).includes(path)),
      }))
      .find(({ server }) => server !== undefined)
    if (routed)
      return `"jwt" serves the resource metadata at ${routed.path}, which ${routed.server === servers[index] ? 'this server' : `"${routed.server!.name}"`} also serves`
    const other = jwts.findIndex(
      (them, at) => at !== index && them?.metadataPath === jwt.metadataPath,
    )
    return other === -1
      ? undefined
      : `"jwt" serves the resource metadata at ${jwt.metadataPath}, as "${servers[other].name}" does: their resources have the same path, so give one of them a different "path" or "resource"`
  }
  const errors = jwts.map((jwt, index) => jwt && taken(jwt, index))
  const index = errors.findIndex((error) => error !== undefined)
  return index === -1 ? undefined : { error: errors[index]!, index }
}

/**
 * Whether a server's users sign in to it through the gateway's connect
 * page: a remote server of it signs in each user (`tokenSharing: "user"`),
 * and `jwt` says who they are.
 */
export const connectsUsers = ({ argv, jwt }: { argv: Cli; jwt?: InboundJwt }) =>
  jwt !== undefined &&
  [
    argv.signIn as EntryOAuth | undefined,
    ...((argv.combined as MemberServer[] | undefined) ?? []).map(
      (member) => member.upstream?.oauth,
    ),
  ].some((oauth) => oauth?.settings.tokenSharing === 'user')

/**
 * Why the connect page can't be served, if it can't: a URL under its path
 * that a server, or the gateway's health endpoint, answers. Checked only
 * when there is one: no other configuration is refused for it.
 */
function connectConflict(
  servers: Served[],
  jwts: (InboundJwt | undefined)[],
  run: Invocation,
): { error: string; index: number } | undefined {
  if (!servers.some((server, i) => connectsUsers({ ...server, jwt: jwts[i] })))
    return undefined
  const under = (path: string) =>
    path === CONNECT_PATH || path.startsWith(`${CONNECT_PATH}/`)
  const health = ('servers' in run ? run.healthEndpoints : []).find(under)
  if (health !== undefined)
    return {
      error: `The gateway's health endpoint ${health} is where its connect page is, for "tokenSharing": "user": give it another path`,
      index: servers.findIndex((server, i) =>
        connectsUsers({ ...server, jwt: jwts[i] }),
      ),
    }
  const index = servers.findIndex(
    (server) => under(server.path) || routesOf(server.argv).some(under),
  )
  if (index === -1) return undefined
  const route = [servers[index].path, ...routesOf(servers[index].argv)].find(
    under,
  )!
  return {
    error: `${route} is where the gateway's connect page is, for "tokenSharing": "user": give this server another path`,
    index,
  }
}

// Each server with its logger, keys and `jwt`.
export function keyedServers(
  run: Invocation,
  argv: Cli,
  logger: Logger,
  loggerFor: (server: string) => Logger,
  { apiKeys, jwts }: Pick<Checked, 'apiKeys' | 'jwts'>,
) {
  return runServers(run, argv).map((server, index) => ({
    ...server,
    logger: 'servers' in run ? loggerFor(server.name) : logger,
    apiKeys: apiKeys[index],
    jwt: jwts[index],
  }))
}

// The gateway's own lines of the startup listing. Several servers on one port
// list the port, host and health endpoints they share; a server alone lists
// them with its own settings.
export function announceStart(
  logger: Logger,
  run: Invocation,
  argv: Cli,
  host: string | undefined,
  pid: number | undefined,
) {
  logger.info('Starting...')
  logger.info(
    'Supergateway is supported by Supercov - Coverage for coding agents and software factories 🌙 - https://supercov.com',
  )
  if ('servers' in run) {
    logger.info(`  - port: ${argv.port}`)
    announceHost(logger, host)
    logger.info(
      `  - Health endpoints: ${run.healthEndpoints.length ? run.healthEndpoints.join(', ') : '(none)'}`,
    )
  } else logger.info(`  - outputTransport: ${argv.outputTransport}`)
  if (pid !== undefined) logger.info(`  - exitWithProcess: ${pid}`)
}

export type KeyedServer = ReturnType<typeof keyedServers>[number]
