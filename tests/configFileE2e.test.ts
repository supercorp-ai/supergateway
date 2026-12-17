import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import type { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import {
  boundPort,
  gatewayTimeout,
  initialize,
  launchGateway,
  peerCommand,
  requestTimeout,
  rpc,
  stdioRpc,
  unusedPort,
} from './helpers/gateway-process.js'

// `--config` end to end, against the built CLI: what a file serves and where,
// what it refuses, and the flags around it.

const prefix = '[supergateway] '
const mockServer = resolve('tests/helpers/mock-mcp-server.js')
const envPeer = resolve('tests/helpers/env-peer.mjs')
const node = process.execPath
// The mock server, as a config file runs it: no shell.
const mock = { command: node, args: [mockServer, 'stdio'] }
const options = { timeout: gatewayTimeout(30000) }

type Gateway = ReturnType<typeof launchGateway>

// A config file in a fresh directory, removed when the test ends.
const writeConfig = (t: TestContext, value: unknown, name = 'servers.json') => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  const path = join(dir, name)
  writeFileSync(
    path,
    typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  )
  return path
}

const ended = (stream: Readable) =>
  stream.readableEnded ? Promise.resolve() : once(stream, 'end')

// How a gateway expected to stop by itself ended, with everything it wrote;
// `still running` once a generous budget has passed.
const outcome = async (gateway: Gateway) => {
  const exit = await Promise.race([
    gateway.exited,
    delay(requestTimeout(10000), 'still running' as const, { ref: false }),
  ])
  if (exit !== 'still running')
    await Promise.all([
      ended(gateway.child.stdout),
      ended(gateway.child.stderr),
    ])
  return {
    code: exit === 'still running' ? exit : exit.code,
    stdout: gateway.output(),
    stderr: gateway.errors(),
  }
}

const logLines = (text: string) =>
  text
    .split('\n')
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length))

// A gateway serving a config file, once it is ready.
const serve = async (
  t: TestContext,
  config: Record<string, unknown>,
  args: string[] = [],
  env?: Record<string, string>,
) => {
  const port = await unusedPort()
  const file = writeConfig(t, { port, ...config })
  const gateway = launchGateway(t, ['--config', file, ...args], env)
  await gateway.ready()
  return { port, file, gateway }
}

const instructions = (message: { result: { instructions: string } }) =>
  JSON.parse(message.result.instructions)

// --- Printing and checking ---

test(
  '--printConfig without --config prints the command line as a file',
  options,
  async (t) => {
    const gateway = launchGateway(t, [
      '--stdio',
      peerCommand,
      '--port',
      '9000',
      '--outputTransport',
      'streamableHttp',
      '--stateful',
      '--header',
      'x-team: core',
      '--oauth2Bearer',
      'secret-token',
      '--apiKey',
      'secret-key',
      '--printConfig',
    ])
    const result = await outcome(gateway)
    assert.equal(result.code, 0)
    assert.equal(result.stderr, '')
    assert.equal(
      result.stdout,
      `${JSON.stringify(
        {
          port: 9000,
          mcpServers: {
            default: {
              stdio: peerCommand,
              path: '/',
              outputTransport: 'streamableHttp',
              headers: { 'x-team': 'core' },
              oauth2Bearer: '<redacted>',
              apiKey: ['<redacted>'],
              stateful: true,
            },
          },
        },
        null,
        2,
      )}\n`,
    )
  },
)

test(
  '--printConfig with --config prints the file as it will run',
  options,
  async (t) => {
    const file = writeConfig(t, {
      port: 8000,
      apiKey: 'file-key',
      cors: true,
      mcpServers: {
        tools: { ...mock, cors: false, env: { API_TOKEN: 't', LEVEL: '2' } },
        remote: { url: 'http://127.0.0.1:1/mcp?k=abc', type: 'http' },
      },
    })
    const result = await outcome(
      launchGateway(t, ['--config', file, '--port', '9001', '--printConfig']),
    )
    assert.equal(result.code, 0)
    assert.deepEqual(JSON.parse(result.stdout), {
      port: 9001,
      apiKey: ['<redacted>'],
      cors: true,
      mcpServers: {
        tools: {
          ...mock,
          cors: false,
          // Every env value and every URL's query, whatever is in it.
          env: { API_TOKEN: '<redacted>', LEVEL: '<redacted>' },
        },
        remote: {
          type: 'streamableHttp',
          url: 'http://127.0.0.1:1/mcp?redacted',
        },
      },
    })
  },
)

