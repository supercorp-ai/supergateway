import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { FileOAuthStorage, type OAuthRecord } from '../src/lib/oauthStorage.js'
import { startOAuthServer, type OAuthServer } from './helpers/oauth-server.js'
import {
  startGuardedMcp,
  type GuardedMcpServer,
} from './helpers/guarded-mcp-server.js'

// `supergateway oauth login` and `oauth logout` as a user runs them: the built CLI in
// a process of its own, with no terminal (stdin a pipe). A login made so is
// the one a gateway then uses, without asking anyone.

interface Setup {
  as: OAuthServer
  mcp: GuardedMcpServer
  config: string
  tokens: string
  record: OAuthRecord
}

const setUp = async (t: TestContext): Promise<Setup> => {
  let mcp!: GuardedMcpServer
  const as = await startOAuthServer({
    clients: { gw: '' },
    prmChange: (prm) => ({ ...prm, resource: mcp.origin }),
  })
  t.after(() => as.close())
  mcp = await startGuardedMcp(
    (token) => token !== undefined && as.valid.has(token),
    () =>
      `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp"`,
  )
  t.after(() => mcp.close())
  const dir = mkdtempSync(join(tmpdir(), 'login-command-cli-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const tokens = join(dir, 'tokens')
  const config = join(dir, 'servers.json')
  writeFileSync(
    config,
    JSON.stringify({
      oauthDir: tokens,
      mcpServers: {
        remote: {
          url: `${mcp.origin}/mcp`,
          type: 'streamableHttp',
          // A gateway that had to sign in would say where, after a while.
          oauth: { clientId: 'gw', loginMethod: 'device', loginWait: 2000 },
        },
      },
    }),
  )
  return {
    as,
    mcp,
    config,
    tokens,
    record: {
      kind: 'grant',
      key: { principal: 'local', issuer: as.issuer, resource: mcp.origin },
    },
  }
}

interface Child {
  exited: Promise<number | null>
  stderr(): string
  kill(signal: NodeJS.Signals): void
}

// `oauthDir`: where logins are kept, as SUPERGATEWAY_OAUTH_DIR.
const cli = (t: TestContext, args: string[], oauthDir?: string): Child => {
  const child = spawn(process.execPath, ['dist/index.js', ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...(oauthDir && { SUPERGATEWAY_OAUTH_DIR: oauthDir }),
    },
  })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  return {
    exited: new Promise((resolve) => child.on('exit', resolve)),
    stderr: () => stderr,
    kill: (signal) => child.kill(signal),
  }
}

const said = async (child: Child, text: RegExp) => {
  for (let i = 0; i < 1000 && !text.test(child.stderr()); i++) await delay(10)
  assert.match(child.stderr(), text)
}

test('a login that needs a terminal exits 3 when there is none', async (t) => {
  const setup = await setUp(t)
  for (const args of [
    ['remote', '--config', setup.config, '--oauthLoginMethod', 'paste'],
    [
      `${setup.mcp.origin}/mcp`,
      '--oauthClientId',
      'gw',
      '--oauthLoginMethod',
      'paste',
    ],
  ]) {
    const login = cli(t, ['oauth', 'login', ...args], setup.tokens)
    assert.equal(await login.exited, 3)
    assert.match(login.stderr(), /there is no terminal to paste into/)
  }
  assert.equal(setup.as.requests.length, 0)
})

test('a login that prints, with no terminal, prints the address and waits for the browser to come back', async (t) => {
  const setup = await setUp(t)
  const login = cli(
    t,
    [
      'oauth',
      'login',
      `${setup.mcp.origin}/mcp`,
      '--oauthClientId',
      'gw',
      '--oauthLoginMethod',
      'print',
    ],
    setup.tokens,
  )
  await said(login, /: open http\S+\n/)
  const address = /: open (http\S+)/.exec(login.stderr())![1]
  const res = await fetch(address, { redirect: 'manual' })
  await res.text()
  await (await fetch(res.headers.get('location')!)).text()
  assert.equal(await login.exited, 0, login.stderr())
  assert.ok(await new FileOAuthStorage(setup.tokens).read(setup.record))
})

test('a login made with the command is the one the gateway uses, without asking anyone', async (t) => {
  const setup = await setUp(t)
  const login = cli(t, [
    'oauth',
    'login',
    'remote',
    '--config',
    setup.config,
    '--oauthLoginMethod',
    'device',
  ])
  await said(login, /and check that it shows the code ABCD-EFGH/)
  setup.as.approveDevices()
  assert.equal(await login.exited, 0, login.stderr())
  assert.match(login.stderr(), /\nLogged in to remote at .*\. Kept in .*\n$/)
  const kept = await new FileOAuthStorage(setup.tokens).read(setup.record)
  assert.ok(kept)
  const devices = setup.as.requests.filter(
    (one) => one.path === '/device',
  ).length

  // The gateway, on the same file: straight through.
  const gateway = spawn(
    process.execPath,
    ['dist/index.js', '--config', setup.config],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  t.after(() => {
    if (gateway.exitCode === null) gateway.kill()
  })
  let stderr = ''
  gateway.stderr.on('data', (chunk) => (stderr += chunk))
  const lines = createInterface({ input: gateway.stdout })[
    Symbol.asyncIterator
  ]()
  const send = (message: object) =>
    gateway.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const next = async () =>
    JSON.parse((await lines.next()).value as string) as Record<string, unknown>
  send({
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'client', version: '1' },
    },
  })
  const ready = await next()
  assert.ok(ready.result, JSON.stringify(ready))
  send({ method: 'notifications/initialized' })
  send({
    id: 2,
    method: 'tools/call',
    params: { name: 'echo', arguments: { text: 'hi' } },
  })
  assert.deepEqual((await next()).result, {
    content: [{ type: 'text', text: 'hi' }],
  })
  // Nobody was asked to sign in again.
  assert.equal(
    setup.as.requests.filter((one) => one.path === '/device').length,
    devices,
  )
  assert.doesNotMatch(stderr, /sign in to/)
})

