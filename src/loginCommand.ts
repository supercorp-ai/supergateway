import { createInterface } from 'node:readline'
import { Parser } from 'yargs/helpers'
import type { Readable } from 'node:stream'
import { cliForEntry, type EntryOAuth } from './config/cliForEntry.js'
import { loadConfig, type Config } from './config/configFile.js'
import { mergeOAuth } from './config/oauthSettings.js'
import { parseCli } from './cli.js'
import { headers as headersOf } from './lib/headers.js'
import { grantClient } from './lib/oauthClient.js'
import { authServerAt, covers } from './lib/oauthDiscovery.js'
import type { GrantValue } from './lib/oauthGrant.js'
import { isLoopback, OAuthHttpError } from './lib/oauthHttp.js'
import {
  OAuthLoginError,
  type LoginMethod,
  type LoginPrompt,
} from './lib/oauthLogin.js'
import { defaultOAuthDir, FileOAuthStorage } from './lib/oauthStorage.js'
import { OAuthTokenError, revokeToken } from './lib/oauthTokens.js'
import { openBrowser } from './lib/openBrowser.js'
import { redirectSafeFetch } from './lib/redirects.js'
import { UpstreamAuth } from './lib/upstreamAuth.js'
import { parseUpstreamUrl, redactUrl } from './lib/urlCredentials.js'
import type { Logger } from './types.js'

/**
 * `supergateway login` and `supergateway logout`: sign in to a remote
 * server ahead of time (on a machine with a browser, or on a server with a
 * code or a pasted address), and keep the grant where the gateway finds it;
 * or sign out of one.
 *
 * Exit codes: 0 done; 3 the login needs a terminal and there is none; 4 the
 * authorization server refused (the user, or the request); 75 the server
 * could not be reached or answer, so try again later; 1 anything else.
 */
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
}

export const USAGE = `Usage:
  supergateway login <name|url> [--config file] [--noBrowser] [--deviceCode] [--tokenDir dir]
  supergateway logout <name|url> [--config file] [--tokenDir dir]
  supergateway logout --prune --config file [--tokenDir dir]

<name> is a server in the --config file ("entry/server" for one combined
under an entry); <url> is a remote server's URL, signed in to with the file's
top-level "oauth" settings, if a file is given.

  --noBrowser   open nothing: print the address, and read back the one the
                browser ends at (needs a terminal)
  --deviceCode  sign in with a code entered on the server's own page
  --tokenDir    where logins are kept (default: as the gateway's)
  --prune       logout: remove the logins of every server not in the file
`

const OPTIONS = {
  string: ['config', 'tokenDir'],
  boolean: ['noBrowser', 'deviceCode', 'prune', 'help'],
}

