import {
  getJson,
  OAuthBusyError,
  OAuthHttpError,
  OAuthRedirectError,
  oauthUrl,
  printable,
  type OAuthRequestOptions,
} from './oauthHttp.js'

/** An authorization server, as its metadata describes it. */
export interface AuthServer {
  issuer: string
  authorizationEndpoint?: URL
  tokenEndpoint: URL
  registrationEndpoint?: URL
  deviceAuthorizationEndpoint?: URL
  revocationEndpoint?: URL
  /**
   * Its signing keys (JWKS), which tokens it issues are checked against: as
   * the metadata says it, unchecked. Only a `jwt` server's check uses it,
   * and checks it then, so that one never used can't break signing in.
   */
  jwksUri?: unknown
  codeChallengeMethods: string[]
  scopesSupported?: string[]
  authMethods?: string[]
  /** It sends `iss` back with the code (RFC 9207). */
  sendsIssuer: boolean
  /** It accepts a URL as a client id (Client ID Metadata Documents). */
  acceptsClientUrl: boolean
  /**
   * Configured by its endpoints with no issuer: known by its token
   * endpoint, which an `iss` it sends back will not match.
   */
  issuerFromTokenUrl?: true
  /**
   * Found by guessing, for a server from before resource metadata
   * (MCP 2025-03-26): its own origin's /authorize, /token and /register.
   */
  guessed: boolean
}

export interface Discovered {
  /**
   * Which resource this is, whatever is sent: the one its metadata names,
   * else the server's URL without query or fragment. What a grant is kept
   * under, so leaving the resource out of requests, or naming another, does
   * not move it.
   */
  resourceId: string
  /** The resource to name in requests (RFC 8707), unless left out. */
  resource?: string
  /** The scopes the resource lists, if it says. */
  scopesSupported?: string[]
  /** The authorization servers the resource lists, if it has metadata. */
  listed?: string[]
  authServer: AuthServer
}

export interface DiscoveryOptions {
  /** `resource_metadata` from the server's 401, if it sent one. */
  resourceMetadataUrl?: string
  /** The metadata document to use instead of looking (Claude Code's key). */
  authServerMetadataUrl?: string
  /** The only issuer to use, or the ones that may be. */
  issuer?: string | string[]
  /** The resource to name instead of the one found; false: name none. */
  resource?: string | false
  /**
   * The authorization server's endpoints, for one without metadata: then
   * none is looked for, and the server is `issuer` if one is configured,
   * else its token endpoint.
   */
  endpoints?: { tokenUrl: string; authorizationUrl?: string }
  request?: OAuthRequestOptions
  /**
   * Told the resource the server's metadata names, once it is read: what a
   * grant is kept under, known even if finding its authorization server
   * then fails.
   */
  onResource?: (resource: string) => void
}

/** What was found cannot be used: wrong, missing or unsafe. */
export class OAuthDiscoveryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'OAuthDiscoveryError'
  }
}

/**
 * How to sign in to the MCP server at `server`, as the MCP authorization
 * spec (2025-06-18 on) has clients find out: the resource's metadata
 * (RFC 9728) names authorization servers, and each describes itself
 * (RFC 8414, or OpenID Connect discovery).
 */
