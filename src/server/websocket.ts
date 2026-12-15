import { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { v4 as uuidv4 } from 'uuid'
import { WebSocket, WebSocketServer, type VerifyClientCallbackAsync } from 'ws'
import type { IncomingMessage } from 'http'
import type { Duplex } from 'node:stream'
import { parseMessage } from '../lib/exactNumbers.js'

// Node's default for a writable stream, and the point where an HTTP response
// reports that it needs to drain.
const HIGH_WATER_MARK = 16 * 1024

/**
 * The WebSocket endpoint: one entry per connected client, messages passed
 * through unchanged and addressed by client.
 *
 * It used to be a single SDK transport shared by every client of one child. It
 * told clients apart by rewriting each request id to `<clientId>:<id>` and
 * broadcast everything else, so one client received another's log and
 * progress notifications, and could be asked to answer another's sampling
 * request. The gateway now gives each connection its own child (as SSE does
 * since #221), and nothing here needs to know which request came from whom.
 */
export class WebSocketServerTransport {
  private readonly wss: WebSocketServer
  private readonly clients = new Map<string, WebSocket>()

  constructor(
    {
      path,
      verifyClient,
    }: {
      path: string
      // Refuses an upgrade before it is a connection: a refused client never
      // reaches `onconnection`, and no child is spawned for it.
      verifyClient: VerifyClientCallbackAsync
    },
    private readonly handlers: {
      onconnection: (clientId: string, request: IncomingMessage) => void
      onmessage: (message: JSONRPCMessage, clientId: string) => void
      ondisconnection: (clientId: string) => void
      onerror: (err: Error) => void
    },
  ) {
    // Not bound to an HTTP server: several WebSocket paths can share one
    // port, and `ws` refuses, with 400, every upgrade for a path that isn't
    // its own, so each server's upgrades are handed to it (handleUpgrade).
    this.wss = new WebSocketServer({ path, noServer: true, verifyClient })
  }

  /**
   * Takes an HTTP upgrade request: checks it as `ws` always has (the path
   * included, and `verifyClient`), then opens the connection or refuses it.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) =>
      this.wss.emit('connection', ws, req),
    )
  }

  start(): void {
    this.wss.on('connection', (ws: WebSocket, request: IncomingMessage) => {
      const clientId = uuidv4()
      this.clients.set(clientId, ws)
      this.handlers.onconnection(clientId, request)

      ws.on('message', (data: Buffer) => {
        try {
          const message = parseMessage(data.toString()) as JSONRPCMessage
          this.handlers.onmessage(message, clientId)
        } catch (err) {
          this.handlers.onerror(new Error(`Failed to parse message: ${err}`))
        }
      })

      ws.on('close', () => {
        this.clients.delete(clientId)
        this.handlers.ondisconnection(clientId)
      })

      ws.on('error', (err: Error) => {
        this.handlers.onerror(err)
      })
    })
  }

  /**
   * Send to one client. A client that is gone, or closing, is skipped: its
   * `close` event removes it and reports the disconnection.
   *
   * Returns a promise that settles once this message has left the gateway
   * when the client is behind by more than a stream's default buffer, so the
   * caller can stop reading the child until then; undefined otherwise.
   */
  send(message: JSONRPCMessage, clientId: string): Promise<void> | undefined {
    const ws = this.clients.get(clientId)
    if (ws?.readyState !== WebSocket.OPEN) return
    let flushed!: () => void
    const sent = new Promise<void>((resolve) => (flushed = resolve))
    // Called once the frame is written out, or with an error if the socket
    // goes first.
    ws.send(JSON.stringify(message), () => flushed())
    if (ws.bufferedAmount > HIGH_WATER_MARK) return sent
  }

  /** End one client's connection, e.g. when its child exits. */
  /**
   * Closes a client's socket. 1011 (the default): the server hit a condition
   * that stopped it fulfilling the request. 1013: try again later.
   */
  disconnect(clientId: string, reason: string, code = 1011): void {
    this.clients.get(clientId)?.close(code, reason)
  }

  async close(): Promise<void> {
    return new Promise((resolve) => {
      this.wss.close(() => {
        this.clients.clear()
        resolve()
      })
    })
  }
}