/** Runs `login` or `logout` (`args[0]`), and says how it ended. */
export async function runLoginCommand(
  args: string[],
  io: CommandIo,
): Promise<number> {
  const [command, ...rest] = args
  const say = (line: string) => io.stderr.write(`${line}\n`)
  // `--no-browser` is `--noBrowser`, not "browser: false".
  const parsed = Parser(rest, {
    ...OPTIONS,
    alias: { help: ['h'] },
    configuration: {
      'strip-dashed': true,
      'strip-aliased': true,
      'boolean-negation': false,
    },
  })
  const known = new Set(['_', ...OPTIONS.string, ...OPTIONS.boolean])
  const unknown = Object.keys(parsed).filter((key) => !known.has(key))
  const loginOnly = ['noBrowser', 'deviceCode'].filter(
    (key) => command === 'logout' && parsed[key] !== undefined,
  )
  const pruneHere = command === 'login' && parsed.prune !== undefined
  if (parsed.help) {
    io.stderr.write(USAGE)
    return EXIT.done
  }
  const targets = parsed._.map(String)
  const problem = unknown.length
    ? `Unknown option --${unknown[0]}`
    : loginOnly.length
      ? `--${loginOnly[0]} is for login`
      : pruneHere
        ? '--prune is for logout'
        : parsed.prune
          ? targets.length
            ? '--prune removes the logins of every server not in the file: name none'
            : parsed.config === undefined
              ? '--prune needs --config'
              : undefined
          : targets.length !== 1
            ? `${command} takes one server: its name in --config, or its URL`
            : undefined
  if (problem) {
    say(`Error: ${problem}\n\n${USAGE}`)
    return EXIT.failed
  }
  // What the libraries say goes to stderr too, as a gateway's log does.
  const tell = (...parts: unknown[]) => say(parts.map(String).join(' '))
  const logger: Logger = { info: tell, error: tell }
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
  const tokenDir =
    (parsed.tokenDir as string | undefined) ??
    config?.gateway.tokenDir ??
    io.env.SUPERGATEWAY_TOKEN_DIR ??
    defaultOAuthDir(io.env)
  const storage = new FileOAuthStorage(tokenDir)
  if (parsed.prune) return prune(config!, storage, say, logger)
  const target = targetOf(targets[0], config, String(parsed.config), logger)
  if ('error' in target) {
    say(`Error: ${target.error}`)
    return EXIT.failed
  }
  const { url, headers, oauth } = target
  const auth = new UpstreamAuth({
    url,
    headers,
    logger,
    oauth,
    storage,
    openBrowser: io.openBrowser ?? openBrowser,
  })
  const send = reaching(url, redirectSafeFetch(headers, logger, io.fetch))
  try {
    if (command === 'logout') {
      const out = await auth.logout({ send, signal: io.signal })
      for (const warning of out.warnings) say(`Warning: ${warning}`)
      say(
        out.removed
          ? `Logged out of ${oauth.server}`
          : `Not logged in to ${oauth.server}: nothing to remove`,
      )
      return EXIT.done
    }
    const method = methodOf(parsed, oauth)
    const terminal = io.stdin.isTTY === true
    if (!terminal && needsTerminal(method, oauth)) {
      say(
        `Error: signing in to ${oauth.server} this way needs the address the browser ends at pasted back, and there is no terminal to paste into. Run it in a terminal, or sign in with --deviceCode`,
      )
      return EXIT.needsTerminal
    }
    const got = await auth.loginNow({
      method,
      send,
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
    return command === 'logout' ? EXIT.failed : exitCodeOf(error)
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
    // A server no entry names: the top level's defaults, or none.
    const block = mergeOAuth(config?.oauth, undefined, ['oauth']) ?? {
      settings: {},
      problems: [],
    }
    return {
      url,
      headers: {},
      oauth: {
        ...block,
        server: redactUrl(url),
        tokenDir: config?.gateway.tokenDir,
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
    ? { url: remote.url, headers: remote.headers, oauth: remote.oauth }
    : {
        error: `${remote.name} in ${file} does not sign in: give it "oauth": {} (or set "oauth" at the top level)`,
      }

// How the user signs in: as the command line says, else as configured.
function methodOf(
  parsed: Record<string, unknown>,
  oauth: EntryOAuth,
): LoginMethod {
  if (parsed.deviceCode) return 'device'
  if (parsed.noBrowser) return 'paste'
  const configured = oauth.settings.loginMethod
  return configured === 'device' || configured === 'paste'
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

// Requests to the remote server, whose failure to answer means "try later".
function reaching(url: URL, send: ReturnType<typeof redirectSafeFetch>) {
  return async (input: string | URL, init?: RequestInit) => {
    try {
      return await send(input, init)
    } catch (error) {
      throw new OAuthHttpError(
        `Could not reach ${redactUrl(url)}: ${(error as Error).message}`,
        { cause: error },
        true,
      )
    }
  }
}

/** The exit code a failed login ends with. */
export function exitCodeOf(error: unknown): number {
  if (error instanceof OAuthLoginError) {
    if (error.failure === 'denied' || error.failure === 'refused')
      return EXIT.refused
    return error.failure === 'failed' && forNow(error.cause)
      ? EXIT.tryLater
      : EXIT.failed
  }
  if (error instanceof OAuthTokenError)
    return forNow(error) ? EXIT.tryLater : EXIT.refused
  return forNow(error) ? EXIT.tryLater : EXIT.failed
}

// The server could not be reached, or could not answer: it may next time.
const forNow = (error: unknown) =>
  (error instanceof OAuthHttpError && error.unreachable) ||
  (error instanceof OAuthTokenError &&
    (error.failure === 'transient' || error.failure === 'unknown'))

/**
 * Removes every login kept for a server the file no longer names (with
 * `oauth`), revoking its tokens where the server offers it.
 */
async function prune(
  config: Config,
  storage: FileOAuthStorage,
  say: (line: string) => void,
  logger: Logger,
) {
  const urls = remotesOf(config, logger)
    .filter((one) => one.oauth)
    .map((one) => one.url.href)
  try {
    let removed = 0
    for (const kind of ['grant', 'pending'] as const)
      for (const one of await storage.list(kind, { principal: 'local' })) {
        if (urls.some((url) => covers(one.key.resource, url))) continue
        if (kind === 'grant') {
          const warning = await revokeKept(
            one.key.issuer,
            one.value as GrantValue,
            storage,
          ).catch(
            (error: unknown) =>
              `Could not revoke a login at ${one.key.issuer} (${(error as Error).message}); removed here only`,
          )
          if (warning) say(`Warning: ${warning}`)
        }
        await storage.discard({ kind, key: one.key })
        removed++
        say(
          `Removed the ${kind === 'grant' ? 'login' : 'login under way'} for ${one.key.resource} at ${one.key.issuer}`,
        )
      }
    say(removed ? `Removed ${removed}` : 'Nothing to remove')
    return EXIT.done
  } catch (error) {
    say(`Error: ${(error as Error).message}`)
    return EXIT.failed
  }
}

// Revokes a grant no entry uses any more, with what is known of it: its
// server's metadata and the client it was issued to, if this gateway
// registered it; else as a public client. What could not be done is said;
// what could not be tried throws.
async function revokeKept(
  issuer: string,
  grant: GrantValue,
  storage: FileOAuthStorage,
) {
  const server = await authServerAt(issuer)
  if (!server?.revocationEndpoint)
    return `${issuer} offers no way to revoke tokens; removed here only`
  const { client } = await grantClient(server, {}, grant.clientId, storage)
  const tokens = [grant.refreshToken, grant.accessToken].filter(
    (token): token is string => token !== undefined,
  )
  let revoked = true
  for (const token of tokens)
    revoked =
      (await revokeToken(
        server,
        client,
        token,
        token === grant.refreshToken ? 'refresh_token' : 'access_token',
      )) && revoked
  return revoked
    ? undefined
    : `${issuer} did not revoke a token of a removed login; it may stay good there until it expires`
}