export async function discover(
  server: URL,
  options: DiscoveryOptions = {},
): Promise<Discovered> {
  const prm = await resourceMetadata(server, options)
  if (prm) options.onResource?.(prm.resource)
  const resource =
    options.resource === false
      ? undefined
      : (options.resource ?? prm?.resource ?? withoutFragment(server))
  const resourceId = prm?.resource ?? withoutQuery(server)
  const pins =
    options.issuer === undefined ? undefined : [options.issuer].flat()
  if (options.endpoints)
    return {
      resourceId,
      resource,
      scopesSupported: prm?.scopes,
      listed: prm?.servers,
      authServer: explicit(options.endpoints, pins?.[0]),
    }
  if (options.authServerMetadataUrl) {
    const url = oauthUrl(options.authServerMetadataUrl, 'authServerMetadataUrl')
    const found = await getJson(
      url,
      'authorization server metadata',
      options.request,
    )
    if (found.status !== 200 || !found.body)
      throw new OAuthDiscoveryError(
        `No authorization server metadata at ${url.href} (it answered ${found.status})`,
      )
    const authServer = describe(
      found.body,
      printable(String(found.body.issuer)),
      url,
    )
    if (pins && !pins.some((pin) => sameIssuer(authServer.issuer, pin)))
      throw mismatch('issuer', pins.join(' or '), authServer.issuer, url)
    return {
      resourceId,
      resource,
      scopesSupported: prm?.scopes,
      listed: prm?.servers,
      authServer,
    }
  }
  if (!prm && pins) {
    // Nothing names a server, so the one configured is the one: its own
    // metadata, never the resource's origin or a guessed /token, where a
    // client's secret would go to whoever serves the resource.
    const authServer = await firstUsable(
      pins,
      server,
      options.request,
      (problems) =>
        `${withoutQuery(server)} has no resource metadata, and the issuer configured has no usable metadata either (${problems}): set its tokenUrl (and authorizationUrl) instead`,
    )
    return { resourceId, resource, authServer }
  }
  if (!prm) {
    // A server from before resource metadata: its own origin is its
    // authorization server.
    const issuer = server.origin
    const found = await authServerMetadata(issuer, server, options.request)
    const authServer = found ?? guessed(server)
    return { resourceId, resource, authServer }
  }
  const listed = pins
    ? prm.servers.filter((one) => pins.some((pin) => sameIssuer(one, pin)))
    : prm.servers
  if (pins && listed.length === 0)
    throw new OAuthDiscoveryError(
      `The resource ${prm.resource} does not name the issuer ${pins.join(' or ')} that is configured; it names ${prm.servers.join(', ')}`,
    )
  const authServer = await firstUsable(
    listed,
    prm.url,
    options.request,
    (problems) =>
      `No usable authorization server for ${prm.resource}. ${problems}`,
  )
  return {
    resourceId,
    resource,
    scopesSupported: prm.scopes,
    listed: prm.servers,
    authServer,
  }
}

// The first of `issuers` whose metadata can be used. If none can: the one
// that could not answer now, if any (so try later), else why each could not.
async function firstUsable(
  issuers: string[],
  from: URL,
  request: OAuthRequestOptions | undefined,
  none: (problems: string) => string,
) {
  const problems: string[] = []
  let later: OAuthHttpError | undefined
  const authServer = await firstFound(issuers, async (issuer) => {
    try {
      const found = await authServerMetadata(issuer, from, request)
      if (!found) problems.push(`${issuer}: no metadata found`)
      return found
    } catch (error) {
      // Down, or busy, for now: try later, not "mend the configuration".
      if (
        error instanceof OAuthBusyError ||
        (error instanceof OAuthHttpError && error.unreachable)
      )
        later = error
      problems.push(`${issuer}: ${(error as Error).message}`)
      return undefined
    }
  })
  if (authServer) return authServer
  throw later ?? new OAuthDiscoveryError(none(problems.join('; ')))
}

interface ResourceMetadata {
  url: URL
  resource: string
  servers: string[]
  scopes?: string[]
}

// The resource's metadata: where its 401 said, or else at the path-inserted
// well-known URL, then at the root. Undefined if there is none.
async function resourceMetadata(
  server: URL,
  options: DiscoveryOptions,
): Promise<ResourceMetadata | undefined> {
  const path = server.pathname.replace(/\/$/, '')
  const candidates: URL[] = options.resourceMetadataUrl
    ? [oauthUrl(options.resourceMetadataUrl, 'resource_metadata URL', server)]
    : [
        ...(path
          ? [new URL(`/.well-known/oauth-protected-resource${path}`, server)]
          : []),
        new URL('/.well-known/oauth-protected-resource', server),
      ]
  const look = async (url: URL) => {
    const answer = await getJson(url, 'resource metadata', options.request)
    // Not here, or not JSON (a login wall's HTML page): look further.
    return answer.status === 200 && answer.body
      ? { url, body: answer.body }
      : undefined
  }
  // Where the server pointed is the only place; the rest are guesses.
  const found = options.resourceMetadataUrl
    ? await look(candidates[0])
    : await firstGuessed(candidates, look)
  if (found) {
    const { url, body } = found
    if (typeof body.resource !== 'string')
      throw new OAuthDiscoveryError(
        `The resource metadata at ${url.href} names no resource`,
      )
    // RFC 9728 §3.3: metadata for another resource is not this one's. A
    // resource configured by hand stands for the one expected. Metadata for
    // the server's origin, or a path above it, covers it: many servers
    // (those on Cloudflare's provider among them) name only their origin.
    const expected =
      typeof options.resource === 'string'
        ? options.resource
        : withoutFragment(server)
    if (!covers(body.resource, expected))
      throw mismatch('resource', expected, body.resource, url)
    // Issuers are shown in what is said of them: never with what could
    // rewrite the terminal. Metadata must then name the one shown.
    const servers = strings(body.authorization_servers)?.map(printable)
    if (!servers?.length)
      throw new OAuthDiscoveryError(
        `The resource metadata at ${url.href} names no authorization server`,
      )
    return {
      url,
      resource: body.resource,
      servers,
      scopes: strings(body.scopes_supported),
    }
  }
  if (options.resourceMetadataUrl)
    throw new OAuthDiscoveryError(
      `The server pointed to resource metadata at ${options.resourceMetadataUrl}, and none is there`,
    )
  return undefined
}

