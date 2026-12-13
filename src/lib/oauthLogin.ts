import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { LockBusyError, LockLostError, type HeldLock } from './fileLock.js'
import {
  CallbackPortError,
  listenForCallback,
  type Callback,
} from './oauthCallback.js'
import {
  clientFor,
  forgetClient,
  OAuthClientError,
  type ClientNeeds,
  type ClientSettings,
} from './oauthClient.js'
import { sameIssuer, type AuthServer } from './oauthDiscovery.js'
import { saveLogin, type GrantRequest, type GrantValue } from './oauthGrant.js'
import {
  isLoopback,
  OAuthHttpError,
  oauthUrl,
  printable,
  type OAuthRequestOptions,
} from './oauthHttp.js'
import {
  OAuthConflictError,
  OAuthStorageError,
  type OAuthRecord,
  type OAuthStorage,
} from './oauthStorage.js'
import {
  OAuthTokenError,
  requestTokens,
  startDeviceLogin,
  type OAuthClientInfo,
  type TokenSet,
} from './oauthTokens.js'
import { openBrowser } from './openBrowser.js'

/**
 * How the user signs in:
 * - `browser`: a browser is opened, and comes back to a listener on this
 *   machine;
 * - `print`: as `browser`, but no browser is opened: the user opens the
 *   address shown, and the browser comes back to the listener;
 * - `paste`: no browser is opened; the user opens the address anywhere and
 *   pastes back the one the browser ends at (the listener still takes it,
 *   if the browser is on this machine);
 * - `device`: the user enters a code on a page of the server's (RFC 8628);
 * - `hosted`: the browser comes back to the gateway's own public page
 *   (`redirectUrl`), which hands the answer over (`readAnswer`): the
 *   per-user connect page. Nothing listens on this machine for it.
 */
export type LoginMethod = 'browser' | 'print' | 'paste' | 'device' | 'hosted'

/** Where the user is to sign in; it must be shown to them. */
export interface LoginPrompt extends LoginFor {
  method: LoginMethod
  /** The authorization server signed in to. */
  issuer: string
  /** The resource the grant is for, if one is named. */
  resource?: string
  /** The address to open: where to sign in, or the device login's page. */
  url: string
  /** device: the code to enter there. */
  userCode?: string
  /** device: the page with the code filled in, where the server offers one. */
  verificationUriComplete?: string
  /** ms since the epoch: when this login stops waiting. */
  expiresAt: number
  /** It was started before (by this process or another), and is resumed. */
  resumed: boolean
  /**
   * Another process runs this login: it is shown so the user can complete
   * it, and this one waits for the grant.
   */
  runByAnother: boolean
}

/**
 * Who a login is for, as the gateway names them: shown with the prompt, so
 * the user knows which server, and whose account, it is about.
 */
export interface LoginFor {
  /** The server's name in the gateway's configuration. */
  server?: string
  /** Of a combined server, the member that needs the login. */
  member?: string
  /** The gateway's user the grant is for (an id, never a token). */
  principal?: string
}

export interface LoginContext {
  storage: OAuthStorage
  /** The grant's record; its key's `issuer` must be the server's. */
  record: OAuthRecord
  server: AuthServer
  /** How the gateway identifies itself, as configured. */
  clientSettings: ClientSettings
  method: LoginMethod
  /** Who the login is for, said in every prompt. */
  for?: LoginFor
  /** RFC 8707 resource; undefined: none is named. */
  resource?: string
  /** Space-separated; undefined: none is asked for (see `loginScope`). */
  scope?: string
  /** The redirect URI instead of http://localhost:<port>/callback. */
  redirectUrl?: string
  /** The port of the default redirect URI; any free one if not set. */
  callbackPort?: number
  /**
   * The host in the default redirect URI instead of `localhost`
   * (`127.0.0.1` for servers that want an address).
   */
  callbackHost?: string
  /** Where to listen instead of the redirect's own host. */
  callbackListen?: string
  /** More parameters for the authorization request (`audience`, `prompt`). */
  authorizationParams?: Record<string, string>
  /** How long to wait for the user, in ms. */
  timeout?: number
  /** What the gateway is configured to ask for, kept with the grant. */
  requested?: GrantRequest
  signal?: AbortSignal
  /**
   * Shows the user where to sign in, once the login can be completed. A
   * failure fails the login: an address nobody sees cannot be signed in at.
   * Not called again for what it was already shown.
   */
  onPrompt(prompt: LoginPrompt): void | Promise<void>
  /**
   * paste: what the user pastes, the address the browser ended at; hosted:
   * the address the gateway's page was sent to.
   */
  readAnswer?(signal: AbortSignal): Promise<string>
  /** browser: opens the address in a browser (by default, the system's). */
  openBrowser?(url: string): Promise<boolean>
  request?: OAuthRequestOptions
}

