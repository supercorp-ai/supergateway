import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { startSupergateway, type Logger } from 'supergateway'
import { ChildLink, type ChildOwner } from '../src/lib/childHandoff.js'
import {
  SLOW_INITIALIZE_MS,
  slowInitializeWarning,
} from '../src/lib/slowInitialize.js'
import { initialize } from './helpers/gateway-process.js'

// #433: a server slow to answer initialize is named in the log, because the
// client that gives up on it (Gemini) tells its user only that it "had trouble
// connecting".

const handshake = (id: string | number = 1) =>
  initialize(id) as unknown as JSONRPCMessage
const answer = (id: string | number = 1) => ({
  jsonrpc: '2.0',
  id,
  result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: {} },
})

// A link over a fake server: `say` is the server's output, `clock` the time.
const linked = (watch: boolean) => {
  let deliver!: ChildOwner
  const written: JSONRPCMessage[] = []
  const slow: number[] = []
  const seen: unknown[] = []
  let clock = 1_000_000
  const owner = {
    message: (message: unknown) => seen.push(message),
    nonJson: () => {},
    stderr: () => {},
    failure: () => {},
    exit: () => {},
    output: () => undefined,
  }
  const link = new ChildLink(
    (o) => {
      deliver = o
      return {
        write: (message) => written.push(message),
        end: () => {},
        stop: async () => {},
        gone: false,
      }
    },
    owner,
    watch
      ? { slowInitialize: (ms) => slow.push(ms), now: () => clock }
      : { now: () => clock },
  )
  return {
    link,
    written,
    slow,
    seen,
    say: (message: object) => deliver.message(message, JSON.stringify(message)),
    pass: (ms: number) => (clock += ms),
  }
}

test('the warning gives the time in seconds and where to read about it', () => {
  const line = slowInitializeWarning(12_345)
  assert.match(
    line,
    /^WARNING: The MCP server took 12\.3 s to answer initialize\./,
  )
  assert.match(line, /Gemini/)
  assert.match(line, /install it, or pin its version/)
  assert.match(
    line,
    /docs\/faq\.md#a-client-says-it-had-trouble-connecting-or-gives-up-on-initialize$/,
  )
})

test('an initialize answered after more than 10 s is reported once, with how long it took', () => {
  const { link, slow, seen, say, pass } = linked(true)
  link.write(handshake())
  pass(SLOW_INITIALIZE_MS + 1)
  say(answer())
  assert.deepEqual(slow, [SLOW_INITIALIZE_MS + 1])
  assert.equal(link.answered, true)
  // A repeated answer to the same id is passed on, and not reported again.
  pass(SLOW_INITIALIZE_MS)
  say(answer())
  assert.deepEqual(slow, [SLOW_INITIALIZE_MS + 1])
  assert.equal(seen.length, 2)
})

test('an initialize answered within 10 s is not reported', () => {
  const { link, slow, say, pass } = linked(true)
  link.write(handshake())
  pass(SLOW_INITIALIZE_MS)
  say(answer())
  assert.deepEqual(slow, [])
  assert.equal(link.answered, true)
})

test('only the answer to the initialize counts, timed from the first initialize written', () => {
  const { link, slow, written, say, pass } = linked(true)
  // A ping first is not the handshake, and starts no clock.
  link.write({ jsonrpc: '2.0', id: 'p', method: 'ping' })
  pass(SLOW_INITIALIZE_MS * 3)
  link.write(handshake(7))
  pass(SLOW_INITIALIZE_MS / 2)
  // A second initialize is passed on, but the first is the one answered.
  link.write(handshake(8))
  say(answer('p'))
  assert.equal(link.answered, false)
  pass(SLOW_INITIALIZE_MS / 2 + 5)
  say(answer(8))
  assert.equal(link.answered, false)
  assert.deepEqual(slow, [])
  say(answer(7))
  assert.equal(link.answered, true)
  assert.deepEqual(slow, [SLOW_INITIALIZE_MS + 5])
  assert.equal(written.length, 3)
})

test('a link nobody watches still notes the answer, and reports nothing', () => {
  const { link, slow, say, pass } = linked(false)
  link.write(handshake())
  pass(SLOW_INITIALIZE_MS * 2)
  say(answer())
  assert.equal(link.answered, true)
  assert.deepEqual(slow, [])
})

// End to end: each transport's child link reports to the gateway's log. The
// server takes 1.5 s; once the initialize is on its way, the clock is moved 11 s
// on, as if the server had taken that long.
const slowStart = `"${process.execPath}" tests/helpers/slow-start-peer.mjs 1500`
const local = { port: 0, host: '127.0.0.1' }

