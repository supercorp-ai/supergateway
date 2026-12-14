import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer, connect } from 'node:net'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createInterface } from 'node:readline'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
// By the package's own name, as a dependent imports it.
import {
  startSupergateway,
  configOf,
  type Supergateway,
  type SupergatewayFlags,
  type Logger,
} from 'supergateway'
import { gatewayTimeout, initialize, rpc } from './helpers/gateway-process.js'
import { readyTimeout, requestTimeout } from './helpers/slow-host.js'
import { declaredFlags, LIBRARY_FLAGS, CLI_ONLY } from '../src/flags.js'

const mock = {
  command: process.execPath,
  args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
}
const mockCommand = `"${process.execPath}" tests/helpers/mock-mcp-server.js stdio`
const identity = {
  command: process.execPath,
  args: ['tests/helpers/lifecycle-identity-peer.mjs'],
}
// Scaled to the host, as the answers awaited inside them are.
const options = { timeout: gatewayTimeout(30000) }
const local = { port: 0, host: '127.0.0.1' }

const recording = () => {
  const lines: string[] = []
  const logger: Logger = {
    info: (...args) => lines.push(args.join(' ')),
    error: (...args) => lines.push(`error: ${args.join(' ')}`),
  }
  return { lines, logger }
}

const started = async (
  t: { after: (fn: () => Promise<void>) => void },
  flags: SupergatewayFlags,
  ...rest: Parameters<typeof startSupergateway> extends [unknown, ...infer R]
    ? R
    : never
) => {
  const gateway = await startSupergateway(flags, ...rest)
  t.after(() => gateway.close())
  return gateway
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('takes exactly the command line flags, by their own names', () => {
  const declared = [...declaredFlags().keys()].filter(
    (name) => !(CLI_ONLY as readonly string[]).includes(name),
  )
  assert.deepEqual([...LIBRARY_FLAGS].sort(), declared.sort())
  // Each with the kind the command line declares it as.
  const kinds = declaredFlags()
  assert.deepEqual(
    ['header', 'port', 'stateful', 'stdio', 'logLevel'].map((name) =>
      kinds.get(name),
    ),
    [
      { kind: 'array', choices: undefined },
      { kind: 'number', choices: undefined },
      { kind: 'boolean', choices: undefined },
      { kind: 'string', choices: undefined },
      { kind: 'string', choices: ['debug', 'info', 'none'] },
    ],
  )
})

test(
  'a command line: one server, at /, its lines unnamed',
  options,
  async (t) => {
    const { lines, logger } = recording()
    const gateway = await started(
      t,
      {
        stdio: mockCommand,
        outputTransport: 'streamableHttp',
        ...local,
        healthEndpoint: '/healthz',
        apiKey: ['key'],
        cors: true,
        stateful: false,
      },
      { logger },
    )
    assert.ok(gateway.port! > 0)
    assert.equal(gateway.host, '127.0.0.1')
    const url = `http://127.0.0.1:${gateway.port}/mcp`
    assert.deepEqual(gateway.servers, [
      { name: 'default', path: '/', outputTransport: 'streamableHttp', url },
    ])
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer key',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(initialize()),
    })
    assert.equal(response.status, 200)
    // cors: true is --cors alone: every origin.
    assert.equal(
      (
        await fetch(url, {
          method: 'OPTIONS',
          headers: {
            origin: 'https://app.example',
            'access-control-request-method': 'POST',
          },
        })
      ).headers.get('access-control-allow-origin'),
      '*',
    )
    assert.equal(
      await (await fetch(`http://127.0.0.1:${gateway.port}/healthz`)).text(),
      'ok',
    )
    for (const line of [
      'Starting...',
      '  - outputTransport: streamableHttp',
      `Listening on port ${gateway.port}`,
      `StreamableHttp endpoint: ${url}`,
    ])
      assert.ok(lines.includes(line), `${line}\n${lines.join('\n')}`)
  },
)

test(
  'a config given inline: every output, on the port the system chose, at the URLs it reports',
  options,
  async (t) => {
    const { lines, logger } = recording()
    const gateway = await started(
      t,
      {
        config: {
          ...local,
          healthEndpoint: '/healthz',
          mcpServers: {
            http: { ...mock, outputTransport: 'streamableHttp' },
            events: { ...mock, outputTransport: 'sse' },
            socket: { ...mock, outputTransport: 'ws', apiKey: 'key' },
          },
        },
      },
      { logger },
    )
    const base = `127.0.0.1:${gateway.port}`
    assert.deepEqual(gateway.servers, [
      {
        name: 'http',
        path: '/http',
        outputTransport: 'streamableHttp',
        url: `http://${base}/http/mcp`,
      },
      {
        name: 'events',
        path: '/events',
        outputTransport: 'sse',
        url: `http://${base}/events/sse`,
      },
      {
        name: 'socket',
        path: '/socket',
        outputTransport: 'ws',
        url: `ws://${base}/socket/message`,
      },
    ])
    const [http, events, socket] = gateway.servers
    assert.equal((await rpc(http.url!, initialize())).response.status, 200)
    const stream = await fetch(events.url!)
    const reader = stream.body!.getReader()
    assert.match(
      new TextDecoder().decode((await reader.read()).value),
      /event: endpoint/,
    )
    await reader.cancel()
    const ws = new WebSocket(socket.url!, {
      headers: { authorization: 'Bearer key' },
    })
    await new Promise((resolve, reject) =>
      ws.once('open', resolve).once('error', reject),
    )
    ws.close()
    assert.equal(await (await fetch(`http://${base}/healthz`)).text(), 'ok')
    // The command line's lines, each server's named, as with several servers.
    for (const line of [
      `Listening on port ${gateway.port}`,
      '[http]   - path: /http',
      '[http]   - outputTransport: streamableHttp',
      `[http] StreamableHttp endpoint: ${http.url}`,
    ])
      assert.ok(lines.includes(line), `${line}\n${lines.join('\n')}`)
  },
)