export interface LoginResult {
  /** The client the grant was issued to. */
  clientId: string
  /** As granted; undefined if the server did not say. */
  scope?: string
  /** ms since the epoch; undefined if the server did not say. */
  expiresAt?: number
}

/**
 * Why a login did not complete:
 * - `denied`: the user (or the server for them) turned it down;
 * - `refused`: the server refused a request of the login's;
 * - `failed`: something could not be reached, stored or listened on, or
 *   the server could not answer just then (a 5xx, 429, or its
 *   `server_error` or `temporarily_unavailable`): it may pass;
 * - `expired`: the device code ran out before it was approved;
 * - `timeout`: nobody completed it in time (it can be resumed for a while);
 * - `cancelled`: stopped by the caller;
 * - `superseded`: another process took the login over;
 * - `unsupported`: this server, or this setup, cannot do this kind of login;
 * - `mismatch`: what came back is not this login's answer, or not from this
 *   server.
 */
export type LoginFailure =
  | 'denied'
  | 'refused'
  | 'failed'
  | 'expired'
  | 'timeout'
  | 'cancelled'
  | 'superseded'
  | 'unsupported'
  | 'mismatch'

export class OAuthLoginError extends Error {
  /**
   * The failure came back in the redirect, as the user's browser delivered
   * it: whoever holds the sign-in could have written it.
   */
  readonly redirected: boolean

  constructor(
    readonly failure: LoginFailure,
    message: string,
    /** The server's own `error` code, as sent, if it sent one. */
    readonly serverError?: string,
    options?: ErrorOptions & { redirected?: boolean },
  ) {
    super(message, options)
    this.name = 'OAuthLoginError'
    this.redirected = options?.redirected ?? false
  }
}

/**
 * A login started and not yet completed, as kept in the store (kind
 * `pending`, under the grant's key). Field names are part of the store's
 * format: new ones may be added; none may change meaning.
 */
export interface PendingValue {
  method: LoginMethod
  /** The client the login was started with. */
  clientId: string
  scope?: string
  resource?: string
  /** ms since the epoch: after it, the login is started anew. */
  expiresAt: number
  /** Code logins: the request's state, PKCE verifier and redirect. */
  state?: string
  codeVerifier?: string
  redirectUri?: string
  /** Code logins: the address the user opens, as asked for. */
  url?: string
  /** Device logins (RFC 8628). */
  deviceCode?: string
  userCode?: string
  verificationUri?: string
  verificationUriComplete?: string
  /** Seconds between polls. */
  interval?: number
}

/** How long to wait for the user, by default, in ms. */
export const WAIT = 300_000
/** How long a code login started may be resumed, in ms. */
export const RESUMABLE = 600_000
/** How often a login waiting on another process looks at it, in ms. */
export const PEEK = 1000
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
const CODE_NEEDS = ['authorization_code', 'refresh_token']
// Parameters of the authorization request the login sets itself, or that
// would send its answer where the listener cannot take it.
const RESERVED = new Set([
  'response_type',
  'response_mode',
  'client_id',
  'redirect_uri',
  'scope',
  'state',
  'code_challenge',
  'code_challenge_method',
  'resource',
  'request',
  'request_uri',
])

/**
 * The scopes to ask for: the ones configured, else those the resource asked
 * for in its challenge, else all it lists, along with any granted before (a
 * new login must not lose them, and entries sharing a grant that ask for
 * different scopes get them all). `offline_access` is added where the
 * server lists it, unless scopes are configured, so that servers which
 * want it (Entra) give a refresh token.
 */
