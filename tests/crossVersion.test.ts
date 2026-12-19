import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { WebSocketClientTransport } from '@modelcontextprotocol/sdk/client/websocket.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  CreateMessageRequestSchema,
  ElicitRequestSchema,
  ListRootsRequestSchema,
  LoggingMessageNotificationSchema,
  McpError,
  ResultSchema,
} from '@modelcontextprotocol/sdk/types.js'
import {
  gatewayTimeout,
  launchGateway,
  requestTimeout,
  unusedPort,
} from './helpers/gateway-process.js'
import { forgetGateway } from './helpers/leak-check.js'
import { intended } from './crossVersion.intended.js'

/**
 * Released versions run beside this build, and what a client sees is compared.
 *
 * The same client does the same things against a released gateway and against
 * this one: a whole MCP session over each transport, the HTTP answers a client
 * or a proxy can meet, the command line's refusals, and the startup log. Then
 * the two are chained, an old bridge in front of a new gateway and a new
 * bridge in front of an old one, as happens when one side is upgraded first.
 *
 * Everything observed must be equal. What is meant to differ is written down
 * in `crossVersion.intended.ts`, both sides and the reason, and is checked
 * too: a difference that is not listed fails, and so does a listed one that
 * is no longer there.
 *
 * Releases before the oldest of those are checked another way, marked
 * `"works with": true` in crossVersion.baselines.json. Since them, the changes
 * a client sees are written down release by release, so comparing their own
 * answers with this build's would only list those again. What can still
 * change is how this build works with one of them, as the bridge in front of
 * it or the gateway behind it, when one side is upgraded first. That is
 * compared with what the latest release does in the same place: it must be
 * the same, or listed under that release.
 *
 * The released versions come from npm, so this runs only where
 * SUPERGATEWAY_BASELINES names the directory `scripts/install-baselines.mjs`
 * filled: `npm run test:versions`, and the "Side by side" jobs in CI.
 * SUPERGATEWAY_RELEASE runs only the one release it names.
 */

const baselineDir = process.env.SUPERGATEWAY_BASELINES
const candidate = resolve(
  process.env.SUPERGATEWAY_TEST_ENTRY ?? 'dist/index.js',
)
const baselines: Record<
  string,
  { 'works with'?: boolean; transports?: TransportName[] }
> = JSON.parse(readFileSync('tests/crossVersion.baselines.json', 'utf8'))
const chosen = (version: string) =>
  !process.env.SUPERGATEWAY_RELEASE ||
  process.env.SUPERGATEWAY_RELEASE === version
const compared = Object.keys(baselines).filter(
  (version) => !baselines[version]['works with'],
)
const versions = compared.filter(chosen)
const older = Object.keys(baselines).filter(
  (version) => baselines[version]['works with'] && chosen(version),
)
// The file lists releases oldest first.
const latest = compared.at(-1)!
const entryOf = (version: string) =>
  resolve(baselineDir!, version, 'node_modules/supergateway/dist/index.js')

const peer = `${JSON.stringify(process.execPath)} ${JSON.stringify(resolve('tests/helpers/conformance-peer.mjs'))}`
const options = { timeout: gatewayTimeout(240000) }

type Observed = Record<string, unknown>

// --- What is observed is made comparable: nothing that names a run. ---

// A port is a whole number on its own: not part of a longer one, and not a
// negative JSON-RPC error code. Ports are drawn from 20000-32768, which holds
// -32600 to -32603; a run on port 32600 once turned 4.1.0's
// `"code":-32600` into `-<port0>` and failed the comparison.
const scrub = (text: string, ports: number[]) =>
  ports
    .reduce(
      (all, port, i) =>
        all.replace(new RegExp(`(?<![-\\d])${port}(?!\\d)`, 'g'), `<port${i}>`),
      text,
    )
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      '<uuid>',
    )
    .replace(/\b\d+\.\d+\.\d+(-rc\.\d+)?\b/g, '<version>')
    .replace(/\bpid[= ]\d+/gi, 'pid=<pid>')

const comparable = (value: unknown, ports: number[]): unknown =>
  JSON.parse(scrub(JSON.stringify(value ?? null), ports))

