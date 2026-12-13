import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { givenOptions, parseCli, unknownArguments } from '../src/cli.js'
import { argsOf, declaredFlags } from '../src/flags.js'
import { authFromCli, flagProblems } from '../src/config/cliAuth.js'
import { printableConfig } from '../src/config/cliConfig.js'
import { loadConfig } from '../src/config/configFile.js'
import { resolveInvocation, type Sources } from '../src/invocation.js'

// The command line's `oauth` and `jwt`: `--oauth<Field>` and `--jwt<Field>`,
// read as a config file's are, and printed as the file they stand for.

test('only an OAuth problem prefix is rewritten as the whole CLI flag', () => {
  assert.deepEqual(
    flagProblems(['oauth: wrong value', 'got oauth: as a value']),
    ['--oauth: wrong value', 'got oauth: as a value'],
  )
})

const remote = ['--streamableHttp', 'https://mcp.example/mcp']
const listening = [
  '--stdio',
  'node server.js',
  '--outputTransport',
  'streamableHttp',
  '--baseUrl',
  'https://gw.example',
]

const read = (args: string[], env: Record<string, string> = {}) =>
  authFromCli(parseCli(args), givenOptions(args), env)

const sources = (env: Record<string, string> = {}): Sources => ({
  env,
  readFile: () => {
    throw new Error('no files here')
  },
})

const resolve = (args: string[], env: Record<string, string> = {}) =>
  resolveInvocation(args, parseCli(args), sources(env))

// The file a command line stands for, as --printConfig prints it.
const printed = (args: string[], env: Record<string, string> = {}) => {
  const resolved = resolve([...args, '--printConfig'], env)
  assert.ok('print' in resolved, JSON.stringify(resolved))
  return printableConfig(resolved.print) as {
    mcpServers: { default: Record<string, unknown> }
  } & Record<string, unknown>
}

test('without an --oauth or --jwt flag there is neither, and nothing is said', () => {
  assert.deepEqual(read(remote), { warnings: [] })
  const resolved = resolve(remote)
  assert.ok('run' in resolved && 'argv' in resolved.run)
  assert.equal(resolved.run.argv.signIn, undefined)
  assert.equal(resolved.run.argv.jwt, undefined)
  assert.deepEqual(printed(remote).mcpServers.default, {
    type: 'streamableHttp',
    url: 'https://mcp.example/mcp',
    path: '/',
  })
})

test('each --oauth<Field> is that field of "oauth", and turns it on', () => {
  const args = [
    ...remote,
    '--oauthClientId',
    'gw',
    '--oauthClientSecretFile',
    '/run/secret',
    '--oauthLoginMethod',
    'browser',
    '--oauthScopes',
    'read write',
    '--oauthCallbackPort',
    '9000',
  ]
  const written = {
    clientId: 'gw',
    clientSecretFile: '/run/secret',
    loginMethod: 'browser',
    scopes: 'read write',
    callbackPort: 9000,
  }
  const auth = read(args)
  assert.ok(!('error' in auth))
  assert.deepEqual(auth.oauthAsWritten, written)
  assert.deepEqual(auth.oauth!.settings, written)
  // Named by its URL, as `supergateway oauth login <url>` names it.
  assert.equal(auth.oauth!.server, 'https://mcp.example/mcp')
  // Kept where SUPERGATEWAY_OAUTH_DIR says: no flag names a directory.
  assert.equal('oauthDir' in auth.oauth!, false)
  assert.deepEqual(auth.oauth!.problems, [])
  const file = printed(args)
  assert.equal('oauthDir' in file, false)
  assert.deepEqual(file.mcpServers.default.oauth, written)
  // What runs is what was read.
  const resolved = resolve(args)
  assert.ok('run' in resolved && 'argv' in resolved.run)
  assert.deepEqual(resolved.run.argv.signIn, auth.oauth)
})

