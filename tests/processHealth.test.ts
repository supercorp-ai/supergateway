import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  gatewayTimeout,
  launchGateway,
  unusedPort,
} from './helpers/gateway-process.js'

// healthCheck "server" when the server's processes are pooled: it checks a
// process clients use, and never keeps a client waiting.

const options = { timeout: gatewayTimeout(60000) }
const counting = resolve('tests/helpers/stubborn-peer.mjs')

async function gateway(t: TestContext, dir: string, entry: object) {
  const port = await unusedPort()
  const file = join(mkdtempSync(join(tmpdir(), 'sg-health-cfg-')), 'c.json')
  writeFileSync(
    file,
    JSON.stringify({
      port,
      host: '127.0.0.1',
      mcpServers: {
        s: {
          command: process.execPath,
          args: [counting],
          env: { CLEANUP_PIDS: dir },
          outputTransport: 'streamableHttp',
          healthEndpoint: '/healthz',
          healthCheck: 'server',
          ...entry,
        },
      },
    }),
  )
  const launched = launchGateway(t, ['--config', file])
  await launched.ready()
  return `http://127.0.0.1:${port}/s`
}

const pidDirectory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-health-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  return dir
}

test(
  'shared: the health check pings the process every client uses',
  options,
  async (t) => {
    // A server that answers ping, as the probe asks.
    const base = await gateway(t, pidDirectory(t), {
      args: [resolve('tests/helpers/lifecycle-identity-peer.mjs')],
      processSharing: 'all',
    })
    const health = await fetch(`${base}/healthz`)
    assert.equal(health.status, 200)
    assert.equal(await health.text(), 'ok')
  },
)

test(
  'with every process busy, the health check is ok without waiting',
  options,
  async (t) => {
    const dir = pidDirectory(t)
    const base = await gateway(t, dir, {
      processSharing: 'sequential',
      maxProcesses: 1,
    })
    // The one process is busy with a call that never ends.
    const abort = new AbortController()
    t.after(() => abort.abort())
    void fetch(`${base}/mcp`, {
      method: 'POST',
      signal: abort.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'hang', arguments: {} },
      }),
    }).catch(() => {})
    for (let i = 0; i < 50 && readdirSync(dir).length === 0; i++)
      await new Promise((r) => setTimeout(r, 50))
    const started = Date.now()
    const health = await fetch(`${base}/healthz`)
    assert.equal(await health.text(), 'ok')
    assert.ok(Date.now() - started < 2000, 'answered without waiting')
    assert.equal(readdirSync(dir).length, 1)
  },
)
