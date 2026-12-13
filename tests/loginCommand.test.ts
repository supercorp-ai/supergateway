import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { requestKey, type GrantValue } from '../src/lib/oauthGrant.js'
import { OAuthHttpError } from '../src/lib/oauthHttp.js'
import { OAuthLoginError } from '../src/lib/oauthLogin.js'
import { FileOAuthStorage, type OAuthRecord } from '../src/lib/oauthStorage.js'
import { userId } from '../src/lib/principal.js'
import { OAuthTokenError } from '../src/lib/oauthTokens.js'
import {
  EXIT,
  exitCodeOf,
  reaching,
  OAUTH_USAGE,
  runOAuthCommand,
  USAGE,
  type CommandIo,
} from '../src/loginCommand.js'
import {
  startOAuthServer,
  type OAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'
import {
  startGuardedMcp,
  type GuardedMcpServer,
} from './helpers/guarded-mcp-server.js'

// `supergateway oauth login` and `oauth logout`, run in this process with
// what they read and write given to them: a real authorization server and
// a real MCP server that wants its token.

interface SetUp {
  as: OAuthServer
  mcp: GuardedMcpServer
  dir: string
  tokens: string
  config: string
  storage: FileOAuthStorage
  /** The grant a gateway running `config` uses for `remote`. */
  record: OAuthRecord
}

const setUp = async (
  t: TestContext,
  o: { as?: OAuthServerOptions; config?: object } = {},
): Promise<SetUp> => {
  let mcp!: GuardedMcpServer
  const as = await startOAuthServer({
    clients: { gw: '', svc: 's3cret' },
    // The resource is the MCP server, at its own origin.
    prmChange: (prm) => ({ ...prm, resource: mcp.origin }),
    ...o.as,
  })
  t.after(() => as.close())
  mcp = await startGuardedMcp(
    (token) => token !== undefined && as.valid.has(token),
    () =>
      `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp"`,
  )
  t.after(() => mcp.close())
  const dir = mkdtempSync(join(tmpdir(), 'login-command-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const tokens = join(dir, 'tokens')
  const config = join(dir, 'servers.json')
  writeFileSync(
    config,
    JSON.stringify(
      o.config ?? {
        oauthDir: tokens,
        mcpServers: {
          remote: {
            url: `${mcp.origin}/mcp`,
            type: 'streamableHttp',
            oauth: { clientId: 'gw' },
          },
        },
      },
    ),
  )
  return {
    as,
    mcp,
    dir,
    tokens,
    config,
    storage: new FileOAuthStorage(tokens),
    record: {
      kind: 'grant',
      key: { principal: 'local', issuer: as.issuer, resource: mcp.origin },
    },
  }
}

// Where the authorization server sends the browser back to.
const redirectOf = async (url: string) => {
  const res = await fetch(url, { redirect: 'manual' })
  await res.text()
  return res.headers.get('location')!
}
// A user signing in in a browser on this machine.
const browse = async (url: string) => {
  const back = await fetch(await redirectOf(url))
  await back.text()
}

interface Run {
  code: Promise<number>
  /** What was written to stderr so far. */
  said(): string
  /** Types a line, as a user in a terminal does. */
  type(line: string): void
  opened: string[]
  stdin: PassThrough
  /** Each time the terminal was switched in or out of raw mode. */
  raw: boolean[]
}

const run = (
  args: string[],
  o: {
    terminal?: boolean
    browse?: boolean
    env?: NodeJS.ProcessEnv
    signal?: AbortSignal
    requestTimeout?: number
    fetch?: typeof fetch
  } = {},
): Run => {
  let said = ''
  const opened: string[] = []
  const raw: boolean[] = []
  const stdin = Object.assign(new PassThrough(), {
    isTTY: o.terminal ?? false,
    ...(o.terminal && { setRawMode: (on: boolean) => void raw.push(on) }),
  })
  const io: CommandIo = {
    env: o.env ?? {},
    stdin,
    stderr: { write: (text: string) => (said += text) },
    readFile: (path) => readFileSync(path, 'utf8'),
    openBrowser: async (url) => {
      opened.push(url)
      if (o.browse ?? true) void browse(url).catch(() => {})
      return true
    },
    signal: o.signal,
    requestTimeout: o.requestTimeout,
    fetch: o.fetch,
  }
  return {
    code: runOAuthCommand(args, io),
    said: () => said,
    type: (line) => stdin.write(`${line}\n`),
    opened,
    stdin,
    raw,
  }
}

const grantOf = async (setup: SetUp, record = setup.record) =>
  (await setup.storage.read(record))?.value as GrantValue | undefined

// Until `test` holds of what was said.
const until = async (one: Run, test: RegExp) => {
  for (let i = 0; i < 500 && !test.test(one.said()); i++) await delay(10)
  assert.match(one.said(), test)
}

test('login signs in in a browser and keeps the grant where the gateway finds it, saying where, never what', async (t) => {
  const setup = await setUp(t)
  const one = run(['login', 'remote', '--config', setup.config])
  assert.equal(await one.code, EXIT.done, one.said())
  assert.equal(one.opened.length, 1)
  const grant = (await grantOf(setup))!
  assert.equal(grant.clientId, 'gw')
  assert.match(
    one.said(),
    new RegExp(
      `^Sign in to ${setup.as.issuer} for remote: open http\\S+/authorize\\?\\S+\nLogged in to remote at ${setup.as.issuer}; the token is good until \\d{4}-\\S+Z\\. Kept in ${setup.tokens.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\n$`,
    ),
  )
  for (const secret of [grant.accessToken, grant.refreshToken!])
    assert.ok(!one.said().includes(secret))
  // Nothing left of the login under way.
  assert.deepEqual(await setup.storage.list('pending'), [])
})

test('login asks the server how it wants to be signed in to, then for the scopes configured', async (t) => {
  const setup = await setUp(t)
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: { clientId: 'gw', scopes: 'read' },
        },
      },
    }),
  )
  const one = run(['login', 'remote', '--config', setup.config])
  assert.equal(await one.code, EXIT.done, one.said())
  assert.equal((await grantOf(setup))!.scope, 'read')
  assert.equal(setup.mcp.refused, 1)
})

test('login with a code needs no terminal, and shows the code to check', async (t) => {
  const setup = await setUp(t)
  const one = run([
    'login',
    'remote',
    '--config',
    setup.config,
    '--oauthLoginMethod',
    'device',
  ])
  await until(one, /and check that it shows the code ABCD-EFGH\n/)
  assert.match(
    one.said(),
    /^Sign in to \S+ for remote: open \S+\/activate\?user_code=ABCD-EFGH, and check that it shows the code ABCD-EFGH\n/,
  )
  setup.as.approveDevices()
  assert.equal(await one.code, EXIT.done, one.said())
  assert.equal(one.opened.length, 0)
  assert.ok(await grantOf(setup))
})

test('login without a browser reads back the address the browser ended at, from a terminal', async (t) => {
  const setup = await setUp(t)
  const one = run(
    [
      'login',
      'remote',
      '--config',
      setup.config,
      '--oauthLoginMethod',
      'paste',
    ],
    {
      terminal: true,
    },
  )
  await until(one, /Then paste here the whole address the browser ends at:\n/)
  const address = /open (http\S+)/.exec(one.said())![1]
  // Signed in in a browser elsewhere: only the address it ended at comes
  // back. A blank line first is passed over.
  one.type('')
  one.type(await redirectOf(address))
  assert.equal(await one.code, EXIT.done, one.said())
  assert.equal(one.opened.length, 0)
  assert.ok(await grantOf(setup))
})

test('--oauthLoginMethod paste reads the address back, so with no terminal it exits 3 at once; a login configured to print waits for the browser', async (t) => {
  const setup = await setUp(t)
  for (const flag of [
    ['--oauthLoginMethod', 'paste'],
    ['--oauth-login-method=paste'],
  ]) {
    const one = run(['login', 'remote', '--config', setup.config, ...flag])
    assert.equal(await one.code, EXIT.needsTerminal, one.said())
    assert.match(one.said(), /there is no terminal to paste into/)
    assert.equal(one.opened.length, 0)
  }
  assert.equal(await grantOf(setup), undefined)
  // Configured to print: nothing opened, nothing read back, terminal or not.
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: { clientId: 'gw', loginMethod: 'print' },
        },
      },
    }),
  )
  const two = run(['login', 'remote', '--config', setup.config])
  await until(two, /open http\S+\n/)
  assert.doesNotMatch(two.said(), /paste/)
  await browse(/open (http\S+)/.exec(two.said())![1])
  assert.equal(await two.code, EXIT.done, two.said())
  assert.equal(two.opened.length, 0)
  assert.ok(await grantOf(setup))
})

test('--oauthLoginMethod browser or print is used over the method the file sets', async (t) => {
  let setup = await setUp(t)
  const configure = (loginMethod: string) =>
    writeFileSync(
      setup.config,
      JSON.stringify({
        oauthDir: setup.tokens,
        mcpServers: {
          remote: {
            url: `${setup.mcp.origin}/mcp`,
            type: 'streamableHttp',
            oauth: { clientId: 'gw', loginMethod },
          },
        },
      }),
    )
  // The file prints; the flag opens a browser.
  configure('print')
  const one = run([
    'login',
    'remote',
    '--config',
    setup.config,
    '--oauthLoginMethod',
    'browser',
  ])
  assert.equal(await one.code, EXIT.done, one.said())
  assert.equal(one.opened.length, 1)
  setup = await setUp(t)
  // The file signs in with a code; the flag prints and waits for the browser.
  configure('device')
  const two = run([
    'login',
    'remote',
    '--config',
    setup.config,
    '--oauthLoginMethod',
    'print',
  ])
  await until(two, /open http\S+\n/)
  assert.doesNotMatch(two.said(), /ABCD-EFGH/)
  await browse(/open (http\S+)/.exec(two.said())![1])
  assert.equal(await two.code, EXIT.done, two.said())
  assert.equal(two.opened.length, 0)
  assert.ok(await grantOf(setup))
})

test('--oauthLoginMethod auto means what it does on the gateway: a browser, the address said too, with no terminal and over the method the file sets', async (t) => {
  for (const loginMethod of [undefined, 'device', 'paste']) {
    const setup = await setUp(t)
    writeFileSync(
      setup.config,
      JSON.stringify({
        oauthDir: setup.tokens,
        mcpServers: {
          remote: {
            url: `${setup.mcp.origin}/mcp`,
            type: 'streamableHttp',
            oauth: { clientId: 'gw', ...(loginMethod && { loginMethod }) },
          },
        },
      }),
    )
    const one = run([
      'login',
      'remote',
      '--config',
      setup.config,
      '--oauthLoginMethod',
      'auto',
    ])
    assert.equal(await one.code, EXIT.done, one.said())
    assert.equal(one.opened.length, 1, String(loginMethod))
    assert.match(one.said(), /^Sign in to \S+ for remote: open http\S+\n/)
    assert.doesNotMatch(one.said(), /paste|ABCD-EFGH/)
    assert.ok(await grantOf(setup))
  }
})

test('a login that needs an address pasted back, with no terminal, exits 3 having done nothing', async (t) => {
  const setup = await setUp(t)
  // Configured to paste, or sent back to another machine.
  for (const oauth of [
    { clientId: 'gw', loginMethod: 'paste' },
    { clientId: 'gw', redirectUrl: 'https://gw.example/callback' },
    // Plain http is not this machine either, unless it is a loopback host.
    { clientId: 'gw', redirectUrl: 'http://gw.example/callback' },
  ]) {
    writeFileSync(
      setup.config,
      JSON.stringify({
        oauthDir: setup.tokens,
        mcpServers: {
          remote: {
            url: `${setup.mcp.origin}/mcp`,
            type: 'streamableHttp',
            oauth,
          },
        },
      }),
    )
    // So is a browser, by auto, sent back to another machine.
    const auto = 'redirectUrl' in oauth ? [['--oauthLoginMethod', 'auto']] : []
    for (const flags of [[], ...auto]) {
      const one = run(['login', 'remote', '--config', setup.config, ...flags])
      assert.equal(await one.code, EXIT.needsTerminal, JSON.stringify(oauth))
      assert.match(
        one.said(),
        /^Error: signing in to remote this way needs the address the browser ends at pasted back, and there is no terminal to paste into\. Run it in a terminal, or sign in with --oauthLoginMethod device\n$/,
      )
    }
  }
  assert.equal(setup.as.requests.length, 0)
  assert.equal(setup.mcp.refused, 0)
  // A redirect back to this machine, or a code, is fine.
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: { clientId: 'gw', loginMethod: 'device' },
        },
      },
    }),
  )
  const device = run(['login', 'remote', '--config', setup.config])
  await until(device, /ABCD-EFGH/)
  setup.as.approveDevices()
  assert.equal(await device.code, EXIT.done, device.said())
})

