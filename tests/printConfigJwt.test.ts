import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseCli } from '../src/cli.js'
import { printableConfig } from '../src/config/cliConfig.js'
import { resolveInvocation } from '../src/invocation.js'

// `--printConfig` of a config with `jwt`: the config, and what a start
// would refuse its `jwt` for, as `--checkConfig` refuses a file that is
// wrong. Any other config prints as it always has (configFileE2e.test.ts).

// What a start says of a jwt without a URL, for a server at `path`.
const needsUrl = (path: string) =>
  `"jwt" needs the URL clients reach this server at, to check that tokens are for it: set "baseUrl" (such as "https://mcp.example.com"), or "resource" in "jwt" (the whole URL, such as "https://mcp.example.com${path}")`

const local = { command: 'node', args: ['server.js'] }
const jwt = { issuer: 'https://idp.example' }

// What a command line resolves to, its file (if any) `config`.
const resolve = (args: string[], config?: unknown) =>
  resolveInvocation(args, parseCli(args), {
    env: {},
    readFile: () => JSON.stringify(config),
  })

const fromFile = (config: unknown) =>
  resolve(['--config', 'servers.json', '--printConfig'], config)

const command = [
  '--stdio',
  'node server.js',
  '--outputTransport',
  'streamableHttp',
  '--printConfig',
]

test('--printConfig says what a start would refuse a jwt for, beside the config', () => {
  for (const [resolved, problem] of [
    // The command line's.
    [
      resolve([...command, '--jwtIssuer', jwt.issuer]),
      `Error: ${needsUrl('/mcp')}`,
    ],
    // One entry: as a start says it.
    [
      fromFile({ mcpServers: { a: { ...local, jwt } } }),
      `Error: ${needsUrl('/a/sse')}`,
    ],
    // Several, with the top level's: the first entry it is wrong for, named.
    [
      fromFile({ jwt, mcpServers: { a: local, b: local } }),
      `Error: a: ${needsUrl('/a/sse')}`,
    ],
    // Several, one with its own.
    [
      fromFile({
        mcpServers: { a: local, b: { ...local, jwt } },
      }),
      `Error: b: ${needsUrl('/b/sse')}`,
    ],
  ] as const) {
    assert.ok('print' in resolved, JSON.stringify(resolved))
    assert.equal(resolved.problem, problem)
    // The config is printed all the same, its jwt as written.
    assert.match(
      JSON.stringify(printableConfig(resolved.print)),
      /"jwt":\{"issuer":"https:\/\/idp\.example"\}/,
    )
  }
})

test('--printConfig of a jwt a start takes, or of no jwt, has nothing more to say', () => {
  for (const resolved of [
    resolve([
      ...command,
      '--baseUrl',
      'https://gw.example',
      '--jwtIssuer',
      jwt.issuer,
    ]),
    resolve(command),
    fromFile({
      baseUrl: 'https://gw.example',
      jwt,
      mcpServers: { a: local, b: local },
    }),
    fromFile({
      mcpServers: {
        a: { ...local, jwt: { ...jwt, resource: 'https://gw.example/a' } },
      },
    }),
    fromFile({ mcpServers: { a: local, b: local } }),
  ]) {
    assert.ok('print' in resolved, JSON.stringify(resolved))
    assert.deepEqual(Object.keys(resolved).sort(), ['print', 'warnings'])
  }
})

// The built CLI, run to its end.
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

test('the CLI prints the config, says the problem, and exits 1, as --checkConfig does for a file that is wrong', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-print-jwt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  const file = join(dir, 'servers.json')
  const config = { mcpServers: { a: { ...local, jwt } } }
  writeFileSync(file, JSON.stringify(config))
  const printed = await run(['--config', file, '--printConfig'])
  assert.equal(printed.code, 1, printed.stderr)
  assert.deepEqual(JSON.parse(printed.stdout), config)
  assert.equal(printed.stderr, `[supergateway] Error: ${needsUrl('/a/sse')}\n`)
  // Taken by a start, it prints as any other, and exits 0.
  writeFileSync(
    file,
    JSON.stringify({ ...config, baseUrl: 'https://gw.example' }),
  )
  const fine = await run(['--config', file, '--printConfig'])
  assert.equal(fine.code, 0, fine.stderr)
  assert.equal(fine.stderr, '')
  assert.equal(JSON.parse(fine.stdout).baseUrl, 'https://gw.example')
})
