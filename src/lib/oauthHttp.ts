import { isIP } from 'node:net'
import { getVersion } from './getVersion.js'
import { isLoopback } from './loopbackHost.js'

/**
 * Every request OAuth makes on its own (discovery, registration, tokens,
 * device codes, keys) goes through here, never through the MCP transport's
 * fetch: it carries none of the headers configured for the upstream, which
 * are for the upstream's origin alone.
 *
 * - https only; http only for this machine (an authorization server in
 *   development).
 * - Redirects followed within one origin only, and at most a few.
 * - Sent as `supergateway/<version>`: firewalls in front of some servers
 *   turn away Node's own user agent.
 * - A time limit and a size cap: a URL learned from a server is chosen by
 *   that server, and may answer slowly or without end.
 */
export interface OAuthRequestOptions {
  /** ms for the whole exchange, body included. */
  timeout?: number
  /** Most bytes of body read. */
  maxBytes?: number
  signal?: AbortSignal
  /**
   * Headers for one origin only: the MCP server's own, which some put
   * behind an access gateway (Cloudflare Access) that its metadata is
   * behind too. Never `Authorization`.
   */
  originHeaders?: { origin: string; headers: Record<string, string> }
}

export interface OAuthResponse {
  status: number
  headers: Headers
  /** The body, if it was JSON (or a form, which some servers answer with). */
  body: Record<string, unknown> | undefined
  /** The URL that answered, after redirects. */
  url: URL
}

/** A request that could not be made, or an answer that cannot be used. */
export class OAuthHttpError extends Error {
  constructor(
    message: string,
    options?: ErrorOptions,
    /** The server could not be reached, or did not answer in time: try later. */
    readonly unreachable = false,
  ) {
    super(message, options)
    this.name = 'OAuthHttpError'
  }
}

/**
 * The server answered, but only that it cannot now (a 5xx, or 429): not a
 * refusal, and not a server that is gone. Try again later.
 */
export class OAuthBusyError extends OAuthHttpError {
  constructor(what: string, url: URL, status: number) {
    super(`The ${what} at ${url.origin} answered ${status}: try again later`)
    this.name = 'OAuthBusyError'
  }
}

/** Whether an answer only says "not now". */
export const busy = (status: number) => status === 429 || status >= 500

/** A redirect to another site, which OAuth does not follow. */
export class OAuthRedirectError extends OAuthHttpError {
  constructor(message: string) {
    super(message)
    this.name = 'OAuthRedirectError'
  }
}

/** How long any one request is waited for, in ms. */
export const REQUEST_TIMEOUT = 10000
const MAX_BYTES = 256 * 1024
const MAX_REDIRECTS = 5
// Statuses that send a client elsewhere; for a POST, only those that keep
// it a POST (the others would turn it into a GET without its form).
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const POST_REDIRECTS = new Set([307, 308])

export { isLoopback }

/**
 * Whether a host, as the URL parser spells it, is this machine: loopback
 * (`isLoopback`), the unspecified address (`0.0.0.0`, `[::]`), either one
 * as IPv4 in IPv6 (`[::ffff:7f00:1]`), or a name under `localhost`, which
 * resolvers keep here (RFC 6761). Only for refusing what a remote server
 * names: plain http stays allowed for loopback alone.
 */
function onThisMachine(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const mapped = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(host)
  // Its IPv4 address's first number and a dot, where it has one.
  const v4 = mapped
    ? `${parseInt(mapped[1], 16) >> 8}.`
    : isIP(host) === 4
      ? host
      : ''
  return (
    isLoopback(hostname) ||
    host.endsWith('.localhost') ||
    host === '::' ||
    v4.startsWith('127.') ||
    v4.startsWith('0.')
  )
}

/**
 * Text an authorization server wrote (its issuer, an `error` and its
 * description, `iss`) as it may be shown in a terminal or a log: control
 * characters (C0, DEL, C1) and invisible formatting (direction overrides,
 * line and paragraph separators) become spaces, so it cannot rewrite what
 * is shown around it.
 */
export const printable = (text: string) =>
  text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')

