import type { AuthServer } from './oauthDiscovery.js'
import {
  busy,
  OAuthBusyError,
  postJson,
  type OAuthRequestOptions,
} from './oauthHttp.js'
import {
  OAuthConflictError,
  type OAuthRecord,
  type OAuthStorage,
} from './oauthStorage.js'
import type { AuthMethod, ClientKey, OAuthClientInfo } from './oauthTokens.js'

/** How the gateway is to identify itself, as configured. */
export interface ClientSettings {
  /** A client registered in advance with the authorization server. */
  clientId?: string
  clientSecret?: string
  /** Its private key, for `private_key_jwt`. */
  privateKey?: ClientKey
  authMethod?: AuthMethod
  /** The URL of a Client ID Metadata Document that names this gateway. */
  clientMetadataUrl?: string
  /** Force one way of registering. */
  registration?: 'auto' | 'cimd' | 'dcr'
}

export interface ClientNeeds {
  /** The redirect URI the login will use; undefined for flows without one. */
  redirectUri?: string
  /** The grant types it will ask for. */
  grantTypes: string[]
  scope?: string
  /**
   * What kind of client registers (OpenID Connect Registration §2):
   * `native`, on the user's machine with a loopback redirect, unless the
   * redirect is the gateway's own public page (`web`).
   */
  applicationType?: 'native' | 'web'
}

/** No way to identify this gateway to the authorization server. */
export class OAuthClientError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'OAuthClientError'
  }
}

/** A client this gateway registered itself, as the server answered. */
export interface Registration {
  clientId: string
  clientSecret?: string
  authMethod?: AuthMethod
  /** ms since the epoch; undefined: never. */
  secretExpiresAt?: number
  /** ms since the epoch it was registered. */
  registeredAt?: number
  /**
   * The server's whole answer, as sent: what managing the registration
   * later takes (RFC 7592's `registration_access_token` and
   * `registration_client_uri`) is in it.
   */
  metadata?: Record<string, unknown>
}

const clientRecord = (server: AuthServer, needs: ClientNeeds): OAuthRecord => ({
  kind: 'client',
  key: { issuer: server.issuer, redirectUri: needs.redirectUri ?? '' },
})

/**
 * The client to use with `server`, in the order the MCP spec gives:
 * one registered in advance; else a metadata document, where the server
 * accepts one; else one registered now (RFC 7591), kept for next time.
 */
export async function clientFor(
  server: AuthServer,
  settings: ClientSettings,
  needs: ClientNeeds,
  storage: OAuthStorage,
  options: OAuthRequestOptions = {},
): Promise<OAuthClientInfo> {
  if (settings.clientId) return configuredClient(settings)
  const how = settings.registration ?? 'auto'
  if (
    how === 'cimd' ||
    (how === 'auto' && settings.clientMetadataUrl && server.acceptsClientUrl)
  ) {
    if (!settings.clientMetadataUrl)
      throw new OAuthClientError('registration "cimd" needs clientMetadataUrl')
    if (!server.acceptsClientUrl)
      throw new OAuthClientError(
        `The authorization server ${server.issuer} does not accept client metadata documents; leave registration out, or set clientId`,
      )
    return { clientId: settings.clientMetadataUrl, authMethod: 'none' }
  }
  if (!server.registrationEndpoint)
    throw new OAuthClientError(
      `The authorization server ${server.issuer} does not let clients register themselves. Register supergateway with it, and set clientId (and clientSecret, if it gives one)`,
    )
  const record = clientRecord(server, needs)
  const kept = await storage.read(record)
  const usable = kept && fresh(kept.value)
  if (usable) return usable
  const registration = await register(server, needs, options)
  try {
    await storage.write(record, registration, kept?.generation ?? 0)
    return asClient(registration)
  } catch (error) {
    if (!(error instanceof OAuthConflictError)) throw error
    // Another process registered at the same moment: use theirs, so every
    // process signs in as one client.
    const theirs = await storage.read(record)
    const other = theirs && fresh(theirs.value)
    if (!other) throw error
    return other
  }
}

/**
 * Forgets a registration the server no longer knows (it answered
 * `invalid_client`), so the next login registers again.
 */
export async function forgetClient(
  server: AuthServer,
  needs: ClientNeeds,
  storage: OAuthStorage,
  clientId: string,
) {
  const record = clientRecord(server, needs)
  const kept = await storage.read(record)
  if (!kept || (kept.value as Registration).clientId !== clientId) return
  await storage.remove(record, kept.generation).catch((error) => {
    // Another process replaced it already.
    if (!(error instanceof OAuthConflictError)) throw error
  })
}

