import type { OAuthBlock } from './oauthSettings.js'
import type { JwtSettings } from './jwtSettings.js'
import type { HealthCheck } from '../lib/serverHealth.js'

/** What a `--config` file is once read: see configFile.ts for the rules. */

export type Transport = 'stdio' | 'sse' | 'ws' | 'streamableHttp'

/**
 * Who may use a server process, and when: every client its own (`none`, 4.x),
 * one client at a time with the process kept warm for the next
 * (`sequential`), or every client at once (`all`). `apiKey` is reserved.
 */
export type ProcessSharing = 'none' | 'sequential' | 'all'

/**
 * How a local server's processes are run. On an entry, a combined server, or
 * at the top level as a default. Durations in milliseconds, memory in MB.
 */
export interface ProcessOptions {
  processSharing?: ProcessSharing
  maxProcesses?: number
  minProcesses?: number
  processIdleTimeout?: number
  processMaxRequests?: number
  processMaxAge?: number
  processMaxMemory?: number
  processRestart?: 'onFailure' | 'never'
  processStartTimeout?: number
  processStopTimeout?: number
}

/**
 * Settings only a config file (or the library) gives: there is no flag for
 * them yet. New flags wait for the plan of the whole command line.
 */
export type FileOnlySetting =
  | keyof ProcessOptions
  | 'maxSessions'
  | 'maxQueuedRequests'
  | 'queueTimeout'
  | 'requestTimeout'
  | 'jwt'

/** Settings for the URL an entry is served at; any of them may be top-level. */
export interface EndpointOptions extends ProcessOptions {
  outputTransport?: Transport
  baseUrl?: string
  ssePath?: string
  messagePath?: string
  streamableHttpPath?: string
  cors?: boolean | string[]
  healthEndpoint?: string[]
  healthCheck?: HealthCheck
  toolPrefix?: string
  tools?: string[]
  /** A tool's new name, by the server's own name. Only in a config file. */
  toolNames?: Record<string, string>
  headers?: Record<string, string>
  oauth2Bearer?: string
  apiKey?: string[]
  apiKeyFile?: string
  /** The access tokens clients may present instead of a key. */
  jwt?: JwtSettings
  stateful?: boolean
  sessionTimeout?: number
  protocolVersion?: string
  /** The most live sessions (SSE, WS, stateful HTTP) of the entry. */
  maxSessions?: number
  /** The most requests waiting for a process, past `maxProcesses`. */
  maxQueuedRequests?: number
  /** How long a request may wait for a process, in milliseconds. */
  queueTimeout?: number
  /** How long a client's request may take before it is cancelled. */
  requestTimeout?: number
}

/** What to run, or where to connect. */
export type ServerSource =
  | { kind: 'command'; command: string; args: string[] }
  | { kind: 'stdio'; stdio: string }
  | { kind: 'url'; url: string; type: 'sse' | 'streamableHttp' }

export interface InnerServer extends ProcessOptions {
  name: string
  source: ServerSource
  env?: Record<string, string>
  cwd?: string
  headers?: Record<string, string>
  oauth2Bearer?: string
  /** A combined server's own tool settings; an entry's are its options. */
  toolPrefix?: string
  tools?: string[]
  toolNames?: Record<string, string>
  /** How the gateway signs in to it, when it is remote. */
  oauth?: OAuthBlock
  /** Its own `oauth`, as the file wrote it (for `--printConfig`). */
  oauthAsWritten?: unknown
}

export interface Entry extends EndpointOptions {
  name: string
  /** Where it is served; `/<name>` unless the file sets `path`. */
  path: string
  /** One server, or the servers combined on this entry's URL. */
  server: Omit<InnerServer, 'name'> | { members: InnerServer[] }
  /** How the gateway signs in to its remote server, if it does. */
  oauth?: OAuthBlock
  /** Its own `oauth`, as the file wrote it (for `--printConfig`). */
  oauthAsWritten?: unknown
}

export interface GatewaySettings {
  port?: number
  host?: string
  logLevel?: 'debug' | 'info' | 'none'
  logFormat?: 'text' | 'json'
  exitWithProcess?: number
  /** The gateway's own health endpoints, as `--healthEndpoint`. */
  healthEndpoint?: string[]
  /** Where sign-ins to remote servers are kept, if not the user's own. */
  oauthDir?: string
}

export interface Config {
  gateway: GatewaySettings
  defaults: EndpointOptions
  entries: Entry[]
  /** The top level's `oauth`, as the file wrote it (for `--printConfig`). */
  oauthAsWritten?: unknown
  /**
   * The top level's `oauth`, already in every remote entry's: kept for
   * `supergateway oauth login <url>`, which signs in to a server no entry
   * names.
   */
  oauth?: OAuthBlock | false
}

export type Loaded =
  { config: Config; warnings: string[] } | { error: string; warnings: string[] }

export type Fail = (path: (string | number)[], message: string) => never
