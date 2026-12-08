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
  /**
   * The URL of a Client ID Metadata Document that names this gateway;
   * supergateway's own (DEFAULT_CLIENT) where none is set.
   */
  clientMetadataUrl?: string
  /** Force one way of registering. */
  registration?: 'auto' | 'cimd' | 'dcr'
  /** Told what the user should know of, such as a registration not kept. */
  warn?(message: string): void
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

/**
 * The Client ID Metadata Document supergateway publishes, for every gateway
 * that has none of its own [L]: docs/oauth/v1/client.json, deployed to
 * GitHub Pages by .github/workflows/client-metadata.yaml, whose URL is its
 * client id. Its versions are kept as docs/oauth/README.md says: a version
 * only ever gains things (redirects, grants, display fields), never loses or
 * changes what a release using it needs, and stays published forever; a
 * change that would break one is a new version (`v2`), for new releases,
 * while grants already issued keep refreshing as the client they were
 * issued to. Its URL never moves: no custom domain on these Pages, the
 * organization and repository never renamed nor made private, and no
 * other Pages deployment without every version. A public native client that signs in in the browser and listens on
 * this machine: every loopback host the callback may be at, path
 * `/callback`, with no port, since servers take any port for a loopback
 * redirect (CIMD -03 §4.2; RFC 8252 §7.3), and those that match a document
 * by its host and path need the port left out. A test keeps the document
 * and this in step.
 */
export const DEFAULT_CLIENT = {
  clientId: 'https://supercorp-ai.github.io/supergateway/oauth/v1/client.json',
  redirectUris: [
    'http://localhost/callback',
    'http://127.0.0.1/callback',
    'http://[::1]/callback',
  ],
  grantTypes: ['authorization_code', 'refresh_token'],
  authMethod: 'none',
} as const

// Whether a login can be done as DEFAULT_CLIENT: a redirect it lists, at
// any port, and grants it may ask for (a device login can't).
function defaultFits(needs: ClientNeeds) {
  if (
    needs.redirectUri === undefined ||
    needs.grantTypes.some(
      (one) => !(DEFAULT_CLIENT.grantTypes as readonly string[]).includes(one),
    )
  )
    return false
  const redirect = new URL(needs.redirectUri)
  redirect.port = ''
  return (DEFAULT_CLIENT.redirectUris as readonly string[]).includes(
    redirect.href,
  )
}

/** Whether a client id is a metadata document's: the one set, or ours. */
const isDocument = (settings: ClientSettings, clientId: string) =>
  clientId === settings.clientMetadataUrl ||
  clientId === DEFAULT_CLIENT.clientId

const clientRecord = (server: AuthServer, needs: ClientNeeds): OAuthRecord => ({
  kind: 'client',
  key: {
    issuer: issuerKey(server.issuer),
    redirectUri: needs.redirectUri ?? '',
  },
})

/**
 * An issuer as the key of what is kept for it: one trailing slash left
 * out, as `sameIssuer` and the principal take it, so its grants and clients
 * are one however its metadata or configuration spells it.
 */
export const issuerKey = (issuer: string) => issuer.replace(/\/$/, '')

/**
 * Moves a record kept under the issuer as earlier builds spelled it in
 * keys (`spelled`, its trailing slash and all) to `record`'s key, under its
 * lock. One kept under the key already is the one kept: the write fails
 * (OAuthConflictError), and the earlier one is left. Nothing to do, and no
 * lock taken, where the two are one or nothing is kept that way, as for
 * nearly every login.
 */
export async function adopted(
  storage: OAuthStorage,
  record: OAuthRecord,
  spelled: string,
) {
  if (record.key.issuer === spelled) return
  const earlier = { ...record, key: { ...record.key, issuer: spelled } }
  if (!(await storage.read(earlier))) return
  await storage.lock(earlier, async () => {
    const kept = await storage.read(earlier)
    if (!kept) return
    await storage.write(record, kept.value, 0)
    await storage.remove(earlier, kept.generation)
  })
}

