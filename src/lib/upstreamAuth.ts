import { readFile } from 'node:fs/promises'
import type { EntryOAuth } from '../config/cliForEntry.js'
import type { Logger } from '../types.js'
import {
  LOGIN_WAIT,
  LoginDenialError,
  type LoginDenial,
  type LoginEvent,
  type LoginStatus,
} from './loginDenial.js'
import { grantClient, type ClientSettings } from './oauthClient.js'
import { discover, type Discovered } from './oauthDiscovery.js'
import {
  accessToken,
  LoginRequiredError,
  type GrantContext,
  type GrantRequest,
  type GrantValue,
} from './oauthGrant.js'
import {
  login,
  loginScope,
  OAuthLoginError,
  PEEK,
  type LoginPrompt,
} from './oauthLogin.js'
import {
  tokenDirOf,
  FileOAuthStorage,
  OAuthStorageError,
  type OAuthRecord,
  type OAuthStorage,
} from './oauthStorage.js'
import { probing } from './serverHealth.js'
import type { Connect, LoginChallenge, Started } from './connectPage.js'
import type { Fetch } from './upstreamFetch.js'
import { redactUrl } from './urlCredentials.js'

/** Browsers opened for one server without a login completing, at most. */
export const OPENS = 3

export interface UpstreamAuthOptions {
  /** The remote server's URL. */
  url: URL
  /** The headers configured for it. */
  headers: Record<string, string>
  logger: Logger
  oauth: EntryOAuth
  storage?: OAuthStorage
  openBrowser: (url: string) => Promise<boolean>
  /** Told each login that needs the user: observe-only. */
  onLogin?: (event: LoginEvent) => void
  /** The Node version; OAuth needs 20 or later. */
  node?: string
  /**
   * With `tokenSharing: "user"`: the user whose grant this is (their
   * principal id, and their token's issuer); none for a request from no
   * user, which is refused.
   */
  user?: { id: string; issuer: string }
  /** With `tokenSharing: "user"`: the connect page users sign in through. */
  connect?: Connect
}

interface Challenge extends LoginChallenge {
  error?: string
}

/** The login under way, and what it showed the user. */
interface Running {
  done: Promise<void>
  prompt?: LoginPrompt
  /** The first prompt; undefined if the login completed without one. */
  prompted: Promise<LoginPrompt | undefined>
  /** Settles `prompted`. */
  told(prompt: LoginPrompt): void
}

/**
 * Signs in to one remote server, for every request sent to it. Nothing is
 * looked up until the server first answers 401: one that never asks for a
 * token is sent none, as before.
 *
 * Each request is sent again at most once with a new token (refreshed, or
 * from a login), and waits for a login at most `loginWait`; past that it is
 * answered with a denial carrying where to sign in, and the login goes on.
 *
 * With `tokenSharing: "user"`, there is one for each user (`user`), with
 * that user's grant; a request is never made with anyone else's. A login
 * is not started by a request, which is answered with a link to the
 * connect page: the user starts it there, once they proved who they are.
 */
export class UpstreamAuth {
  private readonly storage: OAuthStorage
  private readonly problems: string[]
  private found?: Promise<Discovered>
  private running?: Running
  // A login that failed in a way that a new one would only repeat (with
  // `tokenSharing: "user"`, the server's: see serverFailures).
  private failedFor?: LoginDenial
  private opened = 0
  // The login whose tokens the server refused: tried again only once
  // another login replaces it.
  private rejected?: number
  // The token last sent, and when it expires: for status().
  private current?: string
  private expiresAt?: number
  private refreshing = 0
  // What the server last asked for: what a login from the connect page
  // asks for too.
  private challenge?: Challenge
  private readonly perUser: boolean
  // The user was sent their link, and has sent no working token since.
  private linked = false
  // Why the user's last sign-in failed, for them alone: said with their
  // next link, until a login of theirs starts again.
  private lastFailed?: string

  constructor(private readonly options: UpstreamAuthOptions) {
    const { oauth, headers } = options
    this.storage =
      options.storage ?? new FileOAuthStorage(tokenDirOf(oauth.tokenDir))
    this.problems = [...oauth.problems]
    this.perUser = oauth.settings.tokenSharing === 'user'
    const major = Number((options.node ?? process.versions.node).split('.')[0])
    if (major < 20)
      this.problems.push('Signing in to a server needs Node 20 or later')
    if (
      Object.keys(headers).some(
        (name) => name.toLowerCase() === 'authorization',
      )
    )
      this.problems.push(
        `"oauth" and an Authorization header (or oauth2Bearer) are both set for ${oauth.server}: keep one`,
      )
    if (oauth.settings.loginMethod === 'paste')
      this.problems.push(
        '"loginMethod": "paste" needs a terminal to paste into, which a running gateway does not read: use "browser" or "device"',
      )
  }

