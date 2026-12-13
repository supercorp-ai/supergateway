import type { ToolNames } from './toolNames.js'
import type { OwnedChildProcesses } from './ownedChildProcesses.js'
import type { Logger } from '../types.js'
import type { ProcessOptions } from '../config/configTypes.js'
import { TimedModernChild } from './requestTimeout.js'
import {
  type ServerHooks,
  HookedModernChild,
  belongs,
  forClient,
} from './hooks.js'
import {
  admitOrRefuse,
  supplyOf,
  type Admission,
  type ProcessSupply,
} from './processSupply.js'
import type { ChildCommand } from './childCommand.js'
import type { RemoteServer } from './upstreamPeer.js'
import {
  type CombinedModernEntry,
  combinedSpeaksModern,
  CombinedModernChild,
  type ModernMember,
} from './combinedModernChild.js'
import {
  remoteSpeaksModern,
  type ModernChild,
  UpstreamModernChild,
} from './upstreamModernChild.js'
import type { Request, Response } from 'express'
import { OwnedStdioTransport } from './ownedStdioTransport.js'
import {
  headerValue,
  paramHeaders,
  admit,
  rejectWith,
} from './modernAdmission.js'
import {
  RetainedChildren,
  CONTINUATION_TIMEOUT,
  RETAINED_CHILD_LIMIT,
  isContinuationHandle,
} from './retainedChildren.js'
import { PerRequestHTTPServerTransport } from './modernSdk.js'
import { type Reused, ModernRequest } from './modernRequest.js'
import type { ServerSource } from './serverSource.js'
import { remoteFor, remotesOf, signsInEachUser } from './redirects.js'
import { authOf } from './inboundAuth.js'
import { userViews } from './userViews.js'

/** A local server as one request's client gets it. */
type Local = {
  stdioCmd: ChildCommand
  processes?: ProcessOptions
  supply?: ProcessSupply
}

