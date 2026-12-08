import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OidcSettings } from '../config/jwtSettings.js'
import type { InboundJwt } from './inboundAuth.js'
import type { Logger } from '../types.js'
import { clientFor, forgetClient, type ClientNeeds } from './oauthClient.js'
import { authServerMetadata, type AuthServer } from './oauthDiscovery.js'
import {
  FileOAuthStorage,
  OAuthConflictError,
  tokenDirOf,
  type OAuthRecord,
  type OAuthStorage,
} from './oauthStorage.js'
import { OAuthTokenError, type OAuthClientInfo } from './oauthTokens.js'
import {
  identityOf,
  identityUrl,
  type IdentityError,
  type IdentityRequest,
} from './oidcLogin.js'
import type { Refusal } from './hooks.js'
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
 * Links and sign-ins under way are kept in the token store (kinds `link`
 * and `signin`), so gateways sharing it share them: a link made by one
 * opens in any, each step of a sign-in can reach any, and each is used
 * once across all of them (a fenced write or removal). The server's login
 * runs in the gateway its sign-in started it in, which takes its answer
 * from the store, wherever it came back to.
 */
export class ConnectPage {
  // Each server's part of the page, by its name.
  private readonly sites = new Map<string, ConnectSite>()
  // This process's live link of each user and server, as made or found.
  private readonly live = new Map<string, { id: string; expiresAt: number }>()
  // Links being made here: one at a time for each user and server.
  private readonly making = new Map<string, Promise<MadeLink>>()
  // The sign-ins whose server login runs here, by the state it sent: where
  // its answer is looked for.
  private readonly relays = new Map<string, Map<string, ConnectSite>>()
  // Whoever waits on what this process just wrote, by what they wait for.
  private readonly wakers = new Map<string, Set<() => void>>()
  // Each issuer's metadata, looked up once (again after a failure).
  private readonly metadata = new Map<string, Promise<AuthServer>>()
  // When each store was last cleared of what expired.
  private readonly pruned = new Map<OAuthStorage, number>()
  private readonly stopping = new AbortController()

