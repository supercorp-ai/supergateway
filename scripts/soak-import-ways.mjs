// Every way a dependent loads the published package, checked once per soak
// phase from a plain directory beside it: no hooks, no checkout on the path.
//
//   node scripts/soak-import-ways.mjs     (SUPERGATEWAY_TEST_ENTRY set)
//
// ESM by name, `require` where this Node can load ES modules with it, the
// `dist/*` deep imports dependents use, package.json, and TypeScript resolving
// the types under node16 and bundler resolution. Each way also starts a real
// gateway, answers initialize through it, reads status() and closes it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const entry = process.env.SUPERGATEWAY_TEST_ENTRY
assert.ok(entry, 'SUPERGATEWAY_TEST_ENTRY names no installed package')
const prefix = resolve(entry, '../../../..')
const version = JSON.parse(
  readFileSync(resolve(entry, '../../package.json'), 'utf8'),
).version
const dir = resolve(prefix, 'import-ways')
mkdirSync(dir, { recursive: true })
const mockServer = resolve('tests/helpers/mock-mcp-server.js')
const checkout = resolve('.')
// A dependent's process: the package's own install, nothing of ours.
const env = { ...process.env }
delete env.NODE_OPTIONS
const run = (file, args = []) =>
  execFileSync(process.execPath, [file, ...args], {
    cwd: dir,
    env,
    encoding: 'utf8',
    timeout: 120000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

// Starts a gateway on a free port from the given startSupergateway, has a
// client initialize through it, and closes it.
const exercise = `
async function exercise(startSupergateway) {
  const gateway = await startSupergateway(
    { stdio: ${JSON.stringify(`"${process.execPath}" "${mockServer}" stdio`)}, outputTransport: 'streamableHttp', port: 0 },
    { logger: { info() {}, error() {} } },
  )
  try {
    const url = gateway.servers[0].url
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'import-ways', version: '1' } } }),
    })
    const text = await response.text()
    if (response.status !== 200 || !text.includes('"serverInfo"')) throw new Error('initialize: ' + response.status + ' ' + text)
    const status = gateway.status()
    if (status.servers.length !== 1) throw new Error('status: ' + JSON.stringify(status))
  } finally {
    await gateway.close()
  }
}
`
const results = {}

writeFileSync(
  resolve(dir, 'esm.mjs'),
  `import { startSupergateway, configOf, sseToStdio, streamableHttpToStdio } from 'supergateway'
import pkg from 'supergateway/package.json' with { type: 'json' }
${exercise}
for (const [name, value] of Object.entries({ startSupergateway, configOf, sseToStdio, streamableHttpToStdio }))
  if (typeof value !== 'function') throw new Error(name + ' is ' + typeof value)
if (pkg.version !== ${JSON.stringify(version)}) throw new Error('package.json ' + pkg.version)
await exercise(startSupergateway)
console.log(import.meta.resolve('supergateway'))
`,
)
const resolved = run('esm.mjs').trim()
assert.ok(
  resolved.includes('/node_modules/supergateway/'),
  `ESM resolved ${resolved}`,
)
results.esm = 'passed'

// The deep imports dependents have used since 3.x: dist/gateways/*ToStdio.js.
writeFileSync(
  resolve(dir, 'deep.mjs'),
  `import { sseToStdio } from 'supergateway/dist/gateways/sseToStdio.js'
import { streamableHttpToStdio } from 'supergateway/dist/gateways/streamableHttpToStdio.js'
import { stdioToSse } from 'supergateway/dist/gateways/stdioToSse.js'
import { stdioToWs } from 'supergateway/dist/gateways/stdioToWs.js'
for (const f of [sseToStdio, streamableHttpToStdio, stdioToSse, stdioToWs])
  if (typeof f !== 'function') throw new Error('deep import is not a function')
`,
)
run('deep.mjs')
results.deep = 'passed'

// require() of an ES module: Node 20.19+, 22.12+ and later. Where this Node
// can't, neither could 4.4.0 (it had no entry at all), so it is not a gap.
if (process.features.require_module) {
  writeFileSync(
    resolve(dir, 'require.cjs'),
    `const { startSupergateway } = require('supergateway')
const { version } = require('supergateway/package.json')
${exercise}
if (version !== ${JSON.stringify(version)}) throw new Error('package.json ' + version)
exercise(startSupergateway).catch((error) => { console.error(error); process.exitCode = 1 })
`,
  )
  run('require.cjs')
  results.require = 'passed'
} else results.require = `not supported by Node ${process.version}`

// TypeScript, as a dependent's compiler resolves the published types.
writeFileSync(
  resolve(dir, 'dependent.ts'),
  `import { startSupergateway, configOf, type Supergateway, type SupergatewayFlags } from 'supergateway'
const flags: SupergatewayFlags = { stdio: 'node server.js', port: 0 }
export async function start(): Promise<Supergateway> {
  const gateway = await startSupergateway(flags, { onRequest: () => undefined })
  const port: number | undefined = gateway.status().port
  void port
  void configOf
  return gateway
}
`,
)
writeFileSync(resolve(dir, 'package.json'), '{ "type": "module" }\n')
const tsc = createRequire(resolve(checkout, 'package.json')).resolve(
  'typescript/bin/tsc',
)
for (const [module, moduleResolution] of [
  ['node16', 'node16'],
  ['esnext', 'bundler'],
]) {
  execFileSync(
    process.execPath,
    [
      tsc,
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--target',
      'es2022',
      '--module',
      module,
      '--moduleResolution',
      moduleResolution,
      '--types',
      'node',
      '--typeRoots',
      resolve(checkout, 'node_modules/@types'),
      'dependent.ts',
    ],
    { cwd: dir, env, encoding: 'utf8', timeout: 120000, stdio: 'pipe' },
  )
  results[`types-${moduleResolution}`] = 'passed'
}
console.log(JSON.stringify({ version, runtime: process.version, ...results }))
