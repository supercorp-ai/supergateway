import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
/**
 * Numbers passed on as they were sent (#482).
 *
 * `JSON.parse` turns every number into a double, so re-serializing a message
 * changes some of them: an integer past 2^53 is rounded (9223372036854775807
 * becomes 9223372036854776000), and some spellings change (1.50 becomes 1.5).
 * Where Node can say how each number was written (Node 22 and later:
 * `JSON.rawJSON` and the reviver's `context.source`), these are kept as sent.
 *
 * Only two kinds are kept, the ones no client can be relying on today:
 * - a plain integer whose value would change (it reaches clients wrong today);
 * - a number with a fraction or exponent written differently from what
 *   `JSON.stringify` would write (1.50, 1E-7, 0.10000000000000000555), where
 *   every decoder reads the same value either way.
 *
 * Everything else is written as today. That includes a whole number spelled
 * with a dot or an exponent (1.0, 1e3), which typed decoders such as Go's
 * `int` or Rust's `u32` reject though they accept today's 1 and 1000. It also
 * includes -0, numbers beyond a double (1e400), plain integers of 1e21 and up
 * (today 1e+21, a float to Python and Ruby), and literals over 1000 characters,
 * which Jackson refuses.
 *
 * The fields the gateway itself routes by stay plain numbers, as today: ids,
 * error codes, progress tokens, and progress counts.
 *
 * On Node 20 nothing changes.
 */

type RawJSON = { readonly rawJSON: string }

/** What a Node offers for keeping numbers: `JSON` itself, or a stand-in. */
export interface NumberSupport {
  rawJSON?: (text: string) => RawJSON
  isRawJSON?: (value: unknown) => boolean
}

type Reviver = (
  this: unknown,
  key: string,
  value: unknown,
  context?: { source?: string },
) => unknown

const parseWith = JSON.parse as (text: string, reviver?: Reviver) => unknown

const PLAIN_INTEGER = /^-?\d+$/
const LONGEST = 1000

/**
 * Whether `source`, which parses to `value`, is written as sent rather than
 * as `JSON.stringify(value)` would write it.
 */
export function keptAsSent(source: string, value: number): boolean {
  if (!Number.isFinite(value) || Object.is(value, -0)) return false
  if (source.length > LONGEST) return false
  const today = JSON.stringify(value)
  return (
    source !== today && PLAIN_INTEGER.test(source) === PLAIN_INTEGER.test(today)
  )
}

/**
 * Text that may hold a number `JSON.parse` would change: 16 or more digits,
 * a fraction ending in 0, an exponent, or a fraction with six leading zeros
 * (written as 1e-7 today). Anything else is parsed as it always was.
 */
const MAY_CHANGE = /\d(?:\.?\d){15}|\.\d*0(?!\d)|\d[eE]|\.0{6}/

// What the gateway routes messages by, kept plain numbers.
const ROUTING: readonly (readonly string[])[] = [
  ['id'],
  ['error', 'code'],
  ['params', 'progressToken'],
  ['params', '_meta', 'progressToken'],
  ['params', 'requestId'],
  ['params', 'progress'],
  ['params', 'total'],
]

/** The tools for one Node's support; the gateway uses `JSON`'s own. */
export function exactNumberTools(support: NumberSupport) {
  const { rawJSON, isRawJSON } = support
  // Both came with the reviver's `context.source`, in the same V8 release.
  const exact = typeof rawJSON === 'function' && typeof isRawJSON === 'function'

  const isRaw = (value: unknown): value is RawJSON => exact && isRawJSON!(value)

  const keeping: Reviver = (_key, value, context) =>
    typeof value === 'number' &&
    context?.source !== undefined &&
    keptAsSent(context.source, value)
      ? rawJSON!(context.source)
      : value

  /** A kept number as the double it is today; anything else as it is. */
  const plainNumber = (value: unknown): unknown =>
    isRaw(value) ? Number(value.rawJSON) : value

  const object = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !isRaw(value)
      ? (value as Record<string, unknown>)
      : undefined

  const routedPlain = (message: unknown) => {
    for (const path of ROUTING) {
      let holder = object(message)
      for (const key of path.slice(0, -1)) holder = object(holder?.[key])
      const last = path[path.length - 1]
      if (holder && isRaw(holder[last]))
        holder[last] = plainNumber(holder[last])
    }
  }

  /** Plain numbers where the gateway routes by them, in a message or a batch. */
  const routingPlain = <T>(parsed: T): T => {
    if (Array.isArray(parsed)) parsed.forEach(routedPlain)
    else routedPlain(parsed)
    return parsed
  }

  const holdsKept = (value: unknown): boolean =>
    isRaw(value) || Object.values(object(value) ?? {}).some(holdsKept)

  const withPlainNumbers = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withPlainNumbers)
    const holder = object(value)
    if (!holder) return plainNumber(value)
    return Object.fromEntries(
      Object.entries(holder).map(([key, field]) => [
        key,
        withPlainNumbers(field),
      ]),
    )
  }

  return {
    /** Whether this Node can keep numbers as sent. */
    exact,
    /** The reviver for a JSON body parser, where numbers can be kept. */
    reviver: exact ? keeping : undefined,
    plainNumber,
    routingPlain,
    /** `JSON.parse` for a message, keeping numbers as sent where it can. */
    parseMessage: (text: string): unknown =>
      exact && MAY_CHANGE.test(text)
        ? routingPlain(parseWith(text, keeping))
        : JSON.parse(text),
    /**
     * A copy of a message for code outside the gateway, with every number as
     * `JSON.parse` gives it, as such code has always seen.
     */
    plainCopy: <T>(message: T): T =>
      holdsKept(message)
        ? (withPlainNumbers(message) as T)
        : structuredClone(message),
  }
}

export const {
  exact: exactNumbers,
  reviver: numberReviver,
  plainNumber,
  routingPlain,
  parseMessage,
  plainCopy,
} = exactNumberTools(JSON as unknown as NumberSupport)

const UTF8_JSON = /^application\/json\s*(?:;\s*charset\s*=\s*"?utf-8"?\s*)?$/i

/**
 * The SDK's `handlePostMessage`, with the numbers of a UTF-8 JSON message
 * kept as sent where Node can. The SDK still reads the body, checks the
 * stream and the message, and words every refusal, in its own order: only
 * the message it hands on is swapped for the same text read exactly. Reading
 * the body here first and passing it in changed the refusals, and let the
 * stream close before the SDK looked at it.
 */
export function postSseMessage(
  transport: SSEServerTransport,
  req: IncomingMessage,
  res: ServerResponse,
  exact = exactNumbers,
): Promise<void> {
  if (!exact || !UTF8_JSON.test(req.headers['content-type'] ?? ''))
    return transport.handlePostMessage(req, res)
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => chunks.push(chunk))
  // As the SDK decodes it: UTF-8, without a byte order mark.
  const asSent = () =>
    parseMessage(
      Buffer.concat(chunks)
        .toString('utf8')
        .replace(/^\uFEFF/, ''),
    )
  const handleMessage: SSEServerTransport['handleMessage'] = (_, extra) =>
    transport.handleMessage(asSent(), extra)
  // The same transport for this one request, but for what it hands on.
  const reading = Object.create(transport, {
    handleMessage: { value: handleMessage },
  }) as SSEServerTransport
  return reading.handlePostMessage(req, res)
}