  constructor(
    private readonly logger: Logger,
    private readonly limits: ConnectLimits = LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The page as the users of one server (`server`, its name) reach it: at
   * `baseUrl`, proving who they are to its `jwt` issuer; `start` starts
   * their login to it. Links, sign-ins and a client the gateway registers
   * at the issuer are kept in `tokenDir`, as the server's grants are. Each
   * step of theirs passes `request` first, as the server's routes do.
   */
  site({
    server,
    baseUrl,
    jwt,
    tokenDir,
    start,
    request,
  }: {
    server: string
    baseUrl: string
    jwt: Pick<InboundJwt, 'oidc' | 'algorithms' | 'clockSkew'>
    tokenDir?: string
    start: ConnectSite['start']
    request?: ConnectSite['request']
  }): Connect {
    const dir = new FileOAuthStorage(tokenDirOf(tokenDir)).dir
    // One store for each directory, whichever servers keep things there.
    const storage =
      [...this.sites.values()].find((site) => site.dir === dir)?.storage ??
      new FileOAuthStorage(dir)
    const site: ConnectSite = {
      server,
      base: baseUrl.replace(/\/+$/, ''),
      oidc: jwt.oidc,
      algorithms: jwt.algorithms,
      clockSkew: jwt.clockSkew,
      dir,
      storage,
      start,
      request,
    }
    // The latest settings of a server are the ones its users sign in with.
    this.sites.set(server, site)
    return {
      redirectUri: `${site.base}${CONNECT_PATH}/oauth/callback`,
      link: (login) => this.link(site, login),
      answer: (state, signal) => this.answer(state, signal),
      underWay: (principal) => this.underWay(site, principal),
    }
  }

  /** Ends every sign-in waiting here: the gateway is stopping. */
  close() {
    this.stopping.abort(new Error('The gateway is stopping'))
    this.relays.clear()
    this.live.clear()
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
    ;(linkId !== undefined ? this.landing(req, res, linkId) : step!()).catch(
      this.failed(res),
    )
  }

  // Refused by the server's request hook, as a request to its routes would
  // be: the refusal said on the page. Asked once the step is known to be
  // the server's; one that is no server's is turned away regardless.
  private async refused(
    req: IncomingMessage,
    res: ServerResponse,
    site: ConnectSite,
  ) {
    const refusal = await site.request?.(req)
    if (refusal) page(res, refusal.status ?? 403, { lines: [refusal.message] })
    return refusal !== undefined
  }

  // Not expected: every step answers its own failures.
  private failed(res: ServerResponse) {
    return (error: unknown) => {
      this.logger.error('Connect page:', error)
      if (!res.headersSent) page(res, 500, FAILED)
    }
  }

  // The live link for this user and server, or a new one. Made one at a
  // time here, and, across processes, under the store's lock.
  private link(site: ConnectSite, login: UserLogin): Promise<MadeLink> {
    const key = `${site.server}\0${login.principal.id}`
    const making = this.making.get(key)
    // Asked for again while being made: the same link, told once.
    if (making) return making.then((made) => ({ ...made, fresh: false }))
    const made = this.makeLink(site, login, key).finally(() =>
      this.making.delete(key),
    )
    this.making.set(key, made)
    return made
  }

  private async makeLink(
    site: ConnectSite,
    login: UserLogin,
    key: string,
  ): Promise<MadeLink> {
    const now = this.now()
    for (const [user, link] of this.live)
      if (link.expiresAt <= now) this.live.delete(user)
    const known = this.live.get(key)
    if (known && (await this.found<LinkValue>(site.storage, 'link', known.id)))
      return this.made(site, known, false)
    this.live.delete(key)
    const lock: OAuthRecord = {
      kind: 'link',
      key: { server: site.server, principal: login.principal.id },
    }
    return site.storage.lock(lock, async () => {
      const links = await this.current<LinkValue>(site.storage, 'link')
      // Another process's.
      const theirs = links.find(
        ({ value }) =>
          value.server === site.server &&
          value.principal.id === login.principal.id,
      )
      if (theirs) {
        const link = { id: theirs.id, expiresAt: theirs.value.expiresAt }
        this.live.set(key, link)
        return this.made(site, link, false)
      }
      // The oldest goes when there are too many: a link is one user's to
      // ask for again.
      if (links.length >= this.limits.links) {
        const oldest = links.reduce((a, b) =>
          b.value.expiresAt < a.value.expiresAt ? b : a,
        )
        await this.drop(site.storage, linkRecord(oldest.id), oldest)
      }
      const link = {
        id: random(),
        expiresAt: this.now() + this.limits.linkLife,
      }
      const value: LinkValue = {
        server: site.server,
        principal: login.principal,
        issuer: login.issuer,
        challenge: login.challenge,
        expiresAt: link.expiresAt,
      }
      await site.storage.write(linkRecord(link.id), value, 0)
      this.live.set(key, link)
      return this.made(site, link, true)
    })
  }

  private made(
    site: ConnectSite,
    { id, expiresAt }: { id: string; expiresAt: number },
    fresh: boolean,
  ) {
    return { url: `${site.base}${CONNECT_PATH}/login/${id}`, expiresAt, fresh }
  }

  // Opening the link: what it is for, and a button. The link is used only
  // by the button, so a page fetched by a previewer leaves it.
  private async landing(req: IncomingMessage, res: ServerResponse, id: string) {
    const link = await this.lookUp<LinkValue>('link', id)
    if (!link) return void page(res, 404, EXPIRED)
    if (await this.refused(req, res, link.site)) return
    const { value } = link
    page(
      res,
      200,
      {
        title: `Connect ${value.server}`,
        lines: [
          `Your MCP client needs you to sign in to ${value.server} with your own account.`,
          `First sign in to ${value.principal.issuer}, to confirm it is you; then to ${value.issuer}.`,
        ],
        button: 'Continue',
      },
      // The button's POST then carries this page's origin (see start).
      'same-origin',
    )
  }

  // The button: the link used, and the user sent to their issuer.
  private async start(req: IncomingMessage, res: ServerResponse, id: string) {
    const link = await this.lookUp<LinkValue>('link', id)
    if (!link) return void page(res, 404, EXPIRED)
    const { site, value } = link
    if (await this.refused(req, res, site)) return
    // A form posted from anywhere but the page (CSRF) is refused.
    if (!fromPage(req, site.base))
      return void page(res, 403, { lines: [OTHER_PAGE] })
    // Refused for now: the link is left for when there is room. Counted
    // across every process sharing the store.
    const flows = await this.current<SigninValue>(site.storage, 'signin')
    const own = flows.filter(
      (flow) => flow.value.principal.id === value.principal.id,
    )
    if (own.length >= this.limits.flowsPerUser)
      return void page(res, 429, { lines: [TOO_MANY] })
    if (flows.length >= this.limits.flows)
      return void page(res, 503, { lines: [BUSY] })
    // Used once, in whichever process: a second press finds it gone.
    try {
      await site.storage.remove(linkRecord(id), link.generation)
    } catch (error) {
      if (!(error instanceof OAuthConflictError)) throw error
      return void page(res, 404, EXPIRED)
    }
    const key = `${site.server}\0${value.principal.id}`
    if (this.live.get(key)?.id === id) this.live.delete(key)
    // As the issuer names itself in the user's tokens: one "jwt" accepts.
    const issuer = value.principal.issuer
    const flow = random()
    const proving = { nonce: random(), codeVerifier: random() }
    let request: IdentityRequest
    try {
      request = await this.identityRequest(site, issuer, flow, proving)
    } catch (error) {
      this.logger.error(
        `Connect page: ${site.server}: could not send a user to sign in at ${issuer}: ${(error as Error).message}`,
      )
      return void page(res, 502, {
        lines: [`Could not reach ${issuer} to confirm who you are. ${AGAIN}`],
      })
    }
    const secret = random()
    const signin: SigninValue = {
      server: site.server,
      principal: value.principal,
      issuer: value.issuer,
      challenge: value.challenge,
      cookie: digest(secret).toString('hex'),
      expiresAt: this.now() + this.limits.flowLife,
      proving,
    }
    await site.storage.write(signinRecord(flow), signin, 0)
    // This browser signed in as someone else last time: the issuer is
    // asked to let the user choose, once.
    const choose = chosenOther(req)
    redirect(res, identityUrl(request, choose), [
      cookie(site, flow, secret, this.limits),
      ...(choose ? [otherCleared(site)] : []),
    ])
  }

  // What the browser is sent to the issuer with, and what checks its
  // answer: the same in whichever process takes it.
  private async identityRequest(
    site: ConnectSite,
    issuer: string,
    state: string,
    proving: NonNullable<SigninValue['proving']>,
  ): Promise<IdentityRequest> {
    const server = await this.issuerOf(issuer)
    const redirectUri = `${site.base}${CONNECT_PATH}/oidc/callback`
    return {
      server,
      client: await oidcClient(site, server, redirectUri),
      redirectUri,
      // The sign-in is found by the state the issuer sends back.
      state,
      ...proving,
    }
  }

  // Back from the issuer: the user proven to be the link's, and sent on to
  // sign in to the server.
  private async proven(
    req: IncomingMessage,
    res: ServerResponse,
    params: URLSearchParams,
  ) {
    const state = params.get('state') ?? ''
    const flow = await this.lookUp<SigninValue>('signin', state)
    if (!flow?.value.proving) return void page(res, 400, { lines: [NOT_THIS] })
    const { site, value, generation } = flow
    if (await this.refused(req, res, site)) return
    if (!fromBrowser(req, state, value.cookie)) {
      await this.end(flow)
      return void page(res, 400, { lines: [OTHER_BROWSER] })
    }
    // Each state is answered once, in whichever process it reaches first.
    const proving = value.proving!
    const taken = { ...value, proving: undefined }
    let at: number
    try {
      at = await site.storage.write(signinRecord(state), taken, generation)
    } catch (error) {
      if (!(error instanceof OAuthConflictError)) throw error
      return void page(res, 400, { lines: [NOT_THIS] })
    }
    let principal: string
    let request: IdentityRequest | undefined
    try {
      request = await this.identityRequest(
        site,
        value.principal.issuer,
        state,
        proving,
      )
      ;({ principal } = await identityOf(request, params, site))
    } catch (error) {
      // The issuer no longer knows the client the gateway registered there:
      // the next sign-in registers again (one set in "jwt.oidc" is kept).
      const cause = (error as Error).cause
      if (cause instanceof OAuthTokenError && cause.failure === 'invalidClient')
        await forgetClient(
          request!.server,
          oidcNeeds(request!.redirectUri),
          site.storage,
          request!.client.clientId,
        ).catch(() => {})
      // Turned down at the issuer; anything else is the gateway's to say.
      const denied = (error as Partial<IdentityError>).kind === 'denied'
      if (!denied)
        this.logger.error(
          `Connect page: ${site.server}: could not confirm who signed in: ${(error as Error).message}`,
        )
      return this.ended(res, flow, denied ? 403 : 502, {
        lines: [
          denied
            ? `You did not sign in to ${value.principal.issuer}. ${AGAIN}`
            : `Could not confirm who you are with ${value.principal.issuer}. ${AGAIN}`,
        ],
      })
    }
    if (principal !== value.principal.id) {
      this.logger.info(
        `Connect page: ${site.server}: someone other than the user a link was made for signed in with it; refused`,
      )
      return this.ended(
        res,
        flow,
        403,
        {
          lines: [
            `You signed in to ${value.principal.issuer} as someone other than the user this link was made for. Ask your MCP client for a new link, and sign in with the account it uses: you will be asked which.`,
            `If that was the account, ${value.principal.issuer} may give this app another subject for it than your client's tokens carry: tell the gateway's operator.`,
          ],
        },
        otherChosen(site, this.limits),
      )
    }
    // The latest settings of the server sign them in, in this process.
    let started: Started
    try {
      started = await site.start(value.principal, value.challenge)
    } catch (error) {
      this.logger.error(
        `Connect page: ${site.server}: could not start signing a user in to ${value.issuer}: ${(error as Error).message}`,
      )
      return this.ended(res, flow, 502, {
        lines: [`Could not start signing you in to ${site.server}. ${AGAIN}`],
      })
    }
    if ('connected' in started)
      return this.ended(res, flow, 200, CONNECTED(site.server))
    // Another login holds the grant's: this gateway's for another server
    // at the same authorization server and resource, or another process's.
    if ('elsewhere' in started)
      return this.ended(res, flow, 409, {
        lines: [
          `A sign-in of yours to ${value.issuer} is already under way, started for ${site.server} or another server that signs in there. Finish it, or try again from your client in a few minutes.`,
        ],
      })
    // Never awaited if the user does not come back.
    started.done.catch(() => {})
    const upstream = {
      state: stateOf(started.url),
      expiresAt: started.expiresAt ?? value.expiresAt,
    }
    // Proven: the cookie that proved it is not good for another step.
    const secret = random()
    const signin: SigninValue = {
      ...taken,
      cookie: digest(secret).toString('hex'),
      upstream,
    }
    try {
      await site.storage.write(signinRecord(state), signin, at)
    } catch (error) {
      // Ended meanwhile: expired, and cleared by another process.
      if (!(error instanceof OAuthConflictError)) throw error
      return void page(res, 400, { lines: [NOT_THIS] })
    }
    // Its answer is looked for here, wherever it comes back to.
    let relay = this.relays.get(upstream.state)
    if (!relay) this.relays.set(upstream.state, (relay = new Map()))
    relay.set(state, site)
    started.done.then(
      () => this.settle(site, state, upstream.state, 'done'),
      () => this.settle(site, state, upstream.state, 'failed'),
    )
    redirect(res, started.url, [cookie(site, state, secret, this.limits)])
  }

  // How the server's login ended, kept for the page the browser comes back
  // to, wherever that is.
  private async settle(
    site: ConnectSite,
    flow: string,
    state: string,
    outcome: SigninValue['outcome'],
  ) {
    const relay = this.relays.get(state)
    relay?.delete(flow)
    if (relay?.size === 0) this.relays.delete(state)
    await this.update(site, flow, (value) => ({ ...value, outcome })).catch(
      (error: unknown) =>
        this.logger.error(
          `Connect page: ${site.server}: could not keep how a sign-in ended:`,
          error,
        ),
    )
  }

  // Back from the server's authorization server: handed to its login, and
  // the user told how it went.
  private async signedIn(req: IncomingMessage, res: ServerResponse, url: URL) {
    const state = url.searchParams.get('state') ?? ''
    // The browser's sign-ins, by their cookies: the one this answer is for.
    let flow: Found<SigninValue> | undefined
    for (const [id, value] of browserFlows(req)) {
      const one = await this.lookUp<SigninValue>('signin', id)
      if (
        one?.value.upstream?.state === state &&
        sameCookie(value, one.value.cookie)
      ) {
        flow = one
        break
      }
    }
    if (!flow) return void page(res, 400, { lines: [NOT_THIS] })
    const { site, value, id } = flow
    if (await this.refused(req, res, site)) return
    // Answered already: the page that answered it says how it ends.
    if (value.answer !== undefined || value.taken)
      return void page(res, 400, { lines: [NOT_THIS] })
    // Its login gave up waiting, or took another tab's answer: it takes
    // no more.
    if (value.outcome || value.answered)
      return this.ended(res, flow, 400, { lines: [NOT_THIS] })
    // What the authorization server sent, at the address it was sent to.
    const answer = `${site.base}${CONNECT_PATH}/oauth/callback${url.search}`
    try {
      await site.storage.write(
        signinRecord(id),
        { ...value, answer },
        flow.generation,
      )
    } catch (error) {
      if (!(error instanceof OAuthConflictError)) throw error
      return void page(res, 400, { lines: [NOT_THIS] })
    }
    this.wake(`answer:${state}`)
    const ended = await this.waitFor(
      () => this.lookUp<SigninValue>('signin', id),
      (now) => now?.value.outcome !== undefined,
      `outcome:${id}`,
      this.limits.holdFor,
    )
    const outcome = ended?.value.outcome
    // Failed before it took this answer: it had given up waiting.
    if (outcome === 'failed' && !ended!.value.taken)
      return this.ended(res, flow, 400, { lines: [NOT_THIS] })
    return this.ended(
      res,
      flow,
      outcome === 'done' ? 200 : outcome === 'failed' ? 502 : 202,
      outcome === 'done'
        ? CONNECTED(site.server)
        : {
            lines: [
              outcome === 'failed'
                ? `Signing in to ${site.server} did not complete. ${AGAIN}`
                : `Signing in to ${site.server} is taking a while. Try your client again in a moment.`,
            ],
          },
    )
  }

  // The sign-in ends, and the browser that made it is told, its cookie
  // gone.
  private async ended(
    res: ServerResponse,
    flow: Found<SigninValue>,
    status: number,
    content: Page,
    setCookie?: string,
  ) {
    await this.end(flow)
    page(res, status, content, 'no-referrer', [
      cleared(flow.site, flow.id),
      ...(setCookie ? [setCookie] : []),
    ])
  }

  // What comes back to the redirect URI for `state`, for the login that
  // sent it, until `signal` gives up on it: taken from the sign-in it was
  // relayed for, wherever it came back to.
  private async answer(state: string, signal: AbortSignal): Promise<string> {
    const stops = [signal, this.stopping.signal]
    for (;;) {
      for (const stop of stops) stop.throwIfAborted()
      for (const [flow, site] of this.relays.get(state) ?? []) {
        const found = await this.found<SigninValue>(
          site.storage,
          'signin',
          flow,
        )
        const answer = found?.value.answer
        if (answer === undefined) continue
        // Taken once: the record says so, for the page that waits on it.
        try {
          await site.storage.write(
            signinRecord(flow),
            { ...found!.value, answer: undefined, taken: true },
            found!.generation,
          )
        } catch (error) {
          if (!(error instanceof OAuthConflictError)) throw error
          continue
        }
        // The login takes one answer: another tab's sign-in that joined it
        // takes none. Not marked, its page says how the login ended.
        for (const [other, its] of this.relays.get(state)!)
          if (other !== flow)
            await this.update(its, other, (value) => ({
              ...value,
              answered: true,
            })).catch(() => {})
        return answer
      }
      await this.nap(`answer:${state}`, POLL, stops)
    }
  }

  // When a sign-in of `principal`'s to this site's server, under way in
  // any process, stops waiting for the user; undefined if none is.
  private async underWay(site: ConnectSite, principal: string) {
    const now = this.now()
    const flows = await this.current<SigninValue>(site.storage, 'signin')
    const until = flows
      .filter(
        ({ value }) =>
          value.server === site.server &&
          value.principal.id === principal &&
          value.upstream &&
          value.upstream.expiresAt > now &&
          !value.outcome,
      )
      .map(({ value }) => Math.min(value.upstream!.expiresAt, value.expiresAt))
    return until.length ? Math.max(...until) : undefined
  }

  // Waits for `done` to say yes of what `read` reads, at most `ms`: read
  // again each POLL, or as soon as this process writes `topic`.
  private async waitFor<T>(
    read: () => Promise<T>,
    done: (value: T) => boolean,
    topic: string,
    ms: number,
  ): Promise<T> {
    const until = Date.now() + ms
    for (;;) {
      const value = await read()
      const left = until - Date.now()
      if (done(value) || left <= 0 || this.stopping.signal.aborted) return value
      await this.nap(topic, Math.min(POLL, left), [this.stopping.signal]).catch(
        () => {},
      )
    }
  }

  // Waits `ms`, or until this process writes `topic`; rejected once any of
  // `stops` aborts.
  private nap(topic: string, ms: number, stops: AbortSignal[]) {
    return new Promise<void>((resolve, reject) => {
      let waiting = this.wakers.get(topic)
      if (!waiting) this.wakers.set(topic, (waiting = new Set()))
      const done = () => {
        clearTimeout(timer)
        for (const stop of stops) stop.removeEventListener('abort', aborted)
        waiting.delete(woken)
        if (waiting.size === 0) this.wakers.delete(topic)
      }
      const woken = () => {
        done()
        resolve()
      }
      const aborted = () => {
        done()
        reject(stops.find((stop) => stop.aborted)!.reason)
      }
      const timer = setTimeout(woken, ms)
      waiting.add(woken)
      for (const stop of stops)
        stop.addEventListener('abort', aborted, { once: true })
    })
  }

  private wake(topic: string) {
    for (const done of this.wakers.get(topic) ?? []) done()
  }

  // Changes a sign-in, as it is now: read again if another process changed
  // it meanwhile. Nothing to change once it ended.
  private async update(
    site: ConnectSite,
    flow: string,
    change: (value: SigninValue) => SigninValue,
  ) {
    for (;;) {
      const found = await this.found<SigninValue>(site.storage, 'signin', flow)
      if (!found) return
      try {
        await site.storage.write(
          signinRecord(flow),
          change(found.value),
          found.generation,
        )
        this.wake(`outcome:${flow}`)
        return
      } catch (error) {
        if (!(error instanceof OAuthConflictError)) throw error
      }
    }
  }

  // The sign-in ends, as it is now: whatever another process wrote to it
  // meanwhile (how its login ended) goes with it.
  private async end({ site, id }: Found<SigninValue>) {
    const record = signinRecord(id)
    for (;;) {
      const now = await site.storage.read(record)
      if (!now) return
      try {
        return await site.storage.remove(record, now.generation)
      } catch (error) {
        if (!(error instanceof OAuthConflictError)) throw error
      }
    }
  }

  // Removes what is no longer needed, unless another process changed or
  // removed it first.
  private async drop(
    storage: OAuthStorage,
    record: OAuthRecord,
    { generation }: { generation: number },
  ) {
    await storage.remove(record, generation).catch((error: unknown) => {
      if (!(error instanceof OAuthConflictError)) throw error
    })
  }

  // A link or sign-in, live, from whichever store of a server served here
  // has it.
  private async lookUp<V extends Kept>(
    kind: 'link' | 'signin',
    id: string,
  ): Promise<Found<V> | undefined> {
    if (!ID.test(id)) return undefined
    const stores = new Set([...this.sites.values()].map((site) => site.storage))
    for (const storage of stores) {
      const found = await this.found<V>(storage, kind, id)
      if (found) return found
    }
    return undefined
  }

  // A link or sign-in in `storage`, if it is live and its server is served
  // here.
  private async found<V extends Kept>(
    storage: OAuthStorage,
    kind: 'link' | 'signin',
    id: string,
  ): Promise<Found<V> | undefined> {
    const record = kind === 'link' ? linkRecord(id) : signinRecord(id)
    const stored = await storage.read(record)
    const value = stored?.value as V | undefined
    const site = value && this.sites.get(value.server)
    if (!value || !site || value.expiresAt <= this.now()) return undefined
    return { site, id, value, generation: stored!.generation }
  }

  // Every live link or sign-in in `storage`; those past their time are
  // removed, at most once a PRUNE here.
  private async current<V extends Kept>(
    storage: OAuthStorage,
    kind: 'link' | 'signin',
  ) {
    const now = this.now()
    const all = await storage.list(kind)
    const live = all.filter((one) => (one.value as V).expiresAt > now)
    if (now - (this.pruned.get(storage) ?? -Infinity) >= PRUNE) {
      this.pruned.set(storage, now)
      for (const one of all)
        if ((one.value as V).expiresAt <= now)
          await this.drop(storage, { kind, key: one.key }, one)
    }
    return live.map(({ key, value, generation }) => ({
      id: key[kind],
      value: value as V,
      generation,
    }))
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
}

/** One server's users' part of the connect page. */
interface ConnectSite {
  /** The server's name in the configuration. */
  server: string
  /** The URL people reach the gateway at (`baseUrl`), without a last /. */
  base: string
  /** The gateway's own client at the issuer, if registered in advance. */
  oidc?: OidcSettings
  /** As the server's `jwt` checks access tokens: ID tokens are too. */
  algorithms: string[]
  clockSkew: number
  /** Where links, sign-ins and a client registered at the issuer are kept. */
  dir: string
  storage: OAuthStorage
  /**
   * Starts signing a user in to the server, or joins the sign-in under way:
   * where to send the browser, and the login's outcome; or that they are
   * connected already; or that another process is signing them in.
   */
  start(
    principal: { id: string; issuer: string },
    challenge: LoginChallenge,
  ): Promise<Started>
  /**
   * The server's `request` hook, if it has one: a refusal turns a step
   * away, as it would a request to the server's routes.
   */
  request?(req: IncomingMessage): Promise<Refusal | undefined>
}

/** The connect page, as one server's sign-ins use it. */
export interface Connect {
  /**
   * The link for this user and server: the live one, or a new one
   * (`fresh`), which the user's client is to be told.
   */
  link(login: UserLogin): Promise<MadeLink>
  /** Where the server's authorization server sends the browser back to. */
  redirectUri: string
  /** What came back to `redirectUri` for `state`, once it does. */
  answer(state: string, signal: AbortSignal): Promise<string>
  /**
   * When a sign-in of this user's, under way through the page in any
   * process, stops waiting; undefined if none is.
   */
  underWay(principal: string): Promise<number | undefined>
}

export interface MadeLink {
  url: string
  expiresAt: number
  fresh: boolean
}

/** What a user's link is for: who signs in, where, and what was asked. */
export interface UserLogin {
  /** Who is to sign in: their principal id and their token's issuer. */
  principal: { id: string; issuer: string }
  /** The authorization server they sign in to. */
  issuer: string
  /** What the server asked for, which the login asks for too. */
  challenge: LoginChallenge
}

/** A 401 or 403 a server answered with, as far as a login needs it. */
export interface LoginChallenge {
  status: number
  resourceMetadata?: string
  scope?: string
}

export type Started =
  | {
      url: string
      done: Promise<void>
      /** When the login stops waiting for the user. */
      expiresAt?: number
    }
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

/**
 * Counted across every process sharing the store, when a link is made or a
 * button pressed: two processes doing so at once may each count the other
 * out, so a limit can be passed by as many as are at it together.
 */
export const LIMITS: ConnectLimits = {
  linkLife: 10 * 60_000,
  flowLife: 15 * 60_000,
  holdFor: 10_000,
  links: 10_000,
  flows: 10_000,
  flowsPerUser: 5,
}

// How often a process looks for what another wrote, in ms.
const POLL = 250
// How often a process clears the store of what expired, at most, in ms.
const PRUNE = 60_000
// A link's or sign-in's id: 32 random bytes.
const ID = /^[\w-]{43}$/
// The most sign-ins one request's cookies are looked up for.
const COOKIES = 16

/**
 * A link, as kept in the store (kind `link`, key `{link: <id>}`). Field
 * names are part of the store's format: new ones may be added; none may
 * change meaning.
 */
interface LinkValue {
  /** The server's name in the configuration. */
  server: string
  principal: { id: string; issuer: string }
  /** The authorization server the user signs in to. */
  issuer: string
  challenge: LoginChallenge
  /** ms since the epoch. */
  expiresAt: number
}

/**
 * A sign-in under way, as kept in the store (kind `signin`, key
 * `{signin: <id>}`, the id also the state sent to the issuer and the
 * cookie's name). Field names are part of the store's format.
 */
interface SigninValue extends LinkValue {
  /** Hex SHA-256 of the cookie value the browser holds now. */
  cookie: string
  /** Proving who the user is, until the issuer answers. */
  proving?: { nonce: string; codeVerifier: string }
  /** Once proven, the server's login: the state it sent, and its end. */
  upstream?: { state: string; expiresAt: number }
  /** What came back from the server, until its login takes it. */
  answer?: string
  /** The login took the answer. */
  taken?: true
  /** The login took another sign-in's answer (it joined it). */
  answered?: true
  /** How the login ended. */
  outcome?: 'done' | 'failed'
}

type Kept = LinkValue

interface Found<V> {
  site: ConnectSite
  id: string
  value: V
  generation: number
}

const linkRecord = (id: string): OAuthRecord => ({
  kind: 'link',
  key: { link: id },
})

const signinRecord = (id: string): OAuthRecord => ({
  kind: 'signin',
  key: { signin: id },
})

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
  return clientFor(server, {}, oidcNeeds(redirectUri), site.storage)
}

// What the gateway registers itself at the issuer as.
const oidcNeeds = (redirectUri: string): ClientNeeds => ({
  redirectUri,
  grantTypes: ['authorization_code'],
  scope: 'openid',
  applicationType: 'web',
})

// Whether a POST came from the page itself: its Origin, or, from a
// browser that sends none, its fetch metadata.
function fromPage(req: IncomingMessage, base: string) {
  const origin = req.headers.origin
  if (origin !== undefined) return origin === new URL(base).origin
  return req.headers['sec-fetch-site'] === 'same-origin'
}

const COOKIE_PREFIX = 'sg-connect-'

// The sign-ins a request's cookies name, with the value each holds; a few.
function browserFlows(req: IncomingMessage) {
  const flows = new Map<string, string>()
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const at = part.indexOf('=')
    const name = part.slice(0, at).trim()
    if (name.startsWith(COOKIE_PREFIX) && flows.size < COOKIES)
      flows.set(name.slice(COOKIE_PREFIX.length), part.slice(at + 1).trim())
  }
  return flows
}

