import {
  JSON_HEADERS,
  callBody,
  initializeBody,
  request,
  send,
} from './side-by-side.js'
import { frame, upgrade, type Rude, type Served } from './rude-clients.js'

/**
 * Clients that send what nobody thought to write a case for.
 *
 * Each sends a handful of requests made from a seed: real messages with
 * parts dropped, swapped or cut off, at paths and with methods and headers
 * that are right or nearly so. What the latest release answers each is what
 * this build must. The seed is in the case's name, so one that differs can
 * be run again: SUPERGATEWAY_SEED=<seed> npm run test:setups.
 *
 * Left out, as they differ on purpose or by nature: numbers a double can't
 * hold as written (#482), and anything that waits on a clock.
 */
type Random = () => number

/** mulberry32: the same numbers for the same seed, everywhere. */
export function seeded(seed: string): Random {
  let state = 2166136261
  for (const char of seed)
    state = Math.imul(state ^ char.charCodeAt(0), 16777619)
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pick = <T>(random: Random, list: readonly T[]) =>
  list[Math.floor(random() * list.length)]

const message = (method: string, params?: unknown, id?: unknown) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, params })

const MESSAGES = [
  initializeBody(),
  callBody(5),
  callBody('five'),
  message('tools/list', {}, 6),
  message('tools/list', undefined, 6),
  message('tools/call', { name: 'fail' }, 7),
  message('tools/call', { name: 'nobody', arguments: {} }, 8),
  message('ping', undefined, 9),
  message('resources/list', {}, 10),
  message('logging/setLevel', { level: 'debug' }, 11),
  message('notifications/initialized'),
  message('notifications/cancelled', { requestId: 5, reason: 'enough' }),
  message('notifications/progress', { progressToken: 5, progress: 0.5 }),
  JSON.stringify({ jsonrpc: '2.0', id: 12, result: { roots: [] } }),
  JSON.stringify({ jsonrpc: '2.0', id: 13, error: { code: -1, message: 'x' } }),
]

const JUNK = [
  null,
  true,
  false,
  0,
  -1,
  1.5,
  '',
  'x',
  'é\u2028漢字',
  'y'.repeat(5000),
  [],
  [1, 'a'],
  {},
  { a: { b: [null] } },
]

type Tree = Record<string, unknown>

/** A message with one thing about it wrong. */
function spoiled(random: Random, text: string): string {
  const parsed = JSON.parse(text) as Tree
  // One of its parts, or one of its params'.
  const inner = parsed.params as Tree | undefined
  const tree = inner && random() < 0.5 ? inner : parsed
  const key = pick(random, Object.keys(tree)) ?? 'extra'
  switch (Math.floor(random() * 6)) {
    case 0:
      delete tree[key]
      break
    case 1:
    case 2:
      tree[key] = pick(random, JUNK)
      break
    case 3:
      tree.extra = pick(random, JUNK)
      break
    case 4:
      // Cut off somewhere.
      return text.slice(0, Math.floor(random() * text.length))
    default:
      return `${text}${pick(random, [' ', '\n\n', ',', '}', text, '\u0000'])}`
  }
  return JSON.stringify(parsed)
}

/** What a client sends as a message: as it should be, spoiled, or several. */
function body(random: Random): string {
  const one = () => {
    const text = pick(random, MESSAGES)
    return random() < 0.4 ? text : spoiled(random, text)
  }
  if (random() > 0.15) return one()
  return `[${Array.from({ length: Math.floor(random() * 4) }, one).join(',')}]`
}

const ACCEPTS = [
  'text/event-stream, application/json;q=0.5',
  'application/json',
  'text/event-stream',
  '*/*',
  'text/html',
  '',
]
const TYPES = [
  'application/json; charset=utf-8',
  'application/json; charset=latin1',
  'application/json; charset=nope',
  'application/vnd.api+json',
  'text/plain',
  'application/x-www-form-urlencoded',
  '',
]
const VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '1999-01-01', 'x']
const UNKNOWN = '00000000-0000-4000-8000-000000000000'

/** A request, but for the port and the session it goes to. */
interface Drawn {
  method: string
  path: (real: string) => string
  headers: (real: Record<string, string>) => Record<string, string>
  body?: string
  /** What it is, for the case's report. */
  told: string
}