test(
  'a config file by its path, with the flags allowed beside it overriding it',
  options,
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'api-config-'))
    const file = join(dir, 'gateway.json')
    writeFileSync(
      file,
      JSON.stringify({
        port: 8123,
        host: '127.0.0.1',
        mcpServers: { git: { ...mock, outputTransport: 'streamableHttp' } },
      }),
    )
    const { lines, logger } = recording()
    const gateway = await started(t, { config: file, port: 0 }, { logger })
    assert.deepEqual(gateway.servers, [
      {
        name: 'git',
        path: '/git',
        outputTransport: 'streamableHttp',
        url: `http://127.0.0.1:${gateway.port}/git/mcp`,
      },
    ])
    assert.ok(
      lines.includes('--port 0 overrides "port": 8123 from the config file'),
      lines.join('\n'),
    )
    // One server: its lines are not named.
    assert.ok(
      lines.includes(`StreamableHttp endpoint: ${gateway.servers[0].url}`),
      lines.join('\n'),
    )
  },
)

test(
  'close stops listening and every child, once however often it is called',
  options,
  async () => {
    const gateway = await startSupergateway({
      ...local,
      config: {
        mcpServers: {
          a: { ...identity, outputTransport: 'streamableHttp', stateful: true },
        },
      },
    })
    const { messages } = await rpc(gateway.servers[0].url!, initialize())
    const pid = Number(
      (messages as { result: { serverInfo: { version: string } } }[])[0].result
        .serverInfo.version,
    )
    assert.ok(alive(pid))
    await Promise.all([gateway.close(), gateway.close()])
    await gateway.close()
    await gateway.closed
    for (let i = 0; i < 100 && alive(pid); i++) await delay(50)
    assert.equal(alive(pid), false, 'the session child outlived close()')
    // The port is free again.
    const again = createServer()
    await new Promise<void>((resolve, reject) =>
      again.once('error', reject).listen(gateway.port, '127.0.0.1', resolve),
    )
    again.close()
  },
)

test(
  '${VAR} and the API key variables are read from env, as the command line reads them',
  options,
  async (t) => {
    const gateway = await started(
      t,
      {
        ...local,
        config: {
          outputTransport: 'streamableHttp',
          mcpServers: {
            a: {
              command: process.execPath,
              args: ['tests/helpers/env-peer.mjs'],
              env: { ENV_PEER_VALUE: '${TOKEN}' },
            },
          },
        },
      },
      { env: { TOKEN: 'from-env', SUPERGATEWAY_API_KEY: 'key' } },
    )
    const url = gateway.servers[0].url!
    assert.equal((await rpc(url, initialize())).response.status, 401)
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer key',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(initialize()),
    })
    assert.match(await response.text(), /\\"value\\":\\"from-env\\"/)
  },
)

test(
  'warns where the command line warns, even with its logs off',
  options,
  async (t) => {
    const { lines, logger } = recording()
    await started(
      t,
      {
        port: 0,
        host: '0.0.0.0',
        logLevel: 'none',
        config: {
          mcpServers: {
            open: { ...mock, outputTransport: 'ws', autoApprove: [] },
            allowed: {
              ...mock,
              outputTransport: 'ws',
              cors: ['https://app.example'],
            },
          },
        },
      },
      { logger },
    )
    // The config's own warning goes as its logs do: off.
    assert.equal(lines.length, 2, lines.join('\n'))
    assert.match(lines[0], /No API key is set for "open" and "allowed"/)
    assert.match(lines[1], /Neither "cors" nor an API key is set for "open",/)
    // One server: the command line's wording, without names.
    const one = recording()
    await started(
      t,
      { stdio: mockCommand, outputTransport: 'ws', port: 0, host: '0.0.0.0' },
      { logger: one.logger },
    )
    assert.match(one.lines.join('\n'), /No API key is set, so anyone/)
    assert.match(one.lines.join('\n'), /Neither --cors nor an API key is set/)
    // In JSON, as its logs would be had they been on.
    const json = recording()
    await started(
      t,
      {
        stdio: mockCommand,
        outputTransport: 'ws',
        port: 0,
        host: '0.0.0.0',
        logLevel: 'none',
        logFormat: 'json',
      },
      { logger: json.logger },
    )
    const warned = json.lines.map(
      (line) =>
        JSON.parse(line.replace(/^error: /, '')) as Record<string, unknown>,
    )
    assert.equal(warned.length, 2, json.lines.join('\n'))
    assert.deepEqual(
      warned.map(({ level }) => level),
      ['error', 'error'],
    )
    assert.match(String(warned[0].msg), /No API key is set, so anyone/)
  },
)

