import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { givenOptions, parseCli, unknownArguments } from '../src/cli.js'
import { authFromCli } from '../src/config/cliAuth.js'
import { printableConfig } from '../src/config/cliConfig.js'
import { loadConfig } from '../src/config/configFile.js'
import { resolveInvocation, type Sources } from '../src/invocation.js'

// The command line's `oauth` and `jwt`: `--oauth<Field>` and `--jwt<Field>`,
// read as a config file's are, and printed as the file they stand for.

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
  assert.deepEqual(read([...remote, '--tokenDir', '/t']), { warnings: [] })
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
    '--oauthClientPrivateKeyFile',
    '/run/key.pem',
    '--oauthTokenEndpointAuthMethod',
    'client_secret_post',
    '--oauthClientMetadataUrl',
    'https://gw.example/client.json',
    '--oauthRegistration',
    'dcr',
    '--oauthGrant',
    'authorization_code',
    '--oauthLoginMethod',
    'browser',
    '--oauthScopes',
    'read write',
    '--oauthAuthServerMetadataUrl',
    'https://as.example/.well-known/oauth-authorization-server',
    '--oauthTokenUrl',
    'https://as.example/token',
    '--oauthAuthorizationUrl',
    'https://as.example/authorize',
    '--oauthIssuer',
    'https://as.example',
    '--oauthResource',
    'https://mcp.example',
    '--oauthRedirectUrl',
    'http://127.0.0.1:9000/callback',
    '--oauthCallbackPort',
    '9000',
    '--oauthCallbackHost',
    '127.0.0.1',
    '--oauthCallbackListen',
    '0.0.0.0',
    '--oauthLoginTimeout',
    '60000',
    '--oauthLoginWait',
    '2000',
    '--oauthTokenSharing',
    'shared',
    '--tokenDir',
    '/srv/tokens',
  ]
  const written = {
    clientId: 'gw',
    clientSecretFile: '/run/secret',
    clientPrivateKeyFile: '/run/key.pem',
    tokenEndpointAuthMethod: 'client_secret_post',
    clientMetadataUrl: 'https://gw.example/client.json',
    registration: 'dcr',
    grant: 'authorization_code',
    loginMethod: 'browser',
    scopes: 'read write',
    authServerMetadataUrl:
      'https://as.example/.well-known/oauth-authorization-server',
    tokenUrl: 'https://as.example/token',
    authorizationUrl: 'https://as.example/authorize',
    issuer: 'https://as.example',
    resource: 'https://mcp.example',
    redirectUrl: 'http://127.0.0.1:9000/callback',
    callbackPort: 9000,
    callbackHost: '127.0.0.1',
    callbackListen: '0.0.0.0',
    loginTimeout: 60000,
    loginWait: 2000,
    tokenSharing: 'shared',
  }
  const auth = read(args)
  assert.ok(!('error' in auth))
  assert.deepEqual(auth.oauthAsWritten, written)
  assert.deepEqual(auth.oauth!.settings, written)
  // Named by its URL, as `supergateway login <url>` names it.
  assert.equal(auth.oauth!.server, 'https://mcp.example/mcp')
  assert.equal(auth.oauth!.tokenDir, '/srv/tokens')
  // What a file with these settings would find wrong: one is both.
  assert.deepEqual(auth.oauth!.problems, [
    'Set a client secret or a private key, not both',
    'A private key authenticates with "tokenEndpointAuthMethod": "private_key_jwt", not "client_secret_post"',
    'Set tokenUrl or authServerMetadataUrl, not both: tokenUrl is for a server without metadata',
  ])
  const file = printed(args)
  assert.equal(file.tokenDir, '/srv/tokens')
  assert.deepEqual(file.mcpServers.default.oauth, written)
  // What runs is what was read.
  const resolved = resolve(args)
  assert.ok('run' in resolved && 'argv' in resolved.run)
  assert.deepEqual(resolved.run.argv.signIn, auth.oauth)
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
    read([...remote, '--oauth=false', '--oauthScopes', 'a', '--oauthGrant=x']),
    {
      warnings: [
        'Ignored --oauthGrant: --oauth is false',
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
    '--oauthLoginMethod must be one of "auto", "browser", "print", "paste", "device", "hosted"',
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
      '--oauthGrant',
      'client_credentials',
      '--oauthLoginMethod',
      'device',
    ]).oauth!.problems,
    [
      '"grant": "client_credentials" needs issuer or tokenUrl, so its credentials go only to the server meant',
      '"grant": "client_credentials" needs clientId, and clientSecret or clientPrivateKey',
      '"grant": "client_credentials" has no one to sign in: leave loginMethod out',
    ],
  )
})