  /** `send`, with a token wherever the server wants one. */
  wrap(send: Fetch): Fetch {
    return async (input, init = {}) => {
      // Before the first 401, nothing is known, and nothing is sent.
      let sent = this.found ? await this.token() : undefined
      let response = await send(input, withToken(init, sent))
      for (let tries = 0; needsToken(response); tries++) {
        const challenge = challengeOf(response)
        // A body that cannot be sent twice is answered as it is.
        if (tries === 2 || !resendable(init)) {
          if (tries === 2) await this.reject(response)
          return response
        }
        await response.body?.cancel()
        sent = await this.next(challenge, sent, init.signal ?? undefined)
        response = await send(input, withToken(init, sent))
      }
      return response
    }
  }

  // The token kept, if any; undefined where a login is needed first.
  private async token() {
    try {
      return await this.using(await accessToken(await this.context()))
    } catch (error) {
      if (error instanceof LoginRequiredError) return undefined
      throw this.failure(error)
    }
  }

  // The token to send after `challenge`: refreshed, or from a login.
  private async next(
    challenge: Challenge,
    sent: string | undefined,
    signal: AbortSignal | undefined,
  ) {
    if (this.problems.length)
      throw this.denial('loginFailed', this.problems.join('; '))
    // Each user's own grant, and no one's for a request from no user (an
    // API key's, a health check's).
    if (this.perUser && !this.options.user)
      throw this.denial(
        'userRequired',
        'each user signs in to it with their own account ("tokenSharing": "user"), and this request is from no user (no access token, an API key, or a token a service got for itself): send it with a user\'s access token that "jwt" accepts',
      )
    const lasting = this.lasting
    if (lasting) throw new LoginDenialError(lasting)
    const found = await this.discovered(challenge)
    this.challenge = challenge
    if (challenge.status === 401) {
      const grant = await this.grant(found)
      if (sent !== undefined && loginOf(grant) === this.rejected)
        throw this.tokenRejected(found)
      this.refreshing++
      try {
        const token = await accessToken(await this.context(), sent)
        if (token !== sent) return await this.using(token)
      } catch (error) {
        if (!(error instanceof LoginRequiredError)) throw this.failure(error)
      } finally {
        this.refreshing--
      }
    }
    // A health check is told, and starts nothing.
    if (probing.getStore())
      throw this.loginRequired(found, this.running?.prompt)
    return this.afterLogin(found, challenge, signal)
  }

  // The token sent from now on; its expiry is read once per token.
  private async using(token: string) {
    this.linked = false
    if (token !== this.current) {
      this.current = token
      this.expiresAt = (await this.grant(await this.found!))?.expiresAt
    }
    return token
  }

  // A failure another login would only repeat. A user's view shares the
  // server's: only one of the gateway's configuration is kept, for all.
  private get lasting() {
    return this.perUser
      ? serverFailures.get(this.options.oauth)
      : this.failedFor
  }

  /** Whether a login runs here now: what is kept for it can't go. */
  busy() {
    return this.running !== undefined
  }

  /**
   * The user's login, from the connect page, in whichever process it
   * reached: the server's metadata found from what it asked for, if this
   * process has not asked it yet. The one under way, or a new one; none if
   * they are signed in already (in another tab, say).
   */
  async connectLogin(challenge: LoginChallenge): Promise<Started> {
    const found = await this.discovered(challenge)
    // What the server asked this process last, if it did, is the latest.
    this.challenge ??= challenge
    return this.hosted(found)
  }

  /** Where signing in stands: from what this gateway knows, never asked. */
  status(): LoginStatus {
    const prompt = this.running?.prompt
    if (this.running)
      return {
        state: 'loginRequired',
        ...(prompt && {
          url: prompt.verificationUriComplete ?? prompt.url,
          ...(prompt.userCode && { userCode: prompt.userCode }),
        }),
      }
    const lasting = this.lasting
    if (lasting) return { state: 'loginRequired', error: lasting.message }
    if (this.linked) return { state: 'loginRequired' }
    if (this.refreshing) return { state: 'refreshing' }
    if (this.current === undefined) return { state: 'none' }
    return {
      state: 'authorized',
      ...(this.expiresAt !== undefined && {
        expiresAt: new Date(this.expiresAt).toISOString(),
      }),
    }
  }

