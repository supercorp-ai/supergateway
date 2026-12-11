import { createHash } from 'node:crypto'
import { LockBusyError, LockLostError } from './fileLock.js'
import { sameIssuer, type AuthServer } from './oauthDiscovery.js'
import {
  FileOAuthStorage,
  OAuthConflictError,
  OAuthStorageError,
  racing,
  recordId,
  type OAuthRecord,
  type OAuthStorage,
  type Stored,
} from './oauthStorage.js'
import {
  ClientKeyError,
  OAuthTokenError,
  requestTokens,
  type OAuthClientInfo,
  type TokenSet,
} from './oauthTokens.js'

/**
 * A grant as kept in the store: what one user may do at one resource,
 * through one authorization server. Field names are part of the store's
 * format: new ones may be added; none may change meaning. Every write
 * keeps the fields it does not know, so a later version's survive this
 * one's refreshes.
 */
export interface GrantValue {
  /** The client the grant was issued to: only it can refresh it. */
  clientId: string
  /**
   * Only `Bearer` here; any other was written by a later version (a
   * sender-constrained token, say), and is neither used nor touched.
   */
  tokenType: 'Bearer'
  accessToken: string
  refreshToken?: string
  /** ms since the epoch; undefined: the server did not say. */
  refreshTokenExpiresAt?: number
  scope?: string
  /**
   * `omit`: the server refused a refresh that named a scope, and took one
   * that named none, so none is named again.
   */
  refreshScope?: 'omit'
  /** ms since the epoch the access token was granted. */
  issuedAt: number
  /**
   * ms since the epoch of the login that began the grant; refreshes keep
   * it. Undefined for a grant from before it was kept.
   */
  loggedInAt?: number
  /** ms since the epoch; undefined: the server did not say. */
  expiresAt?: number
  /**
   * What the login that began the grant asked for, as configured (a field
   * left out was not configured). Undefined for a grant whose login did
   * not say.
   */
  requested?: GrantRequest
  /**
   * A refresh sent and not yet answered. Found by the next holder, it
   * means the refresh token may be spent: it is sent again at once (servers
   * that rotate allow a short window for that), and if refused, the user
   * is told an interrupted refresh may have used it.
   */
  inflight?: { startedAt: number }
  /** Refreshing failed for now: not tried again before `until`. */
  backoff?: { until: number; failures: number; reason: string }
  /**
   * Only a new login can help, and why. Kept only for what holds for every
   * gateway sharing the grant (what the server said, or the grant itself),
   * never for what one gateway's settings decide.
   */
  loginRequired?: {
    code: LoginRequiredCode
    reason: string
    at: number
    /** The server's own `error` code, as sent, if it sent one. */
    serverError?: string
  }
}

/**
 * Why only a new login can help, for tools: stable, unlike the reason.
 * More may be added: handle codes you do not know as needing a login.
 * - `notLoggedIn`: no grant yet;
 * - `noRefreshToken`: the access token expired, and none was given;
 * - `refreshTokenExpired`: the refresh token's own lifetime ended;
 * - `refreshTokenRefused`: the server no longer accepts it;
 * - `clientUnknown`: the server no longer knows the client;
 * - `clientChanged`: the grant is another client's than the one
 *   configured (never kept: it holds for this gateway only);
 * - `refreshRefused`: the server refused to refresh, for another reason;
 * - `requestChanged`: this gateway is configured to ask for more, or for
 *   something else, than the grant was given (never kept: it holds for this
 *   gateway only).
 */
export type LoginRequiredCode =
  | 'notLoggedIn'
  | 'requestChanged'
  | 'noRefreshToken'
  | 'refreshTokenExpired'
  | 'refreshTokenRefused'
  | 'clientUnknown'
  | 'clientChanged'
  | 'refreshRefused'

/** Only a new login can get a token now. */
export class LoginRequiredError extends Error {
  constructor(
    readonly code: LoginRequiredCode,
    readonly reason: string,
  ) {
    super(`Login required: ${reason}`)
    this.name = 'LoginRequiredError'
  }
}

