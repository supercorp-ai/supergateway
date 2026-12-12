import type {
  Transport,
  EndpointOptions,
  InnerServer,
  Entry,
  Config,
  Loaded,
  Fail,
} from './configTypes.js'
import {
  describeParseError,
  pathText,
  object,
  entryText,
} from './configValues.js'
import {
  type ParseError,
  parseTree,
  findNodeAtLocation,
  type Node,
  getNodeValue,
} from 'jsonc-parser'
import { expand } from './configExpand.js'
import {
  checkKeys,
  TOP_KEYS,
  readSettings,
  GATEWAY_READERS,
  ENDPOINT_READERS,
  ENTRY_KEYS,
  RUN_KEYS,
  URL_ONLY_KEYS,
  INNER_KEYS,
} from './configKeys.js'
import { checkPaths, routePath, defaultPath } from './configPaths.js'
import { isEnabled, readServer } from './configServers.js'
import { checkProcesses } from './configProcesses.js'
import { mergeOAuth, readOAuth, type OAuthBlock } from './oauthSettings.js'
import type { JwtSettings } from './jwtSettings.js'
import { isLoopback } from '../lib/loopbackHost.js'

export {
  type Transport,
  type EndpointOptions,
  type ServerSource,
  type InnerServer,
  type Entry,
  type GatewaySettings,
  type Config,
  type Loaded,
  type FileOnlySetting,
  type ProcessOptions,
  type ProcessSharing,
} from './configTypes.js'

/**
 * The `--config` file: JSON or JSONC, rooted at `mcpServers` like the files
 * Claude Desktop and other clients read, so one of those works unchanged.
 *
 * Three rules:
 * 1. Each entry under `mcpServers` is served at `/<name>`, or at its `path`.
 * 2. An entry runs one server (`command` + `args`, `stdio`, or `url`), or has
 *    its own `mcpServers`, combined on its URL. Nesting is one level deep.
 * 3. An entry takes any CLI option. Top-level keys are defaults for every
 *    entry, beside the gateway-wide settings (port, host, logging).
 *
 * Defaults are the CLI's. This module reads and checks a file; what it means
 * at run time is the caller's.
 */

class ConfigError extends Error {}

/**
 * Reads and checks a config file. Every error names the file, line, column and
 * key path; nothing in the file is ignored without a warning.
 */
export function loadConfig(
  file: string,
  text: string,
  env: Record<string, string | undefined>,
): Loaded {
  const warnings: string[] = []
  const at = (offset: number) => {
    const before = text.slice(0, offset).split('\n')
    return `${file}:${before.length}:${before[before.length - 1].length + 1}`
  }
  try {
    const errors: ParseError[] = []
    const root = parseTree(text, errors, {
      allowTrailingComma: true,
      disallowComments: false,
    })
    if (errors.length > 0)
      return {
        error: `Error: ${at(errors[0].offset)}: ${describeParseError(errors[0].error)}`,
        warnings,
      }
    // A text with no value in it at all (empty, or only comments) is a "value
    // expected" error above, so there is always a tree here.
    const tree = root!
    const fail = (path: (string | number)[], message: string): never => {
      // Every path a check fails on is one it read from this tree.
      const node = findNodeAtLocation(tree, path)!
      const where = node.parent?.type === 'property' ? node.parent : node
      throw new ConfigError(
        `${at(where.offset)}: ${pathText(path)}${path.length ? ': ' : ''}${message}`,
      )
    }
    if (tree.type !== 'object')
      fail([], 'The file must hold an object with "mcpServers"')
    return { config: readConfig(tree, env, fail, warnings), warnings }
  } catch (err) {
    // A ConfigError says where and why. Anything else, such as a file nested
    // deeper than the parser or reader can recurse, is still reported as an
    // error rather than crashing the gateway.
    return {
      error: `Error: ${(err as Error).message}`,
      warnings,
    }
  }
}

