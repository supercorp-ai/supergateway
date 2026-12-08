import { Parser } from 'yargs/helpers'

/** What `supergateway login` and `logout` take, besides one name or URL. */
export const LOGIN_OPTIONS = {
  string: ['config', 'tokenDir'],
  boolean: ['noBrowser', 'deviceCode', 'prune', 'help'],
}

/** The arguments after `login` or `logout`, read as those commands do. */
export function parseLoginArguments(rest: string[]) {
  // `--no-browser` is `--noBrowser`, not "browser: false".
  return Parser(rest, {
    ...LOGIN_OPTIONS,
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
    ...LOGIN_OPTIONS.boolean,
  ])
  return Object.keys(parsed).filter((key) => !known.has(key))
}

/**
 * Whether a command line is `supergateway login …` or `logout …`: the word
 * first, and nothing after it but their own options and at most one name or
 * URL. Anything else (`login --stdio …`, `login --port 0`, two names) is the
 * gateway's command line as it always was, the word a stray argument it
 * warns about and ignores, so a deployment that starts today still does.
 */
export function isLoginCommand(args: string[]): boolean {
  if (args[0] !== 'login' && args[0] !== 'logout') return false
  const parsed = parseLoginArguments(args.slice(1))
  return unknownLoginOptions(parsed).length === 0 && parsed._.length <= 1
}
