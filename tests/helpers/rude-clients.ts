import { setTimeout as delay } from 'node:timers/promises'
import type { TestContext } from 'node:test'
import { spawn } from 'node:child_process'
import { launchGateway, listening, unusedPort } from './gateway-process.js'
import { requestTimeout } from './slow-host.js'
import {
  JSON_HEADERS,
  NO_ANSWER,
  SERVING,
  callBody,
  comparable,
  countedServer,
  initializeBody,
  openStream,
  request,
  send,
} from './side-by-side.js'

/**
 * Clients that break off, send what they shouldn't, or never come back.
 *
 * Each is run against a gateway of its own, and what is compared is what it
 * was answered, whether the gateway still serves a proper client afterwards,
 * and how many servers are left. Why: #491 made the SSE gateway read a
 * message itself, and a client that dropped its stream while sending one
 * then stopped the whole gateway. Every check passed, as each had clients
 * that behave.
 */
export type Served = 'sse' | 'ws' | 'stateless' | 'stateful'

const FLAGS: Record<Served, string[]> = {
  sse: [],
  ws: ['--outputTransport', 'ws'],
  stateless: ['--outputTransport', 'streamableHttp'],
  stateful: ['--outputTransport', 'streamableHttp', '--stateful'],
}

interface Target {
  port: number
  /** Where messages go, with an open session where the transport has one. */
  path: string
  headers: Record<string, string>
  /** The session's stream, over SSE. */
  stream?: Awaited<ReturnType<typeof openStream>>
}

export interface Rude {
  name: string
  transport: Served
  run: (target: Target) => Promise<unknown>
  /** Whether it starts with a session of its own; it does unless told not. */
  session?: false
}

const post = (
  { port, path, headers }: Target,
  body: string,
  extra: Record<string, string> = {},
  more: Partial<Parameters<typeof request>[2]> = {},
) =>
  request('POST', path, {
    port,
    headers: { ...JSON_HEADERS, ...headers, ...extra },
    body,
    ...more,
  })

const sent = (
  target: Target,
  body: string,
  extra?: Record<string, string>,
  more?: Partial<Parameters<typeof request>[2]>,
) => send(target.port, [post(target, body, extra, more)])

/** A request cut in two, `ms` apart, and dropped after the first with leave. */
const halves = (target: Target, body: string, ms: number, leave = false) => {
  const whole = post(target, body)
  const cut = whole.length - Math.floor(body.length / 2)
  return send(
    target.port,
    leave ? [whole.slice(0, cut)] : [whole.slice(0, cut), ms, whole.slice(cut)],
    { leave },
  )
}

type Case = [name: string, run: Rude['run'], session?: false]

// Over any HTTP transport.
const BODIES: [string, string][] = [
  ['nothing', ''],
  ['half a JSON object', '{"jsonrpc":"2.0","id":7,'],
  ['words', 'hello'],
  ['null', 'null'],
  ['a number', '42'],
  ['a string', '"tools/list"'],
  ['an empty list', '[]'],
  ['a list with null in it', '[null]'],
  ['an empty object', '{}'],
  ['an object whose toString is not a function', '{"toString":1}'],
  ['a message with a null id', '{"jsonrpc":"2.0","id":null,"method":"ping"}'],
  ['a message whose method is a number', '{"jsonrpc":"2.0","id":7,"method":1}'],
  [
    'an answer to a question nobody asked',
    '{"jsonrpc":"2.0","id":99,"result":{}}',
  ],
  [
    'a cancellation of nothing',
    '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":99}}',
  ],
  [
    'a log level that is an object',
    '{"jsonrpc":"2.0","id":7,"method":"logging/setLevel","params":{"level":{"toString":1}}}',
  ],
  [
    'a tool name that is an object',
    '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":{"toString":1}}}',
  ],
  [
    'a number too big for JavaScript',
    callBody(7).replace('"ms":0', '"ms":0,"n":12345678901234567890'),
  ],
]

