import { createPrivateKey, randomUUID, type KeyObject } from 'node:crypto'
import type { AuthServer } from './oauthDiscovery.js'
import {
  oauthUrl,
  postForm,
  printable,
  type OAuthRequestOptions,
  type OAuthResponse,
} from './oauthHttp.js'

/** How this gateway proves who it is to an authorization server. */
export interface OAuthClientInfo {
  clientId: string
  clientSecret?: string
  /** The key `private_key_jwt` signs its assertions with. */
  privateKey?: ClientKey
  /** RFC 7591 names. Chosen by `authMethod()` when not given. */
  authMethod?: AuthMethod
}

export type AuthMethod =
  'none' | 'client_secret_basic' | 'client_secret_post' | 'private_key_jwt'

/** A client's private key, and how it signs. */
export interface ClientKey {
  key: KeyObject
  /** The JWS algorithm: the JWK's own, else the one its type signs with. */
  alg: string
  /** The JWK's key id, sent so a server holding several keys finds it. */
  kid?: string
}

/** A client's private key that cannot be used. */
export class ClientKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ClientKeyError'
  }
}

// The algorithm each kind of key signs with, as servers expect it: an EC
// key's kind is its curve.
const SIGNS_WITH: Record<string, string> = {
  rsa: 'RS256',
  'rsa-pss': 'PS256',
  prime256v1: 'ES256',
  secp384r1: 'ES384',
  secp521r1: 'ES512',
  ed25519: 'EdDSA',
}
// The algorithms a JWK may name, by the kind of key that can make them: an
// EC key only its own curve's (RFC 7518 §3.4). A JWK is never an RSA-PSS
// key: Node reads every RSA one as `rsa`.
const ALGORITHMS: Record<string, string[]> = {
  rsa: ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512'],
  prime256v1: ['ES256'],
  secp384r1: ['ES384'],
  secp521r1: ['ES512'],
  ed25519: ['EdDSA', 'Ed25519'],
}
// RFC 7518 §3.3: an RSA key signs with 2048 bits or more.
const RSA_BITS = 2048

/**
 * A client's private key, from PEM (PKCS #8, PKCS #1 or SEC 1) or a JWK.
 * What is wrong with it is said without any of it, naming the setting it
 * came from (`what`).
 */
export function clientKey(text: string, what = 'clientPrivateKey'): ClientKey {
  const trimmed = text.trim()
  let key: KeyObject
  let jwk: { alg?: unknown; kid?: unknown } | undefined
  try {
    if (trimmed.startsWith('{')) {
      jwk = JSON.parse(trimmed) as { alg?: unknown; kid?: unknown }
      key = createPrivateKey({ key: jwk as never, format: 'jwk' })
    } else key = createPrivateKey(trimmed)
  } catch {
    throw new ClientKeyError(
      `${what} is not a private key (PEM, or a JWK with its private part)`,
    )
  }
  const type = String(key.asymmetricKeyType)
  // Node gives every EC key its curve.
  const kind =
    type === 'ec' ? String(key.asymmetricKeyDetails!.namedCurve) : type
  const own = SIGNS_WITH[kind]
  if (!own)
    throw new ClientKeyError(
      `${what} is a ${kind} key, which private_key_jwt cannot sign with here: use RSA, EC P-256/384/521 or Ed25519`,
    )
  // Node gives every RSA key its size.
  const bits = key.asymmetricKeyDetails!.modulusLength
  if (bits !== undefined && bits < RSA_BITS)
    throw new ClientKeyError(
      `${what} is a ${bits}-bit RSA key; signing needs ${RSA_BITS} bits or more`,
    )
  const named = typeof jwk?.alg === 'string' ? jwk.alg : undefined
  if (named !== undefined && !ALGORITHMS[kind].includes(named))
    throw new ClientKeyError(
      `${what} names the algorithm ${named}, which a ${kind} key cannot sign with`,
    )
  return {
    key,
    alg: named ?? own,
    ...(typeof jwk?.kid === 'string' && { kid: jwk.kid }),
  }
}

// How long an assertion is good for, in seconds: short, with room for a
// server whose clock runs a little apart.
const ASSERTION_LIFETIME = 300