test('--checkConfig reports a valid file and exits 0', options, async (t) => {
  const file = writeConfig(t, {
    mcpServers: {
      tools: mock,
      remote: { url: 'http://127.0.0.1:1/mcp', type: 'http' },
      off: { ...mock, disabled: true },
    },
  })
  const result = await outcome(
    launchGateway(t, ['--config', file, '--checkConfig']),
  )
  assert.deepEqual(result, {
    code: 0,
    stdout: `${file} is valid: 2 servers\n  /tools  tools (sse)\n  /remote  remote (stdio)\n`,
    stderr: '',
  })
  const one = writeConfig(t, {
    mcpServers: { tools: { ...mock, path: '/', outputTransport: 'ws' } },
  })
  assert.equal(
    (await outcome(launchGateway(t, ['--config', one, '--checkConfig'])))
      .stdout,
    `${one} is valid: 1 server\n  /  tools (ws)\n`,
  )
})

test(
  '--checkConfig reports an invalid file where it is wrong, and exits 1',
  options,
  async (t) => {
    const file = writeConfig(
      t,
      '{\n  "mcpServers": {\n    "tools": { "comand": "node" }\n  }\n}\n',
    )
    const result = await outcome(
      launchGateway(t, ['--config', file, '--checkConfig']),
    )
    assert.deepEqual(result, {
      code: 1,
      stdout: '',
      stderr: `${prefix}Error: ${file}:3:16: mcpServers.tools.comand: Unknown key "comand". Did you mean "command"?\n`,
    })
  },
)

test(
  'a server that stops the start is named in what is said',
  options,
  async (t) => {
    const file = writeConfig(t, {
      mcpServers: {
        a: { ...mock, outputTransport: 'sse', path: '/a' },
        // Its tokens' audience can't be known: no baseUrl, no resource.
        b: {
          ...mock,
          outputTransport: 'sse',
          path: '/b',
          jwt: { issuer: 'https://idp.example' },
        },
      },
    })
    const result = await outcome(launchGateway(t, ['--config', file]))
    assert.equal(result.code, 1, result.stderr)
    // On Node 18 it is that "jwt" needs a later Node: named all the same.
    assert.match(result.stderr, /^\[supergateway\] \[b\] Error: "jwt" needs /m)
  },
)

test(
  '--checkConfig rejects a port above 65535 that a server listens on',
  options,
  async (t) => {
    const file = writeConfig(t, { port: 65536, mcpServers: { tools: mock } })
    const result = await outcome(
      launchGateway(t, ['--config', file, '--checkConfig']),
    )
    assert.deepEqual(result, {
      code: 1,
      stdout: '',
      stderr: `${prefix}Error: ${file}: port: Expected a whole number from 0 to 65535\n`,
    })
  },
)

test(
  '--checkConfig rejects a --port above 65535 that a server listens on',
  options,
  async (t) => {
    const file = writeConfig(t, { port: 0, mcpServers: { tools: mock } })
    const result = await outcome(
      launchGateway(t, ['--config', file, '--port', '65536', '--checkConfig']),
    )
    assert.deepEqual(result, {
      code: 1,
      stdout: '',
      stderr: `${prefix}Error: --port must be a whole number from 0 to 65535\n`,
    })
  },
)

// As in 4.4.0: a port nothing listens on, or one --port replaces, is unused.
test(
  'a port above 65535 that nothing listens on is still accepted',
  options,
  async (t) => {
    const remote = {
      type: 'streamableHttp',
      url: 'http://127.0.0.1:1/mcp',
      outputTransport: 'stdio',
    }
    const onStdio = writeConfig(t, { port: 70000, mcpServers: { remote } })
    for (const args of [[], ['--port', '70000']]) {
      const result = await outcome(
        launchGateway(t, ['--config', onStdio, ...args, '--checkConfig']),
      )
      assert.equal(result.code, 0, result.stderr)
    }
    const replaced = writeConfig(
      t,
      { port: 70000, mcpServers: { tools: mock } },
      'replaced.json',
    )
    const result = await outcome(
      launchGateway(t, ['--config', replaced, '--port', '0', '--checkConfig']),
    )
    assert.equal(result.code, 0, result.stderr)
  },
)

test(
  'an invalid file stops the gateway before it starts',
  options,
  async (t) => {
    const file = writeConfig(t, { mcpServers: { tools: { stdio: '' } } })
    const result = await outcome(launchGateway(t, ['--config', file]))
    assert.equal(result.code, 1)
    assert.deepEqual(logLines(result.stderr), [
      `Error: ${file}:4:7: mcpServers.tools.stdio: Expected a non-empty string`,
    ])
    assert.equal(result.stdout, '', 'nothing started')
  },
)

