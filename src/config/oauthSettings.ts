import { pathText } from './configValues.js'

/**
 * An entry's `oauth` block, as read: how the gateway signs in to the remote
 * server for it. Claude Code's fields mean what they mean there; the rest are
 * ours. Every field is optional: `"oauth": {}` (or `true`) signs in with what
 * the server's metadata says.
 */
export interface OAuthSettings {
  clientId?: string
  clientSecret?: string
  clientSecretFile?: string
  tokenEndpointAuthMethod?:
    'none' | 'client_secret_basic' | 'client_secret_post'
  clientMetadataUrl?: string
  registration?: 'auto' | 'cimd' | 'dcr'
  grant?: 'authorization_code'
  /**
   * How the user signs in: `auto` (a browser where one opens, the address
   * printed either way), `browser`, `paste` or `device`; or `hosted`, the
   * gateway's connect page, which a server that signs in each user
   * (`tokenSharing: "user"`) always uses.
   */
  loginMethod?: 'auto' | 'browser' | 'paste' | 'device' | 'hosted'
  scopes?: string | string[]
  authServerMetadataUrl?: string
  issuer?: string | string[]
  resource?: string | false
  authorizationParams?: Record<string, string>
  redirectUrl?: string
  callbackPort?: number
  /** The host in the default redirect URI: `localhost` unless set. */
  callbackHost?: string
  /** The address the callback listens on, if not the redirect's host. */
  callbackListen?: string
  /** ms a login waits for the user before it gives up. */
  loginTimeout?: number
  /** ms a request waits for a login before it is answered without one. */
  loginWait?: number
  /**
   * Whose account the server is reached as, when `jwt` lets in several
   * users: one for them all (`shared`), or each user's own (`user`), which
   * each signs in to through the gateway's connect page.
   */
  tokenSharing?: 'shared' | 'user'
}

/** What was read, and what was wrong with it. */
export interface OAuthBlock {
  settings: OAuthSettings
  /**
   * Why a login for this entry cannot start. Never a load failure: a file
   * that loads today keeps loading, and an entry whose server never asks
   * for a login never meets them.
   */
  problems: string[]
}

type Path = (string | number)[]

// Fields that would mean something we do not do yet. Refused when a login
// starts, so that adding them later changes nothing that worked.
const RESERVED: Record<string, string> = {
  xaa: 'enterprise-managed authorization',
  enterpriseManaged: 'enterprise-managed authorization',
  account: 'several accounts at one server',
  bearerTokenType: 'sending an ID token',
  registrationToken: 'initial access tokens for registration',
  registrationTokenFile: 'initial access tokens for registration',
  appendOfflineAccess: 'leaving offline_access out',
  dpop: 'DPoP',
  tokenExchange: 'token exchange',
  audience: 'token exchange (for an Auth0 audience, use authorizationParams)',
  clientPrivateKey: 'private_key_jwt',
  clientPrivateKeyFile: 'private_key_jwt',
  tokenUrl: 'servers without metadata',
  authorizationUrl: 'servers without metadata',
}

// What other clients call our fields.
const HINTS: Record<string, string> = {
  scope: 'scopes',
  client_id: 'clientId',
  CLIENT_ID: 'clientId',
  oauthClientId: 'clientId',
  client_secret: 'clientSecret',
  redirectUri: 'redirectUrl',
  redirect_uri: 'redirectUrl',
  authorizationServer: 'issuer',
  omitResource: '"resource": false',
  mode: 'loginMethod',
  timeout: 'loginTimeout',
}

// Fields of one registration, which a shared default cannot hold.
export const PER_REGISTRATION = [
  'clientId',
  'clientSecret',
  'clientSecretFile',
  'callbackPort',
  'redirectUrl',
]

const RESERVED_PARAMS = new Set([
  'response_type',
  'response_mode',
  'client_id',
  'redirect_uri',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
  'resource',
  'request',
  'request_uri',
])

/**
 * Reads an `oauth` value. Unknown fields are warned about (with the name
 * meant, where another client's is recognised); everything else wrong is a
 * problem for the login, never a load failure.
 */
export function readOAuth(
  value: unknown,
  path: Path,
  warnings: string[],
): OAuthBlock | false {
  if (value === false) return false
  if (value === true) return { settings: {}, problems: [] }
  const problems: string[] = []
  const settings: Record<string, unknown> = {}
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return {
      settings: {},
      problems: [`${pathText(path)} must be true, false or an object`],
    }
  const at = (key: string) => pathText([...path, key])
  const problem = (key: string, wanted: string) =>
    problems.push(`${at(key)} must be ${wanted}`)
  for (const [key, raw] of Object.entries(value)) {
    const read = READERS[key]
    if (read) {
      const got = read(raw)
      if (got === undefined) problem(key, WANTED[key])
      else settings[key] = got
    } else if (key in RESERVED)
      problems.push(
        `${at(key)} (${RESERVED[key]}) is not supported in this version`,
      )
    else
      warnings.push(
        `Ignored ${at(key)}: it is not a supergateway setting${
          key in HINTS ? `. Did you mean ${HINTS[key]}?` : ''
        }`,
      )
  }
  const s = settings as OAuthSettings
  for (const name of Object.keys(s.authorizationParams ?? {}))
    if (RESERVED_PARAMS.has(name))
      problems.push(
        `${at('authorizationParams')} cannot set ${name}; supergateway sets it`,
      )
  if (s.clientSecret !== undefined && s.clientSecretFile !== undefined)
    problems.push(`Set ${at('clientSecret')} or clientSecretFile, not both`)
  if (
    (s.clientSecret !== undefined || s.clientSecretFile !== undefined) &&
    s.clientMetadataUrl !== undefined
  )
    problems.push(
      `${at('clientMetadataUrl')} names a public client, which has no secret`,
    )
  return { settings: s, problems }
}