/**
 * The client assertion (RFC 7523 §2.2) a `private_key_jwt` client proves
 * itself with: about itself, for this server alone, once. Its audience is
 * the server's issuer identifier, as its sole value: RFC 10070 (which
 * updates RFC 7523) requires it, and servers must refuse the token endpoint
 * URL. The looser audiences RFC 7523 allowed let an assertion made for one
 * server be replayed at another (the audience-injection attack found in
 * 2025). Servers with no metadata are known by their token endpoint, which
 * is then the issuer.
 */
export async function clientAssertion(
  client: OAuthClientInfo,
  server: AuthServer,
) {
  const { key, alg, kid } = client.privateKey!
  const { SignJWT } = await import('jose')
  try {
    return await new SignJWT({})
      .setProtectedHeader({ alg, ...(kid !== undefined && { kid }) })
      .setIssuer(client.clientId)
      .setSubject(client.clientId)
      .setAudience(server.issuer)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${ASSERTION_LIFETIME}s`)
      .sign(key)
  } catch (error) {
    // The key, as configured, cannot sign: no request can mend that.
    throw new ClientKeyError(
      `The client's private key cannot sign with ${alg}: ${(error as Error).message}`,
    )
  }
}

/** Tokens as an authorization server granted them. */
export interface TokenSet {
  accessToken: string
  /** Only Bearer is used (DPoP-bound tokens need a key this does not keep). */
  tokenType: 'Bearer'
  refreshToken?: string
  /** ms since the epoch; undefined if the server did not say (GitHub, Entra do). */
  refreshTokenExpiresAt?: number
  /** Space-separated, as granted; undefined if the server did not say. */
  scope?: string
  /** ms since the epoch; undefined if the server did not say. */
  expiresAt?: number
  /**
   * An OpenID Connect ID token, when the server sent one: read only to
   * learn who signed in (the connect page), and never kept with a grant.
   */
  idToken?: string
}

/**
 * What a failed token request means for the grant:
 * - `invalid_grant`: the code or refresh token is no good; log in again.
 * - `invalid_client`: this client is not (or no longer) known there.
 * - `rejected`: the request was refused for another reason; retrying the
 *   same request will not help.
 * - `transient`: the server said it could not answer now (an OAuth error
 *   saying so, or 429); the refresh token was not used, so keep it and try
 *   again later.
 * - `unknown`: the request may have reached the server and been acted on
 *   (an answer lost, one that cannot be read, or a bare 5xx, which a proxy
 *   in front can send after the server acted): the refresh token may be
 *   spent.
 * - `pending`, `slowDown`, `expired`, `denied`: a device login's progress.
 */
export type TokenFailure =
  | 'invalidGrant'
  | 'invalidClient'
  | 'rejected'
  | 'transient'
  | 'unknown'
  | 'pending'
  | 'slowDown'
  | 'expired'
  | 'denied'

export class OAuthTokenError extends Error {
  /** The HTTP status the server answered with, if it answered. */
  readonly status?: number

  constructor(
    readonly failure: TokenFailure,
    message: string,
    /** The server's own `error` code, as sent, if it sent one. */
    readonly serverError?: string,
    options?: ErrorOptions & { status?: number },
  ) {
    super(message, options)
    this.name = 'OAuthTokenError'
    this.status = options?.status
  }

  /**
   * When asking is tried again, in ms since the epoch: set where a failure
   * for now paused refreshing a grant.
   */
  retryAt?: number
}

const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer'

// The longest lifetime taken at its word: beyond it, a number is a mistake.
const LONGEST = 10 * 365 * 24 * 3600
// The longest a device code is waited on, in seconds (RFC 8628 suggests
// minutes).
const LONGEST_DEVICE = 24 * 3600

/** The client authentication to use with this server. */
export function authMethod(
  client: OAuthClientInfo,
  server: AuthServer,
): AuthMethod {
  if (client.authMethod) return client.authMethod
  if (client.privateKey) return 'private_key_jwt'
  if (!client.clientSecret) return 'none'
  // RFC 8414: client_secret_basic is the default when the server lists none.
  const listed = server.authMethods ?? ['client_secret_basic']
  return listed.includes('client_secret_basic') ||
    !listed.includes('client_secret_post')
    ? 'client_secret_basic'
    : 'client_secret_post'
}

