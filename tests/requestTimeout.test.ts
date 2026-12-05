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

// requestTimeout, end to end: a request the server never answers is
// cancelled at the server and answered with an error, on every output.

const options = { timeout: gatewayTimeout(60000) }
const counting = resolve('tests/helpers/stubborn-peer.mjs')
const MODERN = '2026-07-28'

const pidDirectory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-timeout-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  return dir
}

async function gateway(t: TestContext, entry: Record<string, unknown>) {
  const port = await unusedPort()
  const file = join(mkdtempSync(join(tmpdir(), 'sg-timeout-cfg-')), 'c.json')
  writeFileSync(
    file,
    JSON.stringify({ port, host: '127.0.0.1', mcpServers: { s: entry } }),
  )
  const launched = launchGateway(t, ['--config', file])
  await launched.ready()
  return `http://127.0.0.1:${port}/s/mcp`
}

const post = async (url: string, body: unknown, headers = {}) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  const data = text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5)))
  return { response, messages: data.length ? data : [JSON.parse(text)] }
}

const hang = (id: number, meta?: object) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'hang', arguments: {}, ...(meta ? { _meta: meta } : {}) },
})

const timesOut = async (
  answer: Promise<{ messages: { id: number; error?: any }[] }>,
  id: number,
) => {
  const started = Date.now()
  const { messages } = await answer
  assert.ok(Date.now() - started < 3000, 'answered by the timeout')
  const last = messages[messages.length - 1]
  assert.equal(last.id, id)
  assert.equal(last.error.code, -32001)
  assert.match(last.error.message, /timed out after 300 ms \(requestTimeout\)/)
}

const server = (dir: string) => ({
  command: process.execPath,
  args: [counting],
  env: { CLEANUP_PIDS: dir },
  requestTimeout: 300,
})

test(
  'stateful: a request that gets no answer is answered with a timeout',
  options,
  async (t) => {
    const url = await gateway(t, {
      ...server(pidDirectory(t)),
      outputTransport: 'streamableHttp',
      stateful: true,
    })
    const { response } = await post(url, initialize(1))
    const session = response.headers.get('mcp-session-id')!
    await timesOut(post(url, hang(5), { 'mcp-session-id': session }), 5)
  },
)

test(
  'stateless: a timed-out process owes an answer, so it is not kept',
  options,
  async (t) => {
    const dir = pidDirectory(t)
    const url = await gateway(t, {
      ...server(dir),
      outputTransport: 'streamableHttp',
      processSharing: 'sequential',
    })
    await timesOut(post(url, hang(3)), 3)
    await post(url, initialize(4))
    assert.equal(readdirSync(dir).length, 2)
  },
)

test(
  '2026-07-28: a request that gets no answer is answered with a timeout',
  options,
  async (t) => {
    const url = await gateway(t, {
      ...server(pidDirectory(t)),
      outputTransport: 'streamableHttp',
    })
    const meta = {
      'io.modelcontextprotocol/protocolVersion': MODERN,
      'io.modelcontextprotocol/clientInfo': { name: 'timeout', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    }
    await timesOut(
      post(url, hang(8, meta), {
        'mcp-protocol-version': MODERN,
        'mcp-method': 'tools/call',
        'mcp-name': 'hang',
      }),
      8,
    )
  },
)