const failure = (error: unknown) =>
  error instanceof McpError
    ? {
        error: {
          code: error.code,
          message: error.message,
          ...(error.data === undefined ? {} : { data: error.data }),
        },
      }
    : { error: String((error as Error)?.message ?? error) }

// --- Launching a version. ---

const TRANSPORTS = {
  sse: ['--outputTransport', 'sse'],
  ws: ['--outputTransport', 'ws'],
  stateless: ['--outputTransport', 'streamableHttp'],
  stateful: ['--outputTransport', 'streamableHttp', '--stateful'],
} as const
type TransportName = keyof typeof TRANSPORTS

async function gateway(
  t: TestContext,
  entry: string,
  transport: TransportName,
  extra: string[] = [],
  server = peer,
) {
  const port = await unusedPort()
  const process_ = launchGateway(
    t,
    [
      '--stdio',
      server,
      '--port',
      String(port),
      ...TRANSPORTS[transport],
      ...extra,
    ],
    undefined,
    [],
    entry,
  )
  await process_.ready()
  return { port, process: process_, base: `http://127.0.0.1:${port}` }
}

const clientTransport = (transport: TransportName, base: string): Transport =>
  transport === 'sse'
    ? new SSEClientTransport(new URL(`${base}/sse`))
    : transport === 'ws'
      ? new WebSocketClientTransport(
          new URL(`${base.replace('http', 'ws')}/message`),
        )
      : new StreamableHTTPClientTransport(new URL(`${base}/mcp`))

// --- A whole MCP session, and everything the client got back. ---

async function session(
  t: TestContext,
  transport: Transport,
  ports: number[],
): Promise<Observed> {
  const seen: Observed = {}
  const logs: unknown[] = []
  const client = new Client(
    { name: 'cross-version', version: '1' },
    { capabilities: { sampling: {}, elicitation: {}, roots: {} } },
  )
  client.setRequestHandler(CreateMessageRequestSchema, async (request) => ({
    role: 'assistant',
    model: 'fixture',
    content: {
      type: 'text',
      text: `sampled ${request.params.messages.length} message(s)`,
    },
  }))
  client.setRequestHandler(ElicitRequestSchema, async () => ({
    action: 'accept',
    content: { username: 'ada', email: 'ada@example.com' },
  }))
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: [{ uri: 'file:///scratch', name: 'scratch' }],
  }))
  client.setNotificationHandler(LoggingMessageNotificationSchema, (n) => {
    logs.push(n.params)
  })
  t.after(() => client.close().catch(() => {}))

  const timeout = { timeout: requestTimeout(15000) }
  const step = async (name: string, run: () => Promise<unknown>) => {
    seen[name] = comparable(await run().catch(failure), ports)
  }
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }, undefined, timeout)

  await step('connect', async () => {
    await client.connect(transport, timeout)
    return {
      server: client.getServerVersion(),
      capabilities: client.getServerCapabilities(),
      instructions: client.getInstructions() ?? null,
    }
  })
  await step('ping', () => client.ping(timeout))
  await step('tools/list', () => client.listTools(undefined, timeout))
  await step('prompts/list', () => client.listPrompts(undefined, timeout))
  await step('resources/list', () => client.listResources(undefined, timeout))
  await step('resources/templates/list', () =>
    client.listResourceTemplates(undefined, timeout),
  )
  for (const tool of [
    'test_simple_text',
    'test_image_content',
    'test_audio_content',
    'test_embedded_resource',
    'test_multiple_content_types',
    'test_error_handling',
  ])
    await step(`call ${tool}`, () => call(tool))
  await step('call with logging', async () => ({
    result: await call('test_tool_with_logging'),
    logs: logs.splice(0),
  }))
  await step('call with progress', async () => {
    const progress: unknown[] = []
    const result = await client.callTool(
      { name: 'test_tool_with_progress', arguments: {} },
      undefined,
      { ...timeout, onprogress: (update) => progress.push(update) },
    )
    return { result, progress }
  })
  await step('call that samples the client', () =>
    call('test_sampling', { prompt: 'hello' }),
  )
  await step('call that asks the user', () =>
    call('test_elicitation', { message: 'who are you?' }),
  )
  await step('call an unknown tool', () => call('no_such_tool'))
  await step('prompts/get', () =>
    client.getPrompt({ name: 'test_simple_prompt' }, timeout),
  )
  await step('prompts/get with arguments', () =>
    client.getPrompt(
      {
        name: 'test_prompt_with_arguments',
        arguments: { arg1: 'a', arg2: 'b' },
      },
      timeout,
    ),
  )
  await step('prompts/get unknown', () =>
    client.getPrompt({ name: 'no_such_prompt' }, timeout),
  )
  for (const uri of [
    'test://static-text',
    'test://static-binary',
    'test://template/7/data',
    'test://no-such-resource',
  ])
    await step(`resources/read ${uri}`, () =>
      client.readResource({ uri }, timeout),
    )
  await step('resources/subscribe', () =>
    client.subscribeResource({ uri: 'test://watched-resource' }, timeout),
  )
  await step('completion/complete', () =>
    client.complete(
      {
        ref: { type: 'ref/prompt', name: 'test_prompt_with_arguments' },
        argument: { name: 'arg1', value: 'pa' },
      },
      timeout,
    ),
  )
  await step('logging/setLevel', () => client.setLoggingLevel('debug', timeout))
  await step('an unknown method', () =>
    client.request({ method: 'no/such/method' }, ResultSchema, timeout),
  )
  await step('close', () => client.close())
  return seen
}