  // A login, waited for up to `loginWait`. A user's is started from the
  // connect page, never here: one under way is waited for, and without
  // one, the request is answered with the user's link.
  private async afterLogin(
    found: Discovered,
    challenge: Challenge,
    signal: AbortSignal | undefined,
  ) {
    // A user's login under way in another process: its grant is waited
    // for in the store.
    if (this.perUser && !this.running) {
      if (await this.signedInElsewhere(found, signal)) return this.afterSignIn()
      throw await this.linkDenial(found)
    }
    const running = this.running ?? this.login(found, challenge)
    const wait = this.options.oauth.settings.loginWait ?? LOGIN_WAIT
    let timer: NodeJS.Timeout | undefined
    let stop: (() => void) | undefined
    const waited = await Promise.race([
      running.done.then(
        () => true,
        (error: unknown) => {
          throw this.failure(error)
        },
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), wait)
      }),
      // A request given up on stops waiting; the login goes on.
      new Promise<never>((_, reject) => {
        stop = () => reject(signal!.reason)
        signal?.addEventListener('abort', stop, { once: true })
        if (signal?.aborted) stop()
      }),
    ]).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop!)
    })
    if (!waited)
      throw this.perUser
        ? await this.linkDenial(found)
        : this.loginRequired(found, running.prompt)
    return this.afterSignIn()
  }

  private async afterSignIn() {
    try {
      return await this.using(await accessToken(await this.context()))
    } catch (error) {
      throw this.failure(error)
    }
  }

  // Whether the user's login, under way through the connect page in
  // another process, brought a grant within `loginWait`: looked for in the
  // store each PEEK, until it does, or that login ends or stops waiting.
  private async signedInElsewhere(
    found: Discovered,
    signal: AbortSignal | undefined,
  ) {
    const { connect, user, oauth } = this.options
    const until = await connect!.underWay(user!.id)
    if (until === undefined) return false
    const before = loginOf(await this.grant(found))
    const end = Math.min(
      Date.now() + (oauth.settings.loginWait ?? LOGIN_WAIT),
      until,
    )
    const signedIn = async () => {
      const grant = await this.grant(found)
      return (
        grant !== undefined && !grant.loginRequired && loginOf(grant) !== before
      )
    }
    for (;;) {
      const left = end - Date.now()
      if (left <= 0) return false
      await pause(Math.min(PEEK, left), signal)
      if (await signedIn()) return true
      // Ended, the grant written first: one more look settles it.
      if ((await connect!.underWay(user!.id)) === undefined) return signedIn()
    }
  }

  // The login under way, or a new one. It goes on after requests stop
  // waiting for it, and its outcome is kept for the next.
  private login(found: Discovered, challenge: Challenge): Running {
    if (this.running) return this.running
    this.lastFailed = undefined
    let prompted!: (prompt: LoginPrompt | undefined) => void
    let failed!: (error: unknown) => void
    const running: Running = {
      done: Promise.resolve(),
      prompted: new Promise((resolve, reject) => {
        prompted = resolve
        failed = reject
      }),
      told: (prompt) => prompted(prompt),
    }
    running.done = this.signIn(found, challenge, running)
      .then(() => {
        this.opened = 0
      })
      .finally(() => {
        this.running = undefined
      })
    // Settled by the first prompt, if the login ends without one.
    running.done.then(() => prompted(undefined), failed)
    // A request that stopped waiting must not leave it unhandled, nor a
    // login nobody started from the connect page.
    running.done.catch(() => {})
    running.prompted.catch(() => {})
    this.running = running
    return running
  }

  private async signIn(
    found: Discovered,
    challenge: Challenge,
    running: Running,
  ) {
    const { settings, server } = this.options.oauth
    const { user, connect } = this.options
    const grant = await this.grant(found)
    try {
      await login({
        storage: this.storage,
        record: this.record(found),
        server: found.authServer,
        clientSettings: await this.clientSettings(),
        // A user's comes back to the connect page.
        method: user
          ? 'hosted'
          : settings.loginMethod === 'device'
            ? 'device'
            : 'browser',
        for: { server, ...(user && { principal: user.id }) },
        resource: found.resource,
        scope: loginScope({
          // A step-up asks for what the server said it needs, too.
          configured:
            settings.scopes === undefined || challenge.status === 401
              ? settings.scopes
              : [settings.scopes, challenge.scope ?? ''].flat(),
          challenged: challenge.scope,
          resourceScopes: found.scopesSupported,
          serverScopes: found.authServer.scopesSupported,
          granted: grant?.scope,
        }),
        redirectUrl: user ? connect!.redirectUri : settings.redirectUrl,
        callbackPort: settings.callbackPort,
        callbackHost: settings.callbackHost,
        callbackListen: settings.callbackListen,
        authorizationParams: settings.authorizationParams,
        timeout: settings.loginTimeout,
        requested: this.requested(),
        onPrompt: (prompt) => {
          running.prompt = prompt
          running.told(prompt)
          // A user's is where the connect page sends their browser, and
          // shown nowhere else.
          if (!user) this.show(prompt)
        },
        ...(user && {
          readAnswer: (signal: AbortSignal) =>
            connect!.answer(stateOf(running.prompt!.url), signal),
        }),
        openBrowser: (url) => this.open(url),
      })
    } catch (error) {
      // Refused, or not possible with this server: another login would
      // only repeat it. Anything else may go next time, and so may what
      // came back in the redirect: any client given the address could have
      // written that. A user's login fails for them alone, said with their
      // next link, unless the gateway's configuration failed it: that is
      // the server's, for every user.
      if (error instanceof OAuthLoginError && !this.perUser) {
        if (
          !error.redirected &&
          (error.failure === 'refused' || error.failure === 'unsupported')
        )
          this.failedFor = this.failure(error).denial
      } else if (
        error instanceof OAuthLoginError &&
        configuration(error, settings.clientId !== undefined)
      )
        serverFailures.set(
          this.options.oauth,
          this.denial(
            'loginFailed',
            `signing in fails for every user, as the gateway is configured: ${error.message}`,
          ).denial,
        )
      else if (this.perUser)
        this.lastFailed = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  private show(prompt: LoginPrompt) {
    const { logger, oauth, onLogin } = this.options
    onLogin?.({
      server: oauth.server,
      url: prompt.verificationUriComplete ?? prompt.url,
      ...(prompt.userCode && {
        userCode: prompt.userCode,
        verificationUri: prompt.url,
      }),
      expiresAt: new Date(prompt.expiresAt).toISOString(),
    })
    const where = prompt.userCode
      ? `open ${prompt.url} and enter ${prompt.userCode}`
      : `open ${prompt.url}`
    logger.error(
      prompt.runByAnother
        ? `${oauth.server}: another supergateway is signing in to ${prompt.issuer}; to complete it, ${where}`
        : `${oauth.server}: sign in to ${prompt.issuer}: ${where}`,
    )
  }

  // Opens a browser, unless enough have been opened with nobody signing in.
  private async open(url: string) {
    if (this.opened >= OPENS) {
      if (this.opened++ === OPENS)
        this.options.logger.error(
          `${this.options.oauth.server}: not opening a browser again until a login completes`,
        )
      return false
    }
    this.opened++
    return this.options.openBrowser(url)
  }

  private discovered(challenge: Challenge) {
    const { url, oauth, headers } = this.options
    const { settings } = oauth
    this.found ??= discover(url, {
      resourceMetadataUrl: challenge.resourceMetadata,
      authServerMetadataUrl: settings.authServerMetadataUrl,
      issuer: settings.issuer,
      resource: settings.resource,
      request: { originHeaders: { origin: url.origin, headers } },
    }).then(
      (found) => {
        if (
          settings.authServerMetadataUrl &&
          found.listed &&
          !found.listed.includes(found.authServer.issuer)
        )
          this.options.logger.error(
            `${oauth.server}: the authorization server configured, ${found.authServer.issuer}, is not one ${redactUrl(url)} names (${found.listed.join(', ')})`,
          )
        return found
      },
      (error) => {
        // Looked for again by the next request.
        this.found = undefined
        throw this.failure(error)
      },
    )
    return this.found
  }

  private record(found: Discovered): OAuthRecord {
    return {
      kind: 'grant',
      key: {
        principal: this.options.user?.id ?? 'local',
        issuer: found.authServer.issuer,
        resource: found.resourceId,
      },
    }
  }

  private async grant(found: Discovered) {
    return (await this.storage.read(this.record(found)))?.value as
      GrantValue | undefined
  }

  private async context(): Promise<GrantContext> {
    const found = await this.found!
    const settings = await this.clientSettings()
    const grant = await this.grant(found)
    const { client, forget } = grant
      ? await grantClient(
          found.authServer,
          settings,
          grant.clientId,
          this.storage,
        )
      : { client: { clientId: '' }, forget: undefined }
    const scopes = this.options.oauth.settings.scopes
    return {
      storage: this.storage,
      record: this.record(found),
      server: found.authServer,
      client,
      resource: found.resource,
      scope: scopes === undefined ? undefined : [scopes].flat().join(' '),
      clientRefused: forget,
      requested: this.requested(),
    }
  }

  private async clientSettings(): Promise<ClientSettings> {
    const { settings } = this.options.oauth
    return {
      clientId: settings.clientId,
      clientSecret:
        settings.clientSecret ??
        (settings.clientSecretFile === undefined
          ? undefined
          : (await readFile(settings.clientSecretFile, 'utf8')).trim()),
      authMethod: settings.tokenEndpointAuthMethod,
      clientMetadataUrl: settings.clientMetadataUrl,
      registration: settings.registration,
    }
  }

  private requested(): GrantRequest {
    const { scopes, authorizationParams, clientMetadataUrl } =
      this.options.oauth.settings
    return {
      ...(scopes !== undefined && { scope: [scopes].flat().join(' ') }),
      ...(authorizationParams && { authorizationParams }),
      ...(clientMetadataUrl && { clientMetadataUrl }),
    }
  }

  // The server refused a token just issued: said once, and not asked for
  // again until another login.
  private async reject(response: Response) {
    await response.body?.cancel()
    const found = await this.found!
    this.rejected = loginOf(await this.grant(found))
    throw this.tokenRejected(found)
  }

  private tokenRejected(found: Discovered) {
    const { settings } = this.options.oauth
    return this.denial(
      'tokenRejected',
      `${redactUrl(this.options.url)} refused the token ${found.authServer.issuer} issued for it (resource ${found.resource ?? 'not named'}, scopes ${[settings.scopes ?? 'as the server chose'].flat().join(' ')}): check "resource", "authorizationParams" and "scopes"`,
      found,
    )
  }

  // A user's denial: their link to the connect page, the same until it is
  // used or expires. A new one is told to the library's `onLogin` too.
  private async linkDenial(found: Discovered) {
    const { oauth, connect, onLogin, logger } = this.options
    const user = this.options.user!
    const issuer = found.authServer.issuer
    const { status, resourceMetadata, scope } = this.challenge!
    let link
    try {
      link = await connect!.link({
        principal: user,
        issuer,
        challenge: { status, resourceMetadata, scope },
      })
    } catch (error) {
      throw this.failure(error)
    }
    const expiresAt = new Date(link.expiresAt).toISOString()
    this.linked = true
    if (link.fresh) {
      logger.info(
        `${oauth.server}: a user needs to sign in to ${issuer}; their client is sent a link to the connect page`,
      )
      onLogin?.({
        server: oauth.server,
        url: link.url,
        expiresAt,
        principal: user.id,
      })
    }
    const failed = this.lastFailed
      ? ` (your last sign-in failed: ${this.lastFailed})`
      : ''
    return new LoginDenialError({
      reason: 'loginRequired',
      message: `Login required${failed}: sign in to ${issuer} for ${oauth.server} with your own account: open ${link.url}`,
      url: link.url,
      expiresAt,
      server: oauth.server,
      issuer,
      ...(found.resource && { resource: found.resource }),
    })
  }

  private async hosted(found: Discovered): Promise<Started> {
    if (!this.running)
      try {
        await accessToken(await this.context())
        return { connected: true }
      } catch (error) {
        if (!(error instanceof LoginRequiredError)) throw error
      }
    // A request asked first: its challenge is kept.
    const running = this.login(found, this.challenge!)
    const prompt = await running.prompted
    if (!prompt) return { connected: true }
    // Its browser comes back to that process's page, not this one's.
    if (prompt.runByAnother) return { elsewhere: true }
    return { url: prompt.url, done: running.done, expiresAt: prompt.expiresAt }
  }

  private loginRequired(found: Discovered, prompt?: LoginPrompt) {
    const where = prompt
      ? prompt.userCode
        ? `open ${prompt.url} and enter ${prompt.userCode}`
        : `open ${prompt.url}`
      : this.running
        ? "the address is in the gateway's log"
        : "a client's request starts the login"
    return new LoginDenialError({
      reason: 'loginRequired',
      message: `Login required: sign in to ${found.authServer.issuer} for ${this.options.oauth.server}: ${where}`,
      ...(prompt && {
        url: prompt.verificationUriComplete ?? prompt.url,
        ...(prompt.userCode && { userCode: prompt.userCode }),
        expiresAt: new Date(prompt.expiresAt).toISOString(),
      }),
      server: this.options.oauth.server,
      issuer: found.authServer.issuer,
      ...(found.resource && { resource: found.resource }),
    })
  }

  private denial(
    reason: LoginDenial['reason'],
    message: string,
    found?: Discovered,
  ) {
    return new LoginDenialError({
      reason,
      message: `${this.options.oauth.server}: ${message}`,
      server: this.options.oauth.server,
      ...(found && { issuer: found.authServer.issuer }),
      ...(found?.resource && { resource: found.resource }),
    })
  }

  // Anything that stopped a sign-in, as the denial a client is given.
  // Everything here throws Errors, never a denial: the store, discovery,
  // the login.
  private failure(error: unknown): LoginDenialError {
    const { message } = error as Error
    if (error instanceof OAuthStorageError)
      return this.denial('loginFailed', `the token store: ${message}`)
    return this.denial('loginFailed', message)
  }
}

// With `tokenSharing: "user"`, each server's login failure that another
// would only repeat for any user: the gateway's configuration (its client,
// its scopes), not one user's sign-in. By the server's settings, so a
// reload that changes them starts over.
const serverFailures = new WeakMap<EntryOAuth, LoginDenial>()

// The authorization server's errors that are about the gateway's client or
// what it asks for, not the user (RFC 6749 §4.1.2.1, §5.2).
const CONFIGURATION = new Set([
  'invalid_client',
  'unauthorized_client',
  'unsupported_response_type',
  'unsupported_grant_type',
  'invalid_scope',
])

// Whether the gateway's configuration failed a login, as its settings, the
// server's metadata, or the server's own answer to the gateway proved it:
// never what came back in the redirect (whoever holds the sign-in could
// have written that), nor what may pass (`failed`). `invalid_client` is
// only for a client the operator set (`clientId`): one the gateway
// registered is forgotten then, and the next login registers again.
const configuration = (error: OAuthLoginError, clientSet: boolean) =>
  !error.redirected &&
  (error.failure === 'unsupported' ||
    (error.failure === 'refused' &&
      error.serverError !== undefined &&
      CONFIGURATION.has(error.serverError) &&
      (clientSet || error.serverError !== 'invalid_client')))

// Waits `ms`; rejected with the reason once `signal` aborts.
const pause = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer)
      reject(signal!.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }, ms)
    signal?.addEventListener('abort', stop, { once: true })
    if (signal?.aborted) stop()
  })

