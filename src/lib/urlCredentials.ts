import { isSensitiveHeader } from './headers.js'

/**
 * The URL as it may be logged: any user name and
 * password, and the value of every query parameter, are replaced. A key in
 * the query goes by any name (`?tavilyApiKey=`, `?code=`, `?sig=`), so only
 * the names are shown, and a part with no `=`, which may be the key itself,
 * is replaced whole. An upstream URL a config file wrote with a `${VAR}` in
 * it is shown as the file wrote it (see `parseUpstreamUrl`).
 */
export const redactUrl = (url: URL): string => {
  const text = writtenUrls.get(url)
  if (text !== undefined) return writtenUrl(text, url, queryNames)
  const parsed = new URL(url.href)
  if (parsed.username) parsed.username = 'redacted'
  if (parsed.password) parsed.password = 'redacted'
  if (parsed.search) parsed.search = queryNames(parsed.search)
  return parsed.href
}

/**
 * The URL as text a client is sent names it (an error over the MCP
 * connection, which a health check may also answer with): as every release
 * has written it, so that no client sees a change. Any user name and
 * password, and the values of query parameters with sensitive names
 * (`token`, `api_key`, …), are replaced; the log hides the rest.
 */
export const clientUrl = (url: URL): string => {
  const parsed = new URL(url.href)
  if (parsed.username) parsed.username = 'redacted'
  if (parsed.password) parsed.password = 'redacted'
  for (const key of new Set(parsed.searchParams.keys()))
    if (isSensitiveHeader(key)) parsed.searchParams.set(key, 'redacted')
  return parsed.href
}

// `?a=1&b` as `?a=redacted&redacted`.
const queryNames = (search: string) =>
  `?${search
    .slice(1)
    .split('&')
    .map((part) =>
      part.includes('=') ? `${part.split('=')[0]}=redacted` : 'redacted',
    )
    .join('&')}`

/**
 * A remote server named by its URL, as a sign-in shows it (the command
 * line's, which has no entry name): redacted as `redactUrl` does, and its
 * query shown as `?…`. What is sent (the URL, the `resource`) keeps the
 * query.
 */
export const signInName = (url: URL): string => {
  const shown = new URL(redactUrl(url))
  if (!shown.search) return shown.href
  shown.search = ''
  shown.hash = ''
  return `${shown.href}?…`
}

/**
 * The URL as `--printConfig` shows it: any user name and password, and the
 * whole query, replaced. That output gets pasted into issues, and a key goes
 * by any name (`?k=`, `?access=`) or by none (`?<the key>`). A URL with none
 * of these is returned as it was written; one a config file wrote with a
 * `${VAR}` in it, as the file wrote it (see `writtenUrl`).
 */
export const printedUrl = (url: string, written?: string): string => {
  const parsed = new URL(url)
  if (written !== undefined)
    return writtenUrl(written, parsed, () => '?redacted')
  if (!parsed.username && !parsed.password && !parsed.search) return url
  if (parsed.username) parsed.username = 'redacted'
  if (parsed.password) parsed.password = 'redacted'
  if (parsed.search) parsed.search = 'redacted'
  return parsed.href
}

// A URL as written: its scheme and slashes, the user name and password, the
// rest up to the query, the query, the fragment. Every part is optional, so
// any text matches.
const URL_PARTS =
  /^((?:[A-Za-z][\w+.-]*:)?[/\\]*)([^/\\?#]*@)?([^?#]*)(\?[^#]*)?(#.*)?$/s

// Upstream URLs a config file wrote with a `${VAR}` in them, as it wrote
// them: what `redactUrl` shows of them. Only the gateway's own URL objects
// are here, so what is sent is never changed.
const writtenUrls = new WeakMap<URL, string>()

const ONLY_VARIABLES = /^(?:\$\{(?:env:)?[A-Za-z_]\w*\})+$/

/**
 * A URL as a config file wrote it, `${VAR}`s and all, which hides what they
 * hold: its user name and password, and its query as `query` shows it,
 * still replaced. Should the text not have them where the URL it became
 * does (a `${VAR}` that holds the `?`, say), nothing of it is shown, unless
 * it is only `${VAR}`s, with no default, so nothing the file wrote.
 */
function writtenUrl(
  text: string,
  url: URL,
  query: (search: string) => string,
): string {
  const [, start, user, rest, search, fragment] = URL_PARTS.exec(text)!
  const hasUser = url.username !== '' || url.password !== ''
  const differs =
    hasUser !== (user !== undefined) ||
    (url.search !== '') !== (search !== undefined)
  if (differs && !ONLY_VARIABLES.test(text)) return '<redacted>'
  return `${start}${user === undefined ? '' : 'redacted@'}${rest}${search === undefined ? '' : query(search)}${fragment ?? ''}`
}

/**
 * The upstream URL, refused if it carries a user name or password.
 *
 * fetch refuses such a URL ("Request cannot be constructed from a URL that
 * includes credentials: <the whole URL>"), so it never connected, and that
 * message put the password in the log and, from the SSE bridge, in the error
 * sent to the stdio client. Failing at startup with the URL redacted says the
 * same thing without the password. Sending them as Basic auth instead would be
 * a new feature, parked with the CLI flags plan.
 */
export const parseUpstreamUrl = (
  url: string,
  /** A config file's values as it wrote them: see `Config.written`. */
  written?: Map<string, string>,
): URL => {
  const parsed = new URL(url)
  const text = written?.get(url)
  if (text !== undefined) writtenUrls.set(parsed, text)
  if (parsed.username || parsed.password)
    throw new Error(
      `Credentials in the upstream URL are not supported: ${redactUrl(parsed)}. Send them as a header instead, e.g. --header "Authorization: Basic <base64 of user:password>".`,
    )
  return parsed
}