test("a URL without a file is signed in to with the gateway's --oauth flags, so the grant is the one such a gateway uses", async (t) => {
  const setup = await setUp(t)
  const url = `${setup.mcp.origin}/mcp`
  const one = run([
    'login',
    url,
    '--oauthDir',
    setup.tokens,
    '--oauthClientId',
    'gw',
    '--oauthScopes',
    'read',
  ])
  assert.equal(await one.code, EXIT.done, one.said())
  const grant = (await grantOf(setup))!
  assert.equal(grant.clientId, 'gw')
  assert.equal(grant.scope, 'read')
  assert.match(one.said(), new RegExp(`for ${url}: open `))
  // A client with its secret from the environment, as the gateway takes it.
  const svc = run(
    ['login', url, '--oauthDir', setup.tokens, '--oauthClientId', 'svc'],
    { env: { SUPERGATEWAY_OAUTH_CLIENT_SECRET: 's3cret' } },
  )
  assert.equal(await svc.code, EXIT.done, svc.said())
  assert.equal((await grantOf(setup))!.clientId, 'svc')
  // Turned off, the flags are said to be ignored: the login has the
  // client registered, as none is configured.
  const off = run([
    'login',
    url,
    '--oauthDir',
    setup.tokens,
    '--oauth=false',
    '--oauthClientId',
    'gw',
  ])
  assert.equal(await off.code, EXIT.done, off.said())
  assert.match(
    off.said(),
    /^Warning: Ignored --oauthClientId: --oauth is false\n/,
  )
  assert.match((await grantOf(setup))!.clientId, /^dyn-/)
  // A secret on the command line is in the process list, and said to be.
  const visible = run([
    'login',
    url,
    '--oauthDir',
    setup.tokens,
    '--oauthClientId',
    'svc',
    '--oauthClientSecret',
    's3cret',
  ])
  assert.equal(await visible.code, EXIT.done, visible.said())
  assert.match(
    visible.said(),
    /^Warning: --oauthClientSecret is visible to everyone on this machine in the process list: set SUPERGATEWAY_OAUTH_CLIENT_SECRET or --oauthClientSecretFile instead\n/,
  )
  assert.ok(!visible.said().includes('s3cret'))
  // What is wrong with a flag is said by its name.
  const wrong = run([
    'login',
    url,
    '--oauthDir',
    setup.tokens,
    '--oauthCallbackPort',
    'x',
  ])
  assert.equal(await wrong.code, EXIT.failed, wrong.said())
  assert.match(wrong.said(), /--oauthCallbackPort must be a port/)
  assert.doesNotMatch(wrong.said(), /oauth\.callbackPort/)
})

test('a login the user turns down exits 4; one the server refuses, 4; one it cannot answer, 75', async (t) => {
  const denied = await setUp(t, { as: { deny: true } })
  const one = run(['login', 'remote', '--config', denied.config])
  assert.equal(await one.code, EXIT.refused, one.said())
  assert.match(one.said(), /^Sign in to [^\n]+\nError: /)
  assert.equal(await grantOf(denied), undefined)

  const refused = await setUp(t, {
    as: { tokenFailures: [{ status: 400, body: { error: 'invalid_grant' } }] },
  })
  const two = run(['login', 'remote', '--config', refused.config])
  assert.equal(await two.code, EXIT.refused, two.said())

  const failing = await setUp(t, {
    as: { tokenFailures: [{ status: 503, body: { error: 'unavailable' } }] },
  })
  const three = run(['login', 'remote', '--config', failing.config])
  assert.equal(await three.code, EXIT.tryLater, three.said())
})

test('a server that cannot be reached exits 75; one with nothing to sign in to, 1', async (t) => {
  const setup = await setUp(t)
  // A port nothing listens on.
  const closed = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })
  const gone = run(['login', `http://127.0.0.1:${closed}/mcp`], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
  })
  assert.equal(await gone.code, EXIT.tryLater, gone.said())
  assert.match(
    gone.said(),
    /^Error: Could not reach http:\/\/127\.0\.0\.1:\d+\/mcp: /,
  )

  // A server that does not ask for a token, and names nowhere to sign in.
  const bare = await startOAuthServer({ prm: 'none', metadata: 'none' })
  t.after(() => bare.close())
  const open = run(['login', `${bare.origin}/open`], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
  })
  assert.equal(await open.code, EXIT.failed, open.said())
  assert.equal(
    open.said(),
    `Error: ${bare.origin}/open does not ask for a login (it answered 404 without a token), and names no authorization server\n`,
  )
})

test('login by URL uses the entry with that URL, or else the top level’s settings', async (t) => {
  const setup = await setUp(t, { as: { registration: true } })
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      oauth: { loginMethod: 'device' },
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: { clientId: 'gw', loginMethod: 'browser' },
        },
      },
    }),
  )
  // The entry's: a browser.
  const named = run([
    'login',
    `${setup.mcp.origin}/mcp`,
    '--config',
    setup.config,
  ])
  assert.equal(await named.code, EXIT.done, named.said())
  assert.equal(named.opened.length, 1)
  // Another path on the same server: the top level's, a code.
  const other = run([
    'login',
    `${setup.mcp.origin}/sse`,
    '--config',
    setup.config,
  ])
  await until(other, /ABCD-EFGH/)
  assert.match(other.said(), new RegExp(`for ${setup.mcp.origin}/sse:`))
  setup.as.approveDevices()
  assert.equal(await other.code, EXIT.done, other.said())
  assert.equal(other.opened.length, 0)
})

test('login by URL with no file signs in with defaults, kept where the gateway keeps them', async (t) => {
  const setup = await setUp(t, { as: { registration: true } })
  const one = run(['login', `${setup.mcp.origin}/mcp`], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
  })
  assert.equal(await one.code, EXIT.done, one.said())
  // A client it registered (no clientId was given).
  assert.notEqual((await grantOf(setup))!.clientId, 'gw')
})

test('a combined entry’s server is named entry/server', async (t) => {
  const setup = await setUp(t, {
    config: {
      mcpServers: {
        both: {
          outputTransport: 'streamableHttp',
          mcpServers: {
            inner: {
              url: 'MCP_URL',
              type: 'streamableHttp',
              oauth: { clientId: 'gw' },
            },
            local: { command: 'node', args: ['x.js'] },
          },
        },
      },
    },
  })
  const text = readFileSync(setup.config, 'utf8').replace(
    'MCP_URL',
    `${setup.mcp.origin}/mcp`,
  )
  writeFileSync(setup.config, text)
  const one = run(['login', 'both/inner', '--config', setup.config], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
  })
  assert.equal(await one.code, EXIT.done, one.said())
  assert.match(one.said(), /for both\/inner:/)
  assert.ok(await grantOf(setup))
  const local = run(['login', 'both/local', '--config', setup.config])
  assert.equal(await local.code, EXIT.failed)
  assert.equal(
    local.said(),
    `Error: ${setup.config} has no server both/local; it has both/inner\n`,
  )
})

test('names that are not remote servers that sign in are said to be so', async (t) => {
  const setup = await setUp(t, {
    config: {
      mcpServers: {
        here: {
          command: 'node',
          args: ['x.js'],
          outputTransport: 'sse',
          path: '/here',
        },
        plain: {
          url: 'https://plain.example/mcp',
          type: 'streamableHttp',
          outputTransport: 'sse',
          path: '/plain',
        },
        other: {
          url: 'https://other.example/mcp',
          type: 'streamableHttp',
          outputTransport: 'sse',
          path: '/other',
        },
      },
    },
  })
  const said = async (args: string[]) => {
    const one = run(args)
    assert.equal(await one.code, EXIT.failed)
    return one.said()
  }
  assert.equal(
    await said(['login', 'here', '--config', setup.config]),
    `Error: here in ${setup.config} runs a server of its own; only a remote one (a "url") is signed in to\n`,
  )
  assert.equal(
    await said(['login', 'nope', '--config', setup.config]),
    `Error: ${setup.config} has no server nope; it has plain, other\n`,
  )
  // A URL only at its start: a name with one inside is a name.
  assert.equal(
    await said(['login', 'my http://x', '--config', setup.config]),
    `Error: ${setup.config} has no server my http://x; it has plain, other\n`,
  )
  assert.equal(
    await said(['login', 'plain', '--config', setup.config]),
    `Error: plain in ${setup.config} does not sign in: give it "oauth": {} (or set "oauth" at the top level)\n`,
  )
  assert.equal(
    await said(['login', 'remote']),
    'Error: "remote" is no URL; to name a server, give the file it is in with --config\n',
  )
  assert.match(await said(['login', 'http://u:p@[bad/mcp']), /^Error: /)
  // A file with no remote server at all.
  writeFileSync(
    setup.config,
    JSON.stringify({
      mcpServers: { here: { command: 'node', args: ['x.js'] } },
    }),
  )
  assert.equal(
    await said(['login', 'nope', '--config', setup.config]),
    `Error: ${setup.config} has no server nope\n`,
  )
})

test('a file that cannot be read or used exits 1, saying why', async (t) => {
  const setup = await setUp(t)
  const missing = run([
    'login',
    'remote',
    '--config',
    join(setup.dir, 'no.json'),
  ])
  assert.equal(await missing.code, EXIT.failed)
  assert.match(missing.said(), /^Error: Cannot read .*no\.json: /)
  writeFileSync(setup.config, '{"mcpServers": ')
  const broken = run(['login', 'remote', '--config', setup.config])
  assert.equal(await broken.code, EXIT.failed)
  assert.match(broken.said(), /servers\.json/)
})