// --- The HTTP answers a client or a proxy can meet, without an SDK. ---

async function http(
  base: string,
  ports: number[],
  path: string,
  init: RequestInit & { read?: 'first-event' } = {},
) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), requestTimeout(8000))
  try {
    const response = await fetch(`${base}${path}`, {
      ...init,
      signal: controller.signal,
    })
    const headers = Object.fromEntries(
      [
        'content-type',
        'cache-control',
        'allow',
        'access-control-allow-origin',
        'access-control-allow-headers',
        'access-control-expose-headers',
        'x-team',
        'www-authenticate',
      ]
        .map((name) => [name, response.headers.get(name)])
        .filter(([, value]) => value !== null),
    )
    const session = response.headers.get('mcp-session-id')
    let body: string
    if (init.read === 'first-event') {
      // An event stream never ends: its first event is what there is to read.
      const reader = response.body!.getReader()
      let text = ''
      while (!text.includes('\n\n')) {
        const { value, done } = await reader.read()
        if (done) break
        text += Buffer.from(value).toString('utf8')
      }
      body = text.slice(0, text.indexOf('\n\n'))
    } else body = await response.text()
    controller.abort()
    return {
      session,
      seen: comparable(
        {
          status: response.status,
          headers,
          sessionHeader: session === null ? 'absent' : 'present',
          body,
        },
        ports,
      ),
    }
  } catch (error) {
    return { session: null, seen: { failed: String((error as Error).message) } }
  } finally {
    clearTimeout(timer)
  }
}

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...headers,
  },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})
const initializeRequest = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'raw', version: '1' },
  },
}
const listRequest = { jsonrpc: '2.0', id: 2, method: 'tools/list' }
const SHARED = [
  '--healthEndpoint',
  '/healthz',
  '--cors',
  '--header',
  'x-team: core',
]

