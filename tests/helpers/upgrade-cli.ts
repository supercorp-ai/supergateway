import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { request } from 'node:http'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import {
  boundPort,
  initialize,
  launchGateway,
  requestTimeout,
  rpc,
} from './gateway-process.js'
import { startGuardedMcp } from './guarded-mcp-server.js'
import { workspace } from './legacy-cli.js'

// Shell wrappers consume the streams separately. An exit code is meaningful
// only after the pipes have closed, and a signal never counts as a rejection.
async function run(entry: string, args: string[], code: number) {
  const child = spawn(process.execPath, [entry, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: requestTimeout(15000),
  })
  let stdout = '',
    stderr = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
  const [status, signal] = await once(child, 'close')
  assert.equal(signal, null)
  assert.equal(status, code, stderr)
  return { stdout, stderr, status }
}

export async function wrappers(
  t: TestContext,
  baseline: string,
  candidate: string,
) {
  const { file } = workspace(t)
  writeFileSync(
    file,
    JSON.stringify({
      mcpServers: { local: { command: 'node', args: ['path with spaces.js'] } },
    }),
  )
  const results = []
  for (const entry of [baseline, candidate]) {
    const bad = await run(
      entry,
      ['--config', file, '--stdio', 'node peer.js'],
      1,
    )
    assert.equal(bad.stdout, '')
    assert.match(bad.stderr, /--stdio can't be combined with --config/)
    const check = await run(entry, ['--config', file, '--checkConfig'], 0)
    assert.equal(check.stderr, '')
    assert.match(
      check.stdout,
      /is valid: 1 server\n  \/local  local \(sse\)\n$/,
    )
    const flags = await run(
      entry,
      [
        '--stdio=node peer.js --jwtAudience ignored',
        '--output-transport=streamableHttp',
        '--stateful',
        '--tool-name',
        'count=one',
        '--tool-name',
        'list=two',
        '--header',
        'X-First: 001',
        '--header',
        'X-Second: a:b',
        '--tools',
        '--printConfig',
        '--',
        '--jwtAudience',
        'old-wrapper',
      ],
      0,
    )
    const config = JSON.parse(flags.stdout).mcpServers.default
    assert.deepEqual(config.tools, [])
    assert.deepEqual(config.toolNames, { count: 'one', list: 'two' })
    assert.deepEqual(config.headers, { 'X-First': '001', 'X-Second': 'a:b' })
    assert.equal(config.stateful, true)
    assert.equal(config.outputTransport, 'streamableHttp')
    assert.match(flags.stderr, /Ignored unexpected argument --jwtAudience/)
    // A wrapper used this spelling before it became a gateway flag.
    // Even an unfamiliar value must leave its fixed credential intact.
    const extra = await run(
      entry,
      [
        '--streamableHttp=http://127.0.0.1:1/mcp',
        '--oauth-login-method=legacy',
        '--oauth2Bearer',
        'fixed',
        '--printConfig',
        '--',
        '--jwtAudience=other',
      ],
      0,
    )
    const { oauth, ...remote } = JSON.parse(extra.stdout).mcpServers.default
    assert.equal(remote.oauth2Bearer, '<redacted>')
    assert.deepEqual(
      oauth,
      entry === candidate ? { loginMethod: 'legacy' } : undefined,
    )
    assert.doesNotMatch(extra.stdout + extra.stderr, /fixed/)
    results.push({ bad, check, flags, remote })
  }
  assert.deepEqual(results[1], results[0])
}

export async function newFlags(entry: string) {
  // 4.4.0 warned and ignored these. The new options must not eat the
  // next flag or change a fixed credential, route or tool selection.
  const result = await run(
    entry,
    [
      '--streamable-http=http://127.0.0.1:1/mcp',
      '--oauth-client-id=wrapper',
      '--oauth-login-method=device',
      '--oauth2Bearer',
      'fixed',
      '--toolName',
      'old=new',
      '--printConfig',
    ],
    0,
  )
  const config = JSON.parse(result.stdout)
  const { oauth, ...remote } = config.mcpServers.default
  assert.equal(remote.oauth2Bearer, '<redacted>')
  assert.deepEqual(remote.toolNames, { old: 'new' })
  config.mcpServers.default = remote
  return { config, oauth, warning: result.stderr }
}

// Send the same HTTP headers a local reverse proxy forwards, including
// the external Host. fetch may replace Host with the loopback address.
function proxy(port: number, host: string) {
  return new Promise<number>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/here/mcp',
        method: 'POST',
        signal: AbortSignal.timeout(requestTimeout(10000)),
        headers: {
          host,
          origin: 'null',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
      },
      (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode!))
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify(initialize()))
  })
}

