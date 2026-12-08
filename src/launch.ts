import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import type { Logger } from './types.js'
import { type Cli, type InputTransport, inputTransportOf } from './cli.js'
import {
  type Checked,
  type Invocation,
  type KeyedServer,
  type Sources,
  announceStart,
  checkRun,
  connectsUsers,
  keyedServers,
} from './invocation.js'
import { mountOf } from './serverOptions.js'
import {
  type Describe,
  type Mount,
  listenAlone,
  serveMounts,
} from './lib/serve.js'
import { reportedServers } from './reportedServers.js'
import { onStdio } from './stdioOutput.js'
import type { BridgeLifecycle } from './lib/stdioBridge.js'
import { corsOrigin } from './lib/corsOrigin.js'
import { type ServerHooks, hookedMount } from './lib/hooks.js'
import { insecureResource } from './lib/inboundAuth.js'
import { OwnedChildProcesses } from './lib/ownedChildProcesses.js'
import { type ServerStatus, serverStatus } from './lib/serverStatus.js'
import type { LoginStatus } from './lib/loginDenial.js'
import {
  browserWarning,
  unauthenticatedWarning,
} from './lib/unauthenticatedWarning.js'

/**
 * How a gateway starts, for the command line and the library alike: from a
 * resolved run to its servers listening and bridging. What differs between
 * the two is only what the process does, which each passes as a `Host`.
 *
 * The order of what happens here is the command line's, statement for
 * statement: its log lines, where its shutdown is registered and when stdin
 * is drained are all visible to whoever runs it.
 */
export interface Host {
  /** A problem found while starting: logged and exited, or thrown. */
  fail(logger: Logger, message: string): never
  /**
   * What a shutdown has to stop, given as soon as the gateway has something
   * to stop, and whether stdin is the gateway's to drain. The command line
   * registers its signals here; the library stops through `close()`.
   */
  registerShutdown(
    cleanup: (() => Promise<void>) | undefined,
    drainStdin: boolean,
  ): void
  /**
   * The server on stdio stopped serving, with the code the command line
   * exits with. `server` names it when it is served beside others.
   */
  bridgeExited(code: number, server: string | undefined): void
  /** The library's hooks for a server, bound to its name; none for the CLI. */
  hooksFor?(server: string): ServerHooks
}

/** A run, checked, with its loggers and each server's keys. */
export type Prepared = {
  run: Invocation
  argv: Cli
  several: boolean
  checked: Checked
  servers: KeyedServer[]
  logger: Logger
  /** Where the warnings go that are given even with logging off. */
  warn: Logger['error']
}

/**
 * The run's notes logged, its checks passed, and the start announced, as the
 * command line has always done it.
 */
export function prepare(
  run: Invocation,
  argv: Cli,
  sources: Sources,
  loggers: {
    logger: Logger
    loggerFor: (server: string) => Logger
    warn: Logger['error']
  },
  host: Host,
): Prepared {
  const { logger, loggerFor, warn } = loggers
  for (const note of run.notes) logger.info(note)
  const checked = checkRun(run, argv, sources)
  if ('error' in checked)
    host.fail(
      checked.server === undefined ? logger : loggerFor(checked.server),
      checked.error,
    )
  const servers = keyedServers(run, argv, logger, loggerFor, checked)
  announceStart(logger, run, argv, checked.host, checked.pid)
  const several = 'servers' in run
  return { run, argv, several, checked, servers, logger, warn }
}

/** A gateway started: what it listens on, and how it stops. */
export type Launched = {
  /** The listener, if any server listens. */
  listener?: Server
  /** Where it bound, once it has; none when nothing listens. */
  listening?: Promise<AddressInfo>
  /** The server on stdio, if one is. */
  bridged?: KeyedServer
  /**
   * Stops the servers that listen, for the library. A server on stdio is
   * stopped by `stopBridge`, which ends everything its registered cleanup
   * would: run both, and an upstream session is ended twice. The CLI stops
   * through what it gave `registerShutdown`, which is unchanged.
   */
  shutdown: () => Promise<void>
  /** Stops the server on stdio in place, for the library. */
  stopBridge: () => Promise<void>
  /** What a server is doing now, by the mount or bridge serving it. */
  status: (server: KeyedServer) => ServerStatus
}

