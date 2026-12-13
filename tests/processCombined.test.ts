import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  gatewayTimeout,
  initialize,
  launchGateway,
  unusedPort,
} from './helpers/gateway-process.js'

// Process settings on a combined entry's servers, each its own, and the
// refusal a 2026-07-28 request gets past the cap.

const options = { timeout: gatewayTimeout(60000) }
const counting = resolve('tests/helpers/stubborn-peer.mjs')
const MODERN = '2026-07-28'

const pidDirectory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-combined-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  return dir
}
const startedIn = (dir: string) => readdirSync(dir).length

async function gateway(t: TestContext, servers: object) {
  const port = await unusedPort()
  const file = join(mkdtempSync(join(tmpdir(), 'sg-combined-cfg-')), 'c.json')
  writeFileSync(
    file,
    JSON.stringify({ port, host: '127.0.0.1', mcpServers: servers }),
  )
  const launched = launchGateway(t, ['--config', file])
  await launched.ready()
  return { base: `http://127.0.0.1:${port}`, launched }
}

const server = (dir: string, extra: object = {}) => ({
  command: process.execPath,
  args: [counting],
  env: { CLEANUP_PIDS: dir },
  ...extra,
})

const post = async (
  url: string,
  body: unknown,
  headers = {},
  signal?: AbortSignal,
) => {
  const response = await fetch(url, {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  })
  return { response, text: await response.text() }
}

const modern = (url: string, id: number, name = 'ping', signal?: AbortSignal) =>
  post(
    url,
    {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: {
        name,
        arguments: {},
        _meta: {
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientInfo': { name: 'c', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    },
    {
      'mcp-protocol-version': MODERN,
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    signal,
  )

test(
  'a combined entry: each server runs its processes as its own settings say',
  options,
  async (t) => {
    const shared = pidDirectory(t)
    const plain = pidDirectory(t)
    const { base } = await gateway(t, {
      c: {
        outputTransport: 'streamableHttp',
        stateful: true,
        mcpServers: {
          shared: server(shared, { processSharing: 'all' }),
          plain: server(plain),
        },
      },
    })
    for (let session = 0; session < 2; session++) {
      const { response } = await post(`${base}/c/mcp`, initialize(1))
      assert.equal(response.status, 200)
    }
    assert.equal(startedIn(shared), 1)
    assert.equal(startedIn(plain), 2)
  },
)

test(
  'a combined entry: 2026-07-28 requests reuse a server kept for them',
  options,
  async (t) => {
    // Each request may use a server twice at once (its tool list, then the
    // call): with processes kept, three requests start fewer than without.
    const started = async (sharing: 'sequential' | 'none') => {
      const dir = pidDirectory(t)
      const { base } = await gateway(t, {
        c: {
          outputTransport: 'streamableHttp',
          mcpServers: { kept: server(dir, { processSharing: sharing }) },
        },
      })
      for (let id = 1; id <= 3; id++) {
        const { response, text } = await modern(`${base}/c/mcp`, id)
        assert.equal(response.status, 200, text)
      }
      return startedIn(dir)
    }
    const kept = await started('sequential')
    const fresh = await started('none')
    assert.ok(kept <= 2, `kept: ${kept}`)
    assert.ok(kept < fresh, `kept ${kept}, fresh ${fresh}`)
  },
)

test(
  '2026-07-28: past the cap a request waits, and one whose client leaves is dropped',
  options,
  async (t) => {
    const { base, launched } = await gateway(t, {
      s: server(pidDirectory(t), {
        outputTransport: 'streamableHttp',
        maxProcesses: 1,
      }),
    })
    const abort = new AbortController()
    t.after(() => abort.abort())
    // One request holds the only process.
    void fetch(`${base}/s/mcp`, {
      method: 'POST',
      signal: abort.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN,
        'mcp-method': 'tools/call',
        'mcp-name': 'hang',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'hang',
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN,
            'io.modelcontextprotocol/clientInfo': { name: 'c', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    }).catch(() => {})
    await new Promise((r) => setTimeout(r, 500))
    // Another waits for it, and its client leaves while it waits.
    const leaving = new AbortController()
    const waiting = modern(`${base}/s/mcp`, 2, 'ping', leaving.signal).catch(
      () => undefined,
    )
    await new Promise((r) => setTimeout(r, 300))
    leaving.abort()
    assert.equal(await waiting, undefined)
    // Dropped and nothing more: the gateway goes on, and once the first
    // request has left, serves the next.
    abort.abort()
    let next: Awaited<ReturnType<typeof modern>> | undefined
    for (let id = 3; id < 3 + 40; id++) {
      next = await modern(`${base}/s/mcp`, id)
      if (next.response.status === 200) break
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.equal(next!.response.status, 200, next!.text)
    assert.doesNotMatch(launched.errors(), /ERR_HTTP_HEADERS_SENT/)
  },
)