test(
  'a server with an empty "apiKey" list is not served open: the file is refused',
  options,
  async (t) => {
    const file = writeConfig(t, {
      apiKey: ['k1'],
      mcpServers: { tools: { stdio: 'node server.js', apiKey: [] } },
    })
    for (const args of [['--checkConfig'], []]) {
      const result = await outcome(
        launchGateway(t, ['--config', file, ...args]),
      )
      assert.equal(result.code, 1)
      assert.match(
        result.stderr,
        /Error: .*:\d+:\d+: mcpServers\.tools\.apiKey: An empty list accepts no key/,
      )
      assert.equal(result.stdout, '', 'nothing started')
    }
  },
)

test(
  '--printConfig without a server fails as the command line does',
  options,
  async (t) => {
    for (const [args, error] of [
      [
        [],
        'Error: You must specify one of --stdio, --sse, or --streamableHttp',
      ],
      [
        ['--stdio', peerCommand, '--sse', 'http://127.0.0.1:1/sse'],
        'Error: Specify only one of --stdio, --sse, or --streamableHttp, not multiple',
      ],
    ] as const) {
      const result = await outcome(
        launchGateway(t, [...args, '--port', '9000', '--printConfig']),
      )
      assert.deepEqual(
        result,
        { code: 1, stdout: '', stderr: `${prefix}${error}\n` },
        args.join(' '),
      )
    }
  },
)

test(
  'a file nested too deep to read is an error, not a crash',
  options,
  async (t) => {
    const file = writeConfig(t, `${'['.repeat(200000)}${']'.repeat(200000)}`)
    const result = await outcome(
      launchGateway(t, ['--config', file, '--checkConfig']),
    )
    assert.deepEqual(result, {
      code: 1,
      stdout: '',
      stderr: `${prefix}Error: Maximum call stack size exceeded\n`,
    })
  },
)

test('--checkConfig without --config is an error', options, async (t) => {
  const result = await outcome(
    launchGateway(t, ['--stdio', peerCommand, '--checkConfig']),
  )
  assert.deepEqual(result, {
    code: 1,
    stdout: '',
    stderr: `${prefix}Error: --checkConfig checks the file given with --config\n`,
  })
})

test('a config file that cannot be read is an error', options, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sg-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  const file = join(dir, 'missing.json')
  const result = await outcome(launchGateway(t, ['--config', file]))
  assert.deepEqual(result, {
    code: 1,
    stdout: '',
    stderr: `${prefix}Error: Cannot read ${file}: ENOENT: no such file or directory, open '${file}'\n`,
  })
})

// --- Serving one entry ---

test(
  'an entry is served at /<name>: Streamable HTTP at /<name>/mcp',
  options,
  async (t) => {
    const { port, gateway } = await serve(t, {
      mcpServers: { tools: { ...mock, outputTransport: 'streamableHttp' } },
    })
    const { response, messages } = await rpc(
      `http://127.0.0.1:${port}/tools/mcp`,
      initialize(),
    )
    assert.equal(response.status, 200)
    assert.equal(messages[0].result.serverInfo.name, 'mock-server')
    const root = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(initialize()),
    })
    assert.equal(root.status, 404, 'nothing is served at /mcp')
    await root.body?.cancel()
    const lines = logLines(gateway.output())
    assert.ok(lines.includes(`  - stdio: ${node} ${mockServer} stdio`))
    assert.ok(lines.includes('  - streamableHttpPath: /tools/mcp'))
  },
)

test(
  'an entry is served at /<name>: SSE at /<name>/sse and /<name>/message',
  options,
  async (t) => {
    const { port, gateway } = await serve(t, { mcpServers: { tools: mock } })
    const client = new Client({ name: 'e2e', version: '1.0.0' })
    t.after(() => client.close())
    await client.connect(
      new SSEClientTransport(new URL(`http://127.0.0.1:${port}/tools/sse`)),
    )
    const { tools } = await client.listTools()
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['add'],
    )
    const root = await fetch(`http://127.0.0.1:${port}/sse`, {
      signal: AbortSignal.timeout(requestTimeout(5000)),
    })
    assert.equal(root.status, 404, 'nothing is served at /sse')
    await root.body?.cancel()
    await gateway.waitFor(
      () => gateway.output().includes('POST messages:'),
      'announce its message endpoint',
    )
    const lines = logLines(gateway.output())
    assert.ok(
      lines.includes(`SSE endpoint: http://localhost:${port}/tools/sse`),
    )
    assert.ok(
      lines.includes(`POST messages: http://localhost:${port}/tools/message`),
    )
  },
)

test(
  '"path": "/" serves exactly where the command line does',
  options,
  async (t) => {
    const { port } = await serve(t, {
      mcpServers: {
        tools: { ...mock, path: '/', outputTransport: 'streamableHttp' },
      },
    })
    const { response, messages } = await rpc(
      `http://127.0.0.1:${port}/mcp`,
      initialize(),
    )
    assert.equal(response.status, 200)
    assert.equal(messages[0].result.serverInfo.name, 'mock-server')
  },
)