test(
  'logFormat json: one JSON line per call, named by server',
  options,
  async (t) => {
    const { lines, logger } = recording()
    const gateway = await started(
      t,
      {
        logFormat: 'json',
        config: {
          ...local,
          mcpServers: {
            a: { ...mock, outputTransport: 'sse', apiKey: 'k' },
            b: {
              ...mock,
              outputTransport: 'sse',
              apiKey: 'k',
              autoApprove: [],
            },
          },
        },
      },
      { logger },
    )
    const parsed = lines.map((line) =>
      JSON.parse(line.replace(/^error: /, '')),
    ) as {
      level: string
      msg: string
      server?: string
      event?: string
      data?: unknown
    }[]
    // map: the listening line is an event, saying what `servers` says
    const listening = parsed.filter((line) => line.event === 'listening')
    assert.equal(listening.length, 1, lines.join('\n'))
    assert.equal(listening[0].msg, `Listening on port ${gateway.port}`)
    assert.deepEqual(listening[0].data, {
      port: gateway.port,
      host: '127.0.0.1',
      servers: gateway.servers,
    })
    assert.ok(
      parsed.some(
        (line) => line.level === 'error' && line.msg.startsWith('Warning: '),
      ),
    )
    assert.ok(
      parsed.some(
        (line) =>
          line.server === 'a' &&
          line.level === 'info' &&
          line.msg === `SSE endpoint: ${gateway.servers[0].url}`,
      ),
      lines.join('\n'),
    )
  },
)

test(
  "logFormat text never calls a logger's own event method: listening reaches info as text",
  options,
  async (t) => {
    const { lines, logger } = recording()
    const events: unknown[] = []
    const gateway = await started(
      t,
      { stdio: mockCommand, ...local },
      // Not in the Logger type: a method of the caller's own, never called.
      {
        logger: {
          ...logger,
          event: (...args: unknown[]) => events.push(args),
        } as Logger,
      },
    )
    assert.deepEqual(events, [])
    assert.ok(
      lines.includes(`Listening on port ${gateway.port}`),
      lines.join('\n'),
    )
  },
)

// In a child of its own: the test runner writes to this process's stdout
// too, and on Windows its reports land inside any window watched here.
test('without a logger, nothing is logged anywhere', options, async () => {
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { startSupergateway } from 'supergateway'
       const gateway = await startSupergateway({
         stdio: ${JSON.stringify(mockCommand)},
         port: 0,
         host: '0.0.0.0',
         header: 'x: y',
       })
       await gateway.close()`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let written = ''
  child.stdout.on('data', (chunk) => (written += chunk))
  child.stderr.on('data', (chunk) => (written += chunk))
  const code = await new Promise((resolve) => child.once('close', resolve))
  assert.equal(code, 0)
  assert.equal(written, '')
})

const refused = async (
  flags: unknown,
  message: RegExp,
  env: Record<string, string> = {},
) => {
  const outcome = startSupergateway(flags as SupergatewayFlags, { env })
  // Stopped if it started after all, so a failure doesn't hold the test open.
  outcome.then(
    (gateway) => gateway.close(),
    () => {},
  )
  await assert.rejects(outcome, (error: Error) => {
    assert.match(error.message, message)
    return true
  })
}

test('refuses what is not a flag, or not a value the flag takes', async () => {
  await refused(undefined, /^The flags must be an object of command-line flags/)
  await refused(null, /^The flags must be an object of command-line flags/)
  await refused(['--stdio'], /^The flags must be an object/)
  await refused({ nope: 1 }, /^Unknown flag --nope \(see --help\)$/)
  await refused({ help: true }, /^Unknown flag --help/)
  await refused({ 'log-level': 'none' }, /^Unknown flag --log-level/)
  await refused({ stateful: 'yes' }, /^--stateful must be true or false$/)
  await refused({ port: '8000' }, /^--port must be a number, received: "8000"$/)
  await refused({ port: NaN }, /^--port must be a number, received: NaN$/)
  await refused({ stdio: 1 }, /^--stdio must be a string, received: 1$/)
  await refused(
    { stdio: 'x', logLevel: 'loud' },
    /^--logLevel must be one of "debug", "info", "none", received: "loud"$/,
  )
  await refused(
    { stdio: 'x', header: [1] },
    /^--header must be a string or a non-empty array of strings$/,
  )
  await refused(
    { stdio: 'x', apiKey: [] },
    /^--apiKey must be a string or a non-empty/,
  )
  await refused(
    { stdio: 'x', header: true },
    /^--header must be a string or a non-empty array of strings$/,
  )
  await refused({ config: null }, /^--config must be a string, received: null$/)
  // A secret is never repeated, even when it is the wrong type.
  await refused(
    { streamableHttp: 'https://r.example/mcp', oauthClientSecret: 12345 },
    /^--oauthClientSecret must be a string$/,
  )
  await refused(
    { streamableHttp: 'https://r.example/mcp', oauthCallbackPort: 'x' },
    /^--oauthCallbackPort must be a number, received: "x"$/,
  )
  await refused(
    { stdio: 'x', cors: false },
    /^--cors must be true, a string or a non-empty array of strings$/,
  )
  await refused(
    { stdio: 'x', apiKey: ['a', ''] },
    /^--apiKey can't be an empty string$/,
  )
  await refused(
    { stdio: 'x', tools: ['a', '1e3'] },
    /^--tools "1e3" would be read as 1000: the command line reads number-like values/,
  )
  await refused(
    { stdio: 'x', healthEndpoint: '0x10' },
    /^--healthEndpoint "0x10" would be read as \/16/,
  )
  for (const name of ['printConfig', 'checkConfig'])
    await refused(
      { stdio: 'x', [name]: true },
      new RegExp(`^--${name} is the command line's; configOf\\(flags\\) gives`),
    )
})

