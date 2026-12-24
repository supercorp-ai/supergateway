import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import {
  createServer,
  get,
  request as clientRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { text } from 'node:stream/consumers'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import {
  exactNumberTools,
  exactNumbers,
  keptAsSent,
  numberReviver,
  parseMessage,
  plainCopy,
  plainNumber,
  routingPlain,
  postSseMessage,
} from '../src/lib/exactNumbers.js'
import { validateToolHeaders } from '../src/lib/toolHeaders.js'
import { cacheHints } from '../src/lib/combinedModernAsk.js'
import { HeaderMismatch } from '../src/lib/headerMismatch.js'

// Numbers passed on as sent (#482): which are kept, which are written as
// today, and that nothing changes where Node cannot keep them.

const onNewNode = { skip: !exactNumbers && 'needs JSON.rawJSON (Node 22+)' }

// Each literal, and what the gateway writes for it.
const CASES: [string, string][] = [
  // B: plain integers a double cannot hold: kept.
  ['9223372036854775807', '9223372036854775807'],
  ['-9007199254740993', '-9007199254740993'],
  ['9007199254740993', '9007199254740993'],
  ['99999999999999999999', '99999999999999999999'],
  // D: other spellings of a value every decoder reads the same: kept.
  ['1.50', '1.50'],
  ['1E-7', '1E-7'],
  ['0.0000001', '0.0000001'],
  ['0.10000000000000000555', '0.10000000000000000555'],
  ['1.5e-2', '1.5e-2'],
  // As today: already written as sent.
  ['42', '42'],
  ['1.5', '1.5'],
  ['0.30000000000000004', '0.30000000000000004'],
  ['9007199254740991', '9007199254740991'],
  // A: whole numbers spelled with a dot or exponent: as today.
  ['1.0', '1'],
  ['1e3', '1000'],
  ['1E2', '100'],
  ['1.5e2', '150'],
  // E, F, C: as today.
  ['-0', '0'],
  ['1e400', 'null'],
  ['-1e400', 'null'],
  ['1000000000000000000000', '1e+21'],
  ['12345678901234567890123', '1.2345678901234568e+22'],
]

test(
  'which numbers are kept as sent, and which are written as today',
  onNewNode,
  () => {
    for (const [sent, written] of CASES) {
      const text = `{"jsonrpc":"2.0","method":"x","params":{"v":${sent},"list":[${sent}]}}`
      assert.equal(
        JSON.stringify(parseMessage(text)),
        `{"jsonrpc":"2.0","method":"x","params":{"v":${written},"list":[${written}]}}`,
        sent,
      )
    }
  },
)

test('a literal over 1000 characters is written as today', () => {
  const long = `0.${'1'.repeat(1000)}`
  assert.equal(keptAsSent(long, Number(long)), false)
  assert.equal(keptAsSent(long.slice(0, 1000), Number(long)), true)
})

test(
  'the reporter’s payload arrives as sent, apart from 1.0',
  onNewNode,
  () => {
    const text =
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{"n":9007199254740993,"f":1.0,"i64":9223372036854775807,"deep":{"big":9007199254740993}}}}'
    assert.equal(
      JSON.stringify(parseMessage(text)),
      text.replace('"f":1.0', '"f":1'),
    )
  },
)

test('what the gateway routes by stays a plain number', onNewNode, () => {
  const big = '9007199254740993'
  const message = (text: string) => parseMessage(text) as Record<string, any>
  const request = message(
    `{"jsonrpc":"2.0","id":${big},"method":"x","params":{"progressToken":${big},"_meta":{"progressToken":${big}},"requestId":${big},"progress":${big},"total":${big},"other":${big}}}`,
  )
  assert.equal(request.id, 9007199254740992)
  for (const field of ['progressToken', 'requestId', 'progress', 'total'])
    assert.equal(request.params[field], 9007199254740992, field)
  assert.equal(request.params._meta.progressToken, 9007199254740992)
  assert.equal(plainNumber(request.params.other), 9007199254740992)
  assert.notEqual(request.params.other, 9007199254740992)
  const error = message(
    `{"jsonrpc":"2.0","id":1,"error":{"code":${big},"message":"x","data":${big}}}`,
  )
  assert.equal(error.error.code, 9007199254740992)
  assert.equal(JSON.stringify(error.error.data), big)
  const batch = routingPlain(
    parseMessage(
      `[{"jsonrpc":"2.0","id":${big},"result":{}},null,"x",{"jsonrpc":"2.0","id":1,"params":${big}}]`,
    ),
  ) as any[]
  assert.equal(batch[0].id, 9007199254740992)
  assert.equal(JSON.stringify(batch[3].params), big)
  // Not messages at all: passed as they are.
  assert.equal(routingPlain(null), null)
  assert.equal(routingPlain(5), 5)
  assert.equal(JSON.stringify(parseMessage(big)), big)
})

