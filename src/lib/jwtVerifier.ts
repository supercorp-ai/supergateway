import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  errors,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from 'jose'
import type { Logger } from '../types.js'
import type { InboundJwt, Refusal, TokenVerdict } from './inboundAuth.js'
import { getJson, oauthUrl } from './oauthHttp.js'
import { authServerMetadata, sameIssuer } from './oauthDiscovery.js'
import { userId } from './principal.js'

/**
 * Checks the access tokens a `jwt` server is sent, with `jose`, loaded only
 * when one is configured. A token passes only if every check does:
 *
 * - a JWT, of a sane size, signed with an allowed asymmetric algorithm by a
 *   key the issuer publishes (never a key the token carries or points at);
 * - from a configured issuer (`iss`, compared as discovery compares, a
 *   trailing slash aside), for this server (`aud`), with an expiry (`exp`)
 *   that has not passed, not before its `nbf` or issued in the future (each
 *   within `clockSkew`), naming a subject (`sub`);
 * - not an ID token (see idToken);
 * - with every required scope (else 403 `insufficient_scope`, so the client
 *   can ask for more).
 *
 * When the issuer's keys can't be had, the answer is 503, not 401: a 401
 * tells clients to throw away tokens that may be good and sign in again.
 */

/** The longest token looked at; Node refuses headers past 16 KiB anyway. */
export const MAX_TOKEN = 8192
/** ms a fetched key set is used before it is fetched again. */
export const KEYS_MAX_AGE = 600000
/** ms between fetches for a key not in the set (RFC 7517 rotation). */
export const KEYS_COOLDOWN = 30000
/** ms between attempts while no keys have been had at all. */
export const KEYS_RETRY = 5000
/** ms keys may be used past their age while the issuer can't be reached. */
export const KEYS_STALE = 86400000
/** Seconds a client is told to wait when keys can't be had. */
export const RETRY_AFTER = 30

// Three base64url parts, the signature never empty: anything else is no
// signed JWT (an opaque token, a key, a JWE), and costs no key fetch.
const COMPACT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

const invalid = (reason: string): { refusal: Refusal } => ({
  refusal: { status: 401, error: 'invalid_token', reason },
})

const unavailable = (reason: string): { refusal: Refusal } => ({
  refusal: { status: 503, reason, retryAfter: RETRY_AFTER },
})

/**
 * A key set could not be had, and none is kept that may still be used. Why
 * is logged where it happened, and never told to the client: it names the
 * issuer's URLs and what they answered.
 */
class KeysUnavailable extends Error {}

/** A token refused by a check of ours, for the reason given. */
class Refused extends Error {}

type Keys = ReturnType<typeof createLocalJWKSet>

/**
 * One issuer's published keys (JWKS), fetched as every OAuth request is
 * (oauthHttp.ts), and kept per URL.
 */
class KeySet {
  private keys?: { set: Keys; at: number }
  // When the last fetch ended, not began: one that hung until its timeout
  // is not tried again at once.
  private tried = -Infinity
  private fetching?: Promise<void>
  /** Why the last fetch failed; undefined after one that worked. */
  failure?: string

  constructor(
    private readonly url: URL,
    private readonly logger: Logger,
    private readonly now: () => number,
  ) {}

  /**
   * The keys to check with. They are fetched again when older than their
   * age, or when a token names a key not among them (`unknown`), but never
   * sooner than the cooldown since the last fetch ended, however many
   * tokens ask; and kept past their age while fetching fails, for a day.
   * Keys that may still be used are, at once, any fetch going on meanwhile:
   * only a token naming a key not among them waits for one, so no token,
   * however made, can hold up the others.
   */
  async lookup(now: number, unknown = false): Promise<Keys> {
    const age = this.keys ? now - this.keys.at : Infinity
    const wait = this.keys ? KEYS_COOLDOWN : KEYS_RETRY
    if ((age >= KEYS_MAX_AGE || unknown) && now - this.tried >= wait)
      this.fetching ??= this.fetch().finally(() => {
        this.tried = this.now()
        this.fetching = undefined
      })
    if (age < KEYS_STALE && !unknown) return this.keys!.set
    await this.fetching
    // Only after a fetch that failed: keys that worked are newer than the
    // cooldown since it, and one is always tried with none.
    if (!this.keys || now - this.keys.at >= KEYS_STALE)
      throw new KeysUnavailable()
    return this.keys.set
  }