test('--jwtIssuer and --jwtAudience take a list, as the command line takes them repeated; one value is one string', async () => {
  const base = {
    stdio: 'x',
    outputTransport: 'streamableHttp',
    baseUrl: 'https://gw.example',
  } as const
  const issuers = ['https://a.example', 'https://b.example']
  const listed = await configOf({
    ...base,
    jwtIssuer: issuers,
    jwtAudience: ['x', 'y'],
  })
  assert.deepEqual(listed.mcpServers!.default.jwt, {
    issuer: issuers,
    audience: ['x', 'y'],
  })
  // The command line, each repeated: the same config.
  // The process may exit before the last bytes reach the reader. execFile
  // waits for both pipes and reports a nonzero exit with its diagnostics.
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      process.env.SUPERGATEWAY_TEST_ENTRY ?? 'dist/index.js',
      ...Object.entries(base).flatMap(([name, value]) => [`--${name}`, value]),
      ...issuers.flatMap((issuer) => ['--jwtIssuer', issuer]),
      '--jwtAudience',
      'x',
      '--jwtAudience',
      'y',
      '--printConfig',
    ],
    { timeout: 30000 },
  )
  assert.deepEqual(JSON.parse(stdout), listed)
  // A list of one is that one value, as one given once is.
  const one = { issuer: issuers[0], audience: 'x' }
  for (const flags of [
    { jwtIssuer: issuers[0], jwtAudience: 'x' },
    { jwtIssuer: [issuers[0]], jwtAudience: ['x'] },
  ])
    assert.deepEqual(
      (await configOf({ ...base, ...flags })).mcpServers!.default.jwt,
      one,
    )
  // Refused as any list flag's values are.
  for (const name of ['jwtIssuer', 'jwtAudience']) {
    for (const value of [[], 1, ['a', 2], null])
      await refused(
        { ...base, [name]: value },
        new RegExp(
          `^--${name} must be a string or a non-empty array of strings$`,
        ),
      )
    await refused(
      { ...base, [name]: ['a', ''] },
      new RegExp(`^--${name} can't be an empty string$`),
    )
    // One string alone is the command line's one value, refused as
    // `--jwtIssuer ''` is.
    await refused(
      { ...base, jwtIssuer: issuers[0], [name]: '' },
      new RegExp(`^--${name}: Expected a non-empty string$`),
    )
  }
})

test(
  'the oauthStorage option is refused: reserved for a later version; no other option is',
  options,
  async () => {
    const flags = {
      stdio: mockCommand,
      outputTransport: 'sse',
      ...local,
    } as const
    for (const oauthStorage of [{}, null, false]) {
      const outcome = startSupergateway(flags, {
        oauthStorage,
      } as Parameters<typeof startSupergateway>[1])
      outcome.then(
        (gateway) => gateway.close(),
        () => {},
      )
      await assert.rejects(outcome, {
        message: 'oauthStorage is not supported in this version',
      })
    }
    // Left out, or another name it does not know: started, as before.
    for (const given of [{ oauthStorage: undefined }, { tokenStore: {} }]) {
      const gateway = await startSupergateway(
        flags,
        given as Parameters<typeof startSupergateway>[1],
      )
      await gateway.close()
    }
  },
)

test('refuses what the command line refuses, before starting anything', async () => {
  await refused(
    {},
    /^You must specify one of --stdio, --sse, or --streamableHttp$/,
  )
  await refused(
    { stdio: 'x', port: 65536 },
    /^--port must be a whole number from 0 to 65535$/,
  )
  await refused({ stdio: 'x', host: '' }, /^--host needs an address/)
  await refused(
    { stdio: 'x', outputTransport: 'stdio' },
    /^stdio→stdio not supported$/,
  )
  await refused(
    {
      stdio: 'x',
      outputTransport: 'streamableHttp',
      stateful: true,
      sessionTimeout: -1,
    },
    /^`sessionTimeout` must be a positive number, received: -1$/,
  )
  await refused(
    { stdio: 'x', toolName: 'nope' },
    /^--toolName "nope" needs the tool's own name/,
  )
  await refused(
    { stdio: 'x', exitWithProcess: 1 },
    /^--exitWithProcess: PID 1 cannot be watched/,
  )
  await refused(
    { config: 'gateway.json', stdio: 'x' },
    /^--stdio can't be combined with --config\. Put the server under "mcpServers" in gateway\.json/,
  )
  await refused(
    { config: '/nonexistent/gateway.json' },
    /^Cannot read \/nonexistent\/gateway\.json: ENOENT/,
  )
  await refused(
    { config: { mcpServers: {} } },
    /^config:2:3: mcpServers: There is no enabled server to serve$/,
  )
  await refused(
    {
      config: {
        port: 65536,
        mcpServers: { a: { ...mock, outputTransport: 'sse' } },
      },
    },
    /^config: port: Expected a whole number from 0 to 65535$/,
  )
  // Beside a server on stdio too: another listens.
  await refused(
    {
      config: {
        port: 65536,
        mcpServers: {
          a: { ...mock, outputTransport: 'sse' },
          r: { url: 'https://r.example/mcp', type: 'streamableHttp' },
        },
      },
    },
    /^config: port: Expected a whole number from 0 to 65535$/,
  )
  await refused(
    {
      config: {
        healthEndpoint: '/a/sse',
        mcpServers: {
          a: { ...mock, outputTransport: 'sse' },
          b: { ...mock, outputTransport: 'sse' },
        },
      },
    },
    /^config: "a" serves \/a\/sse, which is also the gateway's health endpoint$/,
  )
  await refused(
    { config: { mcpServers: { a: { ...mock, outputTransport: 'sse' } } } },
    /SUPERGATEWAY_API_KEY_FILE/,
    { SUPERGATEWAY_API_KEY_FILE: '/nonexistent/keys' },
  )
  await refused(
    {
      config: {
        mcpServers: {
          a: { ...mock, outputTransport: 'sse', apiKeyFile: '/nonexistent/a' },
          b: { ...mock, outputTransport: 'sse' },
        },
      },
    },
    /\/nonexistent\/a/,
  )
  await refused({ streamableHttp: 'not a url' }, /not a url|Invalid URL/)
})

