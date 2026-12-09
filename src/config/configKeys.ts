import type {
  Fail,
  GatewaySettings,
  EndpointOptions,
  ProcessOptions,
  ProcessSharing,
  Transport,
} from './configTypes.js'
import {
  integer,
  text,
  oneOf,
  strings,
  boolean,
  stringMap,
  pathText,
} from './configValues.js'
import { paths, routePath } from './configPaths.js'
import { readJwt } from './jwtSettings.js'
import { VALID_NAME } from '../lib/toolNames.js'
import type { HealthCheck } from '../lib/serverHealth.js'

// How one setting's value is read and checked.
type Reader<T> = (value: unknown, path: (string | number)[], fail: Fail) => T
type Readers<T> = { [K in keyof T]-?: Reader<T[K]> }

// Settings are read, and so checked and printed, in the order listed here.
export const GATEWAY_READERS: Readers<GatewaySettings> = {
  port: (value, path, fail) => integer(value, path, fail, 0),
  host: text,
  logLevel: (value, path, fail) =>
    oneOf(
      value,
      path,
      ['debug', 'info', 'none'],
      fail,
    ) as GatewaySettings['logLevel'],
  logFormat: (value, path, fail) =>
    oneOf(value, path, ['text', 'json'], fail) as GatewaySettings['logFormat'],
  exitWithProcess: (value, path, fail) => integer(value, path, fail, 2),
  healthEndpoint: paths,
  oauthDir: text,
}

// `apiKey` is a value saved for a later release, so it gets its own answer.
const SHARING = ['none', 'sequential', 'all']

// A whole number of at least `min`: a count, or a time in milliseconds.
const atLeast =
  (min: number) => (value: unknown, path: (string | number)[], fail: Fail) =>
    integer(value, path, fail, min)

/**
 * How a local server's processes are run. A combined server takes them too,
 * so they are read alike on an entry, a combined server and the top level.
 */
export const PROCESS_READERS: Readers<ProcessOptions> = {
  processSharing: (value, path, fail) => {
    if (value === 'apiKey')
      fail(
        path,
        '"apiKey" is reserved for a later release. Use "none", "sequential" or "all"',
      )
    return oneOf(value, path, SHARING, fail) as ProcessSharing
  },
  maxProcesses: atLeast(1),
  minProcesses: atLeast(0),
  processIdleTimeout: atLeast(1),
  processMaxRequests: atLeast(1),
  processMaxAge: atLeast(1),
  processMaxMemory: atLeast(1),
  processRestart: (value, path, fail) =>
    oneOf(value, path, ['onFailure', 'never'], fail) as 'onFailure' | 'never',
  processStartTimeout: atLeast(1),
  processStopTimeout: atLeast(0),
}

export const ENDPOINT_READERS: Readers<EndpointOptions> = {
  outputTransport: (value, path, fail) =>
    oneOf(value, path, TRANSPORTS, fail) as Transport,
  baseUrl: text,
  ssePath: routePath,
  messagePath: routePath,
  streamableHttpPath: routePath,
  cors: (value, path, fail) => {
    if (typeof value === 'boolean') return value
    return strings(value, path, fail, 'true, false, or a list of origins')
  },
  healthEndpoint: paths,
  healthCheck: (value, path, fail) =>
    oneOf(value, path, ['gateway', 'server'], fail) as HealthCheck,
  toolPrefix: text,
  // An empty list is a real choice: none of the server's tools.
  tools: (value, path, fail) =>
    strings(value, path, fail, 'a list of tool names'),
  toolNames,
  // An empty list would lock nothing, as an empty --apiKey or key file would.
  apiKey: (value, path, fail) => {
    if (typeof value === 'string') return [text(value, path, fail)]
    const keys = strings(value, path, fail, 'a key or a list of keys')
    if (keys.length === 0)
      fail(
        path,
        'An empty list accepts no key, so the server would be open to anyone. Give at least one key, or leave "apiKey" out. To serve one server without a key, set "apiKey" on the servers that need one instead of at the top level',
      )
    return keys
  },
  apiKeyFile: text,
  jwt: readJwt,
  stateful: boolean,
  sessionTimeout: (value, path, fail) => integer(value, path, fail, 1),
  protocolVersion: text,
  headers: stringMap,
  oauth2Bearer: text,
  maxSessions: atLeast(1),
  maxQueuedRequests: atLeast(0),
  queueTimeout: atLeast(1),
  requestTimeout: atLeast(1),
  ...PROCESS_READERS,
}

