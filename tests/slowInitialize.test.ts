import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startSupergateway, type Logger } from 'supergateway'
import {
  SLOW_INITIALIZE_MS,
  initializeWatch,
  slowInitializeWarning,
} from '../src/lib/slowInitialize.js'
import { initialize } from './helpers/gateway-process.js'

// #433: a server slow to answer initialize is named in the log, because the
// client that gives up on it (Gemini) tells its user only that it "had trouble
// connecting".

const handshake = (id: string | number = 1) => initialize(id)
const answer = (id: string | number = 1) => ({
  jsonrpc: '2.0',
  id,
  result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: {} },
})

// One process's watch, on a clock the test moves.
const watched = (watching = true) => {
  const slow: number[] = []
  let clock = 1_000_000
  const watch = initializeWatch(
    watching ? (ms) => slow.push(ms) : undefined,
    () => clock,
  )
  return { watch, slow, pass: (ms: number) => (clock += ms) }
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
  const { watch, slow, pass } = watched()
  watch.asked(handshake())
  pass(SLOW_INITIALIZE_MS + 1)
  watch.answered(answer())
  assert.deepEqual(slow, [SLOW_INITIALIZE_MS + 1])
  // Answered again, or asked again: once is all.
  pass(SLOW_INITIALIZE_MS)
  watch.answered(answer())
  watch.asked(handshake(2))
  pass(SLOW_INITIALIZE_MS * 2)
  watch.answered(answer(2))
  assert.deepEqual(slow, [SLOW_INITIALIZE_MS + 1])
})

test('an initialize answered within 10 s is not reported', () => {
  const { watch, slow, pass } = watched()
  watch.asked(handshake())
  pass(SLOW_INITIALIZE_MS)
  watch.answered(answer())
  assert.deepEqual(slow, [])
})

test('only the answer to the first initialize written counts, timed from its writing', () => {
  const { watch, slow, pass } = watched()
  // Nothing asked yet: what the process says starts nothing.
  watch.answered(answer(7))
  // A request that is not initialize starts no clock.
  watch.asked({ jsonrpc: '2.0', id: 'p', method: 'ping' })
  pass(SLOW_INITIALIZE_MS * 3)
  watch.asked(handshake(7))
  pass(SLOW_INITIALIZE_MS / 2)
  // A second initialize is not timed: the first is.
  watch.asked(handshake(8))
  pass(SLOW_INITIALIZE_MS / 2 + 5)
  // Other answers, the server's own requests, and lines that are not
  // objects are not the answer.
  watch.answered(answer('p'))
  watch.answered(answer(8))
  watch.answered({ jsonrpc: '2.0', id: 7, method: 'roots/list' })
  watch.answered(7)
  watch.answered('7')
  watch.answered(null)
  assert.deepEqual(slow, [])
  watch.answered(answer(7))
  assert.deepEqual(slow, [SLOW_INITIALIZE_MS + 5])
})

test('an error answer counts as the answer too', () => {
  const { watch, slow, pass } = watched()
  watch.asked(handshake('i'))
  pass(SLOW_INITIALIZE_MS + 2)
  watch.answered({
    jsonrpc: '2.0',
    id: 'i',
    error: { code: -1, message: 'no' },
  })
  assert.deepEqual(slow, [SLOW_INITIALIZE_MS + 2])
})

test('a watch with no one to tell does nothing', () => {
  const { watch, slow, pass } = watched(false)
  watch.asked(handshake())
  pass(SLOW_INITIALIZE_MS * 2)
  watch.answered(answer())
  assert.deepEqual(slow, [])
})

test('the clock is Date.now unless one is given', (t) => {
  const realNow = Date.now
  let clock = 5_000
  Date.now = () => clock
  t.after(() => {
    Date.now = realNow
  })
  const slow: number[] = []
  const watch = initializeWatch((ms) => slow.push(ms))
  watch.asked(handshake())
  clock += SLOW_INITIALIZE_MS + 3
  watch.answered(answer())
  assert.deepEqual(slow, [SLOW_INITIALIZE_MS + 3])
})

// End to end: each way a server process is started reports to the gateway's
// log. The server takes 1.5 s; once the initialize is on its way, the clock is
// moved 11 s on, as if the server had taken that long.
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

// Only the server's own time counts. A plain server admits its client before
// any message reaches it, so a client waiting for room under maxProcesses,
// while the clock moves on 11 s, is answered at once by a server that is not
// slow: nothing is logged about it.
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

