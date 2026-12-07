import { createHash } from 'node:crypto'
import { LockLostError } from './fileLock.js'
import type { AuthServer } from './oauthDiscovery.js'
import {
  OAuthConflictError,
  type OAuthRecord,
  type OAuthStorage,
  type Stored,
} from './oauthStorage.js'
import {
  OAuthTokenError,
  requestTokens,
  type OAuthClientInfo,
  type TokenSet,
} from './oauthTokens.js'

/**
 * A grant as kept in the store: what one user may do at one resource,
 * through one authorization server. Field names are part of the store's
 * format: new ones may be added; none may change meaning.
 */
export interface GrantValue {
  /** The client the grant was issued to: only it can refresh it. */
  clientId: string
  tokenType: 'Bearer'
  accessToken: string
  refreshToken?: string
  /** ms since the epoch; undefined: the server did not say. */
  refreshTokenExpiresAt?: number
  scope?: string
  /** ms since the epoch the access token was granted. */
  issuedAt: number
  /** ms since the epoch; undefined: the server did not say. */
  expiresAt?: number
  /**
   * A refresh sent and not yet answered. Found by the next holder, it
   * means the refresh token may be spent: it is sent again at once (servers
   * that rotate allow a short window for that), and if refused, the user
   * is told an interrupted refresh may have used it.
   */
  inflight?: { startedAt: number }
  /** Refreshing failed for now: not tried again before `until`. */
  backoff?: { until: number; failures: number; reason: string }
  /** Only a new login can help, and why. */
  loginRequired?: { code: LoginRequiredCode; reason: string; at: number }
}

/** Why only a new login can help, for tools: stable, unlike the reason. */
export type LoginRequiredCode =
  | 'not_logged_in'
  | 'no_refresh_token'
  | 'refresh_token_expired'
  | 'refresh_token_refused'
  | 'client_unknown'
  | 'client_changed'
  | 'refresh_refused'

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
  /** Sent with refreshes, for servers that want it (Entra). */
  scope?: string
  /** How long a token request may take, in ms. */
  timeout?: number
}

/** How long before it expires a token is refreshed, at most, in ms. */
export const EARLY = 60_000
/** How long a refresh may take before its outcome counts as unknown. */
const TIMEOUT = 20_000
/** The first pause after a failed refresh, doubled each time, in ms. */
export const BACKOFF = 1000
/** The longest pause between failed refreshes, in ms. */
const LONGEST_BACKOFF = 300_000

// One refresh per grant in this process at a time; the lock keeps
// processes apart.
const refreshing = new Map<string, Promise<string>>()

/**
 * An access token for the grant: the one kept, unless it has expired (or
 * nearly) or the resource just refused it (`refused`), in which case the
 * grant is refreshed first, once, across every process.
 */
export async function accessToken(
  context: GrantContext,
  refused?: string,
): Promise<string> {
  if (context.record.key.issuer !== context.server.issuer)
    throw new Error(
      `The grant for ${context.record.key.issuer} cannot be refreshed at ${context.server.issuer}`,
    )
  const kept = await context.storage.read(context.record)
  const usable = current(kept, refused)
  if (usable) return usable
  paused(kept!.value as GrantValue)
  const key = JSON.stringify(context.record)
  const running = refreshing.get(key)
  if (running) {
    // Its outcome is this caller's too; on success, look again.
    await running
    return accessToken(context, refused)
  }
  const refresh = refreshUnderLock(context, refused).finally(() =>
    refreshing.delete(key),
  )
  refreshing.set(key, refresh)
  return refresh
}

/**
 * Keeps the tokens a login granted, over whatever the grant held: a login
 * is the user's own word, and supersedes any refresh.
 */