test('what the command line gets wrong is said with how to use it', async (t) => {
  const cases: Array<[string[], string]> = [
    [
      ['login'],
      'oauth login takes one server: its name in --config, or its URL',
    ],
    [
      ['login', 'a', 'b'],
      'oauth login takes one server: its name in --config, or its URL',
    ],
    [
      ['logout'],
      'oauth logout takes one server: its name in --config, or its URL',
    ],
    [['login', 'a', '--nope'], 'Unknown option --nope'],
    [['login', 'a', '--oauthFoo', 'x'], 'Unknown option --oauthFoo'],
    [['login', 'a', '--oauthDir='], '--oauthDir: Expected a non-empty string'],
    [
      ['login', 'a', '--config', 'f', '--oauthClientId', 'x'],
      '--oauthClientId is for a URL signed in to without --config: set "oauth" in the file instead',
    ],
    [
      ['logout', '--all', '--user', 'i', 's', '--oauth'],
      "--oauth is for the gateway's own logins: not with --user or --principal",
    ],
    [
      ['logout', 'a', '--oauthLoginMethod', 'paste'],
      '--oauthLoginMethod is for oauth login',
    ],
    [
      ['login', 'a', '--oauthLoginMethod', 'hosted'],
      '--oauthLoginMethod takes auto, browser, paste, print or device',
    ],
    [['login', 'a', '--noBrowser'], 'Unknown option --noBrowser'],
    [['login', 'a', '--deviceCode'], 'Unknown option --deviceCode'],
    [['login', 'a', '--prune'], '--prune is for oauth logout'],
    [
      ['logout', 'a', '--prune', '--config', 'f'],
      '--prune removes the logins of every server not in the file: name none',
    ],
    [['logout', '--prune'], '--prune needs --config'],
    [['login', 'a', '--user', 'i', 's'], '--user is for oauth logout'],
    [['login', 'a', '--principal', 'p'], '--principal is for oauth logout'],
    [['login', '--all'], '--all is for oauth logout'],
    [
      ['logout', 'a', '--user', 'i', 's', '--principal', 'p'],
      '--user and --principal name one user: give one',
    ],
    [
      ['logout', 'a', '--user', 'i'],
      "--user takes the issuer of the user's access tokens, then their subject",
    ],
    [
      ['logout', 'a', '--user', 'i', ''],
      "--user takes the issuer of the user's access tokens, then their subject",
    ],
    ...[
      '',
      'local',
      'user:5f1d',
      `user:${'A'.repeat(64)}`,
      `x${userId('i', 's')}`,
      `${userId('i', 's')}x`,
    ].map(
      (principal) =>
        [
          ['logout', '--all', '--principal', principal],
          '--principal takes a user\'s id, as hooks are given it ("user:" and 64 hex digits); without --user or --principal, oauth logout removes the gateway\'s own logins',
        ] as const,
    ),
    [
      ['logout', '--prune', '--config', 'f', '--principal', userId('i', 's')],
      "--prune is for the gateway's own logins: not with --user or --principal",
    ],
    [
      ['logout', '--all'],
      "--all is for one user's logins: with --user or --principal",
    ],
    [
      ['logout', 'a', '--all', '--principal', userId('i', 's')],
      "--all removes the user's logins of every server: name none",
    ],
    [
      ['logout', '--principal', userId('i', 's')],
      'oauth logout takes one server: its name in --config, or its URL',
    ],
  ]
  for (const [args, problem] of cases) {
    const one = run(args)
    assert.equal(await one.code, EXIT.failed, args.join(' '))
    assert.equal(one.said(), `Error: ${problem}\n\n${USAGE}\n`, args.join(' '))
  }
  for (const help of ['--help', '-h']) {
    const one = run(['login', help])
    assert.equal(await one.code, EXIT.done)
    assert.match(one.said(), /supergateway oauth login <name\|url>/)
    assert.match(one.said(), /supergateway oauth logout --prune/)
    assert.equal(one.said(), USAGE)
  }
  // The old flag is no longer the command's: unknown, as any other.
  const old = run(['login', 'a', '--tokenDir', 'd'])
  assert.equal(await old.code, EXIT.failed)
  assert.equal(old.said(), `Error: Unknown option --tokenDir\n\n${USAGE}\n`)
})

test('oauth with no command, or one it does not know, says how to use it, as a usage error does', async () => {
  for (const [args, said] of [
    [[], 'Error: oauth takes a command: login or logout\n\n'],
    [['status'], 'Error: Unknown command oauth status\n\n'],
    [['Login'], 'Error: Unknown command oauth Login\n\n'],
  ] as const) {
    const one = run([...args])
    assert.equal(await one.code, EXIT.failed, args.join(' '))
    assert.equal(one.said(), `${said}${OAUTH_USAGE}`, args.join(' '))
  }
  for (const help of ['--help', '-h']) {
    const one = run([help])
    assert.equal(await one.code, EXIT.done)
    assert.equal(one.said(), OAUTH_USAGE)
  }
  assert.match(
    OAUTH_USAGE,
    /^Usage:\n {2}supergateway oauth login .*\n {2}supergateway oauth logout /,
  )
})

test('logins are kept in --oauthDir, else the file’s oauthDir, else SUPERGATEWAY_OAUTH_DIR, else the default; never SUPERGATEWAY_TOKEN_DIR', async (t) => {
  const setup = await setUp(t, { as: { clients: { svc: 's3cret' } } })
  const write = (oauthDir?: string) =>
    writeFileSync(
      setup.config,
      JSON.stringify({
        ...(oauthDir && { oauthDir }),
        mcpServers: {
          remote: {
            url: `${setup.mcp.origin}/mcp`,
            type: 'streamableHttp',
            oauth: {
              grant: 'client_credentials',
              issuer: setup.as.issuer,
              clientId: 'svc',
              clientSecret: 's3cret',
            },
          },
        },
      }),
    )
  const kept = async (dir: string) =>
    (await new FileOAuthStorage(dir).list('grant')).length
  const [a, b, c, old, config] = ['a', 'b', 'c', 'old', 'config'].map((one) =>
    join(setup.dir, one),
  )
  write(b)
  // SUPERGATEWAY_TOKEN_DIR is not read: an unknown variable, as any other.
  const base = {
    XDG_CONFIG_HOME: config,
    APPDATA: config,
    SUPERGATEWAY_TOKEN_DIR: old,
  }
  const env = { ...base, SUPERGATEWAY_OAUTH_DIR: c }
  const first = run(
    ['login', 'remote', '--config', setup.config, '--oauthDir', a],
    { env },
  )
  assert.equal(await first.code, EXIT.done, first.said())
  assert.deepEqual([await kept(a), await kept(b), await kept(c)], [1, 0, 0])
  const second = run(['login', 'remote', '--config', setup.config], { env })
  assert.equal(await second.code, EXIT.done, second.said())
  assert.deepEqual([await kept(a), await kept(b), await kept(c)], [1, 1, 0])
  write()
  const third = run(['login', 'remote', '--config', setup.config], { env })
  assert.equal(await third.code, EXIT.done, third.said())
  assert.deepEqual([await kept(a), await kept(b), await kept(c)], [1, 1, 1])
  // Else the default, in the user's config directory.
  const fourth = run(['login', 'remote', '--config', setup.config], {
    env: base,
  })
  assert.equal(await fourth.code, EXIT.done, fourth.said())
  assert.equal(await kept(join(config, 'supergateway', 'oauth')), 1)
  assert.equal(await kept(old), 0)
})

test('a client that is its own account logs in without anyone, and is refused with 4', async (t) => {
  const setup = await setUp(t, {
    config: {
      mcpServers: {
        remote: {
          url: 'MCP_URL',
          type: 'streamableHttp',
          oauth: {
            grant: 'client_credentials',
            issuer: 'ISSUER',
            clientId: 'svc',
            clientSecret: 's3cret',
          },
        },
      },
    },
  })
  const configure = (secret: string) =>
    writeFileSync(
      setup.config,
      readFileSync(setup.config, 'utf8')
        .replace('MCP_URL', `${setup.mcp.origin}/mcp`)
        .replace('ISSUER', setup.as.issuer)
        .replace(/"clientSecret":"[^"]*"/, `"clientSecret":"${secret}"`),
    )
  configure('s3cret')
  const env = { SUPERGATEWAY_OAUTH_DIR: setup.tokens }
  // With no terminal: no one is asked anything.
  const one = run(
    [
      'login',
      'remote',
      '--config',
      setup.config,
      '--oauthLoginMethod',
      'paste',
    ],
    {
      env,
    },
  )
  assert.equal(await one.code, EXIT.done, one.said())
  assert.equal(one.opened.length, 0)
  const record = {
    ...setup.record,
    key: { ...setup.record.key, clientId: 'svc' },
  }
  const first = (await grantOf(setup, record))!.accessToken
  // A login now is a new token, whatever is kept.
  const again = run(['login', 'remote', '--config', setup.config], { env })
  assert.equal(await again.code, EXIT.done, again.said())
  assert.notEqual((await grantOf(setup, record))!.accessToken, first)
  assert.equal(setup.as.grants.client_credentials, 2)

  configure('wrong')
  const refused = run(['login', 'remote', '--config', setup.config], { env })
  assert.equal(await refused.code, EXIT.refused, refused.said())
  assert.match(refused.said(), /invalid_client/)
  assert.ok(!refused.said().includes('wrong'))
})

test('settings that cannot work are said before anyone is asked, and exit 1', async (t) => {
  const setup = await setUp(t, {
    config: {
      mcpServers: {
        remote: {
          url: 'https://remote.example/mcp',
          type: 'streamableHttp',
          oauth: { grant: 'client_credentials', clientId: 'svc' },
        },
      },
    },
  })
  const one = run(['login', 'remote', '--config', setup.config], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
  })
  assert.equal(await one.code, EXIT.failed)
  assert.match(one.said(), /^Error: [^\n]+\n$/)
  assert.match(
    one.said(),
    /"grant": "client_credentials" needs issuer or tokenUrl, so its credentials go only to the server meant/,
  )
  assert.match(
    one.said(),
    /"grant": "client_credentials" needs clientId, and clientSecret or clientPrivateKey/,
  )
})

test('a login stopped by a signal ends, letting go of what it held; the next takes it up', async (t) => {
  const setup = await setUp(t)
  const stop = new AbortController()
  const one = run(['login', 'remote', '--config', setup.config], {
    browse: false,
    signal: stop.signal,
  })
  await until(one, /Sign in to/)
  const address = /open (http\S+)/.exec(one.said())![1]
  stop.abort(new Error('Caught SIGINT'))
  assert.equal(await one.code, EXIT.failed, one.said())
  assert.match(one.said(), /\nError: .*\n$/)
  // The next login is not kept waiting on the one stopped: it takes up the
  // address already shown (the browser may still be on it), as its own.
  const two = run(['login', 'remote', '--config', setup.config])
  await until(two, /Sign in to/)
  assert.equal(/open (http\S+)/.exec(two.said())![1], address)
  assert.doesNotMatch(two.said(), /Another supergateway/)
  await browse(address)
  assert.equal(await two.code, EXIT.done, two.said())
  assert.ok(await grantOf(setup))
})

test('logout revokes the grant’s tokens, removes it, and is done whether or not there was one', async (t) => {
  const setup = await setUp(t)
  const login = run(['login', 'remote', '--config', setup.config])
  assert.equal(await login.code, EXIT.done, login.said())
  const grant = (await grantOf(setup))!
  const out = run(['logout', 'remote', '--config', setup.config])
  assert.equal(await out.code, EXIT.done, out.said())
  assert.equal(out.said(), 'Logged out of remote\n')
  assert.deepEqual(
    setup.as.revocations.map((one) => [one.token, one.hint, one.client]),
    [
      [grant.refreshToken, 'refresh_token', 'gw'],
      [grant.accessToken, 'access_token', 'gw'],
    ],
  )
  assert.equal(await grantOf(setup), undefined)
  assert.ok(!setup.as.valid.has(grant.accessToken))
  const again = run(['logout', 'remote', '--config', setup.config])
  assert.equal(await again.code, EXIT.done)
  assert.equal(again.said(), 'Not logged in to remote: nothing to remove\n')
})

test('a revoke that fails, or cannot be asked for, is a warning; the grant is removed all the same', async (t) => {
  const noRevoke = await setUp(t, {
    as: {
      metadataChange: (metadata) => {
        delete metadata.revocation_endpoint
        return metadata
      },
    },
  })
  assert.equal(
    await run(['login', 'remote', '--config', noRevoke.config]).code,
    EXIT.done,
  )
  const out = run(['logout', 'remote', '--config', noRevoke.config])
  assert.equal(await out.code, EXIT.done)
  assert.equal(
    out.said(),
    `Warning: ${noRevoke.as.issuer} offers no way to revoke tokens: they are removed here, and stay good there until they expire\nLogged out of remote\n`,
  )
  assert.equal(await grantOf(noRevoke), undefined)

  const failing = await setUp(t)
  assert.equal(
    await run(['login', 'remote', '--config', failing.config]).code,
    EXIT.done,
  )
  // The revocation endpoint is gone (the server answers 404 there now).
  const revoke = new URL(`${failing.as.issuer}/revoke`)
  failing.as.options.awayFrom = [revoke.pathname]
  const failed = run(['logout', 'remote', '--config', failing.config])
  assert.equal(await failed.code, EXIT.done)
  assert.match(
    failed.said(),
    /^Warning: \S+ did not revoke the refresh token or the access token: removed here, it may stay good there until it expires\nLogged out of remote\n$/,
  )
  assert.equal(await grantOf(failing), undefined)
})

test('a grant that cannot be read is removed by logout, unrevoked', async (t) => {
  const setup = await setUp(t)
  assert.equal(
    await run(['login', 'remote', '--config', setup.config]).code,
    EXIT.done,
  )
  const [file] = (await import('node:fs'))
    .readdirSync(setup.tokens)
    .filter((name) => /^grant-.*\.json$/.test(name))
  writeFileSync(join(setup.tokens, file), '{"half a reco')
  await assert.rejects(setup.storage.read(setup.record))
  const out = run(['logout', 'remote', '--config', setup.config])
  assert.equal(await out.code, EXIT.done, out.said())
  assert.match(
    out.said(),
    /^Warning: .*: it is removed without being revoked\nLogged out of remote\n$/,
  )
  assert.equal(await setup.storage.read(setup.record), undefined)
  assert.deepEqual(setup.as.revocations, [])
  // And the next login is kept as usual.
  assert.equal(
    await run(['login', 'remote', '--config', setup.config]).code,
    EXIT.done,
  )
  assert.ok(await grantOf(setup))
})

