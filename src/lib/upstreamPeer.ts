import { setTimeout as delay } from 'node:timers/promises'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  isInitializeRequest,
  type JSONRPCMessage,
  type JSONRPCRequest,
} from '@modelcontextprotocol/sdk/types.js'
import type { Logger } from '../types.js'
import type { EntryOAuth } from '../config/cliForEntry.js'
import type { LoginEvent } from './loginDenial.js'
import type { Connect } from './connectPage.js'
import type { StartPeer } from './childHandoff.js'
import type { OwnedChildProcesses } from './ownedChildProcesses.js'
import { readWhile } from './outputBackpressure.js'
import { remoteFetch } from './redirects.js'
import { deliveredTo, LoginDenialError } from './loginDenial.js'
import { errorResponse } from './bridgeResponses.js'

/** A remote MCP server, served over HTTP as if it were a local one. */
export interface RemoteServer {
  url: URL
  type: 'sse' | 'streamableHttp'
  /** Sent to the remote server: --header and --oauth2Bearer. */
  headers: Record<string, string>
  /** How the gateway signs in to it, if it does: only a config file sets it. */
  oauth?: EntryOAuth
  /** The library's `onLogin`, bound once its hooks are. */
  onLogin?: (event: LoginEvent) => void
  /**
   * With `tokenSharing: "user"`, the gateway's connect page, bound once the
   * gateway has one (it needs `jwt` and `baseUrl`).
   */
  connect?: Connect
  /**
   * With `tokenSharing: "user"`, the user this is the server as, whose
   * grant is sent: set only on one user's view of it (see `remoteFor`).
   */
  user?: { id: string; issuer: string }
}

/**
 * A session with a remote server, as the peer of one client session: what the
 * client sends is relayed to it unchanged, and what it sends back, so
 * sampling, roots and elicitation cross as they do with a local child.
 *
 * Each client session has its own upstream session, as each has its own child.
 * The upstream sees only the configured headers: never the client's own
 * Authorization or the gateway's API key, which would pass the client's token
 * to a server it was not issued for.
 */
export const upstreamPeer =
  (
    remote: RemoteServer,
    children: OwnedChildProcesses,
    logger: Logger,
    label: string,
  ): StartPeer =>
  (owner) => {
    let gone = false
    let initializeId: string | number | undefined
    // The client's initialize: its capabilities say how a denial is told.
    let initialize: JSONRPCRequest | undefined
    // Why the SSE event stream could not open without a login: the SDK
    // reports its failure in words only.
    let streamDenied: LoginDenialError | undefined
    // Settles the wait for initialize's answer; set when initialize is sent.
    let answered!: () => void
    // Read the remote server's responses only as fast as the client reads.
    // Redirects followed by remoteFetch's rule (redirects.ts).
    const send = remoteFetch(remote, logger)
    const held = async (url: string | URL, init?: RequestInit) =>
      readWhile(await send(url, init), () => owner.output())
    // SSE's event stream, whose denial is kept for the first request.
    const eventStream = (url: string | URL, init?: RequestInit) =>
      held(url, init).catch((error: unknown) => {
        if (error instanceof LoginDenialError) streamDenied = error
        throw error
      })
    const transport =
      remote.type === 'sse'
        ? new SSEClientTransport(remote.url, {
            // The SDK sends requestInit's headers on the event stream too.
            eventSourceInit: { fetch: eventStream },
            // Its POSTs, which used the global fetch.
            fetch: send,
            requestInit: { headers: remote.headers },
          })
        : new StreamableHTTPClientTransport(remote.url, {
            requestInit: { headers: remote.headers },
            fetch: held,
          })

    const stop = children.track(async () => {
      if (transport instanceof StreamableHTTPClientTransport)
        // Bounded: a remote server that does not answer must not hold up a
        // session's end, or the gateway's.
        await Promise.race([
          transport
            .terminateSession()
            .catch((err) =>
              logger.error(
                `${label}: failed to end the upstream session:`,
                err,
              ),
            ),
          delay(2000, undefined, { ref: false }),
        ])
      await transport.close()
    })
    const fail = (err: Error) => owner.failure('upstream', err)
    // A request that needs a login is answered with where to sign in, and
    // the session goes on: the next one may find the login done. Anything
    // else sent then is dropped, as the server never got it.
    const refused = (message: JSONRPCMessage, error: LoginDenialError) => {
      if (!('method' in message && 'id' in message)) {
        logger.error(`${label}: not sent to the upstream:`, error.message)
        return
      }
      // A refused initialize's failed send has let what waited for it go.
      const reply = errorResponse(message, deliveredTo(error, initialize))
      owner.message(reply, JSON.stringify(reply))
    }

    transport.onmessage = (message: JSONRPCMessage) => {
      // The answer to initialize sets the version later requests declare.
      if ('id' in message && message.id === initializeId) {
        initializeId = undefined
        if ('result' in message)
          transport.setProtocolVersion(
            (message.result as { protocolVersion: string }).protocolVersion,
          )
        answered()
      }
      owner.message(message, JSON.stringify(message))
    }
    transport.onerror = (err) => logger.error(`${label}: upstream error:`, err)
    // Called by close(), which only `stop` calls, once. A remote server that
    // goes away is noticed by the next message sent to it failing.
    transport.onclose = () => {
      gone = true
      owner.exit(null, null)
    }

    // Everything waits for the connection. After initialize, everything
    // waits for its answer too: until then the session has no version to
    // declare, and on Streamable HTTP no id. One that fails to send fails the
    // session, and what follows is sent, and fails, as it would have.
    // An SSE event stream that needs a login: the first request is told
    // where to sign in, then the session ends, as the SDK's transport cannot
    // start again; the client's next session finds the login.
    let ready: Promise<unknown> = transport.start().catch((err: Error) => {
      if (!streamDenied) fail(err)
    })
    return {
      write: (message) => {
        const sent = ready.then(() => {
          if (streamDenied) throw streamDenied
          return transport.send(message)
        })
        sent.catch((err: Error) => {
          if (!(err instanceof LoginDenialError)) return fail(err)
          refused(message, err)
          if (err === streamDenied) fail(err)
        })
        if (!isInitializeRequest(message)) return
        initialize = message as JSONRPCRequest
        initializeId = (message as JSONRPCRequest).id
        ready = Promise.all([
          sent,
          new Promise<void>((resolve) => (answered = resolve)),
        ]).catch(() => {})
      },
      end: () => {
        void ready.then(stop)
      },
      stop,
      get gone() {
        return gone
      },
    }
  }