test('logout removes what login kept, and is done again when there is nothing; a broken record is removed too', async (t) => {
  const setup = await setUp(t)
  const login = cli(t, [
    'oauth',
    'login',
    'remote',
    '--config',
    setup.config,
    '--oauthLoginMethod',
    'device',
  ])
  await said(login, /ABCD-EFGH/)
  setup.as.approveDevices()
  assert.equal(await login.exited, 0, login.stderr())
  const out = cli(t, ['oauth', 'logout', 'remote', '--config', setup.config])
  assert.equal(await out.exited, 0, out.stderr())
  assert.equal(out.stderr(), 'Logged out of remote\n')
  assert.equal(setup.as.revocations.length, 2)
  const again = cli(t, ['oauth', 'logout', 'remote', '--config', setup.config])
  assert.equal(await again.exited, 0)
  assert.equal(again.stderr(), 'Not logged in to remote: nothing to remove\n')

  // A record this version cannot read, as a newer one may write.
  const storage = new FileOAuthStorage(setup.tokens)
  await storage.write(setup.record, { accessToken: 'x' }, 0)
  const [file] = readdirSync(setup.tokens).filter((name) =>
    /^grant-.*\.json$/.test(name),
  )
  writeFileSync(join(setup.tokens, file), '{"format": 99}')
  const broken = cli(t, ['oauth', 'logout', 'remote', '--config', setup.config])
  assert.equal(await broken.exited, 0, broken.stderr())
  assert.match(
    broken.stderr(),
    /removed without being revoked\nLogged out of remote\n$/,
  )
  assert.equal(await storage.read(setup.record), undefined)
})

test(
  'a login stopped by a signal lets go of its locks: the next one is not kept waiting',
  // Windows has no signal a process can catch here: a kill is final.
  { skip: process.platform === 'win32' && 'no catchable signals' },
  async (t) => {
    const setup = await setUp(t)
    const first = cli(t, [
      'oauth',
      'login',
      'remote',
      '--config',
      setup.config,
      '--oauthLoginMethod',
      'device',
    ])
    await said(first, /ABCD-EFGH/)
    first.kill('SIGTERM')
    assert.equal(await first.exited, 1)
    assert.match(first.stderr(), /\nError: .*\n$/)
    // Taken up at once by the next, as its own: had the lock been left,
    // it would say another supergateway is signing in.
    const second = cli(t, [
      'oauth',
      'login',
      'remote',
      '--config',
      setup.config,
      '--oauthLoginMethod',
      'device',
    ])
    await said(second, /ABCD-EFGH/)
    assert.doesNotMatch(second.stderr(), /Another supergateway/)
    setup.as.approveDevices()
    assert.equal(await second.exited, 0, second.stderr())
  },
)

