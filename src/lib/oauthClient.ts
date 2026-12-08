import type { AuthServer } from './oauthDiscovery.js'
import { postJson, type OAuthRequestOptions } from './oauthHttp.js'
import {
  FileOAuthStorage,
  OAuthConflictError,
  OAuthStorageError,
  recordId,
  type OAuthRecord,
  type OAuthStorage,
  type Stored,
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
  let kept: Stored | undefined
  try {
    kept = await storage.read(record)
  } catch (error) {
    // One this version can't read: a later version's, as likely as not.
    if (!(error instanceof OAuthStorageError)) throw error
    return unkept(storage, record, () => register(server, needs, options))
  }
  const usable = kept && fresh(kept.value)
  if (usable) return usable
  // One this version can't use, not only one whose secret ran out: never
  // written over, or two versions sharing a store would each register
  // again at every login, and take each other's client away.
  if (kept && !ours(kept.value))
    return unkept(storage, record, () => register(server, needs, options))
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
 * Registrations kept in this process only, by store and record id: made
 * where the record kept is one this version can't use (written by a later
 * one, in a way it can't read or with a method it lacks), which is left as
 * it is. One is made per record for the process's life, not per login. A
 * file store is known by its directory: each server entry has its own.
 */
interface Unkept {
  key: Record<string, string>
  registering: Promise<Registration>
  /** Once it is made. */
  registration?: Registration
}
const unkeptBy = new Map<OAuthStorage | string, Map<string, Unkept>>()

const unkeptOf = (storage: OAuthStorage) => {
  const store = storage instanceof FileOAuthStorage ? storage.dir : storage
  let found = unkeptBy.get(store)
  if (!found) unkeptBy.set(store, (found = new Map()))
  return found
}

// The registration kept in memory for `record`, made if there is none yet
// (or its secret ran out); one being made is waited for, not made again,
// and fails for all its waiters if it fails (the next login tries again).
async function unkept(
  storage: OAuthStorage,
  record: OAuthRecord,
  register: () => Promise<Registration>,
): Promise<OAuthClientInfo> {
  const mine = unkeptOf(storage)
  const id = recordId(record)
  const known = mine.get(id)
  const client = known && fresh(await known.registering)
  if (client) return client
  const entry: Unkept = { key: record.key, registering: register() }
  mine.set(id, entry)
  entry.registering.then(
    (registration) => (entry.registration = registration),
    () => mine.delete(id),
  )
  return asClient(await entry.registering)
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
  const mine = unkeptOf(storage)
  const id = recordId(record)
  if (mine.get(id)?.registration?.clientId === clientId) {
    mine.delete(id)
    return
  }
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
      application_type: 'native',
      redirect_uris: needs.redirectUri ? [needs.redirectUri] : [],
      grant_types: needs.grantTypes,
      response_types: needs.redirectUri ? ['code'] : [],
      token_endpoint_auth_method: askedMethod(server),
      ...(needs.scope ? { scope: needs.scope } : {}),
    },
    options,
  )
  const body = answer.body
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
  const kept =
    [...unkeptOf(storage).values()].find(
      (one) =>
        one.key.issuer === server.issuer &&
        one.registration?.clientId === clientId,
    ) ??
    (await storage.list('client', { issuer: server.issuer })).find(
      (one) => (one.value as Registration).clientId === clientId,
    )
  // Forgotten already: refreshing as a public client is all that is left.
  if (!kept) return { client: { clientId, authMethod: 'none' } }
  return {
    client: asClient(
      ('value' in kept ? kept.value : kept.registration) as Registration,
    ),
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

// Whether a kept registration is one this version can use, its secret
// aside: a client id, and a way to authenticate it knows (a later version
// may register with one it doesn't).
function ours(value: unknown) {
  const registration = value as Registration
  return (
    typeof registration?.clientId === 'string' &&
    (registration.authMethod === undefined ||
      authMethodOf(registration.authMethod) !== undefined)
  )
}

// A kept registration, if it is ours and its secret has not expired (or
// nearly): one whose secret has is registered again, in its place.
function fresh(value: unknown): OAuthClientInfo | undefined {
  const registration = value as Registration
  if (!ours(registration)) return undefined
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