async function httpAnswers(t: TestContext, entry: string): Promise<Observed> {
  const seen: Observed = {}

  const sse = await gateway(t, entry, 'sse', SHARED)
  const ask = async (
    name: string,
    base: { base: string; port: number },
    path: string,
    init?: Parameters<typeof http>[3],
  ) => {
    const answer = await http(base.base, [base.port], path, init)
    seen[name] = answer.seen
    return answer
  }
  await ask('sse: health', sse, '/healthz')
  await ask('sse: preflight', sse, '/message', {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    },
  })
  await ask('sse: the event stream opens', sse, '/sse', { read: 'first-event' })
  await ask(
    'sse: a message with no session',
    sse,
    '/message',
    json(listRequest),
  )
  await ask(
    'sse: a message for an unknown session',
    sse,
    '/message?sessionId=00000000-0000-4000-8000-000000000000',
    json(listRequest),
  )
  await ask('sse: an unknown path', sse, '/nowhere')
  await ask('sse: POST to the stream path', sse, '/sse', json(listRequest))

  const stateless = await gateway(t, entry, 'stateless', SHARED)
  const mcp = (
    name: string,
    target: { base: string; port: number },
    init?: Parameters<typeof http>[3],
  ) => ask(name, target, '/mcp', init)
  await ask('stateless: health', stateless, '/healthz')
  await mcp('stateless: initialize', stateless, json(initializeRequest))
  await mcp(
    'stateless: a request with no initialize',
    stateless,
    json(listRequest),
  )
  await mcp(
    'stateless: a notification',
    stateless,
    json({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  )
  await mcp(
    'stateless: a batch',
    stateless,
    json([listRequest, { jsonrpc: '2.0', id: 3, method: 'ping' }]),
  )
  await mcp('stateless: not JSON', stateless, json('{"jsonrpc": '))
  await mcp('stateless: not a JSON-RPC message', stateless, json({ hello: 1 }))
  await mcp(
    'stateless: an unknown method',
    stateless,
    json({ jsonrpc: '2.0', id: 4, method: 'no/such/method' }),
  )
  await mcp(
    'stateless: an unsupported protocol version header',
    stateless,
    json(listRequest, { 'mcp-protocol-version': '1999-01-01' }),
  )
  await mcp('stateless: the wrong content type', stateless, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', accept: 'application/json' },
    body: JSON.stringify(listRequest),
  })
  await mcp('stateless: Accept without event-stream', stateless, {
    ...json(listRequest),
    headers: { 'content-type': 'application/json', accept: 'application/json' },
  })
  await mcp('stateless: GET', stateless, {
    headers: { accept: 'text/event-stream' },
  })
  await mcp('stateless: DELETE', stateless, { method: 'DELETE' })
  await mcp('stateless: preflight', stateless, {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, mcp-session-id',
    },
  })

  const stateful = await gateway(t, entry, 'stateful', SHARED)
  await mcp('stateful: a request with no session', stateful, json(listRequest))
  await mcp(
    'stateful: a request for an unknown session',
    stateful,
    json(listRequest, {
      'mcp-session-id': '00000000-0000-4000-8000-000000000000',
    }),
  )
  await mcp('stateful: GET with no session', stateful, {
    headers: { accept: 'text/event-stream' },
  })
  const opened = await mcp(
    'stateful: initialize',
    stateful,
    json(initializeRequest),
  )
  const held = { 'mcp-session-id': opened.session ?? 'none' }
  await mcp(
    'stateful: initialized',
    stateful,
    json({ jsonrpc: '2.0', method: 'notifications/initialized' }, held),
  )
  await mcp(
    'stateful: a request in the session',
    stateful,
    json(listRequest, held),
  )
  await mcp(
    'stateful: initialize again in the session',
    stateful,
    json(initializeRequest, held),
  )
  await mcp('stateful: DELETE the session', stateful, {
    method: 'DELETE',
    headers: held,
  })
  await mcp(
    'stateful: a request after DELETE',
    stateful,
    json(listRequest, held),
  )
  return seen
}

// --- The command line: what it refuses, what it logs, how it stops. ---