export async function saveLogin(
  context: Pick<GrantContext, 'storage' | 'record' | 'client'>,
  tokens: TokenSet,
) {
  const value = fromTokens(context.client.clientId, tokens)
  for (let attempt = 0; ; attempt++) {
    const kept = await context.storage.read(context.record)
    try {
      return await context.storage.write(
        context.record,
        value,
        kept?.generation ?? 0,
      )
    } catch (error) {
      if (!(error instanceof OAuthConflictError) || attempt === 4) throw error
    }
  }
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
function current(kept: Stored | undefined, refused?: string) {
  if (!kept) throw new LoginRequiredError('not_logged_in', 'not logged in yet')
  const value = kept.value as GrantValue
  if (value.loginRequired)
    throw new LoginRequiredError(
      value.loginRequired.code,
      value.loginRequired.reason,
    )
  if (value.accessToken === refused) return undefined
  if (
    value.expiresAt !== undefined &&
    value.expiresAt - Date.now() < early(value)
  )
    return undefined
  return value.accessToken
}

// Throws if refreshing was paused after a failure, and still is.
function paused(value: GrantValue) {
  if (value.backoff && value.backoff.until > Date.now())
    throw new OAuthTokenError(
      'transient',
      `Refreshing is paused until ${new Date(value.backoff.until).toISOString()} after it failed: ${value.backoff.reason}`,
    )
}

async function refreshUnderLock(context: GrantContext, refused?: string) {
  try {
    return await refreshHolding(context, refused)
  } catch (error) {
    // The lock was lost meanwhile and another holder moved the grant on:
    // what it holds now is the answer.
    if (!(
      error instanceof OAuthConflictError || error instanceof LockLostError
    ))
      throw error
    const usable = current(await context.storage.read(context.record), refused)
    if (usable) return usable
    throw error
  }
}

async function refreshHolding(context: GrantContext, refused?: string) {
  const { storage, record } = context
  return storage.lock(record, async (held) => {
    let kept = (await storage.read(record))!
    // Refreshed by another while this one waited for the lock.
    const theirs = current(kept, refused)
    if (theirs) return theirs
    let value = kept.value as GrantValue
    paused(value)
    const refreshToken = value.refreshToken
    if (!refreshToken)
      return markLoginRequired(
        context,
        kept,
        'no_refresh_token',
        'the access token expired, and there is no refresh token',
      )
    if (value.clientId !== context.client.clientId)
      return markLoginRequired(
        context,
        kept,
        'client_changed',
        `the grant was issued to the client ${value.clientId}, and ${context.client.clientId} is configured now`,
      )
    if (
      value.refreshTokenExpiresAt !== undefined &&
      value.refreshTokenExpiresAt <= Date.now()
    )
      return markLoginRequired(
        context,
        kept,
        'refresh_token_expired',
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
            scope: context.scope,
          },
          { timeout: context.timeout ?? TIMEOUT, signal: held.signal },
        )
      } catch (thrown) {
        // requestTokens throws nothing else.
        const error = thrown as OAuthTokenError
        if (error.failure === 'unknown' && attempt === 0) continue
        if (error.failure === 'invalid_grant')
          return markLoginRequired(
            context,
            kept,
            'refresh_token_refused',
            interrupted
              ? 'the authorization server no longer accepts the refresh token (a refresh that was interrupted may have used it)'
              : 'the authorization server no longer accepts the refresh token',
          )
        if (error.failure === 'invalid_client')
          return markLoginRequired(
            context,
            kept,
            'client_unknown',
            'the authorization server no longer knows this client',
          )
        if (error.failure === 'rejected')
          return markLoginRequired(
            context,
            kept,
            'refresh_refused',
            `the authorization server refused to refresh: ${error.message}`,
          )
        // Not answered, or not now: pause before trying again. A refresh
        // whose outcome is unknown keeps its marker; one answered did not
        // spend the token.
        const failures = (value.backoff?.failures ?? 0) + 1
        const { inflight, ...rest } = value
        await writeFenced(context, kept, {
          ...rest,
          ...(error.failure === 'unknown' ? { inflight } : {}),
          backoff: {
            until:
              Date.now() +
              Math.min(BACKOFF * 2 ** (failures - 1), LONGEST_BACKOFF),
            failures,
            reason: error.message,
          },
        })
        throw error
      }
      const next: GrantValue = {
        ...fromTokens(value.clientId, tokens),
        // A server that does not rotate keeps the old refresh token good.
        refreshToken: tokens.refreshToken ?? refreshToken,
        refreshTokenExpiresAt: tokens.refreshToken
          ? tokens.refreshTokenExpiresAt
          : value.refreshTokenExpiresAt,
        scope: tokens.scope ?? value.scope,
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
): Promise<never> {
  const { inflight: _, backoff: __, ...value } = kept.value as GrantValue
  await writeFenced(context, kept, {
    ...value,
    loginRequired: { code, reason, at: Date.now() },
  })
  throw new LoginRequiredError(code, reason)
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
