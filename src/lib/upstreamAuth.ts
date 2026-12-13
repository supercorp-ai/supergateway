import { readFile } from 'node:fs/promises'
import type { EntryOAuth } from '../config/cliForEntry.js'
import type { Logger } from '../types.js'
import {
  LOGIN_WAIT,
  LoginDenialError,
  type LoginDenial,
  type LoginCode,
  type LoginEvent,
  type LoginStatus,
} from './loginDenial.js'
import {
  grantClient,
  issuerKey,
  registeredBy,
  type ClientSettings,
} from './oauthClient.js'
import {
  covers,
  withoutQuery,
  discover,
  type AuthServer,
  type Discovered,
} from './oauthDiscovery.js'
import {
  accessToken,
  backoffAfter,
  clientToken,
  LoginRequiredError,
  requestKey,
  type GrantContext,
  type GrantRequest,
  type GrantValue,
} from './oauthGrant.js'
import {
  login,
  loginScope,
  OAuthLoginError,
  PEEK,
  type LoginContext,
  type LoginMethod,
  type LoginPrompt,
} from './oauthLogin.js'
import {
  oauthDirOf,
  FileOAuthStorage,
  OAuthStorageError,
  racing,
  type OAuthRecord,
  type OAuthStorage,
  type Stored,
} from './oauthStorage.js'
import {
  ClientKeyError,
  clientKey,
  OAuthTokenError,
  revokeToken,
  type TokenFailure,
} from './oauthTokens.js'
import { LockBusyError } from './fileLock.js'
import { busy, OAuthBusyError, OAuthHttpError, printable } from './oauthHttp.js'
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

/** How `supergateway oauth login` signs in, beside what is configured. */
export interface CommandLogin {
  method: LoginMethod
  /** paste: what the user pastes. */
  readAnswer?: (signal: AbortSignal) => Promise<string>
  /** Shows the user where to sign in. */
  onPrompt: (prompt: LoginPrompt) => void | Promise<void>
  /** Sends to the remote server, to hear how it asks for a login. */
  send: Fetch
  signal?: AbortSignal
  /**
   * The server speaks SSE: asked with a GET of its stream, as the gateway
   * asks it. Else a POST, as to a Streamable HTTP server.
   */
  sse?: boolean
}

/** How `supergateway oauth logout` asks the server which login is its. */
export type Probe = Pick<CommandLogin, 'send' | 'signal' | 'sse'>

/** What `supergateway oauth login` got. */
export interface LoggedIn {
  issuer: string
  resource: string
  clientId: string
  scope?: string
  /** ms since the epoch; undefined if the server did not say. */
  expiresAt?: number
}

/** What `supergateway oauth logout` did. */
export interface LoggedOut {
  /** Records removed: a grant, a login under way. */
  removed: number
  /** What could not be done, though the logout went on. */
  warnings: string[]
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
 * With `"grant": "client_credentials"` the client is its own account: no one
 * signs in, and a token is asked for whenever one is needed.
 *
 * With `tokenSharing: "user"`, there is one for each user (`user`), with
 * that user's grant; a request is never made with anyone else's. A login
 * is not started by a request, which is answered with a link to the
 * connect page: the user starts it there, once they proved who they are.
 */
export class UpstreamAuth {
  private readonly fixedAuthorization: boolean
  private readonly storage: OAuthStorage
  private readonly problems: string[]
  // Only a running gateway has nowhere to paste into.
  private readonly pasteProblem: string[] = []
  private found?: Promise<Discovered>
  private running?: Running
  // A login that failed in a way that a new one would only repeat (with
  // `tokenSharing: "user"`, the server's: see serverFailures).
  private failedFor?: LoginDenial
  private opened = 0
  // The login whose tokens the server refused: tried again only once
  // another login replaces it.
  private rejected?: number
  // The token refused that way, and what was said: for status().
  private refused?: { token?: string; message: string }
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
  // For status(): why a login is needed, the resource (once the server
  // has said), and the client's way in.
  private code?: LoginCode
  private resource?: string
  private registration?: LoginStatus['registration']
  // Getting a token failed for now: not tried before this (ms).
  private retryAt?: number
  // A client's own token requests failed in a row, for the pause after
  // each, and what the last one said.
  private failures = 0
  private failedWith?: string
  // How the server asked for a login, when `supergateway oauth login` asked it.
  private asked?: Challenge

