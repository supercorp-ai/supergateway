import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { cliForEntry, type EntryOAuth } from './config/cliForEntry.js'
import { loadConfig, type Config } from './config/configFile.js'
import {
  mergeOAuth,
  readOAuth,
  type OAuthBlock,
} from './config/oauthSettings.js'
import {
  flagProblems,
  OAUTH_FLAGS,
  oauthWritten,
  VISIBLE_SECRET,
} from './config/cliAuth.js'
import { parseCli } from './cli.js'
import { parseLoginArguments, unknownLoginOptions } from './loginArguments.js'
import { headers as headersOf } from './lib/headers.js'
import { authServerAt, covers } from './lib/oauthDiscovery.js'
import type { GrantValue } from './lib/oauthGrant.js'
import { isLoopback, OAuthHttpError, REQUEST_TIMEOUT } from './lib/oauthHttp.js'
import {
  OAuthLoginError,
  type LoginMethod,
  type LoginPrompt,
} from './lib/oauthLogin.js'
import { forgetUser } from './lib/connectPage.js'
import { defaultOAuthDir, FileOAuthStorage } from './lib/oauthStorage.js'
import { OAuthTokenError } from './lib/oauthTokens.js'
import { openBrowser } from './lib/openBrowser.js'
import { redirectSafeFetch } from './lib/redirects.js'
import {
  localLogins,
  loginsOf,
  mayPass,
  revokeGrant,
  signOut,
  UpstreamAuth,
} from './lib/upstreamAuth.js'
import {
  parseUpstreamUrl,
  redactUrl,
  signInName,
} from './lib/urlCredentials.js'
import { userId } from './lib/principal.js'
import type { Logger } from './types.js'

/**
 * `supergateway oauth login` and `supergateway oauth logout`: sign in to a
 * remote server ahead of time (on a machine with a browser, or on a server
 * with a code or a pasted address), and keep the grant where the gateway
 * finds it; or sign out of one.
 *
 * Exit codes: 0 done; 3 the login needs a terminal and there is none; 4 the
 * authorization server refused (the user, or the request); 75 the server
 * could not be reached or answer, so try again later; 1 anything else.
 */
// A user's id (see userId): never `local`, the gateway's own logins.
const USER_ID = /^user:[0-9a-f]{64}$/

// The ways `oauth login --oauthLoginMethod` signs in: `hosted` is the gateway's
// connect page. `auto` is the gateway's default, and means here what it
// does there: a browser, the address printed either way.
const LOGIN_METHODS = ['auto', 'browser', 'paste', 'print', 'device']

export const EXIT = {
  done: 0,
  failed: 1,
  needsTerminal: 3,
  refused: 4,
  tryLater: 75,
} as const

/** Where the command reads, writes and finds things. */
export interface CommandIo {
  env: NodeJS.ProcessEnv
  stdin: Readable & { isTTY?: boolean }
  stderr: { write(text: string): unknown }
  readFile(path: string): string
  /** Opens the address in a browser; the system's unless given. */
  openBrowser?(url: string): Promise<boolean>
  /** Stops the command (a signal): a login under way is cancelled. */
  signal?: AbortSignal
  /** For the requests to the remote server itself. */
  fetch?: typeof fetch
  /** How long each request to it is waited for, in ms (10 s). */
  requestTimeout?: number
}

export const USAGE = `Usage:
  supergateway oauth login <name|url> [--config file] [--oauthLoginMethod method] [--oauthDir dir] [--oauth...]
  supergateway oauth logout <name|url> [--config file] [--oauthDir dir] [--oauth...]
  supergateway oauth logout --prune --config file [--oauthDir dir]
  supergateway oauth logout <name|url|--all> --user <issuer> <subject> [--config file] [--oauthDir dir]
  supergateway oauth logout <name|url|--all> --principal <id> [--config file] [--oauthDir dir]

<name> is a server in the --config file ("entry/server" for one combined
under an entry); <url> is a remote server's URL, signed in to with the file's
top-level "oauth" settings, if a file is given, else with the gateway's
--oauth<Field> flags (see supergateway --help), given as the gateway is.

  --oauthLoginMethod
                login: how to sign in, as the gateway's flag says: auto
                (as there, a browser), browser, paste (open nothing: print
                the address, and read back the one the browser ends at;
                needs a terminal), print (open nothing, and wait for the
                browser to come back) or device (a code entered on the
                server's own page). Unless given, as the file says, else
                browser
  --oauthDir    where logins are kept (default: as the gateway's)
  --prune       logout: remove the logins of every server not in the file
  --user        logout: remove one user's logins, kept for a server that
                signs in each user, and their links on the connect page:
                the issuer of their access tokens, and the subject they
                name them by ("sub", or "jwt.principalClaim")
  --principal   logout: the same, by the user's id, as hooks are given it
  --all         logout --user, --principal: of every server
`

