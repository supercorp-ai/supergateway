import type {
  EndpointOptions,
  Entry,
  Fail,
  InnerServer,
  ProcessOptions,
  Transport,
} from './configTypes.js'
import { PROCESS_KEYS } from './configKeys.js'

/**
 * Which process and session settings apply where, and why one doesn't.
 *
 * Every setting that can't do anything where it is set is an error naming
 * why: nothing is silently ignored. A top-level setting is every entry's
 * default, so it applies to the entries it can and is left out of the
 * others; it is an error only when it applies to none.
 */

// Settings for an entry's URL rather than for a process.
export const URL_SETTINGS = [
  'maxSessions',
  'maxQueuedRequests',
  'queueTimeout',
  'requestTimeout',
] as const
type UrlSetting = (typeof URL_SETTINGS)[number]
type Setting = keyof ProcessOptions | UrlSetting

// A reason starting with "!" is the whole message; others say what can't apply.
const message = (reason: string) =>
  reason.startsWith('!') ? reason.slice(1) : `Does not apply here: ${reason}`

/** What a process holder is: an entry's own server or a combined one. */
interface Holder {
  /** Where its own settings are, for errors. */
  path: (string | number)[]
  own: ProcessOptions
  /** Its entry's own settings, which a combined server inherits. */
  entry?: ProcessOptions
  local: boolean
}

/** One entry's view: how it is served, and what runs its server. */
interface Served {
  transport: Transport
  stateful: boolean
  holders: Holder[]
}

// Why a setting can't apply to a process holder, given what applies so far.
function processReason(
  key: keyof ProcessOptions,
  holder: Holder,
  applied: ProcessOptions,
): string | undefined {
  if (!holder.local)
    return 'it reaches a remote server, so there is no server process to manage'
  const sharing = applied.processSharing ?? 'none'
  switch (key) {
    case 'minProcesses':
      if (sharing === 'none')
        return 'with "processSharing": "none" every client starts its own process, so none can be kept ready. Use "sequential" or "all"'
      if (
        applied.maxProcesses !== undefined &&
        applied.minProcesses! > applied.maxProcesses
      )
        return `!Can't be more than "maxProcesses" (${applied.maxProcesses})`
      return undefined
    case 'processIdleTimeout':
      return sharing === 'sequential'
        ? undefined
        : 'only "processSharing": "sequential" keeps idle processes'
    case 'processMaxRequests':
    case 'processMaxAge':
      return sharing === 'none'
        ? 'with "processSharing": "none" a process serves one client and stops; use "sequential" or "all"'
        : undefined
    case 'processRestart':
      return sharing === 'all' ||
        (sharing === 'sequential' && (applied.minProcesses ?? 0) > 0)
        ? undefined
        : 'only a process that is kept running is restarted: "processSharing": "all", or "sequential" with "minProcesses"'
    default:
      return undefined
  }
}

// Why a setting can't apply to an entry's URL; nothing for one that applies
// wherever an entry is served.
function urlReason(
  key: UrlSetting,
  served: Served,
  top: ProcessOptions,
): string | undefined {
  // A server on stdio has been refused by now, so the transport is SSE,
  // WebSocket or Streamable HTTP, and only stateless HTTP has no sessions.
  const sessions = served.transport !== 'streamableHttp' || served.stateful
  switch (key) {
    case 'maxSessions':
      return sessions
        ? undefined
        : 'only SSE, WebSocket and stateful Streamable HTTP have sessions'
    case 'maxQueuedRequests':
    case 'queueTimeout':
      if (served.transport !== 'streamableHttp')
        return 'only Streamable HTTP requests wait for a process; a new SSE or WebSocket session past "maxProcesses" is refused'
      return served.holders.some(
        (holder) =>
          holder.local &&
          resolveHolder(holder, top).applied.maxProcesses !== undefined,
      )
        ? undefined
        : 'requests wait only when "maxProcesses" limits the processes'
  }
}

