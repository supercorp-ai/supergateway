import { ConnectionChild } from '../lib/connectionChild.js'
import { forClient, ownerOf } from '../lib/hooks.js'
import type { WebSocketServerTransport } from '../server/websocket.js'
import { type ServerSource, startServer } from '../lib/serverSource.js'
import { localSupply, type Admission } from '../lib/processSupply.js'
import type { UrlLimits } from '../config/cliForEntry.js'
import type { OwnedChildProcesses } from '../lib/ownedChildProcesses.js'
import type {
  ChildHandoff,
  StartPeer,
  ChildOwner,
} from '../lib/childHandoff.js'
import type { Logger } from '../types.js'
import { onExpiry } from '../lib/inboundAuth.js'
import { spawn } from 'child_process'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'

/**
 * The WebSocket clients and their children. Each connection has its own child,
 * as each SSE connection does since #221. With one child shared by every
 * client, notifications and the server's own requests could only be
 * broadcast: one client received another's logs and progress, and could be
 * asked to answer its sampling.
 */
export class WsConnections {
  private readonly connections = new Map<string, ConnectionChild>()
  // What cancels each connection's ending when its access token expires.
  private readonly expiries = new Map<string, () => void>()
  // Assigned as soon as the transport exists: it is built with this object's
  // handlers, and calls none of them before it starts.
  transport!: WebSocketServerTransport

  /** How many connections are open. */
  get size() {
    return this.connections.size
  }

  constructor(
    private readonly source: ServerSource,
    private readonly children: OwnedChildProcesses,
    private readonly handoff: ChildHandoff,
    private readonly logger: Logger,
    private readonly limits: UrlLimits = {},
  ) {}

  /**
   * A new connection: past `maxSessions`, or past the processes its settings
   * allow, closed with 1013 (try again later); otherwise given its child.
   */
  open(clientId: string, request: object) {
    this.logger.info(`New WebSocket connection: ${clientId}`)
    const { maxSessions } = this.limits
    if (maxSessions !== undefined && this.connections.size >= maxSessions) {
      this.transport.disconnect(
        clientId,
        `The gateway already serves ${maxSessions} sessions (maxSessions)`,
        1013,
      )
      return
    }
    // Its client's server: as the library's serverProcess hook chose.
    const source = forClient(this.source, request)
    const supply = localSupply(source, this.children, this.logger)
    let admission: Admission | undefined
    try {
      admission = supply?.admitNow('legacy')
    } catch (error) {
      this.transport.disconnect(clientId, (error as Error).message, 1013)
      return
    }
    this.start(clientId, admission, source, request)
  }

  /**
   * A connection's own child, spawned and recorded under its client; or,
   * when the spawn throws, the client disconnected instead.
   */
  private start(
    clientId: string,
    admission: Admission | undefined,
    source: ServerSource,
    request: object,
  ) {
    let server: StartPeer
    try {
      server = startServer(
        spawn,
        source,
        this.children,
        this.logger,
        `Client ${clientId}`,
        admission,
      )
    } catch (err) {
      // Thrown inside the socket's connection event it would take down the
      // gateway and every other client with it.
      this.logger.error(
        `Failed to start the MCP server (client ${clientId}):`,
        err,
      )
      this.transport.disconnect(clientId, 'MCP server process failed')
      return
    }
    // A client that reconnects and carries on without initializing gets its
    // new child initialized by the gateway (GW-034).
    const connection = new ConnectionChild(
      server,
      this.owner(clientId),
      this.handoff,
      this.logger,
      `Client ${clientId}`,
      ownerOf(request),
    )
    this.connections.set(clientId, connection)
    this.expiries.set(
      clientId,
      onExpiry(request, () => {
        this.logger.info(
          `The access token of client ${clientId} has expired: closing its connection`,
        )
        // Ending it cancels this, so it is still open. 1008, policy: not a
        // failure, and the client may come back with a new token.
        this.stop(clientId, this.connections.get(clientId)!, false)
        this.transport.disconnect(
          clientId,
          'The access token has expired',
          1008,
        )
      }),
    )
  }

  /** Where a connection's child delivers what it says, and how it ends. */
  private owner(clientId: string): ChildOwner {
    const logger = this.logger
    // What this connection has sent the client since its stdout was last
    // read, for the child to wait on.
    let sent: Promise<void> | undefined
    return {
      message: (message, line) => {
        logger.info(`Child → WebSocket (client ${clientId}): ${line}`)
        sent = this.transport.send(message, clientId)
      },
      nonJson: (line) =>
        logger.error(`Child non-JSON (client ${clientId}): ${line}`),
      stderr: (text) =>
        logger.info(`Child stderr (client ${clientId}): ${text}`),
      failure: (kind, err) => {
        logger.error(
          `${kind === 'stdin' ? 'Child stdin failure' : 'Child failure'} (client ${clientId}):`,
          err,
        )
        this.end(clientId, 'MCP server process failed')
      },
      exit: (code, signal) => {
        logger.info(
          `Child exited (client ${clientId}): code=${code}, signal=${signal}`,
        )
        this.end(clientId, 'MCP server process exited')
      },
      output: () => {
        const pending = sent
        sent = undefined
        return pending
      },
    }
  }

  /** A message from a client, for its child. */
  fromClient(message: JSONRPCMessage, clientId: string) {
    const line = JSON.stringify(message)
    const connection = this.connections.get(clientId)
    // A frame can still arrive after the child ended, while the socket `end`
    // closed is finishing its close handshake.
    if (!connection) {
      this.logger.info(`Dropped a message for ended client ${clientId}`)
      return
    }
    this.logger.info(`WebSocket → Child (client ${clientId}): ${line}`)
    connection.fromClient(message)
  }

  /**
   * A connection's child is stopped once, whichever ending comes first: the
   * client leaving, the child exiting, or its stdio failing. Only the client
   * leaving can hand the child on instead.
   */
  end(clientId: string, reason: string, clientLeft = false) {
    const connection = this.connections.get(clientId)
    if (!connection) return
    this.stop(clientId, connection, clientLeft)
    this.transport.disconnect(clientId, reason)
  }

  /** Every connection still open, ended as `end` ends one. */
  endAll(reason: string) {
    for (const clientId of [...this.connections.keys()])
      this.end(clientId, reason)
  }

  // A connection forgotten, its child stopped or handed on.
  private stop(
    clientId: string,
    connection: ConnectionChild,
    clientLeft: boolean,
  ) {
    this.connections.delete(clientId)
    this.expiries.get(clientId)!()
    this.expiries.delete(clientId)
    connection.end(clientLeft)
  }
}