test(
  '"command" and "args" run without a shell, with "env" and "cwd"',
  options,
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'sg-cwd-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10 }))
    const { port } = await serve(
      t,
      {
        mcpServers: {
          peer: {
            command: node,
            args: [envPeer, 'a b', '$HOME', '*', '"quoted"'],
            env: { ENV_PEER_VALUE: 'from-${FROM_GATEWAY}' },
            cwd,
            outputTransport: 'streamableHttp',
          },
        },
      },
      [],
      { FROM_GATEWAY: 'gateway', ENV_PEER_INHERITED: 'inherited' },
    )
    const { messages } = await rpc(
      `http://127.0.0.1:${port}/peer/mcp`,
      initialize(),
    )
    assert.deepEqual(instructions(messages[0]), {
      argv: ['a b', '$HOME', '*', '"quoted"'],
      cwd: realpathSync(cwd),
      value: 'from-gateway',
      inherited: 'inherited',
    })
  },
)

// A secret given as `${VAR}` reaches the server expanded, and is shown as
// the file wrote it: in the startup log and in --printConfig.
test(
  '${VAR} values reach the server expanded and are printed as written',
  options,
  async (t) => {
    const env = { SG_ARG_TOKEN: 'ARGTOKEN55', SG_DB_PASS: 'DBPASS66' }
    const peer = {
      command: node,
      args: [
        envPeer,
        '--token',
        '${SG_ARG_TOKEN}',
        'pg://u:${SG_DB_PASS}@db/x',
      ],
      outputTransport: 'streamableHttp',
    }
    const { port, file, gateway } = await serve(
      t,
      { mcpServers: { peer } },
      [],
      env,
    )
    // The startup log, before the server's own answer, which echoes its
    // arguments and may be logged as it passes, is in it.
    const logged = gateway.output() + gateway.errors()
    const { messages } = await rpc(
      `http://127.0.0.1:${port}/peer/mcp`,
      initialize(),
    )
    assert.deepEqual(instructions(messages[0]).argv, [
      '--token',
      'ARGTOKEN55',
      'pg://u:DBPASS66@db/x',
    ])
    assert.ok(
      logged.includes(
        `stdio: ${node} ${envPeer} --token \${SG_ARG_TOKEN} pg://u:\${SG_DB_PASS}@db/x`,
      ),
      logged,
    )
    const printed = await outcome(
      launchGateway(t, ['--config', file, '--printConfig'], env),
    )
    assert.equal(printed.code, 0)
    assert.deepEqual(JSON.parse(printed.stdout).mcpServers.peer.args, peer.args)
    for (const text of [logged, printed.stdout, printed.stderr])
      for (const secret of Object.values(env))
        assert.equal(text.includes(secret), false, `${secret} was printed`)
  },
)

// What `"command": "npx"` needs: a command found on PATH that is a script, not
// an executable. On Windows that is npx.cmd, which only a shell can run, so a
// client's config of `npx` worked there in every client but this gateway.
// Arguments still reach the server exactly as written, cmd.exe's own
// characters included.
test(
  '"command" finds a launcher script on PATH, as npx is, and passes its arguments as written',
  options,
  async (t) => {
    const bin = mkdtempSync(join(tmpdir(), 'sg-bin-'))
    t.after(() => rmSync(bin, { recursive: true, force: true, maxRetries: 10 }))
    if (process.platform === 'win32')
      writeFileSync(join(bin, 'envpeer.cmd'), `@"${node}" "${envPeer}" %*\r\n`)
    else
      writeFileSync(
        join(bin, 'envpeer'),
        `#!/bin/sh\nexec "${node}" "${envPeer}" "$@"\n`,
        { mode: 0o755 },
      )
    // Windows spells it Path; the gateway's environment is a plain object.
    const pathKey =
      Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ??
      'PATH'
    const argv = ['a b', '"quoted"', '100%', 'x&y|z', '^caret', '$HOME', '*']
    const file = writeConfig(
      t,
      {
        port: 0,
        host: '127.0.0.1',
        mcpServers: {
          peer: {
            command: 'envpeer',
            args: [
              ...argv,
              '${env:UPGRADE_ARG}',
              '${UPGRADE_EMPTY:-two words}',
              'end with slash\\',
            ],
            env: { ENV_PEER_VALUE: '${UPGRADE_ARG} / $$HOME' },
            outputTransport: 'streamableHttp',
          },
        },
      },
      'shared config.jsonc',
    )
    const gw = launchGateway(t, ['--config', file], {
      [pathKey]: `${bin}${delimiter}${process.env[pathKey]}`,
      UPGRADE_ARG: 'folder with spaces & more',
      UPGRADE_EMPTY: '',
      ENV_PEER_INHERITED: 'from wrapper',
    })
    await gw.ready()
    const { messages } = await rpc(
      `http://127.0.0.1:${boundPort(gw)}/peer/mcp`,
      initialize(),
    )
    const got = instructions(messages[0])
    assert.deepEqual(got.argv, [
      ...argv,
      'folder with spaces & more',
      'two words',
      'end with slash\\',
    ])
    assert.equal(got.value, 'folder with spaces & more / $HOME')
    assert.equal(got.inherited, 'from wrapper')
  },
)

