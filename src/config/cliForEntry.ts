import {
  type Config,
  type Entry,
  type EndpointOptions,
  effectiveTransport,
  type InnerServer,
} from './configFile.js'
import type { ChildCommand } from '../lib/childCommand.js'
import { isSensitiveHeader } from '../lib/headers.js'
import type { ProcessOptions } from './configTypes.js'
import { PROCESS_KEYS } from './configKeys.js'
import { processSettings, URL_SETTINGS } from './configProcesses.js'
import type { OAuthBlock } from './oauthSettings.js'
import type { JwtSettings } from './jwtSettings.js'

/**
 * The command line one entry is equivalent to, and how to start its server.
 * A config file runs through exactly the code a command line does.
 *
 * `shared` is for an entry served beside others: the gateway's own health
 * endpoints are then the gateway's to answer, not each entry's.
 */
export function cliForEntry(
  config: Config,
  entry: Entry,
  extraKeys: string[],
  extraKeyFiles: string[],
  shared = false,
): {
  args: string[]
  command?: ChildCommand
  members?: MemberServer[]
  toolNames?: Record<string, string>
  /** How its server's processes run: only a file gives these. */
  processes?: ProcessOptions
  /** Its URL's limits: only a file gives these. */
  limits?: UrlLimits
  /** How to sign in to its remote server: only a file gives this. */
  oauth?: EntryOAuth
  /** The access tokens its clients may present: only a file gives these. */
  jwt?: JwtSettings
} {
  const { gateway, defaults } = config
  const pick = <K extends keyof EndpointOptions>(key: K) =>
    entry[key] ?? defaults[key]
  const args: string[] = []
  const flag = (name: string, value: unknown) => {
    if (value !== undefined) args.push(`--${name}=${String(value)}`)
  }
  const { server } = entry
  // For a local or combined server the value is replaced, by `command` or
  // `members`; the flag only selects the mode.
  if ('members' in server) flag('stdio', entry.name)
  else if (server.source.kind === 'url')
    flag(server.source.type, server.source.url)
  else
    flag(
      'stdio',
      server.source.kind === 'stdio'
        ? server.source.stdio
        : server.source.command,
    )
  flag('port', gateway.port)
  flag('host', gateway.host)
  flag('logLevel', gateway.logLevel)
  flag('logFormat', gateway.logFormat)
  flag('exitWithProcess', gateway.exitWithProcess)
  // Combined servers have no command line to take a default from.
  flag(
    'outputTransport',
    'members' in server
      ? effectiveTransport(entry, defaults)
      : pick('outputTransport'),
  )
  flag('baseUrl', pick('baseUrl'))
  const prefix = entry.path === '/' ? '' : entry.path
  const under = (path: string | undefined, fallback: string) =>
    prefix ? `${prefix}${path ?? fallback}` : path
  flag('ssePath', under(pick('ssePath'), '/sse'))
  flag('messagePath', under(pick('messagePath'), '/message'))
  flag('streamableHttpPath', under(pick('streamableHttpPath'), '/mcp'))
  if (!shared)
    for (const path of gateway.healthEndpoint ?? [])
      flag('healthEndpoint', path)
  for (const path of entry.healthEndpoint ?? [])
    flag('healthEndpoint', path === '/' ? prefix || '/' : `${prefix}${path}`)
  flag('healthCheck', pick('healthCheck'))
  flag('toolPrefix', pick('toolPrefix'))
  const tools = pick('tools')
  // A bare --tools is an empty list: none of the server's tools.
  if (tools?.length === 0) args.push('--tools')
  else for (const name of tools ?? []) flag('tools', name)
  const cors = pick('cors')
  if (cors === true) args.push('--cors')
  else if (cors) for (const origin of cors) flag('cors', origin)
  const { headers, oauth2Bearer } = credentials(config, entry)
  for (const [name, value] of Object.entries(headers ?? {}))
    flag('header', `${name}: ${value}`)
  flag('oauth2Bearer', oauth2Bearer)
  for (const key of [...(pick('apiKey') ?? []), ...extraKeys])
    flag('apiKey', key)
  for (const file of [pick('apiKeyFile'), ...extraKeyFiles])
    flag('apiKeyFile', file)
  if (pick('stateful')) args.push('--stateful')
  flag('sessionTimeout', pick('sessionTimeout'))
  flag('protocolVersion', pick('protocolVersion'))
  // Only a file renames tools: there is no flag to carry it.
  const toolNames = pick('toolNames')
  const jwt = pick('jwt')
  const top = processOptions(defaults)
  const limits = urlLimits(entry, defaults)
  return {
    args,
    ...('members' in server
      ? {
          members: server.members.map((member) =>
            memberServer(member, top, processOptions(entry), {
              entry: entry.name,
              oauthDir: gateway.oauthDir,
            }),
          ),
        }
      : {
          command: childCommand(server),
          // A remote server has no process of its own to run.
          ...(server.source.kind === 'url'
            ? {}
            : nonEmpty(
                'processes',
                processSettings(top, processOptions(entry)),
              )),
        }),
    ...(toolNames ? { toolNames } : {}),
    ...(jwt && { jwt }),
    ...nonEmpty('limits', limits),
    ...(entry.oauth && {
      oauth: { ...entry.oauth, server: entry.name, oauthDir: gateway.oauthDir },
    }),
  }
}