function run(entry: string, args: string[]) {
  return new Promise<{ code: number | null; output: string }>((done) => {
    const child = spawn(process.execPath, [entry, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    const timer = setTimeout(() => child.kill('SIGKILL'), requestTimeout(10000))
    child.on('close', (code) => {
      clearTimeout(timer)
      done({ code, output })
    })
  })
}

// What a refusal says, without what differs by nature: the option listing
// yargs prints before its message grows with every new flag, and a stack
// trace names the files of the version it came from.
const said = (output: string) =>
  output
    .split('\n')
    .filter((line) => line.trim() && !/^\s/.test(line) && line !== 'Options:')

// The ready line is not the last line of a startup log: wait until the log
// has said nothing more for a moment.
async function quiet(read: () => string) {
  for (let before = -1; before !== read().length;) {
    before = read().length
    await new Promise((resolve) => setTimeout(resolve, requestTimeout(400)))
  }
}

const flagsOf = (help: string) =>
  [...help.matchAll(/^\s+(--[A-Za-z][\w-]*)/gm)].map((match) => match[1]).sort()

async function commandLine(t: TestContext, entry: string): Promise<Observed> {
  const seen: Observed = {}
  for (const [name, args] of Object.entries({
    'no arguments': [],
    'two inputs': ['--stdio', 'x', '--sse', 'http://127.0.0.1:1/sse'],
    'an output that does not exist': [
      '--stdio',
      'x',
      '--outputTransport',
      'carrier-pigeon',
    ],
    'stdio to stdio': ['--stdio', 'x', '--outputTransport', 'stdio'],
    'a remote URL with credentials': [
      '--sse',
      'http://user:secret@127.0.0.1:1/sse',
    ],
    'a session timeout that is not a number': [
      '--stdio',
      'x',
      '--outputTransport',
      'streamableHttp',
      '--stateful',
      '--sessionTimeout',
      'soon',
    ],
  })) {
    const { code, output } = await run(entry, args)
    seen[`refuses ${name}`] = comparable({ code, said: said(output) }, [])
  }
  seen['flags in --help'] = flagsOf((await run(entry, ['--help'])).output)

  // The whole startup log is compared below. Here, only what is said about
  // an option the gateway does not have.
  const odd = await gateway(t, entry, 'sse', ['--keepAlive', '30'])
  await quiet(() => odd.process.output() + odd.process.errors())
  seen['sse: an option that does not exist, in the log'] = (
    odd.process.output() + odd.process.errors()
  )
    .split('\n')
    .filter((line) => line.includes('keepAlive'))

  const listenerWarnings: Record<string, number> = {}
  const browserWarnings: Record<string, number> = {}
  for (const transport of Object.keys(TRANSPORTS) as TransportName[]) {
    const started = await gateway(t, entry, transport)
    const log = () => started.process.output() + started.process.errors()
    await quiet(log)
    const lines = log().split('\n')
    const startup = lines.filter(
      (line) =>
        !line.startsWith('[supergateway] WARNING: No API key') &&
        !line.startsWith('[supergateway] WARNING: Neither --cors'),
    )
    listenerWarnings[transport] = lines.filter((line) =>
      line.startsWith('[supergateway] WARNING: No API key'),
    ).length
    browserWarnings[transport] = lines.filter((line) =>
      line.startsWith('[supergateway] WARNING: Neither --cors'),
    ).length
    seen[`${transport}: startup log`] = comparable(
      startup.join('\n').replaceAll(peer, '<server>'),
      [started.port],
    )
    const stdoutLength = started.process.output().length
    const stderrLength = started.process.errors().length
    started.process.child.kill('SIGTERM')
    const { code, signal } = await started.process.exited
    const shutdownLog =
      started.process.output().slice(stdoutLength) +
      started.process.errors().slice(stderrLength)
    seen[`${transport}: SIGTERM`] = comparable(
      { code, signal, log: shutdownLog },
      [started.port],
    )
  }
  seen['unauthenticated listener warnings'] = listenerWarnings
  seen['WebSocket warnings for web pages'] = browserWarnings
  return seen
}

// --- Comparing. ---

function compare(
  group: string,
  version: string,
  baseline: Observed,
  current: Observed,
) {
  const listed = intended[version]?.[group] ?? {}
  const unexpected: string[] = []
  for (const key of new Set([
    ...Object.keys(baseline),
    ...Object.keys(current),
  ])) {
    const was = baseline[key]
    const now = current[key]
    const entry = listed[key]
    let equal = true
    try {
      assert.deepStrictEqual(now, was)
    } catch {
      equal = false
    }
    if (equal) {
      if (entry)
        unexpected.push(
          `${key}: listed as an intended difference, but ${version} and this build now agree. Remove it from crossVersion.intended.ts.`,
        )
      continue
    }
    if (!entry) {
      unexpected.push(
        `${key}: differs from ${version}, and is not an intended difference.\n  ${version}: ${JSON.stringify(was)}\n  this build: ${JSON.stringify(now)}`,
      )
      continue
    }
    try {
      assert.deepStrictEqual(was, entry.was)
      assert.deepStrictEqual(now, entry.now)
    } catch {
      unexpected.push(
        `${key}: differs from ${version}, but not as crossVersion.intended.ts says.\n  ${version}: ${JSON.stringify(was)}\n  this build: ${JSON.stringify(now)}`,
      )
    }
  }
  for (const key of Object.keys(listed))
    if (!(key in baseline) && !(key in current))
      unexpected.push(
        `${key}: listed in crossVersion.intended.ts, never observed.`,
      )
  assert.deepEqual(unexpected, [], `${group}, against ${version}`)
}

// --- One version as the bridge in front of another. ---

const BRIDGED = [
  ['sse', '--sse', '/sse'],
  ['stateless', '--streamableHttp', '/mcp'],
  ['stateful', '--streamableHttp', '/mcp'],
] as const

// A whole session, through `bridge` in front of a `served` gateway.
async function chained(
  t: TestContext,
  bridge: string,
  served: string,
  transport: TransportName,
  flag: string,
  path: string,
) {
  const started = await gateway(t, served, transport)
  // An older release's own process count is not this build's to answer
  // for: 3.4.3's stateless gateway keeps a server per request (#108, fixed
  // in 4.0.0), past the budget the harness holds every gateway to.
  if (![candidate, entryOf(latest)].includes(served))
    forgetGateway(started.process.child.pid)
  return session(
    t,
    new StdioClientTransport({
      command: process.execPath,
      args: [bridge, flag, `${started.base}${path}`],
      stderr: 'ignore',
    }),
    [started.port],
  )
}

// What a server's own error code becomes, through `bridge` in front of a
// `served` gateway.
async function applicationError(
  t: TestContext,
  bridge: string,
  served: string,
  transport: TransportName,
  flag: string,
  path: string,
): Promise<Observed> {
  const started = await gateway(
    t,
    served,
    transport,
    [],
    `${JSON.stringify(process.execPath)} ${JSON.stringify(resolve('tests/helpers/app-error-peer.mjs'))}`,
  )
  const client = new Client({ name: 'cross-version', version: '1' })
  t.after(() => client.close().catch(() => {}))
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [bridge, flag, `${started.base}${path}`],
      stderr: 'ignore',
    }),
  )
  return {
    'tools/list': comparable(await client.listTools().catch(failure), [
      started.port,
    ]),
  }
}

