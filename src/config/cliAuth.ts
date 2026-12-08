import type { Cli } from '../cli.js'
import { redactUrl } from '../lib/urlCredentials.js'
import type { EntryOAuth } from './cliForEntry.js'
import { checkSharing } from './configFile.js'
import type { Fail } from './configTypes.js'
import { readJwt, type JwtSettings } from './jwtSettings.js'
import { mergeOAuth, readOAuth } from './oauthSettings.js'

/**
 * The command line's `oauth` and `jwt`: `--oauth` and the field's name,
 * `--jwt` and the field's name. A file's nested settings (`authorizationParams`,
 * `jwt.oidc`) have no flag; nor has a private key, which a command line can't
 * hold, only its file.
 *
 * Read as a file's are: what is wrong with `oauth` is the login's failure
 * when one starts, never a refusal to start; what is wrong with `jwt`, a
 * security setting, stops the gateway.
 */
export const OAUTH_FLAGS = {
  oauthClientId: 'clientId',
  oauthClientSecret: 'clientSecret',
  oauthClientSecretFile: 'clientSecretFile',
  oauthClientPrivateKeyFile: 'clientPrivateKeyFile',
  oauthTokenEndpointAuthMethod: 'tokenEndpointAuthMethod',
  oauthClientMetadataUrl: 'clientMetadataUrl',
  oauthRegistration: 'registration',
  oauthGrant: 'grant',
  oauthLoginMethod: 'loginMethod',
  oauthScopes: 'scopes',
  oauthAuthServerMetadataUrl: 'authServerMetadataUrl',
  oauthTokenUrl: 'tokenUrl',
  oauthAuthorizationUrl: 'authorizationUrl',
  oauthIssuer: 'issuer',
  oauthResource: 'resource',
  oauthRedirectUrl: 'redirectUrl',
  oauthCallbackPort: 'callbackPort',
  oauthCallbackHost: 'callbackHost',
  oauthCallbackListen: 'callbackListen',
  oauthLoginTimeout: 'loginTimeout',
  oauthLoginWait: 'loginWait',
  oauthTokenSharing: 'tokenSharing',
} as const

export const JWT_FLAGS = {
  jwtIssuer: 'issuer',
  jwtAudience: 'audience',
  jwtJwksUrl: 'jwksUrl',
  jwtRequiredScopes: 'requiredScopes',
  jwtResource: 'resource',
  jwtAuthorizationServers: 'authorizationServers',
  jwtResourceName: 'resourceName',
  jwtResourceDocumentation: 'resourceDocumentation',
  jwtAlgorithms: 'algorithms',
  jwtClockSkew: 'clockSkew',
  jwtPrincipalClaim: 'principalClaim',
} as const

/**
 * The client secret from the environment, for a command line whose
 * `--oauth` has none: kept out of the process list. A config file names
 * its own, with `${VAR}`.
 */
const SECRET_ENV = {
  SUPERGATEWAY_OAUTH_CLIENT_SECRET: 'clientSecret',
  SUPERGATEWAY_OAUTH_CLIENT_SECRET_FILE: 'clientSecretFile',
} as const

// A flag that turns `--oauth` on, or off.
const isOAuthFlag = (flag: string) => flag === 'oauth' || flag in OAUTH_FLAGS

const given_ = (given: Set<string>, flags: object) =>
  Object.keys(flags).filter((flag) => given.has(flag))

/**
 * The `oauth` the command line writes, as a file would, and what it ignores.
 * `supergateway login` gives only its `--oauth` flags as `given`.
 */
export function oauthWritten(
  argv: Record<string, unknown>,
  given: Set<string>,
  env: Record<string, string | undefined>,
): {
  written?: Record<string, unknown>
  warnings: string[]
} {
  const fields = given_(given, OAUTH_FLAGS)
  if (given.has('oauth') ? argv.oauth !== true : !fields.length)
    return {
      warnings: fields.map((flag) => `Ignored --${flag}: --oauth is false`),
    }
  const written: Record<string, unknown> = {}
  for (const flag of fields) {
    const value = argv[flag]
    // A resource is a URL, so `false` can only mean "name none", as in a
    // file. A number yargs could not read is NaN, which JSON prints as null:
    // printed as "NaN", the file fails the login as the run does.
    written[OAUTH_FLAGS[flag as keyof typeof OAUTH_FLAGS]] =
      flag === 'oauthResource' && value === 'false'
        ? false
        : Number.isNaN(value)
          ? 'NaN'
          : value
  }
  // A flag for the secret, either one, leaves the environment's alone.
  if (
    !fields.includes('oauthClientSecret') &&
    !fields.includes('oauthClientSecretFile')
  )
    Object.entries(SECRET_ENV).forEach(([name, field]) => {
      if (env[name] !== undefined) written[field] = env[name]
    })
  return { written, warnings: [] }
}