export interface GrantContext {
  storage: OAuthStorage
  /** The grant's record; its key's `issuer` must be the server's. */
  record: OAuthRecord
  server: AuthServer
  client: OAuthClientInfo
  /** RFC 8707 resource, sent with every refresh. */
  resource?: string
  /**
   * Sent with refreshes of a grant whose scope the server did not say, for
   * servers that want one (Entra); otherwise the granted scope is sent.
   */
  scope?: string
  /**
   * The server no longer knows the grant's client: called before the grant
   * is marked, to forget a registration this gateway made, so the next
   * login registers again.
   */
  clientRefused?: () => Promise<void>
  /** How long a token request may take, in ms. */
  timeout?: number
  /**
   * What this gateway is configured to ask for. A grant given for less, or
   * for something else, needs a login (`requestChanged`).
   */
  requested?: GrantRequest
}

/**
 * What a grant is asked for, as configured; a field is left out when it is
 * not configured. Field names are part of the store's format.
 */
export interface GrantRequest {
  /** Space-separated. */
  scope?: string
  authorizationParams?: Record<string, string>
  clientMetadataUrl?: string
}

/** How long before it expires a token is refreshed, at most, in ms. */
export const EARLY = 60_000
/** How long a refresh may take before its outcome counts as unknown. */
const TIMEOUT = 20_000
/** The first pause after a failed refresh, doubled each time, in ms. */
export const BACKOFF = 1000
/** The longest pause between failed refreshes, in ms. */
const LONGEST_BACKOFF = 300_000

/** The pause after `failures` failures in a row, in ms. */
export const backoffAfter = (failures: number) =>
  Math.min(BACKOFF * 2 ** (failures - 1), LONGEST_BACKOFF)

// One refresh per stored grant in this process. File stores opened for the
// same directory share refreshes, just as they share file locks.
const fileRefreshes = new Map<string, Promise<string>>()
const storeRefreshes = new WeakMap<OAuthStorage, Map<string, Promise<string>>>()

function pendingRefresh({ storage, record }: GrantContext) {
  const id = recordId(record)
  if (storage instanceof FileOAuthStorage)
    return { pending: fileRefreshes, key: `${storage.dir}\0${id}` }
  let pending = storeRefreshes.get(storage)
  if (!pending) {
    pending = new Map()
    storeRefreshes.set(storage, pending)
  }
  return { pending, key: id }
}

/**
 * An access token for the grant: the one kept, unless it has expired (or
 * nearly) or the resource just refused it (`refused`), in which case the
 * grant is refreshed first, once, across every process.
 */
export async function accessToken(
  context: GrantContext,
  refused?: string,
): Promise<string> {
  if (!sameIssuer(context.record.key.issuer, context.server.issuer))
    throw new Error(
      `The grant for ${context.record.key.issuer} cannot be refreshed at ${context.server.issuer}`,
    )
  const kept = await context.storage.read(context.record)
  const usable = current(kept, refused, context.requested)
  if (usable) return usable
  paused(kept!.value as GrantValue)
  const { pending, key } = pendingRefresh(context)
  const running = pending.get(key)
  if (running) {
    // Its outcome is this caller's too; on success, look again.
    await running
    return accessToken(context, refused)
  }
  const refresh = refreshUnderLock(context, refused).finally(() =>
    pending.delete(key),
  )
  pending.set(key, refresh)
  return refresh
}

/**
 * An access token for a client that is its own account (the
 * `client_credentials` grant): the one kept, unless it has expired (or
 * nearly), the resource just refused it (`refused`), or it was asked for
 * otherwise than is configured now; else a new one, got once across every
 * process. There is nothing to refresh, and no one to sign in: a token is
 * simply asked for, with `requested.authorizationParams` in the request (no
 * authorization request is sent, and some servers, such as Auth0, need an
 * `audience` here).
 */
export async function clientToken(
  context: GrantContext,
  refused?: string,
): Promise<string> {
  const usable = await keptClientToken(context, refused)
  if (usable) return usable
  const { pending, key } = pendingRefresh(context)
  const running = pending.get(key)
  if (running) {
    await running
    return clientToken(context, refused)
  }
  const got = context.storage
    .lock(context.record, async (held) => {
      // Got by another while this one waited for the lock.
      const theirs = await keptClientToken(context, refused)
      if (theirs) return theirs
      const tokens = await requestTokens(
        context.server,
        context.client,
        {
          ...context.requested?.authorizationParams,
          grant_type: 'client_credentials',
          scope: context.scope,
          resource: context.resource,
        },
        { timeout: context.timeout ?? TIMEOUT, signal: held.signal },
      )
      await saveLogin(context, tokens)
      return tokens.accessToken
    })
    .finally(() => pending.delete(key))
  pending.set(key, got)
  return got
}