test('a message with nothing to keep is parsed as it always was', () => {
  for (const text of [
    '{"a":1.5,"b":[1,2,3],"c":"9007199254740993"}',
    '{"a":123456789012345}',
  ]) {
    const parsed = parseMessage(text)
    assert.deepEqual(parsed, JSON.parse(text))
    assert.equal(JSON.stringify(parsed), text)
  }
})

test(
  'a random round trip: values never change, and text changes only where it should',
  onNewNode,
  () => {
    let seed = 482
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    const digits = (n: number) =>
      Array.from({ length: n }, () => Math.floor(random() * 10)).join('')
    const literal = () => {
      const sign = random() < 0.3 ? '-' : ''
      const whole = digits(1 + Math.floor(random() * 25)).replace(
        /^0+(?=\d)/,
        '',
      )
      const kind = random()
      if (kind < 0.3) return sign + whole
      const fraction = `.${digits(1 + Math.floor(random() * 22))}`
      if (kind < 0.7) return sign + whole + fraction
      const exponent = `${random() < 0.5 ? 'e' : 'E'}${random() < 0.5 ? '-' : ''}${Math.floor(random() * 30)}`
      return sign + whole + (random() < 0.5 ? fraction : '') + exponent
    }
    for (let i = 0; i < 5000; i++) {
      const sent = literal()
      const value = JSON.parse(sent) as number
      const message = (v: string) =>
        `{"jsonrpc":"2.0","method":"x","params":{"v":${v}}}`
      const written = JSON.stringify(parseMessage(message(sent)))
      const today = JSON.stringify(JSON.parse(message(sent)))
      // Every decoder reads the same value as from today's text.
      assert.deepEqual(JSON.parse(written), JSON.parse(today), sent)
      // The text is as sent exactly where the rule says, as today elsewhere.
      const expected = keptAsSent(sent, value) ? sent : JSON.stringify(value)
      assert.equal(written, message(expected), sent)
      // What the rule keeps: finite, not -0, same kind of literal.
      if (expected === sent && sent !== JSON.stringify(value)) {
        assert.ok(Number.isFinite(value) && !Object.is(value, -0), sent)
        assert.equal(
          /^-?\d+$/.test(sent),
          /^-?\d+$/.test(JSON.stringify(value)),
          sent,
        )
      }
    }
  },
)

test('without JSON.rawJSON (Node 20) nothing changes', () => {
  const old = exactNumberTools({})
  assert.equal(old.exact, false)
  assert.equal(old.reviver, undefined)
  const text =
    '{"jsonrpc":"2.0","id":9007199254740993,"params":{"v":9223372036854775807,"f":1.50}}'
  assert.equal(
    JSON.stringify(old.parseMessage(text)),
    JSON.stringify(JSON.parse(text)),
  )
  const message = { a: { b: [1] } }
  const copy = old.plainCopy(message)
  assert.deepEqual(copy, message)
  assert.notEqual(copy, message)
  assert.equal(old.plainNumber(5), 5)
  const raw = { rawJSON: '1' }
  assert.equal(old.plainNumber(raw), raw)
  assert.equal(old.routingPlain(raw), raw)
})

test('a JSON body parser gets the reviver only where numbers can be kept', () => {
  assert.equal(numberReviver !== undefined, exactNumbers)
  // Both functions are needed; one alone keeps nothing.
  const half = exactNumberTools({ rawJSON: (text) => ({ rawJSON: text }) })
  assert.equal(half.exact, false)
  assert.equal(half.reviver, undefined)
})