/**
 * The URL, if OAuth may use it for `what`: absolute, https or loopback http,
 * with no user name or password and no fragment. One learned `from` a
 * server's answer may point at this machine (`onThisMachine`) only if that
 * server is on it too: a remote server must not steer the gateway at local
 * services. One configured (no `from`) may point anywhere.
 */
export function oauthUrl(value: unknown, what: string, from?: URL): URL {
  let url: URL
  try {
    url = new URL(String(value))
  } catch {
    throw new OAuthHttpError(`The ${what} is not a URL: ${String(value)}`)
  }
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && isLoopback(url.hostname))
  )
    throw new OAuthHttpError(
      `The ${what} must use https (http only on this machine): ${url.href}`,
    )
  if (from && !onThisMachine(from.hostname) && onThisMachine(url.hostname))
    throw new OAuthHttpError(
      `The ${what} points at this machine, and ${from.origin} is not on it: ${url.href}`,
    )
  if (url.username || url.password)
    throw new OAuthHttpError(
      `The ${what} must not carry a user name: ${url.origin}`,
    )
  if (url.hash)
    throw new OAuthHttpError(
      `The ${what} must not have a fragment: ${url.href}`,
    )
  return url
}

/**
 * A document, such as metadata. One the server cannot give now (5xx, 429)
 * throws OAuthBusyError: it is not missing, and nothing is guessed instead.
 */
export async function getJson(
  url: URL,
  what: string,
  options: OAuthRequestOptions = {},
) {
  const answer = await request(url, what, { method: 'GET' }, options)
  if (busy(answer.status)) throw new OAuthBusyError(what, url, answer.status)
  return answer
}

export function postForm(
  url: URL,
  what: string,
  form: URLSearchParams,
  headers: Record<string, string> = {},
  options: OAuthRequestOptions = {},
) {
  return request(
    url,
    what,
    {
      method: 'POST',
      headers: {
        ...headers,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    },
    options,
  )
}

export function postJson(
  url: URL,
  what: string,
  json: unknown,
  options: OAuthRequestOptions = {},
) {
  return request(
    url,
    what,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(json),
    },
    options,
  )
}

async function request(
  start: URL,
  what: string,
  init: { method: string; headers?: Record<string, string>; body?: string },
  options: OAuthRequestOptions,
): Promise<OAuthResponse> {
  const timeout = options.timeout ?? REQUEST_TIMEOUT
  const deadline = AbortSignal.timeout(timeout)
  const limits = {
    timeout,
    deadline,
    maxBytes: options.maxBytes ?? MAX_BYTES,
    originHeaders: options.originHeaders,
  }
  if (!options.signal) return send(start, what, init, deadline, limits)
  const { signal, done } = either(options.signal, deadline)
  try {
    return await send(start, what, init, signal, limits)
  } finally {
    done()
  }
}

interface Limits {
  timeout: number
  deadline: AbortSignal
  maxBytes: number
  originHeaders?: OAuthRequestOptions['originHeaders']
}

const withoutAuthorization = (headers: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(headers).filter(
      ([name]) => name.toLowerCase() !== 'authorization',
    ),
  )

async function send(
  start: URL,
  what: string,
  init: { method: string; headers?: Record<string, string>; body?: string },
  signal: AbortSignal,
  { timeout, deadline, maxBytes, originHeaders }: Limits,
): Promise<OAuthResponse> {
  const follows = init.method === 'GET' ? REDIRECTS : POST_REDIRECTS
  let url = start
  for (let redirects = 0; ; redirects++) {
    let response: Response
    try {
      response = await fetch(url, {
        ...init,
        headers: {
          accept: 'application/json',
          'user-agent': userAgent(),
          ...(originHeaders?.origin === url.origin &&
            withoutAuthorization(originHeaders.headers)),
          ...init.headers,
        },
        redirect: 'manual',
        signal,
      })
    } catch (error) {
      throw failed(what, url, error, timeout, deadline)
    }
    const location = response.headers.get('location')
    if (follows.has(response.status) && location) {
      await response.body!.cancel()
      const next = new URL(location, url)
      if (next.origin !== start.origin)
        throw new OAuthRedirectError(
          `The ${what} at ${start.origin} redirected to another site (${next.origin}); OAuth follows redirects only within one site`,
        )
      if (redirects === MAX_REDIRECTS)
        throw new OAuthHttpError(
          `The ${what} at ${start.href} redirected too many times`,
        )
      url = next
      continue
    }
    let text: string
    try {
      text = await readCapped(response, maxBytes)
    } catch (error) {
      if (error instanceof OAuthHttpError)
        throw new OAuthHttpError(`The ${what} at ${url.href} ${error.message}`)
      throw failed(what, url, error, timeout, deadline)
    }
    return {
      status: response.status,
      headers: response.headers,
      body: parseBody(response.headers.get('content-type'), text),
      url,
    }
  }
}