// `toolNames`: each of the server's tools to rename, by its own name, and
// the name clients see. A new name is a valid tool name, and no two tools
// get the same one.
function toolNames(value: unknown, path: (string | number)[], fail: Fail) {
  const names = stringMap(value, path, fail)
  const given = new Map<string, string>()
  for (const [own, name] of Object.entries(names)) {
    if (!VALID_NAME.test(name))
      fail(
        [...path, own],
        'A tool name is 1 to 128 letters, digits, "_", "-" and "."',
      )
    const other = given.get(name)
    if (other !== undefined)
      fail(
        [...path, own],
        `"${other}" is already renamed "${name}"; two tools can't share a name`,
      )
    given.set(name, own)
  }
  return names
}

// The keys a file may set are the ones there is a reader for.
const GATEWAY_KEYS = Object.keys(GATEWAY_READERS)
const ENDPOINT_KEYS = Object.keys(ENDPOINT_READERS)
const SOURCE_KEYS = [
  'command',
  'args',
  'stdio',
  'url',
  'type',
  'transportType',
] as const
// The keys that say what a server runs, and how.
export const RUN_KEYS = [...SOURCE_KEYS, 'env', 'cwd']
const SERVER_KEYS = [...RUN_KEYS, 'disabled', 'enabled']

// Keys other clients keep in the same file, for themselves: approval prompts,
// their own timeouts, trust and visibility. They mean nothing to a gateway.
const CLIENT_ONLY_KEYS = new Set([
  'autoApprove',
  'alwaysAllow',
  'timeout',
  'trust',
  'alwaysLoad',
  'disabledTools',
  'includeTools',
  'excludeTools',
  'envFile',
  'headersHelper',
  'oauth',
  'description',
  'globalShortcut',
])

export const TOP_KEYS = new Set<string>([
  '$schema',
  'mcpServers',
  ...GATEWAY_KEYS,
  ...ENDPOINT_KEYS,
])
export const ENTRY_KEYS = new Set<string>([
  ...SERVER_KEYS,
  ...ENDPOINT_KEYS,
  'path',
  'mcpServers',
])
// A combined server has what is about the server itself: how to reach a
// remote one, and which of its tools are seen, under which names.
export const PROCESS_KEYS = Object.keys(
  PROCESS_READERS,
) as (keyof ProcessOptions)[]
export const INNER_KEYS = new Set<string>([
  ...SERVER_KEYS,
  ...PROCESS_KEYS,
  'headers',
  'oauth2Bearer',
  'toolPrefix',
  'tools',
  'toolNames',
])
// Settings for the URL an entry is served at, which a combined server, served
// at its entry's URL, can't have.
export const URL_ONLY_KEYS = new Set<string>(
  ENDPOINT_KEYS.filter((key) => !INNER_KEYS.has(key)),
)

const TRANSPORTS: readonly string[] = ['stdio', 'sse', 'ws', 'streamableHttp']
export const URL_TYPES: Record<string, 'sse' | 'streamableHttp'> = {
  sse: 'sse',
  http: 'streamableHttp',
  'streamable-http': 'streamableHttp',
  streamableHttp: 'streamableHttp',
  streamable_http: 'streamableHttp',
}

// The settings `readers` knows that `raw` holds, less those in `skip`.
export function readSettings<T>(
  raw: Record<string, unknown>,
  path: (string | number)[],
  readers: Readers<T>,
  fail: Fail,
  skip: string[] = [],
): T {
  const settings: Record<string, unknown> = {}
  // Never empty, so not a `for` loop with a zero-iteration case.
  Object.entries<Reader<unknown>>(readers).forEach(([key, read]) => {
    if (!(key in raw) || skip.includes(key)) return
    settings[key] = read(raw[key], [...path, key], fail)
  })
  return settings as T
}

export function checkKeys(
  raw: Record<string, unknown>,
  path: (string | number)[],
  allowed: Set<string>,
  fail: Fail,
  warnings: string[],
) {
  for (const key of Object.keys(raw)) {
    if (allowed.has(key)) continue
    if (CLIENT_ONLY_KEYS.has(key)) {
      warnings.push(
        `Ignored ${pathText([...path, key])}: it is a setting for the client app, not the gateway`,
      )
      delete raw[key]
      continue
    }
    const hint = closest(key, allowed)
    fail(
      [...path, key],
      `Unknown key "${key}".${hint ? ` Did you mean "${hint}"?` : ''}`,
    )
  }
}

/** The allowed key nearest to `key`, if it is plausibly a typo of it. */
function closest(key: string, allowed: Set<string>) {
  let best: string | undefined
  let bestDistance = Infinity
  allowed.forEach((candidate) => {
    const distance = editDistance(key.toLowerCase(), candidate.toLowerCase())
    if (distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  })
  return bestDistance <= Math.max(2, Math.floor(key.length / 4))
    ? best
    : undefined
}

function editDistance(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0]
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const current = row[j]
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        previous + (a[i - 1] === b[j - 1] ? 0 : 1),
      )
      previous = current
    }
  }
  return row[b.length]
}
