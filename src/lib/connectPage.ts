import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OidcSettings } from '../config/jwtSettings.js'
import type { InboundJwt } from './inboundAuth.js'
import type { Logger } from '../types.js'
import { clientFor } from './oauthClient.js'
import {
  authServerMetadata,
  sameIssuer,
  type AuthServer,
} from './oauthDiscovery.js'
import {
  defaultOAuthDir,
  FileOAuthStorage,
  type OAuthStorage,
} from './oauthStorage.js'
import type { OAuthClientInfo } from './oauthTokens.js'
import {
  identityOf,
  identityUrl,
  type IdentityError,
  type IdentityRequest,
} from './oidcLogin.js'
import { CONNECT_PATH } from './serve.js'

/**
 * The connect page: where each user of a server with `tokenSharing: "user"`
 * signs in to it with their own account, from the link their client was
 * given. It takes two sign-ins, in one browser:
 *
 * 1. at the issuer the user's access token is from (OpenID Connect), which
 *    proves the browser is that user's: a link that reaches someone else
 *    (forwarded, logged, shoulder-surfed) can't put their account on the
 *    user's grant, or the user's on theirs;
 * 2. at the server's authorization server, whose grant is kept for that
 *    user alone.
 *
 * What protects it:
 * - a link is unguessable, made for one user and one server, used once,
 *   and expires; opening it shows a page, and only its button (a POST from
 *   the page's own origin) uses it, so a link previewer can't;
 * - each sign-in sends its own state, nonce (OpenID Connect) and PKCE, and
 *   each answer is taken only for the state it was sent with, once, and
 *   only from the browser that started it (a cookie, HttpOnly, SameSite=Lax,
 *   Secure off loopback, scoped to the page's path, renewed once the user
 *   is proven);
 * - the pages repeat nothing from a request, are never cached, framed or
 *   given a Referer, and load nothing (CSP `default-src 'none'`);
 * - links and sign-ins under way are bounded, per user and in all.
 *
 * Links and sign-ins under way are kept in this process: behind several
 * gateways, the connect page needs one of them, or sticky routing.
 */
export class ConnectPage {
  private readonly links = new Map<string, Link>()
  // The live link of each user and server.
  private readonly live = new Map<string, Link>()
  private readonly flows = new Map<string, Flow>()
  // The flows waiting for the issuer, by the state sent to it.
  private readonly proving = new Map<string, Flow>()
  // Upstream logins waiting for what comes back, by the state sent.
  private readonly waiting = new Map<string, Waiter>()
  // Each issuer's metadata, looked up once (again after a failure).
  private readonly metadata = new Map<string, Promise<AuthServer>>()
  private closed = false

