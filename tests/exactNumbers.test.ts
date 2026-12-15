import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import {
  exactNumberTools,
  exactNumbers,
  keptAsSent,
  numberReviver,
  parseMessage,
  plainCopy,
  plainNumber,
  routingPlain,
  sseMessageBody,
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

const body = (
  text: string | Buffer,
  headers: Record<string, string>,
  fail = false,
) => {
  const stream = fail
    ? new Readable({
        read() {
          this.destroy(new Error('aborted'))
        },
      })
    : Readable.from([Buffer.from(text)])
  return Object.assign(stream, { headers }) as unknown as IncomingMessage
}

test('an SSE message body: read here only when the SDK would take it as JSON', async () => {
  const json = { 'content-type': 'application/json' }
  const sized = (text: string, type = 'application/json') => ({
    'content-type': type,
    'content-length': String(Buffer.byteLength(text)),
  })
  const text = '{"jsonrpc":"2.0","method":"x","params":{"v":9007199254740993}}'
  // Left to the SDK: Node cannot keep numbers, the type is not plain UTF-8
  // JSON, the length is not stated, or it is past the SDK's limit.
  assert.equal(await sseMessageBody(body(text, sized(text)), false), undefined)
  for (const headers of [
    sized(text, 'text/plain'),
    sized(text, 'application/json; charset=latin1'),
    sized(text, 'application/json+x'),
    json,
    { ...json, 'content-length': String(4 * 1024 * 1024 + 1) },
    { 'content-length': String(text.length) },
  ])
    assert.equal(await sseMessageBody(body(text, headers), true), undefined)
  // Read here.
  for (const type of [
    'application/json',
    'Application/JSON; charset=UTF-8',
    'application/json;charset="utf-8"',
  ]) {
    const parsed = await sseMessageBody(body(text, sized(text, type)), true)
    assert.deepEqual(JSON.parse(JSON.stringify(parsed)), JSON.parse(text))
  }
  // Without its byte order mark, as the SDK decodes it.
  const marked = '\uFEFF{"jsonrpc":"2.0","method":"x"}'
  assert.deepEqual(await sseMessageBody(body(marked, sized(marked)), true), {
    jsonrpc: '2.0',
    method: 'x',
  })
  // Not JSON: passed as text, which the SDK refuses as it always has.
  assert.equal(await sseMessageBody(body('nope', sized('nope')), true), 'nope')
  // The client went away while sending it.
  assert.equal(await sseMessageBody(body('', sized('{}'), true), true), '')
})

test('an SSE message body keeps its numbers as sent', onNewNode, async () => {
  const text = '{"jsonrpc":"2.0","method":"x","params":{"v":9007199254740993}}'
  const parsed = await sseMessageBody(
    body(text, {
      'content-type': 'application/json',
      'content-length': String(text.length),
    }),
  )
  assert.equal(JSON.stringify(parsed), text)
})
