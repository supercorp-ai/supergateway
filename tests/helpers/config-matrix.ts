import type { TestContext } from 'node:test'
import { mkdtempSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Config files built from every combination that decides how process
 * settings are inherited, each run on a release and on this build through the
 * library API: whether it is accepted (and the error if not), how many
 * processes each server starts before any client, and the whole startup log.
 *
 * Why: #505 changed which servers a top-level minProcesses applies to, and
 * no check compared it, because no client sees it. Every way a setting
 * reaches a server (top level, entry, combined member) under every sharing
 * mode is here, so a change to inheritance shows as a difference to explain.
 */

type Shape = 'single' | 'two' | 'combined'
type MinAt = 'nowhere' | 'top' | 'holder' | 'entry' | 'other'
type Sharing = undefined | 'none' | 'sequential' | 'all'

export interface MatrixCase {
  name: string
  config: (starts: string) => Record<string, unknown>
}

const SHAPES: Shape[] = ['single', 'two', 'combined']
const MIN_AT: MinAt[] = ['nowhere', 'top', 'holder', 'entry', 'other']
const SHARING: Sharing[] = [undefined, 'none', 'sequential', 'all']
const SHARING_AT = ['holder', 'top'] as const
// Rotated through the cases above rather than multiplied: each value meets
// every shape and sharing mode at least once.
const MAX = [undefined, 1, 2] as const
const MIN_VALUE = [1, 1, 2] as const
const IDLE = [undefined, 1000] as const
const TRANSPORT = [
  { outputTransport: 'streamableHttp' },
  { outputTransport: 'streamableHttp', stateful: true },
  { outputTransport: 'sse' },
] as const
const SESSIONS = [undefined, 3] as const

const server = (starts: string, name: string) => ({
  command: process.execPath,
  args: [resolve('tests/helpers/counted-peer.mjs'), starts, name],
})

export function matrix(): MatrixCase[] {
  const cases: MatrixCase[] = []
  let i = 0
  for (const shape of SHAPES)
    for (const minAt of MIN_AT) {
      // An entry around the holder exists only for a combined server, and
      // another server only for two.
      if (minAt === 'entry' && shape !== 'combined') continue
      if (minAt === 'other' && shape !== 'two') continue
      for (const sharing of SHARING)
        for (const sharingAt of SHARING_AT) {
          if (sharing === undefined && sharingAt === 'top') continue
          const n = i++
          const max = MAX[n % MAX.length]
          const min = MIN_VALUE[(n >> 1) % MIN_VALUE.length]
          const idle = IDLE[(n >> 2) % IDLE.length]
          const transport = TRANSPORT[n % TRANSPORT.length]
          const sessions = SESSIONS[(n >> 3) % SESSIONS.length]
          const name = [
            shape,
            `minProcesses ${min} at ${minAt}`,
            `processSharing ${sharing ?? 'unset'}${sharing ? ` at ${sharingAt}` : ''}`,
            max === undefined ? '' : `maxProcesses ${max}`,
            idle === undefined ? '' : `processIdleTimeout at top`,
            sessions === undefined ? '' : `maxSessions ${sessions}`,
            Object.values(transport).join(' '),
          ]
            .filter(Boolean)
            .join(', ')
          cases.push({
            name,
            config: (starts) => {
              const holder: Record<string, unknown> = server(starts, 'holder')
              const top: Record<string, unknown> = { ...transport }
              if (sharing && sharingAt === 'holder')
                holder.processSharing = sharing
              if (sharing && sharingAt === 'top') top.processSharing = sharing
              if (max !== undefined) holder.maxProcesses = max
              if (idle !== undefined) top.processIdleTimeout = idle
              if (sessions !== undefined) top.maxSessions = sessions
              if (minAt === 'top') top.minProcesses = min
              if (minAt === 'holder') holder.minProcesses = min
              const other: Record<string, unknown> = server(starts, 'other')
              if (minAt === 'other') other.minProcesses = min
              const mcpServers =
                shape === 'single'
                  ? { holder }
                  : shape === 'two'
                    ? { holder, other }
                    : {
                        combined: {
                          ...(minAt === 'entry' ? { minProcesses: min } : {}),
                          mcpServers: {
                            holder,
                            other: { ...other, toolPrefix: 'other_' },
                          },
                        },
                      }
              return { ...top, mcpServers }
            },
          })
        }
    }
  return cases
}

// What names a run, not a version: ports, paths, process ids, durations.
export const scrubLog = (line: string, dir: string) =>
  line
    // Where in the file a refusal points, before ports are read.
    .replace(/\bconfig:\d+:\d+/g, 'config:<at>')
    .replace(/\b127\.0\.0\.1\b/g, '<loopback>')
    // The test servers report their process id as their version.
    .replace(/"version":"\d+"/g, '"version":"<pid>"')
    .split(dir)
    .join('<dir>')
    .split(process.execPath)
    .join('<node>')
    .split(resolve('.'))
    .join('<repo>')
    .replace(/\b\d+\.\d+\.\d+(-rc\.\d+)?\b/g, '<version>')
    .replace(/(port[ :=]+|:)\d{2,5}\b/gi, '$1<port>')
    .replace(/\bpid[ =:]*\d+/gi, 'pid=<pid>')
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      '<uuid>',
    )
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
    .replace(/\b\d+(\.\d+)? ?(ms|s)\b/g, '<n> $2')

const startsOf = (file: string) =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .sort()
        .reduce<Record<string, number>>(
          (all, name) => ({ ...all, [name]: (all[name] ?? 0) + 1 }),
          {},
        )
    : {}

type Library = {
  startSupergateway: (
    flags: Record<string, unknown>,
    hooks: Record<string, unknown>,
  ) => Promise<{ close(): Promise<void> }>
}

/** A build's library, from the CLI entry beside it (`dist/index.js`). */
export const libraryOf = async (entry: string): Promise<Library> =>
  (await import(pathToFileURL(join(dirname(entry), 'api.js')).href)) as Library

async function observe(library: Library, item: MatrixCase) {
  const dir = mkdtempSync(join(tmpdir(), 'config-matrix-'))
  const starts = join(dir, 'starts')
  const lines: string[] = []
  const record = (...args: unknown[]) =>
    lines.push(scrubLog(args.map(String).join(' '), dir))
  let refused: string | undefined
  try {
    const gateway = await library.startSupergateway(
      { port: 0, host: '127.0.0.1', config: item.config(starts) },
      { logger: { info: record, error: record } },
    )
    // Whatever starts up front has written its name by then.
    await delay(900)
    await gateway.close()
  } catch (error) {
    refused = scrubLog(String((error as Error).message ?? error), dir)
  }
  return {
    refused: refused ?? false,
    'started before any client': startsOf(starts),
    log: lines,
  }
}

/** Every case, observed on the build at `entry`, a few at a time. */
export async function configMatrix(_t: TestContext, entry: string) {
  const library = await libraryOf(entry)
  const cases = matrix()
  const seen: Record<string, unknown> = {}
  let next = 0
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      while (next < cases.length) {
        const item = cases[next++]
        seen[item.name] = await observe(library, item)
      }
    }),
  )
  return Object.fromEntries(Object.entries(seen).sort())
}
