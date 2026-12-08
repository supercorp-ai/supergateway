import { createHash } from 'node:crypto'

/**
 * Who a request is from, once an inbound check has said (OAUTH-FUTURE B7,
 * SEP-2624's shape). `id` is stable across versions and credential formats:
 * the same user arriving with another kind of token later keeps it. Never
 * an email, a session id or a token.
 *
 * `type` says what kind of principal: `service` for a token a client got
 * for itself, with no user (its `sub` is its `client_id`, RFC 9068 §2.2),
 * else `user`. `anonymous` is reserved: no version gives it yet.
 */
export interface Principal {
  /**
   * The same for every token of one issuer and subject, whatever its type:
   * a claim that changes never changes who someone is. Its prefix names how
   * it was made (see userId), not the type.
   */
  id: string
  type: 'user' | 'service' | 'anonymous'
  /** The token's `iss`. */
  issuer: string
  /** Its `sub`: unique only per issuer. */
  subject: string
  /** The token's claims, as verified. */
  claims?: Record<string, unknown>
}

/**
 * The id of a token's principal, user or service: `user:` and the hex
 * SHA-256 of a versioned tag, the issuer and the subject (unique only per
 * issuer), each after a NUL. A configured issuer never holds one, so no two
 * pairs give one id. `user:` names this scheme, kept for every token's
 * principal so that ids never change; another scheme takes another prefix.
 */
export const userId = (issuer: string, subject: string) =>
  `user:${createHash('sha256')
    .update(`sg-principal-v1\0${issuer}\0${subject}`)
    .digest('hex')}`