const recording = () => {
  const lines: string[] = []
  const logger: Logger = {
    info: () => {},
    error: (...args) => lines.push(args.map(String).join(' ')),
  }
  return { lines, logger }
}

const skewedClock = (t: { after: (fn: () => void) => void }) => {
  const realNow = Date.now
  let skew = 0
  Date.now = () => realNow() + skew
  t.after(() => {
    Date.now = realNow
  })
  return () => (skew = 11_000)
}

const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !check(); i++) await delay(25)
  assert.ok(check(), what)
}

const post = (url: string, body: object) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
  })

for (const stateful of [true, false])
  test(`${stateful ? 'stateful' : 'stateless'} Streamable HTTP logs a slow initialize`, async (t) => {
    const skew = skewedClock(t)
    const { lines, logger } = recording()
    const gateway = await startSupergateway(
      {
        stdio: slowStart,
        outputTransport: 'streamableHttp',
        stateful,
        ...local,
      },
      { logger },
    )
    t.after(() => gateway.close())
    const answered = post(gateway.servers[0].url!, initialize())
    await delay(500)
    skew()
    const response = await answered
    assert.equal(response.status, 200)
    await response.text()
    await until(
      () => lines.some((l) => /took 1\d\.\d s to answer initialize/.test(l)),
      `a slow-initialize warning in ${JSON.stringify(lines)}`,
    )
  })

test('SSE logs a slow initialize', async (t) => {
  const skew = skewedClock(t)
  const { lines, logger } = recording()
  const gateway = await startSupergateway(
    { stdio: slowStart, outputTransport: 'sse', ...local },
    { logger },
  )
  t.after(() => gateway.close())
  const url = gateway.servers[0].url!
  const abort = new AbortController()
  t.after(() => abort.abort())
  const response = await fetch(url, { signal: abort.signal })
  const reader = response.body!.getReader()
  let text = ''
  while (!/event: endpoint\ndata: .+\n/.test(text))
    text += Buffer.from((await reader.read()).value!).toString()
  const endpoint = /event: endpoint\ndata: (.+)\n/.exec(text)![1]
  const posted = await post(new URL(endpoint.trim(), url).href, initialize())
  assert.equal(posted.status, 202)
  await delay(500)
  skew()
  while (!/"id":1,"result"|"result".*"id":1/.test(text))
    text += Buffer.from((await reader.read()).value!).toString()
  await until(
    () => lines.some((l) => /took 1\d\.\d s to answer initialize/.test(l)),
    `a slow-initialize warning in ${JSON.stringify(lines)}`,
  )
})

test('a server that answers initialize quickly logs no warning', async (t) => {
  const { lines, logger } = recording()
  const gateway = await startSupergateway(
    {
      stdio: `"${process.execPath}" tests/helpers/slow-start-peer.mjs 0`,
      outputTransport: 'streamableHttp',
      stateful: true,
      ...local,
    },
    { logger },
  )
  t.after(() => gateway.close())
  const response = await post(gateway.servers[0].url!, initialize())
  assert.equal(response.status, 200)
  await response.text()
  await delay(200)
  assert.ok(
    !lines.some((l) => /to answer initialize/.test(l)),
    JSON.stringify(lines),
  )
})

// Only the server's own time counts. A client that waits for room under
// maxProcesses, while the clock moves on 11 s, is answered at once by a
// server that is not slow: nothing is logged about it.
test('a client that waits for room is not taken for a slow server', async (t) => {
  const skew = skewedClock(t)
  const { lines, logger } = recording()
  const starts = join(mkdtempSync(join(tmpdir(), 'slow-init-')), 'starts')
  const gateway = await startSupergateway(
    {
      ...local,
      config: {
        mcpServers: {
          one: {
            command: process.execPath,
            args: ['tests/helpers/counted-peer.mjs', starts, 'one'],
            outputTransport: 'streamableHttp',
            maxProcesses: 1,
          },
        },
      },
    },
    { logger },
  )
  t.after(() => gateway.close())
  const url = gateway.servers[0].url!
  const held = post(url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'hold', arguments: { ms: 1500 } },
  })
  await delay(300)
  const waiting = post(url, initialize(2))
  await delay(300)
  skew()
  for (const answer of [held, waiting]) {
    const response = await answer
    assert.equal(response.status, 200)
    await response.text()
  }
  await delay(200)
  assert.ok(
    !lines.some((l) => /to answer initialize/.test(l)),
    JSON.stringify(lines),
  )
})
