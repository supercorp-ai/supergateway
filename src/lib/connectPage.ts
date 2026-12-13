import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OidcSettings, PrincipalClaims } from '../config/jwtSettings.js'
import type { InboundJwt } from './inboundAuth.js'
import type { Logger } from '../types.js'
import { clientFor, forgetClient, type ClientNeeds } from './oauthClient.js'
import {
  authServerMetadata,
  sameIssuer,
  type AuthServer,
} from './oauthDiscovery.js'
import {
  FileOAuthStorage,
  OAuthConflictError,
  OAuthStorageError,
  racing,
  oauthDirOf,
  type OAuthRecord,
  type OAuthStorage,
} from './oauthStorage.js'
import { OAuthTokenError, type OAuthClientInfo } from './oauthTokens.js'
import { OAuthLoginError } from './oauthLogin.js'
import {
  identityOf,
  identityUrl,
  IdentityError,
  type IdentityRequest,
} from './oidcLogin.js'
import type { Refusal } from './hooks.js'
import { isLoopback } from './loopbackHost.js'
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
 *   renewed once the user is proven; at an https `baseUrl` a `__Host-`
 *   one, Secure, for the whole origin, so no other host can set or
 *   overwrite it; at an http one, scoped to the page's path); a sign-in is
 *   ended only from that browser, never by whoever has its state;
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
  // The sign-ins whose server login runs here, by the state it sent: where
  // its answer is looked for.
  private readonly relays = new Map<string, Map<string, ConnectSite>>()
  // Whoever waits on what this process just wrote, by what they wait for.
  private readonly wakers = new EventEmitter().setMaxListeners(0)
  // Each issuer's metadata, looked up once (again after a failure).
  private readonly metadata = new Map<string, Promise<AuthServer>>()
  // What each store holds of each kind, as last listed, for its limits.
  private readonly censuses = new Map<OAuthStorage, Map<Counted, Census>>()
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
   * at the issuer are kept in `oauthDir`, as the server's grants are. Each
   * step of theirs passes `request` first, as the server's routes do.
   */
  site({
    server,
    baseUrl,
    jwt,
    oauthDir,
    start,
    request,
  }: {
    server: string
    baseUrl: string
    jwt: Pick<
      InboundJwt,
      | 'issuers'
      | 'jwksUrl'
      | 'oidc'
      | 'algorithms'
      | 'clockSkew'
      | 'principalClaims'
    >
    oauthDir?: string
    start: ConnectSite['start']
    request?: ConnectSite['request']
  }): Connect {
    const dir = new FileOAuthStorage(oauthDirOf(oauthDir)).dir
    // One store for each directory, whichever servers keep things there.
    const storage =
      [...this.sites.values()].find((site) => site.dir === dir)?.storage ??
      new FileOAuthStorage(dir)
    const site: ConnectSite = {
      server,
      base: baseUrl.replace(/\/+$/, ''),
      issuers: jwt.issuers,
      oidc: jwt.oidc,
      algorithms: jwt.algorithms,
      clockSkew: jwt.clockSkew,
      ...(jwt.principalClaims && { principalClaims: jwt.principalClaims }),
      jwksUrl: jwt.jwksUrl,
      dir,
      storage,
      start,
      request,
    }
    // The latest settings of a server are the ones its users sign in with.
    this.sites.set(server, site)
    const clientMetadataUrl = hostedClientUrl(site.base)
    return {
      redirectUri: `${site.base}${CONNECT_PATH}/oauth/callback`,
      ...(clientMetadataUrl && { clientMetadataUrl }),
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
    // Public, and fetched by authorization servers, not users: no request
    // hook is asked, as none is for the resource metadata.
    if (rest === '/client.json') {
      if (req.method !== 'GET' && req.method !== 'HEAD')
        return void page(res, 405, NOT_ALLOWED)
      return void this.clientDocument(req, res)
    }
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

  // The gateway's client metadata document (CIMD), whose client_id is the
  // URL it is fetched at: the only one of the servers served here at an
  // https baseUrl; of several, the only one at the host asked for. Where
  // that does not say which, none: one naming another URL is refused by
  // the authorization server anyway.
  private clientDocument(req: IncomingMessage, res: ServerResponse) {
    const documents = new Map<string, string>()
    for (const site of this.sites.values()) {
      const url = hostedClientUrl(site.base)
      if (url) documents.set(url, site.base)
    }
    const urls = [...documents.keys()]
    const atHost = urls.filter((one) => new URL(one).host === req.headers.host)
    const url =
      urls.length === 1 ? urls[0] : atHost.length === 1 ? atHost[0] : undefined
    if (url === undefined) return void page(res, 404, NOT_FOUND)
    const body = JSON.stringify({
      client_id: url,
      client_name: 'supergateway',
      client_uri: 'https://github.com/supercorp-ai/supergateway',
      application_type: 'web',
      redirect_uris: [`${documents.get(url)}${CONNECT_PATH}/oauth/callback`],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    })
    res.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'public, max-age=3600',
    })
    // Node sends no body for HEAD.
    res.end(body)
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

  // The live link for this user and server, or a new one: made one at a
  // time under the store's lock, in this process and across them, so one
  // asked for again while being made is the same link, told once.
  private async link(site: ConnectSite, login: UserLogin): Promise<MadeLink> {
    const key = `${site.server}\0${login.principal.id}`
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
      // Another process's, found by the user's record.
      const user = await this.userOf(site.storage, login.principal.id)
      const known = user.links[site.server]
      const theirs =
        known && (await this.found<LinkValue>(site.storage, 'link', known.id))
      if (theirs) {
        const link = { id: theirs.id, expiresAt: theirs.value.expiresAt }
        this.live.set(key, link)
        return this.made(site, link, false)
      }
      // The oldest goes when there are too many: a link is one user's to
      // ask for again.
      const links = await this.census(site.storage, 'link')
      if (links.size >= this.limits.links) {
        const [id, oldest] = [...links].reduce((a, b) =>
          b[1].expiresAt < a[1].expiresAt ? b : a,
        )
        await this.drop(site.storage, linkRecord(id), oldest)
        links.delete(id)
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
      links.set(link.id, { expiresAt: link.expiresAt, generation: 1 })
      await this.changeUser(site.storage, login.principal.id, (now) => ({
        ...now,
        links: { ...now.links, [site.server]: link },
      }))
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
    // Refused for now: the link is left for when there is room. A user's
    // are counted exactly, each sign-in taking a place in their record
    // before it starts; all of them as the store was last listed.
    const principal = value.principal.id
    const flow = random()
    const expiresAt = this.now() + this.limits.flowLife
    const placed = await this.changeUser(site.storage, principal, (now) =>
      now.signins.length >= this.limits.flowsPerUser
        ? undefined
        : {
            ...now,
            signins: [
              ...now.signins,
              { id: flow, server: site.server, expiresAt },
            ],
          },
    )
    if (!placed) return void page(res, 429, { lines: [TOO_MANY] })
    // Stopped before it is written: its place is given up.
    const unplaced = async (status: number, content: Page) => {
      await this.unplace(site.storage, principal, flow)
      page(res, status, content)
    }
    const flows = await this.census(site.storage, 'signin')
    if (flows.size >= this.limits.flows) return unplaced(503, { lines: [BUSY] })
    // Used once, in whichever process: a second press finds it gone.
    try {
      await site.storage.remove(linkRecord(id), link.generation)
    } catch (error) {
      lostRace(error)
      return unplaced(404, EXPIRED)
    }
    this.uncount(site.storage, 'link', id)
    // As the issuer names itself in the user's tokens: one "jwt" accepts.
    const issuer = value.principal.issuer
    const proving = { nonce: random(), codeVerifier: random() }
    let request: IdentityRequest
    try {
      request = await this.identityRequest(site, issuer, flow, proving)
    } catch (error) {
      this.logger.error(
        `Connect page: ${site.server}: could not send a user to sign in at ${issuer}: ${(error as Error).message}`,
      )
      return unplaced(502, {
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
      expiresAt,
      proving,
    }
    await site.storage.write(signinRecord(flow), signin, 0)
    flows.set(flow, { expiresAt, generation: 1 })
    // This browser signed in as someone else last time: the issuer is
    // asked to let the user choose, once.
    const choose = chosenOther(req, site)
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
    const scope = oidcScope(site)
    return {
      server,
      client: await oidcClient(site, server, redirectUri, scope),
      redirectUri,
      scope,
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
    // Left as it is: whoever has the state alone (from a log, a history)
    // must not end the sign-in of the browser that has the cookie.
    if (!fromBrowser(req, site, state, value.cookie))
      return void page(res, 400, { lines: [OTHER_BROWSER] })
    // Each state is answered once, in whichever process it reaches first.
    const proving = value.proving!
    const taken = { ...value, proving: undefined }
    let at: number
    try {
      at = await site.storage.write(signinRecord(state), taken, generation)
    } catch (error) {
      lostRace(error)
      return void page(res, 400, { lines: [NOT_THIS] })
    }
    let principal: string
    let request: IdentityRequest | undefined
    try {
      // The issuer the link's access token matched, as configured: the
      // principal is made from it, as that token's was.
      const issuer = site.issuers.find((one) =>
        sameIssuer(one, value.principal.issuer),
      )
      if (issuer === undefined)
        throw new Error(
          `${value.principal.issuer} is no longer an issuer the server's "jwt" takes`,
        )
      request = await this.identityRequest(
        site,
        value.principal.issuer,
        state,
        proving,
      )
      ;({ principal } = await identityOf(request, params, {
        ...site,
        issuer,
        principalClaim: site.principalClaims?.idToken,
      }))
    } catch (error) {
      // The issuer no longer knows the client the gateway registered there:
      // the next sign-in registers again (one set in "jwt.oidc" is kept).
      const cause = (error as Error).cause
      if (cause instanceof OAuthTokenError && cause.failure === 'invalidClient')
        await forgetClient(
          request!.server,
          oidcNeeds(request!.redirectUri, request!.scope),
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
      // Another account, or the issuer names one person differently to the
      // gateway than to their client: neither can be told from here, but
      // an issuer known to do so without "principalClaim" is said.
      const fix = site.principalClaims
        ? undefined
        : claimFor(value.principal.issuer)
      const how = fix
        ? ` ${value.principal.issuer} names users differently to each app: set "jwt": {"principalClaim": ${fix}}`
        : ''
      this.logger.info(
        `Connect page: ${site.server}: who signed in with a link could not be matched to the user it was made for; refused.${how}`,
      )
      return this.ended(
        res,
        flow,
        403,
        {
          lines: fix
            ? [
                `Who you signed in to ${value.principal.issuer} as could not be matched to the user this link was made for: ${value.principal.issuer} names users differently to each app, and the gateway is not set up for that yet. Tell the gateway's operator; this page's log says what to set.`,
              ]
            : [
                `Who you signed in to ${value.principal.issuer} as could not be matched to the user this link was made for. Ask your MCP client for a new link, and sign in with the account it uses: you will be asked which.`,
                `If that was the account, ${value.principal.issuer} may name it differently to this app than your client's tokens do: tell the gateway's operator ("jwt.principalClaim").`,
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
      lostRace(error)
      return void page(res, 400, { lines: [NOT_THIS] })
    }
    // Its answer is looked for here, wherever it comes back to.
    let relay = this.relays.get(upstream.state)
    if (!relay) this.relays.set(upstream.state, (relay = new Map()))
    relay.set(state, site)
    started.done.then(
      () => this.settle(site, state, upstream.state, 'done'),
      (error: unknown) =>
        this.settle(
          site,
          state,
          upstream.state,
          'failed',
          // Why, as the server said it: nothing of the gateway's own.
          error instanceof OAuthLoginError ? error.message : undefined,
        ),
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
    failure?: string,
  ) {
    const relay = this.relays.get(state)
    relay?.delete(flow)
    if (relay?.size === 0) this.relays.delete(state)
    await this.update(site, flow, (value) => ({
      ...value,
      outcome,
      ...(failure !== undefined && { failure }),
    })).catch((error: unknown) =>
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
    // Only the newest are looked up, as many as a user may have under way
    // (browsers send cookies oldest first).
    let flow: Found<SigninValue> | undefined
    const newest = [...browserFlows(req)].slice(-this.limits.flowsPerUser)
    for (const [name, value] of newest) {
      const id = name.slice(name.indexOf(COOKIE_PREFIX) + COOKIE_PREFIX.length)
      const one = await this.lookUp<SigninValue>('signin', id)
      if (
        one?.value.upstream?.state === state &&
        // Under the name its site's cookies have: an https one's only as a
        // `__Host-` cookie, which no other host could have set.
        name === flowCookie(one.site, id) &&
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
      lostRace(error)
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
    const failure = ended?.value.failure
    // Ended without taking this answer: it had given up waiting, or took
    // another tab's answer that the page could not mark in time.
    if (outcome !== undefined && !ended!.value.taken)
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
                ? `Signing in to ${site.server} did not complete${failure ? `: ${failure}` : ''}. ${AGAIN}`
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
      stops.forEach((stop) => stop.throwIfAborted())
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
          lostRace(error)
          continue
        }
        // The login takes one answer: another tab's sign-in that joined it
        // takes none. Not marked, its page says how the login ended.
        const others = [...this.relays.get(state)!].filter(
          ([other]) => other !== flow,
        )
        await Promise.all(
          others.map(([other, its]) =>
            this.update(its, other, (value) => ({
              ...value,
              answered: true,
            })).catch(() => {}),
          ),
        )
        return answer
      }
      await this.nap(`answer:${state}`, POLL, stops)
    }
  }

  // When a sign-in of `principal`'s to this site's server, under way in
  // any process, stops waiting for the user; undefined if none is.
  // Found by the user's record, never by listing the store.
  private async underWay(site: ConnectSite, principal: string) {
    const user = await this.userOf(site.storage, principal)
    const until: number[] = []
    for (const { id, server } of user.signins) {
      if (server !== site.server) continue
      const flow = await this.found<SigninValue>(site.storage, 'signin', id)
      const value = flow?.value
      if (
        value?.upstream &&
        value.upstream.expiresAt > this.now() &&
        !value.outcome
      )
        until.push(Math.min(value.upstream.expiresAt, value.expiresAt))
    }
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
      const done = () => {
        clearTimeout(timer)
        stops.forEach((stop) => stop.removeEventListener('abort', aborted))
        this.wakers.off(topic, woken)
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
      this.wakers.on(topic, woken)
      stops.forEach((stop) =>
        stop.addEventListener('abort', aborted, { once: true }),
      )
    })
  }

  private wake(topic: string) {
    this.wakers.emit(topic)
  }

  // Changes a sign-in, as it is now: read again if another process changed
  // it meanwhile. Nothing to change once it ended.
  private async update(
    site: ConnectSite,
    flow: string,
    change: (value: SigninValue) => SigninValue,
  ) {
    await racing(async () => {
      const found = await this.found<SigninValue>(site.storage, 'signin', flow)
      if (!found) return
      await site.storage.write(
        signinRecord(flow),
        change(found.value),
        found.generation,
      )
      this.wake(`outcome:${flow}`)
    })
  }

  // The sign-in ends, as it is now: whatever another process wrote to it
  // meanwhile (how its login ended) goes with it.
  private async end({ site, id, value }: Found<SigninValue>) {
    const record = signinRecord(id)
    await racing(async () => {
      const now = await site.storage.read(record)
      if (now) await site.storage.remove(record, now.generation)
    })
    this.uncount(site.storage, 'signin', id)
    await this.unplace(site.storage, value.principal.id, id)
  }

  // Removes what is no longer needed, unless another process changed or
  // removed it first.
  private async drop(
    storage: OAuthStorage,
    record: OAuthRecord,
    { generation }: { generation: number },
  ) {
    await storage.remove(record, generation).catch(lostRace)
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

  // Every live link, sign-in or user's record in `storage`, by id, for
  // the limits: listed at most once a PRUNE, when what expired is removed
  // (users' records with it), and what this process makes or ends counted
  // meanwhile. What other processes did is counted at the next listing.
  private async census(storage: OAuthStorage, kind: Counted) {
    const now = this.now()
    let censuses = this.censuses.get(storage)
    if (!censuses) this.censuses.set(storage, (censuses = new Map()))
    let census = censuses.get(kind)
    if (!census || now - census.at >= PRUNE) {
      census = { at: now, live: new Map() }
      censuses.set(kind, census)
      for (const one of await storage.list(kind)) {
        const expiresAt = expiryOf(kind, one.value)
        if (expiresAt > now)
          census.live.set(one.key[kind], {
            expiresAt,
            generation: one.generation,
          })
        else await this.drop(storage, { kind, key: one.key }, one)
      }
      if (kind !== 'user') await this.census(storage, 'user')
      if (kind === 'signin') await this.dropPending(storage, now)
    }
    for (const [id, { expiresAt }] of census.live)
      if (expiresAt <= now) census.live.delete(id)
    return census.live
  }

  // Users' logins to servers that never ended (their process stopped):
  // removed a PRUNE after they expired, when nothing resumes them. The
  // gateway's own (`supergateway oauth login`'s) are left to it.
  private async dropPending(storage: OAuthStorage, now: number) {
    for (const one of await storage.list('pending')) {
      const { expiresAt } = Object(one.value) as { expiresAt?: unknown }
      if (
        one.key.principal !== 'local' &&
        typeof expiresAt === 'number' &&
        expiresAt + PRUNE <= now
      )
        await this.drop(storage, { kind: 'pending', key: one.key }, one)
    }
  }

  // Ended or removed here: not counted until the next listing.
  private uncount(storage: OAuthStorage, kind: Counted, id: string) {
    this.censuses.get(storage)?.get(kind)?.live.delete(id)
  }

  // A user's links and sign-ins in `storage`, those that have not expired.
  private async userOf(storage: OAuthStorage, principal: string) {
    const stored = await storage.read(userRecord(principal))
    return unexpired(stored?.value as UserValue | undefined, this.now())
  }

  // Changes a user's record as it is now, read again if another process
  // changed it meanwhile: what expired goes, and the record with it once
  // nothing is left. Whether it changed: `change` may say no (undefined).
  private async changeUser(
    storage: OAuthStorage,
    principal: string,
    change: (now: UserValue) => UserValue | undefined,
  ) {
    const record = userRecord(principal)
    return racing(async () => {
      const stored = await storage.read(record)
      const next = change(
        unexpired(stored?.value as UserValue | undefined, this.now()),
      )
      if (!next) return false
      const generation = stored?.generation ?? 0
      if (next.signins.length || Object.keys(next.links).length)
        await storage.write(record, next, generation)
      else await storage.remove(record, generation)
      return true
    })
  }

  // A sign-in no longer holds one of the user's places.
  private async unplace(
    storage: OAuthStorage,
    principal: string,
    flow: string,
  ) {
    await this.changeUser(storage, principal, (now) => ({
      ...now,
      signins: now.signins.filter(({ id }) => id !== flow),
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
  /** The issuers the server's `jwt` takes, as configured. */
  issuers: string[]
  /** Their keys, if `jwt.jwksUrl` says where: ID tokens are checked by them. */
  jwksUrl?: string
  /** The gateway's own client at the issuer, if registered in advance. */
  oidc?: OidcSettings
  /** As the server's `jwt` checks access tokens: ID tokens are too. */
  algorithms: string[]
  clockSkew: number
  /** The claims naming a user, as the server's `jwt` says (`sub` if not). */
  principalClaims?: PrincipalClaims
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
  /**
   * The gateway's own client metadata document, naming `redirectUri`: the
   * client users sign in to the server as, where the server takes one and
   * no other is configured. Only at an https `baseUrl` an authorization
   * server can fetch from (not loopback).
   */
  clientMetadataUrl?: string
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
 * button pressed. A user's sign-ins are counted exactly, in their record.
 * The totals are counted as the store was last listed, at most a minute
 * ago, with what this process made since: another process's are counted
 * from the next listing, so a total can be passed by what the others made
 * in that minute.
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
// How often a process lists the store, for the limits and to clear what
// expired, at most, in ms.
const PRUNE = 60_000
// A link's or sign-in's id: 32 random bytes.
const ID = /^[\w-]{43}$/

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
  /** Why it failed, as the server's login said. */
  failure?: string
}

type Kept = LinkValue

/**
 * A user's links and sign-ins, as kept in the store (kind `user`, key
 * `{user: <principal id>}`): how theirs are found without listing the
 * store. Each record says what it is now; one named here may have ended.
 */
interface UserValue {
  /** Each server's link, by the server's name. */
  links: Record<string, { id: string; expiresAt: number }>
  /** Sign-ins, each holding one of the user's places until it ends. */
  signins: Array<{ id: string; server: string; expiresAt: number }>
}

interface Found<V> {
  site: ConnectSite
  id: string
  value: V
  generation: number
}

/**
 * Removes a user's links and sign-ins on the connect page, of one server
 * (`server`, its name) or of every one, and their record once nothing of
 * theirs is left: `supergateway oauth logout --user`. How many were removed. A
 * gateway running meanwhile finds them gone.
 */
export async function forgetUser(
  storage: OAuthStorage,
  principal: string,
  server?: string,
) {
  const theirs = (value: unknown) => {
    const kept = Object(value) as Partial<LinkValue>
    return (
      kept.principal?.id === principal &&
      (server === undefined || kept.server === server)
    )
  }
  const listed = async (kind: 'link' | 'signin') =>
    (await storage.list(kind)).map(({ key, value }) => ({ kind, key, value }))
  let removed = 0
  for (const { kind, key, value } of [
    ...(await listed('link')),
    ...(await listed('signin')),
  ])
    if (theirs(value) && (await storage.discard({ kind, key }))) removed++
  const record = userRecord(principal)
  await racing(async () => {
    // One that cannot be read goes, if all of theirs is to.
    const stored = await storage.read(record).catch((error: unknown) => {
      if (error instanceof OAuthStorageError) return undefined
      throw error
    })
    if (!stored && server !== undefined) return
    const value = Object(stored?.value) as Partial<UserValue>
    const links = Object.fromEntries(
      Object.entries(value.links ?? {}).filter(
        ([name]) => server !== undefined && name !== server,
      ),
    )
    const signins = (value.signins ?? []).filter(
      (one) => server !== undefined && one.server !== server,
    )
    if (signins.length || Object.keys(links).length)
      await storage.write(record, { links, signins }, stored!.generation)
    else await storage.discard(record)
  })
  return removed
}

/**
 * Where the gateway serves its client metadata document for `base` (its
 * `baseUrl`, without a last /), or undefined where an authorization server
 * could not fetch it: plain http, or this machine.
 */
export function hostedClientUrl(base: string) {
  const { protocol, hostname } = new URL(base)
  if (
    protocol !== 'https:' ||
    isLoopback(hostname) ||
    hostname.endsWith('.localhost')
  )
    return undefined
  return `${base}${CONNECT_PATH}/client.json`
}

const linkRecord = (id: string): OAuthRecord => ({
  kind: 'link',
  key: { link: id },
})

const signinRecord = (id: string): OAuthRecord => ({
  kind: 'signin',
  key: { signin: id },
})

const userRecord = (principal: string): OAuthRecord => ({
  kind: 'user',
  key: { user: principal },
})

// What the limits count.
type Counted = 'link' | 'signin' | 'user'

interface Census {
  /** When the store was listed, in ms since the epoch. */
  at: number
  live: Map<string, { expiresAt: number; generation: number }>
}

// When a record counted for the limits expires: a user's, once all of
// theirs have.
function expiryOf(kind: Counted, value: unknown) {
  if (kind !== 'user') return (value as Kept).expiresAt
  const { links, signins } = unexpired(value as UserValue, -Infinity)
  return Math.max(
    ...Object.values(links).map(({ expiresAt }) => expiresAt),
    ...signins.map(({ expiresAt }) => expiresAt),
  )
}

// A user's links and sign-ins that have not expired by `now`.
const unexpired = (user: UserValue | undefined, now: number): UserValue => ({
  links: Object.fromEntries(
    Object.entries(user?.links ?? {}).filter(
      ([, { expiresAt }]) => expiresAt > now,
    ),
  ),
  signins: (user?.signins ?? []).filter(({ expiresAt }) => expiresAt > now),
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
  scope: string,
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
  return clientFor(server, {}, oidcNeeds(redirectUri, scope), site.storage)
}

// What the gateway asks the issuer for: who signed in; and, for a claim
// naming them other than `sub` (Entra's `oid`), their profile, which holds
// it.
const oidcScope = (site: ConnectSite) =>
  (site.principalClaims?.idToken ?? 'sub') === 'sub'
    ? 'openid'
    : 'openid profile'

/**
 * How users are best named at an issuer known to name one person
 * differently to each app, as `principalClaim` would say it; undefined for
 * any other.
 */
export function claimFor(issuer: string) {
  let url: URL
  try {
    url = new URL(issuer)
  } catch {
    return undefined
  }
  // Microsoft Entra: a pairwise `sub`; `oid` is the user's.
  if (
    url.hostname === 'login.microsoftonline.com' ||
    url.hostname === 'sts.windows.net'
  )
    return '"oid"'
  // Okta's own authorization servers: the access token's `sub` is the
  // login name, its `uid` the id that is the ID token's `sub`.
  if (
    /(^|\.)(okta|oktapreview|okta-emea)\.com$/.test(url.hostname) &&
    /^\/oauth2(\/|$)/.test(url.pathname)
  )
    return '{"accessToken": "uid", "idToken": "sub"}'
  return undefined
}

// What the gateway registers itself at the issuer as.
const oidcNeeds = (redirectUri: string, scope: string): ClientNeeds => ({
  redirectUri,
  grantTypes: ['authorization_code'],
  scope,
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

// At an https `baseUrl`, the cookies' names start with `__Host-`: a
// browser takes such a cookie only Secure, for the whole origin (`Path=/`)
// and with no `Domain`, so no other host under the same name (a sibling
// subdomain, an http page) can set or overwrite one (RFC 6265bis §4.1.3.2).
const HOST_PREFIX = '__Host-'

const secure = (site: ConnectSite) => new URL(site.base).protocol === 'https:'

// A cookie's name at the site.
const cookieName = (site: ConnectSite, name: string) =>
  secure(site) ? `${HOST_PREFIX}${name}` : name

// The cookie of sign-in `flow` at the site.
const flowCookie = (site: ConnectSite, flow: string) =>
  cookieName(site, `${COOKIE_PREFIX}${flow}`)

// The sign-in cookies a request carries, by name (either kind of site's),
// in the order sent, with the value each holds.
function browserFlows(req: IncomingMessage) {
  const flows = new Map<string, string>()
  ;(req.headers.cookie ?? '').split(';').forEach((part) => {
    const at = part.indexOf('=')
    const name = part.slice(0, at).trim()
    if (
      name.startsWith(COOKIE_PREFIX) ||
      name.startsWith(`${HOST_PREFIX}${COOKIE_PREFIX}`)
    )
      flows.set(name, part.slice(at + 1).trim())
  })
  return flows
}

// Whether the request carries the cookie of the browser that started
// sign-in `flow`.
const fromBrowser = (
  req: IncomingMessage,
  site: ConnectSite,
  flow: string,
  hash: string,
) => {
  const value = browserFlows(req).get(flowCookie(site, flow))
  return value !== undefined && sameCookie(value, hash)
}

// Another process wrote or removed it first; anything else is the store
// failing, and thrown.
function lostRace(error: unknown) {
  if (!(error instanceof OAuthConflictError)) throw error
}

const sameCookie = (value: string, hash: string) =>
  timingSafeEqual(digest(value), Buffer.from(hash, 'hex'))

const cookieAttributes = (site: ConnectSite) =>
  secure(site)
    ? ['Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure']
    : [
        // The page's path as a browser has it, dot segments resolved.
        `Path=${new URL(`${site.base}${CONNECT_PATH}`).pathname}`,
        'HttpOnly',
        'SameSite=Lax',
      ]

function cookie(
  site: ConnectSite,
  flow: string,
  value: string,
  limits: ConnectLimits,
) {
  const [path, ...rest] = cookieAttributes(site)
  return [
    `${flowCookie(site, flow)}=${value}`,
    path,
    `Max-Age=${Math.ceil(limits.flowLife / 1000)}`,
    ...rest,
  ].join('; ')
}

// The sign-in's cookie, gone.
const cleared = (site: ConnectSite, flow: string) => {
  const [path, ...rest] = cookieAttributes(site)
  return [`${flowCookie(site, flow)}=`, path, 'Max-Age=0', ...rest].join('; ')
}

// Set where a browser signed in at the issuer as someone other than the
// link's user: its next sign-in there lets the user choose the account.
// Outside COOKIE_PREFIX, which names sign-ins.
const OTHER_COOKIE = 'sg-other-account'

// For as long as a link lasts: the new one the user asks their client for.
const otherChosen = (site: ConnectSite, limits: ConnectLimits) => {
  const [path, ...rest] = cookieAttributes(site)
  return [
    `${cookieName(site, OTHER_COOKIE)}=1`,
    path,
    `Max-Age=${Math.ceil(limits.linkLife / 1000)}`,
    ...rest,
  ].join('; ')
}

const otherCleared = (site: ConnectSite) => {
  const [path, ...rest] = cookieAttributes(site)
  return [
    `${cookieName(site, OTHER_COOKIE)}=`,
    path,
    'Max-Age=0',
    ...rest,
  ].join('; ')
}

const chosenOther = (req: IncomingMessage, site: ConnectSite) =>
  (req.headers.cookie ?? '')
    .split(';')
    .some((part) => part.trim() === `${cookieName(site, OTHER_COOKIE)}=1`)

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
