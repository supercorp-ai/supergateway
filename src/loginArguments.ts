import { Parser } from 'yargs/helpers'
import { OAUTH_FLAGS } from './config/cliAuth.js'

// The `--oauth<Field>` flags whose values are numbers; the rest are strings.
const NUMBERS = ['oauthCallbackPort']

/**
 * What `supergateway oauth login` and `oauth logout` take, besides one name
 * or URL. A URL signed in to without `--config` takes the gateway's
 * `--oauth` flags, so the login is the one a gateway run with them uses.
 */
export const LOGIN_OPTIONS = {
  string: [
    'config',
    'oauthDir',
    'user',
    'principal',
    ...Object.keys(OAUTH_FLAGS).filter((flag) => !NUMBERS.includes(flag)),
  ],
  number: NUMBERS,
  boolean: ['prune', 'all', 'help', 'oauth'],
}

/** The arguments after `login` or `logout`, read as those commands do. */
export function parseLoginArguments(rest: string[]) {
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
 * Whether the words after `oauth` are `login …` or `logout …` as those
 * commands take them: nothing after the word but their own options, and
 * what they act on: one name or URL, or for `logout` `--prune` or `--all`;
 * or asking how to use them (-h).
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

/**
 * Whether a command line is `supergateway oauth …`: the word first, then
 * `login …` or `logout …` as those take it (isLoginCommand); or nothing but
 * words, which as the gateway's command line could only fail (no --stdio,
 * --sse or --streamableHttp), so they are told how to use it; or only -h,
 * which printed the gateway's help and now prints this command's.
 * Anything else (`oauth login --stdio …`, `oauth login --config f` with no
 * name, `login x` without `oauth`) is the gateway's command line as it
 * always was, the words stray arguments it warns about and ignores, so a
 * deployment that starts today still does.
 */
export function isOAuthCommand(args: string[]): boolean {
  const [word, ...rest] = args
  if (word !== 'oauth') return false
  return (
    isLoginCommand(rest) ||
    rest.every((arg) => !arg.startsWith('-')) ||
    (rest.length === 1 && ['-h', '--help'].includes(rest[0]))
  )
}