/**
 * The client to use with `server`, in the order the MCP spec gives:
 * one registered in advance; else a metadata document, where the server
 * accepts one (`clientMetadataUrl`, else DEFAULT_CLIENT where the login
 * fits it); else one registered now (RFC 7591), kept for next time.
 * `registration: "cimd"` takes only a document, and `"dcr"` only a
 * registration.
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
  const document =
    settings.clientMetadataUrl ??
    (defaultFits(needs) ? DEFAULT_CLIENT.clientId : undefined)
  if (
    how === 'cimd' ||
    (how === 'auto' && document && server.acceptsClientUrl)
  ) {
    if (!document)
      throw new OAuthClientError(
        `supergateway's own client metadata document is for signing in in the browser, with a redirect to http://localhost, 127.0.0.1 or [::1] at /callback (any port), not ${needs.redirectUri ?? 'a device login'}: set clientMetadataUrl to a document of your own, or leave registration out`,
      )
    if (!server.acceptsClientUrl)
      throw new OAuthClientError(
        `The authorization server ${server.issuer} does not accept client metadata documents; leave registration out, or set clientId`,
      )
    return { clientId: document, authMethod: 'none' }
  }
  if (!server.registrationEndpoint)
    throw new OAuthClientError(
      `The authorization server ${server.issuer} does not let clients register themselves. Register supergateway with it, and set clientId (and clientSecret, if it gives one)`,
    )
  const record = clientRecord(server, needs)
  // What could not be moved is read, and said, just below.
  await adopted(storage, record, server.issuer).catch(() => {})
  const instead = (why: string) =>
    unkept(storage, record, () => {
      settings.warn?.(
        `Signing in to ${server.issuer} as a client registered for this process only: the one kept for ${needs.redirectUri ?? 'logins without a redirect'} ${why}, and is left as it is`,
      )
      return register(server, needs, options)
    })
  let kept: Stored | undefined
  try {
    kept = await storage.read(record)
  } catch (error) {
    // One this version can't read, a later version's as likely as not:
    // never written over. One it could not read now (no permission, a
    // file busy) is an error, as ever.
    if (!(error instanceof OAuthStorageError) || !error.unreadable) throw error
    return instead(
      error.unreadable === 'newer'
        ? 'was written by a newer supergateway'
        : 'is not a record this version can read',
    )
  }
  const usable = kept && fresh(kept.value)
  if (usable) return usable
  // One this version can't use, not only one whose secret ran out: never
  // written over, or two versions sharing a store would each register
  // again at every login, and take each other's client away.
  if (kept && !ours(kept.value)) return instead("is one this version can't use")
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
 * file store is known by its directory, since each server entry has its
 * own; any other by itself, held weakly, so stores made and dropped (one a
 * request, in a library) are let go with what they kept.
 */
interface Unkept {
  key: Record<string, string>
  registering: Promise<Registration>
  /** Once it is made. */
  registration?: Registration
}
const unkeptByDir = new Map<string, Map<string, Unkept>>()
const unkeptByStore = new WeakMap<OAuthStorage, Map<string, Unkept>>()

const unkeptOf = (storage: OAuthStorage) => {
  const dir = storage instanceof FileOAuthStorage ? storage.dir : undefined
  const found =
    dir === undefined ? unkeptByStore.get(storage) : unkeptByDir.get(dir)
  if (found) return found
  const made = new Map<string, Unkept>()
  if (dir === undefined) unkeptByStore.set(storage, made)
  else unkeptByDir.set(dir, made)
  return made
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
  await adopted(storage, record, server.issuer).catch(() => {})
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
  if (isDocument(settings, clientId))
    return { client: { clientId, authMethod: 'none' } }
  const kept =
    [...unkeptOf(storage).values()].find(
      (one) =>
        one.key.issuer === issuerKey(server.issuer) &&
        one.registration?.clientId === clientId,
    ) ??
    // Under the issuer as earlier builds spelled it in keys, too.
    (await storage.list('client')).find(
      (one) =>
        issuerKey(one.key.issuer) === issuerKey(server.issuer) &&
        (one.value as Registration).clientId === clientId,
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
    : isDocument(settings, clientId)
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