export function loginScope(from: {
  configured?: string | string[]
  challenged?: string
  resourceScopes?: string[]
  serverScopes?: string[]
  granted?: string
}): string | undefined {
  if (from.configured !== undefined)
    return (
      [
        ...new Set([...words(from.configured), ...words(from.granted ?? '')]),
      ].join(' ') || undefined
    )
  const wanted = new Set([
    ...words(from.challenged ?? from.resourceScopes ?? []),
    ...words(from.granted ?? ''),
  ])
  if (wanted.size && from.serverScopes?.includes('offline_access'))
    wanted.add('offline_access')
  return [...wanted].join(' ') || undefined
}

const words = (value: string | string[]) =>
  [value].flat().flatMap((one) => one.split(/\s+/).filter(Boolean))

/**
 * Signs the user in, and keeps the grant. One login per grant runs at a
 * time, across every process and within one: another caller shows the
 * running login's address, and uses the grant it brings. A login cut short
 * (a restart, a timeout) is resumed, at the same address, by the next one
 * that asks for the same, until it expires.
 */
export async function login(context: LoginContext): Promise<LoginResult> {
  const { storage, record, server } = context
  if (!sameIssuer(record.key.issuer, server.issuer))
    throw new Error(
      `The grant for ${record.key.issuer} cannot be signed in to at ${server.issuer}`,
    )
  if (context.method === 'paste' && !context.readAnswer)
    throw new OAuthLoginError(
      'unsupported',
      'Signing in without a browser needs somewhere to paste the address into',
    )
  if (
    context.method === 'hosted' &&
    (!context.readAnswer || context.redirectUrl === undefined)
  )
    throw new OAuthLoginError(
      'unsupported',
      "Signing in through the gateway's own page needs that page's address, and what is sent to it",
    )
  for (const name of Object.keys(context.authorizationParams ?? {}))
    if (RESERVED.has(name))
      throw new OAuthLoginError(
        'unsupported',
        `authorizationParams cannot set ${name}; supergateway sets it`,
      )
  const timeout = context.timeout ?? WAIT
  const run: Run = {
    context,
    pending: { kind: 'pending', key: record.key },
    deadline: Date.now() + timeout,
    stop: stopper(context.signal, timeout),
    shown: new Set(),
  }
  const { stop } = run
  try {
    if (stop.signal.aborted) throw stop.signal.reason
    const before = await storage.read(record)
    const watcher = watchOthers(run)
    return await lockUntil(storage, run.pending, stop.signal, async (held) => {
      watcher.stop()
      stop.watch(held.signal)
      // Another login completed while this one waited: use its grant.
      const now = await storage.read(record)
      const value = now?.value as GrantValue | undefined
      if (
        value &&
        value.loggedInAt !==
          (before?.value as GrantValue | undefined)?.loggedInAt &&
        !value.loginRequired
      )
        return {
          clientId: value.clientId,
          scope: value.scope,
          expiresAt: value.expiresAt,
        }
      return context.method === 'device'
        ? await deviceLogin(run)
        : await codeLogin(run)
    })
  } catch (error) {
    throw stop.signal.aborted ? stop.why() : asLoginError(error)
  } finally {
    stop.done()
  }
}

interface Run {
  context: LoginContext
  /** The pending record. */
  pending: OAuthRecord
  /** ms since the epoch the login stops waiting. */
  deadline: number
  stop: Stopper
  /** What the user was shown. */
  shown: Set<string>
}

// Shows a prompt, once.
async function show(run: Run, prompt: LoginPrompt) {
  const key = `${prompt.url}\n${prompt.userCode}`
  if (run.shown.has(key)) return
  run.shown.add(key)
  await run.context.onPrompt(prompt)
}

const promptFor = (
  run: Run,
  pending: PendingValue,
  resumed: boolean,
  runByAnother: boolean,
): LoginPrompt => ({
  ...run.context.for,
  method: pending.method,
  issuer: run.context.server.issuer,
  resource: run.context.resource,
  url: pending.deviceCode ? pending.verificationUri! : pending.url!,
  userCode: pending.userCode,
  verificationUriComplete: pending.verificationUriComplete,
  expiresAt: Math.min(run.deadline, pending.expiresAt),
  resumed,
  runByAnother,
})

const live = (kept: { value: unknown } | undefined) =>
  kept !== undefined && (kept.value as PendingValue).expiresAt > Date.now()

