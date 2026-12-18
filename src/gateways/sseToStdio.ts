import type { Logger } from '../types.js'
import {
  type BridgeLifecycle,
  bridgeStdioMessages,
} from '../lib/stdioBridge.js'
import type { ToolNames } from '../lib/toolNames.js'
import { onSignals } from '../lib/onSignals.js'
import { parseUpstreamUrl, redactUrl } from '../lib/urlCredentials.js'
import { describeHeaders } from '../lib/headers.js'
import type { EntryOAuth } from '../config/cliForEntry.js'
import { isLoginDenial } from '../lib/loginDenial.js'
import {
  openSseTransport,
  Upstream,
  SseHandshakeTimeout,
} from './sseUpstream.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { getVersion } from '../lib/getVersion.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

export interface SseToStdioArgs {
  sseUrl: string
  logger: Logger
  headers: Record<string, string>
  /** Alone by default: the bridge registers the signals and exits itself. */
  lifecycle?: BridgeLifecycle
  /** The tools the stdio client sees of the server, if not all as they are. */
  toolNames?: ToolNames
  /** How to sign in to the server, if configured. */
  oauth?: EntryOAuth
  /** A config file's values as it wrote them: see `Config.written`. */
  written?: Map<string, string>
}

export async function sseToStdio(args: SseToStdioArgs) {
  const {
    sseUrl,
    logger,
    headers,
    toolNames,
    oauth,
    written,
    // It has nothing of its own to clean up at a signal.
    lifecycle = {
      register: () => onSignals({ logger }),
      exit: (code) => process.exit(code),
    },
  } = args

  const upstreamUrl = parseUpstreamUrl(sseUrl, written)

  logger.info(`  - sse: ${redactUrl(upstreamUrl)}`)
  logger.info(`  - Headers: ${describeHeaders(headers, written)}`)
  toolNames?.describe().forEach((setting) => logger.info(`  - ${setting}`))
  logger.info('Connecting to SSE...')

  lifecycle.register()

  const {
    transport: sseTransport,
    stream,
    stop,
    send,
  } = openSseTransport(
    upstreamUrl,
    headers,
    logger,
    lifecycle.exit,
    (message) => void lifecycle.message?.('toClient', message),
    oauth,
    lifecycle.login,
  )
  lifecycle.signsIn?.(oauth && (() => ({ [oauth.server]: send.login!() })))
  const upstream = new Upstream(sseTransport, stream, upstreamUrl, logger)

  const stdioServer = new Server(
    {
      name: 'supergateway',
      version: getVersion(),
    },
    {
      capabilities: {},
    },
  )

  const stdioTransport = new StdioServerTransport()
  await stdioServer.connect(stdioTransport)

  bridgeStdioMessages(stdioServer.transport!, {
    hook: lifecycle.message,
    toolNames,
    label: 'SSE',
    logger,
    request: (req, signal) => upstream.request(req, signal),
    // The SDK's transport cannot be started a second time, so after a
    // handshake that timed out, or needed a login, there is nothing left to
    // serve. Closing it exits through `onclose`, once the client has been
    // told why (and where to sign in: the next start finds the login).
    failed: (err) =>
      err instanceof SseHandshakeTimeout ||
      (!upstream.connected && isLoginDenial(err))
        ? () => void sseTransport.close()
        : undefined,
    send: () =>
      upstream.client ? (relayed) => sseTransport.send(relayed) : undefined,
  })

  lifecycle.stopWith?.(async () => {
    await stdioServer.close()
    await stop()
  })

  logger.info('Stdio server listening')
}
