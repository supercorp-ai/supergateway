import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'

/** What the authorization server sent back to the redirect URI. */
export interface CallbackAnswer {
  /** Every parameter it sent: `code`, or `error`; `state`; maybe `iss`. */
  params: URLSearchParams
}

export interface CallbackOptions {
  /**
   * The redirect URI: http, on this machine. Port 0 means any free port,
   * which `redirectUri` then names; none means 80.
   */
  redirectUri: URL
  /** The `state` this login sent; any other is not its answer. */
  state: string
  /** Where to listen instead (`callbackHost`), e.g. 0.0.0.0 in a container. */
  host?: string
  /**
   * How long the browser's page waits to be told the sign-in completed, in
   * ms, before saying to look at the terminal instead (5 s unless set).
   */
  holdFor?: number
}

export interface Callback {
  /** The redirect URI, with the port listened on. */
  redirectUri: string
  /** The first answer carrying this login's `state`. */
  answer: Promise<CallbackAnswer>
  /**
   * Tells the browser the sign-in completed: its page waits for this, so
   * it never says so before the code was exchanged.
   */
  signedIn(): Promise<void>
  /**
   * Stops listening; the answer, if still awaited, never comes. A page
   * still waiting is told the sign-in did not complete.
   */
  close(): Promise<void>
}

/** The redirect URI's port cannot be listened on. */
export class CallbackPortError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CallbackPortError'
  }
}

// Times a free port is looked for again when the other address family has
// it taken.
const TRIES = 5
const HOLD_FOR = 5000
const SIGNED_IN = 'Signed in. You can close this tab.'
const NOT_SIGNED_IN =
  'Sign-in did not complete. Return to the terminal to see why.'
const STILL_SIGNING_IN =
  'Signing in is taking a while. Return to the terminal to see whether it completed.'

/**
 * Listens for the browser's return from the authorization server, once.
 *
 * - For `localhost`, on 127.0.0.1 and on ::1 (where there is IPv6), at one
 *   port: a browser may try either.
 * - Only GET of the redirect URI's path, with this login's `state`, counts;
 *   anything else is answered and ignored, so a stale tab or another page
 *   cannot end the login.
 * - The pages it answers with repeat nothing from the request, and keep
 *   the address (and its code) out of `Referer` headers and caches.
 * - The answer's own page says "signed in" only once told so (`signedIn`),
 *   after the code was exchanged.
 */
export async function listenForCallback(
  options: CallbackOptions,
): Promise<Callback> {
  const { redirectUri, state } = options
  if (redirectUri.protocol !== 'http:')
    throw new CallbackPortError(
      `Only an http redirect URI on this machine can be listened on: ${redirectUri.href}`,
    )
  let settle: (answer: CallbackAnswer) => void
  const answer = new Promise<CallbackAnswer>((resolve) => (settle = resolve))
  let done = false
  // Tells the page held for the answer how the sign-in went, once.
  let tell: (text: string) => Promise<void> = async () => {}
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, 'http://localhost')
    if (url.pathname !== redirectUri.pathname)
      return void page(res, 404, 'Not found.')
    if (req.method !== 'GET') return void page(res, 405, 'Not allowed.')
    if (done || url.searchParams.get('state') !== state)
      return void page(
        res,
        400,
        'This is not the sign-in supergateway is waiting for. Start it again from the terminal.',
      )
    done = true
    let told: Promise<void> | undefined
    const timer = setTimeout(
      () => void tell(STILL_SIGNING_IN),
      options.holdFor ?? HOLD_FOR,
    )
    tell = (text) => {
      clearTimeout(timer)
      return (told ??= page(res, 200, text))
    }
    // An answer without a code is no sign-in: nothing to wait for.
    if (url.searchParams.has('error') || !url.searchParams.get('code'))
      void tell(NOT_SIGNED_IN)
    settle({ params: url.searchParams })
  }
  const servers = await listen(redirectUri, options.host, handle)
  const port = (servers[0].address() as AddressInfo).port
  const named = new URL(redirectUri)
  named.port = String(port)
  let closing: Promise<void> | undefined
  return {
    redirectUri: named.href,
    answer,
    signedIn: () => tell(SIGNED_IN),
    close: () =>
      (closing ??= tell(NOT_SIGNED_IN)
        .then(() => Promise.all(servers.map(stop)))
        .then(() => undefined)),
  }
}

// The servers listening for the redirect URI, at one port on every address
// it may be reached at.
async function listen(
  redirectUri: URL,
  host: string | undefined,
  handle: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<Server[]> {
  const hosts = host
    ? [host]
    : redirectUri.hostname === 'localhost'
      ? ['127.0.0.1', '::1']
      : [redirectUri.hostname.replace(/^\[|\]$/g, '')]
  // No port in the URI is http's own, 80; port 0 is any free one.
  const wanted = redirectUri.port === '' ? 80 : Number(redirectUri.port)
  for (let attempt = 1; ; attempt++) {
    const servers: Server[] = []
    try {
      const first = createServer(handle)
      await bind(first, wanted, hosts[0])
      servers.push(first)
      const port = (first.address() as AddressInfo).port
      for (const address of hosts.slice(1)) {
        const server = createServer(handle)
        try {
          await bind(server, port, address)
          servers.push(server)
        } catch (error) {
          // A machine without IPv6 has no ::1 to listen on.
          if (!noAddress(error)) throw error
        }
      }
      return servers
    } catch (error) {
      await Promise.all(servers.map(stop))
      const code = (error as NodeJS.ErrnoException).code
      // The free port found on one address is taken on the other: find
      // another, a few times.
      if (code === 'EADDRINUSE' && wanted === 0 && attempt < TRIES) continue
      const where = `http://${redirectUri.host}`
      throw new CallbackPortError(
        code !== 'EADDRINUSE'
          ? `Could not listen for the sign-in at ${where}: ${(error as Error).message}`
          : wanted
            ? `Port ${wanted} is in use, so the sign-in cannot come back to ${where}. Stop what uses it, or set another callbackPort`
            : `No port was free on every address of ${redirectUri.hostname} after ${TRIES} tries; set callbackPort`,
        { cause: error },
      )
    }
  }
}

const noAddress = (error: unknown) =>
  ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(
    (error as NodeJS.ErrnoException).code!,
  )

function bind(server: Server, port: number, host: string) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ port, host, exclusive: true }, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

function stop(server: Server) {
  return new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

// Answers with a page; settles once the answer is sent, or the browser has
// gone.
function page(
  res: ServerResponse,
  status: number,
  text: string,
): Promise<void> {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'",
    connection: 'close',
  })
  return new Promise((resolve) => {
    res.once('close', () => resolve())
    res.end(
      `<!doctype html><meta charset="utf-8"><title>supergateway</title><p>${text}</p>`,
    )
  })
}