// `supergateway oauth` without a command it knows.
export const OAUTH_USAGE = `Usage:
  supergateway oauth login <name|url> [options]
  supergateway oauth logout <name|url> [options]

supergateway oauth login --help says more.
`

/**
 * Runs `supergateway oauth …` (`args` the words after `oauth`): `login` or
 * `logout`, else says how to use it, as login's usage errors do (exit 1).
 */
export async function runOAuthCommand(
  args: string[],
  io: CommandIo,
): Promise<number> {
  const [command] = args
  if (command === 'login' || command === 'logout')
    return runLoginCommand(args, io)
  if (command === '-h' || command === '--help') {
    io.stderr.write(OAUTH_USAGE)
    return EXIT.done
  }
  io.stderr.write(
    `Error: ${command === undefined ? 'oauth takes a command: login or logout' : `Unknown command oauth ${command}`}\n\n${OAUTH_USAGE}`,
  )
  return EXIT.failed
}

/** Runs `login` or `logout` (`args[0]`), and says how it ended. */
export async function runLoginCommand(
  args: string[],
  io: CommandIo,
): Promise<number> {
  const [command, ...rest] = args
  const say = (line: string) => io.stderr.write(`${line}\n`)
  const parsed = parseLoginArguments(rest)
  // Only when called directly: from the CLI, another option makes it the
  // gateway's command line (isOAuthCommand).
  const unknown = unknownLoginOptions(parsed)
  // How to sign in is the command's own, with --config or without; the
  // other --oauth flags are a URL's settings.
  const oauthFlags = ['oauth', ...Object.keys(OAUTH_FLAGS)].filter(
    (key) => key !== 'oauthLoginMethod' && parsed[key] !== undefined,
  )
  const loginOnly = ['oauthLoginMethod'].filter(
    (key) => command === 'logout' && parsed[key] !== undefined,
  )
  const method = parsed.oauthLoginMethod as string | undefined
  const logoutOnly = ['prune', 'user', 'principal', 'all'].filter(
    (key) => command === 'login' && parsed[key] !== undefined,
  )
  if (parsed.help) {
    io.stderr.write(USAGE)
    return EXIT.done
  }
  const targets = parsed._.map(String)
  const user = parsed.user as string[] | undefined
  const someone = user !== undefined || parsed.principal !== undefined
  const problem = unknown.length
    ? `Unknown option --${unknown[0]}`
    : loginOnly.length
      ? `--${loginOnly[0]} is for oauth login`
      : logoutOnly.length
        ? `--${logoutOnly[0]} is for oauth logout`
        : parsed.oauthDir === ''
          ? '--oauthDir: Expected a non-empty string'
          : method !== undefined && !LOGIN_METHODS.includes(method)
            ? '--oauthLoginMethod takes auto, browser, paste, print or device'
            : oauthFlags.length && parsed.config !== undefined
              ? `--${oauthFlags[0]} is for a URL signed in to without --config: set "oauth" in the file instead`
              : oauthFlags.length && someone
                ? `--${oauthFlags[0]} is for the gateway's own logins: not with --user or --principal`
                : user !== undefined && parsed.principal !== undefined
                  ? '--user and --principal name one user: give one'
                  : user !== undefined &&
                      (user.length !== 2 || user.some((one) => one === ''))
                    ? "--user takes the issuer of the user's access tokens, then their subject"
                    : parsed.principal !== undefined &&
                        !USER_ID.test(parsed.principal as string)
                      ? '--principal takes a user\'s id, as hooks are given it ("user:" and 64 hex digits); without --user or --principal, oauth logout removes the gateway\'s own logins'
                      : someone && parsed.prune
                        ? "--prune is for the gateway's own logins: not with --user or --principal"
                        : parsed.all && !someone
                          ? "--all is for one user's logins: with --user or --principal"
                          : parsed.all && targets.length
                            ? "--all removes the user's logins of every server: name none"
                            : parsed.prune
                              ? targets.length
                                ? '--prune removes the logins of every server not in the file: name none'
                                : parsed.config === undefined
                                  ? '--prune needs --config'
                                  : undefined
                              : targets.length !== 1 && !parsed.all
                                ? `oauth ${command} takes one server: its name in --config, or its URL`
                                : undefined
  if (problem) {
    say(`Error: ${problem}\n\n${USAGE}`)
    return EXIT.failed
  }
  // What the libraries log here is only ever a warning (a header ignored, a
  // redirect followed bare, a server not listed): said as the others are.
  const warn = (...parts: unknown[]) =>
    say(`Warning: ${parts.map(String).join(' ')}`)
  const logger: Logger = { info: warn, error: warn }
  let config: Config | undefined
  if (parsed.config !== undefined) {
    const loaded = readConfig(String(parsed.config), io)
    for (const warning of loaded.warnings) say(`Warning: ${warning}`)
    if ('error' in loaded) {
      say(loaded.error)
      return EXIT.failed
    }
    config = loaded.config
  }
  const given =
    (parsed.oauthDir as string | undefined) ?? config?.gateway.oauthDir
  const oauthDir =
    given ?? io.env.SUPERGATEWAY_OAUTH_DIR ?? defaultOAuthDir(io.env)
  const storage = new FileOAuthStorage(oauthDir)
  if (parsed.prune) {
    // What this file does not name may be another file's: only in a
    // directory given for it (the environment's is often every gateway's
    // on the host), and not one of the shared ones by another name.
    const shared = [io.env.SUPERGATEWAY_OAUTH_DIR, defaultOAuthDir(io.env)]
    if (
      given === undefined ||
      shared.some((one) => one !== undefined && sameDirectory(given, one))
    ) {
      say(
        `Error: --prune removes every login kept in its token directory that ${String(parsed.config)} does not name, and ${oauthDir} may be shared by every supergateway on this machine. Give this file its own: set "oauthDir" in it, or pass --oauthDir`,
      )
      return EXIT.failed
    }
    return prune(config!, storage, say, logger, io.signal)
  }
  // One user's logins, by their id: as the gateway names them.
  const principal = user
    ? userId(user[0], user[1])
    : (parsed.principal as string | undefined)
  if (principal !== undefined && parsed.all)
    return logoutUser(storage, principal, undefined, say, io.signal)
  // A URL's sign-in, as a gateway run with these flags has it.
  const flags = oauthWritten(parsed, new Set(oauthFlags), io.env)
  if (oauthFlags.includes('oauthClientSecret'))
    say(`Warning: ${VISIBLE_SECRET}`)
  for (const warning of flags.warnings) say(`Warning: ${warning}`)
  const merged =
    flags.written &&
    mergeOAuth(undefined, readOAuth(flags.written, ['oauth'], []), ['oauth'])
  const flagged = merged && {
    ...merged,
    problems: flagProblems(merged.problems),
  }
  const target = targetOf(
    targets[0],
    config,
    String(parsed.config),
    logger,
    flagged,
  )
  if ('error' in target) {
    say(`Error: ${target.error}`)
    return EXIT.failed
  }
  if (principal !== undefined)
    return logoutUser(
      storage,
      principal,
      { url: target.url.href, server: target.oauth.server },
      say,
      io.signal,
    )
  const { url, sse, headers, oauth } = target
  const auth = new UpstreamAuth({
    url,
    headers,
    logger,
    oauth,
    storage,
    openBrowser: io.openBrowser ?? openBrowser,
  })
  const send = reaching(
    url,
    redirectSafeFetch(headers, logger, io.fetch),
    io.requestTimeout ?? REQUEST_TIMEOUT,
  )
  try {
    if (command === 'logout') {
      const out = await auth.logout({ send, signal: io.signal, sse })
      for (const warning of out.warnings) say(`Warning: ${warning}`)
      // Nothing removed, with a warning, is not known to be logged out.
      say(
        out.removed
          ? `Logged out of ${oauth.server}`
          : out.warnings.length
            ? `Nothing removed for ${oauth.server}`
            : `Not logged in to ${oauth.server}: nothing to remove`,
      )
      return EXIT.done
    }
    const terminal = io.stdin.isTTY === true
    const method = methodOf(parsed, oauth)
    if (!terminal && needsTerminal(method, oauth)) {
      say(
        `Error: signing in to ${oauth.server} this way needs the address the browser ends at pasted back, and there is no terminal to paste into. Run it in a terminal, or sign in with --oauthLoginMethod device`,
      )
      return EXIT.needsTerminal
    }
    const got = await auth.loginNow({
      method,
      send,
      sse,
      signal: io.signal,
      onPrompt: (prompt) => void say(promptText(prompt, oauth.server)),
      ...(terminal && { readAnswer: (signal) => readLine(io.stdin, signal) }),
    })
    say(
      `Logged in to ${oauth.server} at ${got.issuer}${got.expiresAt === undefined ? '' : `; the token is good until ${new Date(got.expiresAt).toISOString()}`}. Kept in ${storage.dir}`,
    )
    return EXIT.done
  } catch (error) {
    say(`Error: ${(error as Error).message}`)
    return exitCodeOf(error)
  }
}

