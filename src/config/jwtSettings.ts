import type { Fail } from './configTypes.js'
import { isLoopback } from '../lib/loopbackHost.js'

/**
 * `jwt`: the access tokens a listening server accepts, beside or instead of
 * `apiKey`. A request passes if either check passes. It is an endpoint
 * setting, as `apiKey` is: a top-level one is every entry's, and an entry's
 * own replaces it.
 *
 * The gateway is then an OAuth protected resource (RFC 9728): it serves its
 * metadata, answers 401 with where to sign in, and checks each token's
 * signature against the issuer's published keys, its issuer, audience,
 * lifetime and scopes. It never issues tokens, and never passes one on.
 *
 * Unlike `oauth`, which other clients' files carry, no file that loads
 * today has `jwt` (an unknown key fails a load), so a `jwt` that is wrong
 * fails the load: a security setting that can't be honoured must never
 * start a server open.
 */
export interface JwtSettings {
  /** The issuer (`iss`) tokens must come from: one, or a list. */
  issuer: string | string[]
  /**
   * Who tokens must be for (`aud`): one of these. `resource` unless set,
   * never the address a request arrived at.
   */
  audience?: string | string[]
  /** The issuer's keys, if not where its metadata says. One issuer only. */
  jwksUrl?: string
  /**
   * Scopes every token must carry: space-separated, or a list. Any keeps
   * out every OpenID Connect ID token, which carries no scopes.
   */
  requiredScopes?: string | string[]
  /**
   * The URL clients reach this server at. `baseUrl` and the server's path
   * unless set; required behind a proxy that changes the path.
   */
  resource?: string
  /** The authorization servers clients are sent to: the issuers unless set. */
  authorizationServers?: string | string[]
  /** A name for the server, for people (`resource_name`). */
  resourceName?: string
  /** Where people can read about using it (`resource_documentation`). */
  resourceDocumentation?: string
  /** The signing algorithms accepted. Every asymmetric one unless set. */
  algorithms?: string[]
  /** ms a token's times may be off by, for clocks that differ: 60000. */
  clockSkew?: number
  /**
   * How the gateway itself signs users in at the issuer (OpenID Connect),
   * when a remote server's `oauth` has `tokenSharing: "user"`: its connect
   * page asks each user to prove they are the one the link is for. Without
   * it, the gateway registers itself with the issuer (RFC 7591), where the
   * issuer lets it.
   *
   * The ID token must name the user as their access tokens do: by `sub`,
   * unless `principalClaim` says otherwise.
   */
  oidc?: OidcSettings
  /**
   * The claim that names a user, instead of `sub`: one name for access and
   * ID tokens alike, or one for each. A token without it, as a non-empty
   * string, is refused. Where an issuer names one person differently to
   * different apps, users' access tokens and the connect page's ID token
   * would never match:
   * - Microsoft Entra: `sub` is pairwise, one for each app; `oid` is the
   *   user's, in both (the ID token's needs the `profile` scope, which the
   *   connect page then asks for): `"oid"`;
   * - Okta: an access token's `sub` is the user's login name, and `uid`
   *   their id, which is an ID token's `sub`:
   *   `{"accessToken": "uid", "idToken": "sub"}`.
   *
   * Users' ids follow it: set once, before users sign in, as changing it
   * makes everyone sign in to their servers again.
   *
   * Name a claim the user can't change: `sub` (the default), Entra's `oid`
   * or Okta's `uid` are stable. A claim users can edit themselves (Entra's
   * `email`, which a user can set to any address) lets one user become
   * another, by setting it to theirs.
   *
   * A name is printable ASCII, without spaces or dots (a top-level claim).
   */
  principalClaim?: string | PrincipalClaims
}

/** The claim that names a user in each kind of token. */
export interface PrincipalClaims {
  accessToken: string
  idToken: string
}