// A script that forwards its arguments with %*, as npx.cmd does, has cmd.exe
// read them a second time. Arguments that try to end their quotes there, run
// another command, expand a variable or escape the closing quote with
// backslashes still reach the server exactly as written, one argument each.
test(
  '"command" running a launcher script: arguments cannot break out of their quotes',
  options,
  async (t) => {
    const bin = mkdtempSync(join(tmpdir(), 'sg-bin-'))
    t.after(() => rmSync(bin, { recursive: true, force: true, maxRetries: 10 }))
    const marker = join(bin, 'ran')
    if (process.platform === 'win32')
      writeFileSync(join(bin, 'envpeer.cmd'), `@"${node}" "${envPeer}" %*\r\n`)
    else
      writeFileSync(
        join(bin, 'envpeer'),
        `#!/bin/sh\nexec "${node}" "${envPeer}" "$@"\n`,
        { mode: 0o755 },
      )
    const pathKey =
      Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ??
      'PATH'
    const argv = [
      `" & type nul > "${marker}" & "`,
      'x\\\\" --extra',
      'ends\\\\',
      '%OS%',
      '!OS!',
      'last',
    ]
    const { port } = await serve(
      t,
      {
        mcpServers: {
          peer: {
            command: 'envpeer',
            args: argv,
            outputTransport: 'streamableHttp',
          },
        },
      },
      [],
      { [pathKey]: `${bin}${delimiter}${process.env[pathKey]}` },
    )
    const { messages } = await rpc(
      `http://127.0.0.1:${port}/peer/mcp`,
      initialize(),
    )
    assert.deepEqual(instructions(messages[0]).argv, argv)
    assert.equal(existsSync(marker), false, 'an argument ran a command')
  },
)

test('"stdio" runs in a shell, with "env" and "cwd"', options, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'sg-cwd-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 10 }))
  const { port } = await serve(
    t,
    {
      mcpServers: {
        peer: {
          // The shell's own syntax: cmd.exe on Windows.
          stdio: `"${node}" "${envPeer}" "${process.platform === 'win32' ? '%ENV_PEER_VALUE%' : '$ENV_PEER_VALUE'}"`,
          env: { ENV_PEER_VALUE: 'set' },
          cwd,
          outputTransport: 'streamableHttp',
        },
      },
    },
    [],
    { ENV_PEER_INHERITED: 'inherited' },
  )
  const { messages } = await rpc(
    `http://127.0.0.1:${port}/peer/mcp`,
    initialize(),
  )
  assert.deepEqual(instructions(messages[0]), {
    argv: ['set'],
    cwd: realpathSync(cwd),
    value: 'set',
    inherited: 'inherited',
  })
})

test('a remote entry is bridged to stdio by default', options, async (t) => {
  const upstreamPort = await unusedPort()
  const upstream = launchGateway(t, [
    '--stdio',
    peerCommand,
    '--outputTransport',
    'streamableHttp',
    '--port',
    String(upstreamPort),
  ])
  await upstream.ready()
  const file = writeConfig(t, {
    mcpServers: {
      remote: {
        url: `http://127.0.0.1:${upstreamPort}/mcp`,
        type: 'streamable-http',
      },
    },
  })
  const gateway = launchGateway(t, ['--config', file])
  await gateway.ready()
  const reply = await stdioRpc(gateway, initialize())
  assert.equal(reply.result.serverInfo.name, 'mock-server')
  assert.ok(
    logLines(gateway.errors()).includes('  - outputTransport: stdio'),
    'announced on stderr, leaving stdout to the protocol',
  )
})

// --- Health and keys ---

test(
  "health endpoints: the gateway's own at the root, an entry's under its path",
  options,
  async (t) => {
    const { port, gateway } = await serve(t, {
      healthEndpoint: '/healthz',
      mcpServers: { tools: { ...mock, healthEndpoint: ['/ready', '/'] } },
    })
    const status = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        signal: AbortSignal.timeout(requestTimeout(5000)),
      })
      return [response.status, await response.text()]
    }
    assert.deepEqual(await status('/healthz'), [200, 'ok'])
    assert.deepEqual(await status('/tools/ready'), [200, 'ok'])
    assert.deepEqual(
      await status('/tools'),
      [200, 'ok'],
      '"/" is the entry path',
    )
    assert.equal((await status('/ready'))[0], 404)
    assert.equal((await status('/tools/healthz'))[0], 404)
    // Express would answer /tools for "/tools/" too; the listing shows which.
    assert.ok(
      logLines(gateway.output()).includes(
        '  - Health endpoints: /healthz, /tools/ready, /tools',
      ),
      gateway.output(),
    )
  },
)