// --- The tests. ---

const skip = !baselineDir
  ? 'set SUPERGATEWAY_BASELINES (npm run test:versions)'
  : !existsSync(join(baselineDir))
    ? `${baselineDir} does not exist (node scripts/install-baselines.mjs)`
    : false

for (const version of versions) {
  for (const transport of Object.keys(TRANSPORTS) as TransportName[])
    test(
      `a client's session over ${transport} is what it was in ${version}`,
      { ...options, skip },
      async (t) => {
        const observe = async (entry: string) => {
          const started = await gateway(t, entry, transport)
          return session(t, clientTransport(transport, started.base), [
            started.port,
          ])
        }
        compare(
          `session over ${transport}`,
          version,
          await observe(entryOf(version)),
          await observe(candidate),
        )
      },
    )

  test(
    `HTTP answers are what they were in ${version}`,
    { ...options, skip },
    async (t) => {
      compare(
        'HTTP answers',
        version,
        await httpAnswers(t, entryOf(version)),
        await httpAnswers(t, candidate),
      )
    },
  )

  test(
    `the command line is what it was in ${version}`,
    { ...options, skip },
    async (t) => {
      const was = await commandLine(t, entryOf(version))
      const now = await commandLine(t, candidate)
      // A release may add flags. It may not take one away.
      const gone = (was['flags in --help'] as string[]).filter(
        (flag) => !(now['flags in --help'] as string[]).includes(flag),
      )
      assert.deepEqual(gone, [], `flags of ${version} missing from --help`)
      delete was['flags in --help']
      delete now['flags in --help']
      compare('command line', version, was, now)
    },
  )

  // A server's own error code, through each version's bridge.
  for (const [transport, flag, path] of [
    ['sse', '--sse', '/sse'],
    ['stateful', '--streamableHttp', '/mcp'],
  ] as const)
    test(
      `a server's application error through the ${flag} bridge is what it was in ${version}`,
      { ...options, skip },
      async (t) => {
        compare(
          `application error through ${flag}`,
          version,
          await applicationError(
            t,
            entryOf(version),
            candidate,
            transport,
            flag,
            path,
          ),
          await applicationError(
            t,
            candidate,
            candidate,
            transport,
            flag,
            path,
          ),
        )
      },
    )

  // One side upgraded first: an old bridge in front of this gateway, and
  // this bridge in front of an old gateway. Each must give the client what
  // this build gives it at both ends.
  for (const [transport, flag, path] of BRIDGED)
    test(
      `${version} and this build work as bridge and gateway of each other over ${transport}`,
      { ...options, skip },
      async (t) => {
        const through = (bridge: string, served: string) =>
          chained(t, bridge, served, transport, flag, path)
        const old = entryOf(version)
        const both = await through(candidate, candidate)
        compare(
          `bridge of ${version}, gateway of this build, over ${transport}`,
          version,
          await through(old, candidate),
          both,
        )
        compare(
          `bridge of this build, gateway of ${version}, over ${transport}`,
          version,
          await through(candidate, old),
          both,
        )
      },
    )
}