// Whether a login kept asks the server what this one would: the same scope
// and resource, of the same client where one is configured (one registered
// or published is known only under the lock, where a resume compares it
// too). How the user signs in is no part of it: a login another process
// runs in the browser brings the grant a device login waits for. A resume
// holds a kept login to this; one another process runs is shown only if it
// holds, as one cut short that asked something else is no login this one
// waits on.
const asksAlike = (run: Run, pending: PendingValue) =>
  pending.scope === run.context.scope &&
  pending.resource === run.context.resource &&
  (run.context.clientSettings.clientId === undefined ||
    pending.clientId === run.context.clientSettings.clientId)

// While another holds the login, shows the user what it waits for, as it
// changes.
function watchOthers(run: Run) {
  let stopped = false
  const watcher = { stop: () => void (stopped = true) }
  const look = async () => {
    const kept = await run.context.storage.read(run.pending)
    const pending = kept?.value as PendingValue | undefined
    if (stopped || !live(kept) || !asksAlike(run, pending!)) return
    await show(run, promptFor(run, pending!, true, true))
  }
  void (async () => {
    for (;;) {
      await delay(PEEK, undefined, { signal: run.stop.signal }).catch(() => {})
      if (stopped || run.stop.signal.aborted) return
      // Only shown: a failure here is the running login's to report.
      await look().catch(() => {})
    }
  })()
  return watcher
}

// Runs `fn` under the lock, asking again while another holds it, until
// `signal` stops it. Once `fn` runs, its outcome is the outcome.
function lockUntil<T>(
  storage: OAuthStorage,
  record: OAuthRecord,
  signal: AbortSignal,
  fn: (held: HeldLock) => Promise<T>,
) {
  return new Promise<T>((resolve, reject) => {
    let running = false
    signal.addEventListener(
      'abort',
      () => {
        if (!running) reject(signal.reason)
      },
      { once: true },
    )
    const attempt = () => {
      storage
        .lock(record, async (held) => {
          // Given up while waiting: let the lock go at once.
          if (signal.aborted) return undefined as T
          running = true
          return fn(held)
        })
        .then(resolve, (error) =>
          error instanceof LockBusyError && !signal.aborted
            ? attempt()
            : reject(error),
        )
    }
    attempt()
  })
}

interface Flow {
  pending: PendingValue
  generation: number
  client: OAuthClientInfo
  needs: ClientNeeds
  resumed: boolean
}

interface CodeFlow extends Flow {
  callback: Listener
}

// The listener for the redirect; for one elsewhere, one that hears nothing
// (the answer is pasted back).
type Listener = Callback & { listening: boolean }

// What an authorization server answers the redirect with when it cannot
// sign anyone in just then (RFC 6749 §4.1.2.1): the next login may work.
const PASSING = new Set(['server_error', 'temporarily_unavailable'])

