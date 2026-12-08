import type { Logger } from '../types.js'
import { processPeer, type StartPeer } from './childHandoff.js'
import {
  describeCommand,
  spawnCommand,
  type ChildCommand,
} from './childCommand.js'
import type { OwnedChildProcesses } from './ownedChildProcesses.js'
import { redactUrl } from './urlCredentials.js'
import { describeHeaders } from './headers.js'
import { upstreamPeer, type RemoteServer } from './upstreamPeer.js'
import { toolNamesPeer, type ToolNames } from './toolNames.js'
import { combinedPeer } from './combinedPeer.js'
import type { ProcessOptions } from '../config/configTypes.js'
import { supplyOf, type Admission } from './processSupply.js'
import { timedPeer } from './requestTimeout.js'
import { type Client, type ServerHooks, hookedPeer } from './hooks.js'

/**
 * The MCP server a listening gateway serves: a command it starts for each
 * session, a remote server it opens a session with for each, or several of
 * either combined as one; and, with --toolPrefix or --tools, the tools a
 * client sees of it.
 */
export type ServerSource = (
  | {
      stdioCmd: ChildCommand
      /** How its processes run: only a config file (or the library) sets it. */
      processes?: ProcessOptions
      /** How long, and how many, requests wait for one of its processes. */
      queue?: { maxQueuedRequests?: number; queueTimeout?: number }
      upstream?: undefined
      combined?: undefined
    }
  | { upstream: RemoteServer; stdioCmd?: undefined; combined?: undefined }
  | { combined: CombinedServers; stdioCmd?: undefined; upstream?: undefined }
) & {
  toolNames?: ToolNames
  /** How long a client's request may take: only a config file sets it. */
  requestTimeout?: number
  /** The library's hooks, bound to this server; none from a command line. */
  hooks?: ServerHooks
  /** The client this server is for, as the library's serverProcess chose. */
  client?: Client
  /** The server itself, when this is one client's view of it. */
  base?: ServerSource
}

/** The servers combined on one entry's URL, in the order the config lists them. */
export interface CombinedServers {
  /** The entry's name. */
  name: string
  members: (ServerSource & { name: string })[]
  /** The name clashes already warned about, across the entry's sessions. */
  warned: Set<string>
}

/** The server's lines in a gateway's startup listing. */
export function announceServer(
  logger: Logger,
  source: ServerSource,
  member = '',
) {
  const line = (text: string) => logger.info(`  - ${member}${text}`)
  if (source.combined) {
    const { members } = source.combined
    line(`combines: ${members.map(({ name }) => name).join(', ')}`)
    members.forEach((server) =>
      announceServer(logger, server, `${server.name}: `),
    )
  } else if (source.upstream) {
    line(`${source.upstream.type}: ${redactUrl(source.upstream.url)}`)
    line(`Upstream headers: ${describeHeaders(source.upstream.headers)}`)
  } else line(`stdio: ${describeCommand(source.stdioCmd)}`)
  source.toolNames?.describe().forEach(line)
}

type Spawn = typeof import('child_process').spawn

/**
 * One session's server. `spawn` is the gateway's own, which tests replace per
 * test; a remote server is not spawned at all.
 */
export function startServer(
  spawn: Spawn,
  source: ServerSource,
  children: OwnedChildProcesses,
  logger: Logger,
  label: string,
  /** The client's place under its settings, when it was admitted first. */
  admission?: Admission,
): StartPeer {
  const start = serverPeer(spawn, source, children, logger, label, admission)
  const named = source.toolNames
    ? toolNamesPeer(start, source.toolNames)
    : start
  const timed =
    source.requestTimeout === undefined
      ? named
      : timedPeer(named, source.requestTimeout)
  // Outermost, so the hook sees what the client sees, and a refused request
  // starts no clock.
  const hook = source.hooks?.message
  return hook ? hookedPeer(timed, hook) : timed
}

function serverPeer(
  spawn: Spawn,
  source: ServerSource,
  children: OwnedChildProcesses,
  logger: Logger,
  label: string,
  admission: Admission | undefined,
): StartPeer {
  if (source.combined)
    return combinedPeer(
      source.combined.name,
      // Each is started when the session initializes, not before.
      source.combined.members.map((member) => ({
        name: member.name,
        toolNames: member.toolNames,
        start: () =>
          startServer(
            spawn,
            member,
            children,
            logger,
            `${label} ${member.name}`,
          ),
      })),
      logger,
      source.combined.warned,
    )
  if (source.upstream)
    return upstreamPeer(source.upstream, children, logger, label)
  // Settings that keep, share or limit its processes: from its pool.
  const supply = supplyOf(source, children, logger, source.queue)
  if (supply) return supply.peer(admission)
  const child = spawnCommand(spawn, source.stdioCmd, children.spawnOptions)
  const { processStopTimeout, processStartTimeout } = source.processes ?? {}
  return processPeer(
    child,
    children.own(child, processStopTimeout),
    processStartTimeout,
  )
}

/** The remote servers a source reaches: itself, or its combined members. */
export const remotesOf = (source: ServerSource): RemoteServer[] =>
  source.combined
    ? source.combined.members.flatMap(remotesOf)
    : source.upstream
      ? [source.upstream]
      : []