test('a server that cannot be asked has the logins kept for its URL removed, unrevoked, and no other server’s', async (t) => {
  const setup = await setUp(t)
  // Down; another server's metadata named it, by its origin, once.
  const down = await answering(t, 503)
  const origin = new URL(down.url).origin
  const url = `${origin}/a/mcp`
  const grant = {
    accessToken: 'at',
    refreshToken: 'rt',
    tokenType: 'Bearer',
    clientId: 'gw',
    issuedAt: Date.now(),
  }
  const at = (resource: string, more: Record<string, string> = {}) => ({
    principal: 'local',
    issuer: 'https://as.example',
    resource,
    ...more,
  })
  const mine: OAuthRecord[] = [
    { kind: 'grant', key: at(url) },
    { kind: 'pending', key: at(url) },
  ]
  const others: OAuthRecord[] = [
    // The origin's (metadata named it so), another path's, one below it.
    { kind: 'grant', key: at(origin) },
    { kind: 'grant', key: at(`${origin}/b/mcp`) },
    { kind: 'grant', key: at(`${url}/more`) },
    // A client that is its own account, there.
    { kind: 'grant', key: at(url, { clientId: 'svc' }) },
  ]
  for (const one of [...mine, ...others])
    await setup.storage.write(one, grant, 0)
  const env = { SUPERGATEWAY_OAUTH_DIR: setup.tokens }
  // Its query is not part of what it is (and is not said: a key there can
  // go by any name).
  const out = run(['logout', `${url}?session=1`], { env })
  assert.equal(await out.code, EXIT.done, out.said())
  assert.equal(
    out.said(),
    `Warning: The MCP server at ${origin} answered 503: try again later: the logins kept for ${url} are removed without being revoked\nLogged out of ${url}?…\n`,
  )
  for (const one of mine)
    assert.equal(await setup.storage.read(one), undefined, one.kind)
  for (const one of others)
    assert.ok(await setup.storage.read(one), JSON.stringify(one.key))
  // Again, with nothing of its own left: nothing removed, and what may
  // still be kept elsewhere, and how to remove it, said.
  const again = run(['logout', url], { env })
  assert.equal(await again.code, EXIT.done, again.said())
  assert.equal(
    again.said(),
    `Warning: The MCP server at ${origin} answered 503: try again later: no login is kept for ${url}; any kept for this server under another resource stays: log out again once it can be asked, or take it out of the config file and run supergateway oauth logout --prune --config file --oauthDir dir\nNothing removed for ${url}\n`,
  )
  // A client that is its own account: its own client's, for what it asks.
  const asks = { scopes: 'read' }
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url,
          type: 'streamableHttp',
          oauth: {
            grant: 'client_credentials',
            issuer: 'https://as.example',
            clientId: 'svc',
            clientSecret: 's3cret',
            ...asks,
          },
        },
      },
    }),
  )
  const request = requestKey({ scope: 'read' })!
  const own: OAuthRecord = {
    kind: 'grant',
    key: at(url, { clientId: 'svc', request }),
  }
  const elses: OAuthRecord[] = [
    { kind: 'grant', key: at(url, { clientId: 'svc' }) },
    {
      kind: 'grant',
      key: at(url, { clientId: 'svc', request: '0'.repeat(32) }),
    },
    { kind: 'grant', key: at(url, { clientId: 'other', request }) },
    { kind: 'grant', key: at(url) },
  ]
  // (Written unless still there from above.)
  for (const one of [own, ...elses])
    if (!(await setup.storage.read(one)))
      await setup.storage.write(one, grant, 0)
  const client = run(['logout', 'remote', '--config', setup.config])
  assert.equal(await client.code, EXIT.done, client.said())
  assert.match(client.said(), /\nLogged out of remote\n$/)
  assert.equal(await setup.storage.read(own), undefined)
  for (const one of elses)
    assert.ok(await setup.storage.read(one), JSON.stringify(one.key))
  assert.deepEqual(setup.as.revocations, [])
})

test('logout --prune removes, and revokes, the logins of servers the file no longer names', async (t) => {
  const setup = await setUp(t)
  assert.equal(
    await run(['login', 'remote', '--config', setup.config]).code,
    EXIT.done,
  )
  // A login for a server since taken out of the file.
  const gone: OAuthRecord = {
    kind: 'grant',
    key: {
      principal: 'local',
      issuer: setup.as.issuer,
      resource: 'https://gone.example/mcp',
    },
  }
  await setup.storage.write(
    gone,
    {
      ...(await grantOf(setup))!,
      accessToken: 'at-gone',
      refreshToken: 'rt-gone',
    },
    0,
  )
  const pending: OAuthRecord = { ...gone, kind: 'pending' }
  await setup.storage.write(pending, { started: 1 }, 0)
  // Not the gateway's own sign-in (a user's): never pruned.
  const others: OAuthRecord = {
    ...gone,
    key: { ...gone.key, principal: userId(setup.as.issuer, 'carol') },
  }
  await setup.storage.write(others, (await grantOf(setup))!, 0)
  const out = run(['logout', '--prune', '--config', setup.config])
  assert.equal(await out.code, EXIT.done, out.said())
  assert.equal(
    out.said(),
    [
      `Removed the login for https://gone.example/mcp at ${setup.as.issuer}`,
      `Removed the login under way for https://gone.example/mcp at ${setup.as.issuer}`,
      'Removed 2',
      '',
    ].join('\n'),
  )
  assert.deepEqual(
    setup.as.revocations.map((one) => one.token),
    ['rt-gone', 'at-gone'],
  )
  assert.equal(await setup.storage.read(gone), undefined)
  assert.equal(await setup.storage.read(pending), undefined)
  assert.ok(await grantOf(setup))
  assert.ok(await setup.storage.read(others))
  const again = run(['logout', '--prune', '--config', setup.config])
  assert.equal(await again.code, EXIT.done)
  assert.equal(again.said(), 'Nothing to remove\n')
})

// What one user of a server that signs in each user leaves in the store:
// their logins, one under way, and their links and sign-ins on the
// connect page; beside another user's, and the gateway's own.
const users = async (setup: SetUp) => {
  assert.equal(
    await run(['login', 'remote', '--config', setup.config]).code,
    EXIT.done,
  )
  const grant = (await grantOf(setup))!
  const alice = userId(setup.as.issuer, 'alice')
  const bob = userId(setup.as.issuer, 'bob')
  const grantFor = (principal: string, resource: string): OAuthRecord => ({
    kind: 'grant',
    key: { principal, issuer: setup.as.issuer, resource },
  })
  const records = {
    alice: grantFor(alice, setup.mcp.origin),
    alicesOther: grantFor(alice, 'https://other.example/mcp'),
    alicesUnderWay: {
      ...grantFor(alice, 'https://other.example/mcp'),
      kind: 'pending',
    } as OAuthRecord,
    bob: grantFor(bob, setup.mcp.origin),
    link: { kind: 'link', key: { link: 'l-alice' } } as OAuthRecord,
    otherLink: { kind: 'link', key: { link: 'l-alice-2' } } as OAuthRecord,
    signin: { kind: 'signin', key: { signin: 's-alice' } } as OAuthRecord,
    bobsLink: { kind: 'link', key: { link: 'l-bob' } } as OAuthRecord,
    user: { kind: 'user', key: { user: alice } } as OAuthRecord,
  }
  const write = (record: OAuthRecord, value: unknown) =>
    setup.storage.write(record, value, 0)
  await write(records.alice, {
    ...grant,
    accessToken: 'at-a',
    refreshToken: 'rt-a',
  })
  await write(records.alicesOther, {
    ...grant,
    accessToken: 'at-o',
    refreshToken: 'rt-o',
  })
  await write(records.alicesUnderWay, { method: 'hosted', expiresAt: 1 })
  await write(records.bob, {
    ...grant,
    accessToken: 'at-b',
    refreshToken: 'rt-b',
  })
  const page = (server: string, id: string) => ({
    server,
    principal: { id, issuer: setup.as.issuer },
    expiresAt: Date.now() + 60_000,
  })
  await write(records.link, page('remote', alice))
  await write(records.otherLink, page('other', alice))
  await write(records.signin, page('remote', alice))
  await write(records.bobsLink, page('remote', bob))
  await write(records.user, {
    links: {
      remote: { id: 'l-alice', expiresAt: Date.now() + 60_000 },
      other: { id: 'l-alice-2', expiresAt: Date.now() + 60_000 },
    },
    signins: [
      { id: 's-alice', server: 'remote', expiresAt: Date.now() + 60_000 },
      { id: 's-alice-2', server: 'other', expiresAt: Date.now() + 60_000 },
    ],
  })
  return { records, alice }
}

test('login and logout of a server that signs in each user say it is not theirs to do, and touch no user’s login', async (t) => {
  const setup = await setUp(t)
  const config = (setup: SetUp, tokenSharing: string) =>
    writeFileSync(
      setup.config,
      JSON.stringify({
        oauthDir: setup.tokens,
        baseUrl: 'https://gw.example',
        jwt: { issuer: setup.as.issuer },
        mcpServers: {
          remote: {
            url: `${setup.mcp.origin}/mcp`,
            type: 'streamableHttp',
            oauth: { clientId: 'gw', tokenSharing },
          },
        },
      }),
    )
  config(setup, 'user')
  const alices: OAuthRecord = {
    kind: 'grant',
    key: {
      principal: userId(setup.as.issuer, 'alice'),
      issuer: setup.as.issuer,
      resource: setup.mcp.origin,
    },
  }
  await setup.storage.write(
    alices,
    { accessToken: 'at-alice', clientId: 'gw', scopes: [] },
    0,
  )
  const ownEach =
    'remote signs in each user with their own account ("tokenSharing": "user"), through the gateway\'s connect page: supergateway oauth login and logout are for the gateway\'s own'
  const login = run(['login', 'remote', '--config', setup.config])
  assert.equal(await login.code, EXIT.failed)
  assert.equal(login.said(), `Error: ${ownEach}\n`)
  assert.deepEqual(login.opened, [])
  const logout = run(['logout', 'remote', '--config', setup.config])
  assert.equal(await logout.code, EXIT.done, logout.said())
  assert.ok(logout.said().includes(`Warning: ${ownEach}`), logout.said())
  assert.ok(await setup.storage.read(alices))
  assert.equal(setup.as.revocations.length, 0)
})

test('logout --all --user removes one user’s logins of every server, revoking them, and their links; no one else’s', async (t) => {
  const setup = await setUp(t)
  const { records } = await users(setup)
  const out = run([
    'logout',
    '--all',
    '--user',
    setup.as.issuer,
    'alice',
    '--oauthDir',
    setup.tokens,
  ])
  assert.equal(await out.code, EXIT.done, out.said())
  const lines = out.said().split('\n')
  assert.deepEqual(lines.slice(-4), [
    `Removed the login under way for https://other.example/mcp at ${setup.as.issuer}`,
    'Removed 3 of their links and sign-ins',
    'Removed 6',
    '',
  ])
  assert.deepEqual(lines.slice(0, 2).sort(), [
    `Removed the login for ${setup.mcp.origin} at ${setup.as.issuer}`,
    `Removed the login for https://other.example/mcp at ${setup.as.issuer}`,
  ])
  // Revoked, each as the client it was issued to.
  assert.deepEqual(setup.as.revocations.map((one) => one.token).sort(), [
    'at-a',
    'at-o',
    'rt-a',
    'rt-o',
  ])
  for (const gone of [
    records.alice,
    records.alicesOther,
    records.alicesUnderWay,
    records.link,
    records.otherLink,
    records.signin,
    records.user,
  ])
    assert.equal(await setup.storage.read(gone), undefined, gone.kind)
  // Bob's, and the gateway's own, are as they were.
  assert.ok(await setup.storage.read(records.bob))
  assert.ok(await setup.storage.read(records.bobsLink))
  assert.ok(await grantOf(setup))
  const again = run([
    'logout',
    '--all',
    '--user',
    setup.as.issuer,
    'alice',
    '--oauthDir',
    setup.tokens,
  ])
  assert.equal(await again.code, EXIT.done)
  assert.equal(again.said(), 'Nothing kept for that user to remove\n')
})

