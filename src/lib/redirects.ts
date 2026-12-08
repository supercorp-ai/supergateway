import type { Logger } from '../types.js'
import type { RemoteServer } from './upstreamPeer.js'
import { type RemoteSend, upstreamFetch } from './upstreamFetch.js'
import type { LoginStatus, UserLoginCounts } from './loginDenial.js'
import type { ServerSource } from './serverSource.js'
import type { Principal } from './principal.js'
import type { LoginChallenge } from './connectPage.js'
import { userViews } from './userViews.js'

/**
 * `fetch` for a remote server, following its redirects without handing its
 * configured headers to anyone else.
 *
 * `fetch` drops only `Authorization` when a redirect leaves the origin, and
 * the SDK's transports now refuse every such redirect, http to https
 * included, which would end a bridge that has always worked through one. So
 * every redirect is still followed, as before, and where it goes decides
 * which headers are sent along:
 *
 * - the same origin, or the same host moving from http to https on the
 *   default ports, gets the configured headers, as it always has;
 * - any other origin gets the request without them, and without
 *   `Authorization` and `Cookie`, logged once for each origin.
 *
 * Once dropped they stay dropped, however the redirects go on, as `fetch`
 * drops `Authorization`. The rest is `fetch`'s own redirect handling: 303,
 * and 301 or 302 after a POST, become a GET without a body; at most 20.
 */
export const redirectSafeFetch = (
  configured: Record<string, string>,
  logger: Logger,
  // Every caller uses the global `fetch`; tests give their own.
  send: typeof fetch = (...args) => fetch(...args),
) => {
  const warned = new Set<string>()
  const private_ = [...Object.keys(configured), 'authorization', 'cookie']
  return async (input: string | URL, init: RequestInit = {}) => {
    let url = new URL(input)
    let method = (init.method ?? 'GET').toUpperCase()
    let body = init.body
    const headers = new Headers(init.headers)
    for (let followed = 0; ; followed++) {
      const response = await send(url, {
        ...init,
        method,
        body,
        headers,
        redirect: 'manual',
      })
      const location = response.headers.get('location')
      if (!REDIRECTS.has(response.status) || location === null)
        return followed === 0 ? response : redirected(response, url)
      await response.body?.cancel()
      if (followed === MAX_REDIRECTS)
        throw new TypeError(`Too many redirects from ${input}`)
      const next = new URL(location, url)
      if (!keepsHeaders(url, next) && private_.some((n) => headers.has(n))) {
        // Never empty: Authorization and Cookie are always on it.
        private_.forEach((name) => headers.delete(name))
        if (!warned.has(next.origin)) {
          warned.add(next.origin)
          logger.error(
            `${url.origin} redirected to ${next.origin}: following it without the configured headers`,
          )
        }
      }
      if (
        response.status === 303
          ? method !== 'GET' && method !== 'HEAD'
          : response.status !== 307 &&
            response.status !== 308 &&
            method === 'POST'
      ) {
        method = 'GET'
        body = undefined
        for (const name of BODY_HEADERS) headers.delete(name)
      }
      url = next
    }
  }
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])
// Fetch's own limit.
const MAX_REDIRECTS = 20
// The headers fetch drops with a body it no longer sends.
const BODY_HEADERS = [
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
]

/** Whether a redirect from `from` to `to` may carry the configured headers. */
export const keepsHeaders = (from: URL, to: URL) =>
  from.origin === to.origin ||
  (from.protocol === 'http:' &&
    to.protocol === 'https:' &&
    from.hostname === to.hostname &&
    from.port === '' &&
    to.port === '')

// The SSE client reads `url` and `redirected` to reconnect where a redirect
// led, as it did when `fetch` followed it.
const redirected = (response: Response, url: URL) =>
  Object.defineProperties(response, {
    url: { value: url.href },
    redirected: { value: true },
  })

const byRemote = new WeakMap<RemoteServer, RemoteSend>()

/**
 * The one `redirectSafeFetch` of a remote server, shared by its sessions and
 * requests, so an origin it redirects to is logged once, not per request.
 */
export const remoteFetch = (remote: RemoteServer, logger: Logger) => {
  let send = byRemote.get(remote)
  if (!send)
    byRemote.set(
      remote,
      (send = upstreamFetch(redirectSafeFetch(remote.headers, logger), {
        url: remote.url,
        headers: remote.headers,
        logger,
        oauth: remote.oauth,
        // Read when told: the hooks are bound after the server is.
        onLogin: (event) => remote.onLogin?.(event),
        user: remote.user,
        connect: remote.connect,
      })),
    )
  return send
}

/** Whether each user signs in to a remote server with their own account. */
export const signsInEachUser = (remote: RemoteServer) =>
  remote.oauth?.settings.tokenSharing === 'user'

/**
 * A remote server as `principal` reaches it: for one that signs in each
 * user, that user's view of it, with their own grant (the same view while
 * it is kept, so it signs in once: see UserViews); any other is itself, as
 * is one reached by no user, or by a service (a token a client got for
 * itself), which sends no one's grant.
 */
export function remoteFor(
  remote: RemoteServer,
  principal: (Pick<Principal, 'id' | 'issuer'> & { type?: string }) | undefined,
): RemoteServer {
  // A view is already one user's.
  if (
    !principal ||
    principal.type === 'service' ||
    !signsInEachUser(remote) ||
    remote.user
  )
    return remote
  return userViews().of(
    principal.id,
    remote,
    (): RemoteServer => ({
      ...remote,
      user: { id: principal.id, issuer: principal.issuer },
    }),
    // A login of theirs running here keeps it.
    (view) => byRemote.get(view)?.busy!() ?? false,
  )
}

/**
 * Starts `user`'s login to a server that signs in each user, from the
 * connect page, in this process: through their view of it.
 */
export const remoteConnect = (
  remote: RemoteServer,
  user: { id: string; issuer: string },
  challenge: LoginChallenge,
  logger: Logger,
) => remoteFetch(remoteFor(remote, user), logger).connect!(challenge)

/**
 * Where signing in to a remote server with `oauth` stands. For one that
 * signs in each user, how many of the users the gateway currently tracks
 * stand where: never who.
 */
export const remoteLogin = (remote: RemoteServer): LoginStatus => {
  if (!signsInEachUser(remote))
    return byRemote.get(remote)?.login!() ?? { state: 'none' }
  const users: UserLoginCounts = {
    total: 0,
    authorized: 0,
    refreshing: 0,
    paused: 0,
    loginRequired: 0,
  }
  for (const view of userViews().viewsOf<RemoteServer>(remote)) {
    users.total++
    const { state } = byRemote.get(view)?.login!() ?? { state: 'none' }
    if (state !== 'none') users[state as keyof Omit<UserLoginCounts, 'total'>]++
  }
  return { state: 'none', tokenSharing: 'user', users }
}

/** The remote servers a source reaches: itself, or its combined members. */
export const remotesOf = (source: ServerSource): RemoteServer[] =>
  source.combined
    ? source.combined.members.flatMap(remotesOf)
    : source.upstream
      ? [source.upstream]
      : []