// The process settings that apply to a holder: its own, then its entry's,
// then the top level's, each only where it can apply. Errors are only for
// settings the holder or its entry set: a top-level one is a default.
function resolveHolder(holder: Holder, top: ProcessOptions) {
  const applied: ProcessOptions = {}
  // A holder's own setting that can't apply is an error. One it inherits is
  // a default: it applies where it can, and where it came from is recorded,
  // with why it didn't apply, for the error when it applies nowhere.
  const errors: { key: keyof ProcessOptions; reason: string }[] = []
  const used = new Map<keyof ProcessOptions, 'entry' | 'top'>()
  const passed = new Map<keyof ProcessOptions, string>()
  // Never empty, so not a `for` loop with a zero-iteration case.
  PROCESS_KEYS.forEach((key) => {
    const own = holder.own[key]
    const fromEntry = holder.entry?.[key]
    const value = own ?? fromEntry ?? top[key]
    if (value === undefined) return
    Object.assign(applied, { [key]: value })
    const reason = processReason(key, holder, applied)
    if (reason !== undefined) delete applied[key]
    if (own !== undefined) {
      if (reason !== undefined) errors.push({ key, reason })
    } else if (reason !== undefined) passed.set(key, reason)
    else used.set(key, fromEntry !== undefined ? 'entry' : 'top')
  })
  return { applied, errors, used, passed }
}

/** The process settings each holder runs with, once the file is valid. */
export function processSettings(
  top: ProcessOptions,
  own: ProcessOptions,
  entry?: ProcessOptions,
): ProcessOptions {
  return resolveHolder({ path: [], own, entry, local: true }, top).applied
}

const pick = (options: EndpointOptions): ProcessOptions =>
  Object.fromEntries(
    PROCESS_KEYS.filter((key) => options[key] !== undefined).map((key) => [
      key,
      options[key],
    ]),
  )

/**
 * Every process and session setting in the file, checked where it is set.
 * `effectiveTransport` is how each entry is served.
 */
export function checkProcesses(
  entries: Entry[],
  top: EndpointOptions,
  transportOf: (entry: Entry) => Transport,
  fail: Fail,
) {
  const defaults = pick(top)
  const usedAtTop = new Set<Setting>()
  // Never empty (a file has a server, an entry a holder): forEach, so no
  // zero-iteration cases.
  entries.forEach((entry) => {
    const path = ['mcpServers', entry.name]
    const transport = transportOf(entry)
    const holders: Holder[] =
      'members' in entry.server
        ? entry.server.members.map((member: InnerServer) => ({
            path: [...path, 'mcpServers', member.name],
            own: member,
            entry: pick(entry),
            local: member.source.kind !== 'url',
          }))
        : [
            {
              path,
              own: pick(entry),
              local: entry.server.source.kind !== 'url',
            },
          ]
    const served: Served = {
      transport,
      stateful: (entry.stateful ?? top.stateful) === true,
      holders,
    }
    if (transport === 'stdio') {
      const set = [...PROCESS_KEYS, ...URL_SETTINGS].find(
        (key) => entry[key] !== undefined,
      )
      if (set)
        fail(
          [...path, set],
          'The client that starts the gateway owns a server served on stdio, so this does not apply. It applies to servers served over SSE, WebSocket or Streamable HTTP',
        )
      return
    }
    // A combined entry's own settings are its servers' defaults: each must
    // apply to one of them.
    const usedByMember = new Set<keyof ProcessOptions>()
    const whyNot = new Map<keyof ProcessOptions, string>()
    holders.forEach((holder) => {
      const { errors, used, passed } = resolveHolder(holder, defaults)
      if (errors.length) {
        const [{ key, reason }] = errors
        fail([...holder.path, key], message(reason))
      }
      used.forEach((from, key) =>
        (from === 'top' ? usedAtTop : usedByMember).add(key),
      )
      passed.forEach((reason, key) => whyNot.set(key, reason))
    })
    // The lists are never empty: forEach, so no zero-iteration cases.
    if ('members' in entry.server)
      PROCESS_KEYS.forEach((key) => {
        if (entry[key] !== undefined && !usedByMember.has(key))
          fail([...path, key], message(whyNot.get(key)!))
      })
    URL_SETTINGS.forEach((key) => {
      if ((entry[key] ?? top[key]) === undefined) return
      const reason = urlReason(key, served, defaults)
      if (reason === undefined) {
        if (entry[key] === undefined) usedAtTop.add(key)
      } else if (entry[key] !== undefined) fail([...path, key], message(reason))
    })
  })
  // A top-level setting that applies to no entry does nothing at all.
  ;[...PROCESS_KEYS, ...URL_SETTINGS].forEach((key) => {
    if (top[key] !== undefined && !usedAtTop.has(key))
      fail(
        [key],
        'Applies to no server in this file. Set it on the servers it is for, or check "processSharing" and how they are served',
      )
  })
}