// The status of an initialize at /tools/mcp, with this key if any.
const post = (port: number, key?: string) =>
  fetch(`http://127.0.0.1:${port}/tools/mcp`, {
    method: 'POST',
    signal: AbortSignal.timeout(requestTimeout(5000)),
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify(initialize()),
  }).then(async (response) => {
    await response.body?.cancel()
    return response.status
  })

test('an "apiKey" in the file locks the entry', options, async (t) => {
  const { port, gateway } = await serve(t, {
    mcpServers: {
      tools: { ...mock, outputTransport: 'streamableHttp', apiKey: 'file-key' },
    },
  })
  assert.equal(await post(port), 401)
  assert.equal(await post(port, 'wrong-key'), 401)
  assert.equal(await post(port, 'file-key'), 200)
  assert.ok(
    logLines(gateway.output()).includes('  - API key: required (1 key)'),
  )
})

test(
  'a shared listener warns once when only some entries have a key',
  options,
  async (t) => {
    const entry = { ...mock, outputTransport: 'streamableHttp' }
    const { port, gateway } = await serve(t, {
      mcpServers: {
        tools: { ...entry, apiKey: 'file-key' },
        open: entry,
        alsoOpen: entry,
      },
    })
    assert.equal(await post(port), 401)
    const { messages } = await rpc(
      `http://127.0.0.1:${port}/open/mcp`,
      initialize(1),
    )
    assert.equal(messages[0].result.serverInfo.name, 'mock-server')
    await gateway.dispose()
    const { stderr } = await outcome(gateway)
    const warnings = logLines(stderr).filter((line) =>
      line.startsWith('WARNING: No API key'),
    )
    assert.equal(warnings.length, 1, stderr)
  },
)

test(
  "--apiKey beside --config is accepted in addition to the file's",
  options,
  async (t) => {
    const { port, gateway } = await serve(
      t,
      {
        mcpServers: {
          tools: {
            ...mock,
            outputTransport: 'streamableHttp',
            apiKey: 'file-key',
          },
        },
      },
      ['--apiKey', 'cli-key'],
    )
    assert.equal(await post(port), 401)
    assert.equal(await post(port, 'file-key'), 200)
    assert.equal(await post(port, 'cli-key'), 200)
    assert.ok(
      logLines(gateway.output()).includes('  - API key: required (2 keys)'),
    )
  },
)

test(
  'an empty --apiKey or --apiKeyFile beside --config is refused, never dropped',
  options,
  async (t) => {
    const file = writeConfig(t, {
      port: await unusedPort(),
      mcpServers: { tools: { ...mock, outputTransport: 'streamableHttp' } },
    })
    for (const [flag, label] of [
      [['--apiKey'], '--apiKey'],
      [['--apiKey', ''], '--apiKey'],
      [['--apiKeyFile', ''], '--apiKeyFile'],
    ] as const) {
      const result = await outcome(
        launchGateway(t, ['--config', file, ...flag]),
      )
      assert.equal(result.code, 1, flag.join(' '))
      assert.ok(
        logLines(result.stderr).includes(
          `Error: ${label} is set but empty; give it a value or leave it out`,
        ),
        `${flag.join(' ')}: ${result.stderr}`,
      )
    }
  },
)

test(
  "one of several servers whose key file can't be read is refused, as that server's error",
  options,
  async (t) => {
    const file = writeConfig(t, {
      port: await unusedPort(),
      mcpServers: {
        open: { ...mock, outputTransport: 'streamableHttp' },
        locked: {
          ...mock,
          outputTransport: 'streamableHttp',
          apiKeyFile: '/nonexistent/keys',
        },
      },
    })
    const result = await outcome(launchGateway(t, ['--config', file]))
    assert.equal(result.code, 1)
    assert.match(
      result.stderr,
      /\[supergateway\] \[locked\] Error: .*\/nonexistent\/keys/,
    )
  },
)

// --- Flags beside --config ---

test(
  'a gateway flag beside --config overrides the file, and says so',
  options,
  async (t) => {
    const port = await unusedPort()
    const file = writeConfig(t, {
      port: 1,
      mcpServers: { tools: { ...mock, outputTransport: 'streamableHttp' } },
    })
    const gateway = launchGateway(t, ['--config', file, '--port', String(port)])
    await gateway.ready()
    const lines = logLines(gateway.output())
    assert.deepEqual(lines.slice(0, 2), [
      `--port ${port} overrides "port": 1 from the config file`,
      'Starting...',
    ])
    assert.ok(lines.includes(`Listening on port ${port}`))
  },
)

