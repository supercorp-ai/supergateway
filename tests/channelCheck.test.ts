import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  checkSession,
  checkVersion,
  expectedVersion,
  freePort,
  main,
  serverSource,
  session,
} from '../scripts/channel-check.mjs'

// The check the scheduled channel health workflow runs against each place
// supergateway is installed from. Here it runs against this checkout's own
// build, the way it runs against an installed one.

const version = JSON.parse(readFileSync('package.json', 'utf8')).version
const gateway = [process.execPath, resolve('dist/index.js')]
const workDir = () => mkdtempSync(join(tmpdir(), 'channel-check-'))
// A command that does only what `code` says, whatever arguments follow.
const nodeDoing = (code: string) => [process.execPath, '-e', code, '--']

// A stand-in gateway whose answers each test chooses.
async function fakeGateway(
  answer: (body: { method: string }) => {
    status?: number
    text: string
  },
) {
  const server = createServer(async (request: IncomingMessage, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const { status = 200, text } = answer(JSON.parse(body))
    response.writeHead(status, { 'mcp-session-id': 'a-session' }).end(text)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    port: (server.address() as AddressInfo).port,
    close: () => server.close(),
  }
}

test('the check passes against a working gateway', async () => {
  await main([version, workDir(), ...gateway])
})

test('the stdio server it serves answers without the gateway too', async () => {
  const dir = workDir()
  const file = join(dir, 'server.mjs')
  writeFileSync(file, serverSource)
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'resources/list' },
  ]
  const run = spawnSync(process.execPath, [file], {
    input: lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
    encoding: 'utf8',
  })
  const replies = run.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.deepEqual(
    replies.map((reply) => reply.id),
    [1, 2, 3],
  )
  assert.equal(replies[1].result.tools[0].name, 'add')
  assert.deepEqual(replies[2].error, {
    code: -32601,
    message: 'resources/list',
  })
})

test('{port} in the command is the port the gateway listens on', async () => {
  // Shown through --version, which here prints its first argument.
  await assert.rejects(
    main([
      version,
      workDir(),
      ...nodeDoing('console.log(process.argv[1])'),
      '-p {port}:{port}',
    ]),
    /--version printed "-p (\d+):\1" \(exit 0\)/,
  )
})

test('a different version, or a --version that fails, is a failure', async () => {
  await assert.rejects(
    checkVersion('0.0.1', gateway),
    new RegExp(
      `--version printed "${version}" \\(exit 0\\), expected 0\\.0\\.1`,
    ),
  )
  await assert.rejects(
    checkVersion(
      version,
      nodeDoing(
        `console.log('${version}'); console.error('broken'); process.exit(2)`,
      ),
    ),
    /\(exit 2\), expected [^\n]+\nbroken\n$/,
  )
  await assert.rejects(
    checkVersion(version, ['supergateway-command-that-is-not-installed']),
    /ENOENT/,
  )
})

test('a gateway that exits, or never listens, fails the session', async () => {
  await assert.rejects(
    checkSession(
      nodeDoing('console.error("no such option"); process.exit(3)'),
      workDir(),
      await freePort(),
    ),
    /the gateway exited \(3\) before the session ended\n--- the gateway's stderr ---\nno such option/,
  )
  await assert.rejects(
    checkSession(
      nodeDoing('setTimeout(() => {}, 10000)'),
      workDir(),
      await freePort(),
      500,
    ),
    /nothing listened on \d+: fetch failed/,
  )
})

test('a session fails on an HTTP error, a missing server, or a wrong answer', async () => {
  const initialized = '{"result":{"serverInfo":{"name":"channel-check"}}}'
  const cases: [
    (body: { method: string }) => { status?: number; text: string },
    RegExp,
  ][] = [
    [() => ({ status: 500, text: 'down' }), /: initialize: HTTP 500 down$/],
    [() => ({ text: '{"result":{}}' }), /: initialize: no serverInfo/],
    [
      ({ method }) => ({
        text: method === 'tools/call' ? '"2 + 3 = 6"' : initialized,
      }),
      /: tools\/call: not the tool's answer: "2 \+ 3 = 6"$/,
    ],
  ]
  for (const [answer, failure] of cases) {
    const fake = await fakeGateway(answer)
    try {
      await assert.rejects(session(fake.port), failure)
    } finally {
      fake.close()
    }
  }
})

test('a channel has its grace hours to follow npm latest, and no more', () => {
  const published = '2026-12-01T12:00:00.000Z'
  const hoursLater = (hours: number) => Date.parse(published) + hours * 3600000
  assert.equal(
    expectedVersion(['4.4.0', '4.4.0', published, '72'], hoursLater(1000)),
    '4.4.0',
  )
  assert.equal(
    expectedVersion(['4.3.1', '4.4.0', published, '72'], hoursLater(71.5)),
    '4.3.1',
  )
  assert.throws(
    () => expectedVersion(['4.3.1', '4.4.0', published, '72'], hoursLater(72)),
    /^Error: Serves 4\.3\.1, but npm latest is 4\.4\.0, published 72 hours ago\.$/,
  )
  // A version the channel serves that npm has never had is wrong at once.
  assert.throws(
    () => expectedVersion(['', '4.4.0', published, '0'], hoursLater(0)),
    /Serves , but npm latest is 4\.4\.0/,
  )
})

test('run as a script it prints the version to expect', () => {
  const now = new Date().toISOString()
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['scripts/channel-check.mjs', ...args], {
      encoding: 'utf8',
    })
  const within = run('--expected', '4.3.1', '4.4.0', now, '72')
  assert.equal(within.status, 0)
  assert.equal(within.stdout, '4.3.1\n')
  assert.match(
    within.stderr,
    /^Serves 4\.3\.1; npm latest 4\.4\.0 was published 0 hours ago/,
  )
  const past = run('--expected', '4.3.1', '4.4.0', now, '0')
  assert.equal(past.status, 1)
  assert.equal(past.stdout, '')
})

test('run as a script it needs a command, and exits 1 without one', () => {
  for (const args of [
    [],
    [version, workDir()],
    ['--expected', '4.4.0', '4.4.0'],
  ]) {
    const run = spawnSync(
      process.execPath,
      ['scripts/channel-check.mjs', ...args],
      { encoding: 'utf8' },
    )
    assert.equal(run.status, 1)
    assert.match(run.stderr, /^Usage: node scripts\/channel-check\.mjs/)
  }
})