const http: Case[] = [
  ...BODIES.map(([what, body]): Case => [
    `sends ${what}`,
    (target) => sent(target, body),
  ]),
  [
    'sends a message as text/plain',
    (target) => sent(target, callBody(7), { 'Content-Type': 'text/plain' }),
  ],
  [
    'sends a message in latin1',
    (target) =>
      sent(target, callBody(7), {
        'Content-Type': 'application/json; charset=latin1',
      }),
  ],
  [
    'sends a message with no Accept',
    (target) => sent(target, callBody(7), { Accept: '*/*' }),
  ],
  [
    'sends 5 MB',
    (target) => sent(target, callBody(7).replace('echo', 'e'.repeat(5e6))),
  ],
  [
    'sends a 20 KB header',
    (target) => sent(target, callBody(7), { 'X-Long': 'x'.repeat(20000) }),
  ],
  ['gives no Host', (target) => sent(target, callBody(7), {}, { host: null })],
  [
    'connects and says nothing',
    ({ port }) => send(port, [100], { leave: true }),
  ],
  [
    'leaves in the middle of a request line',
    ({ port, path }) => send(port, [`POST ${path}`], { leave: true }),
  ],
  [
    'leaves in the middle of a message',
    (target) => halves(target, callBody(7), 0, true),
  ],
  [
    'pauses in the middle of a message',
    (target) => halves(target, callBody(7), 700),
  ],
  [
    'leaves while its call is running',
    (target) =>
      send(target.port, [post(target, callBody(7, 1500))], { leave: true }),
  ],
  [
    'sends one id twice at once',
    (target) =>
      Promise.all([
        sent(target, callBody(7, 200)),
        sent(target, callBody(7, 200)),
      ]),
  ],
  ...['HEAD', 'PUT', 'PATCH', 'OPTIONS'].map((method): Case => [
    `asks with ${method}`,
    ({ port, path, headers }) =>
      send(port, [request(method, path, { port, headers })]),
  ]),
]

const streamable: Case[] = [
  [
    'calls before it initializes',
    (target) => sent({ ...target, headers: {} }, callBody(7)),
  ],
  [
    'gives a session id nobody has',
    (target) =>
      sent(target, callBody(7), {
        'Mcp-Session-Id': '00000000-0000-4000-8000-000000000000',
      }),
  ],
  [
    'gives the session id "constructor"',
    (target) => sent(target, callBody(7), { 'Mcp-Session-Id': 'constructor' }),
  ],
  [
    'initializes with no Accept, then leaves',
    ({ port, path }) =>
      send(port, [
        request('POST', path, {
          port,
          headers: { 'Content-Type': 'application/json', Accept: '*/*' },
          body: initializeBody(),
        }),
      ]),
    false,
  ],
  [
    'initializes and never comes back',
    ({ port, path }) =>
      send(port, [
        request('POST', path, {
          port,
          headers: JSON_HEADERS,
          body: initializeBody(),
        }),
      ]),
    false,
  ],
  [
    'leaves while it is being initialized',
    ({ port, path }) =>
      send(
        port,
        [
          request('POST', path, {
            port,
            headers: JSON_HEADERS,
            body: initializeBody(),
          }),
        ],
        { leave: true },
      ),
    false,
  ],
  [
    'asks server/discover first, as newer clients do, then initializes',
    async ({ port, path }) => {
      const ask = (body: string, extra = {}) =>
        send(port, [
          request('POST', path, {
            port,
            headers: { ...JSON_HEADERS, ...extra },
            body,
          }),
        ])
      return [
        await ask(
          '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{}}',
        ),
        await ask(initializeBody(2)),
      ]
    },
    false,
  ],
]

const stateful: Case[] = [
  ['initializes twice', (target) => sent(target, initializeBody(9))],
  [
    'ends its session, then uses it',
    async (target) => [
      await send(target.port, [
        request('DELETE', target.path, {
          port: target.port,
          headers: target.headers,
        }),
      ]),
      await sent(target, callBody(7)),
    ],
  ],
  [
    'opens its event stream and drops it',
    async ({ port, path, headers }) => {
      const get = () =>
        send(
          port,
          [
            request('GET', path, {
              port,
              headers: { ...headers, Accept: 'text/event-stream' },
            }),
          ],
          { leave: true },
        )
      return [await get(), await get()]
    },
  ],
]