function readConfig(file: string, io: CommandIo) {
  let text: string
  try {
    text = io.readFile(file)
  } catch (error) {
    return {
      warnings: [],
      error: `Error: Cannot read ${file}: ${(error as Error).message}`,
    }
  }
  return loadConfig(file, text, io.env)
}

interface Target {
  url: URL
  /** Asked over SSE, as the gateway asks it. */
  sse: boolean
  headers: Record<string, string>
  oauth: EntryOAuth
}

/**
 * The remote server a name or URL means, with what the gateway would send
 * it and how it would sign in: exactly as a running gateway has them, so
 * the grant is the one it uses.
 */
export function targetOf(
  given: string,
  config: Config | undefined,
  file: string,
  logger: Logger,
  flagged?: OAuthBlock,
): Target | { error: string } {
  const servers = config ? remotesOf(config, logger) : []
  if (/^https?:\/\//i.test(given)) {
    let url: URL
    try {
      url = parseUpstreamUrl(given)
    } catch (error) {
      return { error: (error as Error).message }
    }
    const named = servers.find((one) => one.url.href === url.href)
    if (named) return signsIn(named, file)
    // A server no entry names: the top level's defaults, the command
    // line's (never both), or none.
    const block = flagged ??
      mergeOAuth(config?.oauth, undefined, ['oauth']) ?? {
        settings: {},
        problems: [],
      }
    return {
      url,
      sse: false,
      headers: {},
      oauth: {
        ...block,
        server: signInName(url),
        oauthDir: config?.gateway.oauthDir,
      },
    }
  }
  if (!config)
    return {
      error: `"${given}" is no URL; to name a server, give the file it is in with --config`,
    }
  const named = servers.find((one) => one.name === given)
  if (named) return signsIn(named, file)
  const local = config.entries.some((entry) => entry.name === given)
  return {
    error: local
      ? `${given} in ${file} runs a server of its own; only a remote one (a "url") is signed in to`
      : `${file} has no server ${given}${servers.length ? `; it has ${servers.map((one) => one.name).join(', ')}` : ''}`,
  }
}