/** The gateway's own client at the issuer, registered in advance. */
export interface OidcSettings {
  clientId: string
  /** For a confidential client; or `clientSecretFile`, read when used. */
  clientSecret?: string
  clientSecretFile?: string
}

/** Every asymmetric JWS algorithm: what is accepted unless `algorithms` says. */
export const ASYMMETRIC = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
  'Ed25519',
]

/** The default `clockSkew`: a minute, as most verifiers allow. */
export const CLOCK_SKEW = 60000
/** The most `clockSkew` may be: past it, an expired token is hardly one. */
export const MAX_CLOCK_SKEW = 300000

type Path = (string | number)[]

// Fields that would mean something not done yet: refused, so that adding
// them later changes nothing that worked.
const RESERVED: Record<string, string> = {
  introspectionUrl: 'checking opaque tokens by introspection',
  introspectionClientId: 'checking opaque tokens by introspection',
  introspectionClientSecret: 'checking opaque tokens by introspection',
  introspectionClientSecretFile: 'checking opaque tokens by introspection',
}

// What other gateways and libraries call these fields.
const HINTS: Record<string, string> = {
  issuers: 'issuer',
  iss: 'issuer',
  audiences: 'audience',
  aud: 'audience',
  jwksUri: 'jwksUrl',
  jwks_uri: 'jwksUrl',
  jwks: 'jwksUrl',
  scopes: 'requiredScopes',
  requiredScope: 'requiredScopes',
  required_scopes: 'requiredScopes',
  authorizationServer: 'authorizationServers',
  authorization_servers: 'authorizationServers',
  resource_name: 'resourceName',
  resource_documentation: 'resourceDocumentation',
  algs: 'algorithms',
  supportedAlgorithms: 'algorithms',
  clockTolerance: 'clockSkew',
  leeway: 'clockSkew',
  oauth: 'oidc',
  client: 'oidc',
  userClaim: 'principalClaim',
  subjectClaim: 'principalClaim',
  claim: 'principalClaim',
  clientId: 'oidc.clientId',
  client_id: 'oidc.clientId',
}

// What other gateways call the fields of `oidc`.
const OIDC_HINTS: Record<string, string> = {
  client_id: 'clientId',
  client_secret: 'clientSecret',
  secret: 'clientSecret',
  clientSecretPath: 'clientSecretFile',
}

const FIELDS = [
  'issuer',
  'audience',
  'jwksUrl',
  'requiredScopes',
  'resource',
  'authorizationServers',
  'resourceName',
  'resourceDocumentation',
  'algorithms',
  'clockSkew',
  'oidc',
  'principalClaim',
]

/**
 * Reads a `jwt` value, failing the load on anything wrong with it: unknown
 * and reserved fields too, since a field set aside could be one meant to
 * narrow who gets in.
 */
