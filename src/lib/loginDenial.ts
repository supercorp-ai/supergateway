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
   *   just issued, which another login would not change.
   *
   * More may be added: handle one you do not know as `loginRequired`.
   */
  reason: 'loginRequired' | 'loginFailed' | 'tokenRejected'
  message: string
  /** Where to sign in. */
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