export function createModernHttp(
  args: {
    /** The tools a client sees of the server, if not all as they are. */
    toolNames?: ToolNames
    /** How long a request may take: only a config file sets it. */
    requestTimeout?: number
    /** The library's message hook, bound to this server. */
    hook?: ServerHooks['message']
    children: OwnedChildProcesses
    logger: Logger
    /**
     * Servers combined of which one signs in each user: whether they speak
     * the version is asked as each user.
     */
    eachUser?: boolean
  } & (
    | {
        stdioCmd: ChildCommand
        processes?: ProcessOptions
        /** Its processes' pool, when its settings keep, share or limit them. */
        supply?: ProcessSupply
        /**
         * The server as one request's client gets it (see forClient): its
         * own command and pool.
         */
        local?: (req: Request) => Local
        upstream?: undefined
        combined?: undefined
      }
    | { upstream: RemoteServer; stdioCmd?: undefined; combined?: undefined }
    | {
        combined: CombinedModernEntry
        /**
         * The servers as one request's client gets them, when they may
         * differ per client (see modernRelayFor).
         */
        combinedFor?: (req: Request) => CombinedModernEntry
        stdioCmd?: undefined
        upstream?: undefined
      }
  ),
) {
  const { toolNames, children, logger, requestTimeout, hook } = args
  // A new request's server, with its requests timed if the file says so,
  // and passing the library's hook, outermost, if it has one.
  const timed = (child: ModernChild): ModernChild => {
    const clocked =
      requestTimeout === undefined
        ? child
        : new TimedModernChild(child, requestTimeout)
    return hook ? new HookedModernChild(clocked, hook) : clocked
  }
  // A local server as a request's client gets it: its command, settings and
  // pool, which the library's serverProcess hook may choose per client.
  const localFor = (req: Request): Local | undefined =>
    args.stdioCmd === undefined
      ? undefined
      : (args.local?.(req) ?? {
          stdioCmd: args.stdioCmd,
          processes: args.processes,
          supply: args.supply,
        })
  // The remote server as a request's user reaches it: itself, unless it
  // signs in each user.
  const upstreamFor = (req: Request) =>
    remoteFor(args.upstream!, authOf(req)?.principal)
  // A local server is sent whatever its client sends. A remote one, or
  // several combined, are asked first whether they speak the version at
  // all: as each user, where a server signs in each, as it answers each
  // with their own grant.
  // Kept with each user's views where it is asked as each, and goes with
  // them (see UserViews).
  const asked = {}
  let askedAll: (() => Promise<boolean>) | undefined
  const speaks = (req: Request) => {
    if (args.stdioCmd !== undefined) return true
    const ask = () =>
      args.upstream
        ? remoteSpeaksModern(upstreamFor(req), logger)
        : combinedSpeaksModern(
            args.eachUser ? args.combinedFor!(req) : args.combined,
            logger,
          )
    const user = authOf(req)?.principal
    // Asked as the user, where it answers each with their own grant.
    const eachUser = args.upstream
      ? upstreamFor(req) !== args.upstream
      : args.eachUser && user !== undefined && user.type !== 'service'
    return (
      eachUser
        ? userViews().of(user!.id, asked, () => ({ ask: ask() })).ask
        : (askedAll ??= ask())
    )()
  }
  // The server one request is for: a process started for it, the remote
  // server, or the servers combined, told what the client's request declared.
  const childFor = (
    req: Request,
    local: Local | undefined,
    admitted?: Admission,
  ): ModernChild => {
    if (local)
      return admitted
        ? local.supply!.modernChild(admitted)
        : localTransport(local.stdioCmd, children, logger, local.processes)
    const declared = {
      version: headerValue(req)('mcp-protocol-version'),
      params: paramHeaders(req),
    }
    return args.combined
      ? new CombinedModernChild(
          args.combinedFor?.(req) ?? args.combined,
          declared,
          logger,
        )
      : new UpstreamModernChild(upstreamFor(req), declared, logger)
  }
  const active = new Set<() => Promise<void>>()
  const retained = new RetainedChildren({
    idleMs: CONTINUATION_TIMEOUT,
    limit: RETAINED_CHILD_LIMIT,
    logger,
  })
  return {
    async close() {
      const closing = retained.close()
      await Promise.all([...active].map((stop) => stop()))
      await closing
    },
    async handle(req: Request, res: Response): Promise<boolean> {
      const value = headerValue(req)
      const route = await admit(req, res, value, () => speaks(req))
      if (typeof route === 'boolean') return route
      const transport = new PerRequestHTTPServerTransport({
        classification: route.classification,
      })
      const continuation =
        route.messageKind === 'request'
          ? route.message.params!.requestState
          : undefined
      let reused: Reused
      if (isContinuationHandle(continuation)) {
        const client = whileConnected(res)
        // Only a client of the key whose request left it may continue it.
        reused = await retained.take(continuation, client.signal, (child) =>
          belongs(child, req),
        )
        client.done()
        if (!reused) {
          await transport.close()
          if (!res.destroyed)
            rejectWith(req, res, 400, {
              code: INVALID_PARAMS,
              message: 'Continuation expired or backend unavailable',
            })
          return true
        }
      }
      // A new request's process, under its settings: refused with a 503
      // when every one is busy past the wait.
      let admitted: Admission | undefined
      const local = localFor(req)
      const supply = local?.supply
      if (!reused && supply) {
        const client = whileConnected(res)
        admitted = await admitOrRefuse(supply, 'modern', res, client.signal)
        client.done()
        if (!admitted) {
          await transport.close()
          return true
        }
      }
      return new ModernRequest({
        req,
        res,
        route,
        value,
        transport,
        reused,
        child: reused?.child ?? timed(childFor(req, local, admitted)),
        retained,
        active,
        children,
        toolNames,
        logger,
      }).serve()
    },
  }
}

/**
 * The 2026-07-28 relay for a gateway's server, if it can have one: a local
 * server is started for each request, a remote Streamable HTTP server is
 * sent each, and servers combined are sent what is theirs. A remote SSE
 * server has no such requests; a client asking it for 2026-07-28 is told it
 * is not spoken, and falls back by itself.
 */