/** Starts the servers of a prepared run. */
export async function launch(
  { run, argv, several, checked, servers, logger, warn }: Prepared,
  host: Host,
): Promise<Launched> {
  const { input } = checked
  const bridged = servers.find((server) => isOnStdio(server))
  // The listening servers without a key or `jwt`. Their warning goes out
  // even when regular logs are off: it is the one line nobody should miss.
  const open = servers.filter(
    (server) =>
      !isOnStdio(server) && server.apiKeys.length === 0 && !server.jwt,
  )
  // As is the one for tokens sent where anyone on the way can read them,
  // which names the server by its URL.
  servers
    .map((server) => server.jwt && insecureResource(server.jwt))
    .forEach((insecure) => insecure && warn(insecure))
  const names = (list: KeyedServer[]) =>
    several ? list.map((server) => server.name) : undefined
  const warnUnauthenticated =
    open.length === 0
      ? undefined
      : (bound: AddressInfo) => warn(unauthenticatedWarning(bound, names(open)))
  // The WebSocket servers any web page can use: no key, and no --cors.
  const browsable = open.filter(
    (server) =>
      server.argv.outputTransport === 'ws' &&
      !corsOrigin({ argv: server.argv }),
  )
  const warnBrowsers =
    browsable.length === 0
      ? undefined
      : () => warn(browserWarning(names(browsable)))
  // What the JSON `listening` line says: where, and each server as
  // `startSupergateway` reports it.
  const describe: Describe = (port) => ({
    port,
    ...(checked.host !== undefined && { host: checked.host }),
    servers: reportedServers(servers, checked.host, port),
  })
  const listenerOptions = {
    port: argv.port,
    host: checked.host,
    warnUnauthenticated,
    warnBrowsers,
  }
  // The connect page, where users sign in to a server that signs in each:
  // made, and its code loaded, only when one does.
  const connect = servers.some(connectsUsers)
    ? new (await import('./lib/connectPage.js')).ConnectPage(logger)
    : undefined

  // A mount whose requests pass the library's request hook, if it has one.
  const hooked = (server: KeyedServer, mount: Mount) => {
    const hooks = host.hooksFor?.(server.name)
    return hooks?.request || hooks?.serverProcess
      ? hookedMount(mount, hooks, server.argv.healthEndpoint as string[])
      : mount
  }
  let stopBridge: (() => Promise<void>) | undefined
  // A bridge's own server processes: a combined one's; none for a remote.
  let bridgeChildren = new OwnedChildProcesses(logger)
  // A bridge's sign-in to its remote servers, where configured.
  let bridgeLogins: (() => Record<string, LoginStatus>) | undefined
  const mounted = new Map<KeyedServer, Mount>()
  const launched = {
    bridged,
    stopBridge: async () => stopBridge?.(),
    // A server on stdio has one client, the process's own, while it runs.
    status: (server: KeyedServer) =>
      mounted.get(server)?.status() ?? {
        ...serverStatus(bridgeChildren, 1, undefined),
        ...(bridgeLogins && { logins: bridgeLogins() }),
      },
  }
  const bridgeLifecycle = (
    register: BridgeLifecycle['register'],
    // Named for bridgeExited only when beside other servers.
    server: string | undefined,
    name: string,
  ): BridgeLifecycle => ({
    register,
    exit: (code) => host.bridgeExited(code, server),
    stopWith: (stop) => {
      stopBridge = stop
    },
    owns: (children) => {
      bridgeChildren = children
    },
    signsIn: (logins) => {
      bridgeLogins = logins
    },
    message: host.hooksFor?.(name).message,
    login: host.hooksFor?.(name).login,
  })

  if (!several) {
    const [server] = servers
    if (argv.outputTransport !== 'stdio') {
      // A server alone on the port, as its own gateway function serves it.
      const mount = hooked(
        server,
        mountOf(argv, logger, {
          host: checked.host,
          apiKeys: server.apiKeys,
          jwt: server.jwt,
          port: argv.port,
          hooks: host.hooksFor?.(server.name),
          connect,
        }),
      )
      mounted.set(server, mount)
      // The connect page's sign-ins end with the server.
      const close = connect
        ? async () => {
            connect.close()
            await mount.close()
          }
        : mount.close
      host.registerShutdown(close, true)
      let listener!: Server
      const listening = new Promise<AddressInfo>((resolve) => {
        listener = listenAlone(
          mount,
          listenerOptions,
          logger,
          resolve,
          describe,
          connect?.handle,
        )
      })
      return { ...launched, listener, listening, shutdown: close }
    }
    if (input === 'stdio' && !argv.combined)
      host.fail(logger, `Error: ${input}→${argv.outputTransport} not supported`)
    // A remote server bridged to stdio, or servers combined on it.
    await onStdio(
      input,
      argv,
      logger,
      bridgeLifecycle(
        (registered) => host.registerShutdown(registered, false),
        undefined,
        server.name,
      ),
    )
    // Nothing listens: the bridge is all there is, and stopBridge stops it.
    return { ...launched, shutdown: async () => {} }
  }

  // Several servers, each mounted at its path, on one port, and at most one
  // on stdio beside them (the loader allows no more).
  const mounts: Mount[] = servers
    .filter((server) => server !== bridged)
    .map((server) => {
      server.logger.info(`  - path: ${server.path}`)
      server.logger.info(`  - outputTransport: ${server.argv.outputTransport}`)
      const mount = hooked(
        server,
        mountOf(server.argv, server.logger, {
          host: checked.host,
          apiKeys: server.apiKeys,
          jwt: server.jwt,
          path: server.path,
          hooks: host.hooksFor?.(server.name),
          connect,
        }),
      )
      mounted.set(server, mount)
      return mount
    })
  let closeStdio: (() => Promise<void>) | undefined
  const closeMounts = async () => {
    connect?.close()
    await Promise.all(mounts.map((mount) => mount.close()))
  }
  host.registerShutdown(async () => {
    await Promise.all([closeMounts(), closeStdio?.()])
  }, !bridged)
  let listener!: Server
  const listening = new Promise<AddressInfo>((resolve) => {
    listener = serveMounts({
      ...listenerOptions,
      logger,
      mounts,
      healthEndpoints: (run as { healthEndpoints: string[] }).healthEndpoints,
      pages: connect?.handle,
      onListening: resolve,
      describe,
    })
  })
  if (bridged) {
    // The entry on stdio beside the others. The process is its client's,
    // which started it: when the bridge stops, the others stop too.
    bridged.logger.info('  - outputTransport: stdio')
    // The loader gives an entry on stdio a remote server or several combined.
    const own = inputTransportOf(bridged.argv) as { input: InputTransport }
    await onStdio(
      own.input,
      bridged.argv,
      bridged.logger,
      bridgeLifecycle(
        (registered) => {
          closeStdio = registered
        },
        bridged.name,
        bridged.name,
      ),
    )
  }
  return { ...launched, listener, listening, shutdown: closeMounts }
}

export const isOnStdio = (server: { argv: Cli }) =>
  server.argv.outputTransport === 'stdio'
