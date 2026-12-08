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
import {
  adopted,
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
  type LoginContext,
  type LoginMethod,
  type LoginPrompt,
} from './oauthLogin.js'
import {
  defaultOAuthDir,
  FileOAuthStorage,
  OAuthConflictError,
  OAuthStorageError,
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
import { busy, OAuthBusyError, OAuthHttpError } from './oauthHttp.js'
import { probing } from './serverHealth.js'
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
}

interface Challenge {
  status: number
  resourceMetadata?: string
  scope?: string
  error?: string
}

/** The login under way, and what it showed the user. */
interface Running {
  done: Promise<void>
  prompt?: LoginPrompt
}

/** How `supergateway login` signs in, beside what is configured. */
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

/** How `supergateway logout` asks the server which login is its. */
export type Probe = Pick<CommandLogin, 'send' | 'signal' | 'sse'>

/** What `supergateway login` got. */
export interface LoggedIn {
  issuer: string
  resource: string
  clientId: string
  scope?: string
  /** ms since the epoch; undefined if the server did not say. */
  expiresAt?: number
}

/** What `supergateway logout` did. */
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
 */
export class UpstreamAuth {
  private readonly storage: OAuthStorage
  private readonly problems: string[]
  // Only a running gateway has nowhere to paste into.
  private readonly pasteProblem: string[] = []
  private found?: Promise<Discovered>
  private running?: Running
  // A login that failed in a way that a new one would only repeat.
  private lasting?: LoginDenial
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
  // For status(): why a login is needed, the resource (once the server
  // has said), and the client's way in.
  private reason?: string
  private resource?: string
  private registration?: LoginStatus['registration']
  // Getting a token failed for now: not tried before this (ms).
  private retryAt?: number
  // A client's own token requests failed in a row, for the pause after
  // each, and what the last one said.
  private failures = 0
  private failedWith?: string
  // How the server asked for a login, when `supergateway login` asked it.
  private asked?: Challenge

  constructor(private readonly options: UpstreamAuthOptions) {
    const { oauth, headers } = options
    this.storage =
      options.storage ??
      new FileOAuthStorage(
        oauth.tokenDir ??
          process.env.SUPERGATEWAY_TOKEN_DIR ??
          defaultOAuthDir(),
      )
    this.problems = [...oauth.problems]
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
      this.pasteProblem.push(
        '"loginMethod": "paste" needs a terminal to paste into, which a running gateway does not read: use "browser" or "device", or sign in first with `supergateway login`',
      )
  }