  constructor(
    private readonly logger: Logger,
    private readonly limits: ConnectLimits = LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The page as one server's users reach it: at `baseUrl`, proving who
   * they are to its `jwt` issuer. A client the gateway registers there is
   * kept in `tokenDir`, as the server's grants are.
   */
  site({
    baseUrl,
    jwt,
    tokenDir,
  }: {
    baseUrl: string
    jwt: Pick<InboundJwt, 'issuers' | 'oidc' | 'algorithms' | 'clockSkew'>
    tokenDir?: string
  }): Connect {
    const site: ConnectSite = {
      baseUrl,
      issuers: jwt.issuers,
      oidc: jwt.oidc,
      algorithms: jwt.algorithms,
      clockSkew: jwt.clockSkew,
      storage: new FileOAuthStorage(
        tokenDir ?? process.env.SUPERGATEWAY_TOKEN_DIR ?? defaultOAuthDir(),
      ),
    }
    const base = baseUrl.replace(/\/+$/, '')
    return {
      redirectUri: `${base}${CONNECT_PATH}/oauth/callback`,
      link: (login) => this.link(site, base, login),
      answer: (state, signal) => this.answer(state, signal),
    }
  }

  /** Ends every sign-in under way: the gateway is stopping. */
  close() {
    this.closed = true
    for (const waiter of this.waiting.values())
      waiter.reject(new Error('The gateway is stopping'))
    this.waiting.clear()
    this.links.clear()
    this.live.clear()
    this.flows.clear()
    this.proving.clear()
  }

  /**
   * Answers a request for the connect page; any other is passed on. An
   * Express or Node handler.
   */
  readonly handle = (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ) => {
    // Always set on a request a server received.
    const url = new URL(req.url!, 'http://gateway')
    const path = url.pathname
    if (path !== CONNECT_PATH && !path.startsWith(`${CONNECT_PATH}/`))
      return next()
    this.prune()
    const rest = path.slice(CONNECT_PATH.length)
    const linkId = /^\/login\/([\w-]{43})$/.exec(rest)?.[1]
    const step =
      rest === '/oidc/callback'
        ? () => this.proven(req, res, url.searchParams)
        : rest === '/oauth/callback'
          ? () => this.signedIn(req, res, url)
          : undefined
    if (linkId === undefined && !step) return void page(res, 404, NOT_FOUND)
    // A link's page posts to it; nothing else is sent anything but GET.
    if (linkId !== undefined && req.method === 'POST')
      return void this.start(req, res, linkId).catch(this.failed(res))
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return void page(res, 405, NOT_ALLOWED)
    if (linkId !== undefined) return this.landing(res, linkId)
    step!().catch(this.failed(res))
  }

  // Not expected: every step answers its own failures.
  private failed(res: ServerResponse) {
    return (error: unknown) => {
      this.logger.error('Connect page:', error)
      if (!res.headersSent) page(res, 500, FAILED)
    }
  }

  // The live link for this user and server, or a new one.
  private link(site: ConnectSite, base: string, login: UserLogin) {
    this.prune()
    const key = `${login.server}\0${login.principal.id}`
    const kept = this.live.get(key)
    if (kept) {
      // The latest sign-in is the one to start: the same, unless the
      // server's settings were reloaded.
      kept.login = login
      return { url: kept.url, expiresAt: kept.expiresAt, fresh: false }
    }
    // The oldest goes when there are too many: a link is one user's to
    // ask for again.
    if (this.links.size >= this.limits.links) {
      const [oldest] = this.links.values()
      this.forget(oldest)
    }
    const id = random()
    const link: Link = {
      id,
      key,
      url: `${base}${CONNECT_PATH}/login/${id}`,
      expiresAt: this.now() + this.limits.linkLife,
      site,
      base,
      login,
    }
    this.links.set(id, link)
    this.live.set(key, link)
    return { url: link.url, expiresAt: link.expiresAt, fresh: true }
  }

  private forget(link: Link) {
    this.links.delete(link.id)
    if (this.live.get(link.key) === link) this.live.delete(link.key)
  }

  // Opening the link: what it is for, and a button. The link is used only
  // by the button, so a page fetched by a previewer leaves it.
  private landing(res: ServerResponse, id: string) {
    const link = this.links.get(id)
    if (!link) return void page(res, 404, EXPIRED)
    const { login } = link
    page(
      res,
      200,
      {
        title: `Connect ${login.server}`,
        lines: [
          `Your MCP client needs you to sign in to ${login.server} with your own account.`,
          `First sign in to ${login.principal.issuer}, to confirm it is you; then to ${login.issuer}.`,
        ],
        button: 'Continue',
      },
      // The button's POST then carries this page's origin (see start).
      'same-origin',
    )
  }

  // The button: the link used, and the user sent to their issuer.
  private async start(req: IncomingMessage, res: ServerResponse, id: string) {
    const link = this.links.get(id)
    if (!link) return void page(res, 404, EXPIRED)
    // A form posted from anywhere but the page (CSRF) is refused.
    if (!fromPage(req, link.base))
      return void page(res, 403, { lines: [OTHER_PAGE] })
    const { login, site, base } = link
    // Refused for now: the link is left for when there is room.
    const own = [...this.flows.values()].filter(
      (flow) => flow.login.principal.id === login.principal.id,
    )
    if (own.length >= this.limits.flowsPerUser)
      return void page(res, 429, { lines: [TOO_MANY] })
    if (this.flows.size >= this.limits.flows)
      return void page(res, 503, { lines: [BUSY] })
    this.forget(link)
    const issuer =
      site.issuers.find((one) => sameIssuer(one, login.principal.issuer)) ??
      login.principal.issuer
    let request: IdentityRequest
    try {
      const server = await this.issuerOf(issuer)
      const redirectUri = `${base}${CONNECT_PATH}/oidc/callback`
      request = {
        server,
        client: await oidcClient(site, server, redirectUri),
        redirectUri,
        state: random(),
        nonce: random(),
        codeVerifier: random(),
      }
    } catch (error) {
      this.logger.error(
        `Connect page: ${login.server}: could not send a user to sign in at ${issuer}: ${(error as Error).message}`,
      )
      return void page(res, 502, {
        lines: [`Could not reach ${issuer} to confirm who you are. ${AGAIN}`],
      })
    }
    const secret = random()
    const flow: Flow = {
      id: random(),
      login,
      site,
      cookie: {
        name: `sg-connect-${randomBytes(8).toString('hex')}`,
        hash: digest(secret),
      },
      cookiePath: `${new URL(base).pathname.replace(/\/+$/, '')}${CONNECT_PATH}`,
      secure: new URL(base).protocol === 'https:',
      expiresAt: this.now() + this.limits.flowLife,
      request,
    }
    this.flows.set(flow.id, flow)
    this.proving.set(request.state, flow)
    redirect(res, identityUrl(request), cookie(flow, secret, this.limits))
  }

  // Back from the issuer: the user proven to be the link's, and sent on to
  // sign in to the server.
  private async proven(
    req: IncomingMessage,
    res: ServerResponse,
    params: URLSearchParams,
  ) {
    const state = params.get('state') ?? ''
    const flow = this.proving.get(state)
    // Each state is answered once.
    this.proving.delete(state)
    if (!flow || !this.flows.has(flow.id))
      return void page(res, 400, { lines: [NOT_THIS] })
    if (!fromBrowser(req, flow)) {
      this.end(flow)
      return void page(res, 400, { lines: [OTHER_BROWSER] })
    }
    const { login, site } = flow
    let principal: string
    try {
      ;({ principal } = await identityOf(flow.request!, params, site))
    } catch (error) {
      // Everything it throws is an IdentityError.
      const denied = (error as IdentityError).kind === 'denied'
      if (!denied)
        this.logger.error(
          `Connect page: ${login.server}: could not confirm who signed in: ${(error as Error).message}`,
        )
      return this.ended(res, flow, denied ? 403 : 502, {
        lines: [
          denied
            ? `You did not sign in to ${login.principal.issuer}. ${AGAIN}`
            : `Could not confirm who you are with ${login.principal.issuer}. ${AGAIN}`,
        ],
      })
    }
    flow.request = undefined
    if (principal !== login.principal.id) {
      this.logger.info(
        `Connect page: ${login.server}: someone other than the user a link was made for signed in with it; refused`,
      )
      return this.ended(res, flow, 403, {
        lines: [
          `You signed in to ${login.principal.issuer} as someone other than the user this link was made for. Sign in with the account your MCP client uses, or ask your client for a new link.`,
        ],
      })
    }
    let started: Started
    try {
      started = await login.start()
    } catch (error) {
      this.logger.error(
        `Connect page: ${login.server}: could not start signing a user in to ${login.issuer}: ${(error as Error).message}`,
      )
      return this.ended(res, flow, 502, {
        lines: [`Could not start signing you in to ${login.server}. ${AGAIN}`],
      })
    }
    if ('connected' in started)
      return this.ended(res, flow, 200, CONNECTED(login.server))
    if ('elsewhere' in started)
      return this.ended(res, flow, 409, {
        lines: [
          `Another supergateway process is signing you in to ${login.server} now. Finish there, or try again from your client in a few minutes.`,
        ],
      })
    // Never awaited if the user does not come back.
    started.done.catch(() => {})
    flow.upstream = { state: stateOf(started.url), done: started.done }
    // Proven: the cookie that proved it is not good for another step.
    const secret = random()
    flow.cookie.hash = digest(secret)
    redirect(res, started.url, cookie(flow, secret, this.limits))
  }

  // Back from the server's authorization server: handed to its login, and
  // the user told how it went.
  private async signedIn(req: IncomingMessage, res: ServerResponse, url: URL) {
    const state = url.searchParams.get('state') ?? ''
    const flow = [...this.flows.values()].find(
      (one) => one.upstream?.state === state && fromBrowser(req, one),
    )
    const waiter = this.waiting.get(state)
    if (!flow) return void page(res, 400, { lines: [NOT_THIS] })
    // Its login gave up waiting.
    if (!waiter) return this.ended(res, flow, 400, { lines: [NOT_THIS] })
    const { site, login } = flow
    const { done } = flow.upstream!
    // Taken once.
    flow.upstream = undefined
    // What the authorization server sent, at the address it was sent to.
    waiter.resolve(
      `${site.baseUrl.replace(/\/+$/, '')}${CONNECT_PATH}/oauth/callback${url.search}`,
    )
    let timer: NodeJS.Timeout | undefined
    const outcome = await Promise.race([
      done.then(
        () => 'done' as const,
        () => 'failed' as const,
      ),
      new Promise<'waiting'>((resolve) => {
        timer = setTimeout(() => resolve('waiting'), this.limits.holdFor)
      }),
    ]).finally(() => clearTimeout(timer))
    this.ended(
      res,
      flow,
      outcome === 'done' ? 200 : outcome === 'failed' ? 502 : 202,
      outcome === 'done'
        ? CONNECTED(login.server)
        : {
            lines: [
              outcome === 'failed'
                ? `Signing in to ${login.server} did not complete. ${AGAIN}`
                : `Signing in to ${login.server} is taking a while. Try your client again in a moment.`,
            ],
          },
    )
  }

  // The sign-in ends, and the browser that made it is told, its cookie
  // gone.
  private ended(
    res: ServerResponse,
    flow: Flow,
    status: number,
    content: Page,
  ) {
    this.end(flow)
    page(res, status, content, 'no-referrer', flow)
  }

  // What comes back to the redirect URI for `state`, for the login that
  // sent it, until `signal` gives up on it.
  private answer(state: string, signal: AbortSignal) {
    if (this.closed) return Promise.reject(new Error('The gateway is stopping'))
    return new Promise<string>((resolve, reject) => {
      const stop = () => {
        if (this.waiting.get(state) === waiter) this.waiting.delete(state)
        reject(signal.reason)
      }
      const waiter: Waiter = {
        resolve: (answer) => {
          this.waiting.delete(state)
          signal.removeEventListener('abort', stop)
          resolve(answer)
        },
        reject,
      }
      this.waiting.set(state, waiter)
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
    })
  }

  private end(flow: Flow) {
    this.flows.delete(flow.id)
    if (flow.request) this.proving.delete(flow.request.state)
  }

  private issuerOf(issuer: string) {
    let found = this.metadata.get(issuer)
    if (!found) {
      found = authServerMetadata(issuer, new URL(issuer)).then((server) => {
        if (!server)
          throw new Error(`${issuer} publishes no OpenID Connect metadata`)
        if (!server.authorizationEndpoint)
          throw new Error(`${issuer} names no authorization endpoint`)
        if (
          server.codeChallengeMethods.length &&
          !server.codeChallengeMethods.includes('S256')
        )
          throw new Error(`${issuer} does not support PKCE with S256`)
        return server
      })
      // Looked up again by the next user.
      found.catch(() => this.metadata.delete(issuer))
      this.metadata.set(issuer, found)
    }
    return found
  }

  // Links and sign-ins past their time are gone.
  private prune() {
    const now = this.now()
    for (const link of this.links.values())
      if (link.expiresAt <= now) this.forget(link)
    for (const flow of this.flows.values())
      if (flow.expiresAt <= now) this.end(flow)
  }
}

/** One server's users' part of the connect page. */
interface ConnectSite {
  /** The URL people reach the gateway at (`baseUrl`). */
  baseUrl: string
  /** The issuers the server's `jwt` accepts, as configured. */
  issuers: string[]
  /** The gateway's own client at the issuer, if registered in advance. */
  oidc?: OidcSettings
  /** As the server's `jwt` checks access tokens: ID tokens are too. */
  algorithms: string[]
  clockSkew: number
  /** Where a client the gateway registers with the issuer is kept. */
  storage: OAuthStorage
}

/** The connect page, as one server's sign-ins use it. */
export interface Connect {
  /**
   * The link for this user and server: the live one, or a new one
   * (`fresh`), which the user's client is to be told.
   */
  link(login: UserLogin): { url: string; expiresAt: number; fresh: boolean }
  /** Where the server's authorization server sends the browser back to. */
  redirectUri: string
  /** What came back to `redirectUri` for `state`, once it does. */
  answer(state: string, signal: AbortSignal): Promise<string>
}

/** Signing one user in to one server, as the connect page starts it. */
export interface UserLogin {
  /** The server's name in the configuration. */
  server: string
  /** Who is to sign in: their principal id and their token's issuer. */
  principal: { id: string; issuer: string }
  /** The authorization server they sign in to. */
  issuer: string
  /**
   * Starts signing them in, or joins the sign-in under way: where to send
   * the browser, and the login's outcome; or that they are connected
   * already; or that another process is signing them in.
   */
  start(): Promise<Started>
}

export type Started =
  | { url: string; done: Promise<void> }
  | { connected: true }
  | { elsewhere: true }

/** How many links and sign-ins are kept, and for how long. */
export interface ConnectLimits {
  /** ms a link can be opened in. */
  linkLife: number
  /** ms both sign-ins have, from the button. */
  flowLife: number
  /** ms the last page waits for the server's tokens before saying so. */
  holdFor: number
  links: number
  flows: number
  flowsPerUser: number
}

export const LIMITS: ConnectLimits = {
  linkLife: 10 * 60_000,
  flowLife: 15 * 60_000,
  holdFor: 10_000,
  links: 10_000,
  flows: 10_000,
  flowsPerUser: 5,
}

interface Link {
  id: string
  key: string
  url: string
  expiresAt: number
  site: ConnectSite
  base: string
  login: UserLogin
}

interface Flow {
  id: string
  login: UserLogin
  site: ConnectSite
  /** The browser's: its name, and the hash of the value it holds now. */
  cookie: { name: string; hash: Buffer }
  cookiePath: string
  secure: boolean
  expiresAt: number
  /** The issuer's sign-in, until it answers. */
  request?: IdentityRequest
  /** The server's sign-in, once the user is proven. */
  upstream?: { state: string; done: Promise<void> }
}

interface Waiter {
  resolve(answer: string): void
  reject(reason: unknown): void
}

const random = () => randomBytes(32).toString('base64url')

const digest = (value: string) => createHash('sha256').update(value).digest()

// Every authorization request the gateway makes sends one.
const stateOf = (url: string) => new URL(url).searchParams.get('state')!

// The gateway's own client at the issuer: configured, or registered.
async function oidcClient(
  site: ConnectSite,
  server: AuthServer,
  redirectUri: string,
): Promise<OAuthClientInfo> {
  const { oidc } = site
  if (oidc)
    return {
      clientId: oidc.clientId,
      clientSecret:
        oidc.clientSecret ??
        (oidc.clientSecretFile === undefined
          ? undefined
          : (await readFile(oidc.clientSecretFile, 'utf8')).trim()),
    }
  return clientFor(
    server,
    {},
    {
      redirectUri,
      grantTypes: ['authorization_code'],
      scope: 'openid',
      applicationType: 'web',
    },
    site.storage,
  )
}

// Whether a POST came from the page itself: its Origin, or, from a
// browser that sends none, its fetch metadata.
function fromPage(req: IncomingMessage, base: string) {
  const origin = req.headers.origin
  if (origin !== undefined) return origin === new URL(base).origin
  return req.headers['sec-fetch-site'] === 'same-origin'
}

// Whether the request carries the cookie of the browser that started `flow`.
function fromBrowser(req: IncomingMessage, flow: Flow) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=')
    if (part.slice(0, at).trim() !== flow.cookie.name) continue
    const hash = digest(part.slice(at + 1).trim())
    if (timingSafeEqual(hash, flow.cookie.hash)) return true
  }
  return false
}