test('a setting with no flag is an unknown option, as on 4.4.0, and turns nothing on', () => {
  for (const flag of [
    '--oauthGrant',
    '--oauthTokenUrl',
    '--oauthIssuer',
    '--oauthRedirectUrl',
    '--oauthTokenSharing',
    '--jwtJwksUrl',
    '--jwtRequiredScopes',
    '--noBrowser',
    '--deviceCode',
  ]) {
    const args = [...remote, flag, 'x']
    assert.deepEqual(read(args), { warnings: [] }, flag)
    assert.deepEqual(
      unknownArguments(args, parseCli(args)),
      [`Ignored unknown option ${flag} (see --help)`],
      flag,
    )
  }
})

test('--oauth alone is "oauth": {}; false, or a local server, has none, and says what it ignores', () => {
  const on = read([...remote, '--oauth'])
  assert.ok(!('error' in on))
  assert.deepEqual(on.oauthAsWritten, {})
  assert.deepEqual(on.oauth!.settings, {})
  assert.deepEqual(on.oauth!.problems, [])
  assert.deepEqual(printed([...remote, '--oauth']).mcpServers.default.oauth, {})

  assert.deepEqual(read([...remote, '--no-oauth']), { warnings: [] })
  assert.deepEqual(
    read([
      ...remote,
      '--oauth=false',
      '--oauthScopes',
      'a',
      '--oauthClientId=x',
    ]),
    {
      warnings: [
        'Ignored --oauthClientId: --oauth is false',
        'Ignored --oauthScopes: --oauth is false',
      ],
    },
  )
  // On a local server, the flag given is named.
  const local = ['--stdio', 'node server.js', '--oauthClientId', 'gw']
  assert.deepEqual(read(local), {
    warnings: [
      'Ignored --oauthClientId: it signs in to a remote server (--sse or --streamableHttp); a local one has none to sign in to',
    ],
  })
  // The gateway's own --jwt is kept: it is not a sign-in to the server.
  const guarded = read([
    ...listening,
    '--oauthClientId',
    'gw',
    '--jwtIssuer',
    'https://idp.example',
  ])
  assert.ok(!('error' in guarded))
  assert.equal(guarded.oauth, undefined)
  assert.equal(guarded.jwt?.issuer, 'https://idp.example')
  assert.deepEqual(guarded.warnings, [
    'Ignored --oauthClientId: it signs in to a remote server (--sse or --streamableHttp); a local one has none to sign in to',
  ])
  const resolved = resolve(['--stdio', 'node server.js', '--oauth'])
  assert.ok('run' in resolved && 'argv' in resolved.run)
  assert.equal(resolved.run.argv.signIn, undefined)
  assert.deepEqual(resolved.warnings, [
    'Ignored --oauth: it signs in to a remote server (--sse or --streamableHttp); a local one has none to sign in to',
  ])
})

test('--oauthLoginMethod print opens nothing; it is printed as given', () => {
  const sse = ['--sse', 'https://mcp.example/sse']
  const print = read([...sse, '--oauthLoginMethod', 'print'])
  assert.ok(!('error' in print))
  assert.deepEqual(print.oauthAsWritten, { loginMethod: 'print' })
  assert.deepEqual(print.oauth!.settings, { loginMethod: 'print' })
  assert.equal(print.oauth!.server, 'https://mcp.example/sse')
})

test("what is wrong with --oauth is the login's failure, never the start's", () => {
  const args = [
    ...remote,
    '--oauthCallbackPort',
    'none',
    '--oauthLoginMethod',
    'carrier-pigeon',
    '--oauthClientId',
    '',
  ]
  const auth = read(args)
  assert.ok(!('error' in auth))
  // Named by the flags they came from.
  assert.deepEqual(auth.oauth!.problems, [
    '--oauthClientId must be a string',
    '--oauthLoginMethod must be one of "browser", "print", "paste", "device"',
    '--oauthCallbackPort must be a port, 0 to 65535',
  ])
  assert.ok('run' in resolve(args))
  // A number yargs could not read is printed so that the file fails as the
  // run does, not as null.
  const { oauth } = printed(args).mcpServers.default as {
    oauth: Record<string, unknown>
  }
  assert.equal(oauth.callbackPort, 'NaN')
  assert.equal(oauth.loginMethod, 'carrier-pigeon')
  const back = loadConfig('p.json', JSON.stringify(printed(args)), {})
  assert.ok('config' in back, JSON.stringify(back))
  assert.equal(back.config.entries[0].oauth!.problems.length, 3)
  // A problem of several settings names them as a file does.
  assert.deepEqual(
    read([
      ...remote,
      '--oauthClientSecret',
      'a',
      '--oauthClientSecretFile',
      '/run/secret',
    ]).oauth!.problems,
    ['Set clientSecret or clientSecretFile, not both'],
  )
})