async function codeLogin(run: Run): Promise<LoginResult> {
  const { context } = run
  const { server } = context
  if (!server.authorizationEndpoint)
    throw new OAuthLoginError(
      'unsupported',
      `The authorization server ${server.issuer} offers no browser sign-in${server.deviceAuthorizationEndpoint ? '; sign in with a device code' : ''}`,
    )
  // Servers that list methods must list S256. Those that list none (Entra's
  // OpenID metadata) get it anyway: a server that ignores it loses nothing.
  if (
    server.codeChallengeMethods.length &&
    !server.codeChallengeMethods.includes('S256')
  )
    throw new OAuthLoginError(
      'unsupported',
      `The authorization server ${server.issuer} does not support PKCE with S256, which signing in requires`,
    )
  const configured =
    context.redirectUrl === undefined
      ? undefined
      : oauthUrl(context.redirectUrl, 'redirectUrl')
  if (configured && !onThisMachine(configured) && !context.readAnswer)
    throw new OAuthLoginError(
      'unsupported',
      `The redirect URI ${configured.href} is not on this machine, so the address the browser ends at must be pasted back: sign in without a browser`,
    )
  const flow =
    (await resumeCode(run, configured)) ?? (await startCode(run, configured))
  try {
    await show(run, promptFor(run, flow.pending, flow.resumed, false))
    // A resumed login's page is open already, or its address was shown.
    if (context.method === 'browser' && !flow.resumed) {
      const open = context.openBrowser ?? openBrowser
      // Not waited for: the address is shown either way.
      void Promise.resolve(flow.pending.url!)
        .then(open)
        .catch(() => false)
    }
    const params = await answer(flow, context, run.stop.signal)
    const result = await finish(run, flow, async () => {
      const error = params.get('error')
      if (error !== null) {
        const said = describe(params.get('error_description'))
        throw new OAuthLoginError(
          error === 'access_denied'
            ? 'denied'
            : PASSING.has(error)
              ? 'failed'
              : 'refused',
          `The authorization server ${server.issuer} did not sign you in (${printable(error)}${said})`,
          error,
          { redirected: true },
        )
      }
      // RFC 9207: an answer from another server (a mix-up) is refused.
      const iss = params.get('iss')
      if (iss !== null ? !sameIssuer(iss, server.issuer) : server.sendsIssuer) {
        const from = iss === null ? 'an unnamed server' : printable(iss)
        throw new OAuthLoginError(
          'mismatch',
          `The sign-in came back from ${from}, not ${server.issuer}${server.issuerFromTokenUrl ? `: if ${from} is the server configured, set its "issuer" to ${from}` : ''}`,
        )
      }
      const code = params.get('code')
      if (!code)
        throw new OAuthLoginError(
          'refused',
          `The sign-in came back from ${server.issuer} without a code`,
          undefined,
          { redirected: true },
        )
      return {
        grant_type: 'authorization_code',
        code,
        redirect_uri: flow.pending.redirectUri,
        code_verifier: flow.pending.codeVerifier,
        resource: context.resource,
      }
    })
    // Only now is the browser told it is signed in.
    await flow.callback.signedIn()
    return result
  } catch (error) {
    // Nothing came back in time. A server that no longer knows a client it
    // registered shows its error page and never comes back: the next login
    // registers anew (a user who was only slow costs a registration).
    if (run.stop.timedOut() && registered(context, flow.client))
      await forgetClient(
        server,
        flow.needs,
        context.storage,
        flow.client.clientId,
      ).catch(() => {})
    throw error
  } finally {
    await flow.callback.close()
  }
}

// Whether the client is one this gateway registered itself.
const registered = (context: LoginContext, client: OAuthClientInfo) =>
  !context.clientSettings.clientId &&
  client.clientId !== context.clientSettings.clientMetadataUrl

// The authorization request, as sent to the browser.
function authorizationUrl(
  context: LoginContext,
  clientId: string,
  redirectUri: string,
  state: string,
  codeVerifier: string,
) {
  const url = new URL(context.server.authorizationEndpoint!)
  const q = url.searchParams
  for (const [name, value] of Object.entries(context.authorizationParams ?? {}))
    q.set(name, value)
  q.set('response_type', 'code')
  q.set('client_id', clientId)
  q.set('redirect_uri', redirectUri)
  if (context.scope !== undefined) q.set('scope', context.scope)
  q.set('state', state)
  q.set(
    'code_challenge',
    createHash('sha256').update(codeVerifier).digest('base64url'),
  )
  q.set('code_challenge_method', 'S256')
  if (context.resource !== undefined) q.set('resource', context.resource)
  return url.href
}

// The login kept from before, if it can go on: unexpired, at an acceptable
// redirect that can still be listened on, and asking, of the same client,
// exactly what would be asked now (scope, resource, parameters, endpoint).
async function resumeCode(
  run: Run,
  configured: URL | undefined,
): Promise<CodeFlow | undefined> {
  const { context } = run
  const kept = await context.storage.read(run.pending)
  const pending = kept?.value as PendingValue | undefined
  if (
    !pending?.codeVerifier ||
    pending.expiresAt <= Date.now() ||
    !(configured
      ? configured.href === pending.redirectUri
      : defaultPort(context, pending.redirectUri!) !== undefined &&
        (context.callbackPort === undefined ||
          defaultPort(context, pending.redirectUri!) === context.callbackPort))
  )
    return undefined
  let callback: Listener
  try {
    callback = await listenAt(
      context,
      new URL(pending.redirectUri!),
      pending.state!,
    )
  } catch {
    // Its port is taken now.
    return undefined
  }
  const needs = codeNeeds(context, pending.redirectUri!)
  const client = await clientFor(
    context.server,
    context.clientSettings,
    needs,
    context.storage,
    context.request,
  ).catch(async (error) => {
    await callback.close()
    throw error
  })
  const asked = authorizationUrl(
    context,
    client.clientId,
    pending.redirectUri!,
    pending.state!,
    pending.codeVerifier,
  )
  if (asked === pending.url)
    return {
      pending,
      generation: kept!.generation,
      client,
      needs,
      callback,
      resumed: true,
    }
  await callback.close()
  return undefined
}