  private async fetch() {
    try {
      const answer = await getJson(this.url, 'JWKS')
      if (answer.status !== 200 || !Array.isArray(answer.body?.keys))
        throw new Error(`it answered ${answer.status} without a key set`)
      this.keys = {
        set: createLocalJWKSet(answer.body as unknown as JSONWebKeySet),
        at: this.now(),
      }
      this.failure = undefined
    } catch (error) {
      const failure = (error as Error).message
      // Said once until it changes or a fetch works: not per request.
      if (failure !== this.failure)
        this.logger.error(
          `Could not fetch the keys to check access tokens with from ${this.url.href}: ${failure}`,
        )
      this.failure = failure
    }
  }
}

/** One server's check, with the keys it has fetched. */
export class JwtVerifier {
  // Key sets by URL, and each issuer's key set URL as its metadata says,
  // once found (a new jwks_uri is rare enough to take a restart), with the
  // last failure to find it, said once.
  private readonly keySets = new Map<string, KeySet>()
  private readonly issuerKeys = new Map<
    string,
    { found: Promise<URL>; failedAt: number }
  >()
  private readonly told = new Map<string, string>()

  constructor(
    private readonly jwt: InboundJwt,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  async verify(authorization: string | undefined): Promise<TokenVerdict> {
    const token = bearerOf(authorization)
    // No token: the challenge alone, which says where to get one.
    if (token === undefined)
      return { refusal: { status: 401, reason: 'no access token was sent' } }
    if (token.length > MAX_TOKEN) return invalid('the token is too long')
    let header: ReturnType<typeof decodeProtectedHeader>
    let claims: JWTPayload
    try {
      if (!COMPACT.test(token)) throw new Error()
      header = decodeProtectedHeader(token)
      claims = decodeJwt(token)
    } catch {
      return invalid('the token is not a signed JWT')
    }
    // Checked before any key is fetched for it: what is plainly not for
    // this server costs nothing more.
    if (
      typeof header.alg !== 'string' ||
      !this.jwt.algorithms.includes(header.alg)
    )
      return invalid('the token is signed with an algorithm not accepted')
    const iss = claims.iss
    const issuer =
      typeof iss === 'string'
        ? this.jwt.issuers.find((one) => sameIssuer(one, iss))
        : undefined
    if (issuer === undefined)
      return invalid('the token is from an issuer not accepted')
    if (!this.forUs(claims.aud))
      return invalid('the token is not for this server')
    const now = this.now()
    let set: KeySet
    let payload: JWTPayload
    try {
      set = await this.keySet(issuer, now)
      payload = await this.checked(token, await set.lookup(now), issuer, now)
    } catch (error) {
      if (error instanceof KeysUnavailable)
        return unavailable("the issuer's keys can't be had")
      if (!(error instanceof errors.JWKSNoMatchingKey))
        return invalid(said(error))
      // A key not seen yet, as when the issuer rotates: fetched once more.
      try {
        payload = await this.checked(
          token,
          await set!.lookup(now, true),
          issuer,
          now,
        )
      } catch (again) {
        // The keys found a moment ago are still there: only the fetch for
        // the new one can have failed, and then the key may well be good.
        if (set!.failure !== undefined)
          return unavailable(
            "the token is signed with a key not yet seen, and the issuer's keys can't be had",
          )
        return invalid(said(again))
      }
    }
    return this.passed(payload, issuer)
  }

  // Whether the token is for one of the audiences, as `aud` may say it.
  private forUs(aud: unknown) {
    const named =
      typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : []
    return named.some((one) => this.jwt.audiences.includes(one as string))
  }

  // The issuer's keys: configured, or where its metadata says. Metadata
  // not found is looked for again, but not sooner than KEYS_RETRY.
  private async keySet(issuer: string, now: number): Promise<KeySet> {
    let url: URL
    // Checked as OAuth's URLs are when the config was read.
    if (this.jwt.jwksUrl) url = new URL(this.jwt.jwksUrl)
    else {
      let known = this.issuerKeys.get(issuer)
      if (!known || now - known.failedAt >= KEYS_RETRY) {
        const entry = { found: jwksUriOf(issuer), failedAt: Infinity }
        // From when it failed: a lookup that hung until its timeout is
        // not tried again at once.
        entry.found.catch(() => {
          entry.failedAt = this.now()
        })
        this.issuerKeys.set(issuer, (known = entry))
      }
      try {
        url = await known.found
        this.told.delete(issuer)
      } catch (error) {
        const failure = (error as Error).message
        // Said once until it changes: not per request.
        if (this.told.get(issuer) !== failure)
          this.logger.error(
            `Could not find the keys of ${issuer} to check access tokens with: ${failure}`,
          )
        this.told.set(issuer, failure)
        throw new KeysUnavailable()
      }
    }
    let set = this.keySets.get(url.href)
    if (!set) {
      set = new KeySet(url, this.logger, this.now)
      this.keySets.set(url.href, set)
    }
    return set
  }

  // The token's claims, if its signature and times hold. Its algorithm,
  // issuer and audience were checked before its keys were fetched, on the
  // very header and claims the signature covers; jose checks them again,
  // so that nothing rests on that order alone.
  private async checked(
    token: string,
    keys: Keys,
    issuer: string,
    now: number,
  ) {
    const bare = issuer.replace(/\/$/, '')
    const { payload, protectedHeader } = await jwtVerify(token, keys, {
      algorithms: this.jwt.algorithms,
      issuer: [bare, `${bare}/`],
      audience: this.jwt.audiences,
      clockTolerance: this.jwt.clockSkew / 1000,
      requiredClaims: ['exp', 'sub'],
      currentDate: new Date(now),
    })
    // jose looks at `iat` only with a maximum age; it has checked that it
    // is a number, if there is one.
    if (
      payload.iat !== undefined &&
      payload.iat > (now + this.jwt.clockSkew) / 1000
    )
      throw new Refused('the token was issued in the future')
    if (typeof payload.sub !== 'string' || payload.sub === '')
      throw new Refused('the token names no subject')
    if (idToken(protectedHeader.typ, payload))
      throw new Refused('the token is an ID token, not an access token')
    const claim = this.jwt.principalClaims?.accessToken
    if (claim !== undefined && !named(payload[claim]))
      throw new Refused(
        `the token names no ${claim}, the claim "principalClaim" names users by`,
      )
    return payload
  }

  // `issuer` is the configured one the token matched: the id is made from
  // it, so that how the token spells it does not change who someone is.
  private passed(payload: JWTPayload, issuer: string): TokenVerdict {
    const scopes = scopesOf(payload)
    const missing = this.jwt.requiredScopes.filter(
      (one) => !scopes.includes(one),
    )
    if (missing.length)
      return {
        refusal: {
          status: 403,
          error: 'insufficient_scope',
          reason: `the token lacks the scope ${missing.join(' ')}`,
        },
      }
    const clientId = [payload.client_id, payload.azp].find(
      (one): one is string => typeof one === 'string',
    )
    // `sub`, or the claim users are named by instead.
    const subject = payload[
      this.jwt.principalClaims?.accessToken ?? 'sub'
    ] as string
    return {
      auth: {
        principal: {
          id: userId(issuer, subject),
          type: isService(payload) ? 'service' : 'user',
          issuer: payload.iss!,
          subject,
          claims: payload,
        },
        scopes,
        ...(clientId !== undefined && { clientId }),
      },
      expires: payload.exp! * 1000 + this.jwt.clockSkew,
    }
  }
}

// A claim that can name someone: a string, not empty.
const named = (value: unknown) => typeof value === 'string' && value !== ''

/**
 * The token in an `Authorization` header, read by its scheme (RFC 9110
 * §11.4), so that other schemes (DPoP) can be told apart later: only
 * `Bearer` is taken, in any case. Undefined when there is none.
 */
export function bearerOf(authorization: string | undefined) {
  const match = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)(?:[ \t]+(.*))?$/.exec(
    authorization ?? '',
  )
  if (!match || match[1].toLowerCase() !== 'bearer') return undefined
  return (match[2] ?? '').trim() || undefined
}