// A process from a pool (any process setting) is timed the same way.
test('a pooled server process logs a slow initialize', async (t) => {
  const skew = skewedClock(t)
  const { lines, logger } = recording()
  const gateway = await startSupergateway(
    {
      ...local,
      config: {
        mcpServers: {
          slow: {
            command: process.execPath,
            args: ['tests/helpers/slow-start-peer.mjs', '1500'],
            outputTransport: 'streamableHttp',
            stateful: true,
            maxProcesses: 2,
          },
        },
      },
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

// A spare is timed from its client's initialize, not from when it started:
// one that waited long and answers at once is not slow.
test('a spare that waited a long time for its client is not taken for a slow server', async (t) => {
  const skew = skewedClock(t)
  const { lines, logger } = recording()
  const starts = join(mkdtempSync(join(tmpdir(), 'slow-init-')), 'starts')
  const gateway = await startSupergateway(
    {
      ...local,
      config: {
        mcpServers: {
          spare: {
            command: process.execPath,
            args: ['tests/helpers/counted-peer.mjs', starts, 'spare'],
            outputTransport: 'streamableHttp',
            stateful: true,
            minProcesses: 1,
          },
        },
      },
    },
    { logger },
  )
  t.after(() => gateway.close())
  await until(
    () => gateway.status().servers[0].processes.running === 1,
    'the spare runs',
  )
  skew()
  const response = await post(gateway.servers[0].url!, initialize())
  assert.equal(response.status, 200)
  await response.text()
  await delay(200)
  assert.ok(
    !lines.some((l) => /to answer initialize/.test(l)),
    JSON.stringify(lines),
  )
})

// A combined server's member waits for its own room after the client's
// initialize: that wait is not the member starting.
test("a combined server's client waiting for its member's room is not taken for a slow server", async (t) => {
  const skew = skewedClock(t)
  const { lines, logger } = recording()
  const starts = join(mkdtempSync(join(tmpdir(), 'slow-init-')), 'starts')
  const member = (name: string) => ({
    command: process.execPath,
    args: ['tests/helpers/counted-peer.mjs', starts, name],
  })
  const gateway = await startSupergateway(
    {
      ...local,
      config: {
        mcpServers: {
          both: {
            outputTransport: 'streamableHttp',
            stateful: true,
            mcpServers: {
              one: { ...member('one'), maxProcesses: 1 },
              two: { ...member('two'), toolPrefix: 'two_' },
            },
          },
        },
      },
    },
    { logger },
  )
  t.after(() => gateway.close())
  const url = gateway.servers[0].url!
  const first = await post(url, initialize(1))
  assert.equal(first.status, 200)
  await first.text()
  const waiting = post(url, initialize(2))
  await delay(300)
  skew()
  const closed = await fetch(url, {
    method: 'DELETE',
    headers: { 'mcp-session-id': first.headers.get('mcp-session-id')! },
  })
  assert.equal(closed.status, 200)
  const second = await waiting
  assert.equal(second.status, 200)
  await second.text()
  await delay(200)
  assert.ok(
    !lines.some((l) => /to answer initialize/.test(l)),
    JSON.stringify(lines),
  )
})

// A remote server is no process of the gateway's: however long it takes,
// there is nothing to install or pin, and only the gateway that started the
// slow process says so.
test('a slow remote server is not taken for a slow server process', async (t) => {
  const skew = skewedClock(t)
  const far = recording()
  const near = recording()
  const farGateway = await startSupergateway(
    {
      stdio: slowStart,
      outputTransport: 'streamableHttp',
      stateful: true,
      ...local,
    },
    { logger: far.logger },
  )
  t.after(() => farGateway.close())
  const gateway = await startSupergateway(
    {
      ...local,
      config: {
        mcpServers: {
          remote: {
            url: farGateway.servers[0].url!,
            type: 'streamableHttp',
            outputTransport: 'streamableHttp',
            stateful: true,
          },
        },
      },
    },
    { logger: near.logger },
  )
  t.after(() => gateway.close())
  const answered = post(gateway.servers[0].url!, initialize())
  await delay(500)
  skew()
  const response = await answered
  assert.equal(response.status, 200)
  await response.text()
  await until(
    () => far.lines.some((l) => /to answer initialize/.test(l)),
    'the far gateway names its slow process',
  )
  assert.ok(
    !near.lines.some((l) => /to answer initialize/.test(l)),
    JSON.stringify(near.lines),
  )
})