// Whether the request carries the cookie of the browser that started
// sign-in `flow`.
const fromBrowser = (req: IncomingMessage, flow: string, hash: string) => {
  const value = browserFlows(req).get(flow)
  return value !== undefined && sameCookie(value, hash)
}

const sameCookie = (value: string, hash: string) =>
  timingSafeEqual(digest(value), Buffer.from(hash, 'hex'))

const cookieAttributes = (site: ConnectSite) => [
  `Path=${new URL(site.base).pathname.replace(/\/+$/, '')}${CONNECT_PATH}`,
  'HttpOnly',
  'SameSite=Lax',
  ...(new URL(site.base).protocol === 'https:' ? ['Secure'] : []),
]

function cookie(
  site: ConnectSite,
  flow: string,
  value: string,
  limits: ConnectLimits,
) {
  const [path, ...rest] = cookieAttributes(site)
  return [
    `${COOKIE_PREFIX}${flow}=${value}`,
    path,
    `Max-Age=${Math.ceil(limits.flowLife / 1000)}`,
    ...rest,
  ].join('; ')
}

// The sign-in's cookie, gone.
const cleared = (site: ConnectSite, flow: string) => {
  const [path, ...rest] = cookieAttributes(site)
  return [`${COOKIE_PREFIX}${flow}=`, path, 'Max-Age=0', ...rest].join('; ')
}