test(
  'sessionTimeout is read only where the command line reads it: stateful Streamable HTTP',
  options,
  async (t) => {
    for (const flags of [
      { outputTransport: 'streamableHttp', stateful: false },
      { outputTransport: 'sse', stateful: true },
    ] as const)
      await started(t, {
        stdio: mockCommand,
        ...local,
        ...flags,
        sessionTimeout: -1,
      })
  },
)

test(
  'a port already in use rejects, and stops what it started',
  options,
  async (t) => {
    const first = await started(t, { stdio: mockCommand, ...local })
    await assert.rejects(
      startSupergateway({ stdio: mockCommand, ...local, port: first.port }),
      { code: 'EADDRINUSE' },
    )
  },
)

test(
  'exitWithProcess closes the gateway when that process exits',
  options,
  async () => {
    const launcher = spawn(process.execPath, [
      '-e',
      'setTimeout(() => {}, 60000)',
    ])
    await new Promise((resolve) => launcher.once('spawn', resolve))
    const { lines, logger } = recording()
    const gateway = await startSupergateway(
      { stdio: mockCommand, ...local, exitWithProcess: launcher.pid },
      { logger },
    )
    launcher.kill()
    await gateway.closed
    assert.ok(
      lines.includes(`Process ${launcher.pid} exited. Closing...`),
      lines.join('\n'),
    )
  },
)

test(
  'close() does not wait for a request whose body never ends',
  options,
  async (t) => {
    let seen = false
    const gateway = await startSupergateway(
      { stdio: mockCommand, outputTransport: 'streamableHttp', ...local },
      {
        onRequest: () => {
          seen = true
        },
      },
    )
    const socket = connect(gateway.port!, '127.0.0.1')
    socket.on('error', () => {})
    // Were it left open, the gateway could close only once this client goes.
    t.after(() => socket.destroy())
    const ended = new Promise((resolve) => socket.once('close', resolve))
    socket.write(
      'POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
        'Content-Length: 100\r\n\r\n{',
    )
    while (!seen) await delay(10)
    const closing = gateway.close()
    await ended
    await closing
  },
)

test(
  'exitWithProcess stops watching once the gateway is closed',
  options,
  async (t) => {
    const launcher = spawn(process.execPath, [
      '-e',
      'setTimeout(() => {}, 60000)',
    ])
    await new Promise((resolve) => launcher.once('spawn', resolve))
    // The watcher's checks, run by hand: only setInterval is mocked.
    t.mock.timers.enable({ apis: ['setInterval'] })
    const { lines, logger } = recording()
    const gateway = await startSupergateway(
      { stdio: mockCommand, ...local, exitWithProcess: launcher.pid },
      { logger },
    )
    await gateway.close()
    launcher.kill()
    await new Promise((resolve) => launcher.once('exit', resolve))
    t.mock.timers.tick(1000)
    assert.ok(
      !lines.some((line) => /exited\. Closing/.test(line)),
      lines.join('\n'),
    )
  },
)

test(
  'without exitWithProcess no process is watched, and without host none is reported',
  options,
  async (t) => {
    // A watcher's checks, run by hand: only setInterval is mocked.
    t.mock.timers.enable({ apis: ['setInterval'] })
    const { lines, logger } = recording()
    const gateway = await startSupergateway(
      { stdio: mockCommand, outputTransport: 'streamableHttp', port: 0 },
      { logger },
    )
    t.mock.timers.tick(1000)
    await gateway.close()
    assert.ok(
      !lines.some((line) => /Could not check process/.test(line)),
      lines.join('\n'),
    )
    assert.ok(gateway.port! > 0)
    assert.equal('host' in gateway, false)
  },
)

test('configOf: the config the flags stand for, nothing redacted', async () => {
  assert.deepEqual(
    await configOf({
      stdio: 'server',
      outputTransport: 'ws',
      header: 'Authorization: Bearer secret',
      oauth2Bearer: 'token',
      apiKey: 'key',
      cors: ['https://app.example'],
      port: 0,
    }),
    {
      port: 0,
      mcpServers: {
        default: {
          stdio: 'server',
          path: '/',
          outputTransport: 'ws',
          cors: ['https://app.example'],
          headers: { Authorization: 'Bearer secret' },
          oauth2Bearer: 'token',
          apiKey: ['key'],
        },
      },
    },
  )
  assert.deepEqual(
    await configOf(
      {
        config: {
          mcpServers: {
            a: {
              command: 'x',
              env: { TOKEN: '${TOKEN}' },
              oauth2Bearer: 'inner',
            },
            b: { url: 'http://h/mcp?key=s', type: 'http' },
          },
        },
        port: 9,
      },
      { env: { TOKEN: 't' } },
    ),
    {
      port: 9,
      mcpServers: {
        a: {
          command: 'x',
          args: [],
          env: { TOKEN: 't' },
          oauth2Bearer: 'inner',
        },
        b: { type: 'streamableHttp', url: 'http://h/mcp?key=s' },
      },
    },
  )
  // A switch set false is given as false: with --oauth=false the oauth
  // fields given beside it sign in to nothing.
  assert.deepEqual(
    await configOf({
      streamableHttp: 'https://r.example/mcp',
      oauth: false,
      oauthClientId: 'gw',
    }),
    {
      mcpServers: {
        default: {
          type: 'streamableHttp',
          url: 'https://r.example/mcp',
          path: '/',
        },
      },
    },
  )
  // As the gateway would refuse to start.
  await assert.rejects(configOf({ stdio: 'x', port: -1 }), {
    message: /^--port must/,
  })
  await assert.rejects(configOf({ port: 1 }), {
    message: /^You must specify one of/,
  })
})