interface Remote {
  name: string
  url: URL
  sse: boolean
  headers: Record<string, string>
  oauth?: EntryOAuth
}

// Every remote server the file names, as the gateway runs it: an entry's
// own, and each of a combined entry's as `entry/server`.
function remotesOf(config: Config, logger: Logger): Remote[] {
  return config.entries.flatMap((entry): Remote[] => {
    const run = cliForEntry(config, entry, [], [])
    if (run.members)
      return run.members.flatMap(({ name, upstream }) =>
        upstream
          ? [
              {
                name: `${entry.name}/${name}`,
                url: new URL(upstream.url),
                sse: upstream.type === 'sse',
                headers: upstream.headers,
                oauth: upstream.oauth,
              },
            ]
          : [],
      )
    const argv = parseCli(run.args, { library: true })
    const url = argv.sse ?? argv.streamableHttp
    if (url === undefined) return []
    return [
      {
        name: entry.name,
        url: new URL(url),
        sse: argv.sse !== undefined,
        headers: headersOf({
          argv: argv as Parameters<typeof headersOf>[0]['argv'],
          logger,
        }),
        oauth: run.oauth,
      },
    ]
  })
}

const signsIn = (remote: Remote, file: string): Target | { error: string } =>
  remote.oauth
    ? {
        url: remote.url,
        sse: remote.sse,
        headers: remote.headers,
        oauth: remote.oauth,
      }
    : {
        error: `${remote.name} in ${file} does not sign in: give it "oauth": {} (or set "oauth" at the top level)`,
      }