/**
 * The issuer's metadata from the first place RFC 8414 and OpenID Connect put
 * it, or undefined if none has it. Metadata that names another issuer is
 * refused, never used: it belongs to someone else (RFC 8414 §3.3).
 */
export async function authServerMetadata(
  issuer: string,
  from: URL,
  request?: OAuthRequestOptions,
): Promise<AuthServer | undefined> {
  const base = oauthUrl(issuer, 'issuer', from)
  if (base.search)
    throw new OAuthDiscoveryError(
      `The issuer ${issuer} has a query; issuers have none`,
    )
  const path = base.pathname.replace(/\/$/, '')
  const candidates = [
    new URL(`/.well-known/oauth-authorization-server${path}`, base),
    new URL(`/.well-known/openid-configuration${path}`, base),
    ...(path
      ? [new URL(`${path}/.well-known/openid-configuration`, base)]
      : []),
  ]
  return firstGuessed(candidates, async (url) => {
    const found = await getJson(url, 'authorization server metadata', request)
    return found.status === 200 && found.body
      ? describe(found.body, issuer, url)
      : undefined
  })
}

// What `look` finds at the first of the addresses guessed at that has it.
// One that sends the client to another site is not where it is (Slack's
// OpenID Connect one does), and one that cannot answer now (5xx, 429: a
// proxy in front of one path, say) may not be either: the next is looked
// at. If none has it, and none answered at all (each could not answer now),
// that is the answer: it may have. One that answered "not here" says the
// server has none. An address the server pointed to, or the configuration
// named, is never passed over.
async function firstGuessed<R>(
  candidates: URL[],
  look: (url: URL) => Promise<R | undefined>,
): Promise<R | undefined> {
  let busyAt: OAuthBusyError | undefined
  let answered = false
  const found = await firstFound(candidates, async (url) => {
    let got: R | undefined
    try {
      got = await look(url)
    } catch (error) {
      if (error instanceof OAuthBusyError) {
        busyAt ??= error
        return undefined
      }
      if (!(error instanceof OAuthRedirectError)) throw error
    }
    answered = true
    return got
  })
  // Only a look that answered finds anything, and one that did not answer
  // could not answer now (anything else is thrown): busyAt is set.
  if (!answered) throw busyAt
  return found
}

// What `look` finds for the first of `items` it finds anything for, trying
// them in order; undefined if it finds nothing for any.
async function firstFound<T, R>(
  items: T[],
  look: (item: T) => Promise<R | undefined>,
): Promise<R | undefined> {
  const [item, ...rest] = items
  const found = await look(item)
  if (found !== undefined || rest.length === 0) return found
  return firstFound(rest, look)
}

// The server the metadata describes. Its issuer must be the one looked up
// (RFC 8414 §3.3), but for a trailing slash, which real metadata gets wrong
// often enough (one side of Auth0's has one): the metadata's own is kept,
// since that is what the server sends back as `iss`. Its endpoints may be
// on this machine only if the metadata is.
function describe(
  body: Record<string, unknown>,
  issuer: string,
  from: URL,
): AuthServer {
  if (typeof body.issuer !== 'string' || !sameIssuer(body.issuer, issuer))
    throw mismatch('issuer', issuer, String(body.issuer), from)
  const endpoint = (field: string) =>
    body[field] === undefined ? undefined : oauthUrl(body[field], field, from)
  const tokenEndpoint = endpoint('token_endpoint')
  if (!tokenEndpoint)
    throw new OAuthDiscoveryError(
      `The metadata at ${from.href} names no token_endpoint`,
    )
  return {
    issuer: body.issuer,
    authorizationEndpoint: endpoint('authorization_endpoint'),
    tokenEndpoint,
    registrationEndpoint: endpoint('registration_endpoint'),
    deviceAuthorizationEndpoint: endpoint('device_authorization_endpoint'),
    revocationEndpoint: endpoint('revocation_endpoint'),
    jwksUri: body.jwks_uri,
    codeChallengeMethods: strings(body.code_challenge_methods_supported) ?? [],
    scopesSupported: strings(body.scopes_supported),
    authMethods: strings(body.token_endpoint_auth_methods_supported),
    sendsIssuer: body.authorization_response_iss_parameter_supported === true,
    acceptsClientUrl: body.client_id_metadata_document_supported === true,
    guessed: false,
  }
}

