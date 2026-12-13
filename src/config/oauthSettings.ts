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
  /**
   * The client's private key, PEM or a JWK, for `private_key_jwt`
   * (RFC 7523): the token endpoint is sent an assertion signed with it.
   */
  clientPrivateKey?: string
  clientPrivateKeyFile?: string
  tokenEndpointAuthMethod?:
    'none' | 'client_secret_basic' | 'client_secret_post' | 'private_key_jwt'
  /**
   * The client's metadata document (CIMD): its URL is the client_id. Where
   * each user signs in (`tokenSharing: "user"`) at an https `baseUrl`, the
   * gateway serves its own, at `<baseUrl>/.supergateway/client.json`, and
   * signs users in as it unless this, `clientId` or `registration: "dcr"`
   * is set.
   */
  clientMetadataUrl?: string
  /**
   * How a client is had without `clientId`: `auto` (a metadata document
   * where the authorization server takes one, else registered, RFC 7591),
   * `cimd` or `dcr`.
   */
  registration?: 'auto' | 'cimd' | 'dcr'
  /**
   * `authorization_code`: a user signs in. `client_credentials`: the client
   * is its own account, and gets tokens with no one signing in; it needs
   * `issuer` or `tokenUrl`, `clientId`, and a secret or a private key.
   */
  grant?: 'authorization_code' | 'client_credentials'
  /**
   * How the user signs in: `auto` (a browser where one opens, the address
   * printed either way), `browser`, `print` (open nothing: the address is
   * printed, and the callback listens), `paste` (as `print`, and the
   * address the browser ends at is read from the terminal: `supergateway
   * login` only) or `device`; or `hosted`, the
   * gateway's connect page, which a server that signs in each user
   * (`tokenSharing: "user"`) always uses.
   */
  loginMethod?: 'auto' | 'browser' | 'print' | 'paste' | 'device' | 'hosted'
  scopes?: string | string[]
  authServerMetadataUrl?: string
  /**
   * For a server without metadata (GitHub apps, Slack): its token endpoint,
   * and its authorization endpoint for a user's login. Nothing is looked up
   * about the authorization server then; `issuer`, if set, names it.
   */
  tokenUrl?: string
  authorizationUrl?: string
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
  'clientPrivateKey',
  'clientPrivateKeyFile',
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

// The blocks read from a config file's entries, as against the top level
// (which can't hold a secret) and the command line (which can't name an
// issuer): a file that gives a client secret or key names where it goes.
const entryBlocks = new WeakSet<OAuthBlock>()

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
    if (Object.hasOwn(READERS, key)) {
      const got = READERS[key](raw)
      if (got === undefined) problem(key, WANTED[key])
      else settings[key] = got
    } else if (Object.hasOwn(RESERVED, key))
      problems.push(
        `${at(key)} (${RESERVED[key]}) is not supported in this version`,
      )
    else
      warnings.push(
        `Ignored ${at(key)}: it is not a supergateway setting${
          Object.hasOwn(HINTS, key) ? `. Did you mean ${HINTS[key]}?` : ''
        }`,
      )
  }
  const s = settings as OAuthSettings
  for (const name of Object.keys(s.authorizationParams ?? {}))
    if (RESERVED_PARAMS.has(name))
      problems.push(
        `${at('authorizationParams')} cannot set ${name}; supergateway sets it`,
      )
  const block = { settings: s, problems }
  // A file's entry is under "mcpServers"; the top level and the command
  // line read `oauth` itself.
  if (path.length > 1) entryBlocks.add(block)
  return block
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
  const settings = { ...defaults.settings, ...own.settings }
  return {
    settings,
    problems: [
      ...defaults.problems,
      ...misplaced,
      ...own.problems,
      ...conflicts(settings, entryBlocks.has(own)),
    ],
  }
}

/**
 * What the settings ask for together that cannot be done, once the top
 * level's and the entry's are one: a login for the entry reports it.
 * `inFile`: they are a config file entry's, which names the server its
 * secret or key goes to. The command line can't; its login checks the
 * server against the one signed in to before instead (UpstreamAuth).
 */
