import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCli } from '../src/cli.js'
import { resolveInvocation, type Invocation } from '../src/invocation.js'
import { printableConfig } from '../src/config/cliConfig.js'
import { loadConfig, type Config } from '../src/config/configFile.js'
import { serverOf } from '../src/serverOptions.js'
import { announceServer, type ServerSource } from '../src/lib/serverSource.js'
import type { ChildCommand } from '../src/lib/childCommand.js'
import type { Logger } from '../src/types.js'

// A config file's `${VAR}` values, as `--printConfig` and the startup log
// show them: as the file wrote them, while the server still gets them
// expanded.

const ENV = {
  API_TOKEN: 'TOKENVALUE1',
  DB_PASS: 'DBPASSVALUE2',
  KEY: 'PATHKEYVALUE3',
  TENANT: 'TENANTVALUE4',
  HOST: 'mcp.example',
}
const SECRETS = ['TOKENVALUE1', 'DBPASSVALUE2', 'PATHKEYVALUE3', 'TENANTVALUE4']

const FILE = {
  outputTransport: 'streamableHttp',
  mcpServers: {
    db: {
      command: 'node',
      args: ['--token', '${API_TOKEN}', 'postgres://u:${DB_PASS}@db/x'],
      env: { PASS: '${DB_PASS}' },
      cwd: '/srv/${TENANT}',
    },
    remote: {
      type: 'streamableHttp',
      url: 'https://${HOST}/s/${KEY}/mcp?profile=dev',
      headers: {
        'x-tenant': '${TENANT}',
        'x-api-key': '${API_TOKEN}',
        'x-trace': 'on',
      },
    },
    both: {
      mcpServers: {
        files: { command: 'fs', args: ['--key=${KEY}', 'plain'] },
        docs: {
          type: 'sse',
          url: 'https://docs.example/${KEY}/sse',
          headers: { 'x-tenant': '${TENANT}' },
        },
      },
    },
  },
}

const config = (value: unknown, env: Record<string, string> = ENV): Config => {
  const loaded = loadConfig('c.json', JSON.stringify(value), env)
  assert.ok('config' in loaded, JSON.stringify(loaded))
  return loaded.config
}

const assertNoSecret = (text: string) => {
  for (const secret of SECRETS)
    assert.equal(text.includes(secret), false, `${secret} was printed`)
}

test('--printConfig shows each ${VAR} value as the file wrote it', () => {
  const printed = printableConfig(config(FILE)) as {
    mcpServers: Record<string, Record<string, unknown>>
  }
  assertNoSecret(JSON.stringify(printed))
  assert.deepEqual(printed.mcpServers.db, {
    command: 'node',
    args: ['--token', '${API_TOKEN}', 'postgres://u:${DB_PASS}@db/x'],
    env: { PASS: '<redacted>' },
    cwd: '/srv/${TENANT}',
  })
  assert.deepEqual(printed.mcpServers.remote, {
    type: 'streamableHttp',
    url: 'https://${HOST}/s/${KEY}/mcp?redacted',
    headers: {
      'x-tenant': '${TENANT}',
      'x-api-key': '<redacted>',
      'x-trace': 'on',
    },
  })
  assert.deepEqual(printed.mcpServers.both, {
    mcpServers: {
      files: { command: 'fs', args: ['--key=${KEY}', 'plain'] },
      docs: {
        type: 'sse',
        url: 'https://docs.example/${KEY}/sse',
        headers: { 'x-tenant': '${TENANT}' },
      },
    },
  })
})

test('the library’s configOf, unredacted, keeps the values expanded', () => {
  const printed = printableConfig(config(FILE), false) as {
    mcpServers: { db: { args: string[] }; remote: { url: string } }
  }
  assert.deepEqual(printed.mcpServers.db.args, [
    '--token',
    'TOKENVALUE1',
    'postgres://u:DBPASSVALUE2@db/x',
  ])
  assert.equal(
    printed.mcpServers.remote.url,
    'https://mcp.example/s/PATHKEYVALUE3/mcp?profile=dev',
  )
})

test('a file with no ${VAR} records nothing to show in its place', () => {
  const loaded = config({ mcpServers: { a: { command: 'x', args: ['$$'] } } })
  assert.equal(loaded.written!.get('$'), '$$', '$$ is shown as written too')
  assert.equal(
    config({ mcpServers: { a: { command: 'x' } } }).written,
    undefined,
  )
})