// The client's kept token, if it can still be sent.
async function keptClientToken(context: GrantContext, refused?: string) {
  const kept = await context.storage.read(context.record)
  if (!kept) return undefined
  const value = kept.value as GrantValue
  if (value.tokenType !== 'Bearer')
    throw new OAuthStorageError(
      `The grant was written by a newer supergateway (its tokens are ${String(value.tokenType)}); it is left as it is`,
    )
  if (
    value.accessToken === refused ||
    (value.expiresAt !== undefined &&
      value.expiresAt - Date.now() < early(value)) ||
    askedOtherwise(value.requested, context.requested)
  )
    return undefined
  return value.accessToken
}

// Whether a client's token was asked for otherwise than is configured now.
// What the server granted is not compared: a server that grants less than
// asked would otherwise be asked again at every request.
const askedOtherwise = (asked?: GrantRequest, now?: GrantRequest) =>
  scopeSet(asked?.scope) !== scopeSet(now?.scope) ||
  canonical(asked?.authorizationParams) !== canonical(now?.authorizationParams)

/**
 * Keeps the tokens a login granted, over whatever the grant held: a login
 * is the user's own word, and supersedes any refresh.
 */
export async function saveLogin(
  context: Pick<GrantContext, 'storage' | 'record' | 'client' | 'requested'>,
  tokens: TokenSet,
) {
  return racing(async () => {
    const kept = await context.storage.read(context.record)
    return context.storage.write(
      context.record,
      {
        ...unknownOf(kept?.value),
        ...fromTokens(context.client.clientId, tokens),
        loggedInAt: Date.now(),
        ...(context.requested && { requested: context.requested }),
      },
      kept?.generation ?? 0,
    )
  })
}

/** When to refresh ahead of expiry, in ms from now; undefined: never. */
export function refreshIn(value: GrantValue, now = Date.now()) {
  if (value.expiresAt === undefined || !value.refreshToken) return undefined
  const left = value.expiresAt - now
  // At 80% of what is left, and at least the margin before it ends.
  return Math.max(0, Math.min(left * 0.8, left - early(value)))
}

// How long before expiry a token counts as expired: a minute, or half its
// life if it lives two minutes or less, so a short-lived one is still used.
const early = (value: GrantValue) =>
  Math.min(EARLY, (value.expiresAt! - value.issuedAt) / 2)

// The kept access token, if it is not near its end and is not the one just
// refused.
function current(
  kept: Stored | undefined,
  refused?: string,
  requested?: GrantRequest,
) {
  if (!kept) throw new LoginRequiredError('notLoggedIn', 'not logged in yet')
  const value = kept.value as GrantValue
  if (value.tokenType !== 'Bearer')
    throw new OAuthStorageError(
      `The grant was written by a newer supergateway (its tokens are ${String(value.tokenType)}); it is left as it is`,
    )
  if (value.loginRequired)
    throw new LoginRequiredError(
      value.loginRequired.code,
      value.loginRequired.reason,
    )
  const changed = requested && changedRequest(value, requested)
  if (changed) throw new LoginRequiredError('requestChanged', changed)
  if (value.accessToken === refused) return undefined
  if (
    value.expiresAt !== undefined &&
    value.expiresAt - Date.now() < early(value)
  )
    return undefined
  return value.accessToken
}

/**
 * How the grant falls short of what is configured, if it does. Only what is
 * known on both sides counts: scopes the server did not say are not missing,
 * and a grant whose login did not say what it asked for is not compared.
 */
function changedRequest(value: GrantValue, requested: GrantRequest) {
  if (requested.scope !== undefined && value.scope !== undefined) {
    const granted = new Set(value.scope.split(/\s+/))
    const missing = requested.scope
      .split(/\s+/)
      .filter((one) => one && !granted.has(one))
    if (missing.length)
      return `the grant lacks the scopes ${missing.join(' ')}, which are configured now`
  }
  const asked = value.requested
  if (!asked) return undefined
  if (
    canonical(asked.authorizationParams) !==
    canonical(requested.authorizationParams)
  )
    return 'authorizationParams changed since the login'
  if (asked.clientMetadataUrl !== requested.clientMetadataUrl)
    return 'clientMetadataUrl changed since the login'
  return undefined
}

/**
 * What a client that is its own account asked for, as one field of its
 * grant's key: each request (scope, authorizationParams) has a grant of its
 * own, so two entries sharing a client never take each other's token (a
 * "read" one is never handed a "write" token), nor replace it at every
 * call. Undefined when nothing is configured, so such a grant keeps the key
 * it had. Scopes are a set: however they are spelled (order, repeats,
 * spaces), the same ones are the same grant. A digest: the parameters are
 * not spelled out in file names.
 */