export function readJwt(value: unknown, path: Path, fail: Fail): JwtSettings {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail(
      path,
      value === false
        ? 'There is no "jwt": false. To serve one server without it, set "jwt" on the servers that need it instead of at the top level'
        : 'Expected an object with "issuer"',
    )
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw)) {
    if (FIELDS.includes(key)) continue
    if (key in RESERVED)
      fail(
        [...path, key],
        `"${key}" (${RESERVED[key]}) is not supported in this version`,
      )
    fail(
      [...path, key],
      `Unknown key "${key}".${key in HINTS ? ` Did you mean "${HINTS[key]}"?` : ''}`,
    )
  }
  if (!('issuer' in raw))
    fail(path, 'Add "issuer": the URL of the server that issues the tokens')
  const at = (key: string) => [...path, key]
  const issuers = listOf(raw.issuer, at('issuer'), fail, issuerUrl)
  if ('jwksUrl' in raw) {
    if (issuers.length > 1)
      fail(
        at('jwksUrl'),
        'One "jwksUrl" can\'t hold the keys of several issuers. Leave it out: each issuer\'s metadata says where its keys are',
      )
    fetchedUrl(raw.jwksUrl, at('jwksUrl'), fail)
  }
  if ('audience' in raw) listOf(raw.audience, at('audience'), fail, nonEmpty)
  if ('requiredScopes' in raw)
    listOf(raw.requiredScopes, at('requiredScopes'), fail, scope)
  if ('resource' in raw) resourceUrl(raw.resource, at('resource'), fail)
  if ('authorizationServers' in raw)
    listOf(
      raw.authorizationServers,
      at('authorizationServers'),
      fail,
      fetchedUrl,
    )
  if ('resourceName' in raw)
    nonEmpty(raw.resourceName, at('resourceName'), fail)
  if ('resourceDocumentation' in raw)
    webUrl(raw.resourceDocumentation, at('resourceDocumentation'), fail, true)
  if ('algorithms' in raw) algorithms(raw.algorithms, at('algorithms'), fail)
  if ('oidc' in raw) oidcClient(raw.oidc, issuers.length, at('oidc'), fail)
  if ('principalClaim' in raw)
    principalClaim(raw.principalClaim, at('principalClaim'), fail)
  if ('clockSkew' in raw) {
    const skew = raw.clockSkew
    if (
      typeof skew !== 'number' ||
      !Number.isInteger(skew) ||
      skew < 0 ||
      skew > MAX_CLOCK_SKEW
    )
      fail(
        at('clockSkew'),
        `Expected a whole number of ms from 0 to ${MAX_CLOCK_SKEW}`,
      )
  }
  // As written: printed back, the file is what it was.
  return raw as unknown as JwtSettings
}

type Check = (value: unknown, path: Path, fail: Fail) => unknown

// The gateway's client at the issuer: one issuer only, as one client is
// registered with one.
function oidcClient(value: unknown, issuers: number, path: Path, fail: Fail) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail(path, 'Expected an object with "clientId"')
  if (issuers > 1)
    fail(
      path,
      'One client can\'t be registered with several issuers. Leave "oidc" out: the gateway registers itself with each issuer that lets it',
    )
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw))
    if (!['clientId', 'clientSecret', 'clientSecretFile'].includes(key))
      fail(
        [...path, key],
        `Unknown key "${key}".${key in OIDC_HINTS ? ` Did you mean "${OIDC_HINTS[key]}"?` : ''}`,
      )
  if (!('clientId' in raw))
    fail(
      path,
      'Add "clientId": the client the issuer registered the gateway as',
    )
  nonEmpty(raw.clientId, [...path, 'clientId'], fail)
  if ('clientSecret' in raw)
    nonEmpty(raw.clientSecret, [...path, 'clientSecret'], fail)
  if ('clientSecretFile' in raw)
    nonEmpty(raw.clientSecretFile, [...path, 'clientSecretFile'], fail)
  if ('clientSecret' in raw && 'clientSecretFile' in raw)
    fail(path, 'Set "clientSecret" or "clientSecretFile", not both')
}

// A claim name, or one for each kind of token.
function principalClaim(value: unknown, path: Path, fail: Fail) {
  if (typeof value === 'string') return claimName(value, path, fail)
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    fail(
      path,
      'Expected a claim name, or {"accessToken": claim, "idToken": claim}',
    )
  const raw = value as Record<string, unknown>
  for (const key of Object.keys(raw))
    if (key !== 'accessToken' && key !== 'idToken')
      fail([...path, key], `Unknown key "${key}"`)
  for (const key of ['accessToken', 'idToken']) {
    if (!(key in raw)) fail(path, `Add "${key}": the claim that names a user`)
    claimName(raw[key], [...path, key], fail)
  }
}

// A top-level claim's name: printable ASCII with no space or dot, so that
// it is safe wherever it is said (a refusal's challenge header, a log).
function claimName(value: unknown, path: Path, fail: Fail) {
  const name = nonEmpty(value, path, fail)
  if (!/^[!-\-/-~]+$/.test(name))
    fail(
      path,
      'Expected the name of a top-level claim, such as "oid": printable ASCII, without spaces or dots',
    )
}