const sessionId = (path: string) => path.split('sessionId=')[1]

const sse: Case[] = [
  [
    'drops its stream in the middle of a message, then finishes it',
    async (target) => {
      const answer = halves(target, callBody(7), 600)
      await delay(200)
      target.stream!.leave()
      return answer
    },
  ],
  [
    'drops its stream and its message together',
    async (target) => {
      const answer = halves(target, callBody(7), 0, true)
      await delay(50)
      target.stream!.leave()
      return answer
    },
  ],
  [
    'drops its stream while its call is running',
    async (target) => {
      const answer = await sent(target, callBody(7, 1000))
      target.stream!.leave()
      return answer
    },
  ],
  [
    'drops its stream before its server has started',
    async ({ port }) => {
      await send(
        port,
        [`GET /sse HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`],
        { leave: true },
      )
      return 'left'
    },
    false,
  ],
  [
    'opens five streams and drops them',
    async ({ port }) => {
      const streams = await Promise.all(
        Array.from({ length: 5 }, () => openStream(port)),
      )
      streams.forEach((stream) => stream.leave())
      return streams.map((stream) => typeof stream.endpoint)
    },
    false,
  ],
  [
    'gets its answer on its stream',
    async (target) => {
      const answer = await sent(target, callBody(7))
      await target.stream!.until(() => target.stream!.messages().length > 0)
      return [answer, target.stream!.messages()]
    },
  ],
  ...(
    [
      ['no session', () => '/message'],
      ['an empty session', () => '/message?sessionId='],
      ['a session nobody has', () => '/message?sessionId=nobody'],
      ['the session "constructor"', () => '/message?sessionId=constructor'],
      ['its session twice', (id) => `/message?sessionId=${id}&sessionId=${id}`],
      ['a session that is a list', (id) => `/message?sessionId[]=${id}`],
    ] as [string, (id: string) => string][]
  ).map(([what, path]): Case => [
    `names ${what}`,
    (target) =>
      sent({ ...target, path: path(sessionId(target.path)) }, callBody(7)),
  ]),
]

// A WebSocket's bytes, so that a client can stop anywhere.
export const upgrade = (port: number, extra: Record<string, string> = {}) =>
  `GET /message HTTP/1.1\r\n` +
  Object.entries({
    Host: `127.0.0.1:${port}`,
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Protocol': 'mcp',
    ...extra,
  })
    .filter(([, value]) => value !== '')
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('') +
  '\r\n'

/** A client's frame: masked, with a key of zeros, so its bytes are as is. */
export const frame = (payload: string, opcode = 1) => {
  const data = Buffer.from(payload)
  const head =
    data.length < 126
      ? [0x80 | opcode, 0x80 | data.length]
      : [0x80 | opcode, 0x80 | 126, data.length >> 8, data.length & 255]
  return Buffer.concat([Buffer.from([...head, 0, 0, 0, 0]), data])
}

const ws: Case[] = [
  ...BODIES.filter(([, body]) => body !== '').map(([what, body]): Case => [
    `sends ${what}`,
    ({ port }) =>
      send(
        port,
        [upgrade(port), 300, frame(initializeBody()), 200, frame(body), 300],
        {
          leave: true,
        },
      ),
    false,
  ]),
  [
    'asks with a plain GET',
    ({ port }) => send(port, [request('GET', '/message', { port })]),
    false,
  ],
  [
    'upgrades with no key',
    ({ port }) => send(port, [upgrade(port, { 'Sec-WebSocket-Key': '' })]),
    false,
  ],
  [
    'upgrades with an old version',
    ({ port }) => send(port, [upgrade(port, { 'Sec-WebSocket-Version': '8' })]),
    false,
  ],
  [
    'leaves in the middle of the upgrade',
    ({ port }) => send(port, [upgrade(port).slice(0, 60)], { leave: true }),
    false,
  ],
  [
    'leaves as soon as it is upgraded',
    ({ port }) => send(port, [upgrade(port)], { leave: true }),
    false,
  ],
  [
    'leaves in the middle of a frame',
    ({ port }) =>
      send(
        port,
        [upgrade(port), 300, frame(initializeBody()).subarray(0, 40)],
        {
          leave: true,
        },
      ),
    false,
  ],
  [
    'leaves while its call is running',
    ({ port }) =>
      send(
        port,
        [
          upgrade(port),
          300,
          frame(initializeBody()),
          200,
          frame(callBody(7, 1500)),
        ],
        { leave: true },
      ),
    false,
  ],
  [
    'sends a binary frame',
    ({ port }) =>
      send(port, [upgrade(port), 300, frame(initializeBody(), 2), 300], {
        leave: true,
      }),
    false,
  ],
]