export function requestKey(requested: GrantRequest) {
  const scopes = scopeSet(requested.scope)
  const params = Object.keys(requested.authorizationParams ?? {}).length
  if (!scopes && !params) return undefined
  return createHash('sha256')
    .update(
      JSON.stringify([
        scopes || null,
        canonical(requested.authorizationParams),
      ]),
    )
    .digest('hex')
    .slice(0, 32)
}

// Scopes as a set, spelled one way: sorted, each once.
const scopeSet = (scope?: string) =>
  [...new Set((scope ?? '').split(/\s+/).filter(Boolean))].sort().join(' ')

const canonical = (params?: Record<string, string>) =>
  JSON.stringify(
    Object.entries(params ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)),
  )

// Throws if refreshing was paused after a failure, and still is.
function paused(value: GrantValue) {
  if (value.backoff && value.backoff.until > Date.now())
    throw Object.assign(
      new OAuthTokenError(
        'transient',
        `Refreshing is paused until ${new Date(value.backoff.until).toISOString()} after it failed: ${value.backoff.reason}`,
      ),
      { retryAt: value.backoff.until },
    )
}

async function refreshUnderLock(context: GrantContext, refused?: string) {
  try {
    return await refreshHolding(context, refused)
  } catch (error) {
    // The lock was lost meanwhile and another holder moved the grant on, or
    // was given up on while its holder refreshed: what the grant holds now
    // is the answer.
    if (!(
      error instanceof OAuthConflictError ||
      error instanceof LockLostError ||
      error instanceof LockBusyError
    ))
      throw error
    const usable = current(
      await context.storage.read(context.record),
      refused,
      context.requested,
    )
    if (usable) return usable
    throw error
  }
}

async function refreshHolding(context: GrantContext, refused?: string) {
  const { storage, record } = context
  return storage.lock(record, async (held) => {
    let kept = (await storage.read(record))!
    // Refreshed by another while this one waited for the lock.
    const theirs = current(kept, refused, context.requested)
    if (theirs) return theirs
    let value = kept.value as GrantValue
    paused(value)
    const refreshToken = value.refreshToken
    if (!refreshToken)
      return markLoginRequired(
        context,
        kept,
        'noRefreshToken',
        'the access token expired, and there is no refresh token',
      )
    // Not kept: another gateway sharing the grant may be configured with
    // its client, and still use it.
    if (value.clientId !== context.client.clientId)
      throw new LoginRequiredError(
        'clientChanged',
        `the grant was issued to the client ${value.clientId}, and ${context.client.clientId} is configured now`,
      )
    if (
      value.refreshTokenExpiresAt !== undefined &&
      value.refreshTokenExpiresAt <= Date.now()
    )
      return markLoginRequired(
        context,
        kept,
        'refreshTokenExpired',
        'the refresh token has expired',
      )
    const interrupted = value.inflight !== undefined
    // Say a refresh is under way before sending it: if this process dies or
    // sleeps past its lock, the next holder knows the token may be spent.
    kept = await writeFenced(context, kept, {
      ...value,
      inflight: { startedAt: Date.now() },
    })
    value = kept.value as GrantValue
    // The scope granted, so the server is never asked for more (which many
    // refuse), unless it refused one before.
    let scope =
      value.refreshScope === 'omit' ? undefined : value.scope || context.scope
    let dropped = false
    for (let attempt = 0; ; attempt++) {
      await held.check()
      let tokens: TokenSet
      try {
        tokens = await requestTokens(
          context.server,
          context.client,
          {
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            resource: context.resource,
            scope,
          },
          { timeout: context.timeout ?? TIMEOUT, signal: held.signal },
        )
      } catch (thrown) {
        // A key that cannot sign is the configuration's: not the server's
        // failure, so no pause is kept for it.
        if (thrown instanceof ClientKeyError) throw thrown
        // requestTokens throws nothing else.
        const error = thrown as OAuthTokenError
        if (error.failure === 'unknown' && attempt === 0) continue
        // Servers check the scope before the token, so a refusal of it
        // spent nothing: ask again without one.
        if (scope !== undefined && scopeRefused(error)) {
          scope = undefined
          dropped = true
          continue
        }
        if (error.failure === 'invalidGrant')
          return markLoginRequired(
            context,
            kept,
            'refreshTokenRefused',
            interrupted
              ? 'the authorization server no longer accepts the refresh token (a refresh that was interrupted may have used it)'
              : 'the authorization server no longer accepts the refresh token',
            error.serverError,
          )
        if (error.failure === 'invalidClient') {
          await context.clientRefused?.()
          return markLoginRequired(
            context,
            kept,
            'clientUnknown',
            'the authorization server no longer knows this client',
            error.serverError,
          )
        }
        if (error.failure === 'rejected')
          return markLoginRequired(
            context,
            kept,
            'refreshRefused',
            `the authorization server refused to refresh: ${error.message}`,
            error.serverError,
          )
        // Not answered, or not now: pause before trying again. A refresh
        // whose outcome is unknown keeps its marker; one answered did not
        // spend the token.
        const failures = (value.backoff?.failures ?? 0) + 1
        const { inflight, ...rest } = value
        const until = Date.now() + backoffAfter(failures)
        await writeFenced(context, kept, {
          ...rest,
          ...(error.failure === 'unknown' ? { inflight } : {}),
          backoff: { until, failures, reason: error.message },
        })
        error.retryAt = until
        throw error
      }
      const next: GrantValue = {
        ...unknownOf(value),
        ...fromTokens(value.clientId, tokens),
        // A server that does not rotate keeps the old refresh token good.
        refreshToken: tokens.refreshToken ?? refreshToken,
        refreshTokenExpiresAt: tokens.refreshToken
          ? tokens.refreshTokenExpiresAt
          : value.refreshTokenExpiresAt,
        scope: tokens.scope ?? value.scope,
        ...(dropped ? { refreshScope: 'omit' as const } : {}),
        loggedInAt: value.loggedInAt,
      }
      await saveRefreshed(context, kept, next, refreshToken)
      return next.accessToken
    }
  })
}