// How the user signs in: as the command line says, else as configured.
function methodOf(
  parsed: Record<string, unknown>,
  oauth: EntryOAuth,
): LoginMethod {
  if (parsed.oauthLoginMethod === 'auto') return 'browser'
  if (parsed.oauthLoginMethod !== undefined)
    return parsed.oauthLoginMethod as LoginMethod
  const configured = oauth.settings.loginMethod
  return configured === 'device' ||
    configured === 'paste' ||
    configured === 'print'
    ? configured
    : 'browser'
}

// Whether the login can only be completed by pasting an address back: no
// browser is to be opened, or the browser is sent to another machine.
function needsTerminal(method: LoginMethod, oauth: EntryOAuth) {
  const { grant, redirectUrl } = oauth.settings
  if (grant === 'client_credentials' || method === 'device') return false
  if (method === 'paste') return true
  if (redirectUrl === undefined) return false
  const redirect = new URL(redirectUrl)
  return !(redirect.protocol === 'http:' && isLoopback(redirect.hostname))
}

// What the user is shown, on stderr: never a secret, only where to go.
function promptText(prompt: LoginPrompt, server: string) {
  const where = prompt.userCode
    ? `open ${prompt.verificationUriComplete ?? prompt.url}, and check that it shows the code ${prompt.userCode}`
    : `open ${prompt.url}`
  if (prompt.runByAnother)
    return `Another supergateway is signing in to ${prompt.issuer} for ${server}; to complete it, ${where}`
  const paste =
    prompt.method === 'paste'
      ? '\nThen paste here the whole address the browser ends at:'
      : ''
  return `Sign in to ${prompt.issuer} for ${server}: ${where}${paste}`
}

// The first line typed, or nothing once the login stops waiting.
function readLine(input: Readable, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    const lines = createInterface({ input, terminal: false })
    const stop = () => {
      lines.close()
      reject(signal.reason)
    }
    signal.addEventListener('abort', stop, { once: true })
    lines.on('line', (line) => {
      if (!line.trim()) return
      signal.removeEventListener('abort', stop)
      lines.close()
      resolve(line)
    })
  })
}

/**
 * Requests to the remote server, each waited for `timeout` ms at most. One
 * that cannot be made, or is not answered in time, is unreachable: "try
 * later". One the command was stopped during is only stopped. Exported for
 * tests.
 */
export function reaching(
  url: URL,
  send: ReturnType<typeof redirectSafeFetch>,
  timeout: number,
) {
  return async (input: string | URL, init: RequestInit = {}) => {
    const deadline = AbortSignal.timeout(timeout)
    try {
      return await send(input, {
        ...init,
        signal: either(deadline, init.signal),
      })
    } catch (error) {
      if (init.signal?.aborted) throw init.signal.reason
      throw new OAuthHttpError(
        `Could not reach ${redactUrl(url)}: ${deadline.aborted ? `it did not answer within ${timeout} ms` : (error as Error).message}`,
        { cause: error },
        true,
      )
    }
  }
}

// A signal that aborts when either does (AbortSignal.any needs Node 20.3).
function either(one: AbortSignal, other: AbortSignal | null | undefined) {
  if (!other) return one
  if (other.aborted) return other
  const both = new AbortController()
  one.addEventListener('abort', () => both.abort(one.reason), { once: true })
  other.addEventListener('abort', () => both.abort(other.reason), {
    once: true,
  })
  return both.signal
}