test('logout of one server --principal removes that user’s logins and links for it alone', async (t) => {
  const setup = await setUp(t)
  const { records, alice } = await users(setup)
  const out = run([
    'logout',
    'remote',
    '--principal',
    alice,
    '--config',
    setup.config,
  ])
  assert.equal(await out.code, EXIT.done, out.said())
  assert.equal(
    out.said(),
    [
      `Removed the login for ${setup.mcp.origin} at ${setup.as.issuer}`,
      'Removed 2 of their links and sign-ins',
      'Removed 3',
      '',
    ].join('\n'),
  )
  assert.equal(await setup.storage.read(records.alice), undefined)
  assert.equal(await setup.storage.read(records.link), undefined)
  assert.equal(await setup.storage.read(records.signin), undefined)
  // Another server's stays, and their record keeps its link and sign-in.
  assert.ok(await setup.storage.read(records.alicesOther))
  assert.ok(await setup.storage.read(records.alicesUnderWay))
  assert.ok(await setup.storage.read(records.otherLink))
  const kept = (await setup.storage.read(records.user))!.value as {
    links: object
    signins: Array<{ server: string }>
  }
  assert.deepEqual(Object.keys(kept.links), ['other'])
  assert.deepEqual(
    kept.signins.map((one) => one.server),
    ['other'],
  )
  assert.ok(await setup.storage.read(records.bob))
  // Their last link for a server gone too, the record goes.
  const other = run([
    'logout',
    '--all',
    '--principal',
    alice,
    '--oauthDir',
    setup.tokens,
  ])
  assert.equal(await other.code, EXIT.done, other.said())
  assert.equal(await setup.storage.read(records.user), undefined)
  // Of a server with nothing of theirs left: nothing to remove.
  const none = run([
    'logout',
    'remote',
    '--principal',
    alice,
    '--config',
    setup.config,
  ])
  assert.equal(await none.code, EXIT.done)
  assert.equal(none.said(), 'Nothing kept for that user to remove\n')
})

test('a user’s logout warns of a login it could not revoke, and does not count one logged out meanwhile', async (t) => {
  const setup = await setUp(t)
  const alice = userId(setup.as.issuer, 'alice')
  const value = {
    accessToken: 'at',
    tokenType: 'Bearer',
    clientId: 'gw',
    issuedAt: Date.now(),
  }
  const noRevoke = await startOAuthServer({
    metadataChange: (metadata) => {
      delete metadata.revocation_endpoint
      return metadata
    },
  })
  t.after(() => noRevoke.close())
  const unrevoked: OAuthRecord = {
    kind: 'grant',
    key: {
      principal: alice,
      issuer: noRevoke.issuer,
      resource: 'https://a.example/mcp',
    },
  }
  await setup.storage.write(unrevoked, value, 0)
  const held: OAuthRecord = {
    kind: 'grant',
    key: {
      principal: alice,
      issuer: setup.as.issuer,
      resource: 'https://b.example/mcp',
    },
  }
  await setup.storage.write(held, value, 0)
  // Another gateway holds one, and logs it out before letting go.
  const other = new FileOAuthStorage(setup.tokens)
  let release!: () => void
  const letGo = new Promise<void>((resolve) => (release = resolve))
  let holding!: () => void
  const taken = new Promise<void>((resolve) => (holding = resolve))
  const elsewhere = other.lock(held, async () => {
    holding()
    await letGo
    await other.discard(held)
  })
  await taken
  const out = run([
    'logout',
    '--all',
    '--principal',
    alice,
    '--oauthDir',
    setup.tokens,
  ])
  await delay(300)
  release()
  await elsewhere
  assert.equal(await out.code, EXIT.done, out.said())
  const said = out.said()
  assert.match(said, /^Warning: .*revo/m)
  assert.match(
    said,
    new RegExp(`^Removed the login for https://a\\.example/mcp at `, 'm'),
  )
  assert.ok(!said.includes('https://b.example/mcp at'), said)
  assert.match(said, /\nRemoved 1\n$/)
  assert.equal(await setup.storage.read(unrevoked), undefined)
  assert.equal(await setup.storage.read(held), undefined)
})

test('a user’s logout the store cannot carry out exits 1, saying why', async (t) => {
  const setup = await setUp(t)
  const { alice } = await users(setup)
  writeFileSync(join(setup.dir, 'not-a-dir'), '')
  const out = run([
    'logout',
    '--all',
    '--principal',
    alice,
    '--oauthDir',
    join(setup.dir, 'not-a-dir'),
  ])
  assert.equal(await out.code, EXIT.failed)
  assert.match(out.said(), /^Error: /)
})

test('a login pruned at a server that cannot revoke it is removed with a warning', async (t) => {
  const setup = await setUp(t)
  const storage = setup.storage
  const at = (issuer: string, resource: string): OAuthRecord => ({
    kind: 'grant',
    key: { principal: 'local', issuer, resource },
  })
  const value = {
    accessToken: 'at',
    tokenType: 'Bearer',
    clientId: 'gw',
    issuedAt: Date.now(),
  }
  // A server with no metadata; one that does not revoke; one unreachable.
  const bare = await startOAuthServer({ metadata: 'none' })
  t.after(() => bare.close())
  await storage.write(at(bare.issuer, 'https://a.example/mcp'), value, 0)
  const noRevoke = await startOAuthServer({
    metadataChange: (metadata) => {
      delete metadata.revocation_endpoint
      return metadata
    },
  })
  t.after(() => noRevoke.close())
  await storage.write(at(noRevoke.issuer, 'https://b.example/mcp'), value, 0)
  const refusing = await startOAuthServer({ awayFrom: ['/revoke'] })
  t.after(() => refusing.close())
  await storage.write(at(refusing.issuer, 'https://c.example/mcp'), value, 0)
  await storage.write(
    at('https://unreachable.invalid', 'https://d.example/mcp'),
    value,
    0,
  )
  const out = run(['logout', '--prune', '--config', setup.config])
  assert.equal(await out.code, EXIT.done, out.said())
  const said = out.said()
  for (const warning of [
    `Warning: ${bare.issuer} publishes no metadata, so no way to revoke tokens: they are removed here, and stay good there until they expire\n`,
    `Warning: ${noRevoke.issuer} offers no way to revoke tokens: they are removed here, and stay good there until they expire\n`,
    // Only an access token was kept: it alone was asked for.
    `Warning: ${refusing.issuer} did not revoke the access token: removed here, it may stay good there until it expires\n`,
  ])
    assert.ok(said.includes(warning), said)
  assert.match(
    said,
    /Warning: Could not revoke the login at https:\/\/unreachable\.invalid \(.*\): removed here, it may stay good there until it expires\n/,
  )
  assert.match(said, /Removed 4\n$/)
  assert.deepEqual(await storage.list('grant'), [])
})

test('a store that cannot be listed fails the prune', async (t) => {
  const setup = await setUp(t)
  writeFileSync(setup.tokens, 'not a directory')
  const out = run(['logout', '--prune', '--config', setup.config])
  assert.equal(await out.code, EXIT.failed)
  assert.match(out.said(), /^Error: /)
})

test('each failure ends with its exit code', () => {
  const login = (failure: string, cause?: unknown) =>
    exitCodeOf(new OAuthLoginError(failure as never, 'x', undefined, { cause }))
  assert.equal(login('denied'), EXIT.refused)
  assert.equal(login('refused'), EXIT.refused)
  for (const failure of [
    'expired',
    'timeout',
    'cancelled',
    'superseded',
    'unsupported',
    'mismatch',
    'failed',
  ])
    assert.equal(login(failure), EXIT.failed, failure)
  const unreachable = new OAuthHttpError('gone', undefined, true)
  assert.equal(login('failed', unreachable), EXIT.tryLater)
  assert.equal(login('failed', new OAuthHttpError('bad')), EXIT.failed)
  assert.equal(
    login('failed', new OAuthTokenError('transient', 'x')),
    EXIT.tryLater,
  )
  assert.equal(
    login('failed', new OAuthTokenError('unknown', 'x')),
    EXIT.tryLater,
  )
  assert.equal(
    login('failed', new OAuthTokenError('invalidGrant', 'x')),
    EXIT.failed,
  )
  assert.equal(login('expired', unreachable), EXIT.failed)
  assert.equal(exitCodeOf(new OAuthTokenError('transient', 'x')), EXIT.tryLater)
  assert.equal(exitCodeOf(new OAuthTokenError('unknown', 'x')), EXIT.tryLater)
  for (const failure of ['invalidGrant', 'invalidClient', 'rejected'])
    assert.equal(
      exitCodeOf(new OAuthTokenError(failure as never, 'x')),
      EXIT.refused,
      failure,
    )
  assert.equal(exitCodeOf(unreachable), EXIT.tryLater)
  assert.equal(exitCodeOf(new OAuthHttpError('bad')), EXIT.failed)
  assert.equal(exitCodeOf(new Error('x')), EXIT.failed)
})

test('what the file is warned about is said; a token with no expiry is said without one', async (t) => {
  const setup = await setUp(t, { as: { expiresIn: undefined } })
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/sse`,
          type: 'sse',
          oauth: { clientId: 'gw', clientSecrett: 'x' },
        },
      },
    }),
  )
  const one = run(['login', 'remote', '--config', setup.config])
  assert.equal(await one.code, EXIT.done, one.said())
  assert.match(one.said(), /^Warning: [^\n]*clientSecrett/)
  assert.match(
    one.said(),
    new RegExp(`\\nLogged in to remote at ${setup.as.issuer}\\. Kept in `),
  )
  assert.ok(await grantOf(setup))
})

test('a browser sent back to this machine at a configured address needs no terminal', async (t) => {
  const setup = await setUp(t)
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: {
            clientId: 'gw',
            redirectUrl: `http://127.0.0.1:${port}/callback`,
          },
        },
      },
    }),
  )
  const one = run(['login', 'remote', '--config', setup.config])
  assert.equal(await one.code, EXIT.done, one.said())
  assert.match(one.said(), new RegExp(`127\\.0\\.0\\.1%3A${port}`))
})

test('a paste waited for ends when the command is stopped', async (t) => {
  const setup = await setUp(t)
  const stop = new AbortController()
  const one = run(
    [
      'login',
      'remote',
      '--config',
      setup.config,
      '--oauthLoginMethod',
      'paste',
    ],
    {
      terminal: true,
      signal: stop.signal,
    },
  )
  await until(one, /Then paste here/)
  stop.abort(new Error('Caught SIGINT'))
  assert.equal(await one.code, EXIT.failed, one.said())
  assert.equal(await grantOf(setup), undefined)
})

test('a logout the store cannot carry out exits 1', async (t) => {
  const setup = await setUp(t)
  writeFileSync(setup.tokens, 'not a directory')
  const out = run(['logout', 'remote', '--config', setup.config])
  assert.equal(await out.code, EXIT.failed, out.said())
  // The store itself fails, not a record in it.
  assert.match(out.said(), /^Error: E[A-Z]+: [^\n]+\n$/)
})

test('logout removes a login under way too, and a revoke it cannot even try is a warning', async (t) => {
  const setup = await setUp(t)
  assert.equal(
    await run(['login', 'remote', '--config', setup.config]).code,
    EXIT.done,
  )
  await setup.storage.write({ ...setup.record, kind: 'pending' }, { x: 1 }, 0)
  // A key that cannot be read: the client cannot be made to revoke with.
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: { clientId: 'gw', clientPrivateKey: 'not a key' },
        },
      },
    }),
  )
  const out = run(['logout', 'remote', '--config', setup.config])
  assert.equal(await out.code, EXIT.done, out.said())
  assert.equal(
    out.said(),
    `Warning: Could not revoke the login at ${setup.as.issuer} (clientPrivateKey is not a private key (PEM, or a JWK with its private part)): removed here, it may stay good there until it expires\nLogged out of remote\n`,
  )
  assert.deepEqual(await setup.storage.list('grant'), [])
  assert.deepEqual(await setup.storage.list('pending'), [])
})

