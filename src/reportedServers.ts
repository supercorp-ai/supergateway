import { routesOf, type KeyedServer } from './invocation.js'
import { endpointHost } from './lib/listenHost.js'

/** A server the gateway serves, and where. */
export interface SupergatewayServer {
  name: string
  /** The path its URLs start with: `/` for a command line, `/<name>` in a config unless it sets `path`. */
  path: string
  outputTransport: 'stdio' | 'sse' | 'ws' | 'streamableHttp'
  /**
   * The URL a client connects to: its SSE, WebSocket or Streamable HTTP
   * endpoint. None for a server on stdio.
   */
  url?: string
}

/**
 * Each server as the library reports it and the `listening` log line lists
 * it. `port` is where the gateway bound; a server on stdio has no URL.
 */
export const reportedServers = (
  servers: KeyedServer[],
  host: string | undefined,
  port: number | undefined,
): SupergatewayServer[] =>
  servers.map(({ name, path, argv: settings }) => {
    const output =
      settings.outputTransport as SupergatewayServer['outputTransport']
    if (output === 'stdio') return { name, path, outputTransport: output }
    const scheme = output === 'ws' ? 'ws' : 'http'
    return {
      name,
      path,
      outputTransport: output,
      url: `${scheme}://${endpointHost(host)}:${port!}${routesOf(settings)[0]}`,
    }
  })
