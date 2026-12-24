import { spawn } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { WebSocketClientTransport } from '@modelcontextprotocol/sdk/client/websocket.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { launchGateway, listening, unusedPort } from './gateway-process.js'
import { requestTimeout } from './slow-host.js'
import {
  JSON_HEADERS,
  comparable,
  countedServer,
  initializeBody,
  request,
  send,
} from './side-by-side.js'

/**
 * The command lines people run, from `tests/realSetups.json`: every
 * combination of options found in 240 public projects on GitHub on
 * 2026-12-25, with how many use it, each run as they run it and used by a
 * client. Most follow no version, so what a release changes reaches them at
 * their next start.
 */
export interface Setup {
  name: string
  flags: string[]
  outputTransport: string | null
  /** Where in the list, which picks among the values people give. */
  index: number
}

const listed: {
  projects: number
  outputTransport: string | null
  flags: string[]
}[] = JSON.parse(readFileSync('tests/realSetups.json', 'utf8'))

export const setups = (): Setup[] =>
  listed.map(({ projects, outputTransport, flags }, index) => ({
    name: [
      ...flags.map((flag) => `--${flag}`),
      ...(outputTransport ? [`--outputTransport ${outputTransport}`] : []),
      `(${projects} project${projects === 1 ? '' : 's'})`,
    ].join(' '),
    flags,
    outputTransport,
    index,
  }))

// How people write the server's command in --stdio: as it is, after a `cd`,
// with a variable set or read by the shell, wrapped, or redirected.
const COMMANDS: ((command: string, dir: string) => string)[] = [
  (command) => command,
  (command, dir) => `cd ${JSON.stringify(dir)} && ${command}`,
  (command) => `GREETING=hello ${command} --flag 'two words'`,
  (command) => `env GREETING=hello ${command}`,
  (command) => `exec ${command} "$SETUP_VALUE" "\${UNSET:-default}"`,
  (command) => `${command} 2>/dev/null`,
]

interface Ports {
  port: number
  dir: string
}

/** The arguments of a setup, with the values people give. */
function argsOf(
  { flags, outputTransport, index }: Setup,
  { port, dir }: Ports,
  command: string,
  remote: string,
) {
  // Every other one uses paths of its own, the rest the defaults spelled out.
  const own = index % 2 === 1
  const local = flags.includes('stdio') || flags.includes('config')
  const values: Record<string, string[]> = {
    stdio: ['--stdio', COMMANDS[index % COMMANDS.length](command, dir)],
    sse: ['--sse', `${remote}/sse`],
    streamableHttp: ['--streamableHttp', `${remote}/mcp`],
    config: ['--config', join(dir, 'servers.json')],
    header: local
      ? ['--header', 'X-Accel-Buffering: no', '--header', 'X-Team: core']
      : ['--header', 'authorization:Bearer example', '--header', 'X-Key: k'],
    oauth2Bearer: ['--oauth2Bearer', 'example'],
    host: ['--host', index % 4 === 1 ? '127.0.0.1' : '0.0.0.0'],
    cors: ['--cors'],
    healthEndpoint: ['--healthEndpoint', '/healthz'],
    healthCheck: ['--healthCheck', 'server'],
    ssePath: ['--ssePath', own ? '/my/sse' : '/sse'],
    messagePath: ['--messagePath', own ? '/my/message' : '/message'],
    streamableHttpPath: ['--streamableHttpPath', own ? '/my/mcp' : '/mcp'],
    baseUrl: ['--baseUrl', `http://127.0.0.1:${port}`],
    stateful: ['--stateful'],
    sessionTimeout: ['--sessionTimeout', '600000'],
    apiKeyFile: ['--apiKeyFile', join(dir, 'gateway.key')],
    apiKey: ['--apiKey', 'example-key'],
  }
  const order = ['stdio', 'sse', 'streamableHttp', 'config']
  const named = (flag: string) => {
    if (!(flag in values)) throw Error(`No value for --${flag}`)
    return values[flag]
  }
  const log = [[], ['--logLevel', 'info'], ['--logLevel', 'none'], []][
    index % 4
  ]
  return [
    ...order.filter((flag) => flags.includes(flag)).flatMap(named),
    ...(port ? ['--port', String(port)] : []),
    ...(outputTransport ? ['--outputTransport', outputTransport] : []),
    ...flags.filter((flag) => !order.includes(flag)).flatMap(named),
    ...log,
  ]
}

const pathOf = (args: string[], flag: string, otherwise: string) =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : otherwise

// --- What a client gets. ---

const failure = (error: unknown) =>
  error instanceof McpError
    ? { code: error.code, message: error.message }
    : { error: String((error as Error)?.message ?? error) }