test('a code login whose server gives no address with the code in it shows where to enter the code', async (t) => {
  const setup = await setUp(t, { as: { deviceWithoutComplete: true } })
  const one = run([
    'login',
    'remote',
    '--config',
    setup.config,
    '--oauthLoginMethod',
    'device',
  ])
  await until(one, /and check that it shows the code ABCD-EFGH\n/)
  assert.match(
    one.said(),
    /^Sign in to \S+ for remote: open \S+\/activate, and check that it shows the code ABCD-EFGH\n/,
  )
  setup.as.approveDevices()
  assert.equal(await one.code, EXIT.done, one.said())
})

test('a second login while one is under way shows where to complete that one, and both end when it is', async (t) => {
  const setup = await setUp(t)
  const first = run(['login', 'remote', '--config', setup.config], {
    browse: false,
  })
  await until(first, /^Sign in to \S+ for remote: open http\S+\n$/)
  const second = run(['login', 'remote', '--config', setup.config], {
    browse: false,
  })
  await until(
    second,
    /^Another supergateway is signing in to \S+ for remote; to complete it, open http\S+\n$/,
  )
  const address = /open (http\S+)/.exec(first.said())![1]
  assert.equal(/open (http\S+)/.exec(second.said())![1], address)
  // Only the first opened a browser; the second waits on it.
  assert.equal(first.opened.length, 1)
  assert.equal(second.opened.length, 0)
  await browse(address)
  assert.equal(await first.code, EXIT.done, first.said())
  assert.equal(await second.code, EXIT.done, second.said())
  assert.equal(setup.as.grants.authorization_code, 1)
  assert.ok(await grantOf(setup))
})

test('a server that does not ask for a token is signed in to at the authorization server it names', async (t) => {
  const setup = await setUp(t)
  // Answers without a token; its origin is an authorization server's.
  const bare = await startOAuthServer({ prm: 'none' })
  t.after(() => bare.close())
  const one = run(['login', `${bare.origin}/open`], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
  })
  assert.equal(await one.code, EXIT.done, one.said())
  assert.match(one.said(), new RegExp(`Logged in to \\S+ at ${bare.issuer}`))
  const [kept] = await setup.storage.list('grant')
  assert.equal(kept.key.issuer, bare.issuer)
})

test('what the libraries log is said as a warning', async (t) => {
  const setup = await setUp(t, {
    config: {
      mcpServers: {
        remote: {
          url: 'MCP_URL',
          type: 'streamableHttp',
          oauth: {
            grant: 'client_credentials',
            // Named by hand, and not one the server lists.
            issuer: 'https://login.example',
            tokenUrl: 'TOKEN_URL',
            clientId: 'svc',
            clientSecret: 's3cret',
          },
        },
      },
    },
  })
  writeFileSync(
    setup.config,
    readFileSync(setup.config, 'utf8')
      .replace('MCP_URL', `${setup.mcp.origin}/mcp`)
      .replace('TOKEN_URL', `${setup.as.issuer}/token`),
  )
  const one = run(['login', 'remote', '--config', setup.config], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
  })
  assert.equal(await one.code, EXIT.done, one.said())
  assert.match(
    one.said(),
    new RegExp(
      `^Warning: remote: the authorization server configured, https://login\\.example, is not one \\S+ names \\(${setup.as.issuer.replace(/[.]/g, '\\.')}\\)\nLogged in to remote at https://login\\.example`,
    ),
  )
  assert.ok(!one.said().includes('s3cret'))
})

test('logout --prune is refused but in a token directory given for the file, removing nothing; given one, it prunes', async (t) => {
  const setup = await setUp(t)
  // The machine-wide directory, under a home of the test's own.
  const home = join(setup.dir, 'home')
  const base = { XDG_CONFIG_HOME: home, APPDATA: home }
  const shared = join(home, 'supergateway', 'oauth')
  // A file without oauthDir, naming nothing that signs in.
  const file = join(setup.dir, 'bare.json')
  writeFileSync(
    file,
    JSON.stringify({
      mcpServers: { local: { command: 'node', args: ['server.js'] } },
    }),
  )
  const gone: OAuthRecord = {
    kind: 'grant',
    key: {
      principal: 'local',
      issuer: 'https://login.example',
      resource: 'https://gone.example/mcp',
    },
  }
  const grant = {
    accessToken: 'at-secret',
    refreshToken: 'rt-secret',
    tokenType: 'Bearer',
    clientId: 'gw',
    issuedAt: Date.now(),
  }
  await new FileOAuthStorage(shared).write(gone, grant, 0)
  // The environment's directory: often every gateway's on the host.
  const hosts = join(setup.dir, 'host-wide')
  await new FileOAuthStorage(hosts).write(gone, grant, 0)
  const withEnv = { ...base, SUPERGATEWAY_OAUTH_DIR: hosts }
  // The shared directory by a link to it, and, where the file system
  // ignores case, by another case.
  const linked = join(setup.dir, 'linked')
  symlinkSync(shared, linked, 'junction')
  const cased = shared.replace(/supergateway/, 'SuperGateway')
  const refused: Array<[string[], NodeJS.ProcessEnv, string]> = [
    // Nothing given for this file: the default, or the environment's.
    [[], base, shared],
    [[], withEnv, hosts],
    // Given, but one of those by another name.
    [
      ['--oauthDir', [home, 'supergateway', '.', 'oauth', ''].join(sep)],
      base,
      [home, 'supergateway', '.', 'oauth', ''].join(sep),
    ],
    [['--oauthDir', linked], base, linked],
    [
      ['--oauthDir', join(hosts, '..', 'host-wide')],
      withEnv,
      join(hosts, '..', 'host-wide'),
    ],
    // One that is not there yet: by its path.
    [
      ['--oauthDir', join(setup.dir, '.', 'not-yet', '')],
      { ...base, SUPERGATEWAY_OAUTH_DIR: join(setup.dir, 'not-yet') },
      join(setup.dir, '.', 'not-yet', ''),
    ],
    ...(existsSync(cased)
      ? [
          [['--oauthDir', cased], base, cased] as [
            string[],
            NodeJS.ProcessEnv,
            string,
          ],
        ]
      : []),
  ]
  for (const [args, env, dir] of refused) {
    const out = run(['logout', '--prune', '--config', file, ...args], { env })
    assert.equal(await out.code, EXIT.failed, out.said())
    assert.equal(
      out.said(),
      `Error: --prune removes every login kept in its token directory that ${file} does not name, and ${dir} may be shared by every supergateway on this machine. Give this file its own: set "oauthDir" in it, or pass --oauthDir\n`,
    )
    assert.ok(await new FileOAuthStorage(shared).read(gone))
    assert.ok(await new FileOAuthStorage(hosts).read(gone))
  }
  // A directory of its own, by --oauthDir or the file, the environment's
  // set or not.
  const own = (name: string) => join(setup.dir, name)
  const fileWithDir = join(setup.dir, 'own.json')
  writeFileSync(
    fileWithDir,
    JSON.stringify({
      oauthDir: own('by-file'),
      mcpServers: { local: { command: 'node', args: ['server.js'] } },
    }),
  )
  for (const [dir, args, env] of [
    [own('by-flag'), ['--config', file, '--oauthDir', own('by-flag')], base],
    [own('by-file'), ['--config', fileWithDir], base],
    [
      own('by-flag-env'),
      ['--config', file, '--oauthDir', own('by-flag-env')],
      withEnv,
    ],
  ] as const) {
    const storage = new FileOAuthStorage(dir)
    await storage.write(gone, grant, 0)
    const out = run(['logout', '--prune', ...args], { env })
    assert.equal(await out.code, EXIT.done, out.said())
    // Each one removed is named by its server and resource, never a token.
    assert.match(
      out.said(),
      /Removed the login for https:\/\/gone\.example\/mcp at https:\/\/login\.example\nRemoved 1\n$/,
    )
    assert.ok(!out.said().includes('secret'))
    assert.equal(await storage.read(gone), undefined)
  }
  // The shared ones untouched throughout.
  assert.ok(await new FileOAuthStorage(shared).read(gone))
  assert.ok(await new FileOAuthStorage(hosts).read(gone))
})

// An MCP server that answers every request with `status`, or never answers.
const answering = async (t: TestContext, status?: number) => {
  const methods: string[] = []
  const server = createHttpServer((req, res) => {
    methods.push(`${req.method} ${req.headers.accept}`)
    req.resume()
    if (status !== undefined) res.writeHead(status).end()
  })
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  )
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}/mcp`, methods }
}

// A grant kept for `url`, as a login would have left it.
const keptFor = async (setup: SetUp, url: string) => {
  const record: OAuthRecord = {
    kind: 'grant',
    key: { principal: 'local', issuer: 'https://as.example', resource: url },
  }
  await setup.storage.write(
    record,
    {
      accessToken: 'at',
      refreshToken: 'rt',
      tokenType: 'Bearer',
      clientId: 'gw',
      issuedAt: Date.now(),
    },
    0,
  )
  return record
}

test('a logout stopped while it asks the server fails, and keeps the login', async (t) => {
  const setup = await setUp(t)
  const silent = await answering(t)
  const record = await keptFor(setup, silent.url)
  const env = { SUPERGATEWAY_OAUTH_DIR: setup.tokens }
  const stop = new AbortController()
  const out = run(['logout', silent.url], { env, signal: stop.signal })
  for (let i = 0; i < 200 && !silent.methods.length; i++) await delay(10)
  stop.abort(new Error('Caught SIGINT'))
  assert.equal(await out.code, EXIT.failed, out.said())
  assert.equal(out.said(), 'Error: Caught SIGINT\n')
  assert.ok(await setup.storage.read(record))
  // Stopped before it began: the same.
  const asked = silent.methods.length
  const early = run(['logout', silent.url], {
    env,
    signal: AbortSignal.abort(new Error('Caught SIGTERM')),
  })
  assert.equal(await early.code, EXIT.failed, early.said())
  assert.equal(early.said(), 'Error: Caught SIGTERM\n')
  assert.ok(await setup.storage.read(record))
  // Nothing was sent.
  await delay(100)
  assert.equal(silent.methods.length, asked)
})

test('a server that does not answer in time is unreachable: logout removes its logins, unrevoked', async (t) => {
  const setup = await setUp(t)
  const silent = await answering(t)
  const record = await keptFor(setup, silent.url)
  const started = Date.now()
  // As the CLI runs it: with a signal of its own, not raised.
  const out = run(['logout', silent.url], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
    requestTimeout: 200,
    signal: new AbortController().signal,
  })
  assert.equal(await out.code, EXIT.done, out.said())
  // Ended by its own deadline, not by the server giving up.
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`)
  assert.match(
    out.said(),
    /^Warning: Could not reach http:\/\/127\.0\.0\.1:\d+\/mcp: it did not answer within 200 ms: the logins kept for \S+ are removed without being revoked\n/,
  )
  assert.equal(await setup.storage.read(record), undefined)
  // A login, the same: try again later.
  const loginStarted = Date.now()
  const login = run(['login', silent.url], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
    requestTimeout: 200,
  })
  assert.equal(await login.code, EXIT.tryLater, login.said())
  assert.ok(Date.now() - loginStarted < 5000)
})