export async function mixed(
  t: TestContext,
  baseline: string,
  candidate: string,
) {
  const { file, store } = workspace(t)
  const mcp = await startGuardedMcp(
    (token) => token === 'inherited' || token === 'member',
    () => 'Bearer',
    (token) => token,
  )
  t.after(() => mcp.close())
  const remote = { url: mcp.origin + '/mcp', type: 'http' }
  const local = {
    command: process.execPath,
    args: [resolve('tests/helpers/mock-mcp-server.js'), 'stdio'],
  }
  const config = {
    port: 0,
    host: '127.0.0.1',
    logFormat: 'json',
    outputTransport: 'streamableHttp',
    oauth2Bearer: '${UPGRADE_TOKEN}',
    headers: { 'X-Team': '${env:UPGRADE_TEAM}', 'X-Upstream-Token': 'private' },
    mcpServers: {
      local: { ...local, path: '/here', cors: ['https://proxy.example'] },
      remote: { ...remote, oauth: { client_id: 'desktop' } },
      combined: {
        mcpServers: {
          near: { ...local, toolPrefix: 'local_' },
          far: { ...remote, oauth2Bearer: 'member', toolPrefix: 'remote_' },
        },
      },
      disabled: { ...local, disabled: true },
    },
  }
  writeFileSync(file, JSON.stringify(config))
  // 4.4.0 logs the requested port (zero). Observe its actual socket at
  // bind time. The candidate must announce its own usable port unaided.
  const record = store + '-port'
  const observe = store + '-listen.cjs'
  writeFileSync(
    observe,
    `
    const { Server } = require('node:net')
    const listen = Server.prototype.listen
    Server.prototype.listen = function (...args) {
      this.once('listening', () => require('node:fs').writeFileSync(process.env.UPGRADE_PORT, String(this.address().port)))
      return listen.apply(this, args)
    }`,
  )
  const results = []
  for (const entry of [baseline, candidate]) {
    const old = entry === baseline
    const gw = launchGateway(
      t,
      ['--config', file],
      {
        UPGRADE_PORT: record,
        UPGRADE_TOKEN: 'inherited',
        UPGRADE_TEAM: 'blue',
        SUPERGATEWAY_OAUTH_DIR: store,
      },
      old ? ['--require', observe] : [],
      entry,
    )
    await gw.waitFor(
      () =>
        gw
          .output()
          .split('\n')
          .slice(0, -1)
          .some((line) => line.includes('Listening on port')),
      'announce the shared listener',
    )
    const port = old ? Number(readFileSync(record, 'utf8')) : boundPort(gw)
    assert.ok(port > 0)
    const listening = gw
      .output()
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line))
      .filter((line) => line.msg.startsWith('Listening on port'))
    assert.equal(listening.length, 1)
    assert.equal(listening[0].msg, 'Listening on port ' + (old ? 0 : port))
    if (old) {
      assert.equal(listening[0].event, undefined)
      assert.equal(listening[0].data, undefined)
    } else {
      assert.equal(listening[0].event, 'listening')
      assert.equal(listening[0].data.port, port)
      assert.deepEqual(
        listening[0].data.servers.map((s: { name: string }) => s.name),
        ['local', 'remote', 'combined'],
      )
    }
    const base = 'http://127.0.0.1:' + port
    const calls = []
    for (const [path, name, expected] of [
      ['here', 'add', 'The sum of 2 and 3 is 5.'],
      ['remote', 'whoami', 'inherited'],
      ['combined', 'remote_whoami', 'member'],
      ['combined', 'local_add', 'The sum of 2 and 3 is 5.'],
    ]) {
      const url = base + '/' + path + '/mcp'
      const init = initialize()
      init.params.protocolVersion = SUPPORTED_PROTOCOL_VERSIONS[0]
      const { response, messages } = await rpc(url, init)
      assert.equal(response.status, 200, gw.errors())
      assert.ok(messages[0].result?.serverInfo)
      assert.equal(response.headers.get('mcp-session-id'), null)
      if (path !== 'remote') {
        assert.equal(response.headers.get('authorization'), null)
        assert.equal(response.headers.get('x-upstream-token'), null)
        assert.equal(response.headers.get('x-team'), 'blue')
      }
      const result = await rpc(url, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name, arguments: name.endsWith('add') ? { a: 2, b: 3 } : {} },
      })
      assert.equal(
        result.messages[0]?.result?.content[0].text,
        expected,
        JSON.stringify(result.messages),
      )
      calls.push(result.messages)
    }
    assert.equal(
      (
        await fetch(base + '/disabled/mcp', {
          signal: AbortSignal.timeout(requestTimeout(5000)),
        })
      ).status,
      404,
    )
    assert.equal(await proxy(port, 'proxy.example'), 200)
    const unlistedProxy = await proxy(port, 'other.example')
    assert.equal(mcp.refused, 0)
    gw.interrupt('SIGTERM')
    assert.deepEqual(await gw.exited, { code: 0, signal: null })
    results.push({
      calls,
      unlistedProxy,
      port: listening[0].msg === 'Listening on port ' + port ? 'bound' : 'zero',
      event: listening[0].event,
    })
  }
  return results
}
