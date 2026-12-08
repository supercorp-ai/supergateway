import { Parser } from 'yargs/helpers'
import { OAUTH_FLAGS } from './config/cliAuth.js'

// The `--oauth<Field>` flags whose values are numbers; the rest are strings.
const NUMBERS = ['oauthCallbackPort', 'oauthLoginTimeout', 'oauthLoginWait']

/**
 * What `supergateway login` and `logout` take, besides one name or URL. A
 * URL signed in to without `--config` takes the gateway's `--oauth` flags,
 * so the login is the one a gateway run with them uses.
 */
export const LOGIN_OPTIONS = {
  string: [
    'config',
    'tokenDir',
    'user',
    'principal',
    ...Object.keys(OAUTH_FLAGS).filter((flag) => !NUMBERS.includes(flag)),
  ],
  number: NUMBERS,
  boolean: ['noBrowser', 'deviceCode', 'prune', 'all', 'help', 'oauth'],
}

/** The arguments after `login` or `logout`, read as those commands do. */
export function parseLoginArguments(rest: string[]) {
  // `--no-browser` is `--noBrowser`, not "browser: false".
  return Parser(rest, {
    ...LOGIN_OPTIONS,
    // `--user <issuer> <subject>`.
    narg: { user: 2 },
    alias: { help: ['h'] },
    configuration: {
      'strip-dashed': true,
      'strip-aliased': true,
      'boolean-negation': false,
    },
  })
}

/** The options given that `login` and `logout` do not take. */
export function unknownLoginOptions(
  parsed: ReturnType<typeof parseLoginArguments>,
): string[] {
  const known = new Set([
    '_',
    ...LOGIN_OPTIONS.string,
    ...LOGIN_OPTIONS.number,
    ...LOGIN_OPTIONS.boolean,
  ])
  return Object.keys(parsed).filter((key) => !known.has(key))
}

/**
 * Whether a command line is `supergateway login …` or `logout …`: the word
 * first, nothing after it but their own options, and what they act on: one
 * name or URL, or for `logout` `--prune` or `--all`; or asking how to use
 * them (-h).
 * Anything else (`login --stdio …`, `login --port 0`, `login --config f`
 * with no name, two names) is the gateway's command line as it always was,
 * the word a stray argument it warns about and ignores, so a deployment
 * that starts today still does.
 */
export function isLoginCommand(args: string[]): boolean {
  const [command, ...rest] = args
  if (command !== 'login' && command !== 'logout') return false
  const parsed = parseLoginArguments(rest)
  if (unknownLoginOptions(parsed).length) return false
  const names = parsed._.length
  return (
    names === 1 ||
    (names === 0 &&
      (parsed.help === true ||
        (command === 'logout' &&
          (parsed.prune === true || parsed.all === true))))
  )
}
