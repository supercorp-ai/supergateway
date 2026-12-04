import { ConnectionChild } from '../lib/connectionChild.js'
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
  // Assigned as soon as the transport exists: it is built with this object's
  // handlers, and calls none of them before it starts.
  transport!: WebSocketServerTransport

  // Connections waiting to be let in under the process settings, and what
  // their clients sent meanwhile.
  private readonly waiting = new Map<string, JSONRPCMessage[]>()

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
  open(clientId: string) {
    this.logger.info(`New WebSocket connection: ${clientId}`)
    const { maxSessions } = this.limits
    if (
      maxSessions !== undefined &&
      this.connections.size + this.waiting.size >= maxSessions
    ) {
      this.transport.disconnect(
        clientId,
        `The gateway already serves ${maxSessions} sessions (maxSessions)`,
        1013,
      )
      return
    }
    const supply = localSupply(this.source, this.children, this.logger)
    if (!supply) {
      this.start(clientId)
      return
    }
    this.waiting.set(clientId, [])
    supply.admit('legacy', undefined, false).then(
      (admission) => {
        const held = this.waiting.get(clientId)
        this.waiting.delete(clientId)
        // The client left while it waited.
        if (!held) {
          supply.abandon(admission)
          return
        }
        this.start(clientId, admission)
        held.forEach((message) => this.fromClient(message, clientId))
      },
      (error: Error) => {
        this.waiting.delete(clientId)
        this.transport.disconnect(clientId, error.message, 1013)
      },
    )
  }

  /**
   * A connection's own child, spawned and recorded under its client; or,
   * when the spawn throws, the client disconnected instead.
   */
  private start(clientId: string, admission?: Admission) {
    let server: StartPeer
    try {
      server = startServer(
        spawn,
        this.source,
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
    )
    this.connections.set(clientId, connection)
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
    const held = this.waiting.get(clientId)
    if (held) {
      held.push(message)
      return
    }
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
    // Waiting to be let in: its admission, once it comes, is given back.
    this.waiting.delete(clientId)
    const connection = this.connections.get(clientId)
    if (!connection) return
    this.connections.delete(clientId)
    connection.end(clientLeft)
    this.transport.disconnect(clientId, reason)
  }
}