test('a server that answers only "not now" (5xx, 429): login exits 75; logout removes the login, unrevoked', async (t) => {
  const setup = await setUp(t)
  const env = { SUPERGATEWAY_OAUTH_DIR: setup.tokens }
  for (const status of [503, 429, 500]) {
    const down = await answering(t, status)
    const record = await keptFor(setup, down.url)
    const said = `The MCP server at ${new URL(down.url).origin} answered ${status}: try again later`
    const login = run(['login', down.url], { env })
    assert.equal(await login.code, EXIT.tryLater, String(status))
    assert.equal(login.said(), `Error: ${said}\n`)
    assert.ok(await setup.storage.read(record))
    const out = run(['logout', down.url], { env })
    assert.equal(await out.code, EXIT.done, String(status))
    assert.equal(
      out.said(),
      `Warning: ${said}: the logins kept for ${down.url} are removed without being revoked\nLogged out of ${down.url}\n`,
    )
    assert.equal(await setup.storage.read(record), undefined)
  }
  // A 404 is an answer: a server with nothing to sign in to.
  const plain = await answering(t, 404)
  const out = run(['login', plain.url], { env })
  assert.equal(await out.code, EXIT.failed, out.said())
  assert.match(out.said(), /does not ask for a login \(it answered 404/)
})

test('metadata a server cannot give now (5xx, 429) is not missing: exit 75, nothing guessed', async (t) => {
  const setup = await setUp(t)
  // The resource metadata, then the authorization server's: at every
  // place it may be.
  for (const paths of [
    [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-protected-resource',
    ],
    [
      '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration',
    ],
  ]) {
    const down = await startOAuthServer({
      clients: { gw: '' },
      failing: Object.fromEntries(paths.map((path) => [path, 503])),
    })
    t.after(() => down.close())
    const out = run(['login', down.resource], {
      env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
    })
    assert.equal(await out.code, EXIT.tryLater, out.said())
    assert.match(out.said(), / answered 503: try again later\n$/)
    assert.equal(down.grants.authorization_code, undefined)
  }
})

test('an SSE server is asked as the gateway asks it: a GET of its stream', async (t) => {
  const setup = await setUp(t)
  const sent: string[] = []
  const spy: typeof fetch = async (input, init) => {
    sent.push(`${init?.method} ${new Headers(init?.headers).get('accept')}`)
    return fetch(input, init)
  }
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/sse`,
          type: 'sse',
          oauth: { clientId: 'gw' },
        },
      },
    }),
  )
  const one = run(['login', 'remote', '--config', setup.config], { fetch: spy })
  assert.equal(await one.code, EXIT.done, one.said())
  assert.deepEqual(sent, ['GET text/event-stream'])
  const out = run(['logout', 'remote', '--config', setup.config], {
    fetch: spy,
  })
  assert.equal(await out.code, EXIT.done, out.said())
  assert.deepEqual(sent, ['GET text/event-stream', 'GET text/event-stream'])
})

test('logout revokes as the client the grant was issued to, not one configured since', async (t) => {
  const setup = await setUp(t)
  assert.equal(
    await run(['login', 'remote', '--config', setup.config]).code,
    EXIT.done,
  )
  const grant = (await grantOf(setup))!
  // The file now names another client, with a secret of its own.
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: { clientId: 'svc', clientSecret: 's3cret' },
        },
      },
    }),
  )
  const out = run(['logout', 'remote', '--config', setup.config])
  assert.equal(await out.code, EXIT.done, out.said())
  // Revoked, as gw: the server takes only its own client's tokens back.
  assert.equal(out.said(), 'Logged out of remote\n')
  assert.deepEqual(
    setup.as.revocations.map((one) => [one.token, one.client]),
    [
      [grant.refreshToken, 'gw'],
      [grant.accessToken, 'gw'],
    ],
  )
  assert.ok(!setup.as.valid.has(grant.accessToken))
})

test('a grant is revoked and removed under its lock: a refresh under way is waited for', async (t) => {
  const setup = await setUp(t)
  assert.equal(
    await run(['login', 'remote', '--config', setup.config]).code,
    EXIT.done,
  )
  // Another gateway refreshing it, for now.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let holding!: () => void
  const taken = new Promise<void>((resolve) => (holding = resolve))
  const other = new FileOAuthStorage(setup.tokens)
  const refresh = other.lock(setup.record, async () => {
    holding()
    await held
  })
  await taken
  const out = run(['logout', 'remote', '--config', setup.config])
  let ended = false
  void out.code.then(() => (ended = true))
  await delay(300)
  assert.equal(ended, false, out.said())
  assert.deepEqual(setup.as.revocations, [])
  release()
  await refresh
  assert.equal(await out.code, EXIT.done, out.said())
  assert.equal(setup.as.revocations.length, 2)
  assert.equal(await grantOf(setup), undefined)
  // Pruning waits the same way.
  const gone: OAuthRecord = {
    ...setup.record,
    key: { ...setup.record.key, resource: 'https://gone.example/mcp' },
  }
  await setup.storage.write(
    gone,
    {
      accessToken: 'at-gone',
      tokenType: 'Bearer',
      clientId: 'gw',
      issuedAt: Date.now(),
    },
    0,
  )
  let again!: () => void
  const heldAgain = new Promise<void>((resolve) => (again = resolve))
  let holdingAgain!: () => void
  const takenAgain = new Promise<void>((resolve) => (holdingAgain = resolve))
  // This one is logged out elsewhere meanwhile.
  const refreshAgain = other.lock(gone, async () => {
    holdingAgain()
    await heldAgain
    await other.discard(gone)
  })
  await takenAgain
  const prune = run(['logout', '--prune', '--config', setup.config])
  let pruned = false
  void prune.code.then(() => (pruned = true))
  await delay(300)
  assert.equal(pruned, false, prune.said())
  again()
  await refreshAgain
  assert.equal(await prune.code, EXIT.done, prune.said())
  assert.equal(await setup.storage.read(gone), undefined)
  // Removed by the other, so not by this one.
  assert.equal(prune.said(), 'Nothing to remove\n')
})

test('logout revokes as the client configured, with its secret, when the grant is that client’s', async (t) => {
  const setup = await setUp(t)
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/mcp`,
          type: 'streamableHttp',
          oauth: {
            grant: 'client_credentials',
            issuer: setup.as.issuer,
            clientId: 'svc',
            clientSecret: 's3cret',
          },
        },
      },
    }),
  )
  const login = run(['login', 'remote', '--config', setup.config])
  assert.equal(await login.code, EXIT.done, login.said())
  const out = run(['logout', 'remote', '--config', setup.config])
  assert.equal(await out.code, EXIT.done, out.said())
  // The server takes tokens back only from the client, authenticated.
  assert.equal(out.said(), 'Logged out of remote\n')
  assert.deepEqual(
    setup.as.revocations.map((one) => one.client),
    ['svc'],
  )
})

test('a request with no options of its own still has a deadline', async (t) => {
  const silent = await answering(t)
  const url = new URL(silent.url)
  const send = reaching(url, (input, init) => fetch(input, init), 100)
  await assert.rejects(send(url), (error: unknown) => {
    assert.ok(error instanceof OAuthHttpError && error.unreachable)
    assert.match(error.message, /it did not answer within 100 ms$/)
    return true
  })
})

test('a server that cannot be reached, with nothing kept for it, has nothing removed, and says what may be left', async (t) => {
  const setup = await setUp(t)
  const silent = await answering(t)
  const out = run(['logout', silent.url], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
    requestTimeout: 100,
  })
  assert.equal(await out.code, EXIT.done, out.said())
  assert.match(
    out.said(),
    /^Warning: Could not reach .*: no login is kept for http:\/\/127\.0\.0\.1:\d+\/mcp; any kept for this server under another resource stays: .* --prune .*\nNothing removed for http:\/\/127\.0\.0\.1:\d+\/mcp\n$/,
  )
  assert.doesNotMatch(out.said(), /are removed/)
})

test('a server that cannot be reached has its logins removed under their locks: one logged out meanwhile is not counted', async (t) => {
  const setup = await setUp(t)
  const silent = await answering(t)
  const record = await keptFor(setup, silent.url)
  // Another gateway holds it, and logs it out before letting go.
  const other = new FileOAuthStorage(setup.tokens)
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let holding!: () => void
  const taken = new Promise<void>((resolve) => (holding = resolve))
  const elsewhere = other.lock(record, async () => {
    holding()
    await held
    await other.discard(record)
  })
  await taken
  const out = run(['logout', silent.url], {
    env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
    requestTimeout: 100,
  })
  let ended = false
  void out.code.then(() => (ended = true))
  await delay(500)
  assert.equal(ended, false, out.said())
  release()
  await elsewhere
  assert.equal(await out.code, EXIT.done, out.said())
  assert.match(
    out.said(),
    /: no login is kept for .*\nNothing removed for \S+\n$/,
  )
})

test('an authorization server that cannot be reached is "try later": exit 75, nothing signed in', async (t) => {
  const setup = await setUp(t)
  const env = { SUPERGATEWAY_OAUTH_DIR: setup.tokens }
  // Named by the resource, or the one issuer configured.
  const named = await startOAuthServer({
    clients: { gw: '' },
    prmChange: (prm) => ({
      ...prm,
      authorization_servers: ['http://127.0.0.1:1'],
    }),
  })
  t.after(() => named.close())
  const out = run(['login', named.resource], { env })
  assert.equal(await out.code, EXIT.tryLater, out.said())
  assert.match(out.said(), /^Error: Could not reach .*127\.0\.0\.1:1/)
  const pinned = await startOAuthServer({ clients: { gw: '' }, prm: 'none' })
  t.after(() => pinned.close())
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: pinned.resource,
          type: 'streamableHttp',
          oauth: { clientId: 'gw', issuer: 'http://127.0.0.1:1' },
        },
      },
    }),
  )
  const again = run(['login', 'remote', '--config', setup.config])
  assert.equal(await again.code, EXIT.tryLater, again.said())
  assert.equal(pinned.grants.authorization_code, undefined)
})

test('logout fails only if stopped, or the store fails: whatever the server says, its login is removed, unrevoked', async (t) => {
  const setup = await setUp(t)
  const env = { SUPERGATEWAY_OAUTH_DIR: setup.tokens }
  // It asks, and names an authorization server that is down.
  const asDown = await startOAuthServer({
    clients: { gw: '' },
    prmChange: (prm) => ({
      ...prm,
      authorization_servers: ['http://127.0.0.1:1'],
    }),
  })
  t.after(() => asDown.close())
  // It names one whose metadata cannot be used (another's issuer).
  const unusable = await startOAuthServer({
    clients: { gw: '' },
    metadataChange: (metadata) => ({
      ...metadata,
      issuer: 'https://x.example',
    }),
  })
  t.after(() => unusable.close())
  // It no longer asks for a login at all.
  const open = await answering(t, 200)
  for (const [url, why] of [
    [asDown.resource, /^Warning: Could not reach .*127\.0\.0\.1:1/],
    [unusable.resource, /^Warning: .*https:\/\/x\.example/],
    [open.url, /^Warning: .* does not ask for a login/],
  ] as const) {
    const record = await keptFor(setup, url)
    const out = run(['logout', url], { env })
    assert.equal(await out.code, EXIT.done, out.said())
    assert.match(out.said(), why)
    assert.match(
      out.said(),
      /are removed without being revoked\nLogged out of \S+\n$/,
    )
    assert.equal(await setup.storage.read(record), undefined)
  }
  // A store that cannot be used: the logout fails.
  const notADirectory = join(setup.dir, 'file')
  writeFileSync(notADirectory, '')
  const broken = run(['logout', open.url], {
    env: { SUPERGATEWAY_OAUTH_DIR: notADirectory },
  })
  assert.equal(await broken.code, EXIT.failed, broken.said())
  assert.match(broken.said(), /^Error: /)
})

test('a server whose metadata was read, with its authorization server down, has the logins kept for the resource it names removed', async (t) => {
  const setup = await setUp(t)
  // It asks for a login, and its metadata names its origin, and an
  // authorization server nobody answers at.
  let origin = ''
  const server = createHttpServer((req, res) => {
    req.resume()
    if (req.url?.startsWith('/.well-known/oauth-protected-resource'))
      return res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          resource: origin,
          authorization_servers: ['http://127.0.0.1:1'],
        }),
      )
    res.writeHead(401, { 'www-authenticate': 'Bearer' }).end()
  })
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  )
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const url = `${origin}/mcp`
  // What a gateway keeps for it, under the resource its metadata names;
  // and one under its URL, as if kept before it had metadata.
  const named = await keptFor(setup, origin)
  const before = await keptFor(setup, url)
  const env = { SUPERGATEWAY_OAUTH_DIR: setup.tokens }
  const out = run(['logout', url], { env })
  assert.equal(await out.code, EXIT.done, out.said())
  assert.match(
    out.said(),
    new RegExp(
      `^Warning: .*: the logins kept for ${origin}/ are removed without being revoked\\nLogged out of ${url}\\n$`,
    ),
  )
  assert.equal(await setup.storage.read(named), undefined)
  assert.ok(await setup.storage.read(before))
})