const cases = (transport: Served, list: Case[]): Rude[] =>
  list.map(([name, run, session]) => ({
    name: `${transport}: a client that ${name}`,
    transport,
    run,
    ...(session === false && { session }),
  }))

export const rudeClients = (): Rude[] => [
  ...cases('sse', [...http, ...sse]),
  ...cases('stateless', [...http, ...streamable]),
  ...cases('stateful', [...http, ...streamable, ...stateful]),
  ...cases('ws', ws),
]

// --- A proper client, before and after. ---

async function opened(transport: Served, port: number): Promise<Target> {
  if (transport === 'sse') {
    const stream = await openStream(port)
    return { port, path: stream.endpoint ?? '/message', headers: {}, stream }
  }
  if (transport !== 'stateful') return { port, path: '/mcp', headers: {} }
  const answer = await new Promise<string>((done, fail) => {
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: initializeBody(),
    }).then(async (response) => {
      await response.text()
      done(response.headers.get('mcp-session-id') ?? 'none')
    }, fail)
  })
  return { port, path: '/mcp', headers: { 'Mcp-Session-Id': answer } }
}

/** Whether a client that behaves is served: what it gets if not. */
async function serves(transport: Served, port: number): Promise<unknown> {
  if (transport === 'ws') {
    const answer = await send(port, [upgrade(port), 100], { wait: 1500 })
    return JSON.stringify(answer).includes('101 Switching') ? SERVING : answer
  }
  const target = await opened(transport, port)
  const answer = await sent(target, callBody('after'))
  if (target.stream) {
    const came = await target.stream.until(() =>
      target.stream!.messages().some((message) => message.id === 'after'),
    )
    target.stream.leave()
    return came ? SERVING : answer
  }
  return JSON.stringify(answer).includes('setup-peer') ||
    JSON.stringify(answer).includes('cwd')
    ? SERVING
    : answer
}

export async function observeRude(
  t: TestContext,
  entry: string,
  { transport, run, session }: Rude,
) {
  const server = countedServer()
  const port = await unusedPort()
  const gateway = launchGateway(
    t,
    [
      '--stdio',
      server.command,
      '--port',
      String(port),
      '--logLevel',
      'none',
      ...FLAGS[transport],
    ],
    undefined,
    [],
    entry,
  )
  try {
    await listening(port, '127.0.0.1')
    const target =
      session === false
        ? { port, path: '/mcp', headers: {} }
        : await opened(transport, port)
    const answered = await run(target)
    // Long enough for what it set off to happen.
    await delay(requestTimeout(300))
    target.stream?.leave()
    const { exitCode, signalCode } = gateway.child
    const exited = exitCode !== null || signalCode !== null
    // What it left running, before anyone else comes.
    const left = exited ? 'none' : await server.left()
    return comparable(
      {
        answered,
        gateway: exited
          ? `exited (${exitCode ?? signalCode})`
          : await serves(transport, port).catch(
              (error) => `serves nobody: ${error.message}`,
            ),
        'servers left': left,
      },
      { [String(port)]: '<port>' },
    ) as { answered: unknown; gateway: string; 'servers left': unknown }
  } finally {
    await gateway.dispose()
  }
}

// --- The same, through a bridge: stdin lines to a remote server. ---

export interface RudeLines {
  name: string
  remote: 'sse' | 'stateless' | 'stateful'
  /** Lines, waits in ms, and bytes with no line end. */
  input: (string | number | { half: string })[]
  /** Closes stdin at the end, as a client that leaves does. */
  leaves?: true
}

