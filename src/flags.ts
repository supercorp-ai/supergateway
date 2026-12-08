import { cli, routePath } from './cliOptions.js'
import type { Cli } from './cli.js'
import type { SupergatewayFlags } from './api.js'

/**
 * The library's first argument, turned into the command line it stands for,
 * so it is read by the very parser and resolver the command line is.
 *
 * Checked in full first: yargs takes almost anything and reads it some way
 * (`--stateful=yes` is false, `--port=0x10` is 16, a value starting with `-`
 * is another flag), and the library's caller is owed an error instead. Each
 * value is written as one `--name=value`, which yargs never splits.
 */

type Kind = 'string' | 'number' | 'boolean' | 'array'

// yargs' own, which print and exit, and the command line's alone, which the
// library refuses by name.
const NOT_FLAGS = new Set(['help', 'version'])
export const CLI_ONLY = ['printConfig', 'checkConfig'] as const

/**
 * Every key `SupergatewayFlags` declares. A test holds it to the command
 * line's own declarations, so a flag added there and not here fails it.
 */
export const LIBRARY_FLAGS = [
  'stdio',
  'sse',
  'streamableHttp',
  'outputTransport',
  'port',
  'host',
  'baseUrl',
  'ssePath',
  'messagePath',
  'streamableHttpPath',
  'logLevel',
  'logFormat',
  'cors',
  'healthEndpoint',
  'toolPrefix',
  'tools',
  'toolName',
  'healthCheck',
  'header',
  'oauth2Bearer',
  'apiKey',
  'apiKeyFile',
  'stateful',
  'sessionTimeout',
  'protocolVersion',
  'config',
  'exitWithProcess',
  'oauth',
  'oauthClientId',
  'oauthClientSecret',
  'oauthClientSecretFile',
  'oauthClientPrivateKeyFile',
  'oauthTokenEndpointAuthMethod',
  'oauthClientMetadataUrl',
  'oauthRegistration',
  'oauthGrant',
  'oauthLoginMethod',
  'oauthScopes',
  'oauthAuthServerMetadataUrl',
  'oauthTokenUrl',
  'oauthAuthorizationUrl',
  'oauthIssuer',
  'oauthResource',
  'oauthRedirectUrl',
  'oauthCallbackPort',
  'oauthCallbackHost',
  'oauthCallbackListen',
  'oauthLoginTimeout',
  'oauthLoginWait',
  'oauthTokenSharing',
  'tokenDir',
  'noBrowser',
  'deviceCode',
  'jwtIssuer',
  'jwtAudience',
  'jwtJwksUrl',
  'jwtRequiredScopes',
  'jwtResource',
  'jwtAuthorizationServers',
  'jwtResourceName',
  'jwtResourceDocumentation',
  'jwtAlgorithms',
  'jwtClockSkew',
  'jwtPrincipalClaim',
] as const satisfies readonly (keyof SupergatewayFlags)[]

// Fails to compile while `SupergatewayFlags` has a key not listed above.
type Unlisted = Exclude<keyof SupergatewayFlags, (typeof LIBRARY_FLAGS)[number]>
export const everyFlagListed: [Unlisted] extends [never] ? true : Unlisted =
  true

// `getOptions` is public on a yargs 17 instance but missing from its types.
type Declared = {
  getOptions(): {
    key: Record<string, unknown>
    number: string[]
    boolean: string[]
    array: string[]
    choices: Record<string, string[]>
  }
}

/** Each flag the library takes, with its kind and choices, as the CLI declares it. */
export const declaredFlags = () => {
  const options = (cli([]) as unknown as Declared).getOptions()
  const kindOf = (name: string): Kind =>
    options.array.includes(name)
      ? 'array'
      : options.number.includes(name)
        ? 'number'
        : options.boolean.includes(name)
          ? 'boolean'
          : 'string'
  return new Map(
    Object.keys(options.key)
      .filter((name) => !NOT_FLAGS.has(name))
      .map((name) => [
        name,
        { kind: kindOf(name), choices: options.choices[name] },
      ]),
  )
}

