import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { TestContext } from 'node:test'
import { requestTimeout } from './slow-host.js'
import type { Intended } from '../crossVersion.intended.js'

/**
 * One case after another run on the latest release and on this build, and
 * what was seen compared.
 *
 * A difference must be in `crossVersion.intended.ts`, both sides and the
 * reason, or the test fails. Two are allowed without that, because no setup
 * that works can depend on them: the release's gateway exited where this
 * build keeps serving, and the release never answered where this build does.
 */

/** Said of a request that got nothing at all in the time it was given. */
export const NO_ANSWER = 'no answer'
/** What `gateway` is in an observation while the gateway serves clients. */
export const SERVING = 'serving'

type Seen = Record<string, unknown>
const isSeen = (value: unknown): value is Seen =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const equal = (a: unknown, b: unknown) => {
  try {
    assert.deepStrictEqual(a, b)
    return true
  } catch {
    return false
  }
}

/** Where two observations differ, one line each: a whole one is unreadable. */
export function differing(was: unknown, now: unknown, at = ''): string[] {
  if (equal(was, now)) return []
  if (Array.isArray(was) && Array.isArray(now)) {
    const only = (list: unknown[], other: unknown[]) =>
      list.filter((each) => !other.some((one) => equal(each, one)))
    const [gone, added] = [only(was, now), only(now, was)]
    if (gone.length + added.length > 0 && was.length + now.length > 2)
      return [
        ...gone.map((each) => `${at}: - ${JSON.stringify(each)}`),
        ...added.map((each) => `${at}: + ${JSON.stringify(each)}`),
      ]
  } else if (isSeen(was) && isSeen(now))
    return [...new Set([...Object.keys(was), ...Object.keys(now)])].flatMap(
      (key) => differing(was[key], now[key], `${at}/${key}`),
    )
  return [`${at}: ${JSON.stringify(was)} -> ${JSON.stringify(now)}`]
}

/** Whether `now` differs from `was` only where the release failed outright. */
export function onlyFixes(was: unknown, now: unknown): boolean {
  if (equal(was, now)) return true
  if (was === NO_ANSWER) return now !== undefined
  if (Array.isArray(was) && Array.isArray(now))
    return (
      was.length === now.length &&
      was.every((each, i) => onlyFixes(each, now[i]))
    )
  if (!isSeen(was) || !isSeen(now)) return false
  // The gateway exited: whatever came with it is not a behaviour to keep.
  if ('gateway' in was && was.gateway !== SERVING)
    return now.gateway === SERVING
  const keys = new Set([...Object.keys(was), ...Object.keys(now)])
  return [...keys].every((key) => onlyFixes(was[key], now[key]))
}

/**
 * What to say about one case, or nothing. Exported so that the comparison
 * itself is tested: one that can't fail looks like one that passes.
 */
export function verdict(
  name: string,
  release: string,
  was: unknown,
  now: unknown,
  listed: Intended | undefined,
): { problem?: string; fixed?: string } {
  const both = differing(was, now)
    .map((line) => `\n  ${line.slice(0, 600)}`)
    .join('')
  if (equal(was, now))
    return listed
      ? {
          problem: `${name}: listed as an intended difference, but ${release} and this build now agree. Remove it from crossVersion.intended.ts.`,
        }
      : {}
  if (listed)
    return equal(was, listed.was) && equal(now, listed.now)
      ? {}
      : {
          problem: `${name}: differs from ${release}, but not as crossVersion.intended.ts says.${both}`,
        }
  if (onlyFixes(was, now))
    return { fixed: `${name}: failed on ${release}, works now.${both}` }
  return {
    problem: `${name}: differs from ${release}, and is not an intended difference.${both}`,
  }
}

/** Runs `work` over `items`, `width` at a time. */
export async function pooled<T>(
  items: T[],
  width: number,
  work: (item: T) => Promise<void>,
) {
  let next = 0
  await Promise.all(
    Array.from({ length: width }, async () => {
      while (next < items.length) await work(items[next++])
    }),
  )
}

/**
 * Every case, observed on both, a few at a time. One that differs is seen
 * again on both before it counts: these start real processes and drop real
 * connections, and a stall on the machine is not a change of behaviour.
 */