function readConfig(
  root: Node,
  env: Record<string, string | undefined>,
  fail: Fail,
  warnings: string[],
): Config {
  const raw = expand(getNodeValue(root), [], env, fail)
  // Defaults for every remote server's sign-in; read before the keys are
  // checked, which would set it aside as a client app's.
  const written = asWritten(raw)
  const topOAuth = ownOAuth(raw, [], warnings)
  checkKeys(raw, [], TOP_KEYS, fail, warnings)
  const gateway = readSettings(raw, [], GATEWAY_READERS, fail)
  // At the top level, `healthEndpoint` is the gateway's own, read above.
  const defaults = readSettings(raw, [], ENDPOINT_READERS, fail, [
    'healthEndpoint',
  ])
  if (!('mcpServers' in raw))
    fail([], 'Add "mcpServers" with at least one server')
  const entries = Object.entries(object(raw.mcpServers, ['mcpServers'], fail))
    .map(([name, value]) =>
      readEntry(name, value, fail, warnings, {
        oauth: topOAuth,
        jwt: defaults.jwt,
        baseUrl: defaults.baseUrl,
      }),
    )
    .filter((entry): entry is Entry => entry !== undefined)
  if (entries.length === 0)
    fail(['mcpServers'], 'There is no enabled server to serve')
  checkPaths(entries, fail)
  checkStdioOutput(entries, defaults, fail)
  checkProcesses(
    entries,
    defaults,
    (entry) => effectiveTransport(entry, defaults),
    fail,
  )
  return {
    gateway,
    defaults,
    entries,
    ...written,
    ...(topOAuth !== undefined && { oauth: topOAuth }),
  }
}

// Stdio output carries one entry, and only a remote one: a local server
// already speaks stdio.
function checkStdioOutput(
  entries: Entry[],
  defaults: EndpointOptions,
  fail: Fail,
) {
  const localOnStdio = entries.find(
    (entry) =>
      isLocal(entry) && effectiveTransport(entry, defaults) === 'stdio',
  )
  if (localOnStdio)
    fail(
      ['mcpServers', localOnStdio.name],
      'A local server already speaks stdio. Serve it with "outputTransport": "sse", "ws" or "streamableHttp"',
    )
  const onStdio = entries.filter(
    (entry) => effectiveTransport(entry, defaults) === 'stdio',
  )
  if (onStdio.length > 1)
    fail(
      ['mcpServers', onStdio[1].name],
      `${entryText(onStdio[0].name)} and ${entryText(onStdio[1].name)} would both use stdio output, which carries one entry. Combine them under one entry's "mcpServers", or set "outputTransport" on one`,
    )
}

// An entry that runs one server of its own, rather than reaching a remote one
// or combining several.
const isLocal = (entry: Entry) =>
  !('members' in entry.server) && entry.server.source.kind !== 'url'

function readEntry(
  name: string,
  value: unknown,
  fail: Fail,
  warnings: string[],
  top: Inherited,
): Entry | undefined {
  const path = ['mcpServers', name]
  const raw = object(value, path, fail)
  // A remote server's sign-in; on any other entry it stays a client app's
  // setting, set aside with a warning.
  const remote = 'url' in raw && !('mcpServers' in raw)
  const written = remote ? asWritten(raw) : {}
  const own = remote ? ownOAuth(raw, path, warnings) : undefined
  checkKeys(raw, path, ENTRY_KEYS, fail, warnings)
  if (!isEnabled(raw, path, fail)) return undefined
  const options = readSettings(raw, path, ENDPOINT_READERS, fail)
  const inherited = {
    oauth: top.oauth,
    jwt: options.jwt ?? top.jwt,
    baseUrl: options.baseUrl ?? top.baseUrl,
  }
  const urlPath =
    'path' in raw
      ? routePath(raw.path, [...path, 'path'], fail)
      : defaultPath(name, path, fail)
  const server =
    'mcpServers' in raw
      ? readCombined(raw, path, fail, warnings, inherited)
      : readServer(raw, path, fail, false)
  const oauth = remote ? mergeOAuth(top.oauth, own, ['oauth']) : undefined
  checkSharing(oauth, inherited, own ? [...path, 'oauth'] : ['oauth'], fail)
  return {
    name,
    path: urlPath,
    ...options,
    server,
    ...(oauth && { oauth }),
    ...written,
  }
}

/** What an entry, and a combined one's servers, take from above them. */
interface Inherited {
  /** The top level's `oauth`: defaults for every remote server. */
  oauth: OAuthBlock | false | undefined
  /** The `jwt` clients of the entry are checked by, its own or the top's. */
  jwt?: JwtSettings
  /** The URL people reach the entry at, its own or the top's. */
  baseUrl?: string
}