export function modernRelayFor(
  source: ServerSource,
  children: OwnedChildProcesses,
  logger: Logger,
) {
  const { toolNames, requestTimeout } = source
  const hook = source.hooks?.message
  const common = { toolNames, requestTimeout, hook, children, logger }
  // "Given", not "non-empty": the library entry points take an empty
  // command, which fails when it is started, as it always has.
  if (source.stdioCmd !== undefined)
    return createModernHttp({
      stdioCmd: source.stdioCmd,
      processes: source.processes,
      supply: supplyOf(source, children, logger, source.queue),
      // The library's serverProcess hook, and `jwt`, choose per client (see
      // forClient); for a request neither sets apart, this is the server
      // itself.
      local: (req: Request) => {
        const own = forClient(source, req)
        return {
          stdioCmd: own.stdioCmd!,
          processes: own.processes,
          supply: supplyOf(own as typeof source, children, logger, own.queue),
        }
      },
      ...common,
    })
  if (source.combined) {
    const entryOf = (
      combined: NonNullable<ServerSource['combined']>,
      tables: CombinedModernEntry['tables'],
    ): CombinedModernEntry => ({
      name: combined.name,
      members: combined.members.map((member) =>
        modernMember(member, children, logger),
      ),
      tables,
      warned: combined.warned,
    })
    const entry = entryOf(source.combined, new Map())
    const eachUser = remotesOf(source).some(signsInEachUser)
    const perClient = source.hooks?.serverProcess || eachUser
    // A server whose processes are kept or shared is, with `jwt`, kept to
    // each user (see forClient).
    const pooled = source.combined.members.some(
      (member) =>
        ((member as { processes?: ProcessOptions }).processes?.processSharing ??
          'none') !== 'none',
    )
    return createModernHttp({
      combined: entry,
      // Only the library's serverProcess hook, a server that signs in each
      // user, or `jwt` with kept or shared processes, makes them differ per
      // client: each client's servers start with its env, or send its
      // user's grant, or are its user's own, and its tools are found from
      // its own servers' lists, which may differ.
      ...((perClient || pooled) && {
        combinedFor: (req: Request) => {
          const own = forClient(source, req)
          // Pooled, for a request no user sets apart: the shared entry.
          return perClient || own !== source
            ? entryOf(own.combined!, new Map())
            : entry
        },
      }),
      eachUser,
      ...common,
    })
  }
  // Neither a command nor several servers: a remote one.
  const upstream = source.upstream!
  return upstream.type === 'streamableHttp'
    ? createModernHttp({ upstream, ...common })
    : undefined
}

// A local server's process for one request. Its settings are passed only
// when it has some, so without them it is started exactly as before.
const localTransport = (
  command: ChildCommand,
  children: OwnedChildProcesses,
  logger: Logger,
  processes: ProcessOptions | undefined,
) =>
  processes
    ? new OwnedStdioTransport(command, children, logger, processes)
    : new OwnedStdioTransport(command, children, logger)

// One of the servers combined, as a 2026-07-28 request reaches it.
const modernMember = (
  member: ServerSource & { name: string },
  children: OwnedChildProcesses,
  logger: Logger,
): ModernMember => {
  const { name, toolNames, stdioCmd, upstream } = member
  if (stdioCmd !== undefined)
    return {
      name,
      toolNames,
      child: () => {
        // A combined server's processes are let in as each starts.
        const supply = supplyOf(member, children, logger, member.queue)
        return supply
          ? supply.modernChild()
          : localTransport(stdioCmd, children, logger, member.processes)
      },
    }
  // The loader combines servers one level deep, so it is a remote one.
  return upstream!.type === 'streamableHttp'
    ? {
        name,
        toolNames,
        child: (request) => new UpstreamModernChild(upstream!, request, logger),
      }
    : { name, toolNames }
}

// A signal that aborts if the client goes away, until `done`.
const whileConnected = (res: Response) => {
  const waiting = new AbortController()
  const cancelled = () => waiting.abort()
  res.once('close', cancelled)
  if (res.destroyed) waiting.abort()
  return {
    signal: waiting.signal,
    done: () => res.off('close', cancelled),
  }
}
const INVALID_PARAMS = -32602