test(
  'the reviver passes on what it is given without a source',
  onNewNode,
  () => {
    const reviver = numberReviver!
    assert.equal(reviver.call({}, 'k', 9007199254740992), 9007199254740992)
    assert.equal(reviver.call({}, 'k', 1.5, {}), 1.5)
    assert.equal(reviver.call({}, 'k', 'x', { source: '"x"' }), 'x')
  },
)

test(
  'the copy a hook gets has plain numbers, and changing it changes nothing',
  onNewNode,
  () => {
    const message = parseMessage(
      '{"jsonrpc":"2.0","method":"x","params":{"v":9007199254740993,"list":[1.50,{"w":1E-7}],"s":"t","n":null}}',
    ) as any
    const copy = plainCopy(message)
    assert.deepEqual(copy, {
      jsonrpc: '2.0',
      method: 'x',
      params: {
        v: 9007199254740992,
        list: [1.5, { w: 1e-7 }],
        s: 't',
        n: null,
      },
    })
    copy.params.list.push(2)
    assert.equal(
      JSON.stringify(message),
      '{"jsonrpc":"2.0","method":"x","params":{"v":9007199254740993,"list":[1.50,{"w":1E-7}],"s":"t","n":null}}',
    )
    const plain = { a: [1, { b: 2 }] }
    const cloned = plainCopy(plain)
    assert.deepEqual(cloned, plain)
    assert.notEqual(cloned.a, plain.a)
  },
)

test(
  'a kept argument mirrors the header it was sent as, and what it mirrored before',
  onNewNode,
  () => {
    const schema = {
      properties: {
        id: { type: 'integer', 'x-mcp-header': 'Id' },
        rate: { type: 'number', 'x-mcp-header': 'Rate' },
      },
    }
    const args = (
      parseMessage(
        '{"params":{"arguments":{"id":9223372036854775807,"rate":1.50}}}',
      ) as any
    ).params.arguments
    const check = (id: string, rate: string) =>
      validateToolHeaders(schema, args, (name) =>
        name === 'mcp-param-id'
          ? id
          : name === 'mcp-param-rate'
            ? rate
            : undefined,
      )
    check('9223372036854775807', '1.50')
    check('9223372036854776000', '1.5')
    check('9223372036854775807.0', '1.5')
    assert.throws(() => check('9223372036854775807', '1.500'), HeaderMismatch)
    assert.throws(() => check('9.223372036854776e18', '1.5'), HeaderMismatch)
    assert.throws(() => check('1', '1.50'), HeaderMismatch)
  },
)

test('cache hints read a kept ttlMs as its value', onNewNode, () => {
  const results = parseMessage(
    '[{"ttlMs":1500.50},{"ttlMs":2000},{"ttlMs":"x"}]',
  ) as Record<string, unknown>[]
  assert.deepEqual(cacheHints(results), { ttlMs: 1500.5 })
})

// The SDK's SSE endpoint, its messages posted by `post`: plainly, or by
// `postSseMessage`. What it answered, and what it handed on.
async function sseEndpoint(
  t: TestContext,
  post: (
    transport: SSEServerTransport,
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<void>,
) {
  let transport!: SSEServerTransport
  const messages: string[] = []
  const failures: unknown[] = []
  let begun!: () => void
  const posting = new Promise<void>((resolve) => (begun = resolve))
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      transport = new SSEServerTransport('/message', res)
      transport.onmessage = (message) => messages.push(JSON.stringify(message))
      void transport.start()
      return
    }
    post(transport, req, res).catch((error) => failures.push(error))
    begun()
  })
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const { port } = server.address() as AddressInfo
  const stream = await new Promise<IncomingMessage>((resolve) =>
    get({ port, host: '127.0.0.1' }, resolve),
  )
  t.after(() => {
    stream.destroy()
    server.closeAllConnections()
    server.close()
  })
  /** Sends `parts` one by one, and gives the answer's status and text. */
  const send = async (
    parts: (string | Buffer | (() => unknown))[],
    type?: string,
  ) => {
    const req = clientRequest({
      port,
      host: '127.0.0.1',
      method: 'POST',
      headers: type === undefined ? {} : { 'content-type': type },
    })
    const answer = once(req, 'response') as Promise<[IncomingMessage]>
    for (const part of parts) {
      if (typeof part === 'function') await part()
      else await new Promise((sent) => req.write(part, sent))
    }
    req.end()
    const [res] = await answer
    return `${res.statusCode} ${await text(res)}`
  }
  // Once a message is on its way in.
  const close = () => posting.then(() => transport.close())
  return { send, messages, failures, close }
}

