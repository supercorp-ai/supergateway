import type { EntryOAuth } from '../config/cliForEntry.js'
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
export function upstreamFetch(send: Fetch, options: UpstreamFetchOptions) {
  const { oauth } = options
  if (!oauth) return warnOn401(send, options)
  let wrapped: Promise<Fetch> | undefined
  return async (input: string | URL, init?: RequestInit) => {
    wrapped ??= Promise.all([
      import('./upstreamAuth.js'),
      import('./openBrowser.js'),
    ]).then(([{ UpstreamAuth }, { openBrowser }]) =>
      new UpstreamAuth({ ...options, oauth, openBrowser }).wrap(send),
    )
    return (await wrapped)(input, init)
  }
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
        `${redactUrl(url)} answered 401 Unauthorized: it needs a login. To have supergateway sign in to it, give its entry "oauth": {} in a config file; or send a token with --oauth2Bearer`,
      )
    }
    return response
  }
}