export async function compareCases<C extends { name: string }>(
  t: TestContext,
  release: string,
  cases: C[],
  observe: (item: C, side: 'release' | 'build') => Promise<unknown>,
  listed: Record<string, Intended> = {},
) {
  assert.ok(cases.length > 0, 'no case to compare')
  assert.equal(
    new Set(cases.map((item) => item.name)).size,
    cases.length,
    'two cases have one name',
  )
  const problems: string[] = []
  await pooled(cases, 4, async (item) => {
    const judge = async () => {
      const both = [observe(item, 'release'), observe(item, 'build')]
      // Both ended, whatever became of either, before it is tried again.
      await Promise.allSettled(both)
      try {
        const [was, now] = await Promise.all(both)
        return verdict(item.name, release, was, now, listed[item.name])
      } catch (error) {
        // Named, and the others still judged.
        const { stack } = error as Error
        return { problem: `${item.name}: not observed: ${stack}` }
      }
    }
    let result: ReturnType<typeof verdict> = await judge()
    if (result.problem) result = await judge()
    if (result.problem) problems.push(result.problem)
    if (result.fixed) t.diagnostic(result.fixed)
  })
  for (const name of Object.keys(listed))
    if (!cases.some((item) => item.name === name))
      problems.push(
        `${name}: listed in crossVersion.intended.ts, never observed.`,
      )
  assert.deepEqual(problems, [], `${problems.length} of ${cases.length} cases`)
}

/** What names a run and not a behaviour, taken out of what was seen. */
export const comparable = (value: unknown, names: Record<string, string>) => {
  let text = JSON.stringify(value ?? null)
  for (const [from, to] of Object.entries(names).sort(
    ([a], [b]) => b.length - a.length,
  )) {
    // As JSON has it: a Windows path's backslashes are doubled there.
    const written = JSON.stringify(from).slice(1, -1)
    text = /^\d+$/.test(from)
      ? text.replace(new RegExp(`(?<![-\\d])${from}(?!\\d)`, 'g'), to)
      : text.split(written).join(to)
  }
  return JSON.parse(
    text
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        '<uuid>',
      )
      .replace(/\b\d+\.\d+\.\d+(-rc\.\d+)?\b/g, '<version>')
      .replace(/\bpid[= ]\d+/gi, 'pid=<pid>')
      // The page Express answers an error with lists the stack: where each
      // copy is installed. That there is one is still compared.
      .replace(/<br> &nbsp; &nbsp;at .*?(?=<\/pre>)/g, '<br><stack>'),
  )
}

// --- The server behind every gateway here, and how many of it run. ---

const peerFile = resolve('tests/helpers/setup-peer.mjs')

/** A server that notes each of its processes, and what counts them. */
export function countedServer() {
  const dir = mkdtempSync(join(tmpdir(), 'side-by-side-'))
  const file = join(dir, 'pids')
  const running = () =>
    (existsSync(file) ? readFileSync(file, 'utf8') : '')
      .split('\n')
      .filter(Boolean)
      .filter((pid) => {
        try {
          process.kill(Number(pid), 0)
          return true
        } catch {
          return false
        }
      }).length
  return {
    dir,
    file,
    peerFile,
    /** The plain command line: `node setup-peer.mjs <file>`. */
    command: `${JSON.stringify(process.execPath)} ${JSON.stringify(peerFile)} ${JSON.stringify(file)}`,
    running,
    /** How many still run once none has ended for a while. */
    async left() {
      const deadline = Date.now() + requestTimeout(3000)
      while (running() > 0 && Date.now() < deadline) await delay(50)
      return running()
    },
  }
}

// --- HTTP as bytes, so that a request can be wrong or incomplete. ---

const VOLATILE = new Set(['date', 'keep-alive', 'etag'])

function dechunked(text: string) {
  let rest = text
  let body = ''
  for (;;) {
    const size = /^([0-9a-f]+)[^\r]*\r\n/i.exec(rest)
    if (!size) return { body, ended: false }
    const length = parseInt(size[1], 16)
    if (length === 0) return { body, ended: true }
    body += rest.slice(size[0].length, size[0].length + length)
    rest = rest.slice(size[0].length + length + 2)
  }
}