// Aborts when either does, until `done`, which stops listening to the
// caller's signal (it may outlive many requests). AbortSignal.any is Node
// 20.3+; this works on every Node 20. The deadline is never already aborted
// here.
function either(signal: AbortSignal, deadline: AbortSignal) {
  if (signal.aborted) return { signal, done: () => {} }
  const controller = new AbortController()
  const stop = () => controller.abort(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  deadline.addEventListener('abort', () => controller.abort(deadline.reason), {
    once: true,
  })
  return {
    signal: controller.signal,
    done: () => signal.removeEventListener('abort', stop),
  }
}

// The body as text, refused past `max` bytes without reading the rest.
async function readCapped(response: Response, max: number) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > max) {
      await reader.cancel()
      throw new OAuthHttpError(`answered with more than ${max} bytes`)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

// JSON (or `+json`), or a form: GitHub's token endpoint answers with one
// unless asked for JSON, and some servers ignore the asking. Anything else,
// an HTML page from a firewall or a login wall among them, is no body.
function parseBody(type: string | null, text: string) {
  const media = (type ?? '').split(';')[0].trim().toLowerCase()
  if (media === 'application/json' || media.endsWith('+json')) {
    try {
      const json: unknown = JSON.parse(text)
      return json && typeof json === 'object' && !Array.isArray(json)
        ? (json as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  if (media === 'application/x-www-form-urlencoded')
    return Object.fromEntries(new URLSearchParams(text))
  return undefined
}

const TLS_CODES = new Set([
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_UNTRUSTED',
])

// Why a request failed, in words that say what to do about it.
function failed(
  what: string,
  url: URL,
  error: unknown,
  timeout: number,
  deadline: AbortSignal,
) {
  if (deadline.aborted)
    return new OAuthHttpError(
      `The ${what} at ${url.origin} did not answer within ${timeout} ms${proxyHint()}`,
      { cause: error },
      true,
    )
  const code = String(
    (error as { cause?: { code?: unknown } }).cause?.code ?? '',
  )
  if (TLS_CODES.has(code))
    return new OAuthHttpError(
      `The ${what} at ${url.origin} has a certificate this machine does not trust (${code}). Behind a company proxy, start supergateway with NODE_EXTRA_CA_CERTS set to its certificate file, or NODE_USE_SYSTEM_CA=1`,
      { cause: error },
    )
  return new OAuthHttpError(
    `Could not reach the ${what} at ${url.origin}: ${(error as Error).message}${proxyHint()}`,
    { cause: error },
    true,
  )
}

/**
 * Whether a proxy is set that `fetch` will not use: Node's fetch follows
 * HTTPS_PROXY only when told to (NODE_USE_ENV_PROXY, Node 22.21+ / 24+).
 */
export function proxyIgnored(
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv,
) {
  const proxy = env.HTTPS_PROXY ?? env.https_proxy
  if (!proxy) return undefined
  if (env.NODE_USE_ENV_PROXY === '1' || execArgv.includes('--use-env-proxy'))
    return undefined
  return env.HTTPS_PROXY === undefined ? 'https_proxy' : 'HTTPS_PROXY'
}

// Said with a request that could not be made or was not answered: a proxy
// set for the shell that Node's fetch passes by is the likely reason.
function proxyHint() {
  const name = proxyIgnored()
  return name
    ? `. ${name} is set, but Node uses it only with NODE_USE_ENV_PROXY=1 (Node 22.21+ or 24+)`
    : ''
}

let agent: string | undefined
const userAgent = () => (agent ??= `supergateway/${getVersion()}`)