// A server configured by its endpoints, for want of metadata. Its token
// endpoint stands for its issuer when none is configured: it is what the
// server is known by, and what grants are kept under.
function explicit(
  endpoints: NonNullable<DiscoveryOptions['endpoints']>,
  issuer: string | undefined,
): AuthServer {
  const tokenEndpoint = oauthUrl(endpoints.tokenUrl, 'tokenUrl')
  return {
    // Without one configured, known by its token endpoint: its origin and
    // path, less what varies (query) and one trailing slash.
    issuer:
      issuer ??
      `${tokenEndpoint.origin}${tokenEndpoint.pathname.replace(/\/$/, '')}`,
    ...(issuer === undefined && { issuerFromTokenUrl: true }),
    authorizationEndpoint:
      endpoints.authorizationUrl === undefined
        ? undefined
        : oauthUrl(endpoints.authorizationUrl, 'authorizationUrl'),
    tokenEndpoint,
    // Unknown: S256 is sent anyway, and a login without `iss` is taken.
    codeChallengeMethods: [],
    sendsIssuer: false,
    acceptsClientUrl: false,
    guessed: false,
  }
}

// MCP 2025-03-26: the server's own origin, at the default paths.
function guessed(server: URL): AuthServer {
  const at = (path: string) => oauthUrl(new URL(path, server.origin), path)
  return {
    issuer: server.origin,
    authorizationEndpoint: at('/authorize'),
    tokenEndpoint: at('/token'),
    registrationEndpoint: at('/register'),
    // PKCE was required then too; such servers support S256.
    codeChallengeMethods: ['S256'],
    sendsIssuer: false,
    acceptsClientUrl: false,
    guessed: true,
  }
}

/**
 * An authorization server known by its issuer alone (a grant's): its
 * metadata, or undefined if it has none.
 */
export const authServerAt = (issuer: string, request?: OAuthRequestOptions) =>
  authServerMetadata(issuer, new URL(issuer), request)

/**
 * Whether the resource `named` covers `expected`: the same origin (scheme
 * and host compared case-blind, default ports dropped) and query, and a
 * path that is the same or a whole-segment prefix of it, a trailing slash
 * aside, as the MCP SDK allows.
 */
export function covers(named: string, expected: string) {
  let a: URL, b: URL
  try {
    a = new URL(named)
    b = new URL(expected)
  } catch {
    return false
  }
  const folder = (path: string) => (path.endsWith('/') ? path : `${path}/`)
  return (
    a.origin === b.origin &&
    a.search === b.search &&
    folder(b.pathname).startsWith(folder(a.pathname))
  )
}

/** Whether two issuers are one: compared as given, but for one trailing slash. */
export const sameIssuer = (a: string, b: string) =>
  a.replace(/\/$/, '') === b.replace(/\/$/, '')

const withoutFragment = (url: URL) => {
  const copy = new URL(url)
  copy.hash = ''
  return copy.href
}

/**
 * A server's resource identity when it publishes no metadata: its URL less
 * query and fragment, as its grant is keyed.
 */
export const withoutQuery = (url: URL) => {
  const copy = new URL(url)
  copy.hash = ''
  copy.search = ''
  return copy.href
}

const strings = (value: unknown) =>
  Array.isArray(value) && value.every((one) => typeof one === 'string')
    ? (value as string[])
    : undefined

const mismatch = (what: string, expected: string, found: string, at: URL) =>
  new OAuthDiscoveryError(
    `The metadata at ${at.href} is for the ${what} ${printable(found)}, not ${expected}; it is not used`,
  )