/**
 * Whether a token is one a client got for itself, with no user (a client
 * credentials grant), as each issuer documents marking one: each a claim of
 * the signed token, so no client can forge it. A hint, not a check: an
 * issuer not known here gives `user`. Keycloak is not among them: it marks
 * a service account only by convention (a `service-account-` user name).
 */
function isService(payload: JWTPayload) {
  const { sub, client_id } = payload
  return (
    // RFC 9068 §2.2: "the value of 'sub' SHOULD correspond to an identifier
    // the authorization server uses to indicate the client application".
    client_id === sub ||
    // Okta: `cid` is "Client ID of the client that requested the access
    // token", and a client credentials token's `sub` is that client ID.
    // developer.okta.com/docs/api/openapi/okta-oauth/guides/overview
    payload.cid === sub ||
    // Auth0's own profile: `gty`, the grant type. Its RFC 9068 profile has
    // no `gty`, and for a client credentials token `sub` is the client ID
    // with "@clients". auth0.com/docs/secure/tokens/access-tokens/access-token-profiles
    payload.gty === 'client-credentials' ||
    (typeof client_id === 'string' && sub === `${client_id}@clients`) ||
    // Entra: `idtyp` "is `app` when the token is an app-only token", where
    // the API asked for it; without it, Microsoft's own check: `oid` (the
    // caller) is `sub` only in an app-only token, a user's `sub` being
    // pairwise. learn.microsoft.com/entra/identity-platform/optional-claims-reference,
    // learn.microsoft.com/entra/identity-platform/scenario-protected-web-api-verification-scope-app-roles
    payload.idtyp === 'app' ||
    payload.oid === sub
  )
}