test(
  'a second signal does not wait for the login to wind down, and still lets go of its locks',
  { skip: process.platform === 'win32' && 'no catchable signals' },
  async (t) => {
    const setup = await setUp(t)
    const first = cli(t, [
      'oauth',
      'login',
      'remote',
      '--config',
      setup.config,
      '--oauthLoginMethod',
      'device',
    ])
    await said(first, /ABCD-EFGH/)
    // Both signals reach it together: held while it is stopped.
    first.kill('SIGSTOP')
    first.kill('SIGTERM')
    first.kill('SIGINT')
    first.kill('SIGCONT')
    assert.equal(await first.exited, 1)
    // Gone before the first could say why it stopped.
    assert.doesNotMatch(first.stderr(), /\nError: /)
    const second = cli(t, [
      'oauth',
      'login',
      'remote',
      '--config',
      setup.config,
      '--oauthLoginMethod',
      'device',
    ])
    await said(second, /ABCD-EFGH/)
    assert.doesNotMatch(second.stderr(), /Another supergateway/)
    setup.as.approveDevices()
    assert.equal(await second.exited, 0, second.stderr())
  },
)

test(
  'a logout stopped by a signal says which, and exits 1',
  { skip: process.platform === 'win32' && 'no catchable signals' },
  async (t) => {
    // A server that takes the request, and never answers it.
    let asked!: () => void
    const reached = new Promise<void>((resolve) => (asked = resolve))
    const silent = createServer((req) => {
      req.resume()
      asked()
    })
    await new Promise<void>((resolve) =>
      silent.listen(0, '127.0.0.1', () => resolve()),
    )
    t.after(() => {
      silent.closeAllConnections()
      silent.close()
    })
    const { port } = silent.address() as { port: number }
    const dir = mkdtempSync(join(tmpdir(), 'login-command-cli-'))
    t.after(() => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
      } catch {}
    })
    const out = cli(t, ['oauth', 'logout', `http://127.0.0.1:${port}/mcp`], dir)
    await reached
    out.kill('SIGTERM')
    assert.equal(await out.exited, 1)
    assert.equal(out.stderr(), 'Error: Caught SIGTERM\n')
  },
)

