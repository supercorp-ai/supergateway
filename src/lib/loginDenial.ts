import { randomUUID } from 'node:crypto'
import {
  McpError,
  type JSONRPCRequest,
} from '@modelcontextprotocol/sdk/types.js'

/**
 * The JSON-RPC error code of a request the gateway could not make because
 * its remote server needs a login. Outside JSON-RPC's reserved range, as MCP
 * asks of applications: `-32001` there already means a timeout, an unknown
 * session or a refused API key, and keeps meaning that.
 */
export const LOGIN_REQUIRED = -31401

/** How long a request waits for a login before it is answered without, in ms. */
export const LOGIN_WAIT = 45_000

/** MCP's own error (2025-11-25) for "the user must open this address". */
const URL_ELICITATION_REQUIRED = -32042

/**
 * Exactly why, as one code: the same list in a denial (`code`), in
 * `status()` (`code`) and in the log. Kept from version to version; more may
 * be added, so handle one you do not know by its category (a denial's
 * `reason`, a status's `state`).
 *
 * Someone has to sign in (a denial's `loginRequired`, a status's
 * `loginRequired`):
 * - `notLoggedIn`: nobody has signed in yet;
 * - `noRefreshToken`: the token expired, and the server gave no refresh
 *   token;
 * - `refreshTokenExpired`: the refresh token's own lifetime ended;
 * - `refreshTokenRefused`: the server no longer takes the refresh token;
 * - `clientUnknown`: the server no longer knows the gateway's client;
 * - `clientChanged`: the login is another client's than the one configured;
 * - `refreshRefused`: the server refused to refresh, for another reason;
 * - `requestChanged`: the gateway is configured to ask for more, or for
 *   something else, than the login was given;
 * - `scopeRequired`: the server asked for more scopes than the token has.
 *
 * Signing in would not help:
 * - `tokenRejected`: the server refused a token just issued for it;
 * - `loginFailed`: signing in cannot work as configured, or was refused
 *   (`message` and a status's `error` say why);
 * - `userRequired`: the server signs in each user (`tokenSharing: "user"`),
 *   and the request came from no user (with an API key, say).
 *
 * Failed for now (a denial's `loginFailed`, a status's `paused`):
 * - `refreshFailed`: refreshing the token failed, and waits until
 *   `retryAt`;
 * - `tokenRequestFailed`: a client that is its own account could not get a
 *   token, and waits until `retryAt`;
 * - `unavailable`: a server, or the token store, could not answer just then:
 *   asking again may work.
 */
export type LoginCode =
  | 'notLoggedIn'
  | 'noRefreshToken'
  | 'refreshTokenExpired'
  | 'refreshTokenRefused'
  | 'clientUnknown'
  | 'clientChanged'
  | 'refreshRefused'
  | 'requestChanged'
  | 'scopeRequired'
  | 'tokenRejected'
  | 'loginFailed'
  | 'userRequired'
  | 'refreshFailed'
  | 'tokenRequestFailed'
  | 'unavailable'

/**
 * Why a request was answered without being made, as clients get it in the
 * error's `data.supergateway`. The field names, `reason` and `code` values
 * are kept from version to version; the English `message` is not.
 */
export interface LoginDenial {
  /**
   * - `loginRequired`: someone has to sign in, at `url`;
   * - `loginFailed`: signing in cannot start or did not work (`message`
   *   says why: a setting, the server's refusal);
   * - `tokenRejected`: the server refused the token its authorization server
   *   just issued, which another login would not change;
   * - `userRequired`: the server signs in each user (`tokenSharing:
   *   "user"`), and the request came without one (with an API key, say):
   *   only a request with a user's access token can reach it.
   *
   * More may be added: handle one you do not know as `loginRequired`.
   */
  reason: 'loginRequired' | 'loginFailed' | 'tokenRejected' | 'userRequired'
  /** Exactly why (see LoginCode). */
  code?: LoginCode
  message: string
  /**
   * Where to sign in: the authorization server's page, or, for a server
   * that signs in each user, the gateway's connect page for this user.
   */
  url?: string
  /** A device login's code, to enter at `url`. */
  userCode?: string
  /** When the login stops waiting (ISO 8601). */
  expiresAt?: string
  /** The server's name in the gateway's configuration. */
  server?: string
  /** The authorization server signed in to. */
  issuer?: string
  resource?: string
}

/** A request answered with a login denial. */
export class LoginDenialError extends McpError {
  constructor(readonly denial: LoginDenial) {
    super(LOGIN_REQUIRED, denial.message, { supergateway: denial })
    this.name = 'LoginDenialError'
  }
}