  constructor(private readonly options: UpstreamAuthOptions) {
    const { oauth, headers } = options
    this.storage =
      options.storage ?? new FileOAuthStorage(oauthDirOf(oauth.oauthDir))
    this.problems = [...oauth.problems]
    this.perUser = oauth.settings.tokenSharing === 'user'
    const major = Number((options.node ?? process.versions.node).split('.')[0])
    if (major < 20)
      this.problems.push('Signing in to a server needs Node 20 or later')
    this.fixedAuthorization = Object.keys(headers).some(
      (name) => name.toLowerCase() === 'authorization',
    )
    if (this.fixedAuthorization)
      this.problems.push(
        `"oauth" and an Authorization header (or oauth2Bearer) are both set for ${oauth.server}: keep one`,
      )
    if (oauth.settings.loginMethod === 'paste')
      this.pasteProblem.push(
        '"loginMethod": "paste" needs a terminal to paste into, which a running gateway does not read: use "print", "browser" or "device", or sign in first with `supergateway oauth login`',
      )
  }

  // The client is its own account: there is no one to sign in.
  private get isClient() {
    return this.options.oauth.settings.grant === 'client_credentials'
  }

  /** `send`, with a token wherever the server wants one. */
  wrap(send: Fetch): Fetch {
    // Shared files may contain another client's oauth settings. A fixed
    // credential already owns the request, including the server's refusal.
    // An explicit oauth login still diagnoses the conflicting settings.
    if (this.fixedAuthorization) return send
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

  // The token kept, if any; undefined where a login is needed first. A
  // client that is its own account gets one, unless asking failed lately:
  // then the server's 401 leads to what is said of that.
  private async token() {
    if (this.isClient)
      return this.lasting || this.paused() ? undefined : this.ownToken()
    try {
      return await this.using(await accessToken(await this.context()))
    } catch (error) {
      if (error instanceof LoginRequiredError) return undefined
      throw this.failed(error)
    }
  }

  // The token to send after `challenge`: refreshed, or from a login.
  private async next(
    challenge: Challenge,
    sent: string | undefined,
    signal: AbortSignal | undefined,
  ) {
    const problems = [...this.problems, ...this.pasteProblem]
    if (problems.length) {
      this.failedFor = this.denial('loginFailed', problems.join('; ')).denial
      this.code = 'loginFailed'
    }
    // What no sign-in mends is said first: a request from a user would
    // fail the same.
    const lasting = this.lasting
    if (lasting) throw new LoginDenialError(lasting)
    // Each user's own grant, and no one's for a request from no user (an
    // API key's, a health check's).
    if (this.perUser && !this.options.user)
      throw this.denial(
        'userRequired',
        'each user signs in to it with their own account ("tokenSharing": "user"), and this request is from no user (no access token, an API key, or a token a service got for itself): send it with a user\'s access token that "jwt" accepts',
      )
    // Not found for now (a server down, or busy): as a server that cannot
    // be reached is, the request fails as it is. Asked again by the next.
    // The server asked all the same: with no token, and nothing kept for
    // it, nobody is signed in, whether or not its server answers now.
    const found = await this.discovered(challenge).catch(
      async (error: unknown) => {
        if (!mayPass(error)) throw this.failure(error)
        // (Never with a token in use: it was had once the server was found,
        // and what was found is kept.)
        if (!(await this.anyKept())) this.code = 'notLoggedIn'
        throw error
      },
    )
    this.challenge = challenge
    if (this.isClient) return this.clientNext(found, challenge, sent)
    // Why a login is needed: said by this request's denial, and by status()
    // until a token is given.
    let code: LoginCode = 'scopeRequired'
    if (challenge.status === 401) {
      const grant = await this.grant(found)
      if (sent !== undefined && loginOf(grant) === this.rejected)
        throw this.tokenRejected(found)
      this.refreshing++
      try {
        const token = await accessToken(await this.context(), sent)
        if (token !== sent) return await this.using(token)
        // Refreshed, the very token the server refused: refused to refresh.
        code = 'refreshRefused'
      } catch (error) {
        if (!(error instanceof LoginRequiredError)) throw this.failed(error)
        code = error.code
      } finally {
        this.refreshing--
      }
    }
    this.code = code
    // A health check is told, and starts nothing.
    if (probing.getStore())
      throw this.loginRequired(found, code, this.running?.prompt)
    return this.afterLogin(found, challenge, code, signal)
  }

  // A client that is its own account asks for a new token, unless asking
  // failed a moment ago. One that wants more scopes is told what to set:
  // nobody signing in can grant them to the client.
  private async clientNext(
    found: Discovered,
    challenge: Challenge,
    sent: string | undefined,
  ) {
    if (challenge.status !== 401)
      throw this.denial(
        'loginFailed',
        `${redactUrl(this.options.url)} wants the scopes ${challenge.scope ?? '(not named)'} for this, which the client was not granted: add them to "scopes"`,
        found,
        'scopeRequired',
      )
    if (
      sent !== undefined &&
      loginOf(await this.grant(found)) === this.rejected
    )
      throw this.tokenRejected(found)
    if (this.paused())
      throw this.denial(
        'loginFailed',
        `Getting a token is paused until ${new Date(this.retryAt!).toISOString()} after it failed: ${this.failedWith}`,
        found,
        'tokenRequestFailed',
      )
    return this.ownToken(sent)
  }

  // A token for a client that is its own account: kept, or new unless
  // `refused`. A failure for now pauses asking, longer each time in a row;
  // a refusal ends it, as asking again would only be refused again.
  private async ownToken(refused?: string) {
    try {
      const token = await this.using(
        await clientToken(await this.context(), refused),
      )
      this.failures = 0
      return token
    } catch (error) {
      // Could not answer: asked again soon. Refused (a secret rotated, a
      // client not yet allowed): not for a while, then with the secret or
      // key files read again, so one mended meanwhile is used.
      if (error instanceof OAuthTokenError) {
        this.failures++
        this.retryAt =
          Date.now() +
          (forNow(error.failure)
            ? backoffAfter(this.failures)
            : pauseAfterRefusal(this.failures))
        this.failedWith = error.message
      }
      throw this.failure(
        error,
        error instanceof OAuthTokenError ? 'tokenRequestFailed' : undefined,
      )
    }
  }

  // Whether getting a token failed lately, and is not to be tried yet.
  private paused() {
    return this.retryAt !== undefined && this.retryAt > Date.now()
  }

  // The token sent from now on; its expiry is read once per token.
  private async using(token: string) {
    this.linked = false
    if (token !== this.current) {
      this.current = token
      const grant = await this.grant(await this.found!)
      this.expiresAt = grant?.expiresAt
      const { settings } = this.options.oauth
      this.registration =
        grant &&
        registeredBy(
          {
            clientId: settings.clientId,
            clientMetadataUrl: this.clientDocument(),
          },
          grant.clientId,
        )
    }
    this.retryAt = undefined
    this.failedWith = undefined
    this.code = undefined
    return token
  }

  // A failure another login would only repeat. A user's view shares the
  // server's, of the gateway's configuration, kept for all.
  private get lasting() {
    return (
      (this.perUser ? serverFailures.get(this.options.oauth) : undefined) ??
      this.failedFor
    )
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

  // A failure to refresh, as a denial (a client that is its own account
  // asks for its token in ownToken). One that paused refreshing is said in
  // status() until the pause ends.
  private failed(error: unknown) {
    const retryAt = error instanceof OAuthTokenError ? error.retryAt : undefined
    if (retryAt === undefined) return this.failure(error)
    this.retryAt = retryAt
    return this.failure(error, 'refreshFailed')
  }

  /** Where signing in stands: from what this gateway knows, never asked. */
  status(): LoginStatus {
    const known: Partial<LoginStatus> = {
      ...(this.resource && { resource: this.resource }),
      ...(this.registration && { registration: this.registration }),
    }
    // Why a login is needed: said only beside a state that needs one.
    const why = this.code === undefined ? {} : { code: this.code }
    const prompt = this.running?.prompt
    if (this.running)
      return {
        state: 'loginRequired',
        ...known,
        ...why,
        ...(prompt && {
          url: prompt.verificationUriComplete ?? prompt.url,
          ...(prompt.userCode && { userCode: prompt.userCode }),
        }),
      }
    const lasting = this.lasting
    if (lasting)
      return {
        state: 'loginRequired',
        ...known,
        ...why,
        error: lasting.message,
      }
    // Sent their link: until they sign in.
    if (this.linked) return { state: 'loginRequired', ...known, ...why }
    // Until another login brings another token.
    if (this.refused && this.refused.token === this.current)
      return {
        state: 'loginRequired',
        ...known,
        code: 'tokenRejected',
        error: this.refused.message,
      }
    if (this.refreshing) return { state: 'refreshing', ...known }
    if (this.paused())
      return {
        state: 'paused',
        ...known,
        code: this.isClient ? 'tokenRequestFailed' : 'refreshFailed',
        ...(this.failedWith !== undefined && { error: this.failedWith }),
        retryAt: new Date(this.retryAt!).toISOString(),
      }
    // The last request could not be given a token (a health check starts
    // no login): someone has to sign in, or mend what failed.
    if (this.code !== undefined)
      return { state: 'loginRequired', ...known, code: this.code }
    // Not asked yet: nothing is needed.
    if (this.current === undefined) return { state: 'none', ...known }
    return {
      state: 'authorized',
      ...known,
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
    code: LoginCode,
    signal: AbortSignal | undefined,
  ) {
    // A user's login under way in another process: its grant is waited
    // for in the store.
    if (this.perUser && !this.running) {
      if (await this.signedInElsewhere(found, signal)) return this.afterSignIn()
      throw await this.linkDenial(found, code)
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
        ? await this.linkDenial(found, code)
        : this.loginRequired(found, code, running.prompt)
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
    // Settled by the first prompt, if the login ends without one. This
    // handles a failed login too, so one no request waits for any more is
    // never left unhandled.
    running.done.then(() => prompted(undefined), failed)
    // Nor its prompt, when nobody started it from the connect page.
    running.prompted.catch(() => {})
    this.running = running
    return running
  }

  private async signIn(
    found: Discovered,
    challenge: Challenge,
    running: Running,
  ) {
    const { settings } = this.options.oauth
    const { user, connect } = this.options
    try {
      await login({
        ...(await this.loginContext(found, challenge)),
        // A user's comes back to the connect page.
        method: user
          ? 'hosted'
          : settings.loginMethod === 'device' ||
              settings.loginMethod === 'print'
            ? settings.loginMethod
            : 'browser',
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
      else if (this.perUser) this.lastFailed = (error as Error).message
      throw error
    }
  }

  // A login for this server, but for how the user signs in.
  private async loginContext(
    found: Discovered,
    challenge: Challenge,
  ): Promise<Omit<LoginContext, 'method' | 'onPrompt'>> {
    const { settings, server } = this.options.oauth
    const { user, connect } = this.options
    const grant = await this.grant(found)
    const record = this.record(found)
    const clientSettings = await this.clientSettings()
    await this.sameServer(record, clientSettings)
    return {
      storage: this.storage,
      record,
      server: found.authServer,
      clientSettings,
      for: { server, ...(user && { principal: user.id }) },
      resource: found.resource,
      scope: loginScope({
        // A step-up asks for what the server said it needs, too.
        configured:
          settings.scopes === undefined || challenge.status !== 403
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
    }
  }

  // A client secret or key set with no issuer or tokenUrl (the command
  // line names neither; a config file must) goes only to the authorization
  // server this user signed in to this resource at before, if they have:
  // one the resource names instead now may not be the server meant. It is
  // found from the grants kept, whose key names their issuer. A first
  // sign-in trusts the server the resource names.
  private async sameServer(record: OAuthRecord, client: ClientSettings) {
    const { settings, server } = this.options.oauth
    if (
      client.clientId === undefined ||
      (client.clientSecret === undefined && client.privateKey === undefined) ||
      settings.issuer !== undefined ||
      settings.tokenUrl !== undefined
    )
      return
    const { principal, resource, issuer } = record.key
    const before = (await this.storage.list('grant', { principal, resource }))
      // Not a client that is its own account's: those name their server.
      .filter((one) => one.key.clientId === undefined)
      .map((one) => one.key.issuer)
    if (before.length === 0 || before.includes(issuer)) return
    const what = client.privateKey ? 'the private key' : 'the client secret'
    throw new OAuthLoginError(
      'mismatch',
      `Not using ${what} with ${issuer}: ${server} was signed in to at ${printable(before.join(', '))} before, and names ${issuer} now. If ${issuer} is right, set "issuer": "${issuer}" in a config file, or run supergateway oauth logout and sign in again`,
    )
  }

  /**
   * Signs in now, whatever is kept, as `supergateway oauth login` does. The
   * server is asked how it wants to be signed in to, as a gateway's first
   * request finds out, so the grant is the one a running gateway then uses.
   * A client that is its own account gets a new token.
   */
  async loginNow(how: CommandLogin): Promise<LoggedIn> {
    if (this.perUser) throw new OAuthLoginError('unsupported', this.ownEach())
    if (this.problems.length)
      throw new OAuthLoginError('unsupported', this.problems.join('; '))
    const found = await this.foundFor(how)
    const record = this.record(found)
    if (this.isClient)
      await clientToken(
        await this.context(),
        (await this.grant(found))?.accessToken,
      )
    else
      await login({
        ...(await this.loginContext(found, this.asked!)),
        method: how.method,
        readAnswer: how.readAnswer,
        onPrompt: how.onPrompt,
        openBrowser: this.options.openBrowser,
        signal: how.signal,
      })
    const grant = (await this.grant(found))!
    return {
      issuer: found.authServer.issuer,
      resource: record.key.resource,
      clientId: grant.clientId,
      scope: grant.scope,
      expiresAt: grant.expiresAt,
    }
  }

  /**
   * Signs out, as `supergateway oauth logout` does: the grant's tokens are
   * revoked where the server offers it, then the grant and any login under
   * way are removed, whatever they hold, with any kept for the resource at
   * an authorization server it named before (unrevoked). If the server cannot say which
   * grant is its (it cannot be reached, cannot answer now, no longer asks,
   * or names a server that cannot be used), the logins kept for its URL are
   * removed all the same, unrevoked, with a warning: a logout fails only if
   * it is stopped, or the store fails.
   */
  async logout(how: Probe): Promise<LoggedOut> {
    // Its users' logins are theirs: none is the gateway's to remove.
    if (this.perUser) return { removed: 0, warnings: [this.ownEach()] }
    let found: Discovered
    try {
      found = await this.foundFor(how)
    } catch (error) {
      if (how.signal?.aborted) throw error
      const resource = this.resource ?? withoutQuery(this.options.url)
      const removed = await this.removeKept(resource, how.signal)
      const why = (error as Error).message
      const where = redactUrl(new URL(resource))
      return {
        removed,
        warnings: [
          removed
            ? `${why}: the logins kept for ${where} are removed without being revoked`
            : `${why}: no login is kept for ${where}; any kept for this server under another resource stays: log out again once it can be asked, or take it out of the config file and run supergateway oauth logout --prune --config file --oauthDir dir`,
        ],
      }
    }
    const settings = await this.clientSettings().catch((error: Error) => error)
    const record = this.record(found)
    const warnings: string[] = []
    // Logins kept for it at another authorization server, one it named
    // before: removed too, unrevoked (that server is not asked anything),
    // so the next sign-in is at the one it names now.
    let removed = await this.removeKept(
      record.key.resource,
      how.signal,
      record.key.issuer,
    )
    for (const one of [record, { ...record, kind: 'pending' as const }]) {
      const out = await signOut(
        this.storage,
        one,
        async (grant) => {
          // A key that cannot be read only stops the revoke.
          if (settings instanceof Error) throw settings
          return revokeGrant(found.authServer, grant, settings, this.storage)
        },
        how.signal,
      )
      warnings.push(...out.warnings)
      if (out.removed) removed++
    }
    return { removed, warnings }
  }

  // Why `supergateway oauth login` and `logout` leave a server that signs in
  // each user alone.
  private ownEach() {
    return `${this.options.oauth.server} signs in each user with their own account ("tokenSharing": "user"), through the gateway's connect page: supergateway oauth login and logout are for the gateway's own`
  }

  // Whether a grant may be kept for this server, found without asking
  // anyone: any whose resource is this URL or above it (as metadata may
  // name it), for a client that is its own account its own client's.
  private async anyKept() {
    const { clientId } = this.options.oauth.settings
    return (await localLogins(this.storage)).some(
      (one) =>
        one.kind === 'grant' &&
        covers(one.key.resource, this.options.url.href) &&
        one.key.clientId === (this.isClient ? clientId : undefined),
    )
  }

  // The logins kept for this server under `resource` (the one its metadata
  // names, if it was read; else its URL, as a gateway keys one without),
  // found without asking anyone, and for a client that is its own account,
  // only its own for what it asks. Never another resource's. Removed as a
  // logout removes them, under their locks; unrevoked, as nothing says
  // where. Those at the issuer `except`, if given, are left.
  private async removeKept(
    resource: string,
    signal?: AbortSignal,
    except?: string,
  ) {
    const { clientId } = this.options.oauth.settings
    const request = this.isClient ? requestKey(this.requested()) : undefined
    const mine = (await localLogins(this.storage)).filter(
      (one) =>
        one.key.resource === resource &&
        one.key.issuer !== except &&
        one.key.clientId === (this.isClient ? clientId : undefined) &&
        one.key.request === request,
    )
    let removed = 0
    for (const one of mine)
      if ((await signOut(this.storage, one, async () => [], signal)).removed)
        removed++
    return removed
  }

  // How the server asks for a login, as a gateway's first request would
  // hear it, and what that leads to. A server that does not ask and names
  // nowhere to sign in has nothing to log in to.
  private async foundFor(how: Probe) {
    const { url, headers } = this.options
    const response = await how.send(
      url,
      how.sse
        ? {
            method: 'GET',
            headers: { ...headers, accept: 'text/event-stream' },
            signal: how.signal,
          }
        : {
            method: 'POST',
            headers: {
              ...headers,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
            signal: how.signal,
          },
    )
    await response.body?.cancel()
    // Down for now, or too busy: that says nothing of a login.
    if (busy(response.status))
      throw new OAuthBusyError('MCP server', url, response.status)
    this.asked = needsToken(response)
      ? challengeOf(response)
      : { status: response.status }
    const found = await this.discovered(this.asked)
    if (!needsToken(response) && found.authServer.guessed)
      throw new OAuthLoginError(
        'unsupported',
        `${redactUrl(this.options.url)} does not ask for a login (it answered ${response.status} without a token), and names no authorization server`,
      )
    return found
  }

  private show(prompt: LoginPrompt) {
    const { logger, oauth, onLogin } = this.options
    onLogin?.({
      type: 'prompt',
      server: oauth.server,
      issuer: prompt.issuer,
      ...(prompt.resource && { resource: prompt.resource }),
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
      ...(settings.tokenUrl !== undefined && {
        endpoints: {
          tokenUrl: settings.tokenUrl,
          authorizationUrl: settings.authorizationUrl,
        },
      }),
      request: { originHeaders: { origin: url.origin, headers } },
      onResource: (resource) => {
        this.resource = resource
      },
    }).then(
      (found) => {
        // A server named by hand that the resource does not list.
        if (
          (settings.authServerMetadataUrl !== undefined ||
            (settings.tokenUrl !== undefined &&
              settings.issuer !== undefined)) &&
          found.listed &&
          !found.listed.includes(found.authServer.issuer)
        )
          this.options.logger.error(
            `${oauth.server}: the authorization server configured, ${found.authServer.issuer}, is not one ${redactUrl(url)} names (${found.listed.join(', ')})`,
          )
        this.resource = found.resourceId
        return found
      },
      (error) => {
        // Looked for again by the next request.
        this.found = undefined
        throw error
      },
    )
    return this.found
  }

  // A client that is its own account has its own grant: its tokens are
  // its, and two such clients of one resource must not share them.
  private record(found: Discovered): OAuthRecord {
    const request = this.isClient ? requestKey(this.requested()) : undefined
    return {
      kind: 'grant',
      key: {
        principal: this.options.user?.id ?? 'local',
        issuer: issuerKey(found.authServer.issuer),
        resource: found.resourceId,
        ...(this.isClient && {
          clientId: this.options.oauth.settings.clientId!,
        }),
        ...(request !== undefined && { request }),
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
    // A client that is its own account is always the one configured.
    const clientId = this.isClient ? settings.clientId : grant?.clientId
    const { client, forget } =
      clientId !== undefined
        ? await grantClient(found.authServer, settings, clientId, this.storage)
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

  // Secrets and keys in files are read when used, so a rotated one is
  // picked up without a restart.
  private async clientSettings(): Promise<ClientSettings> {
    const { settings } = this.options.oauth
    const privateKey =
      settings.clientPrivateKey !== undefined
        ? clientKey(settings.clientPrivateKey)
        : settings.clientPrivateKeyFile !== undefined
          ? clientKey(
              await readFile(settings.clientPrivateKeyFile, 'utf8'),
              `clientPrivateKeyFile (${settings.clientPrivateKeyFile})`,
            )
          : undefined
    return {
      clientId: settings.clientId,
      clientSecret:
        settings.clientSecret ??
        (settings.clientSecretFile === undefined
          ? undefined
          : (await readFile(settings.clientSecretFile, 'utf8')).trim()),
      ...(privateKey && { privateKey }),
      authMethod: settings.tokenEndpointAuthMethod,
      clientMetadataUrl: this.clientDocument(),
      registration: settings.registration,
      warn: (message) => this.options.logger.error(message),
    }
  }

  // The client metadata document configured; else the gateway's own, at its
  // https baseUrl: the client users sign in as, where their server signs in each user (only
  // those are given the connect page) and no client is configured, nor
  // registering insisted on. Taken only where the authorization server
  // takes documents (clientFor); else the client is registered, as ever.
  // Not in `requested()`: a grant names the client it was issued to, and
  // is refreshed as that one (grantClient), whatever the baseUrl is now.
  private clientDocument() {
    const { settings } = this.options.oauth
    if (settings.clientMetadataUrl !== undefined)
      return settings.clientMetadataUrl
    return settings.clientId === undefined && settings.registration !== 'dcr'
      ? this.options.connect?.clientMetadataUrl
      : undefined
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
    const denial = this.tokenRejected(found)
    this.refused = { token: this.current, message: denial.message }
    throw denial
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
  private async linkDenial(found: Discovered, code: LoginCode) {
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
        type: 'prompt',
        server: oauth.server,
        issuer,
        ...(found.resource && { resource: found.resource }),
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
      code,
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

  private loginRequired(
    found: Discovered,
    code: LoginCode,
    prompt?: LoginPrompt,
  ) {
    const where = prompt
      ? prompt.userCode
        ? `open ${prompt.url} and enter ${prompt.userCode}`
        : `open ${prompt.url}`
      : this.running
        ? "the address is in the gateway's log"
        : "a client's request starts the login"
    return new LoginDenialError({
      reason: 'loginRequired',
      code,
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

  // A denial no login mends (one that needs a login is loginRequired's or
  // linkDenial's); its code, unless said, the category's own.
  private denial(
    reason: Exclude<LoginDenial['reason'], 'loginRequired'>,
    message: string,
    found?: Discovered,
    code: LoginCode = reason,
  ) {
    return new LoginDenialError({
      reason,
      code,
      message: `${this.options.oauth.server}: ${message}`,
      server: this.options.oauth.server,
      ...(found && { issuer: found.authServer.issuer }),
      ...(found?.resource && { resource: found.resource }),
    })
  }

  // Anything that stopped a sign-in, as the denial a client is given.
  // Everything here throws Errors, never a denial: the store, discovery,
  // the login.
  // `code`, if it failed for now: why, else `unavailable`.
  private failure(error: unknown, code?: LoginCode): LoginDenialError {
    const { message } = error as Error
    // Said by status() until a token is given; one that may pass (a server
    // down, or busy, the store held up) needs nobody, and is not.
    const passing = mayPass(error)
    if (!passing) this.code = 'loginFailed'
    const why = passing ? (code ?? 'unavailable') : 'loginFailed'
    if (error instanceof OAuthStorageError)
      return this.denial(
        'loginFailed',
        `the token store: ${message}`,
        undefined,
        why,
      )
    const failed = this.denial('loginFailed', message, undefined, why)
    // A key that cannot be read or sign is the configuration's: asking again
    // cannot mend one given inline, so it is said until a restart. A key
    // file is read again at the next request, and may be mended meanwhile.
    if (
      error instanceof ClientKeyError &&
      this.options.oauth.settings.clientPrivateKeyFile === undefined
    ) {
      this.failedFor = failed.denial
    }
    return failed
  }
}

/**
 * Every login kept on this machine for the gateway itself (principal
 * `local`): the grants, then the logins under way, each as the record it is
 * read and removed by.
 */
export const localLogins = (storage: OAuthStorage) => loginsOf(storage, 'local')

/** The logins kept for `principal`: grants, and logins under way. */
export async function loginsOf(storage: OAuthStorage, principal: string) {
  const grants = await storage.list('grant', { principal })
  const pending = await storage.list('pending', { principal })
  return [
    ...grants.map((one) => ({ ...one, kind: 'grant' as const })),
    ...pending.map((one) => ({ ...one, kind: 'pending' as const })),
  ]
}

/**
 * Removes a login kept (a grant, or a login under way), whatever it holds:
 * one that cannot be read too. A grant is read and removed under its lock,
 * fenced by what was read. A login saved meanwhile takes no lock, so the
 * fence is what catches it: written by a refresh (a holder that slept
 * through its lease) of the same login, it is read again and removed too;
 * by a new login, it is kept, and said. Every grant read is revoked, once
 * the lock is let go, so a server slow to answer holds up no refresh: the
 * tokens of one replaced meanwhile are never left good. What could not be
 * revoked is said, never fatal. Waiting for the lock stops once `signal`
 * aborts, with nothing removed. Whether there was anything, and the
 * warnings.
 */
export async function signOut(
  storage: OAuthStorage,
  record: OAuthRecord,
  revoke: (grant: GrantValue) => Promise<string[]>,
  signal?: AbortSignal,
) {
  const warnings: string[] = []
  const read: GrantValue[] = []
  // Written meanwhile: read again, and decided on.
  const take = () =>
    racing(async (): Promise<boolean> => {
      let kept: Stored | undefined
      try {
        kept = await storage.read(record)
      } catch (error) {
        if (!(error instanceof OAuthStorageError)) throw error
        // Damaged, or a newer version's: removed all the same.
        warnings.push(`${error.message}: it is removed without being revoked`)
        return storage.discard(record)
      }
      if (!kept) return read.length > 0
      const value = kept.value as GrantValue
      // Another login, finished since this one was read: the user's latest
      // word, kept.
      if (read.length && loginOf(value) !== loginOf(read[0])) {
        warnings.push(
          `A login at ${record.key.issuer} for ${record.key.resource} finished meanwhile: it is kept, and the one before it removed`,
        )
        return true
      }
      read.push(value)
      await storage.remove(record, kept.generation)
      return true
    })
  // A login under way is held for as long as it waits: not waited for, and
  // holds no tokens.
  if (record.kind !== 'grant') return { removed: await take(), warnings }
  const removed = await storage.lock(record, take, { signal })
  for (const grant of read)
    warnings.push(
      ...(await revoke(grant).catch((error: Error) => [
        `Could not revoke the login at ${record.key.issuer} (${error.message}): removed here, it may stay good there until it expires`,
      ])),
    )
  return { removed, warnings }
}

/**
 * Revokes a grant's tokens where its server offers it (RFC 7009): the
 * refresh token, which takes its access tokens with it on most servers, then
 * the access token, as the client it was issued to. Returns what could not be
 * revoked, as warnings; throws what could not even be tried.
 */
export async function revokeGrant(
  authServer: AuthServer,
  grant: GrantValue,
  settings: ClientSettings,
  storage: OAuthStorage,
) {
  if (!authServer.revocationEndpoint)
    return [
      `${authServer.issuer} offers no way to revoke tokens: they are removed here, and stay good there until they expire`,
    ]
  // As the client the grant was issued to: the one configured only if it is
  // that one still, as a refresh would.
  const { client } = await grantClient(
    authServer,
    settings.clientId === undefined || settings.clientId === grant.clientId
      ? settings
      : {},
    grant.clientId,
    storage,
  )
  const refused: string[] = []
  if (
    grant.refreshToken &&
    !(await revokeToken(
      authServer,
      client,
      grant.refreshToken,
      'refresh_token',
    ))
  )
    refused.push('refresh token')
  if (
    !(await revokeToken(authServer, client, grant.accessToken, 'access_token'))
  )
    refused.push('access token')
  return refused.length
    ? [
        `${authServer.issuer} did not revoke the ${refused.join(' or the ')}: removed here, it may stay good there until it expires`,
      ]
    : []
}

/**
 * The pause after a client's own credentials were refused, in ms: a minute,
 * doubled at each refusal in a row, up to an hour.
 */
export const pauseAfterRefusal = (failures: number) =>
  Math.min(60_000 * 2 ** (failures - 1), 3_600_000)

/**
 * Whether a failure may pass by itself, with nothing mended and nobody
 * signing in: a server that could not be reached, or could not answer now
 * (5xx, 429), or a store held up by another holder; a login that failed
 * for one of these.
 */
export const mayPass = (error: unknown): boolean =>
  (error instanceof OAuthHttpError && error.unreachable) ||
  error instanceof OAuthBusyError ||
  error instanceof LockBusyError ||
  (error instanceof OAuthTokenError && forNow(error.failure)) ||
  (error instanceof OAuthLoginError && mayPass(error.cause))

// A failure that may pass: the server could not be reached, or answer.
const forNow = (failure: TokenFailure) =>
  failure === 'transient' || failure === 'unknown'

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