async function startCode(
  run: Run,
  configured: URL | undefined,
): Promise<CodeFlow> {
  const { context } = run
  const { storage } = context
  const state = random()
  const codeVerifier = random()
  const callback = configured
    ? await listenAt(context, configured, state)
    : await listenFirst(
        context,
        context.callbackPort === undefined
          ? [...(await keptPorts(context)), 0]
          : [context.callbackPort],
        state,
      )
  const { redirectUri } = callback
  try {
    const needs = codeNeeds(context, redirectUri)
    const client = await clientFor(
      context.server,
      context.clientSettings,
      needs,
      storage,
      context.request,
    )
    const pending: PendingValue = {
      method: context.method,
      clientId: client.clientId,
      scope: context.scope,
      resource: context.resource,
      expiresAt: Date.now() + RESUMABLE,
      state,
      codeVerifier,
      redirectUri,
      url: authorizationUrl(
        context,
        client.clientId,
        redirectUri,
        state,
        codeVerifier,
      ),
    }
    const kept = await storage.read(run.pending)
    const generation = await storage.write(
      run.pending,
      pending,
      kept?.generation ?? 0,
    )
    return { pending, generation, client, needs, callback, resumed: false }
  } catch (error) {
    await callback.close()
    throw error
  }
}

const onThisMachine = (redirect: URL) =>
  redirect.protocol === 'http:' && isLoopback(redirect.hostname)

// The default redirect URI at `port`: http://localhost:<port>/callback, or
// at the configured host.
const defaultRedirect = (context: LoginContext, port: number) => {
  const host = context.callbackHost ?? 'localhost'
  return new URL(
    `http://${host.includes(':') ? `[${host}]` : host}:${port}/callback`,
  )
}

// The port of a default redirect URI, if it is one. One without a port is
// none: its href never matches the default's at port 0.
const defaultPort = (context: LoginContext, redirectUri: string) => {
  const url = new URL(redirectUri)
  return defaultRedirect(context, Number(url.port)).href === url.href
    ? Number(url.port)
    : undefined
}

async function listenAt(
  context: LoginContext,
  redirect: URL,
  state: string,
): Promise<Listener> {
  // A hosted login's answer goes to the gateway's own page, even on this
  // machine, where its port is the gateway's.
  if (!onThisMachine(redirect) || context.method === 'hosted')
    return {
      redirectUri: redirect.href,
      answer: new Promise(() => {}),
      signedIn: async () => {},
      close: async () => {},
      listening: false,
    }
  const callback = await listenForCallback({
    redirectUri: redirect,
    state,
    host: context.callbackListen,
  })
  return { ...callback, listening: true }
}

// A listener at the first of the ports that is free.
async function listenFirst(
  context: LoginContext,
  ports: number[],
  state: string,
): Promise<Listener> {
  const [port, ...rest] = ports
  try {
    return await listenAt(context, defaultRedirect(context, port), state)
  } catch (error) {
    if (!rest.length) throw error
    return listenFirst(context, rest, state)
  }
}

// The ports of the redirects registered with this server before, so a
// login uses one again where it can: many servers match redirects exactly,
// port and all.
async function keptPorts(context: LoginContext) {
  const kept = await context.storage.list('client', {
    issuer: context.server.issuer,
  })
  return kept
    .map((one) => defaultPort(context, one.key.redirectUri))
    .filter((port) => port !== undefined)
}

const codeNeeds = (
  context: LoginContext,
  redirectUri: string,
): ClientNeeds => ({
  redirectUri,
  grantTypes: CODE_NEEDS,
  scope: context.scope,
  // The gateway's public page is a web client's redirect, not a native one.
  ...(context.method === 'hosted' && { applicationType: 'web' }),
})