function drawn(random: Random): Drawn {
  const method = pick(random, [
    ...Array<string>(12).fill('POST'),
    'GET',
    'DELETE',
    'PUT',
    'PATCH',
    'OPTIONS',
    'HEAD',
  ])
  const [path, where] = pick(random, [
    ...Array<[Drawn['path'], string]>(12).fill([(real) => real, '<endpoint>']),
    [(real) => `${real}${real.includes('?') ? '&' : '?'}a=1&a=2`, 'a query'],
    [(real) => real.replace(/^\/(\w+)/, '/$1/'), 'a trailing slash'],
    [(real) => real.toUpperCase(), 'upper case'],
    [(real) => real.replace(/sessionId=.*/, `sessionId=${UNKNOWN}`), 'unknown'],
    [(real) => real.replace(/\?.*/, ''), 'no query'],
    [(real) => `/${real}`, 'two slashes'],
    [() => '/', '/'],
    [() => '/favicon.ico', '/favicon.ico'],
    [() => '/%zz', '/%zz'],
  ] as [Drawn['path'], string][])
  const extra: Record<string, string> = {}
  // Mostly right: a request refused for its headers tests nothing else.
  if (random() < 0.25) extra.Accept = pick(random, ACCEPTS)
  if (random() < 0.2) extra['Content-Type'] = pick(random, TYPES)
  if (random() < 0.3) extra['MCP-Protocol-Version'] = pick(random, VERSIONS)
  if (random() < 0.1) extra['Last-Event-ID'] = 'x'
  if (random() < 0.1) extra.Authorization = 'Bearer x'
  if (random() < 0.1) extra['X-Forwarded-For'] = '203.0.113.1'
  const session = pick(random, ['real', 'real', 'real', 'real', 'none', 'not'])
  const sent = method === 'GET' || method === 'HEAD' ? undefined : body(random)
  return {
    method,
    path,
    headers: (real) => ({
      ...JSON_HEADERS,
      ...(session === 'real'
        ? real
        : session === 'not' && real['Mcp-Session-Id']
          ? { 'Mcp-Session-Id': UNKNOWN }
          : {}),
      ...extra,
    }),
    body: sent,
    told: `${method} ${where} ${JSON.stringify(extra)} ${session} session, ${JSON.stringify(sent)?.slice(0, 300)}`,
  }
}

const EACH = 8

function httpClient(transport: Served, seed: string): Rude {
  const random = seeded(seed)
  const requests = Array.from({ length: EACH }, () => drawn(random))
  return {
    name: `${transport}: a client made from seed ${seed}`,
    transport,
    run: async ({ port, path, headers, stream }) => {
      const answered: Record<string, unknown> = {}
      for (const [i, each] of requests.entries())
        answered[`${i + 1}. ${each.told}`] = await send(
          port,
          [
            request(each.method, each.path(path), {
              port,
              headers: each.headers(headers),
              body: each.body,
            }),
          ],
          // A GET that is served stays open: what it began with is enough.
          { wait: each.method === 'GET' ? 500 : 2500 },
        )
      if (!stream) return answered
      // Over SSE the answers come on the stream; which of two calls ends
      // first is the server's business.
      const seen = () => stream.messages().length
      let count = -1
      while (count !== seen()) {
        count = seen()
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
      const came = stream.messages().map((each) => JSON.stringify(each))
      return { ...answered, 'on the stream': came.sort() }
    },
  }
}

function wsClient(seed: string): Rude {
  const random = seeded(seed)
  const messages = Array.from({ length: EACH }, () => body(random))
  return {
    name: `ws: a client made from seed ${seed}`,
    transport: 'ws',
    session: false,
    run: async ({ port }) => ({
      [messages.map((each) => each.slice(0, 200)).join(' | ')]: await send(
        port,
        [upgrade(port), 300, ...messages.flatMap((each) => [frame(each), 60])],
        { wait: 2500 },
      ),
    }),
  }
}

export const randomClients = (seed: string, count: number): Rude[] =>
  Array.from({ length: count }, (_, i) => `${seed}-${i + 1}`).flatMap(
    (each) => [
      ...(['sse', 'stateless', 'stateful'] as const).map((transport) =>
        httpClient(transport, each),
      ),
      wsClient(each),
    ],
  )