// Saves what a refresh got. If the grant moved on meanwhile (this holder
// lost its lock, and another sent the same refresh token, or gave up on
// it), these tokens are kept anyway unless the grant holds newer ones: a
// rotating server has made the spent token worthless, and these the only
// good ones.
async function saveRefreshed(
  context: GrantContext,
  kept: Stored,
  next: GrantValue,
  spent: string,
) {
  try {
    await writeFenced(context, kept, next)
  } catch (error) {
    if (!(error instanceof OAuthConflictError)) throw error
    const now = await context.storage.read(context.record)
    if ((now?.value as GrantValue | undefined)?.refreshToken !== spent)
      throw error
    await writeFenced(context, now!, next)
  }
}

// Marks the grant as needing a login, and says so. The access token is
// kept: it may still be good until it expires.
async function markLoginRequired(
  context: GrantContext,
  kept: Stored,
  code: LoginRequiredCode,
  reason: string,
  serverError?: string,
): Promise<never> {
  const { inflight: _, backoff: __, ...value } = kept.value as GrantValue
  await writeFenced(context, kept, {
    ...value,
    loginRequired: { code, reason, at: Date.now(), serverError },
  })
  throw new LoginRequiredError(code, reason)
}

// A refusal of the scope asked for, as servers word it.
const scopeRefused = (error: OAuthTokenError) =>
  error.failure === 'rejected' &&
  (error.serverError === 'invalid_scope' ||
    error.serverError === 'invalid_request')

// What a grant holds beyond what a login or refresh decides anew: fields a
// later version added, and what this one learned of the server.
function unknownOf(value: unknown) {
  const {
    inflight: _,
    backoff: __,
    loginRequired: ___,
    ...rest
  } = (value ?? {}) as GrantValue
  return rest
}

// Writes over exactly the generation read. A conflict means another holder
// moved the grant on, which only happens if this one lost its lock: what it
// was doing no longer counts.
async function writeFenced(
  context: GrantContext,
  kept: Stored,
  value: GrantValue,
): Promise<Stored> {
  const generation = await context.storage.write(
    context.record,
    value,
    kept.generation,
  )
  return { value, generation }
}

function fromTokens(clientId: string, tokens: TokenSet): GrantValue {
  return {
    clientId,
    tokenType: 'Bearer',
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
    scope: tokens.scope,
    issuedAt: Date.now(),
    expiresAt: tokens.expiresAt,
  }
}

/** A short, one-way name for a token, for logs: never the token itself. */
export const tokenName = (token: string) =>
  createHash('sha256').update(token).digest('hex').slice(0, 12)