export function conflicts(s: OAuthSettings, inFile = false): string[] {
  const problems: string[] = []
  const secret =
    s.clientSecret !== undefined || s.clientSecretFile !== undefined
  const key =
    s.clientPrivateKey !== undefined || s.clientPrivateKeyFile !== undefined
  if (s.clientSecret !== undefined && s.clientSecretFile !== undefined)
    problems.push('Set clientSecret or clientSecretFile, not both')
  if (s.clientPrivateKey !== undefined && s.clientPrivateKeyFile !== undefined)
    problems.push('Set clientPrivateKey or clientPrivateKeyFile, not both')
  if (key && secret)
    problems.push('Set a client secret or a private key, not both')
  if (key && s.clientId === undefined)
    problems.push(
      'clientPrivateKey is the key of a client registered in advance: set clientId too',
    )
  if (
    key &&
    s.tokenEndpointAuthMethod !== undefined &&
    s.tokenEndpointAuthMethod !== 'private_key_jwt'
  )
    problems.push(
      `A private key authenticates with "tokenEndpointAuthMethod": "private_key_jwt", not "${s.tokenEndpointAuthMethod}"`,
    )
  if (!key && s.tokenEndpointAuthMethod === 'private_key_jwt')
    problems.push(
      '"tokenEndpointAuthMethod": "private_key_jwt" needs clientPrivateKey or clientPrivateKeyFile',
    )
  // A metadata document names a public client (CIMD has no secrets),
  // whichever level each was set at. Only if it is the one used: a client
  // registered in advance (clientId) comes first, so a default document at
  // the top level leaves an entry's own confidential client alone.
  if (
    (key || secret) &&
    s.clientMetadataUrl !== undefined &&
    s.clientId === undefined
  )
    problems.push(
      'clientMetadataUrl names a public client, which has no secret or key',
    )
  if ((key || secret) && s.registration === 'cimd')
    problems.push(
      '"registration": "cimd" signs in as a public client, which has no secret or key',
    )
  if (s.authorizationUrl !== undefined && s.tokenUrl === undefined)
    problems.push('authorizationUrl needs tokenUrl too')
  if (s.tokenUrl !== undefined && s.authServerMetadataUrl !== undefined)
    problems.push(
      'Set tokenUrl or authServerMetadataUrl, not both: tokenUrl is for a server without metadata',
    )
  if (s.tokenUrl !== undefined && [s.issuer ?? []].flat().length > 1)
    problems.push('With tokenUrl, issuer names the one server: give one')
  // Unpinned, a secret or key would go to whatever server the resource
  // names. A client that is its own account says so below.
  if (
    inFile &&
    (key || secret) &&
    s.issuer === undefined &&
    s.tokenUrl === undefined &&
    s.grant !== 'client_credentials'
  )
    problems.push(
      'A client secret or private key needs issuer or tokenUrl, so it goes only to the server meant',
    )
  if (s.grant === 'client_credentials') {
    // Unpinned, the secret would go to whatever server the resource names.
    if (s.issuer === undefined && s.tokenUrl === undefined)
      problems.push(
        '"grant": "client_credentials" needs issuer or tokenUrl, so its credentials go only to the server meant',
      )
    if (s.clientId === undefined || !(secret || key))
      problems.push(
        '"grant": "client_credentials" needs clientId, and clientSecret or clientPrivateKey',
      )
    if (s.loginMethod !== undefined)
      problems.push(
        '"grant": "client_credentials" has no one to sign in: leave loginMethod out',
      )
  }
  return problems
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
  clientPrivateKey: textValue,
  clientPrivateKeyFile: textValue,
  tokenEndpointAuthMethod: oneOf(
    'none',
    'client_secret_basic',
    'client_secret_post',
    'private_key_jwt',
  ),
  clientMetadataUrl: (value) => {
    const got = url(true)(value)
    return got && new URL(got as string).pathname !== '/' ? got : undefined
  },
  registration: oneOf('auto', 'cimd', 'dcr'),
  grant: oneOf('authorization_code', 'client_credentials'),
  loginMethod: oneOf('auto', 'browser', 'print', 'paste', 'device', 'hosted'),
  scopes: (value) => (value === '' ? value : textOrList(value)),
  authServerMetadataUrl: url(false),
  tokenUrl: url(false),
  authorizationUrl: url(false),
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
 * and redacts any other field (`clientSecret`, `clientPrivateKey`, or one
 * this version does not know, which may be a secret).
 */
export const PLAIN_SETTINGS = new Set(
  Object.keys(READERS).filter(
    (key) => key !== 'clientSecret' && key !== 'clientPrivateKey',
  ),
)

// Keep even a mistyped flag value (for example an invalid login method)
// so that the printed file gives the same diagnostic. A nested object or
// list from a client app is only safe to show in a shape we recognize.
export function plainOAuthValue(key: string, value: unknown) {
  if (!PLAIN_SETTINGS.has(key)) return false
  if (typeof value !== 'object') return true
  return READERS[key](value) !== undefined
}

const WANTED: Record<string, string> = {
  clientId: 'a string',
  clientSecret: 'a string',
  clientSecretFile: 'a file path',
  clientPrivateKey: 'a PEM or JWK private key',
  clientPrivateKeyFile: 'a file path',
  tokenEndpointAuthMethod:
    'one of "none", "client_secret_basic", "client_secret_post", "private_key_jwt"',
  clientMetadataUrl: 'an https URL with a path',
  registration: 'one of "auto", "cimd", "dcr"',
  grant:
    'one of "authorization_code", "client_credentials" (for a device login, set "loginMethod": "device")',
  loginMethod: 'one of "auto", "browser", "print", "paste", "device", "hosted"',
  scopes: 'a string or a list of strings',
  authServerMetadataUrl: 'an http(s) URL',
  tokenUrl: 'an http(s) URL',
  authorizationUrl: 'an http(s) URL',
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