// Set where a browser signed in at the issuer as someone other than the
// link's user: its next sign-in there lets the user choose the account.
// Outside COOKIE_PREFIX, which names sign-ins.
const OTHER_COOKIE = 'sg-other-account'

// For as long as a link lasts: the new one the user asks their client for.
const otherChosen = (site: ConnectSite, limits: ConnectLimits) => {
  const [path, ...rest] = cookieAttributes(site)
  return [
    `${OTHER_COOKIE}=1`,
    path,
    `Max-Age=${Math.ceil(limits.linkLife / 1000)}`,
    ...rest,
  ].join('; ')
}

const otherCleared = (site: ConnectSite) => {
  const [path, ...rest] = cookieAttributes(site)
  return [`${OTHER_COOKIE}=`, path, 'Max-Age=0', ...rest].join('; ')
}

const chosenOther = (req: IncomingMessage) =>
  (req.headers.cookie ?? '')
    .split(';')
    .some((part) => part.trim() === `${OTHER_COOKIE}=1`)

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
  // The cookie of the sign-in that ends here, gone; and any other.
  setCookie?: string[],
) {
  const title = escape(content.title ?? 'supergateway')
  res.writeHead(status, {
    ...HEADERS,
    'referrer-policy': referrer,
    ...(setCookie && { 'set-cookie': setCookie }),
  })
  res.end(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>${STYLE}</style><h1>${title}</h1>${content.lines
      .map((line) => `<p>${escape(line)}</p>`)
      .join(
        '',
      )}${content.button ? `<form method="post"><button type="submit">${escape(content.button)}</button></form>` : ''}</html>`,
  )
}

function redirect(res: ServerResponse, location: string, setCookie: string[]) {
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