const plainly = (
  transport: SSEServerTransport,
  req: IncomingMessage,
  res: ServerResponse,
) => transport.handlePostMessage(req, res)

test('a posted SSE message gets the answer the SDK alone gives it, and reaches the server the same', async (t) => {
  const alone = await sseEndpoint(t, plainly)
  // As on Node 22 and later, whichever runs this.
  const ours = await sseEndpoint(t, (transport, req, res) =>
    postSseMessage(transport, req, res, true),
  )
  const call = '{"jsonrpc":"2.0","id":1,"method":"x","params":{"v":1.5}}'
  const cases: [(string | Buffer)[], string?][] = [
    ...[
      call,
      `\uFEFF${call}`,
      '{"jsonrpc":"2.0","method":"x","params":{"é":"ž"}}',
      // Refused, each in the SDK's words, which quote what was sent.
      '',
      'nope',
      'null',
      '[]',
      '[null]',
      '{}',
      '"tools/list"',
      '{"toString":1}',
      '{"jsonrpc":"2.0","id":null,"method":"ping"}',
      '{"jsonrpc":"2.0","id":7,"method":1}',
    ].map((sent): [string[], string] => [[sent], 'application/json']),
    [[call], 'Application/JSON; charset="UTF-8"'],
    [[call], 'application/json; charset=latin1'],
    [[call], 'text/plain'],
    [[call]],
    // In parts, one of them ending inside a character.
    [
      [
        Buffer.from(
          '{"jsonrpc":"2.0","method":"x","params":{"v":"\u00c5',
        ).subarray(0, -1),
        Buffer.from([0x85]),
        '"}}',
      ],
      'application/json',
    ],
    // Past what the SDK takes.
    [[`{"v":"${'x'.repeat(4 * 1024 * 1024)}"}`], 'application/json'],
  ]
  for (const [parts, type] of cases)
    assert.equal(
      await ours.send(parts, type),
      await alone.send(parts, type),
      `${String(parts[0]).slice(0, 60)} as ${type}`,
    )
  assert.deepEqual(ours.messages, alone.messages)
  assert.equal(ours.messages.length, 6)
  assert.deepEqual([...ours.failures, ...alone.failures], [])
})

test('an SSE stream that closes while a message is being sent fails nothing', async (t) => {
  const message = ['{"jsonrpc":"2.0",', '"method":"x"}']
  for (const post of [
    plainly,
    (
      transport: SSEServerTransport,
      req: IncomingMessage,
      res: ServerResponse,
    ) => postSseMessage(transport, req, res, true),
  ]) {
    const { send, close, messages, failures } = await sseEndpoint(t, post)
    assert.equal(
      await send([message[0], close, message[1]], 'application/json'),
      '202 Accepted',
    )
    assert.equal(messages.length, 1)
    assert.deepEqual(failures, [])
  }
})

test('a posted SSE message keeps its numbers as sent where Node can', async (t) => {
  const sent = '{"jsonrpc":"2.0","method":"x","params":{"v":9007199254740993}}'
  const plain = '{"jsonrpc":"2.0","method":"x","params":{"v":9007199254740992}}'
  const byDefault = await sseEndpoint(t, (transport, req, res) =>
    postSseMessage(transport, req, res),
  )
  await byDefault.send([sent], 'application/json')
  assert.deepEqual(byDefault.messages, [exactNumbers ? sent : plain])
  const without = await sseEndpoint(t, (transport, req, res) =>
    postSseMessage(transport, req, res, false),
  )
  await without.send([sent], 'application/json')
  assert.deepEqual(without.messages, [plain])
})
