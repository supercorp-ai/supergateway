import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  parseJSONRPCMessage,
  type Transport,
  type JSONRPCMessage,
} from './modernSdk.js'
import type { Logger } from '../types.js'
import type { OwnedChildProcesses } from './ownedChildProcesses.js'
import { LineSplitter } from './lineSplitter.js'
import { holdOutput } from './outputBackpressure.js'
import { spawnCommand, type ChildCommand } from './childCommand.js'
import { startWatch } from './peer.js'
import type { ProcessOptions } from '../config/configTypes.js'

// How long a child sent a notification has, once its input ends, to exit by
// itself before the process owner's shutdown takes over.
const FINISH_GRACE_MS = 5000

const exited = (child: ChildProcessWithoutNullStreams) =>
  child.exitCode !== null || child.signalCode !== null

/** A request-owned pipe whose shutdown also reaps the child's descendants. */
export class OwnedStdioTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  private child?: ChildProcessWithoutNullStreams
  private stop?: () => Promise<void>
  private closed = false

  private readonly starting
  constructor(
    private readonly command: ChildCommand,
    private readonly owner: OwnedChildProcesses,
    private readonly logger: Logger,
    private readonly processes: ProcessOptions = {},
  ) {
    const { processStartTimeout } = processes
    this.starting = startWatch(processStartTimeout, () => {
      this.fail(
        new Error(
          `The server did not answer within ${processStartTimeout} ms of its first request (processStartTimeout)`,
        ),
      )
    })
  }

  async start(): Promise<void> {
    const child = spawnCommand(spawn, this.command, this.owner.spawnOptions)
    this.child = child
    this.stop = this.owner.own(child, this.processes.processStopTimeout)
    this.watch(child)
    child.stderr.on('data', (chunk: Buffer) => {
      this.logger.error('Child stderr:', chunk.toString('utf8'))
    })
    const lines = new LineSplitter()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      lines.push(chunk).forEach((line) => this.deliver(line))
    })
  }

  // Every way the child stops serving ends the transport, the first one
  // reported as its error.
  private fail(error: Error) {
    if (this.closed) return
    this.logger.error('MCP child failed:', error)
    this.onerror?.(error)
    void this.close()
  }

  private watch(child: ChildProcessWithoutNullStreams) {
    const fail = (error: Error) => this.fail(error)
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.on('end', () => fail(new Error('Child stdout closed')))
    child.on('exit', (code, signal) => {
      fail(new Error(`Child exited: code=${code}, signal=${signal}`))
    })
  }

  // One line of the child's stdout, passed on if it is a JSON-RPC message.
  private deliver(line: string) {
    if (!line.trim()) return
    this.starting.answered()
    let message: JSONRPCMessage
    try {
      message = parseJSONRPCMessage(JSON.parse(line))
    } catch {
      this.logger.error('Child non-JSON message:', line)
      return
    }
    this.onmessage?.(message)
  }

  /** Stop reading the child's output until `drained` settles. */
  hold(drained: Promise<void> | undefined): void {
    holdOutput(this.child!.stdout, drained)
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed || !this.child) throw new Error('MCP child is closed')
    this.starting.asked(message)
    await new Promise<void>((resolve, reject) => {
      this.child!.stdin.write(JSON.stringify(message) + '\n', (error) => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  async finish(): Promise<void> {
    const child = this.child
    if (!child || this.closed || exited(child)) return
    // A notification has no reply. Deliver EOF and allow the peer to consume
    // the pipe before the normal bounded process-owner shutdown takes over.
    this.closed = true
    await new Promise<void>((resolve, reject) => {
      const done = (code?: number | null) => {
        clearTimeout(timer)
        child.off('exit', done)
        if (typeof code === 'number' && code !== 0)
          reject(new Error(`Child exited: code=${code}`))
        else resolve()
      }
      const timer = setTimeout(done, FINISH_GRACE_MS)
      child.once('exit', done)
      child.stdin.end()
    })
  }

  async close(): Promise<void> {
    this.starting.answered()
    if (!this.closed) {
      this.closed = true
      this.onclose?.()
    }
    await this.stop?.()
  }
}