// Where a login that comes back to this machine is set: a user's comes
// back to the connect page instead.
const LOOPBACK_SETTINGS = [
  'callbackPort',
  'callbackHost',
  'callbackListen',
  'redirectUrl',
] as const

/**
 * B5: `jwt` lets in everyone its issuers sign in. A remote server's `oauth`
 * would then reach it as one account for all of them, which must be asked
 * for, never a default no later version could change; or as each user's
 * own (`user`), through the gateway's connect page.
 *
 * Only an entry with `jwt` can be one no file that loads today has: what
 * can't work there fails the load. Anywhere else, as for every `oauth`
 * problem, the entry's login fails with it, when one starts.
 */
export function checkSharing(
  oauth: OAuthBlock | undefined,
  { jwt, baseUrl }: Pick<Inherited, 'jwt' | 'baseUrl'>,
  where: (string | number)[],
  fail: Fail,
) {
  if (!oauth) return
  const { settings } = oauth
  if (jwt && settings.tokenSharing === undefined)
    fail(
      where,
      '"jwt" lets in everyone its issuer signs in, and this "oauth" would reach the remote server as one account for all of them. If that is meant, set "tokenSharing": "shared" here; for each user\'s own account, "user"',
    )
  if (settings.tokenSharing !== 'user') {
    if (settings.loginMethod === 'hosted')
      oauth.problems.push(
        `${pathText(where)}: "loginMethod": "hosted" (the connect page) signs in each user, with "tokenSharing": "user"; for one account, use "browser", "print" or "device"`,
      )
    return
  }
  if (!jwt) {
    oauth.problems.push(
      `${pathText(where)}: "tokenSharing": "user" reaches the server as each user "jwt" lets in, and this server has no "jwt": set it, or use "tokenSharing": "shared"`,
    )
    return
  }
  if (settings.grant === 'client_credentials')
    fail(
      where,
      '"grant": "client_credentials" makes the gateway\'s client its own account, which no user signs in to. With "tokenSharing": "user", each user signs in with theirs: leave "grant" out',
    )
  const loopback = LOOPBACK_SETTINGS.find((key) => key in settings)
  if (loopback)
    fail(
      where,
      `"${loopback}" is for a login that comes back to this machine. With "tokenSharing": "user", each user's comes back to the connect page, at "baseUrl"`,
    )
  if (
    settings.loginMethod !== undefined &&
    settings.loginMethod !== 'auto' &&
    settings.loginMethod !== 'hosted'
  )
    fail(
      where,
      `"loginMethod": "${settings.loginMethod}" signs in one account. With "tokenSharing": "user", each user signs in through the connect page ("hosted")`,
    )
  const problem = connectBase(baseUrl)
  if (problem) fail(where, problem)
}

/**
 * Why `baseUrl` can't be the connect page's, if it can't: its links and
 * its sign-ins' return address are under it, and its cookie and the codes
 * it is sent must not cross a network in the clear.
 */
function connectBase(baseUrl: string | undefined) {
  if (baseUrl === undefined)
    return '"tokenSharing": "user" sends each user a link to the gateway\'s connect page, which needs the URL people reach the gateway at: set "baseUrl" (such as "https://mcp.example.com")'
  let url: URL | undefined
  try {
    url = new URL(baseUrl)
  } catch {
    // Said below.
  }
  if (
    !url ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && isLoopback(url.hostname))
    )
  )
    return `"baseUrl" must be an https URL (http only on this machine) for the connect page of "tokenSharing": "user": its sign-ins and cookie must not cross a network in the clear. It is ${baseUrl}`
  if (url.username || url.password || url.search || url.hash)
    return `"baseUrl" must have no user name, password, query or fragment for the connect page of "tokenSharing": "user". It is ${baseUrl}`
  return undefined
}

// An `oauth` as the file wrote it, if it wrote one: what `--printConfig`
// shows, rather than what it means with the top level's merged in.
const asWritten = (raw: Record<string, unknown>) =>
  raw.oauth === undefined ? {} : { oauthAsWritten: raw.oauth }

