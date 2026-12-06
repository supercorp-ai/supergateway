import { Logger } from '../types.js'

type Level = 'info' | 'error'

/**
 * A logged value as plain JSON data.
 *
 * `JSON.stringify` alone writes an Error as `{}`, throws on a BigInt and
 * throws on a cycle. Each of those can reach the logger (a failed request's
 * error, a message that holds one), and the logger must never be what takes
 * the gateway down.
 */
const plain = (value: unknown, ancestors: object[] = []): unknown => {
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object' || value === null) return value
  if (ancestors.includes(value)) return '[Circular]'
  const inside = [...ancestors, value]
  if (value instanceof Error)
    // An absent code is undefined, which JSON leaves out.
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
      code: plain((value as NodeJS.ErrnoException).code, inside),
    }
  const json = (value as { toJSON?: () => unknown }).toJSON
  if (typeof json === 'function') return plain(json.call(value), inside)
  if (Array.isArray(value)) return value.map((item) => plain(item, inside))
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, plain(item, inside)]),
  )
}

/**
 * One log call as one line of JSON, with slog's keys.
 *
 * The string arguments are the message, as they are in the text format; any
 * other argument is data. A message that spans lines (a child's stderr) stays
 * on one, because JSON escapes the newlines. `server` names the config entry
 * the line is about, when the gateway serves more than one.
 */
export const jsonLine = (
  level: Level,
  args: unknown[],
  time = new Date(),
  server?: string,
): string => {
  const msg = args.filter((arg) => typeof arg === 'string').join(' ')
  const values = args.filter((arg) => typeof arg !== 'string')
  const entry = {
    time: time.toISOString(),
    level,
    msg,
    ...(server === undefined ? {} : { server }),
  }
  if (values.length === 0) return JSON.stringify(entry)
  try {
    return JSON.stringify({
      ...entry,
      data: plain(values.length === 1 ? values[0] : values),
    })
  } catch {
    // A getter or toJSON that throws. The message is still worth having.
    return JSON.stringify({ ...entry, data: '[Unserializable]' })
  }
}

/**
 * An info line a program can find by `event` without reading `msg`, which
 * stays the text a person reads. `data` is plain JSON already.
 */
export const jsonEvent = (
  event: string,
  msg: string,
  data: Record<string, unknown>,
  time = new Date(),
  server?: string,
): string =>
  JSON.stringify({
    time: time.toISOString(),
    level: 'info',
    msg,
    ...(server === undefined ? {} : { server }),
    event,
    data,
  })

/** Info and errors on the same streams the text format uses. */
export const jsonLogger = (
  outputTransport: string,
  server?: string,
): Logger => {
  // Looked up at each call, as before, so a console patched later is used.
  const out = (line: string) =>
    outputTransport === 'stdio' ? console.error(line) : console.log(line)
  return {
    info: (...args) => out(jsonLine('info', args, undefined, server)),
    error: (...args) =>
      console.error(jsonLine('error', args, undefined, server)),
    event: (name, msg, data) =>
      out(jsonEvent(name, msg, data, undefined, server)),
  }
}