// A gateway on stdio output takes this process's stdin and stdout, so each
// runs in a child of its own. Its process ends at the end of stdin only if
// the gateway stopped everything it started.
// A gateway a failed test left running would keep this file from ever
// ending, and its group from saying anything more.
const running = new Set<ReturnType<typeof spawn>>()
afterEach(() => {
  for (const child of running) child.kill('SIGKILL')
})

const onStdio = (
  flags: SupergatewayFlags,
  env: Record<string, string> = {},
) => {
  const child = spawn(
    process.execPath,
    ['tests/helpers/api-start.mjs', JSON.stringify(flags)],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } },
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  let stdout = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  running.add(child)
  const exited = new Promise<{ code: number | null; signal: string | null }>(
    (resolve) =>
      child.once('close', (code, signal) => {
        running.delete(child)
        resolve({ code, signal })
      }),
  )
  // Setup, not an assertion: a loaded runner gets more time, as it does for
  // every other request a test makes.
  const answer = async (id: number) => {
    const budget = requestTimeout(10000)
    const started = Date.now()
    while (Date.now() - started < budget) {
      const line = stdout.split('\n').find((one) => one.includes(`"id":${id}`))
      if (line) return JSON.parse(line)
      await delay(50)
    }
    assert.fail(`no answer to ${id} in ${budget}ms: ${stderr}`)
  }
  const send = (message: object) =>
    child.stdin.write(`${JSON.stringify(message)}\n`)
  return { child, exited, answer, send, stderr: () => stderr }
}

const listsTools = async (gateway: ReturnType<typeof onStdio>) => {
  gateway.send(initialize())
  assert.ok((await gateway.answer(1)).result, gateway.stderr())
  gateway.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  gateway.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.ok((await gateway.answer(2)).result.tools.length > 0, gateway.stderr())
}

for (const [flag, output] of [
  ['sse', 'sse'],
  ['streamableHttp', 'streamableHttp'],
] as const)
  test(
    `{ ${flag}: url } serves a remote server on stdio, until stdin ends`,
    options,
    async (t) => {
      const upstream = await started(t, {
        stdio: mockCommand,
        outputTransport: output,
        ...local,
        stateful: output === 'streamableHttp' ? true : undefined,
      })
      const gateway = onStdio({ [flag]: upstream.servers[0].url })
      await listsTools(gateway)
      gateway.child.stdin.end()
      assert.deepEqual(await gateway.exited, { code: 0, signal: null })
      assert.match(
        gateway.stderr(),
        /started \[\{"name":"default","path":"\/","outputTransport":"stdio"\}\]/,
      )
      assert.match(gateway.stderr(), /closed\n$/)
    },
  )

