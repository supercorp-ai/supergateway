import { createHash } from 'node:crypto'
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose'
import { sameIssuer, type AuthServer } from './oauthDiscovery.js'
import { getJson, oauthUrl, printable } from './oauthHttp.js'
import { requestTokens, type OAuthClientInfo } from './oauthTokens.js'
import { userId } from './principal.js'

/**
 * Proving who someone is at an issuer, for the connect page: OpenID
 * Connect's authorization code flow, with PKCE (S256), `state`, a `nonce`
 * and `iss` (RFC 9207) checked, and the ID token checked as a `jwt`
 * server checks access tokens: against the issuer's published keys, with
 * the same algorithms and clock skew. Only who it is (`iss`, and `sub` or
 * the claim `principalClaim` names users by) is read from it; nothing is
 * kept.
 */

/** One sign-in at the issuer, as started. */
export interface IdentityRequest {
  server: AuthServer
  client: OAuthClientInfo
  redirectUri: string
  /** `openid`, and `profile` where the claim naming the user needs it. */
  scope: string
  state: string
  nonce: string
  codeVerifier: string
}

/** Who signed in, once their ID token checks out. */
export interface Identity {
  /** The principal id a `jwt` server gives their access tokens. */
  principal: string
}

/**
 * Why proving who someone is did not complete: they turned it down
 * (`denied`), or anything else (`failed`, said in the message, for the log;
 * never shown on a page).
 */
export class IdentityError extends Error {
  constructor(
    readonly kind: 'denied' | 'failed',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'IdentityError'
  }
}

/**
 * The address the browser is sent to, to sign in at the issuer; with
 * `selectAccount`, the issuer is asked to let the user choose the account
 * rather than go on with the one it has signed in.
 */
export function identityUrl(request: IdentityRequest, selectAccount = false) {
  const url = new URL(request.server.authorizationEndpoint!)
  const q = url.searchParams
  q.set('response_type', 'code')
  q.set('client_id', request.client.clientId)
  q.set('redirect_uri', request.redirectUri)
  q.set('scope', request.scope)
  q.set('state', request.state)
  q.set('nonce', request.nonce)
  if (selectAccount) q.set('prompt', 'select_account')
  q.set(
    'code_challenge',
    createHash('sha256').update(request.codeVerifier).digest('base64url'),
  )
  q.set('code_challenge_method', 'S256')
  return url.href
}

/**
 * Who the issuer says signed in, from what it sent back (`params`, whose
 * `state` the caller has matched): the code exchanged, and the ID token it
 * brings checked.
 */
export async function identityOf(
  request: IdentityRequest,
  params: URLSearchParams,
  check: {
    /**
     * The configured issuer the user's access tokens are checked against:
     * the principal is made from it, as the access-token check makes it,
     * so that how either token spells the issuer does not change who
     * someone is.
     */
    issuer: string
    algorithms: string[]
    clockSkew: number
    /** The claim naming the user, if not `sub`. */
    principalClaim?: string
    /**
     * The issuer's keys, as `jwt.jwksUrl` says, if it says: where the
     * access tokens' keys are, so the ID token's too.
     */
    jwksUrl?: string
  },
): Promise<Identity> {
  const { server, client } = request
  // What the issuer sent is logged: shown as `printable`, and only so much.
  const error = params.get('error')
  if (error !== null) {
    const description = params.get('error_description')
    throw new IdentityError(
      error === 'access_denied' ? 'denied' : 'failed',
      `${server.issuer} did not sign the user in (${printable(error).slice(0, 100)}${description === null ? '' : `: ${printable(description).slice(0, 200)}`})`,
    )
  }
  // RFC 9207: an answer from another server (a mix-up) is refused.
  const iss = params.get('iss')
  if (iss !== null ? !sameIssuer(iss, server.issuer) : server.sendsIssuer)
    throw new IdentityError(
      'failed',
      `The sign-in came back from ${iss === null ? 'an unnamed server' : printable(iss).slice(0, 200)}, not ${server.issuer}`,
    )
  const code = params.get('code')
  if (!code)
    throw new IdentityError(
      'failed',
      `The sign-in came back from ${server.issuer} without a code`,
    )
  let idToken: string | undefined
  try {
    ;({ idToken } = await requestTokens(server, client, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: request.redirectUri,
      code_verifier: request.codeVerifier,
    }))
  } catch (cause) {
    throw new IdentityError('failed', (cause as Error).message, { cause })
  }
  if (idToken === undefined)
    throw new IdentityError(
      'failed',
      `${server.issuer} sent no ID token: it may not be an OpenID Connect provider`,
    )
  const keys = await keysOf(server, check.jwksUrl)
  const bare = server.issuer.replace(/\/$/, '')
  let payload: Awaited<ReturnType<typeof jwtVerify>>['payload']
  try {
    ;({ payload } = await jwtVerify(idToken, keys, {
      algorithms: check.algorithms,
      issuer: [bare, `${bare}/`],
      audience: client.clientId,
      clockTolerance: check.clockSkew / 1000,
      requiredClaims: ['exp', 'iat', 'sub'],
    }))
  } catch (cause) {
    throw new IdentityError(
      'failed',
      `The ID token ${server.issuer} sent does not check out: ${(cause as Error).message}`,
      { cause },
    )
  }
  // OpenID Connect Core §3.1.3.7: the nonce sent, and, among several
  // audiences, this client as the one it was issued to.
  if (payload.nonce !== request.nonce)
    throw new IdentityError(
      'failed',
      `The ID token ${server.issuer} sent is not for this sign-in (its nonce differs)`,
    )
  if (
    Array.isArray(payload.aud) &&
    (payload.aud.length > 1 || payload.azp !== undefined) &&
    payload.azp !== client.clientId
  )
    throw new IdentityError(
      'failed',
      `The ID token ${server.issuer} sent names several audiences, and was issued to another client`,
    )
  if (typeof payload.sub !== 'string' || payload.sub === '')
    throw new IdentityError(
      'failed',
      `The ID token ${server.issuer} sent names no subject`,
    )
  const claim = check.principalClaim ?? 'sub'
  const subject = payload[claim]
  if (typeof subject !== 'string' || subject === '')
    throw new IdentityError(
      'failed',
      `The ID token ${server.issuer} sent names no ${claim}, the claim "principalClaim" names users by`,
    )
  return { principal: userId(check.issuer, subject) }
}

// The issuer's published keys, fetched for this sign-in: one is rare
// enough not to keep them. Configured, they are where `jwksUrl` says
// (checked as OAuth's URLs are when the config was read), as for access
// tokens; else where its metadata says.
async function keysOf(server: AuthServer, jwksUrl: string | undefined) {
  try {
    let url: URL
    if (jwksUrl !== undefined) url = new URL(jwksUrl)
    else {
      if (server.jwksUri === undefined)
        throw new Error('its metadata names no jwks_uri')
      url = oauthUrl(server.jwksUri, 'jwks_uri', new URL(server.issuer))
    }
    const answer = await getJson(url, 'JWKS')
    if (answer.status !== 200 || !Array.isArray(answer.body?.keys))
      throw new Error(`${url.href} answered ${answer.status} without a key set`)
    return createLocalJWKSet(answer.body as unknown as JSONWebKeySet)
  } catch (cause) {
    throw new IdentityError(
      'failed',
      `Could not get the keys of ${server.issuer} to check its ID token with: ${(cause as Error).message}`,
      { cause },
    )
  }
}