test('a text flag\'s "false" is the text it is', () => {
  const named = read([
    ...remote,
    '--oauthClientId',
    'false',
    '--oauthScopes',
    'false',
  ])
  assert.ok(!('error' in named))
  assert.equal(named.oauth!.settings.clientId, 'false')
  assert.equal(named.oauth!.settings.scopes, 'false')
  assert.deepEqual(named.oauth!.problems, [])
})

test('the client secret comes from SUPERGATEWAY_OAUTH_CLIENT_SECRET(_FILE) unless a flag gives it, and only with --oauth', () => {
  const env = {
    SUPERGATEWAY_OAUTH_CLIENT_SECRET: 's3cret',
    SUPERGATEWAY_OAUTH_CLIENT_SECRET_FILE: '/run/secret',
  }
  const both = read([...remote, '--oauthClientId', 'gw'], env)
  assert.ok(!('error' in both))
  assert.deepEqual(both.oauth!.settings, {
    clientId: 'gw',
    clientSecret: 's3cret',
    clientSecretFile: '/run/secret',
  })
  assert.deepEqual(both.oauth!.problems, [
    'Set clientSecret or clientSecretFile, not both',
  ])
  const flag = read([...remote, '--oauthClientSecret', 'given'], {
    SUPERGATEWAY_OAUTH_CLIENT_SECRET: 's3cret',
  })
  assert.ok(!('error' in flag))
  assert.deepEqual(flag.oauth!.settings, { clientSecret: 'given' })
  // Either flag for the secret leaves both of the environment's alone.
  const file = read([...remote, '--oauthClientSecretFile', '/mine'], env)
  assert.ok(!('error' in file))
  assert.deepEqual(file.oauth!.settings, { clientSecretFile: '/mine' })
  assert.deepEqual(file.oauth!.problems, [])
  // Without --oauth, the environment turns nothing on.
  assert.deepEqual(read(remote, env), { warnings: [] })
  // Printed redacted, as any secret is.
  assert.equal(
    (
      printed([...remote, '--oauth'], {
        SUPERGATEWAY_OAUTH_CLIENT_SECRET: 's3cret',
      }).mcpServers.default.oauth as Record<string, unknown>
    ).clientSecret,
    '<redacted>',
  )
})

test('each --jwt<Field> is that field of "jwt"', () => {
  const args = [
    ...listening,
    '--jwtIssuer',
    'https://idp.example',
    '--jwtAudience',
    'api://tools',
  ]
  const jwt = {
    issuer: 'https://idp.example',
    audience: 'api://tools',
  }
  assert.deepEqual(read(args), { warnings: [], jwt })
  assert.deepEqual(printed(args).mcpServers.default.jwt, jwt)
  const resolved = resolve(args)
  assert.ok('run' in resolved && 'argv' in resolved.run)
  assert.deepEqual(resolved.run.argv.jwt, jwt)
  // Repeated, a list.
  const several = read([
    ...listening,
    '--jwtIssuer',
    'https://a.example',
    '--jwtIssuer',
    'https://b.example',
  ])
  assert.ok(!('error' in several))
  assert.deepEqual(several.jwt!.issuer, [
    'https://a.example',
    'https://b.example',
  ])
})