function cookie(flow: Flow, value: string, limits: ConnectLimits) {
  return [
    `${flow.cookie.name}=${value}`,
    `Path=${flow.cookiePath}`,
    `Max-Age=${Math.ceil(limits.flowLife / 1000)}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(flow.secure ? ['Secure'] : []),
  ].join('; ')
}

// The flow's cookie, gone.
const cleared = (flow: Flow) =>
  [
    `${flow.cookie.name}=`,
    `Path=${flow.cookiePath}`,
    'Max-Age=0',
    'HttpOnly',
    'SameSite=Lax',
    ...(flow.secure ? ['Secure'] : []),
  ].join('; ')

const STYLE =
  'body{font:16px/1.5 system-ui,sans-serif;max-width:36em;margin:4em auto;padding:0 1em}button{font:inherit;padding:.5em 1.5em}'
const STYLE_HASH = createHash('sha256').update(STYLE).digest('base64')

const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; frame-ancestors 'none'; base-uri 'none'`,
}

interface Page {
  title?: string
  lines: string[]
  /** A button that posts to the page's own address. */
  button?: string
}

const AGAIN = 'Try again from your MCP client: it gets a new link.'
const NOT_FOUND: Page = { lines: ['Not found.'] }
const NOT_ALLOWED: Page = { lines: ['Not allowed.'] }
const EXPIRED: Page = {
  title: 'Link expired',
  lines: [`This link has expired, or was used already. ${AGAIN}`],
}
const FAILED: Page = { lines: [`Something went wrong. ${AGAIN}`] }
const NOT_THIS = `This is not a sign-in the gateway is waiting for: it may have been completed or expired. ${AGAIN}`
const OTHER_BROWSER = `This sign-in was started in another browser: finish it there. ${AGAIN}`
const OTHER_PAGE = 'This link can only be used from its own page.'
const TOO_MANY = `Too many sign-ins of yours are under way. Finish one, or try again in a few minutes.`
const BUSY = 'The gateway has too many sign-ins under way. Try again later.'
const CONNECTED = (server: string): Page => ({
  title: `${server} connected`,
  lines: [
    `You are signed in to ${server}. You can close this page: your MCP client's next request uses your account.`,
  ],
})

function page(
  res: ServerResponse,
  status: number,
  content: Page,
  referrer = 'no-referrer',
  // The sign-in that ends here, whose cookie goes.
  ended?: Flow,
) {
  const title = escape(content.title ?? 'supergateway')
  res.writeHead(status, {
    ...HEADERS,
    'referrer-policy': referrer,
    ...(ended && { 'set-cookie': cleared(ended) }),
  })
  res.end(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>${STYLE}</style><h1>${title}</h1>${content.lines
      .map((line) => `<p>${escape(line)}</p>`)
      .join(
        '',
      )}${content.button ? `<form method="post"><button type="submit">${escape(content.button)}</button></form>` : ''}</html>`,
  )
}

function redirect(res: ServerResponse, location: string, setCookie: string) {
  res.writeHead(303, {
    ...HEADERS,
    'referrer-policy': 'no-referrer',
    location,
    'set-cookie': setCookie,
  })
  res.end()
}

const escape = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  )