test(
  'a server or URL flag beside --config is refused, with where it goes',
  options,
  async (t) => {
    const file = writeConfig(t, {
      port: await unusedPort(),
      mcpServers: { tools: mock },
    })
    const server = `Put the server under "mcpServers" in ${file}`
    const setting = (key: string) =>
      `Set "${key}" in ${file}, on a server or at the top level`
    for (const [flags, hint] of [
      [
        ['--stdio', peerCommand],
        `${server}, with "command" and "args", or "stdio"`,
      ],
      [
        ['--sse', 'http://127.0.0.1:1/sse'],
        `${server}, with "url" and "type": "sse"`,
      ],
      [
        ['--streamableHttp', 'http://127.0.0.1:1/mcp'],
        `${server}, with "url" and "type": "streamableHttp"`,
      ],
      [['--header', 'x-team: core'], setting('headers')],
      [['--toolName', 'add=sum'], setting('toolNames')],
      [['--outputTransport', 'ws'], setting('outputTransport')],
      [['--stateful'], setting('stateful')],
    ] as const) {
      const result = await outcome(
        launchGateway(t, ['--config', file, ...flags]),
      )
      assert.deepEqual(
        result,
        {
          code: 1,
          stdout: '',
          stderr: `${prefix}Error: ${flags[0]} can't be combined with --config. ${hint}\n`,
        },
        flags.join(' '),
      )
    }
  },
)

for (const { label, cors, allowedOrigin } of [
  { label: 'all origins', cors: true, allowedOrigin: '*' },
  {
    label: 'an origin list',
    cors: ['https://client.example'],
    allowedOrigin: 'https://client.example',
  },
  { label: 'no CORS default', cors: undefined, allowedOrigin: null },
]) {
  test(
    `cors: false disables CORS for one entry with ${label}`,
    options,
    async (t) => {
      const { port } = await serve(t, {
        cors,
        mcpServers: {
          private: { ...mock, cors: false },
          inherited: mock,
        },
      })
      for (const [name, expectedOrigin] of [
        ['private', null],
        ['inherited', allowedOrigin],
      ] as const) {
        const response = await fetch(`http://127.0.0.1:${port}/${name}/sse`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://client.example',
            'Access-Control-Request-Method': 'GET',
          },
          signal: AbortSignal.timeout(requestTimeout(5000)),
        })
        await response.body?.cancel()
        assert.ok(response.ok, name)
        assert.equal(
          response.headers.get('access-control-allow-origin'),
          expectedOrigin,
          name,
        )
      }
    },
  )
}

test('a disabled second entry leaves one to run', options, async (t) => {
  const { port } = await serve(t, {
    mcpServers: {
      tools: { ...mock, outputTransport: 'streamableHttp' },
      off: { ...mock, enabled: false },
    },
  })
  const { response } = await rpc(
    `http://127.0.0.1:${port}/tools/mcp`,
    initialize(),
  )
  assert.equal(response.status, 200)
})

// --- Other clients' files ---

test(
  'keys only client apps use are warned about, and the server still runs',
  options,
  async (t) => {
    const { port, gateway } = await serve(t, {
      globalShortcut: 'Cmd+K',
      mcpServers: {
        tools: {
          ...mock,
          outputTransport: 'streamableHttp',
          autoApprove: ['add'],
        },
      },
    })
    assert.deepEqual(
      logLines(gateway.errors()).filter((line) => line.startsWith('Warning:')),
      [
        'Warning: Ignored globalShortcut: it is a setting for the client app, not the gateway',
        'Warning: Ignored mcpServers.tools.autoApprove: it is a setting for the client app, not the gateway',
      ],
    )
    const { response } = await rpc(
      `http://127.0.0.1:${port}/tools/mcp`,
      initialize(),
    )
    assert.equal(response.status, 200)
  },
)