for (const [flag, output] of [
  ['sse', 'sse'],
  ['streamableHttp', 'streamableHttp'],
] as const)
  test(
    `a { ${flag}: url } bridge on stdio closed by its caller lets go of stdin, quietly`,
    options,
    async (t) => {
      const upstream = await started(t, {
        stdio: mockCommand,
        outputTransport: output,
        ...local,
      })
      // Closed at once, with stdin still open: its process has nothing left
      // to wait for, and ends by itself.
      const gateway = onStdio(
        { [flag]: upstream.servers[0].url },
        { CLOSE: '1' },
      )
      t.after(() => gateway.child.kill())
      assert.deepEqual(await gateway.exited, { code: 0, signal: null })
      // Closed on purpose: nothing reported as lost on the way.
      const lines = gateway.stderr().trimEnd().split('\n')
      assert.deepEqual(
        lines.filter((line) => !/^(started \[|closed$)/.test(line)),
        [],
      )
      assert.equal(lines.at(-1), 'closed')
    },
  )

// combinedToStdio's stop takes its 'data' listener off stdin and pauses it
// when no other reader is left, as the SDK's transport, which the bridges
// use, does: the process ends by itself.
const combined = {
  config: {
    mcpServers: {
      both: { outputTransport: 'stdio', mcpServers: { a: mock } },
    },
  },
}

test(
  'servers combined on stdio closed by their caller let go of stdin',
  options,
  async (t) => {
    const gateway = onStdio(combined, { CLOSE: '1' })
    t.after(() => gateway.child.kill())
    // Still reading stdin, it would never end by itself.
    assert.deepEqual(await gateway.exited, { code: 0, signal: null })
    assert.equal(gateway.stderr().trimEnd().split('\n').at(-1), 'closed')
  },
)

test(
  'servers combined on stdio closed by their caller leave stdin flowing for a caller that still reads it',
  { timeout: gatewayTimeout(30000) },
  async (t) => {
    const gateway = onStdio(combined, { CLOSE: '1', READER: '1' })
    t.after(() => gateway.child.kill())
    // The child imports the whole library before its first line. Give it
    // the same startup budget as the CLI, including on loaded soak hosts.
    const output = createInterface({
      input: gateway.child.stderr,
      signal: AbortSignal.timeout(readyTimeout()),
    })
    t.after(() => output.close())
    const lines = output[Symbol.asyncIterator]()
    const said = async (line: string) => {
      for (;;) {
        const next = await lines.next()
        if (next.done)
          assert.fail(
            `never said ${line} (exit ${gateway.child.exitCode}, signal ${gateway.child.signalCode}): ${gateway.stderr()}`,
          )
        if (next.value === line) return
      }
    }
    await said('closed')
    // Closed, and the caller's reader still gets what comes.
    gateway.child.stdin.write('after\n')
    await said('read after')
    gateway.child.stdin.end()
    assert.deepEqual(await gateway.exited, { code: 0, signal: null })
  },
)

// close() stopped a Streamable HTTP bridge twice over: through the cleanup it
// registered and through the stop it gave. Each ended the upstream session, so
// the second DELETE found it gone and the caller's logger got an error.
test(
  'close() ends a stateful upstream session once, without an error',
  options,
  async (t) => {
    let deletes = 0
    const stateful = await started(
      t,
      {
        stdio: mockCommand,
        outputTransport: 'streamableHttp',
        stateful: true,
        ...local,
      },
      {
        onRequest: ({ method }) => {
          if (method === 'DELETE') deletes++
        },
      },
    )
    const gateway = onStdio({ streamableHttp: stateful.servers[0].url })
    await listsTools(gateway)
    gateway.child.stdin.end()
    assert.deepEqual(await gateway.exited, { code: 0, signal: null })
    assert.equal(deletes, 1)
    assert.doesNotMatch(gateway.stderr(), /Failed to end the upstream session/)
  },
)

test(
  'close() ends a stateful upstream session once with servers beside it too',
  options,
  async (t) => {
    let deletes = 0
    const stateful = await started(
      t,
      {
        stdio: mockCommand,
        outputTransport: 'streamableHttp',
        stateful: true,
        ...local,
      },
      {
        onRequest: ({ method }) => {
          if (method === 'DELETE') deletes++
        },
      },
    )
    const gateway = onStdio({
      config: {
        ...local,
        mcpServers: {
          web: { ...mock, outputTransport: 'sse', apiKey: 'k' },
          remote: {
            url: stateful.servers[0].url,
            type: 'http',
            outputTransport: 'stdio',
          },
        },
      },
    })
    await listsTools(gateway)
    gateway.child.stdin.end()
    assert.deepEqual(await gateway.exited, { code: 0, signal: null })
    assert.equal(deletes, 1)
    assert.doesNotMatch(gateway.stderr(), /Failed to end the upstream session/)
  },
)

test(
  'close() leaves stdin without the listener the bridge added',
  options,
  async (t) => {
    const upstream = await started(t, {
      stdio: mockCommand,
      outputTransport: 'sse',
      ...local,
    })
    const gateway = onStdio(
      { sse: upstream.servers[0].url },
      { CLOSE_AT_ONCE: '1' },
    )
    assert.deepEqual(await gateway.exited, { code: 0, signal: null })
    const [, before, after] = /end listeners (\d+) (\d+)/.exec(
      gateway.stderr(),
    )!
    assert.equal(after, before, gateway.stderr())
  },
)

test(
  'a remote Streamable HTTP server never reached closes the gateway',
  options,
  async () => {
    const gateway = onStdio({ streamableHttp: 'http://127.0.0.1:1/mcp' })
    gateway.send(initialize())
    assert.ok((await gateway.answer(1)).error, gateway.stderr())
    assert.deepEqual(await gateway.exited, { code: 0, signal: null })
  },
)

// Only a server on stdio ends with stdin: a caller's listening servers keep
// serving whatever its own stdin does.
test(
  'listening servers alone never wait for the end of stdin',
  options,
  async (t) => {
    const before = process.stdin.listenerCount('end')
    const gateway = await started(t, {
      stdio: mockCommand,
      outputTransport: 'streamableHttp',
      ...local,
    })
    assert.equal(process.stdin.listenerCount('end'), before)
    assert.equal(gateway.status().state, 'running')
  },
)

test(
  'servers combined on stdio, and a bridge beside listening servers, stop at the end of stdin',
  options,
  async (t) => {
    const combined = onStdio({
      config: {
        mcpServers: {
          both: {
            outputTransport: 'stdio',
            mcpServers: { a: mock, b: { ...mock, toolPrefix: 'b_' } },
          },
        },
      },
    })
    await listsTools(combined)
    combined.child.stdin.end()
    assert.deepEqual(await combined.exited, { code: 0, signal: null })

    const upstream = await started(t, {
      stdio: mockCommand,
      outputTransport: 'streamableHttp',
      ...local,
    })
    const beside = onStdio({
      config: {
        ...local,
        mcpServers: {
          web: { ...mock, outputTransport: 'sse', apiKey: 'k' },
          remote: {
            url: upstream.servers[0].url,
            type: 'http',
            outputTransport: 'stdio',
          },
        },
      },
    })
    await listsTools(beside)
    const servers = JSON.parse(/started (.*)\n/.exec(beside.stderr())![1])
    assert.equal(servers[0].name, 'web')
    assert.match(servers[0].url, /^http:\/\/127\.0\.0\.1:\d+\/web\/sse$/)
    assert.deepEqual(servers[1], {
      name: 'remote',
      path: '/remote',
      outputTransport: 'stdio',
    })
    beside.child.stdin.end()
    assert.deepEqual(await beside.exited, { code: 0, signal: null })
  },
)

// The bridges dependents import by path take their process over, so each
// runs in a child of its own.
for (const [kind, output] of [
  ['sse', 'sse'],
  ['http', 'streamableHttp'],
] as const)
  for (const key of [undefined, 'bridge-key'])
    test(
      `the deep-imported ${kind} bridge serves a remote server on stdio${key ? ', with headers' : ''}`,
      options,
      async (t) => {
        const upstream: Supergateway = await started(t, {
          stdio: mockCommand,
          outputTransport: output,
          ...local,
          apiKey: key,
        })
        const client = new Client({ name: 'api-test', version: '1.0.0' })
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [
              'tests/helpers/api-bridge.mjs',
              kind,
              upstream.servers[0].url!,
              ...(key ? [`Bearer ${key}`] : []),
            ],
            stderr: 'ignore',
          }),
        )
        const { tools } = await client.listTools()
        assert.ok(tools.length > 0)
        await client.close()
      },
    )