// The state an authorization request sends: every one the gateway makes
// has one.
const stateOf = (url: string) => new URL(url).searchParams.get('state')!

// Which login a grant is from: its time, or 0 for one from before that was
// kept.
const loginOf = (grant: GrantValue | undefined) => grant?.loggedInAt ?? 0

const needsToken = (response: Response) =>
  response.status === 401 ||
  (response.status === 403 &&
    challengeOf(response).error === 'insufficient_scope')

const resendable = (init: RequestInit) =>
  init.body === undefined || init.body === null || typeof init.body === 'string'

function withToken(init: RequestInit, token: string | undefined) {
  if (token === undefined) return init
  const headers = new Headers(init.headers)
  headers.set('authorization', `Bearer ${token}`)
  return { ...init, headers }
}

/** The Bearer challenge's parameters (RFC 6750 §3, RFC 9728 §5.1). */
export function challengeOf(response: Response): Challenge {
  const header = response.headers.get('www-authenticate') ?? ''
  const params: Record<string, string> = {}
  const bearer = /(?:^|,)\s*Bearer\b([^]*)/i.exec(header)?.[1] ?? ''
  for (const [, name, quoted, bare] of bearer.matchAll(
    /([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g,
  ))
    params[name.toLowerCase()] ??= quoted?.replace(/\\(.)/g, '$1') ?? bare
  return {
    status: response.status,
    resourceMetadata: params.resource_metadata,
    scope: params.scope,
    error: params.error,
  }
}