test('what is wrong with --jwt stops the gateway, naming the flag', () => {
  for (const [args, error] of [
    [
      ['--jwtAudience', 'x'],
      'Error: --jwtIssuer: Add it with the other --jwt flags: the URL of the server that issues the tokens',
    ],
    [
      ['--jwtIssuer', 'http://idp.example'],
      'Error: --jwtIssuer: Must use https (http only on this machine): http://idp.example/',
    ],
    [
      [
        '--jwtIssuer',
        'https://idp.example',
        '--jwtIssuer',
        'http://other.example',
      ],
      'Error: --jwtIssuer[1]: Must use https (http only on this machine): http://other.example/',
    ],
  ] as const) {
    const auth = read([...listening, ...args])
    assert.deepEqual(auth, { error, warnings: [] }, args.join(' '))
    assert.deepEqual(resolve([...listening, ...args]), {
      error,
      warnings: [],
    })
  }
})

test('a failure that is not about a flag is not taken for one', () => {
  const argv = parseCli([...listening, '--jwtIssuer', 'https://idp.example'])
  const broken = new TypeError('unreadable')
  Object.defineProperty(argv, 'jwtIssuer', {
    get() {
      throw broken
    },
  })
  assert.throws(
    () => authFromCli(argv, new Set(['jwtIssuer']), {}),
    (error) => error === broken,
  )
})

test('--jwtIssuer with --oauth is refused: whose account the server is reached as is a file\'s "tokenSharing"', () => {
  const both = [
    '--sse',
    'https://mcp.example/sse',
    '--outputTransport',
    'streamableHttp',
    '--baseUrl',
    'https://gw.example',
    '--jwtIssuer',
    'https://idp.example',
    '--oauth',
  ]
  assert.deepEqual(read(both), {
    warnings: [],
    error:
      'Error: --oauth: --jwtIssuer lets in everyone its issuer signs in, and --oauth would reach the remote server as one account for all of them. Whose account is meant ("tokenSharing") is set in a config file: use --config',
  })
})

// "auto" and "hosted" were 4.5.0 release candidates' only: unset is the
// default, and the connect page is "tokenSharing": "user"'s own. Either is
// the login's failure, named by the flag, and the gateway still starts.
test('--oauthLoginMethod auto or hosted fails the login as any value it does not take', () => {
  for (const method of ['auto', 'hosted']) {
    const args = [...remote, '--oauthLoginMethod', method]
    const auth = read(args)
    assert.ok(!('error' in auth), method)
    assert.deepEqual(auth.oauth!.settings, {}, method)
    assert.deepEqual(
      auth.oauth!.problems,
      [
        '--oauthLoginMethod must be one of "browser", "print", "paste", "device"',
      ],
      method,
    )
    assert.ok('run' in resolve(args), method)
  }
})

test('the library’s oauthLoginMethod is typed as the values it takes', async (t) => {
  const ts = (await import('typescript')).default
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
  const { join, resolve: absolute } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'login-method-types-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const file = join(dir, 'snippet.ts')
  writeFileSync(
    file,
    [
      "import type { SupergatewayFlags } from 'supergateway'",
      "export const browser: SupergatewayFlags = { oauthLoginMethod: 'browser' }",
      "export const print: SupergatewayFlags = { oauthLoginMethod: 'print' }",
      "export const paste: SupergatewayFlags = { oauthLoginMethod: 'paste' }",
      "export const device: SupergatewayFlags = { oauthLoginMethod: 'device' }",
      "export const auto: SupergatewayFlags = { oauthLoginMethod: 'auto' }",
      "export const hosted: SupergatewayFlags = { oauthLoginMethod: 'hosted' }",
    ].join('\n'),
  )
  const program = ts.createProgram([file], {
    strict: true,
    noEmit: true,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022,
    skipLibCheck: true,
    types: [],
    paths: { supergateway: [absolute('dist/api.d.ts')] },
  })
  const found = ts
    .getPreEmitDiagnostics(program)
    .map((diagnostic) => [
      diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start!).line,
      diagnostic.code,
    ])
  // Only the two values it does not take are refused, each on its line.
  assert.deepEqual(found, [
    [5, 2322],
    [6, 2322],
  ])
})

