import type { OwnedChildProcesses } from './ownedChildProcesses.js'
import type { ServerHealth } from './serverHealth.js'
import { suppliesOf } from './processSupply.js'
import type { LoginStatus } from './loginDenial.js'
import { remotesOf, type ServerSource } from './serverSource.js'
import { remoteLogin } from './redirects.js'

/**
 * What one server is doing, for `status()`: read from what the gateway
 * already keeps, never by starting or probing anything.
 */
export interface ServerStatus {
  /** Open SSE and WebSocket connections, and stateful sessions. */
  connections: number
  health: {
    /**
     * "healthy" or "unhealthy" by the last health check (`healthCheck:
     * "server"`), or "unhealthy" when its processes keep stopping;
     * "unknown" when nothing has told.
     */
    state: 'unknown' | 'healthy' | 'unhealthy'
    /** When the health check that decided it ran. */
    checkedAt?: string
    error?: string
  }
  processes: {
    /** Server processes running now, busy or idle. */
    running: number
    /** Running with no client: kept for the next (`processSharing`). */
    idle: number
    /** Clients waiting for a process past `maxProcesses`. */
    queued: number
    /** Processes started again after they stopped by themselves. */
    restarts: number
    /** The last one to exit, and how. */
    lastExit?: { code: number | null; signal: string | null; at: string }
  }
  /**
   * Signing in to its remote servers, where configured: by the name its
   * login prompts give (the entry's, or `entry/member` when combined).
   */
  logins?: Record<string, LoginStatus>
}

/** A server's status, from its processes, connections and health check. */
export function serverStatus(
  children: OwnedChildProcesses,
  connections: number,
  health: ServerHealth | undefined,
  source?: ServerSource,
): ServerStatus {
  const pools = suppliesOf(children).map((supply) => supply.pool.snapshot)
  const sum = (key: 'idle' | 'queued' | 'restarts') =>
    pools.reduce((total, pool) => total + pool[key], 0)
  const { lastExit } = children
  return {
    connections,
    health: healthOf(
      health,
      pools.some((pool) => pool.unhealthy),
    ),
    processes: {
      running: children.running,
      idle: sum('idle'),
      queued: sum('queued'),
      restarts: sum('restarts'),
      ...(lastExit && { lastExit }),
    },
    ...loginsField(source),
  }
}

/** Signing in to a source's remote servers, by name: those with `oauth`. */
export function loginsOf(source: ServerSource) {
  return Object.fromEntries(
    remotesOf(source).flatMap((remote) =>
      remote.oauth ? [[remote.oauth.server, remoteLogin(remote)]] : [],
    ),
  ) as Record<string, LoginStatus>
}

// Only a remote server with `oauth` has one: nothing new for anyone else.
function loginsField(source: ServerSource | undefined) {
  const logins = source ? loginsOf(source) : {}
  return Object.keys(logins).length ? { logins } : {}
}

function healthOf(
  health: ServerHealth | undefined,
  keepsStopping: boolean,
): ServerStatus['health'] {
  if (keepsStopping)
    return {
      state: 'unhealthy',
      error: 'the server keeps stopping; not taking clients',
    }
  const latest = health?.latest
  if (!latest) return { state: 'unknown' }
  const checkedAt = new Date(latest.at).toISOString()
  return latest.health.ok
    ? { state: 'healthy', checkedAt }
    : { state: 'unhealthy', checkedAt, error: latest.health.reason }
}