test('--printConfig hides the user name and password of a URL', () => {
  const printed = (url: string) =>
    (
      printableConfig(
        config({ mcpServers: { r: { type: 'sse', url } } }, { P: 'PW' }),
      ) as { mcpServers: { r: { url: string } } }
    ).mcpServers.r.url
  assert.equal(
    printed('https://me:pw@h/sse'),
    'https://redacted:redacted@h/sse',
  )
  assert.equal(printed('https://me@h/sse'), 'https://redacted@h/sse')
  assert.equal(printed('https://:pw@h/sse'), 'https://:redacted@h/sse')
  assert.equal(printed('https://me:${P}@h/sse'), 'https://redacted@h/sse')
  assert.equal(printed('https://h/sse'), 'https://h/sse')
})

// The command line each entry runs as, and its server as the gateway makes
// it, with the lines the startup log lists it with.
const served = (value: unknown) => {
  const args = ['--config', 'c.json']
  const resolved = resolveInvocation(args, parseCli(args), {
    env: ENV,
    readFile: () => JSON.stringify(value),
  })
  assert.ok('run' in resolved, JSON.stringify(resolved))
  const run = resolved.run as Extract<Invocation, { servers: unknown }>
  return run.servers.map(({ name, argv }) => {
    const lines: string[] = []
    const log = (line: string) => lines.push(line)
    const logger = { info: log, error: log } as Logger
    const source = serverOf(argv, logger)
    lines.length = 0
    announceServer(logger, source)
    return { name, source, lines }
  })
}

test('the startup log shows a command, URL and header as the file wrote them', () => {
  const [db, remote, both] = served(FILE)
  assertNoSecret([db, remote, both].flatMap(({ lines }) => lines).join('\n'))
  assert.deepEqual(db.lines, [
    '  - stdio: node --token ${API_TOKEN} postgres://u:${DB_PASS}@db/x',
  ])
  assert.deepEqual(remote.lines, [
    '  - streamableHttp: https://${HOST}/s/${KEY}/mcp?profile=redacted',
    '  - Upstream headers: {"x-tenant":"${TENANT}","x-api-key":"<redacted>","x-trace":"on"}',
  ])
  assert.deepEqual(both.lines, [
    '  - combines: files, docs',
    '  - files: stdio: fs --key=${KEY} plain',
    '  - docs: sse: https://docs.example/${KEY}/sse',
    '  - docs: Upstream headers: {"x-tenant":"${TENANT}"}',
  ])
})

test('the server still gets every value expanded', () => {
  const [db, remote, both] = served(FILE)
  const command = db.source.stdioCmd as Extract<
    ChildCommand,
    { args: string[] }
  >
  assert.deepEqual(command.args, [
    '--token',
    'TOKENVALUE1',
    'postgres://u:DBPASSVALUE2@db/x',
  ])
  assert.deepEqual(command.env, { PASS: 'DBPASSVALUE2' })
  assert.equal(command.cwd, '/srv/TENANTVALUE4')
  assert.equal(
    remote.source.upstream!.url.href,
    'https://mcp.example/s/PATHKEYVALUE3/mcp?profile=dev',
  )
  assert.deepEqual(remote.source.upstream!.headers, {
    'x-tenant': 'TENANTVALUE4',
    'x-api-key': 'TOKENVALUE1',
    'x-trace': 'on',
  })
  const [files, docs] = both.source.combined!.members as ServerSource[]
  assert.deepEqual((files.stdioCmd as { args: string[] }).args, [
    '--key=PATHKEYVALUE3',
    'plain',
  ])
  assert.equal(
    docs.upstream!.url.href,
    'https://docs.example/PATHKEYVALUE3/sse',
  )
  assert.deepEqual(docs.upstream!.headers, { 'x-tenant': 'TENANTVALUE4' })
})

test('a file with no ${VAR} is listed as before', () => {
  const [plain, both] = served({
    outputTransport: 'streamableHttp',
    mcpServers: {
      plain: { command: 'node', args: ['srv.js'] },
      both: {
        mcpServers: {
          files: { command: 'fs' },
          docs: { type: 'sse', url: 'https://docs.example/sse?k=v' },
        },
      },
    },
  })
  assert.equal(plain.source.written, undefined)
  assert.deepEqual(plain.lines, ['  - stdio: node srv.js'])
  assert.deepEqual(both.lines, [
    '  - combines: files, docs',
    '  - files: stdio: fs',
    '  - docs: sse: https://docs.example/sse?k=redacted',
    '  - docs: Upstream headers: (none)',
  ])
})