const initialized = '{"jsonrpc":"2.0","method":"notifications/initialized"}'
/** Until every request so far has its answer: how long depends on the machine. */
const ANSWERED = 'answered'
const LINES: Omit<RudeLines, 'remote'>[] = [
  {
    name: 'asks server/discover first, as Claude Code does, then initializes',
    input: [
      '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{}}',
      ANSWERED,
      initializeBody(2),
      ANSWERED,
      initialized,
      callBody(3),
    ],
  },
  { name: 'calls before it initializes', input: [callBody(1)] },
  {
    name: 'initializes twice',
    input: [initializeBody(1), ANSWERED, initializeBody(2)],
  },
  {
    name: 'sends lines that are not messages',
    input: ['', 'hello', 'null', '42', '[]', '{}', initializeBody(1)],
  },
  {
    name: 'leaves in the middle of a line',
    input: [initializeBody(1), ANSWERED, { half: callBody(2).slice(0, 30) }],
    leaves: true,
  },
  {
    name: 'leaves while its call is running',
    input: [initializeBody(1), ANSWERED, initialized, callBody(2, 1500), 200],
    leaves: true,
  },
  {
    name: 'leaves before it is answered',
    input: [initializeBody(1)],
    leaves: true,
  },
]

export const rudeLines = (): RudeLines[] =>
  (['sse', 'stateless', 'stateful'] as const).flatMap((remote) =>
    LINES.map((each) => ({
      ...each,
      remote,
      name: `bridge to ${remote}: a client that ${each.name}`,
    })),
  )

export async function observeLines(
  t: TestContext,
  entry: string,
  release: string,
  { remote, input, leaves }: RudeLines,
) {
  const server = countedServer()
  const port = await unusedPort()
  const served = launchGateway(
    t,
    [
      '--stdio',
      server.command,
      '--port',
      String(port),
      '--logLevel',
      'none',
      ...FLAGS[remote],
    ],
    undefined,
    [],
    release,
  )
  await listening(port, '127.0.0.1')
  const child = spawn(
    process.execPath,
    [
      entry,
      ...(remote === 'sse'
        ? ['--sse', `http://127.0.0.1:${port}/sse`]
        : ['--streamableHttp', `http://127.0.0.1:${port}/mcp`]),
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  )
  let out = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk))
  child.stdin.on('error', () => {})
  const exited = new Promise<string>((done) =>
    child.once('exit', (code, signal) => done(`exited (${code ?? signal})`)),
  )
  const asked: string[] = []
  const answers = () =>
    out
      .split('\n')
      .slice(0, -1)
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return line
        }
      })
  const answered = async (within: number) => {
    const all = () =>
      asked.every((id) => answers().some((each) => String(each?.id) === id))
    const deadline = Date.now() + requestTimeout(within)
    while (!all() && Date.now() < deadline) await delay(25)
  }
  try {
    // Until it reads: it connects to the remote server first.
    await delay(requestTimeout(1200))
    for (const part of input)
      if (part === ANSWERED) await answered(10000)
      else if (typeof part === 'number') await delay(requestTimeout(part))
      else if (typeof part === 'string') {
        const id = /"id":(\d+)/.exec(part)?.[1]
        if (id) asked.push(id)
        child.stdin.write(part + '\n')
      } else child.stdin.write(part.half)
    if (leaves) child.stdin.end()
    await answered(leaves ? 1500 : 4000)
    const ended = await Promise.race([
      exited,
      delay(requestTimeout(leaves ? 6000 : 300)).then(() => 'still running'),
    ])
    return comparable(
      {
        answers: Object.fromEntries(
          asked.map((id) => [
            `to ${id}`,
            answers().find((each) => String(each?.id) === id) ?? NO_ANSWER,
          ]),
        ),
        'other lines': answers().filter(
          (each) => !asked.includes(String(each?.id)),
        ),
        bridge: ended,
      },
      { [String(port)]: '<port>' },
    )
  } finally {
    child.kill('SIGKILL')
    await exited
    await served.dispose()
  }
}