test('a resource of "false" names none, as false does in a file', () => {
  const auth = read([...remote, '--oauthResource', 'false'])
  assert.ok(!('error' in auth))
  assert.equal(auth.oauth!.settings.resource, false)
  const { oauth } = printed([...remote, '--oauthResource', 'false']).mcpServers
    .default as { oauth: Record<string, unknown> }
  assert.equal(oauth.resource, false)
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
    'https://gw.example/mcp',
    '--jwtJwksUrl',
    'https://idp.example/jwks',
    '--jwtRequiredScopes',
    'mcp:use',
    '--jwtResource',
    'https://gw.example/mcp',
    '--jwtAuthorizationServers',
    'https://idp.example',
    '--jwtResourceName',
    'Tools',
    '--jwtResourceDocumentation',
    'https://gw.example/docs',
    '--jwtAlgorithms',
    'RS256',
    'ES256',
    '--jwtClockSkew',
    '1000',
    '--jwtPrincipalClaim',
    'oid',
  ]
  const jwt = {
    issuer: 'https://idp.example',
    audience: 'https://gw.example/mcp',
    jwksUrl: 'https://idp.example/jwks',
    requiredScopes: 'mcp:use',
    resource: 'https://gw.example/mcp',
    authorizationServers: 'https://idp.example',
    resourceName: 'Tools',
    resourceDocumentation: 'https://gw.example/docs',
    algorithms: ['RS256', 'ES256'],
    clockSkew: 1000,
    principalClaim: 'oid',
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
        '--jwtAlgorithms',
        'RS256',
        'HS256',
      ],
      'Error: --jwtAlgorithms[1]: "HS256" is refused: tokens are checked only against the issuer\'s published public keys, so one signed with a shared secret is never accepted',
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

test('--jwt with --oauth asks whose account the server is reached as, as a file does', () => {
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
  const refused = read(both)
  assert.ok('error' in refused)
  assert.match(
    refused.error,
    /^Error: --oauth: "jwt" lets in everyone its issuer signs in/,
  )
  const shared = read([...both, '--oauthTokenSharing', 'shared'])
  assert.ok(!('error' in shared))
  assert.deepEqual(shared.oauth!.settings, { tokenSharing: 'shared' })
  // Each user's own needs the URL people reach the gateway at: none is
  // the command line's default, an empty --baseUrl.
  const users = read([
    ...both.filter((arg, i) => i < 4 || i > 5),
    '--oauthTokenSharing',
    'user',
  ])
  assert.ok('error' in users)
  assert.match(users.error, /^Error: --oauth: "tokenSharing": "user" sends/)
  const user = read([...both, '--oauthTokenSharing', 'user'])
  assert.ok(!('error' in user))
  assert.deepEqual(user.oauth!.problems, [])
})

test('a URL that cannot be read is named as given, and refused as the gateway starts', () => {
  const auth = read(['--streamableHttp', 'not a url', '--oauth'])
  assert.ok(!('error' in auth))
  assert.equal(auth.oauth!.server, 'not a url')
  // With its user name and password left out of its name.
  const named = read([
    '--streamableHttp',
    'https://me:pw@mcp.example/mcp?token=x',
    '--oauth',
  ])
  assert.ok(!('error' in named))
  assert.equal(
    named.oauth!.server,
    'https://redacted:redacted@mcp.example/mcp?token=redacted',
  )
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
        child.on('exit', (code) => resolve({ code, stderr, stdout }))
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
  // A server flag is still refused, and --tokenDir is the gateway's.
  assert.ok('error' in fromFile(['--config', 'f.json', '--stateful']))
  const kept = fromFile(['--config', 'f.json', '--tokenDir', '/kept'])
  assert.ok('run' in kept)
  assert.deepEqual(kept.warnings, [])
})

test('an empty --tokenDir is refused, as an empty "tokenDir" in a file is', () => {
  for (const args of [
    [...remote, '--oauth', '--tokenDir='],
    [...remote, '--tokenDir', ''],
    ['--config', 'f.json', '--tokenDir='],
  ])
    assert.deepEqual(resolve(args), {
      warnings: [],
      error: 'Error: --tokenDir: Expected a non-empty string',
    })
})

test('--oauth takes no value: one after it is warned about, as after any switch', () => {
  const args = [...remote, '--oauth', 'yes']
  assert.deepEqual(unknownArguments(args, parseCli(args)), [
    'Ignored unexpected argument yes (an --stdio command with spaces must be quoted)',
  ])
  assert.deepEqual(read(args).oauthAsWritten, {})
})
