import { createHash } from 'node:crypto'

/**
 * Who a request is from, once an inbound check has said (OAUTH-FUTURE B7,
 * SEP-2624's shape). `id` is stable across versions and credential formats:
 * the same user arriving with another kind of token later keeps it. Never
 * an email, a session id or a token.
 *
 * Only `user` is given in this version; later ones may add other types, so
 * a hook should treat one it doesn't know as no one in particular.
 */
export interface Principal {
  id: string
  type: 'user'
  /** The token's `iss`. */
  issuer: string
  /** Its `sub`: unique only per issuer. */
  subject: string
  /** The token's claims, as verified. */
  claims?: Record<string, unknown>
}

/**
 * A user's id: `user:` and the hex SHA-256 of a versioned tag, the issuer
 * and the subject (unique only per issuer), each after a NUL. A configured
 * issuer never holds one, so no two pairs give one id.
 */
export const userId = (issuer: string, subject: string) =>
  `user:${createHash('sha256')
    .update(`sg-principal-v1\0${issuer}\0${subject}`)
    .digest('hex')}`
