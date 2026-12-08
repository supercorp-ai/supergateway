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
 * Why a request was answered without being made, as clients get it in the
 * error's `data.supergateway`. The field names and `reason` values are kept
 * from version to version; the English `message` is not.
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
 * here is open: more states, reasons and ways of registering may be added,
 * so handle one you do not know as its nearest general case (a state as
 * `loginRequired`, a reason as "a login is needed").
 */
export interface LoginStatus {
  /**
   * - `none`: the server has not asked for a token (no `reason`);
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
   *   what it was, or `paused` while asking again waits;
   * - `perUser`: the server signs in each user (`tokenSharing: "user"`):
   *   how their logins stand is counted in `users`, never told one by one,
   *   and nothing else is said here.
   */
  state:
    | 'none'
    | 'authorized'
    | 'refreshing'
    | 'paused'
    | 'loginRequired'
    | 'perUser'
  /**
   * Why, as a code: for `loginRequired`, one of the grant's
   * (`notLoggedIn`, `noRefreshToken`, `refreshTokenExpired`,
   * `refreshTokenRefused`, `clientUnknown`, `clientChanged`,
   * `refreshRefused`, `requestChanged`), or `scopeRequired` (the server asked
   * for more scopes), `tokenRejected` (it refused a token just issued) or
   * `loginFailed` (signing in cannot work as configured, or was refused);
   * for `paused`, `refreshFailed` (refreshing a login's token failed) or
   * `tokenRequestFailed` (a client that is its own account was refused a
   * token, or could not get one; `error` says which).
   */
  reason?: string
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
   * (`clientId`), `cimd` (`clientMetadataUrl`), or `dcr` (registered by the
   * gateway itself).
   */
  registration?: 'preRegistered' | 'cimd' | 'dcr'
  /**
   * `perUser`: the users the gateway currently tracks (see UserViews), and
   * how many of them stand where; the rest are `none`.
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

/** A login that needs the user: the library's `onLogin` is told. */
export interface LoginEvent {
  /** The server's name in the gateway's configuration. */
  server: string
  /**
   * Where to sign in; for a device login, with the code filled in; for a
   * server that signs in each user, the gateway's connect page for them.
   */
  url: string
  userCode?: string
  /** For a device login, the page to enter `userCode` at. */
  verificationUri?: string
  /** When the login stops waiting (ISO 8601). */
  expiresAt?: string
  /**
   * For a server that signs in each user: the user's principal id (see
   * `SupergatewayPrincipal`), never a name, an email or a token.
   */
  principal?: string
}