/**
 * The error as the client takes it best: a client that declared it can send
 * its user to an address (`elicitation.url`) gets MCP's own error for that;
 * any other gets ours.
 */
export function deliveredTo(error: unknown, initialize?: JSONRPCRequest) {
  if (!(error instanceof LoginDenialError) || !error.denial.url) return error
  const params = initialize?.params as
    { capabilities?: { elicitation?: { url?: unknown } } } | undefined
  if (!params?.capabilities?.elicitation?.url) return error
  const { denial } = error
  return new McpError(URL_ELICITATION_REQUIRED, denial.message, {
    elicitations: [
      {
        mode: 'url',
        elicitationId: randomUUID(),
        url: denial.url,
        message: denial.message,
      },
    ],
    supergateway: denial,
  })
}

/** Whether an error is a login denial, as delivered to any client. */
export const isLoginDenial = (error: unknown) =>
  error instanceof McpError &&
  (error.data as { supergateway?: unknown } | undefined)?.supergateway !==
    undefined

/**
 * Where signing in to one remote server stands, for `status()`. Every union
 * here is open: more states, codes and ways of registering may be added,
 * so handle one you do not know as its nearest general case (a state as
 * `loginRequired`, a code by its state).
 */
export interface LoginStatus {
  /**
   * - `none`: the server has not asked for a token (no `code`);
   * - `authorized`: a token is in use;
   * - `refreshing`: the token is being refreshed;
   * - `paused`: getting a token failed for now (the server could not be
   *   reached, or could not answer), and is not tried again before
   *   `retryAt`;
   * - `loginRequired`: the server asked and there is no token to give, so
   *   someone has to sign in (at `url`, once a login is under way; a health
   *   check starts none), or signing in failed in a way another try would
   *   repeat (`error`). A failure that may pass (a server down or busy, the
   *   token store held up by another) never makes it so: the state stays
   *   what it was, or `paused` while asking again waits.
   *
   * A server that signs in each user (`tokenSharing: "user"`) has no login
   * of the gateway's own: `none`, and how its users' logins stand is
   * counted in `users`.
   */
  state: 'none' | 'authorized' | 'refreshing' | 'paused' | 'loginRequired'
  /**
   * Exactly why (see LoginCode): beside `loginRequired`, one of those that
   * need someone to sign in, or `tokenRejected`, `loginFailed`; beside
   * `paused`, `refreshFailed` or `tokenRequestFailed` (`error` says why).
   */
  code?: LoginCode
  /** `user`: the server signs in each user with their own account. */
  tokenSharing?: 'user'
  /** When the token in use expires, if the server said (ISO 8601). */
  expiresAt?: string
  /** When getting a token is tried again, while `paused` (ISO 8601). */
  retryAt?: string
  url?: string
  userCode?: string
  error?: string
  /** The resource the token is for, once the server has said. */
  resource?: string
  /**
   * How the client signing in was had, once known: `preRegistered`
   * (`clientId`), `cimd` (a client metadata document: `clientMetadataUrl`,
   * or supergateway's own where none is set), or `dcr` (registered by the
   * gateway itself).
   */
  registration?: 'preRegistered' | 'cimd' | 'dcr'
  /**
   * With `tokenSharing: "user"`: the users the gateway currently tracks
   * (see UserViews), and how many of them stand where; the rest are `none`.
   */
  users?: UserLoginCounts
}

/** How a per-user server's logins stand, in counts of users. */
export interface UserLoginCounts {
  total: number
  authorized: number
  refreshing: number
  paused: number
  loginRequired: number
}

/**
 * What the library's `onLogin` is told, by `type`. Only `prompt` now; more
 * types will be added (a login completed, a refresh failed, a login
 * revoked), each with its own fields: ignore a type you do not know.
 */
export type LoginEvent = LoginPromptEvent

/** `prompt`: a login needs the user, who must be shown where to go. */
export interface LoginPromptEvent {
  type: 'prompt'
  /** The server's name in the gateway's configuration. */
  server: string
  /** The authorization server to sign in to. */
  issuer: string
  /** The resource the login is for, once the server has said. */
  resource?: string
  /**
   * The address to open: where to sign in; for a device login, with the
   * code filled in where the server offers that; for a server that signs in
   * each user, the gateway's connect page for them.
   */
  url: string
  /** For a device login, the code to enter. */
  userCode?: string
  /** For a device login, the page to enter `userCode` at by hand. */
  verificationUri?: string
  /** When the login stops waiting (ISO 8601). */
  expiresAt?: string
  /**
   * For a server that signs in each user: the user's principal id (see
   * `SupergatewayPrincipal`), never a name, an email or a token.
   */
  principal?: string
}