// Older releases: this build works with each as the latest release does,
// over the transports the release has (`transports` in the baselines file;
// 2.8.3 has no Streamable HTTP).
for (const version of older) {
  const has = BRIDGED.filter(
    ([transport]) => baselines[version].transports?.includes(transport) ?? true,
  )
  for (const [transport, flag, path] of has)
    test(
      `${version} works with this build as with ${latest}, as bridge and gateway over ${transport}`,
      { ...options, skip },
      async (t) => {
        const old = entryOf(version)
        const reference = entryOf(latest)
        compare(
          `bridge of ${version}, gateway of this build, over ${transport}`,
          latest,
          await chained(t, old, reference, transport, flag, path),
          await chained(t, old, candidate, transport, flag, path),
        )
        compare(
          `bridge of this build, gateway of ${version}, over ${transport}`,
          latest,
          await chained(t, reference, old, transport, flag, path),
          await chained(t, candidate, old, transport, flag, path),
        )
      },
    )

  for (const [transport, flag, path] of has.filter(
    ([transport]) => transport !== 'stateless',
  ))
    test(
      `a server's application error through the ${flag} bridge of ${version} is what it is with ${latest}`,
      { ...options, skip },
      async (t) => {
        const old = entryOf(version)
        compare(
          `application error through ${flag} of ${version}`,
          latest,
          await applicationError(
            t,
            old,
            entryOf(latest),
            transport,
            flag,
            path,
          ),
          await applicationError(t, old, candidate, transport, flag, path),
        )
      },
    )
}

// A config file's server processes, as an operator sees them: what starts
// before any client, what is refused, and what is logged while serving.
// Process settings came with 4.5.0, so only it and later releases have them.
if (chosen('4.5.0'))
  test(
    "a config file's server processes are what they were in 4.5.0",
    { ...options, skip },
    async (t) => {
      const { serverProcesses } = await import('./helpers/process-upgrade.js')
      compare(
        'server processes',
        '4.5.0',
        await serverProcesses(t, entryOf('4.5.0')),
        await serverProcesses(t, candidate),
      )
    },
  )