test(
  "a top-level credential meant for a remote entry stays off a local entry's responses",
  options,
  async (t) => {
    const upstreamPort = await unusedPort()
    const upstream = launchGateway(t, [
      '--stdio',
      peerCommand,
      '--outputTransport',
      'streamableHttp',
      '--port',
      String(upstreamPort),
    ])
    await upstream.ready()
    const { port } = await serve(t, {
      outputTransport: 'streamableHttp',
      oauth2Bearer: 'upstream-token',
      headers: { 'X-Upstream-Token': 'upstream-secret', 'x-team': 'core' },
      mcpServers: {
        tools: { ...mock, healthEndpoint: ['/'] },
        remote: {
          url: `http://127.0.0.1:${upstreamPort}/mcp`,
          type: 'streamable-http',
        },
      },
    })
    const response = await fetch(`http://127.0.0.1:${port}/tools`, {
      signal: AbortSignal.timeout(requestTimeout(5000)),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('authorization'), null)
    assert.equal(response.headers.get('x-upstream-token'), null)
    assert.equal(response.headers.get('x-team'), 'core')
  },
)

test(
  'toolNames on a remote entry: listed and called by the new name only',
  options,
  async (t) => {
    const upstreamPort = await unusedPort()
    const upstream = launchGateway(t, [
      '--stdio',
      peerCommand,
      '--outputTransport',
      'streamableHttp',
      '--port',
      String(upstreamPort),
    ])
    await upstream.ready()
    const file = writeConfig(t, {
      mcpServers: {
        remote: {
          url: `http://127.0.0.1:${upstreamPort}/mcp`,
          type: 'streamable-http',
          toolNames: { add: 'sum' },
        },
      },
    })
    const gateway = launchGateway(t, ['--config', file])
    await gateway.ready()
    await stdioRpc(gateway, initialize())
    const listed = await stdioRpc(gateway, {
      jsonrpc: '2.0',
      id: 'list',
      method: 'tools/list',
      params: {},
    })
    const names = listed.result.tools.map((tool: { name: string }) => tool.name)
    assert.ok(names.includes('sum'), names.join())
    assert.ok(!names.includes('add'), names.join())
    const summed = await stdioRpc(gateway, {
      jsonrpc: '2.0',
      id: 'sum',
      method: 'tools/call',
      params: { name: 'sum', arguments: { a: 2, b: 3 } },
    })
    assert.equal(summed.result.content[0].text, 'The sum of 2 and 3 is 5.')
    const old = await stdioRpc(gateway, {
      jsonrpc: '2.0',
      id: 'old',
      method: 'tools/call',
      params: { name: 'add', arguments: { a: 2, b: 3 } },
    })
    assert.equal(old.error.message, 'Unknown tool: add')
    assert.ok(
      logLines(gateway.errors()).includes('  - toolNames: add → sum'),
      gateway.errors(),
    )
  },
)

test(
  '--toolName on the command line: listed and called by the new name only',
  options,
  async (t) => {
    const upstreamPort = await unusedPort()
    const upstream = launchGateway(t, [
      '--stdio',
      peerCommand,
      '--outputTransport',
      'streamableHttp',
      '--port',
      String(upstreamPort),
    ])
    await upstream.ready()
    const gateway = launchGateway(t, [
      '--streamableHttp',
      `http://127.0.0.1:${upstreamPort}/mcp`,
      '--toolName',
      'add=sum',
    ])
    await gateway.ready()
    await stdioRpc(gateway, initialize())
    const listed = await stdioRpc(gateway, {
      jsonrpc: '2.0',
      id: 'list',
      method: 'tools/list',
      params: {},
    })
    const names = listed.result.tools.map((tool: { name: string }) => tool.name)
    assert.ok(names.includes('sum'), names.join())
    assert.ok(!names.includes('add'), names.join())
    const summed = await stdioRpc(gateway, {
      jsonrpc: '2.0',
      id: 'sum',
      method: 'tools/call',
      params: { name: 'sum', arguments: { a: 2, b: 3 } },
    })
    assert.equal(summed.result.content[0].text, 'The sum of 2 and 3 is 5.')
    const old = await stdioRpc(gateway, {
      jsonrpc: '2.0',
      id: 'old',
      method: 'tools/call',
      params: { name: 'add', arguments: { a: 2, b: 3 } },
    })
    assert.equal(old.error.message, 'Unknown tool: add')
    assert.ok(
      logLines(gateway.errors()).includes('  - toolNames: add → sum'),
      gateway.errors(),
    )
  },
)

for (const flag of ['--printConfig', '--checkConfig']) {
  test(
    flag + ' finishes a report larger than a pipe before exiting',
    options,
    async (t) => {
      const path = '/' + 'x'.repeat(512 * 1024)
      const file = writeConfig(t, {
        mcpServers: { tools: { command: 'node', path } },
      })
      const result = await outcome(launchGateway(t, ['--config', file, flag]))
      assert.equal(result.code, 0)
      assert.ok(
        result.stdout.length > path.length,
        'incomplete report of ' + result.stdout.length + ' characters',
      )
      if (flag === '--printConfig') {
        assert.equal(JSON.parse(result.stdout).mcpServers.tools.path, path)
      } else {
        assert.equal(
          result.stdout,
          file + ' is valid: 1 server\n  ' + path + '  tools (sse)\n',
        )
      }
    },
  )
}