const shown = (value: unknown) =>
  typeof value === 'string' ? JSON.stringify(value) : String(value)

// The flags whose values are secrets: an error about one never repeats it.
const SECRET = new Set([
  'apiKey',
  'oauth2Bearer',
  'header',
  'oauthClientSecret',
])
const received = (name: string, value: unknown) =>
  SECRET.has(name) ? '' : `, received: ${shown(value)}`

// The values of a flag given once per value: one, or a list.
const valuesOf = (value: unknown) =>
  Array.isArray(value) ? (value as unknown[]) : [value]

/**
 * The command line `flags` stands for, or why it stands for none. A flag
 * set to `undefined` is not given, as a key that is left out.
 */
export function argsOf(flags: unknown): { args: string[] } | { error: string } {
  if (typeof flags !== 'object' || flags === null || Array.isArray(flags))
    return {
      error:
        'Error: The flags must be an object of command-line flags, e.g. { stdio: "npx -y @modelcontextprotocol/server-everything" }',
    }
  const declared = declaredFlags()
  const args: string[] = []
  for (const [name, value] of Object.entries(flags)) {
    if (value === undefined) continue
    const flag = `--${name}`
    const declaration = declared.get(name)
    if (!declaration)
      return { error: `Error: Unknown flag ${flag} (see --help)` }
    const { kind, choices } = declaration
    if (kind === 'boolean') {
      if (typeof value !== 'boolean')
        return { error: `Error: ${flag} must be true or false` }
      args.push(value ? flag : `${flag}=false`)
    } else if (kind === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value))
        return {
          error: `Error: ${flag} must be a number${received(name, value)}`,
        }
      args.push(`${flag}=${value}`)
    } else if (kind === 'string') {
      if (typeof value !== 'string')
        return {
          error: `Error: ${flag} must be a string${received(name, value)}`,
        }
      if (choices && !choices.includes(value))
        return {
          error: `Error: ${flag} must be one of ${choices.map(shown).join(', ')}, received: ${shown(value)}`,
        }
      args.push(`${flag}=${value}`)
    } else if (name === 'cors' && value === true) args.push(flag)
    else {
      const values = valuesOf(value)
      const what = name === 'cors' ? 'true, a string or' : 'a string or'
      if (values.length === 0 || values.some((one) => typeof one !== 'string'))
        return {
          error: `Error: ${flag} must be ${what} a non-empty array of strings`,
        }
      if (values.includes(''))
        return { error: `Error: ${flag} can't be an empty string` }
      args.push(...values.map((one) => `${flag}=${one as string}`))
    }
  }
  return { args }
}

// The flags given once per value that yargs reads numbers in, as it does on
// the command line, with what each value becomes when read as given.
const NUMBER_READ: Record<string, (value: string) => string> = {
  cors: (value) => value,
  header: (value) => value,
  tools: (value) => value,
  healthEndpoint: routePath,
}

/**
 * Why a value would not reach the gateway as given, if one would not: the
 * command line reads `--tools 0123` as `123`, and the library can say so.
 */
export function misread(
  flags: Record<string, unknown>,
  argv: Cli,
): string | undefined {
  // Every flag in the table is checked; the first misread one is reported.
  return Object.entries(NUMBER_READ)
    .map(([name, expect]) => {
      const given = flags[name]
      if (given === undefined || given === true) return undefined
      const read = (argv[name] as unknown[]).map(String)
      const mismatch = valuesOf(given).findIndex(
        (value, index) => expect(value as string) !== read[index],
      )
      if (mismatch === -1) return undefined
      return SECRET.has(name)
        ? `Error: --${name} has a number-like value, which the command line reads as a number`
        : `Error: --${name} ${shown(valuesOf(given)[mismatch])} would be read as ${read[mismatch]}: the command line reads number-like values of this flag as numbers`
    })
    .find((error) => error !== undefined)
}
