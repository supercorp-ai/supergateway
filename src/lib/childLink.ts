import type { Peer, StartPeer, ChildOwner } from './peer.js'
import { SLOW_INITIALIZE_MS } from './slowInitialize.js'
import {
  type JSONRPCMessage,
  type InitializeRequest,
  isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js'

/**
 * Whether a client's message is an initialize request with an id, the
 * handshake a child answers; `isInitializeRequest` also accepts one without.
 */
export const isHandshake = (
  message: JSONRPCMessage,
): message is JSONRPCMessage & InitializeRequest & { id: string | number } =>
  isInitializeRequest(message) && 'id' in message

// Whether a message from the child is its response to the request with this
// id.
export const isResponseTo = (message: any, id: string | number | undefined) =>
  !('method' in message) && 'id' in message && message.id === id

/** What a link reports about its server, beyond its messages. */
export interface LinkWatch {
  /** The server took `ms`, more than SLOW_INITIALIZE_MS, to answer initialize. */
  slowInitialize?: (ms: number) => void
  /** The clock; Date.now unless a test sets it. */
  now?: () => number
}

/**
 * One server, delivered to whichever owner holds it.
 *
 * It also remembers the initialize request the server received and whether
 * the server has answered it, which is what decides whether a server abandoned
 * by its client can be handed to the next one (GW-035).
 */
export class ChildLink {
  initialize?: { id: string | number; params: unknown }
  answered = false
  // When the initialize was written, to tell a slow server's owner (#433).
  private initializeSent = 0
  private readonly now: () => number
  readonly peer: Peer
  readonly stop: () => Promise<void>

  constructor(
    start: StartPeer,
    public owner: ChildOwner,
    private readonly watch: LinkWatch = {},
  ) {
    this.now = watch.now ?? (() => Date.now())
    this.peer = start({
      message: (message, line) => {
        if (!this.answered && isResponseTo(message, this.initialize?.id)) {
          this.answered = true
          const took = this.now() - this.initializeSent
          if (took > SLOW_INITIALIZE_MS) this.watch.slowInitialize?.(took)
        }
        this.owner.message(message, line)
      },
      nonJson: (line) => this.owner.nonJson(line),
      stderr: (text) => this.owner.stderr(text),
      failure: (kind, err) => this.owner.failure(kind, err),
      exit: (code, signal) => this.owner.exit(code, signal),
      output: () => this.owner.output(),
    })
    this.stop = () => this.peer.stop()
  }

  /** Whether the server is still running and has not answered its initialize. */
  get initializing(): boolean {
    return this.initialize !== undefined && !this.answered && !this.peer.gone
  }

  write(message: JSONRPCMessage) {
    // Only the first initialize is the handshake the child is answering.
    if (!this.initialize && isHandshake(message)) {
      this.initialize = { id: message.id, params: message.params }
      this.initializeSent = this.now()
    }
    this.peer.write(message)
  }
}