async function session(transport: Transport) {
  const client = new Client({ name: 'real-setup', version: '1' })
  const timeout = { timeout: requestTimeout(10000) }
  const seen: Record<string, unknown> = {}
  const step = async (name: string, run: () => Promise<unknown>) => {
    seen[name] = await run().catch(failure)
  }
  await step('connect', async () => {
    await client.connect(transport, timeout)
    return {
      server: client.getServerVersion(),
      capabilities: client.getServerCapabilities(),
      instructions: client.getInstructions(),
    }
  })
  await step('tools', () => client.listTools(undefined, timeout))
  for (const name of ['echo', 'fail', 'no_such_tool'])
    await step(`call ${name}`, () =>
      client.callTool({ name, arguments: {} }, undefined, timeout),
    )
  await step('ping', () => client.ping(timeout))
  await step('close', () => client.close())
  return seen
}

/** Resolves once `read` has said nothing new for a moment. */
async function quiet(read: () => string) {
  for (let before = -1; before !== read().length;) {
    before = read().length
    await delay(requestTimeout(300))
  }
}

// Not a stack trace's lines: they name each version's own files.
const lines = (text: string) =>
  text.split('\n').filter((line) => line.trim() && !/^\s+at /.test(line))

// What a refusal says: not the option list yargs prints before it, which
// grows with every flag, nor a stack trace's files.
const refusal = (text: string) =>
  lines(text).filter((line) => !/^\s/.test(line) && line !== 'Options:')

/** A remote server for a bridge, which notes what each request carried. */
async function recordedRemote(t: TestContext, release: string, index: number) {
  const server = countedServer()
  const behind = await unusedPort()
  const sse = index % 3 === 0
  const gateway = (args: string[]) =>
    launchGateway(
      t,
      ['--stdio', server.command, '--logLevel', 'none', ...args],
      undefined,
      [],
      release,
    )
  // The same released gateway for both sides: only the bridge differs.
  const http = await unusedPort()
  const served = [
    gateway(['--port', String(behind)]),
    gateway([
      '--port',
      String(http),
      '--outputTransport',
      'streamableHttp',
      ...(sse ? [] : ['--stateful']),
    ]),
  ]
  await Promise.all([listening(behind), listening(http)])
  const requests = new Set<string>()
  const front = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      let method: unknown
      try {
        method = JSON.parse(body.toString()).method
      } catch {
        // No message: a GET or a DELETE.
      }
      const carried = Object.entries(req.headers)
        .filter(([name]) => !['host', 'content-length'].includes(name))
        .map(([name, value]) => `${name}: ${value}`)
        .sort()
      requests.add(
        `${req.method} ${req.url!.split('?')[0]} ${method ?? ''} [${carried.join('; ')}]`,
      )
      const onward = httpRequest(
        {
          port: /^\/(sse|message)/.test(req.url!) ? behind : http,
          host: '127.0.0.1',
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (answer) => {
          res.writeHead(answer.statusCode!, answer.headers)
          answer.pipe(res)
          answer.on('error', () => res.destroy())
        },
      )
      onward.on('error', () => res.destroy())
      res.on('close', () => onward.destroy())
      onward.end(body)
    })
  })
  const port = await unusedPort()
  await new Promise<void>((done) => front.listen(port, '127.0.0.1', done))
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    names: { [server.file]: '<pids>', [server.dir]: '<dir>' },
    requests: () => [...requests].sort(),
    async close() {
      front.closeAllConnections()
      await new Promise((done) => front.close(done))
      await Promise.all(served.map((each) => each.dispose()))
    },
  }
}

const env = { SETUP_VALUE: 'from the environment' }

async function bridge(
  t: TestContext,
  entry: string,
  release: string,
  setup: Setup,
) {
  const remote = await recordedRemote(t, release, setup.index)
  try {
    const args = argsOf(setup, { port: 0, dir: '' }, '', remote.url)
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry, ...args],
      stderr: 'pipe',
    })
    let log = ''
    transport.stderr!.on('data', (chunk) => (log += chunk))
    const seen = await session(transport)
    await quiet(() => log)
    return comparable(
      {
        session: seen,
        // Its lines, each once: when they come is a matter of milliseconds.
        log: [...new Set(lines(log))].sort(),
        'the remote server got': remote.requests(),
      },
      {
        ...remote.names,
        [String(remote.port)]: '<port>',
        [entry]: '<supergateway>',
      },
    )
  } finally {
    await remote.close()
  }
}