test('a logout or prune waiting for a lock another holds is stopped by its signal: exit 1, nothing removed', async (t) => {
  const setup = await setUp(t)
  assert.equal(
    await run(['login', 'remote', '--config', setup.config]).code,
    EXIT.done,
  )
  const silent = await answering(t)
  const gone: OAuthRecord = {
    ...setup.record,
    key: { ...setup.record.key, resource: 'https://gone.example/mcp' },
  }
  await setup.storage.write(
    gone,
    {
      accessToken: 'at-gone',
      tokenType: 'Bearer',
      clientId: 'gw',
      issuedAt: Date.now(),
    },
    0,
  )
  const other = new FileOAuthStorage(setup.tokens)
  // A server that answers, pruning, and a server that cannot be reached
  // (kept for last: pruning would remove its login, which the file does
  // not name).
  for (const [kept, args, options] of [
    [
      async () => setup.record,
      ['logout', 'remote', '--config', setup.config],
      {},
    ],
    [async () => gone, ['logout', '--prune', '--config', setup.config], {}],
    [
      () => keptFor(setup, silent.url),
      ['logout', silent.url],
      {
        env: { SUPERGATEWAY_OAUTH_DIR: setup.tokens },
        requestTimeout: 100,
      },
    ],
  ] as const) {
    const record = await kept()
    // Another gateway refreshing it, for longer than anyone waits here.
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    let holding!: () => void
    const taken = new Promise<void>((resolve) => (holding = resolve))
    const refresh = other.lock(record, async () => {
      holding()
      await held
    })
    await taken
    const stop = new AbortController()
    const out = run([...args], { ...options, signal: stop.signal })
    let ended = false
    void out.code.then(() => (ended = true))
    await delay(300)
    assert.equal(ended, false, out.said())
    stop.abort(new Error('Caught SIGINT'))
    // Ended by the signal, while the other still holds it.
    const code = await Promise.race([out.code, delay(5000)])
    release()
    await refresh
    assert.equal(code, EXIT.failed, `${args.join(' ')}: ${out.said()}`)
    assert.equal(out.said(), 'Error: Caught SIGINT\n')
    assert.ok(await setup.storage.read(record), args.join(' '))
    assert.deepEqual(setup.as.revocations, [])
  }
})

test('each server is asked as the gateway asks it: by URL or over Streamable HTTP with a POST, over SSE with a GET of its stream', async (t) => {
  const setup = await setUp(t, {
    config: {
      mcpServers: {
        remote: {
          url: 'MCP_URL',
          type: 'streamableHttp',
          outputTransport: 'sse',
          path: '/remote',
          oauth: { clientId: 'gw' },
        },
        both: {
          outputTransport: 'streamableHttp',
          path: '/both',
          mcpServers: {
            events: { url: 'SSE_URL', type: 'sse', oauth: { clientId: 'gw' } },
            plain: {
              url: 'MCP_URL',
              type: 'streamableHttp',
              oauth: { clientId: 'gw' },
            },
          },
        },
      },
    },
  })
  writeFileSync(
    setup.config,
    readFileSync(setup.config, 'utf8')
      .replaceAll('MCP_URL', `${setup.mcp.origin}/mcp`)
      .replace('SSE_URL', `${setup.mcp.origin}/sse`),
  )
  const env = { SUPERGATEWAY_OAUTH_DIR: setup.tokens }
  // How the server itself is first asked.
  const firstAsked = async (args: string[]) => {
    const sent: string[] = []
    const spy: typeof fetch = async (input, init) => {
      if (String(input).startsWith(setup.mcp.origin))
        sent.push(init?.method ?? 'GET')
      return fetch(input, init)
    }
    const one = run(args, { env, fetch: spy })
    assert.equal(await one.code, EXIT.done, one.said())
    return sent[0]
  }
  const named = ['--config', setup.config]
  assert.equal(await firstAsked(['login', 'remote', ...named]), 'POST')
  assert.equal(await firstAsked(['login', 'both/events', ...named]), 'GET')
  assert.equal(await firstAsked(['login', 'both/plain', ...named]), 'POST')
  // A URL, with no file to name it.
  const url = `${setup.mcp.origin}/mcp`
  assert.equal(
    await firstAsked(['login', url, '--oauthClientId', 'gw']),
    'POST',
  )
})

test("a top level that holds one server's registration is said to by its path, for a URL the file does not name and for a combined server", async (t) => {
  const setup = await setUp(t, {
    config: {
      oauth: { clientId: 'gw' },
      mcpServers: {
        both: {
          outputTransport: 'streamableHttp',
          mcpServers: {
            inner: { url: 'https://inner.example/mcp', type: 'streamableHttp' },
            local: { command: 'node', args: ['x.js'] },
          },
        },
      },
    },
  })
  const env = { SUPERGATEWAY_OAUTH_DIR: setup.tokens }
  for (const name of ['both/inner', 'https://other.example/mcp']) {
    const one = run(['login', name, '--config', setup.config], { env })
    assert.equal(await one.code, EXIT.failed, one.said())
    assert.match(
      one.said(),
      /^Error: [^\n]*oauth\.clientId is one server's: set it on the entry[^\n]*\n$/,
    )
  }
  assert.equal(setup.as.requests.length, 0)
})

test('a terminal pasted into is left as it was: not switched to raw mode, and let go of once the address is read, or the login stops', async (t) => {
  const paste = (setup: SetUp) => [
    'login',
    'remote',
    '--config',
    setup.config,
    '--oauthLoginMethod',
    'paste',
  ]
  const setup = await setUp(t)
  const one = run(paste(setup), { terminal: true })
  await until(one, /Then paste here the whole address the browser ends at:\n/)
  const address = /open (http\S+)/.exec(one.said())![1]
  // Only spaces: passed over, as a blank line is.
  one.type('   ')
  one.type(await redirectOf(address))
  assert.equal(await one.code, EXIT.done, one.said())
  assert.ok(await grantOf(setup))
  assert.deepEqual(one.raw, [])
  assert.equal(one.stdin.listenerCount('data'), 0)
  // Stopped while it waits for the address.
  const other = await setUp(t)
  const stop = new AbortController()
  const two = run(paste(other), { terminal: true, signal: stop.signal })
  await until(two, /Then paste here/)
  stop.abort(new Error('Caught SIGINT'))
  assert.equal(await two.code, EXIT.failed, two.said())
  assert.deepEqual(two.raw, [])
  assert.equal(two.stdin.listenerCount('data'), 0)
})

test('a request is stopped as soon as the command is, not at its deadline; one that cannot be made says why, keeping what failed', async () => {
  const url = new URL('http://127.0.0.1:9/mcp')
  const seen: AbortSignal[] = []
  const hanging = reaching(
    url,
    (_input, init) => {
      const signal = init!.signal!
      seen.push(signal)
      return new Promise<Response>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      )
    },
    60_000,
  )
  const stop = new AbortController()
  const sent = hanging(url, { signal: stop.signal })
  stop.abort(new Error('Caught SIGINT'))
  // At once: what the request was sent with is stopped too.
  assert.equal(seen[0].aborted, true)
  await assert.rejects(sent, /^Error: Caught SIGINT$/)
  const refused = new Error('connect ECONNREFUSED 127.0.0.1:9')
  const failing = reaching(
    url,
    async () => {
      throw refused
    },
    60_000,
  )
  await assert.rejects(failing(url), (error: unknown) => {
    assert.ok(error instanceof OAuthHttpError && error.unreachable)
    assert.equal(
      error.message,
      'Could not reach http://127.0.0.1:9/mcp: connect ECONNREFUSED 127.0.0.1:9',
    )
    assert.equal(error.cause, refused)
    return true
  })
})

test('a device login needs no terminal wherever the browser would be sent; a browser sent back over https needs one, loopback or not', async (t) => {
  const setup = await setUp(t)
  const configure = (oauth: object) =>
    writeFileSync(
      setup.config,
      JSON.stringify({
        oauthDir: setup.tokens,
        mcpServers: {
          remote: {
            url: `${setup.mcp.origin}/mcp`,
            type: 'streamableHttp',
            oauth,
          },
        },
      }),
    )
  // Only plain http comes back to this machine's own callback.
  configure({ clientId: 'gw', redirectUrl: 'https://127.0.0.1:1/callback' })
  const browser = run(['login', 'remote', '--config', setup.config])
  assert.equal(await browser.code, EXIT.needsTerminal, browser.said())
  assert.equal(setup.as.requests.length, 0)
  configure({
    clientId: 'gw',
    loginMethod: 'device',
    redirectUrl: 'https://gw.example/callback',
  })
  const device = run(['login', 'remote', '--config', setup.config])
  await until(device, /ABCD-EFGH/)
  setup.as.approveDevices()
  assert.equal(await device.code, EXIT.done, device.said())
  assert.ok(await grantOf(setup))
})

test('logout --prune removes the logins of a server the file still names but no longer signs in to', async (t) => {
  const setup = await setUp(t)
  assert.equal(
    await run(['login', 'remote', '--config', setup.config]).code,
    EXIT.done,
  )
  const plain: OAuthRecord = {
    kind: 'grant',
    key: {
      principal: 'local',
      issuer: setup.as.issuer,
      resource: 'https://plain.example/mcp',
    },
  }
  await setup.storage.write(plain, (await grantOf(setup))!, 0)
  writeFileSync(
    setup.config,
    JSON.stringify({
      oauthDir: setup.tokens,
      mcpServers: {
        remote: {
          url: `${setup.mcp.origin}/mcp`,
          type: 'streamableHttp',
          outputTransport: 'sse',
          path: '/remote',
          oauth: { clientId: 'gw' },
        },
        // Its "oauth" taken out.
        plain: {
          url: 'https://plain.example/mcp',
          type: 'streamableHttp',
          outputTransport: 'sse',
          path: '/plain',
        },
      },
    }),
  )
  const out = run(['logout', '--prune', '--config', setup.config])
  assert.equal(await out.code, EXIT.done, out.said())
  assert.equal(
    out.said(),
    `Removed the login for https://plain.example/mcp at ${setup.as.issuer}\nRemoved 1\n`,
  )
  assert.equal(await setup.storage.read(plain), undefined)
  assert.ok(await grantOf(setup))
})

test('directories told apart only by file numbers past what a double holds exactly are not taken for one: --prune runs', async (t) => {
  const setup = await setUp(t)
  const home = join(setup.dir, 'home')
  const given = join(setup.dir, 'given')
  const hosts = join(setup.dir, 'host-wide')
  mkdirSync(given)
  mkdirSync(hosts)
  const file = join(setup.dir, 'bare.json')
  writeFileSync(
    file,
    JSON.stringify({
      mcpServers: { local: { command: 'node', args: ['server.js'] } },
    }),
  )
  // As on a file system whose file numbers are 64 bits: as doubles, these
  // two are one number.
  const numbers = new Map([
    [given, 2n ** 60n],
    [hosts, 2n ** 60n + 1n],
  ])
  const real = fs.statSync
  const statSync = t.mock.method(fs, 'statSync', ((
    path: string,
    options?: { bigint?: boolean },
  ) => {
    const ino = numbers.get(resolve(String(path)))
    if (ino === undefined) return real(path, options)
    return options?.bigint ? { dev: 1n, ino } : { dev: 1, ino: Number(ino) }
  }) as never)
  syncBuiltinESMExports()
  try {
    const out = run(
      ['logout', '--prune', '--config', file, '--oauthDir', given],
      {
        env: {
          XDG_CONFIG_HOME: home,
          APPDATA: home,
          SUPERGATEWAY_OAUTH_DIR: hosts,
        },
      },
    )
    assert.equal(await out.code, EXIT.done, out.said())
    assert.equal(out.said(), 'Nothing to remove\n')
    assert.ok(statSync.mock.callCount() > 0)
  } finally {
    statSync.mock.restore()
    syncBuiltinESMExports()
  }
})
