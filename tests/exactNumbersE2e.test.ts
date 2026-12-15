import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocket } from 'ws'
import {
  startSupergateway,
  type SupergatewayFlags,
  type SupergatewayOptions,
} from 'supergateway'
import { exactNumbers } from '../src/lib/exactNumbers.js'

// #482 end to end: a tool call carrying numbers a double cannot hold, through
// each way a client can reach a stdio server, to a server that echoes the
// line it got and answers with numbers written as text. On Node 22 and later
// they arrive as sent (apart from the spellings kept as today); on Node 20,
// exactly as before.

const server = {
  stdio: `"${process.execPath}" tests/helpers/exact-numbers-server.js`,
  port: 0,
  host: '127.0.0.1',
}
const options = { timeout: 30000 }

const ARGUMENTS =
  '{"n":9007199254740993,"f":1.0,"i64":9223372036854775807,"deep":{"big":9007199254740993},"rate":1.50}'
const SENT =
  '{"big":9223372036854775807,"negativeBig":-9007199254740993,"spelled":1.50,"upper":1E-7,"long":0.10000000000000000555,"small":0.0000001,"whole":1.0,"thousand":1e3,"negativeZero":-0,"beyond":1e400,"huge":1000000000000000000000,"plain":42,"list":[9007199254740993,2.50]}'

// What a client gets: as sent where kept, otherwise as JSON.parse and
// JSON.stringify have always written it.
const today = (text: string) => JSON.stringify(JSON.parse(text))
const expected = (text: string, exact: string) =>
  exactNumbers ? exact : today(text)
const ARGUMENTS_OUT = expected(
  ARGUMENTS,
  '{"n":9007199254740993,"f":1,"i64":9223372036854775807,"deep":{"big":9007199254740993},"rate":1.50}',
)
const SENT_OUT = expected(
  SENT,
  '{"big":9223372036854775807,"negativeBig":-9007199254740993,"spelled":1.50,"upper":1E-7,"long":0.10000000000000000555,"small":0.0000001,"whole":1,"thousand":1000,"negativeZero":0,"beyond":null,"huge":1e+21,"plain":42,"list":[9007199254740993,2.50]}',
)

// An ordinary id: the SDK's transports refuse one past 2^53, as before
// (zod's int() takes safe integers only); the unit tests cover big ids.
const call = (id = '2') =>
  `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"echo","arguments":${ARGUMENTS}}}`

const initialize =
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"e2e","version":"1"}}}'

// The answer's text holds what the server got and what it sent, as written.
function assertExact(answer: string) {
  assert.ok(answer.includes('"id":2,'), `the answer is to the call: ${answer}`)
  assert.ok(
    answer.includes(`"arguments":${ARGUMENTS_OUT}`),
    `the server got the arguments as sent: ${answer}`,
  )
  assert.ok(
    answer.includes(`"sent":${SENT_OUT}`),
    `the client got the result as sent: ${answer}`,
  )
}

const started = async (
  t: { after: (fn: () => Promise<void>) => void },
  flags: SupergatewayFlags,
  hooks: SupergatewayOptions = {},
) => {
  const gateway = await startSupergateway(flags, hooks)
  t.after(() => gateway.close())
  return gateway
}

const post = (url: string, body: string, session?: string) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(session && { 'mcp-session-id': session }),
    },
    body,
  })

for (const stateful of [false, true])
  test(
    `Streamable HTTP${stateful ? ', stateful' : ''}: numbers pass as sent`,
    options,
    async (t) => {
      const seen: unknown[] = []
      const gateway = await started(
        t,
        { ...server, outputTransport: 'streamableHttp', stateful },
        // A hook gets plain numbers, as it always has.
        { onMessage: ({ message }) => void seen.push(message) },
      )
      const url = `http://127.0.0.1:${gateway.port}/mcp`
      let session: string | undefined
      if (stateful) {
        const opened = await post(url, initialize)
        session = opened.headers.get('mcp-session-id') ?? undefined
        await opened.text()
        await (
          await post(
            url,
            '{"jsonrpc":"2.0","method":"notifications/initialized"}',
            session,
          )
        ).text()
      }
      const response = await post(url, call(), session)
      assertExact(await response.text())
      const toServer = seen.find(
        (message) => (message as { method?: string }).method === 'tools/call',
      ) as { params: { arguments: Record<string, unknown> } }
      assert.equal(toServer.params.arguments.n, 9007199254740992)
      assert.equal(toServer.params.arguments.rate, 1.5)
    },
  )

test('SSE: numbers pass as sent', options, async (t) => {
  const gateway = await started(t, { ...server, outputTransport: 'sse' })
  const base = `http://127.0.0.1:${gateway.port}`
  const controller = new AbortController()
  t.after(() => controller.abort())
  const stream = await fetch(`${base}/sse`, { signal: controller.signal })
  const reader = stream.body!.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  const event = async (has: string) => {
    while (!buffered.includes(has)) {
      const { value, done } = await reader.read()
      assert.ok(!done, 'the stream stayed open')
      buffered += decoder.decode(value, { stream: true })
    }
    return buffered
  }
  const endpoint = /data: (\/message\?sessionId=[^\r\n]+)/.exec(
    await event('sessionId='),
  )![1]
  const sent = await post(`${base}${endpoint}`, call())
  assert.equal(sent.status, 202)
  assertExact(await event('"sent":'))
  // A body the SDK refuses is refused as before.
  const refused = await post(`${base}${endpoint}`, 'nope')
  assert.equal(refused.status, 400)
  assert.equal(await refused.text(), 'Invalid message: nope')
})

test('WebSocket: numbers pass as sent', options, async (t) => {
  const gateway = await started(t, { ...server, outputTransport: 'ws' })
  const ws = new WebSocket(`ws://127.0.0.1:${gateway.port}/message`)
  t.after(() => ws.close())
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  const answer = new Promise<string>((resolve) =>
    ws.on('message', (data) => {
      const text = data.toString()
      if (text.includes('"sent":')) resolve(text)
    }),
  )
  ws.send(call())
  assertExact(await answer)
})
