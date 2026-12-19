import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import type { ProcessOptions } from '../config/configTypes.js'
import type { ChildOwner } from './peer.js'
import { startWatch } from './peer.js'
import { LineSplitter } from './lineSplitter.js'
import { holdOutput } from './outputBackpressure.js'
import { spawnCommand, type ChildCommand } from './childCommand.js'
import type { OwnedChildProcesses } from './ownedChildProcesses.js'
import type { PoolProcess } from './processPool.js'
import { parseMessage } from './exactNumbers.js'
import { initializeWatch } from './slowInitialize.js'

/**
 * A server process that can outlive one client: what it says goes to its
 * current owner, which a pool changes as the process is leased, shared or
 * kept idle. Its output is read once, however many owners it has; a
 * process started for one client (processPeer) reads it for that one.
 */
export class ServerProcess implements PoolProcess {
  readonly child: ChildProcessWithoutNullStreams
  private readonly stopIt: () => Promise<void>
  private readonly exits: (() => void)[] = []
  private readonly starting
  private readonly initializing
  owner: ChildOwner

  constructor(
    command: ChildCommand,
    children: OwnedChildProcesses,
    processes: ProcessOptions,
    owner: ChildOwner,
    /** Told how long it took to answer initialize, if too long. */
    slow?: (ms: number) => void,
  ) {
    this.owner = owner
    this.initializing = initializeWatch(slow)
    const child = spawnCommand(spawn, command, children.spawnOptions)
    this.child = child
    this.stopIt = children.own(child)
    const { processStartTimeout } = processes
    this.starting = startWatch(processStartTimeout, () => {
      this.owner.failure(
        'process',
        new Error(
          `The server did not answer within ${processStartTimeout} ms of its first request (processStartTimeout)`,
        ),
      )
      void this.stop()
    })
    child.on('error', (err) => this.owner.failure('process', err))
    child.stdin.on('error', (err) => this.owner.failure('stdin', err))
    child.once('exit', (code, signal) => {
      this.starting.answered()
      this.owner.exit(code, signal)
      this.exits.forEach((listener) => listener())
    })
    const decoder = new StringDecoder('utf8')
    const lines = new LineSplitter()
    child.stdout.on('data', (chunk: Buffer) => {
      lines.push(decoder.write(chunk)).forEach((line) => {
        if (!line.trim()) return
        this.starting.answered()
        let message: unknown
        try {
          message = parseMessage(line)
        } catch {
          this.owner.nonJson(line)
          return
        }
        this.initializing.answered(message)
        this.owner.message(message, line)
      })
      holdOutput(child.stdout, this.owner.output())
    })
    child.stderr.on('data', (chunk: Buffer) =>
      this.owner.stderr(chunk.toString('utf8')),
    )
  }

  get gone() {
    return this.child.exitCode !== null || this.child.signalCode !== null
  }

  onExit(listener: () => void) {
    this.exits.push(listener)
  }

  /** Writes a message; resolves once it is in the pipe. */
  /** A message of either protocol era, written as one line. */
  write(message: object): Promise<void> {
    this.starting.asked(message)
    this.initializing.asked(message)
    return new Promise((resolve, reject) => {
      this.child.stdin.write(JSON.stringify(message) + '\n', (error) =>
        error ? reject(error) : resolve(),
      )
    })
  }

  /** Stop reading its output until `drained` settles. */
  hold(drained: Promise<void> | undefined) {
    holdOutput(this.child.stdout, drained)
  }

  stop() {
    return this.stopIt()
  }
}