// One value or a non-empty list of them, each checked where it is.
function listOf(value: unknown, path: Path, fail: Fail, check: Check) {
  if (!Array.isArray(value)) {
    check(value, path, fail)
    return [value]
  }
  if (value.length === 0) fail(path, 'Expected a value or a non-empty list')
  value.forEach((one, i) => check(one, [...path, i], fail))
  return value
}

function nonEmpty(value: unknown, path: Path, fail: Fail): string {
  if (typeof value !== 'string' || value.trim() === '')
    fail(path, 'Expected a non-empty string')
  return value as string
}

// A scope (RFC 6749 §3.3: printable, no `"` or `\`); several, separated by
// single spaces, in a string given alone.
function scope(value: unknown, path: Path, fail: Fail) {
  const raw = nonEmpty(value, path, fail)
  const several = typeof path[path.length - 1] !== 'number'
  if (!(several ? /^[!#-[\]-~]+( [!#-[\]-~]+)*$/ : /^[!#-[\]-~]+$/).test(raw))
    fail(
      path,
      several
        ? 'Expected scopes separated by single spaces, each of printable characters other than " and \\'
        : 'A scope is printable characters other than space, " and \\; give each scope as its own string',
    )
}

// An http(s) URL with no user name, password or control character, nor a
// fragment unless it is a page for people.
function webUrl(value: unknown, path: Path, fail: Fail, page = false): URL {
  const raw = nonEmpty(value, path, fail)
  if (/[\u0000-\u001f\u007f]/.test(raw))
    fail(path, 'A URL here has no control characters')
  let url: URL | undefined
  try {
    url = new URL(raw)
  } catch {
    // Reported below.
  }
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:'))
    fail(path, `"${raw}" is not an http(s) URL`)
  if (url!.username || url!.password)
    fail(path, 'A URL here must not carry a user name or password')
  if (url!.hash && !page) fail(path, 'A URL here must not have a fragment')
  return url!
}

// What the gateway, or its clients, fetch: https, or http on this machine
// only, as for every request OAuth makes (oauthHttp.ts).
function fetchedUrl(value: unknown, path: Path, fail: Fail): URL {
  const url = webUrl(value, path, fail)
  if (url.protocol === 'http:' && !isLoopback(url.hostname))
    fail(path, `Must use https (http only on this machine): ${url.href}`)
  return url
}

// An issuer: a URL with no query (RFC 8414 §2). An object, an issuer with
// keys and audiences of its own, is kept for later.
function issuerUrl(value: unknown, path: Path, fail: Fail) {
  if (value !== null && typeof value === 'object')
    fail(
      path,
      'An issuer with its own keys, audience or algorithms is not supported in this version; give issuers as URLs, which share the other settings',
    )
  if (fetchedUrl(value, path, fail).search) fail(path, 'An issuer has no query')
}

function resourceUrl(value: unknown, path: Path, fail: Fail) {
  if (webUrl(value, path, fail).search)
    fail(
      path,
      'A resource has no query: give the URL clients connect to without one',
    )
}

function algorithms(value: unknown, path: Path, fail: Fail) {
  if (!Array.isArray(value) || value.length === 0)
    fail(path, 'Expected a non-empty list of algorithms, such as ["RS256"]')
  ;(value as unknown[]).forEach((one, i) => {
    if (typeof one === 'string' && ASYMMETRIC.includes(one)) return
    const where = [...path, i]
    if (one === 'none' || (typeof one === 'string' && /^HS/i.test(one)))
      fail(
        where,
        `"${one}" is refused: tokens are checked only against the issuer's published public keys, so ${one === 'none' ? 'an unsigned token' : 'one signed with a shared secret'} is never accepted`,
      )
    fail(
      where,
      `Expected one of ${ASYMMETRIC.map((name) => `"${name}"`).join(', ')}`,
    )
  })
}