async function register(
  server: AuthServer,
  needs: ClientNeeds,
  options: OAuthRequestOptions,
): Promise<Registration> {
  const answer = await postJson(
    server.registrationEndpoint!,
    'registration endpoint',
    {
      client_name: 'supergateway',
      application_type: needs.applicationType ?? 'native',
      redirect_uris: needs.redirectUri ? [needs.redirectUri] : [],
      grant_types: needs.grantTypes,
      response_types: needs.redirectUri ? ['code'] : [],
      token_endpoint_auth_method: askedMethod(server),
      ...(needs.scope ? { scope: needs.scope } : {}),
    },
    options,
  )
  const body = answer.body
  // Busy or failing just then: the next login registers again.
  if (busy(answer.status))
    throw new OAuthBusyError(
      'registration endpoint',
      server.registrationEndpoint!,
      answer.status,
    )
  if (
    answer.status >= 300 ||
    typeof body?.client_id !== 'string' ||
    !body.client_id
  ) {
    const said =
      typeof body?.error === 'string'
        ? `${body.error}`
        : `status ${answer.status}`
    throw new OAuthClientError(
      `The authorization server ${server.issuer} refused to register supergateway (${said}). Register it by hand, and set clientId`,
    )
  }
  const authMethod = authMethodOf(body.token_endpoint_auth_method)
  if (body.token_endpoint_auth_method !== undefined && !authMethod)
    throw new OAuthClientError(
      `The authorization server ${server.issuer} registered supergateway to authenticate with ${String(body.token_endpoint_auth_method)}, which it cannot do. Register it by hand, and set clientId`,
    )
  const expires = Number(body.client_secret_expires_at)
  return {
    clientId: body.client_id,
    clientSecret:
      typeof body.client_secret === 'string' && body.client_secret
        ? body.client_secret
        : undefined,
    authMethod,
    secretExpiresAt:
      Number.isFinite(expires) && expires > 0 ? expires * 1000 : undefined,
    registeredAt: Date.now(),
    metadata: body,
  }
}

/**
 * The client a grant was issued to, to refresh it with: the one configured,
 * the metadata document's, or the registration kept for it. `forget` lets go
 * of a registration the server no longer knows.
 */
export async function grantClient(
  server: AuthServer,
  settings: ClientSettings,
  clientId: string,
  storage: OAuthStorage,
): Promise<{ client: OAuthClientInfo; forget?: () => Promise<void> }> {
  if (settings.clientId) return { client: configuredClient(settings) }
  if (clientId === settings.clientMetadataUrl)
    return { client: { clientId, authMethod: 'none' } }
  const kept = (await storage.list('client', { issuer: server.issuer })).find(
    (one) => (one.value as Registration).clientId === clientId,
  )
  // Forgotten already: refreshing as a public client is all that is left.
  if (!kept) return { client: { clientId, authMethod: 'none' } }
  return {
    client: asClient(kept.value as Registration),
    forget: () =>
      forgetClient(
        server,
        { redirectUri: kept.key.redirectUri || undefined, grantTypes: [] },
        storage,
        clientId,
      ),
  }
}

/** The client registered in advance, as configured. */
const configuredClient = (settings: ClientSettings): OAuthClientInfo => ({
  clientId: settings.clientId!,
  clientSecret: settings.clientSecret,
  ...(settings.privateKey && { privateKey: settings.privateKey }),
  authMethod: settings.authMethod,
})

/**
 * Which way the client was had: registered in advance, named by a
 * metadata document (CIMD), or registered by this gateway (DCR).
 */
export type Registered = 'preRegistered' | 'cimd' | 'dcr'

/** Which way the client a grant was issued to was had. */
export const registeredBy = (
  settings: ClientSettings,
  clientId: string,
): Registered =>
  settings.clientId === clientId
    ? 'preRegistered'
    : clientId === settings.clientMetadataUrl
      ? 'cimd'
      : 'dcr'

// How to ask to authenticate: as a public client where the server takes
// one, or says nothing; else with a secret, as it takes one. Some servers
// register a public client and then refuse its requests.
const askedMethod = (server: AuthServer): AuthMethod => {
  const taken = server.authMethods
  if (!taken?.length || taken.includes('none')) return 'none'
  if (taken.includes('client_secret_post')) return 'client_secret_post'
  if (taken.includes('client_secret_basic')) return 'client_secret_basic'
  return 'none'
}

// A kept registration, unless its secret has expired (or nearly), or it
// authenticates in a way this version cannot (one a later version
// registered): either way, it is registered again.
function fresh(value: unknown): OAuthClientInfo | undefined {
  const registration = value as Registration
  if (typeof registration?.clientId !== 'string') return undefined
  if (
    registration.authMethod !== undefined &&
    !authMethodOf(registration.authMethod)
  )
    return undefined
  if (
    registration.secretExpiresAt !== undefined &&
    registration.secretExpiresAt - Date.now() < 60000
  )
    return undefined
  return asClient(registration)
}

const asClient = (registration: Registration): OAuthClientInfo => ({
  clientId: registration.clientId,
  clientSecret: registration.clientSecret,
  authMethod: registration.authMethod,
})

function authMethodOf(value: unknown): AuthMethod | undefined {
  return value === 'none' ||
    value === 'client_secret_basic' ||
    value === 'client_secret_post'
    ? value
    : undefined
}
