import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import type { ChildProcessWithoutNullStreams } from 'child_process'
import { StringDecoder } from 'node:string_decoder'
import { LineSplitter } from './lineSplitter.js'
import { holdOutput } from './outputBackpressure.js'
import { parseMessage } from './exactNumbers.js'
import { initializeWatch } from './slowInitialize.js'

/** Where one child's output goes. A handoff moves a child to a new owner. */
export interface ChildOwner {
  /** A line of the child's stdout that parsed as JSON, and the line itself. */
  message(message: any, line: string): void
  nonJson(line: string): void
  stderr(text: string): void
  failure(kind: 'process' | 'stdin' | 'upstream', err: Error): void
  exit(code: number | null, signal: NodeJS.Signals | null): void
  /** What the child's stdout waits for before it is read again, if anything. */
  output(): Promise<void> | undefined
}

/**
 * A session's MCP server, as a link drives it. A child process is one (see
 * processPeer); what the link needs from it is only this.
 */
export interface Peer {
  write(message: JSONRPCMessage): void
  /** No more input: a process finishes what it has, and exits. */
  end(): void
  /** Stops it, and resolves once it is gone. */
  stop(): Promise<void>
  /** Whether it has already ended by itself. */
  readonly gone: boolean
}

/** Starts a peer that delivers everything it says to `owner`. */
export type StartPeer = (owner: ChildOwner) => Peer

/**
 * A child process as a peer: its stdout read as JSON lines, its stderr,
 * failures and exit reported, and its stdout not read while `owner.output()`
 * says to wait.
 */
export const processPeer =
  (
    child: ChildProcessWithoutNullStreams,
    stop: () => Promise<void>,
    startTimeoutMs?: number,
    /** Told how long the process took to answer initialize, if too long. */
    slow?: (ms: number) => void,
  ): StartPeer =>
  (owner) => {
    const initializing = initializeWatch(slow)
    const starting = startWatch(startTimeoutMs, () => {
      owner.failure(
        'process',
        new Error(
          `The server did not answer within ${startTimeoutMs} ms of its first request (processStartTimeout)`,
        ),
      )
      void stop()
    })
    child.on('error', (err) => owner.failure('process', err))
    child.stdin.on('error', (err) => owner.failure('stdin', err))
    child.on('exit', (code, signal) => owner.exit(code, signal))
    const decoder = new StringDecoder('utf8')
    const lines = new LineSplitter()
    child.stdout.on('data', (chunk: Buffer) => {
      lines.push(decoder.write(chunk)).forEach((line) => {
        if (!line.trim()) return
        starting.answered()
        try {
          const message = parseMessage(line)
          initializing.answered(message)
          owner.message(message, line)
        } catch {
          owner.nonJson(line)
        }
      })
      holdOutput(child.stdout, owner.output())
    })
    child.stderr.on('data', (chunk: Buffer) =>
      owner.stderr(chunk.toString('utf8')),
    )
    child.once('exit', () => starting.answered())
    return {
      write: (message) => {
        starting.asked(message)
        initializing.asked(message)
        child.stdin.write(JSON.stringify(message) + '\n')
      },
      end: () => child.stdin.end(),
      stop,
      get gone() {
        return child.exitCode !== null || child.signalCode !== null
      },
    }
  }

/**
 * `processStartTimeout`: from the first request written to a server until it
 * says anything. A server kept ready says nothing until asked, so the clock
 * starts with the first request, not at spawn. Without a timeout, nothing.
 */
export function startWatch(timeoutMs: number | undefined, late: () => void) {
  let timer: NodeJS.Timeout | undefined
  let done = timeoutMs === undefined
  return {
    // A message of either protocol era: only its shape is read.
    asked(message: object) {
      if (done || timer || !('id' in message && 'method' in message)) return
      timer = setTimeout(() => {
        done = true
        late()
      }, timeoutMs)
    },
    answered() {
      done = true
      clearTimeout(timer)
    },
  }
}