/**
 * An entry's settings over the top level's defaults, key by key. A default
 * cannot hold one registration's fields.
 */
export function mergeOAuth(
  top: OAuthBlock | false | undefined,
  entry: OAuthBlock | false | undefined,
  topPath: Path,
): OAuthBlock | undefined {
  if (entry === false || (entry === undefined && !top)) return undefined
  const defaults = top || { settings: {}, problems: [] }
  const misplaced = PER_REGISTRATION.filter(
    (key) => key in defaults.settings,
  ).map(
    (key) =>
      `${pathText([...topPath, key])} is one server's: set it on the entry`,
  )
  const own = entry || { settings: {}, problems: [] }
  return {
    settings: { ...defaults.settings, ...own.settings },
    problems: [...defaults.problems, ...misplaced, ...own.problems],
  }
}

type Read = (value: unknown) => unknown

const isText = (value: unknown): value is string =>
  typeof value === 'string' && value !== ''
const textValue: Read = (value) => (isText(value) ? value : undefined)
const oneOf =
  (...allowed: string[]): Read =>
  (value) =>
    typeof value === 'string' && allowed.includes(value) ? value : undefined
const url =
  (https: boolean): Read =>
  (value) => {
    if (!isText(value)) return undefined
    try {
      const parsed = new URL(value)
      if (https && parsed.protocol !== 'https:') return undefined
      return parsed.protocol === 'https:' || parsed.protocol === 'http:'
        ? value
        : undefined
    } catch {
      return undefined
    }
  }
const textOrList: Read = (value) =>
  isText(value) ||
  (Array.isArray(value) && value.length > 0 && value.every(isText))
    ? value
    : undefined
const ms: Read = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined

const READERS: Record<string, Read> = {
  clientId: textValue,
  clientSecret: textValue,
  clientSecretFile: textValue,
  tokenEndpointAuthMethod: oneOf(
    'none',
    'client_secret_basic',
    'client_secret_post',
  ),
  clientMetadataUrl: (value) => {
    const got = url(true)(value)
    return got && new URL(got as string).pathname !== '/' ? got : undefined
  },
  registration: oneOf('auto', 'cimd', 'dcr'),
  grant: oneOf('authorization_code'),
  loginMethod: oneOf('auto', 'browser', 'paste', 'device', 'hosted'),
  scopes: (value) => (value === '' ? value : textOrList(value)),
  authServerMetadataUrl: url(false),
  issuer: textOrList,
  resource: (value) => (value === false ? value : textValue(value)),
  authorizationParams: (value) =>
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.values(value).every((one) => typeof one === 'string')
      ? value
      : undefined,
  redirectUrl: url(false),
  callbackPort: (value) =>
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 65535
      ? value
      : undefined,
  callbackHost: textValue,
  callbackListen: textValue,
  loginTimeout: ms,
  loginWait: ms,
  tokenSharing: oneOf('shared', 'user'),
}

/**
 * The settings that hold no secret: `--printConfig` shows these as written,
 * and redacts any other field (`clientSecret`, or one this version does not
 * know, which may be a secret).
 */
export const PLAIN_SETTINGS = new Set(
  Object.keys(READERS).filter((key) => key !== 'clientSecret'),
)

const WANTED: Record<string, string> = {
  clientId: 'a string',
  clientSecret: 'a string',
  clientSecretFile: 'a file path',
  tokenEndpointAuthMethod:
    'one of "none", "client_secret_basic", "client_secret_post"',
  clientMetadataUrl: 'an https URL with a path',
  registration: 'one of "auto", "cimd", "dcr"',
  grant:
    '"authorization_code" (for a device login, set "loginMethod": "device")',
  loginMethod: 'one of "auto", "browser", "paste", "device", "hosted"',
  scopes: 'a string or a list of strings',
  authServerMetadataUrl: 'an http(s) URL',
  issuer: 'a string or a list of strings',
  resource: 'a string, or false to name none',
  authorizationParams: 'an object of strings',
  redirectUrl: 'an http(s) URL',
  callbackPort: 'a port, 0 to 65535',
  callbackHost: 'a host name',
  callbackListen: 'an address',
  loginTimeout: 'a positive number of ms',
  loginWait: 'a positive number of ms',
  tokenSharing: 'one of "shared", "user"',
}