test('oauth, login or logout anywhere but first is a stray argument, warned about and ignored, as before', async (t) => {
  for (const word of ['oauth', 'login', 'logout']) {
    const child = spawn(
      process.execPath,
      ['dist/index.js', '--stdio', 'node x.js', word, '--printConfig'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const code = await new Promise((resolve) => child.on('exit', resolve))
    assert.equal(code, 0, stderr)
    assert.equal(
      stderr,
      `[supergateway] Ignored unexpected argument ${word} (an --stdio command with spaces must be quoted)\n`,
    )
    assert.deepEqual(JSON.parse(stdout), {
      mcpServers: { default: { stdio: 'node x.js', path: '/' } },
    })
  }
})

// The same command line run to its end: how it exited and all it wrote.
const ran = async (args: string[]) => {
  const child = spawn(process.execPath, ['dist/index.js', ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const code = await new Promise((resolve) => child.on('exit', resolve))
  return { code, stdout, stderr }
}

test('oauth login or logout first, with an option only the gateway takes, is the gateway’s command line as before', async (t) => {
  const setup = await setUp(t)
  for (const word of ['login', 'logout'])
    for (const rest of [
      ['--stdio', 'node x.js', '--printConfig'],
      // --config is both commands'; --port only the gateway's.
      ['--config', setup.config, '--port', '0', '--printConfig'],
      ['--config', setup.config, '-p', '0', '--printConfig'],
      // Two names are not one login.
      ['remote', 'other', '--config', setup.config, '--printConfig'],
    ]) {
      const first = await ran(['oauth', word, ...rest])
      const last = await ran([...rest, 'oauth', word])
      // As it always ran: the words stray arguments, warned about (in the
      // order the arguments came).
      const lines = (run: { stderr: string }) => run.stderr.split('\n').sort()
      assert.deepEqual(
        [first.code, first.stdout, lines(first)],
        [last.code, last.stdout, lines(last)],
        ['oauth', word, ...rest].join(' '),
      )
      assert.match(first.stderr, /Ignored unexpected argument oauth /)
      assert.match(
        first.stderr,
        new RegExp(`Ignored unexpected argument ${word} `),
      )
      assert.ok(first.stdout.startsWith('{'), first.stderr)
    }
  // Only its own options, and one name or logout --prune: the command.
  const command = await ran([
    'oauth',
    'logout',
    '--config',
    setup.config,
    '--prune',
  ])
  assert.equal(command.code, 0, command.stderr)
  assert.doesNotMatch(command.stderr, /Ignored/)
  const help = await ran(['oauth', 'login', '-h'])
  assert.equal(help.code, 0)
  assert.match(help.stderr, /^Usage:\n {2}supergateway oauth login /)
  // Nothing named: the gateway, as before there was a login command. It
  // runs until stopped; the words were warned about, as stray ones are.
  for (const args of [
    ['oauth', 'login', '--config', setup.config],
    ['oauth', 'login', `--config=${setup.config}`],
    ['oauth', 'logout', '--no-browser', '--config', setup.config],
    // Without oauth, the words are the gateway's whatever follows them.
    ['login', 'remote', '--config', setup.config],
    ['logout', '--prune', '--config', setup.config],
  ]) {
    const gateway = cli(t, args)
    await said(gateway, /Ignored unexpected argument (oauth|login|logout) /)
    assert.doesNotMatch(gateway.stderr(), /Usage:|Error: /)
    gateway.kill('SIGKILL')
    await gateway.exited
  }
})

test('login or logout without oauth is what 4.4.0 ran: the gateway, saying all it said then', async () => {
  // Each as supergateway@4.4.0 ran it, word for word.
  const unexpected = (word: string) =>
    `[supergateway] Ignored unexpected argument ${word} (an --stdio command with spaces must be quoted)\n`
  const noServer =
    '[supergateway] Error: You must specify one of --stdio, --sse, or --streamableHttp\n'
  for (const [args, stderr] of [
    [['login'], unexpected('login') + noServer],
    [['login', 'x'], unexpected('login') + unexpected('x') + noServer],
    [['logout'], unexpected('logout') + noServer],
    [['logout', 'x'], unexpected('logout') + unexpected('x') + noServer],
    [
      ['login', '-h'],
      '[supergateway] Ignored unknown option -h (see --help)\n' +
        unexpected('login') +
        noServer,
    ],
    [
      ['login', 'https://r.example/mcp', '--tokenDir', 'd'],
      '[supergateway] Ignored unknown option --tokenDir (see --help)\n' +
        unexpected('login') +
        unexpected('https://r.example/mcp') +
        noServer,
    ],
  ] as const) {
    const run = await ran([...args])
    assert.deepEqual(run, { code: 1, stdout: '', stderr }, args.join(' '))
  }
})

test('oauth alone, or with a command it does not know, says how to use it and exits 1, as a usage error does', async () => {
  const usage =
    'Usage:\n  supergateway oauth login <name|url> [options]\n  supergateway oauth logout <name|url> [options]\n\nsupergateway oauth login --help says more.\n'
  for (const [args, code, stderr] of [
    [['oauth'], 1, `Error: oauth takes a command: login or logout\n\n${usage}`],
    [['oauth', 'status'], 1, `Error: Unknown command oauth status\n\n${usage}`],
    [['oauth', '-h'], 0, usage],
    [['oauth', '--help'], 0, usage],
  ] as const) {
    const run = await ran([...args])
    assert.deepEqual(run, { code, stdout: '', stderr }, args.join(' '))
  }
})