/**
 * Whether a token is an OpenID Connect ID token, which says who signed in
 * to a client, and is no access token: whoever holds one (any front end the
 * user signed in to, its logs) must not call as them. Its issuer and
 * audience can't tell it apart: Entra v2 names the API's client id as an
 * access token's `aud`, as Keycloak and Cognito setups often do, and that
 * is an ID token's `aud` when the client is the API's own registration.
 *
 * Said outright, an ID token is refused however else it is marked: the
 * header's `typ` `id_token+jwt` (RFC 8725 §3.11 explicit typing),
 * Keycloak's `typ` claim `ID` (in any case), Cognito's `token_use` `id`.
 *
 * Else what only an ID token carries: the login's `nonce`, and the hashes
 * of what came with it (`at_hash`, `c_hash`, `s_hash`; OpenID Connect Core
 * §3.1.3.6, §3.3.2.11). Unless the token says it is an access token: the
 * header's `typ` `at+jwt` (RFC 9068), Keycloak's `typ` `Bearer` or `DPoP`,
 * Cognito's `token_use` `access`, since Keycloak before 25 (and later, with its
 * "nonce backwards compatible" mapper) copies `nonce` into access tokens.
 *
 * Not refused, since real access tokens have them: a header `typ` other
 * than `at+jwt` (Entra always sends `JWT`, Okta and Cognito none, Auth0
 * `JWT` unless its RFC 9068 profile is chosen), and an `aud` that is a
 * client id; nor anything in the header but `typ` (Microsoft Graph's
 * tokens have a header `nonce`). An ID token marked by none of these
 * (Entra's without a nonce, Google's for a service) passes, as before.
 * Every ID token is kept out by `requiredScopes`, since an ID token
 * carries no `scope` or `scp`, or by an `audience` that is an API
 * registered apart from the clients users sign in to.
 */
function idToken(typ: unknown, payload: JWTPayload) {
  // A media type, in any case, "application/" left out or not (RFC 7515
  // §4.1.9).
  const type =
    typeof typ === 'string'
      ? typ.toLowerCase().replace(/^application\//, '')
      : undefined
  // Keycloak's claim, in any case: `DPoP` for a token bound to a key.
  const claimed =
    typeof payload.typ === 'string' ? payload.typ.toLowerCase() : undefined
  if (type === 'id_token+jwt' || claimed === 'id' || payload.token_use === 'id')
    return true
  const access =
    type === 'at+jwt' ||
    claimed === 'bearer' ||
    claimed === 'dpop' ||
    payload.token_use === 'access'
  return (
    !access &&
    ['nonce', 'at_hash', 'c_hash', 's_hash'].some(
      (claim) => payload[claim] !== undefined,
    )
  )
}

// Scopes as RFC 9068 (`scope`, space-separated) or Entra (`scp`) say them.
function scopesOf(payload: JWTPayload) {
  const listed = typeof payload.scope === 'string' ? payload.scope : payload.scp
  if (typeof listed === 'string') return listed.split(' ').filter(Boolean)
  return Array.isArray(listed)
    ? listed.filter((one): one is string => typeof one === 'string')
    : []
}

// Where an issuer's metadata says its keys are.
async function jwksUriOf(issuer: string): Promise<URL> {
  const found = await authServerMetadata(issuer, new URL(issuer))
  if (!found)
    throw new Error(
      `${issuer} publishes no metadata to find its keys by; set "jwksUrl" in "jwt"`,
    )
  if (found.jwksUri === undefined)
    throw new Error(
      `the metadata of ${issuer} names no jwks_uri; set "jwksUrl" in "jwt"`,
    )
  // Checked here, not by discovery, which signing in to upstream servers
  // shares and which a jwks_uri it never uses must not break.
  return oauthUrl(found.jwksUri, 'jwks_uri', new URL(issuer))
}

// What was wrong, in words that hold nothing of the token's own.
function said(error: unknown): string {
  if (error instanceof errors.JWTExpired) return 'the token has expired'
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.reason === 'missing')
      return error.claim === 'exp'
        ? 'the token has no expiry'
        : `the token has no "${error.claim}" claim`
    if (error.claim === 'nbf') return 'the token is not valid yet'
    return `the token's "${error.claim}" claim is not valid`
  }
  if (error instanceof errors.JWSSignatureVerificationFailed)
    return 'the token signature does not verify'
  if (error instanceof errors.JWKSNoMatchingKey)
    return 'the token is signed with a key the issuer does not publish'
  if (error instanceof Refused) return error.message
  return 'the token is not valid'
}