/** Exchanges a grant at the token endpoint for tokens. */
export async function requestTokens(
  server: AuthServer,
  client: OAuthClientInfo,
  grant: Record<string, string | undefined>,
  options: OAuthRequestOptions = {},
): Promise<TokenSet> {
  const answer = await post(
    server,
    server.tokenEndpoint,
    'token endpoint',
    client,
    grant,
    options,
  )
  return tokenSet(answer)
}

/** A device login started (RFC 8628). */
export interface DeviceLogin {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
  /** ms since the epoch. */
  expiresAt: number
  /** Seconds between polls. */
  interval: number
}

export async function startDeviceLogin(
  server: AuthServer,
  client: OAuthClientInfo,
  request: Record<string, string | undefined>,
  options: OAuthRequestOptions = {},
): Promise<DeviceLogin> {
  if (!server.deviceAuthorizationEndpoint)
    throw new OAuthTokenError(
      'rejected',
      `The authorization server ${server.issuer} does not offer device login`,
    )
  const answer = await post(
    server,
    server.deviceAuthorizationEndpoint,
    'device authorization endpoint',
    client,
    request,
    options,
  )
  const body = answer.body ?? {}
  failIfError(answer, 'device login')
  const text = (field: string) =>
    typeof body[field] === 'string' && body[field] !== ''
      ? (body[field] as string)
      : undefined
  const deviceCode = text('device_code')
  const userCode = text('user_code')
  // `verification_url` is Google's spelling.
  const verificationUri = text('verification_uri') ?? text('verification_url')
  if (!deviceCode || !userCode || !verificationUri)
    throw new OAuthTokenError(
      'rejected',
      `The device login answer from ${server.issuer} is missing device_code, user_code or verification_uri`,
    )
  // Both are shown to the user, in a terminal or by a program that opens
  // the page: a code that could rewrite the terminal, or a page that is no
  // web address, is not shown.
  if (printable(userCode) !== userCode)
    throw new OAuthTokenError(
      'rejected',
      `The device login answer from ${server.issuer} has a user_code with control characters`,
    )
  let page: URL
  try {
    page = oauthUrl(verificationUri, 'verification_uri', answer.url)
  } catch (error) {
    throw new OAuthTokenError('rejected', (error as Error).message)
  }
  const complete = text('verification_uri_complete')
  let completePage: string | undefined
  try {
    completePage =
      complete &&
      oauthUrl(complete, 'verification_uri_complete', answer.url).href
  } catch {
    // Only a shortcut: the page and the code are enough.
  }
  const expiresIn = Math.min(seconds(body.expires_in) ?? 600, LONGEST_DEVICE)
  return {
    deviceCode,
    userCode,
    verificationUri: page.href,
    verificationUriComplete: completePage,
    expiresAt: Date.now() + expiresIn * 1000,
    interval: seconds(body.interval) ?? 5,
  }
}

/** Revokes a token where the server offers it (RFC 7009); never throws. */
export async function revokeToken(
  server: AuthServer,
  client: OAuthClientInfo,
  token: string,
  hint: 'access_token' | 'refresh_token',
  options: OAuthRequestOptions = {},
) {
  if (!server.revocationEndpoint) return false
  try {
    const answer = await post(
      server,
      server.revocationEndpoint,
      'revocation endpoint',
      client,
      { token, token_type_hint: hint },
      options,
    )
    return answer.status === 200
  } catch {
    return false
  }
}

