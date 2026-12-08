import { createHash } from 'node:crypto'

/**
 * Who a request is from, once an inbound check has said (OAUTH-FUTURE B7,
 * SEP-2624's shape). `id` is stable across versions and credential formats:
 * the same user arriving with another kind of token later keeps it. Never
 * an email, a session id or a token.
 *
 * The gateway's to say: a hook is given it frozen, and can't change it.
 */
export interface Principal {
  /**
   * The same for every token of one issuer and subject, whatever its type:
   * a claim that changes never changes who someone is. Its prefix names how
   * it was made (see userId), not the type.
   */
  readonly id: string
  /**
   * A hint, best effort: `service` for a token a client got for itself, with
   * no user, as the issuers this version knows mark one; else `user`. Later
   * versions may recognize more issuers' markers, and add types
   * (`anonymous` is reserved), so a hook should treat a type it doesn't
   * know as no one in particular, and never decide access by it alone.
   */
  readonly type: 'user' | 'service' | 'anonymous' | (string & {})
  /** The token's own `iss`, as sent (the id is made from the configured one). */
  readonly issuer: string
  /**
   * Its `sub`, or the claim `jwt.principalClaim` names users by: unique
   * only per issuer.
   */
  readonly subject: string
  /** The token's claims, as verified. */
  readonly claims?: Readonly<Record<string, unknown>>
}

/**
 * The id of a token's principal, user or service: `user:` and the hex
 * SHA-256 of a versioned tag, the issuer and the subject (unique only per
 * issuer), each after a NUL. A configured issuer never holds one, so no two
 * pairs give one id. `user:` names this scheme, kept for every token's
 * principal so that ids never change; another scheme takes another prefix.
 *
 * The issuer is the configured one the token matched, not the token's own
 * `iss`, with one trailing slash taken off: that, and only that, is how two
 * spellings of one issuer are told to be one (as `sameIssuer` compares), so
 * a token sent with either spelling, or an issuer that changes which one it
 * sends, keeps every user's id and the grants kept under it. Nothing else
 * (case, a default port, a scheme) is changed: a later issuer alias maps
 * its tokens to the configured issuer before this, never to another id.
 */
export const userId = (issuer: string, subject: string) =>
  `user:${createHash('sha256')
    .update(`sg-principal-v1\0${issuer.replace(/\/$/, '')}\0${subject}`)
    .digest('hex')}`