// Whether two paths are one directory: by identity where both exist, so a
// symbolic link or another spelling (case, on a file system that ignores
// it) is the same; else by their resolved paths.
function sameDirectory(one: string, other: string) {
  try {
    // Its device and file number, together: what names it on this machine.
    const identity = (path: string) => {
      const { dev, ino } = statSync(path, { bigint: true })
      return `${dev}:${ino}`
    }
    return identity(one) === identity(other)
  } catch {
    return resolve(one) === resolve(other)
  }
}

/** The exit code a failed login ends with. */
export function exitCodeOf(error: unknown): number {
  if (error instanceof OAuthLoginError) {
    if (error.failure === 'denied' || error.failure === 'refused')
      return EXIT.refused
    return error.failure === 'failed' && mayPass(error.cause)
      ? EXIT.tryLater
      : EXIT.failed
  }
  if (error instanceof OAuthTokenError)
    return mayPass(error) ? EXIT.tryLater : EXIT.refused
  return mayPass(error) ? EXIT.tryLater : EXIT.failed
}

/**
 * Removes every login kept for a server the file no longer names (with
 * `oauth`), revoking its tokens where the server offers it.
 */
async function prune(
  config: Config,
  storage: FileOAuthStorage,
  say: (line: string) => void,
  logger: Logger,
  signal?: AbortSignal,
) {
  const urls = remotesOf(config, logger)
    .filter((one) => one.oauth)
    .map((one) => one.url.href)
  try {
    let removed = 0
    for (const one of await localLogins(storage)) {
      if (urls.some((url) => covers(one.key.resource, url))) continue
      const out = await signOut(
        storage,
        one,
        (grant) => revokeKept(one.key.issuer, grant, storage),
        signal,
      )
      for (const warning of out.warnings) say(`Warning: ${warning}`)
      if (!out.removed) continue
      removed++
      say(
        `Removed the ${one.kind === 'grant' ? 'login' : 'login under way'} for ${one.key.resource} at ${one.key.issuer}`,
      )
    }
    say(removed ? `Removed ${removed}` : 'Nothing to remove')
    return EXIT.done
  } catch (error) {
    say(`Error: ${(error as Error).message}`)
    return EXIT.failed
  }
}

/**
 * Removes one user's logins (`principal`, their id), revoking their tokens
 * where the server offers it, and their links and sign-ins on the connect
 * page: of one server (`only`), or of every one. For a user who is to have
 * none (gone, or asking to be forgotten).
 */
async function logoutUser(
  storage: FileOAuthStorage,
  principal: string,
  only: { url: string; server: string } | undefined,
  say: (line: string) => void,
  signal?: AbortSignal,
) {
  try {
    let removed = 0
    for (const one of await loginsOf(storage, principal)) {
      if (only && !covers(one.key.resource, only.url)) continue
      const out = await signOut(
        storage,
        { kind: one.kind, key: one.key },
        (grant) => revokeKept(one.key.issuer, grant, storage),
        signal,
      )
      for (const warning of out.warnings) say(`Warning: ${warning}`)
      if (!out.removed) continue
      removed++
      say(
        `Removed the ${one.kind === 'grant' ? 'login' : 'login under way'} for ${one.key.resource} at ${one.key.issuer}`,
      )
    }
    const page = await forgetUser(storage, principal, only?.server)
    if (page) say(`Removed ${page} of their links and sign-ins`)
    say(
      removed + page
        ? `Removed ${removed + page}`
        : 'Nothing kept for that user to remove',
    )
    return EXIT.done
  } catch (error) {
    say(`Error: ${(error as Error).message}`)
    return EXIT.failed
  }
}

// Revokes a grant no entry uses any more, with what is known of it: its
// server's metadata and the client it was issued to, if this gateway
// registered it; else as a public client.
async function revokeKept(
  issuer: string,
  grant: GrantValue,
  storage: FileOAuthStorage,
) {
  const server = await authServerAt(issuer)
  return server
    ? revokeGrant(server, grant, {}, storage)
    : [
        `${issuer} publishes no metadata, so no way to revoke tokens: they are removed here, and stay good there until they expire`,
      ]
}