async function post(
  server: AuthServer,
  endpoint: URL,
  what: string,
  client: OAuthClientInfo,
  fields: Record<string, string | undefined>,
  options: OAuthRequestOptions,
): Promise<OAuthResponse> {
  const form = new URLSearchParams()
  for (const [name, value] of Object.entries(fields))
    if (value !== undefined) form.set(name, value)
  const headers: Record<string, string> = {}
  const method = authMethod(client, server)
  if (method === 'client_secret_basic') {
    const user = encodeURIComponent(client.clientId)
    const password = encodeURIComponent(client.clientSecret ?? '')
    headers.authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`
  } else {
    form.set('client_id', client.clientId)
    if (method === 'client_secret_post')
      form.set('client_secret', client.clientSecret ?? '')
    if (method === 'private_key_jwt') {
      form.set('client_assertion_type', ASSERTION_TYPE)
      form.set('client_assertion', await clientAssertion(client, server))
    }
  }
  try {
    return await postForm(endpoint, what, form, headers, options)
  } catch (error) {
    // Refused before anything was sent: nothing was used up.
    const code = String(
      (error as { cause?: { cause?: { code?: unknown } } }).cause?.cause
        ?.code ?? '',
    )
    const unsent = [
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ENETUNREACH',
      'EHOSTUNREACH',
    ].includes(code)
    throw new OAuthTokenError(
      unsent ? 'transient' : 'unknown',
      (error as Error).message,
      undefined,
      { cause: error },
    )
  }
}

// The tokens in a token endpoint's answer, or the failure it describes.
function tokenSet(answer: OAuthResponse): TokenSet {
  failIfError(answer, 'token request')
  const body = answer.body
  if (
    !body ||
    typeof body.access_token !== 'string' ||
    body.access_token === ''
  )
    // The server answered, perhaps after acting on the request, with
    // nothing usable: whether a refresh token was spent is unknown.
    throw new OAuthTokenError(
      'unknown',
      `The token endpoint at ${answer.url.origin} answered ${answer.status} without an access token`,
    )
  const type = typeof body.token_type === 'string' ? body.token_type : 'Bearer'
  if (type.toLowerCase() !== 'bearer')
    throw new OAuthTokenError(
      'rejected',
      `The token endpoint at ${answer.url.origin} granted a ${printable(type)} token; only Bearer tokens are supported`,
    )
  const lifetime = seconds(body.expires_in)
  const refreshLifetime = seconds(body.refresh_token_expires_in)
  return {
    accessToken: body.access_token,
    tokenType: 'Bearer',
    refreshToken:
      typeof body.refresh_token === 'string' && body.refresh_token !== ''
        ? body.refresh_token
        : undefined,
    // GitHub separates scopes with commas.
    scope:
      typeof body.scope === 'string'
        ? body.scope
            .split(/[\s,]+/)
            .filter(Boolean)
            .join(' ')
        : undefined,
    expiresAt: from(lifetime),
    refreshTokenExpiresAt: from(refreshLifetime),
    ...(typeof body.id_token === 'string' &&
      body.id_token !== '' && { idToken: body.id_token }),
  }
}

// Throws the failure an answer describes, if it describes one. Some servers
// (GitHub) send errors with status 200.
function failIfError(answer: OAuthResponse, what: string) {
  const body = answer.body ?? {}
  const code = typeof body.error === 'string' ? body.error : undefined
  if (code === undefined && answer.status < 300) return
  const description =
    typeof body.error_description === 'string'
      ? `: ${printable(body.error_description).slice(0, 200)}`
      : ''
  const said = code
    ? `${printable(code)}${description}`
    : `status ${answer.status}`
  const message = `The ${what} at ${answer.url.origin} was refused (${said})`
  throw new OAuthTokenError(failureOf(code, answer.status), message, code, {
    status: answer.status,
  })
}

function failureOf(code: string | undefined, status: number): TokenFailure {
  switch (code) {
    case 'invalid_grant':
    // GitHub's own names.
    case 'bad_refresh_token':
    case 'bad_verification_code':
      return 'invalidGrant'
    case 'invalid_client':
    case 'unauthorized_client':
    case 'incorrect_client_credentials':
      return 'invalidClient'
    case 'temporarily_unavailable':
    case 'server_error':
      return 'transient'
    case 'authorization_pending':
      return 'pending'
    case 'slow_down':
      return 'slowDown'
    case 'expired_token':
      return 'expired'
    case 'access_denied':
      return 'denied'
  }
  if (status === 429) return 'transient'
  // A 5xx with no OAuth error in it may come from a proxy, after the server
  // acted on the request; one with an error is the server's own word.
  if (status >= 500) return code === undefined ? 'unknown' : 'transient'
  // A 401 without a code is the client failing to authenticate.
  if (code === undefined && status === 401) return 'invalidClient'
  return 'rejected'
}

// When a lifetime in seconds from now ends, in ms since the epoch.
const from = (lifetime: number | undefined) =>
  lifetime === undefined
    ? undefined
    : Date.now() + Math.min(lifetime, LONGEST) * 1000

// A count of seconds as servers send it: a number, or digits in a string.
// Zero, negative, missing or anything else is "not said".
function seconds(value: unknown) {
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : NaN
  return Number.isFinite(number) && number > 0 ? number : undefined
}