// A remote server's own `oauth`, read and taken out before its keys are
// checked, which would set it aside as a client app's.
function ownOAuth(
  raw: Record<string, unknown>,
  path: (string | number)[],
  warnings: string[],
) {
  if (!('oauth' in raw)) return undefined
  const value = raw.oauth
  delete raw.oauth
  // A shared file can hold another client's credentials. Only an explicit
  // opt-in or a gateway setting may start sign-in on an optional tool's 401.
  const own = readOAuth(value, [...path, 'oauth'], warnings)
  if (!own || value === true) return own
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return undefined
  return Object.keys(value).length === 0 ||
    Object.keys(own.settings).length ||
    own.problems.length
    ? own
    : undefined
}

// An entry's own "mcpServers", combined on its URL.
function readCombined(
  raw: Record<string, unknown>,
  path: (string | number)[],
  fail: Fail,
  warnings: string[],
  inherited: Inherited,
): { members: InnerServer[] } {
  const extra = RUN_KEYS.filter((key) => key in raw)
  if (extra.length > 0)
    fail(
      [...path, extra[0]],
      `An entry with its own "mcpServers" combines them; "${extra[0]}" belongs on one of those servers`,
    )
  const members = Object.entries(
    object(raw.mcpServers, [...path, 'mcpServers'], fail),
  )
    .map(([memberName, member]) =>
      readInner(
        memberName,
        member,
        [...path, 'mcpServers'],
        fail,
        warnings,
        inherited,
      ),
    )
    .filter((member): member is InnerServer => member !== undefined)
  if (members.length === 0)
    fail([...path, 'mcpServers'], 'There is no enabled server to combine')
  // Two servers combined here can't both give a tool the same new name.
  // There is at least one server, so not a `for` loop with a zero-iteration
  // case.
  const named = new Map<string, string>()
  members.forEach((member) => {
    for (const [own, name] of Object.entries(member.toolNames ?? {})) {
      const other = named.get(name)
      if (other !== undefined)
        fail(
          [...path, 'mcpServers', member.name, 'toolNames', own],
          `"${other}" already gives a tool the name "${name}"; two tools can't share a name`,
        )
      named.set(name, member.name)
    }
  })
  return { members }
}

function readInner(
  name: string,
  value: unknown,
  parent: (string | number)[],
  fail: Fail,
  warnings: string[],
  inherited: Inherited,
): InnerServer | undefined {
  const path = [...parent, name]
  const entry = pathText(parent.slice(0, -1))
  const raw = object(value, path, fail)
  const remote = 'url' in raw
  const written = remote ? asWritten(raw) : {}
  const own = remote ? ownOAuth(raw, path, warnings) : undefined
  if ('mcpServers' in raw)
    fail(
      [...path, 'mcpServers'],
      'Combining goes one level deep only; a combined server cannot combine others',
    )
  const urlSetting = Object.keys(raw).find((key) => URL_ONLY_KEYS.has(key))
  if (urlSetting !== undefined)
    fail(
      [...path, urlSetting],
      `"${urlSetting}" is a setting for the URL. Put it on ${entry} instead`,
    )
  if ('path' in raw)
    fail(
      [...path, 'path'],
      `A combined server is served at ${entry}'s URL; "path" belongs there`,
    )
  checkKeys(raw, path, INNER_KEYS, fail, warnings)
  if (!isEnabled(raw, path, fail)) return undefined
  const oauth = remote ? mergeOAuth(inherited.oauth, own, ['oauth']) : undefined
  checkSharing(oauth, inherited, own ? [...path, 'oauth'] : ['oauth'], fail)
  return {
    name,
    ...readServer(raw, path, fail, true),
    ...(oauth && { oauth }),
    ...written,
  }
}

/** The output transport an entry ends up with: its own, the file's, the CLI's. */
export function effectiveTransport(
  entry: Entry,
  defaults: EndpointOptions,
): Transport {
  const set = entry.outputTransport ?? defaults.outputTransport
  if (set) return set
  // As on the command line: a remote server is bridged to stdio, and a local
  // one is served over SSE.
  const servers =
    'members' in entry.server ? entry.server.members : [entry.server]
  return servers.every((server) => server.source.kind === 'url')
    ? 'stdio'
    : 'sse'
}