/** An entry's sign-in, with what else it needs from the file. */
export interface EntryOAuth extends OAuthBlock {
  /** The entry's name, said in every login prompt. */
  server: string
  oauthDir?: string
}

/** An entry's URL limits, its own or the top level's. */
export type UrlLimits = Partial<Record<(typeof URL_SETTINGS)[number], number>>

const urlLimits = (entry: Entry, defaults: EndpointOptions): UrlLimits =>
  Object.fromEntries(
    URL_SETTINGS.map((key) => [key, entry[key] ?? defaults[key]]).filter(
      ([, value]) => value !== undefined,
    ),
  )

const processOptions = (options: ProcessOptions): ProcessOptions =>
  Object.fromEntries(
    PROCESS_KEYS.map((key) => [key, options[key]]).filter(
      ([, value]) => value !== undefined,
    ),
  )

// A setting only when it has something in it: a file without these
// settings runs exactly as before they existed.
const nonEmpty = <K extends string, V extends object>(key: K, value: V) =>
  (Object.keys(value).length ? { [key]: value } : {}) as Partial<Record<K, V>>

// A remote entry sends its `headers` and `oauth2Bearer` to its server. A
// combined one never does: each of its remote servers has its own.
const sendsUpstream = ({ server }: Entry) =>
  !('members' in server) && server.source.kind === 'url'

const hasRemote = ({ server }: Entry) =>
  'members' in server
    ? server.members.some((member) => member.source.kind === 'url')
    : server.source.kind === 'url'

/**
 * An entry's `headers` and `oauth2Bearer`. A remote server's are sent to it;
 * a local or combined one's go on its responses, as `--header` does.
 *
 * Top-level ones are every entry's default. In a file that also has a remote
 * server, a top-level credential is that server's: a local or combined entry
 * that only inherits it leaves it, and every header with a credential's name,
 * off its responses. Its own, and other headers, are as before.
 */
function credentials(
  { defaults, entries }: Config,
  entry: Entry,
): Pick<EndpointOptions, 'headers' | 'oauth2Bearer'> {
  const kept = sendsUpstream(entry) || !entries.some(hasRemote)
  const headers =
    entry.headers ??
    (kept || !defaults.headers
      ? defaults.headers
      : Object.fromEntries(
          Object.entries(defaults.headers).filter(
            ([name]) => !isSensitiveHeader(name),
          ),
        ))
  return {
    headers,
    oauth2Bearer:
      entry.oauth2Bearer ?? (kept ? defaults.oauth2Bearer : undefined),
  }
}

/** One of a combined entry's servers, as the gateway starts it. */
export interface MemberServer {
  name: string
  /** A local server's command. */
  command?: ChildCommand
  /** A remote server, and what the gateway sends it. */
  upstream?: {
    url: string
    type: 'sse' | 'streamableHttp'
    headers: Record<string, string>
    /** How to sign in to it, if configured. */
    oauth?: EntryOAuth
  }
  toolPrefix?: string
  tools?: string[]
  toolNames?: Record<string, string>
  processes?: ProcessOptions
}

const memberServer = (
  member: InnerServer,
  top: ProcessOptions,
  entry: ProcessOptions,
  // Named in its login prompts as `entry/member`.
  signIn: { entry: string; oauthDir?: string },
): MemberServer => ({
  ...(member.source.kind === 'url'
    ? {}
    : nonEmpty(
        'processes',
        processSettings(top, processOptions(member), entry),
      )),
  name: member.name,
  command: childCommand(member),
  upstream:
    member.source.kind === 'url'
      ? {
          url: member.source.url,
          type: member.source.type,
          headers: {
            ...member.headers,
            ...(member.oauth2Bearer
              ? { Authorization: `Bearer ${member.oauth2Bearer}` }
              : {}),
          },
          ...(member.oauth && {
            oauth: {
              ...member.oauth,
              server: `${signIn.entry}/${member.name}`,
              oauthDir: signIn.oauthDir,
            },
          }),
        }
      : undefined,
  toolPrefix: member.toolPrefix,
  tools: member.tools,
  ...(member.toolNames ? { toolNames: member.toolNames } : {}),
})

// How to start a local server: a command and its arguments, or a shell
// command line, with an environment and directory if the file gives them.
function childCommand({
  source,
  env,
  cwd,
}: Omit<InnerServer, 'name'>): ChildCommand | undefined {
  if (source.kind === 'url') return undefined
  if (source.kind === 'command')
    return { command: source.command, args: source.args, env, cwd }
  return env || cwd ? { stdio: source.stdio, env, cwd } : source.stdio
}