// The parameters the authorization server sent back: through the listener,
// or pasted by the user, whichever comes first.
function answer(flow: CodeFlow, context: LoginContext, signal: AbortSignal) {
  const answers: Array<Promise<URLSearchParams>> = [
    new Promise((_, reject) => {
      if (signal.aborted) return reject(signal.reason)
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      })
    }),
  ]
  answers.push(flow.callback.answer.then((found) => found.params))
  if (
    context.readAnswer &&
    (context.method === 'paste' || !flow.callback.listening)
  )
    answers.push(
      context.readAnswer(signal).then((text) => {
        const params = pasted(text)
        if (params.get('state') !== flow.pending.state)
          throw new OAuthLoginError(
            'mismatch',
            'The address pasted is not the one this sign-in ends at; paste the whole address from the browser',
          )
        return params
      }),
    )
  return Promise.race(answers)
}

// What the user pasted: the address the browser ended at, or its query.
function pasted(text: string) {
  const trimmed = text.trim()
  try {
    return new URL(trimmed).searchParams
  } catch {
    return new URLSearchParams(trimmed.replace(/^\?/, ''))
  }
}

async function deviceLogin(run: Run): Promise<LoginResult> {
  const { context } = run
  const { server, storage } = context
  const signal = run.stop.signal
  if (!server.deviceAuthorizationEndpoint)
    throw new OAuthLoginError(
      'unsupported',
      `The authorization server ${server.issuer} offers no device sign-in`,
    )
  const needs = {
    grantTypes: [DEVICE_GRANT, 'refresh_token'],
    scope: context.scope,
  }
  const client = await clientFor(
    server,
    context.clientSettings,
    needs,
    storage,
    context.request,
  )
  const kept = await storage.read(run.pending)
  const keptValue = kept?.value as PendingValue | undefined
  let flow: Flow
  if (
    keptValue?.deviceCode &&
    keptValue.expiresAt > Date.now() &&
    asksAlike(run, keptValue) &&
    keptValue.clientId === client.clientId
  )
    flow = {
      pending: keptValue,
      generation: kept!.generation,
      client,
      needs,
      resumed: true,
    }
  else {
    const started = await startDeviceLogin(
      server,
      client,
      { scope: context.scope, resource: context.resource },
      { ...context.request, signal },
    ).catch(async (error) => {
      // A registration the server forgot: the next login registers anew.
      if (
        (error as OAuthTokenError).failure === 'invalidClient' &&
        registered(context, client)
      )
        await forgetClient(server, needs, storage, client.clientId)
      throw error
    })
    const pending: PendingValue = {
      method: 'device',
      clientId: client.clientId,
      scope: context.scope,
      resource: context.resource,
      expiresAt: started.expiresAt,
      deviceCode: started.deviceCode,
      userCode: started.userCode,
      verificationUri: started.verificationUri,
      verificationUriComplete: started.verificationUriComplete,
      interval: started.interval,
    }
    const generation = await storage.write(
      run.pending,
      pending,
      kept?.generation ?? 0,
    )
    flow = { pending, generation, client, needs, resumed: false }
  }
  const { pending } = flow
  await show(run, promptFor(run, pending, flow.resumed, false))
  // At least a second between polls, and never past the code's end.
  let interval = Math.max(1, pending.interval!)
  return finish(run, flow, async () => {
    for (;;) {
      const left = pending.expiresAt - Date.now()
      if (left <= 0) throw expired()
      await delay(Math.min(interval * 1000, left), undefined, {
        signal,
      }).catch(() => {})
      if (signal.aborted) throw signal.reason
      try {
        return await requestTokens(
          server,
          flow.client,
          {
            grant_type: DEVICE_GRANT,
            device_code: pending.deviceCode,
            resource: context.resource,
          },
          { ...context.request, signal },
        )
      } catch (error) {
        // Stopped meanwhile, the request fails as one the server could not
        // answer: the wait before the next poll throws the stop.
        const failure = (error as OAuthTokenError).failure
        if (failure === 'slowDown') interval += 5
        // Not approved yet, or the server could not answer: ask again.
        else if (!['pending', 'transient', 'unknown'].includes(failure))
          throw failure === 'expired' ? expired() : error
      }
    }
  })
}

const expired = () =>
  new OAuthLoginError(
    'expired',
    'The device code expired before the sign-in was approved; sign in again for a new one',
  )