  // The client is its own account: there is no one to sign in.
  private get isClient() {
    return this.options.oauth.settings.grant === 'client_credentials'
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
      this.lasting = this.denial('loginFailed', problems.join('; ')).denial
      this.reason = 'loginFailed'
    }
    if (this.lasting) throw new LoginDenialError(this.lasting)
    // Not found for now (a server down, or busy): as a server that cannot
    // be reached is, the request fails as it is. Asked again by the next.
    // The server asked all the same: with no token, and nothing kept for
    // it, nobody is signed in, whether or not its server answers now.
    const found = await this.discovered(challenge).catch(
      async (error: unknown) => {
        if (!mayPass(error)) throw this.failure(error)
        // (Never with a token in use: it was had once the server was found,
        // and what was found is kept.)
        if (!(await this.anyKept())) this.reason = 'notLoggedIn'
        throw error
      },
    )
    if (this.isClient) return this.clientNext(found, challenge, sent)
    if (challenge.status === 401) {
      const grant = await this.grant(found)
      if (sent !== undefined && loginOf(grant) === this.rejected)
        throw this.tokenRejected(found)
      this.refreshing++
      try {
        const token = await accessToken(await this.context(), sent)
        if (token !== sent) return await this.using(token)
      } catch (error) {
        if (!(error instanceof LoginRequiredError)) throw this.failed(error)
        this.reason = error.code
      } finally {
        this.refreshing--
      }
    } else this.reason = 'scopeRequired'
    // A health check is told, and starts nothing.
    if (probing.getStore())
      throw this.loginRequired(found, this.running?.prompt)
    return this.afterLogin(found, challenge, signal)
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
      throw this.failure(error)
    }
  }

  // Whether getting a token failed lately, and is not to be tried yet.
  private paused() {
    return this.retryAt !== undefined && this.retryAt > Date.now()
  }

  // The token sent from now on; its expiry is read once per token.
  private async using(token: string) {
    if (token !== this.current) {
      this.current = token
      const grant = await this.grant(await this.found!)
      this.expiresAt = grant?.expiresAt
      this.registration =
        grant && registeredBy(this.options.oauth.settings, grant.clientId)
    }
    this.retryAt = undefined
    this.failedWith = undefined
    this.reason = undefined
    return token
  }

  // A failure to get a token, as a denial. One that paused refreshing is
  // said in status() until the pause ends.
  private failed(error: unknown) {
    const retryAt = error instanceof OAuthTokenError ? error.retryAt : undefined
    if (retryAt !== undefined) this.retryAt = retryAt
    return this.failure(error)
  }

  /** Where signing in stands: from what this gateway knows, never asked. */
  status(): LoginStatus {
    const known: Partial<LoginStatus> = {
      ...(this.resource && { resource: this.resource }),
      ...(this.registration && { registration: this.registration }),
    }
    // Why a login is needed: said only beside a state that needs one.
    const why = this.reason === undefined ? {} : { reason: this.reason }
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
    if (this.lasting)
      return {
        state: 'loginRequired',
        ...known,
        ...why,
        error: this.lasting.message,
      }
    // Until another login brings another token.
    if (this.refused && this.refused.token === this.current)
      return {
        state: 'loginRequired',
        ...known,
        reason: 'tokenRejected',
        error: this.refused.message,
      }
    if (this.refreshing) return { state: 'refreshing', ...known }
    if (this.paused())
      return {
        state: 'paused',
        ...known,
        reason: this.isClient ? 'tokenRequestFailed' : 'refreshFailed',
        ...(this.failedWith !== undefined && { error: this.failedWith }),
        retryAt: new Date(this.retryAt!).toISOString(),
      }
    // The last request could not be given a token (a health check starts
    // no login): someone has to sign in, or mend what failed.
    if (this.reason !== undefined)
      return { state: 'loginRequired', ...known, reason: this.reason }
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

  // A login, waited for up to `loginWait`.
  private async afterLogin(
    found: Discovered,
    challenge: Challenge,
    signal: AbortSignal | undefined,
  ) {
    const running = this.login(found, challenge)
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
    if (!waited) throw this.loginRequired(found, running.prompt)
    try {
      return await this.using(await accessToken(await this.context()))
    } catch (error) {
      throw this.failure(error)
    }
  }

  // The login under way, or a new one. It goes on after requests stop
  // waiting for it, and its outcome is kept for the next.
  private login(found: Discovered, challenge: Challenge): Running {
    if (this.running) return this.running
    const running: Running = { done: Promise.resolve() }
    running.done = this.signIn(found, challenge, running)
      .then(() => {
        this.opened = 0
      })
      .finally(() => {
        this.running = undefined
      })
    // A request that stopped waiting must not leave it unhandled.
    running.done.catch(() => {})
    this.running = running
    return running
  }

  private async signIn(
    found: Discovered,
    challenge: Challenge,
    running: Running,
  ) {
    const { settings } = this.options.oauth
    try {
      await login({
        ...(await this.loginContext(found, challenge)),
        method: settings.loginMethod === 'device' ? 'device' : 'browser',
        onPrompt: (prompt) => {
          running.prompt = prompt
          this.show(prompt)
        },
        openBrowser: (url) => this.open(url),
      })
    } catch (error) {
      // Refused, or not possible with this server: another login would
      // only repeat it. Anything else may go next time.
      if (
        error instanceof OAuthLoginError &&
        (error.failure === 'refused' || error.failure === 'unsupported')
      ) {
        this.lasting = this.failure(error).denial
      }
      throw error
    }
  }

  // A login for this server, but for how the user signs in.
  private async loginContext(
    found: Discovered,
    challenge: Challenge,
  ): Promise<Omit<LoginContext, 'method' | 'onPrompt'>> {
    const { settings, server } = this.options.oauth
    const grant = await this.grant(found)
    return {
      storage: this.storage,
      record: this.record(found),
      server: found.authServer,
      clientSettings: await this.clientSettings(),
      for: { server },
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
      redirectUrl: settings.redirectUrl,
      callbackPort: settings.callbackPort,
      callbackHost: settings.callbackHost,
      callbackListen: settings.callbackListen,
      authorizationParams: settings.authorizationParams,
      timeout: settings.loginTimeout,
      requested: this.requested(),
    }
  }

  /**
   * Signs in now, whatever is kept, as `supergateway login` does. The
   * server is asked how it wants to be signed in to, as a gateway's first
   * request finds out, so the grant is the one a running gateway then uses.
   * A client that is its own account gets a new token.
   */
  async loginNow(how: CommandLogin): Promise<LoggedIn> {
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
   * Signs out, as `supergateway logout` does: the grant's tokens are
   * revoked where the server offers it, then the grant and any login under
   * way are removed, whatever they hold. If the server cannot say which
   * grant is its (it cannot be reached, cannot answer now, no longer asks,
   * or names a server that cannot be used), the logins kept for its URL are
   * removed all the same, unrevoked, with a warning: a logout fails only if
   * it is stopped, or the store fails.
   */
  async logout(how: Probe): Promise<LoggedOut> {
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
            : `${why}: no login is kept for ${where}; any kept for this server under another resource stays: log out again once it can be asked, or take it out of the config file and run supergateway logout --prune --config file --tokenDir dir`,
        ],
      }
    }
    const settings = await this.clientSettings().catch((error: Error) => error)
    const record = this.record(found)
    const warnings: string[] = []
    let removed = 0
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
  // where.
  private async removeKept(resource: string, signal?: AbortSignal) {
    const { clientId } = this.options.oauth.settings
    const request = this.isClient ? requestKey(this.requested()) : undefined
    const mine = (await localLogins(this.storage)).filter(
      (one) =>
        one.key.resource === resource &&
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
      async (found) => {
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
        // A grant an earlier build kept under the issuer spelled with its
        // trailing slash. One that could not be moved is signed in again.
        await adopted(
          this.storage,
          this.record(found),
          found.authServer.issuer,
        ).catch(() => {})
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
        principal: 'local',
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
      clientMetadataUrl: settings.clientMetadataUrl,
      registration: settings.registration,
      warn: (message) => this.options.logger.error(message),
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
    // Said by status() until a token is given; one that may pass (a server
    // down, or busy, the store held up) needs nobody, and is not.
    if (!mayPass(error)) this.reason = 'loginFailed'
    if (error instanceof OAuthStorageError)
      return this.denial('loginFailed', `the token store: ${message}`)
    const failed = this.denial('loginFailed', message)
    // A key that cannot be read or sign is the configuration's: asking again
    // cannot mend one given inline, so it is said until a restart. A key
    // file is read again at the next request, and may be mended meanwhile.
    if (
      error instanceof ClientKeyError &&
      this.options.oauth.settings.clientPrivateKeyFile === undefined
    ) {
      this.lasting = failed.denial
    }
    return failed
  }
}

/**
 * Every login kept on this machine for the gateway itself (principal
 * `local`): the grants, then the logins under way, each as the record it is
 * read and removed by.
 */
export async function localLogins(storage: OAuthStorage) {
  const local = { principal: 'local' }
  const grants = await storage.list('grant', local)
  const pending = await storage.list('pending', local)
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
  const take = async (): Promise<boolean> => {
    for (let attempt = 0; ; attempt++) {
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
      try {
        await storage.remove(record, kept.generation)
        return true
      } catch (error) {
        // Written meanwhile: read again, and decided on.
        if (!(error instanceof OAuthConflictError) || attempt === 4) throw error
      }
    }
  }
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
 * (5xx, 429), or a store held up by another holder.
 */
export const mayPass = (error: unknown) =>
  (error instanceof OAuthHttpError && error.unreachable) ||
  error instanceof OAuthBusyError ||
  error instanceof LockBusyError ||
  (error instanceof OAuthTokenError && forNow(error.failure))

// A failure that may pass: the server could not be reached, or answer.
const forNow = (failure: TokenFailure) =>
  failure === 'transient' || failure === 'unknown'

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