/** One setup run with the build at `entry`, and all there is to see. */
export async function observeSetup(
  t: TestContext,
  entry: string,
  release: string,
  setup: Setup,
  /** Left out of the command line: the port a gateway takes with none. */
  port?: number,
): Promise<unknown> {
  const { flags, outputTransport } = setup
  const remote = !flags.includes('stdio') && !flags.includes('config')
  if (remote && (outputTransport ?? 'stdio') === 'stdio')
    return bridge(t, entry, release, setup)

  // A remote server served on a port here.
  const upstream = remote
    ? await recordedRemote(t, release, setup.index)
    : undefined
  const server = countedServer()
  const chosen = port ?? (await unusedPort())
  writeFileSync(join(server.dir, 'gateway.key'), 'example-key\n')
  if (flags.includes('config'))
    writeFileSync(
      join(server.dir, 'servers.json'),
      JSON.stringify({
        mcpServers: {
          files: {
            command: process.execPath,
            args: [server.peerFile, server.file, '--root', '/data'],
            env: { GREETING: 'hello' },
          },
          web: { stdio: server.command, outputTransport: 'streamableHttp' },
        },
      }),
    )
  const args = argsOf(
    setup,
    { port: chosen, dir: server.dir },
    server.command,
    upstream?.url ?? '',
  )
  const names = {
    ...(upstream && {
      ...upstream.names,
      [String(upstream.port)]: '<remote port>',
    }),
    [server.file]: '<pids>',
    [server.dir]: '<dir>',
    [basename(server.dir)]: '<dir name>',
    [server.peerFile]: '<server>',
    [process.execPath]: '<node>',
    [String(chosen)]: '<port>',
    [entry]: '<supergateway>',
  }
  const given =
    port === undefined ? args : args.filter((_, i) => !isPort(args, i))
  const gateway = launchGateway(t, given, env, [], entry)
  const log = () => gateway.output() + gateway.errors()
  try {
    // Not its ready line, which `--logLevel none` leaves out.
    const started = await Promise.race([
      listening(chosen, '127.0.0.1').then(() => undefined),
      gateway.exited,
    ])
    if (started)
      return comparable({ refused: started.code, said: refusal(log()) }, names)
    await quiet(log)
    const seen: Record<string, unknown> = {
      'startup, stdout': lines(gateway.output()),
      'startup, stderr': lines(gateway.errors()),
    }
    const base = `http://127.0.0.1:${chosen}`
    const keyed =
      flags.includes('apiKeyFile') || flags.includes('apiKey')
        ? { Authorization: 'Bearer example-key' }
        : undefined
    const init = keyed && { requestInit: { headers: keyed } }
    const sse = pathOf(args, '--ssePath', '/sse')
    const http = pathOf(args, '--streamableHttpPath', '/mcp')
    const raw = (method: string, path: string, body?: string) =>
      send(chosen, [
        request(method, path, {
          port: chosen,
          headers: { ...(body && JSON_HEADERS), ...keyed },
          body,
        }),
      ])

    if (flags.includes('healthEndpoint'))
      seen.health = await raw('GET', '/healthz')
    seen['GET /'] = await raw('GET', '/')
    const streamable = (path: string) => async () => {
      seen[`POST ${path}`] = await raw('POST', path, initializeBody())
      seen[`session at ${path}`] = await session(
        new StreamableHTTPClientTransport(new URL(base + path), init),
      )
    }
    const events = (path: string) => async () => {
      seen[`session at ${path}`] = await session(
        new SSEClientTransport(new URL(base + path), init),
      )
    }
    const uses = flags.includes('config')
      ? [events('/files/sse'), streamable('/web/mcp')]
      : outputTransport === 'streamableHttp'
        ? [streamable(http)]
        : outputTransport === 'ws'
          ? [
              async () => {
                seen['session over WebSocket'] = await session(
                  new WebSocketClientTransport(
                    new URL(
                      base.replace('http', 'ws') +
                        pathOf(args, '--messagePath', '/message'),
                    ),
                  ),
                )
              },
            ]
          : [events(sse)]
    for (const use of uses) await use()
    if (upstream) seen['the remote server got'] = upstream.requests()
    seen['servers left once the clients are gone'] = await server.left()
    // Its last lines about them are out before it is told to stop.
    await quiet(log)
    const before = [gateway.output().length, gateway.errors().length]
    gateway.interrupt('SIGTERM')
    const { code, signal } = await gateway.exited
    seen.SIGTERM = {
      code,
      signal,
      stdout: lines(gateway.output().slice(before[0])),
      stderr: lines(gateway.errors().slice(before[1])),
      'servers left': await server.left(),
    }
    return comparable(seen, names)
  } finally {
    await gateway.dispose()
    await upstream?.close()
  }
}

const isPort = (args: string[], i: number) =>
  args[i] === '--port' || args[i - 1] === '--port'

/** What the command line answers, for the ones that start nothing. */
export const said = (entry: string, args: string[]) =>
  new Promise<unknown>((done) => {
    const child = spawn(process.execPath, [entry, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const timer = setTimeout(() => child.kill('SIGKILL'), requestTimeout(10000))
    child.on('close', (code) => {
      clearTimeout(timer)
      done(comparable({ code, stdout, stderr }, { [entry]: '<supergateway>' }))
    })
  })
