import type { EntryOAuth } from '../config/cliForEntry.js'
import type { LoginEvent, LoginStatus } from './loginDenial.js'
import type { UpstreamAuth } from './upstreamAuth.js'
import type { Connect, LoginChallenge, Started } from './connectPage.js'
import type { Logger } from '../types.js'
import { redactUrl } from './urlCredentials.js'

export type Fetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>

export interface UpstreamFetchOptions {
  /** The remote server's URL. */
  url: URL
  /** The headers configured for it (`--header`, `--oauth2Bearer`). */
  headers: Record<string, string>
  logger: Logger
  /** How to sign in to it, if configured. */
  oauth?: EntryOAuth
  /** Told each login that needs the user. */
  onLogin?: (event: LoginEvent) => void
  /** With `tokenSharing: "user"`: whose grant it sends, if anyone's. */
  user?: { id: string; issuer: string }
  /** With `tokenSharing: "user"`: the connect page users sign in through. */
  connect?: Connect
}

/** A remote server's `send`, and, where signing in is configured, how it stands. */
export type RemoteSend = Fetch & {
  login?: () => LoginStatus
  /** A user's login, started from the connect page (see UpstreamAuth). */
  connect?: (challenge: LoginChallenge) => Promise<Started>
  /** Whether a login runs now. */
  busy?: () => boolean
}

// The servers already warned about, by URL: once each per process.
const warned = new Set<string>()

/**
 * `send` for a remote server, signing in to it where that is configured.
 * OAuth's code is loaded only then, when it is first needed.
 *
 * Without it, a 401 from a server sent no token is passed on as before,
 * after a warning that says how to sign in.
 */
export function upstreamFetch(
  send: Fetch,
  options: UpstreamFetchOptions,
): RemoteSend {
  const { oauth } = options
  if (!oauth) return warnOn401(send, options)
  let auth: UpstreamAuth | undefined
  let made: Promise<UpstreamAuth> | undefined
  const ready = () =>
    (made ??= Promise.all([
      import('./upstreamAuth.js'),
      import('./openBrowser.js'),
    ]).then(
      ([{ UpstreamAuth }, { openBrowser }]) =>
        (auth = new UpstreamAuth({ ...options, oauth, openBrowser })),
    ))
  let wrapped: Promise<Fetch> | undefined
  const fetch = async (input: string | URL, init?: RequestInit) => {
    wrapped ??= ready().then((made) => made.wrap(send))
    return (await wrapped)(input, init)
  }
  // Until the first request, nothing is known.
  return Object.assign(fetch, {
    login: () => auth?.status() ?? { state: 'none' as const },
    connect: async (challenge: LoginChallenge) =>
      (await ready()).connectLogin(challenge),
    busy: () => auth?.busy() ?? false,
  })
}

function warnOn401(
  send: Fetch,
  { url, headers, logger }: UpstreamFetchOptions,
) {
  if (
    Object.keys(headers).some((name) => name.toLowerCase() === 'authorization')
  )
    return send
  return async (input: string | URL, init?: RequestInit) => {
    const response = await send(input, init)
    if (response.status === 401 && !warned.has(url.href)) {
      warned.add(url.href)
      logger.error(
        `${redactUrl(url)} answered 401 Unauthorized: it needs a login. To have supergateway sign in to it, add --oauth, or give its entry "oauth": {} in a config file; or send a token with --oauth2Bearer`,
      )
    }
    return response
  }
}