/** An answer read from bytes, or undefined while it is not complete. */
export function parsed(text: string, closed: boolean) {
  const split = text.indexOf('\r\n\r\n')
  if (split < 0) return undefined
  const [status, ...lines] = text.slice(0, split).split('\r\n')
  const headers: Record<string, string> = {}
  for (const line of lines) {
    const at = line.indexOf(':')
    headers[line.slice(0, at).toLowerCase()] = line.slice(at + 1).trim()
  }
  // Read as latin1, so a character is a byte.
  const raw = text.slice(split + 4)
  const chunked = headers['transfer-encoding'] === 'chunked'
  const { body, ended } = chunked ? dechunked(raw) : { body: raw, ended: false }
  const complete =
    closed ||
    ended ||
    (headers['content-length'] !== undefined &&
      raw.length >= Number(headers['content-length'])) ||
    /^HTTP\/1\.1 (1\d\d|204|304) /.test(status)
  if (!complete) return undefined
  const kept = Object.fromEntries(
    Object.entries(headers)
      .filter(([name]) => !VOLATILE.has(name))
      .map(([name, value]) => [
        name,
        // Its length goes with the names scrubbed out of the body.
        name === 'content-length' ? '<length>' : value,
      ])
      .sort(([a], [b]) => a.localeCompare(b)),
  )
  return { status: status.replace(/^HTTP\/1\.1 /, ''), headers: kept, body }
}

/**
 * Sends `parts` to `port`, waiting where a part is a number of ms, and reads
 * the answer. `leave` drops the connection once the parts are sent, as a
 * client that dies does, and there is no answer to read.
 */
export function send(
  port: number,
  parts: (string | Buffer | number)[],
  {
    leave = false,
    wait = 3000,
    address = '127.0.0.1',
  }: { leave?: boolean; wait?: number; address?: string } = {},
) {
  return new Promise<unknown>((done) => {
    const socket = connect(port, address)
    let text = ''
    const finish = (value: unknown) => {
      clearTimeout(timer)
      socket.destroy()
      done(value)
    }
    const timer = setTimeout(
      () =>
        finish(text ? { 'still open': parsed(text, true) ?? text } : NO_ANSWER),
      requestTimeout(wait),
    )
    socket.setEncoding('latin1')
    socket.on('data', (chunk) => {
      text += chunk
      const answer = parsed(text, false)
      if (answer) finish(answer)
    })
    // Closed with nothing said: an answer of its own, not a missing one.
    socket.on('close', () => finish(parsed(text, true) ?? 'closed'))
    // `close` follows, and says what there was to read.
    socket.on('error', () => {})
    socket.on('connect', async () => {
      for (const part of parts) {
        if (typeof part === 'number') await delay(part)
        else if (!socket.destroyed) socket.write(part)
      }
      if (leave) {
        // Long enough for what was sent to arrive.
        await delay(100)
        finish('left')
      }
    })
  })
}

/** The bytes of a request. `length` lies about the body's size. */
export function request(
  method: string,
  path: string,
  {
    port,
    host = `127.0.0.1:${port}`,
    headers = {},
    body,
    length = body === undefined ? undefined : Buffer.byteLength(body),
  }: {
    port: number
    host?: string | null
    headers?: Record<string, string>
    body?: string
    length?: number
  },
) {
  return (
    [
      `${method} ${path} HTTP/1.1`,
      ...(host === null ? [] : [`Host: ${host}`]),
      ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
      ...(length === undefined ? [] : [`Content-Length: ${length}`]),
      'Connection: close',
    ].join('\r\n') +
    '\r\n\r\n' +
    (body ?? '')
  )
}

export const JSON_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
}

export const initializeBody = (id: number | string = 1) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'raw', version: '1' },
    },
  })

export const callBody = (id: number | string, ms = 0) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name: 'echo', arguments: { ms } },
  })

/** An SSE connection held open, and what arrived on it. */
export async function openStream(port: number, path = '/sse', host?: string) {
  const socket = connect(port, '127.0.0.1')
  let text = ''
  let closed = false
  socket.setEncoding('utf8').on('data', (chunk) => (text += chunk))
  socket.on('close', () => (closed = true)).on('error', () => {})
  socket.write(
    `GET ${path} HTTP/1.1\r\nHost: ${host ?? `127.0.0.1:${port}`}\r\nAccept: text/event-stream\r\n\r\n`,
  )
  const until = async (test: () => boolean, ms = 5000) => {
    const deadline = Date.now() + requestTimeout(ms)
    while (!test() && !closed && Date.now() < deadline) await delay(10)
    return test()
  }
  await until(() => /event: endpoint[\s\S]*?\n\n/.test(text.replace(/\r/g, '')))
  return {
    /** Where to POST messages, or nothing when no endpoint came. */
    endpoint: /data: (\/\S+)/.exec(text)?.[1],
    head: () => text.split('\r\n\r\n')[0],
    messages: () =>
      [...text.matchAll(/^data: (\{.*\})\r?$/gm)].map(([, data]) =>
        JSON.parse(data),
      ),
    until,
    leave: () => socket.destroy(),
  }
}