/**
 * A login's problems with the flags they came from named as such:
 * `--oauthCallbackPort must be a port`, not `oauth.callbackPort`. Every
 * field the flags set has a flag of that name.
 */
export const flagProblems = (problems: string[]) =>
  problems.map((problem) =>
    problem.replace(
      /\boauth\.(\w+)/g,
      (_, field: string) => `--oauth${cap(field)}`,
    ),
  )

/** What a command line that gives the client secret is warned of. */
export const VISIBLE_SECRET =
  '--oauthClientSecret is visible to everyone on this machine in the process list: set SUPERGATEWAY_OAUTH_CLIENT_SECRET or --oauthClientSecretFile instead'

/** The `jwt` the command line writes, as a file would, if it writes one. */
export function jwtWritten(argv: Cli, given: Set<string>) {
  const fields = given_(given, JWT_FLAGS)
  if (!fields.length) return undefined
  return Object.fromEntries(
    fields.map((flag) => [
      JWT_FLAGS[flag as keyof typeof JWT_FLAGS],
      argv[flag],
    ]),
  )
}

const cap = (name: string) => name[0].toUpperCase() + name.slice(1)

/** A file's path, as the flag that set it. */
const flagAt = (path: (string | number)[]) =>
  path.length < 2
    ? `--${path[0]}`
    : `--${String(path[0])}${cap(String(path[1]))}${path.length > 2 ? `[${path[2]}]` : ''}`

class CliAuthError extends Error {}

// The server a command line signs in to is named by its URL, as
// `supergateway login <url>` names it. One that can't be read is refused
// as the gateway starts; meanwhile it is named as given.
const serverName = (url: string) => {
  try {
    return redactUrl(new URL(url))
  } catch {
    return url
  }
}

/**
 * The command line's `oauth` and `jwt`, read: what a running gateway is
 * given, and what `--printConfig` prints; or why it can't start.
 */
export function authFromCli(
  argv: Cli,
  given: Set<string>,
  env: Record<string, string | undefined>,
):
  | {
      oauth?: EntryOAuth
      oauthAsWritten?: Record<string, unknown>
      jwt?: JwtSettings
      warnings: string[]
    }
  | { error: string; warnings: string[] } {
  const { written, warnings } = oauthWritten(argv, given, env)
  const remote = argv.sse ?? argv.streamableHttp
  const fail: Fail = (path, message) => {
    throw new CliAuthError(`Error: ${flagAt(path)}: ${message}`)
  }
  try {
    const raw = jwtWritten(argv, given)
    if (raw && !given.has('jwtIssuer'))
      fail(
        ['jwt', 'issuer'],
        'Add it with the other --jwt flags: the URL of the server that issues the tokens',
      )
    const jwt = raw && readJwt(raw, ['jwt'], fail)
    if (!written) return { warnings, ...(jwt && { jwt }) }
    if (remote === undefined)
      return {
        warnings: [
          ...warnings,
          `Ignored --${[...given].find(isOAuthFlag)}: it signs in to a remote server (--sse or --streamableHttp); a local one has none to sign in to`,
        ],
        ...(jwt && { jwt }),
      }
    const block = mergeOAuth(
      undefined,
      readOAuth(written, ['oauth'], warnings),
      ['oauth'],
    )!
    block.problems = flagProblems(block.problems)
    checkSharing(
      block,
      { jwt, baseUrl: argv.baseUrl || undefined },
      ['oauth'],
      fail,
    )
    return {
      warnings,
      oauth: {
        ...block,
        server: serverName(remote),
        tokenDir: argv.tokenDir,
      },
      oauthAsWritten: written,
      ...(jwt && { jwt }),
    }
  } catch (error) {
    if (error instanceof CliAuthError) return { error: error.message, warnings }
    throw error
  }
}