test('a URL that cannot be read is named as given, and refused as the gateway starts', () => {
  const auth = read(['--streamableHttp', 'not a url', '--oauth'])
  assert.ok(!('error' in auth))
  assert.equal(auth.oauth!.server, 'not a url')
  // With its user name and password left out of its name, and its query:
  // a key there can go by any name.
  const named = read([
    '--streamableHttp',
    'https://me:pw@mcp.example/mcp?token=x',
    '--oauth',
  ])
  assert.ok(!('error' in named))
  assert.equal(
    named.oauth!.server,
    'https://redacted:redacted@mcp.example/mcp?…',
  )
  const plain = read([
    '--streamableHttp',
    'https://mcp.example/mcp#top',
    '--oauth',
  ])
  assert.ok(!('error' in plain))
  assert.equal(plain.oauth!.server, 'https://mcp.example/mcp#top')
})

test('the command line warns that --oauthClientSecret is in the process list; a file or the environment is not', async () => {
  const run = (args: string[]) =>
    new Promise<{ code: number | null; stderr: string; stdout: string }>(
      (resolve) => {
        const child = spawn(process.execPath, ['dist/index.js', ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stderr = ''
        let stdout = ''
        child.stderr.on('data', (chunk) => (stderr += chunk))
        child.stdout.on('data', (chunk) => (stdout += chunk))
        child.on('close', (code) => resolve({ code, stderr, stdout }))
      },
    )
  const flag = await run([
    ...remote,
    '--oauthClientSecret',
    's3cret',
    '--printConfig',
  ])
  assert.equal(flag.code, 0, flag.stderr)
  assert.equal(
    flag.stderr,
    '[supergateway] Warning: --oauthClientSecret is visible to everyone on this machine in the process list: set SUPERGATEWAY_OAUTH_CLIENT_SECRET or --oauthClientSecretFile instead\n',
  )
  assert.ok(!flag.stdout.includes('s3cret'))
  const file = await run([
    ...remote,
    '--oauthClientSecretFile',
    '/run/secret',
    '--printConfig',
  ])
  assert.equal(file.code, 0, file.stderr)
  assert.equal(file.stderr, '')
})

test('beside --config, an --oauth or --jwt flag is ignored, as it was before there were any, and said where it goes', () => {
  const config = JSON.stringify({
    mcpServers: { r: { type: 'streamableHttp', url: 'https://r.example/mcp' } },
  })
  const fromFile = (args: string[]) =>
    resolveInvocation(args, parseCli(args), {
      env: {},
      readFile: () => config,
    })
  const where = (field: string) =>
    `Set ${field} in f.json, on a server or at the top level`
  for (const [flags, field] of [
    [['--oauth'], '"oauth": {}'],
    [['--oauthLoginMethod', 'print'], '"oauth": {"loginMethod": ...}'],
    [['--oauthClientId', 'gw'], '"oauth": {"clientId": ...}'],
    [['--jwtIssuer', 'https://id.test'], '"jwt": {"issuer": ...}'],
  ] as const) {
    const resolved = fromFile(['--config', 'f.json', ...flags])
    assert.ok('run' in resolved, JSON.stringify(resolved))
    assert.deepEqual(resolved.warnings, [
      `Ignored ${flags[0]}: it can't be combined with --config. ${where(field)}`,
    ])
    assert.equal(resolved.run.argv?.signIn, undefined)
    assert.equal(resolved.run.argv?.jwt, undefined)
  }
  // A server flag is still refused.
  assert.ok('error' in fromFile(['--config', 'f.json', '--stateful']))
})

// Neither is a flag: a config file's "resource": false names no resource, and
// SUPERGATEWAY_OAUTH_DIR or a file's "oauthDir" says where logins are kept.
test('--oauthResource and --oauthDir are unknown options, as on 4.4.0: warned about, and ignored', () => {
  const config = JSON.stringify({
    mcpServers: { r: { type: 'streamableHttp', url: 'https://r.example/mcp' } },
  })
  const fromFile = (args: string[]) =>
    resolveInvocation(args, parseCli(args), {
      env: {},
      readFile: () => config,
    })
  for (const flag of [
    '--oauthResource',
    '--oauth-resource',
    '--oauthDir',
    '--oauth-dir',
  ]) {
    const unknown = [`Ignored unknown option ${flag} (see --help)`]
    // Alone, it turns nothing on.
    const args = [...remote, flag, 'false']
    assert.deepEqual(read(args), { warnings: [] }, flag)
    assert.deepEqual(unknownArguments(args, parseCli(args)), unknown, flag)
    const alone = resolve(args)
    assert.ok('run' in alone && 'argv' in alone.run, flag)
    assert.equal(alone.run.argv.signIn, undefined, flag)
    // Beside --oauth, it sets nothing.
    const on = read([...remote, '--oauth', flag, '/kept'])
    assert.ok(!('error' in on), flag)
    assert.deepEqual(on.oauthAsWritten, {}, flag)
    assert.deepEqual(on.oauth!.settings, {}, flag)
    assert.equal('oauthDir' in on.oauth!, false, flag)
    const file = printed([...remote, '--oauth', flag, '/kept'])
    assert.equal('oauthDir' in file, false, flag)
    assert.deepEqual(file.mcpServers.default.oauth, {}, flag)
    // Beside --config: neither refused nor applied.
    const beside = ['--config', 'f.json', flag, '/kept']
    const kept = fromFile(beside)
    assert.ok('run' in kept, flag)
    assert.deepEqual(kept.warnings, [], flag)
    assert.deepEqual(kept.run.notes, [], flag)
    assert.deepEqual(unknownArguments(beside, parseCli(beside)), unknown, flag)
    const shown = fromFile([...beside, '--printConfig'])
    assert.ok('print' in shown, flag)
    assert.equal(shown.print.gateway.oauthDir, undefined, flag)
  }
  // Empty, as on 4.4.0: ignored too, not refused.
  const empty = [...remote, '--oauthDir=']
  assert.ok('run' in resolve(empty))
  assert.deepEqual(unknownArguments(empty, parseCli(empty)), [
    'Ignored unknown option --oauthDir (see --help)',
  ])
  // The library refuses a flag it doesn't know.
  for (const name of ['oauthResource', 'oauthDir'])
    assert.deepEqual(argsOf({ sse: 'https://r.example/sse', [name]: 'x' }), {
      error: `Error: Unknown flag --${name} (see --help)`,
    })
})

test('--oauth takes no value: one after it is warned about, as after any switch', () => {
  const args = [...remote, '--oauth', 'yes']
  assert.deepEqual(unknownArguments(args, parseCli(args)), [
    'Ignored unexpected argument yes (an --stdio command with spaces must be quoted)',
  ])
  assert.deepEqual(read(args).oauthAsWritten, {})
})

test('a --toolName that cannot be read is refused, with nothing else said', () => {
  assert.deepEqual(resolve([...remote, '--oauth', '--toolName', 'nope']), {
    warnings: [],
    error:
      'Error: --toolName "nope" needs the tool\'s own name, "=", and its new name, e.g. --toolName search=github_search',
  })
})

test('wrapper arguments after -- never enable gateway options', () => {
  // Cover new flags automatically, including both spellings yargs accepts.
  const tail = [...declaredFlags().keys()].flatMap((name) => [
    '--' + name,
    '--' +
      name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()) +
      '=old-wrapper',
  ])
  assert.deepEqual([...givenOptions(['--', ...tail])], [])
  const args = [...listening, '--', ...tail]
  assert.deepEqual([...givenOptions(args)], [...givenOptions(listening)])
  assert.ok('run' in resolve(args))
  assert.deepEqual(read([...remote, '--', '--oauth-client-id=client']), {
    warnings: [],
  })
})