// Config files from every combination that decides how process settings are
// inherited: accepted or refused, what starts before any client, and the
// startup log, on 4.5.0 and on this build.
if (chosen('4.5.0'))
  test(
    'config files of every process-setting combination do what they did in 4.5.0',
    { ...options, skip },
    async (t) => {
      const { configMatrix } = await import('./helpers/config-matrix.js')
      const was = await configMatrix(t, entryOf('4.5.0'))
      const now = await configMatrix(t, candidate)
      // #505's one intended difference, by rule rather than one entry per
      // file: 4.5.0 refused minProcesses set on an unshared server itself,
      // and this build keeps spares for it. Such a file may now start, or
      // stop at the next thing wrong in it. Only that refusal, only for a
      // server's own setting (never a top-level or entry one), and only
      // where it no longer refuses for that reason.
      const spares = Object.keys(was).filter((name) => {
        const before = (was[name] as { refused: string | false }).refused
        const after = (now[name] as { refused: string | false }).refused
        return (
          /minProcesses \d at (holder|other)\b/.test(name) &&
          typeof before === 'string' &&
          /minProcesses: Does not apply here: with "processSharing": "none"/.test(
            before,
          ) &&
          after !== before
        )
      })
      assert.ok(spares.length > 0, 'no file had spares: the rule is unused')
      for (const name of spares) {
        delete was[name]
        delete now[name]
      }
      compare('config matrix', '4.5.0', was, now)
    },
  )

// Freeze the last baseline before the gateway interpreted a client app's
// OAuth settings. Run only in its existing side-by-side job.
if (chosen('4.4.0')) {
  test(
    'legacy CLI 4.4.0: reports for shared OAuth settings',
    { ...options, skip },
    async (t) => {
      const { sharedReports } = await import('./helpers/legacy-cli.js')
      const [was, now] = await sharedReports(t, entryOf('4.4.0'), candidate)
      compare('shared OAuth settings', '4.4.0', was, now)
    },
  )
  for (const [label, check] of [
    ['fixed credentials on the command line', 'fixedFlags'],
    ['working shared configs', 'workingConfigs'],
    ['sign in only after a challenge', 'challenged'],
    ['flag values and config overrides', 'printed'],
  ] as const)
    test('legacy CLI 4.4.0: ' + label, { ...options, skip }, async (t) => {
      const checks = await import('./helpers/legacy-cli.js')
      await checks[check](t, entryOf('4.4.0'), candidate)
    })

  // The same comparison also installs an OAuth-capable writer to check
  // upgrades and rollback.
  const prior = () => entryOf('4.4.0')
  for (const group of [
    'denials',
    'clientRoot',
    'clientEntry',
    'fixedDenials',
    'reconnect',
  ] as const)
    test('CLI upgrade: ' + group, { ...options, skip }, async (t) => {
      const { exercise } = await import('./helpers/upgrade-bridge.js')
      compare(
        group,
        '4.4.0',
        await exercise(t, prior(), group),
        await exercise(t, candidate, group),
      )
    })
  test(
    'CLI upgrade: service login on a single private tool',
    { ...options, skip },
    async (t) => {
      const { exercise } = await import('./helpers/upgrade-bridge.js')
      await exercise(t, candidate, 'service')
    },
  )
  test(
    'CLI upgrade: wrappers and separate output streams',
    { ...options, skip },
    async (t) => {
      const { wrappers } = await import('./helpers/upgrade-cli.js')
      await wrappers(t, prior(), candidate)
    },
  )
  test(
    'CLI upgrade: mixed config, credentials and port zero',
    { ...options, skip },
    async (t) => {
      const { mixed } = await import('./helpers/upgrade-cli.js')
      const [was, now] = await mixed(t, prior(), candidate)
      compare('mixed', '4.4.0', was, now)
    },
  )
  test(
    'CLI upgrade: previously ignored flags',
    { ...options, skip },
    async () => {
      const { newFlags } = await import('./helpers/upgrade-cli.js')
      compare(
        'new flags',
        '4.4.0',
        await newFlags(prior()),
        await newFlags(candidate),
      )
    },
  )
  test(
    'CLI upgrade: stored grant across upgrade and rollback',
    { ...options, skip },
    async (t) => {
      const { storedLogin } = await import('./helpers/upgrade-bridge.js')
      const writer =
        latest === '4.4.0'
          ? JSON.parse(readFileSync('tests/oauthStore.baseline.json', 'utf8'))
              .version
          : latest
      await storedLogin(t, entryOf(writer), candidate)
    },
  )
}