// Gets the tokens (`grant` builds the request, or returns them), keeps them,
// and lets the pending login go. A login that failed for good is let go
// too, so the next starts anew; one cut short is kept, to be resumed.
async function finish(
  run: Run,
  flow: Flow,
  grant: () => Promise<Record<string, string | undefined> | TokenSet>,
): Promise<LoginResult> {
  const { context } = run
  const signal = run.stop.signal
  let tokens: TokenSet
  try {
    const got = await grant()
    tokens =
      'accessToken' in got
        ? (got as TokenSet)
        : await requestTokens(context.server, flow.client, got, {
            ...context.request,
            signal,
          })
  } catch (error) {
    if (signal.aborted) throw error
    if (error instanceof OAuthTokenError && error.failure === 'invalidClient')
      // A registration the server forgot: the next login registers anew.
      await forgetClient(
        context.server,
        flow.needs,
        context.storage,
        flow.client.clientId,
      )
    await letGo(run, flow)
    throw error
  }
  await saveLogin(
    {
      storage: context.storage,
      record: context.record,
      client: flow.client,
      requested: context.requested,
    },
    tokens,
  )
  await letGo(run, flow)
  return {
    clientId: flow.client.clientId,
    scope: tokens.scope,
    expiresAt: tokens.expiresAt,
  }
}

// Left behind, it only expires: the login is done (or failed) either way.
async function letGo(run: Run, flow: Flow) {
  await run.context.storage.remove(run.pending, flow.generation).catch(() => {})
}

// Every failure as a login's, for those that report it (an exit code, a
// tool): the cause is kept. Errors of the caller's own making are left as
// they are.
function asLoginError(error: unknown) {
  if (error instanceof OAuthTokenError) {
    // Busy or failing just then, whatever error it names: it may pass.
    const passing =
      error.failure === 'transient' ||
      error.failure === 'unknown' ||
      error.status === 429 ||
      (error.status ?? 0) >= 500
    const failure: LoginFailure =
      error.failure === 'denied' ? 'denied' : passing ? 'failed' : 'refused'
    return new OAuthLoginError(failure, error.message, error.serverError, {
      cause: error,
    })
  }
  // No way to identify this gateway to the server, as configured.
  if (error instanceof OAuthClientError)
    return new OAuthLoginError('unsupported', error.message, undefined, {
      cause: error,
    })
  if (
    error instanceof CallbackPortError ||
    error instanceof OAuthHttpError ||
    error instanceof OAuthStorageError ||
    error instanceof OAuthConflictError ||
    error instanceof LockLostError
  )
    return new OAuthLoginError('failed', error.message, undefined, {
      cause: error,
    })
  return error
}

interface Stopper {
  signal: AbortSignal
  /** Also stop when this does (the lock, once held). */
  watch(lock: AbortSignal): void
  /** It stopped for the time limit. */
  timedOut(): boolean
  why(): OAuthLoginError
  /** Ends whatever still waits on the login (a paste not made). */
  done(): void
}

// A signal for the whole login: the caller's, the lock's, or the time limit;
// and why it stopped.
function stopper(caller: AbortSignal | undefined, timeout: number): Stopper {
  const controller = new AbortController()
  let late = false
  let lost: AbortSignal | undefined
  const timer = setTimeout(() => {
    late = true
    controller.abort()
  }, timeout)
  const stop = () => controller.abort()
  const watch = (one: AbortSignal) => {
    if (one.aborted) stop()
    one.addEventListener('abort', stop, { once: true })
  }
  if (caller) watch(caller)
  return {
    signal: controller.signal,
    watch: (lock) => {
      lost = lock
      watch(lock)
    },
    timedOut: () => late,
    why: () =>
      caller?.aborted
        ? new OAuthLoginError('cancelled', 'The sign-in was cancelled')
        : lost?.aborted
          ? new OAuthLoginError(
              'superseded',
              'Another process took this sign-in over',
            )
          : new OAuthLoginError(
              'timeout',
              `Nobody signed in within ${Math.ceil(timeout / 1000)} s; signing in again resumes it for a while`,
            ),
    done: () => {
      clearTimeout(timer)
      caller?.removeEventListener('abort', stop)
      lost?.removeEventListener('abort', stop)
      controller.abort()
    },
  }
}

const random = () => randomBytes(32).toString('base64url')

const describe = (text: string | null) =>
  text === null ? '' : `: ${printable(text).slice(0, 200)}`