// What the root exports at run time, exactly: the bridges are imported by
// path, as dependents always have.
test('the package root exports startSupergateway and configOf alone', async () => {
  assert.deepEqual(Object.keys(await import('supergateway')).sort(), [
    'configOf',
    'startSupergateway',
  ])
})

// Dependents import these by path; a rename must fail here, not for them.
test('the deep imports dependents use stay where they are', async () => {
  const sse = await import('supergateway/dist/gateways/sseToStdio.js')
  const http =
    await import('supergateway/dist/gateways/streamableHttpToStdio.js')
  assert.equal(typeof sse.sseToStdio, 'function')
  assert.equal(typeof http.streamableHttpToStdio, 'function')
  const { stdout } = await new Promise<{ stdout: string }>(
    (resolve, reject) => {
      const cli = spawn(process.execPath, [
        fileURLToPath(import.meta.resolve('supergateway/dist/index.js')),
        '--version',
      ])
      let out = ''
      cli.stdout.on('data', (chunk) => (out += chunk))
      cli.once('error', reject).once('close', () => resolve({ stdout: out }))
    },
  )
  assert.match(stdout, /^\d+\.\d+\.\d+/)
})

test(
  'the deep-imported Streamable HTTP bridge exits 1 when its server is never reached',
  options,
  async () => {
    const bridge = spawn(
      process.execPath,
      ['tests/helpers/api-bridge.mjs', 'http', 'http://127.0.0.1:1/mcp'],
      { stdio: ['pipe', 'ignore', 'ignore'] },
    )
    bridge.stdin.write(`${JSON.stringify(initialize())}\n`)
    const code = await new Promise((resolve) => bridge.once('exit', resolve))
    assert.equal(code, 1)
  },
)

// onMessage on a server on stdio output: a remote one bridged, and servers
// combined. The helper's hook refuses the tool named "denied".
const hooked = async (flags: SupergatewayFlags, tool: string) => {
  const gateway = onStdio(flags, { HOOKS: '1' })
  await listsTools(gateway)
  gateway.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'denied', arguments: {} },
  })
  assert.deepEqual(await gateway.answer(3), {
    jsonrpc: '2.0',
    id: 3,
    error: { code: -32010, message: 'Not on your plan' },
  })
  gateway.send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: tool, arguments: { a: 1, b: 2 } },
  })
  assert.ok((await gateway.answer(4)).result, gateway.stderr())
  gateway.child.stdin.end()
  await gateway.exited
  return gateway
    .stderr()
    .split('\n')
    .filter((line) => line.startsWith('hook '))
}

for (const [flag, output] of [
  ['sse', 'sse'],
  ['streamableHttp', 'streamableHttp'],
] as const)
  test(
    `onMessage on a { ${flag}: url } bridge: both ways, and refusing`,
    options,
    async (t) => {
      const upstream = await started(t, {
        stdio: mockCommand,
        outputTransport: output,
        ...local,
      })
      const seen = await hooked({ [flag]: upstream.servers[0].url }, 'add')
      assert.deepEqual(seen, [
        'hook default toServer initialize',
        'hook default toClient answer 1',
        'hook default toServer notifications/initialized',
        'hook default toServer tools/list',
        'hook default toClient answer 2',
        'hook default toServer tools/call',
        'hook default toServer tools/call',
        'hook default toClient answer 4',
      ])
    },
  )

test('onMessage on servers combined on stdio', options, async () => {
  const seen = await hooked(
    {
      config: {
        mcpServers: {
          both: { outputTransport: 'stdio', mcpServers: { a: mock } },
        },
      },
    },
    'add',
  )
  assert.ok(seen.includes('hook both toServer initialize'), seen.join('\n'))
  assert.ok(seen.includes('hook both toClient answer 4'), seen.join('\n'))
})

for (const [flag, output] of [
  ['sse', 'sse'],
  ['streamableHttp', 'streamableHttp'],
] as const)
  test(
    `onMessage on a { ${flag}: url } bridge sees what the server says of its own`,
    options,
    async (t) => {
      const upstream = await started(t, {
        stdio: `"${process.execPath}" tests/helpers/whoami-peer.mjs --notify`,
        outputTransport: output,
        ...local,
      })
      const gateway = onStdio(
        { [flag]: upstream.servers[0].url },
        { HOOKS: '1' },
      )
      await listsTools(gateway)
      gateway.child.stdin.end()
      await gateway.exited
      assert.match(
        gateway.stderr(),
        /hook default toClient notifications\/message/,
      )
    },
  )
