import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig, type Config } from '../src/config/configFile.js'
import { cliForEntry } from '../src/config/cliConfig.js'
import { printableConfig } from '../src/config/printableConfig.js'

// The process and session settings of a config file: how each is read, where
// each applies, and what reaches each server. Every setting that can do
// nothing where it is set is an error saying why.

const FILE = 'servers.json'
const local = { command: 'node', args: ['server.js'] }
const remote = { url: 'https://example.com/mcp', type: 'streamableHttp' }
const sse = { ...local, outputTransport: 'sse' }
const http = { ...local, outputTransport: 'streamableHttp' }

const text = (servers: unknown, top: Record<string, unknown> = {}) =>
  JSON.stringify({ ...top, mcpServers: servers }, null, 2)

const configOf = (servers: unknown, top: Record<string, unknown> = {}) => {
  const loaded = loadConfig(FILE, text(servers, top), {})
  assert.ok('config' in loaded, JSON.stringify(loaded))
  return loaded.config
}

// The error, without where in the file it points.
const errorOf = (servers: unknown, top: Record<string, unknown> = {}) => {
  const loaded = loadConfig(FILE, text(servers, top), {})
  assert.ok('error' in loaded, `expected an error for ${text(servers, top)}`)
  return loaded.error.replace(/^Error: servers\.json:\d+:\d+: /, '')
}

const run = (config: Config, name = 'a') =>
  cliForEntry(
    config,
    config.entries.find((e) => e.name === name)!,
    [],
    [],
  )

test('each setting is read and checked as its kind', () => {
  for (const [key, value, message] of [
    ['processSharing', 'some', 'Expected one of "none", "sequential", "all"'],
    [
      'processSharing',
      'apiKey',
      '"apiKey" is reserved for a later release. Use "none", "sequential" or "all"',
    ],
    ['maxProcesses', 0, 'Expected a whole number of at least 1'],
    ['minProcesses', -1, 'Expected a whole number of at least 0'],
    ['processIdleTimeout', 0, 'Expected a whole number of at least 1'],
    ['processStartTimeout', 0, 'Expected a whole number of at least 1'],
    ['maxSessions', 0, 'Expected a whole number of at least 1'],
    ['requestTimeout', 0, 'Expected a whole number of at least 1'],
  ] as const)
    assert.equal(
      errorOf({ a: { ...sse, [key]: value } }),
      `mcpServers.a.${key}: ${message}`,
      `${key}: ${value}`,
    )
  // A combined server's own, by where it is.
  assert.equal(
    errorOf({
      a: {
        outputTransport: 'sse',
        mcpServers: { m: { ...local, maxProcesses: 0 } },
      },
    }),
    'mcpServers.a.mcpServers.m.maxProcesses: Expected a whole number of at least 1',
  )
})

test('without these settings, a server runs as before they existed', () => {
  const config = configOf({ a: sse, r: { ...remote, outputTransport: 'sse' } })
  for (const name of ['a', 'r']) {
    const entry = run(config, name)
    assert.equal('processes' in entry, false)
    assert.equal('limits' in entry, false)
  }
})

test('a local server gets its process settings, a remote one has none to get', () => {
  const settings = {
    processSharing: 'sequential',
    maxProcesses: 4,
    minProcesses: 1,
    processIdleTimeout: 60000,
    processStartTimeout: 20000,
  }
  assert.deepEqual(
    run(configOf({ a: { ...http, ...settings } })).processes,
    settings,
  )
  // Top-level ones are defaults: the local server takes them, the remote
  // one is left out of them.
  const config = configOf(
    { a: http, r: { ...remote, outputTransport: 'sse' } },
    { processSharing: 'all', maxProcesses: 2 },
  )
  assert.deepEqual(run(config).processes, {
    processSharing: 'all',
    maxProcesses: 2,
  })
  assert.equal('processes' in run(config, 'r'), false)
})

test("a combined server's settings are its own, then its entry's, then the top level's", () => {
  const config = configOf(
    {
      a: {
        outputTransport: 'streamableHttp',
        processSharing: 'all',
        minProcesses: 1,
        mcpServers: {
          own: { ...local, processSharing: 'sequential', maxProcesses: 3 },
          inherits: local,
          far: remote,
        },
      },
    },
    { processStartTimeout: 9000 },
  )
  const members = run(config).members!
  assert.deepEqual(members[0].processes, {
    processSharing: 'sequential',
    maxProcesses: 3,
    minProcesses: 1,
    processStartTimeout: 9000,
  })
  assert.deepEqual(members[1].processes, {
    processSharing: 'all',
    minProcesses: 1,
    processStartTimeout: 9000,
  })
  assert.equal('processes' in members[2], false)
  // --printConfig shows a combined server's own settings where they are.
  const printed = printableConfig(config) as {
    mcpServers: { a: { mcpServers: Record<string, Record<string, unknown>> } }
  }
  assert.equal(printed.mcpServers.a.mcpServers.own.processSharing, 'sequential')
  assert.equal(printed.mcpServers.a.mcpServers.own.maxProcesses, 3)
  assert.equal(
    'processSharing' in printed.mcpServers.a.mcpServers.inherits,
    false,
  )
})

test("an entry's own process settings are its options, printed after its server", () => {
  // As --printConfig writes it, key by key: only a combined server's are
  // the server's own.
  assert.equal(
    JSON.stringify(
      printableConfig(configOf({ a: { ...http, maxProcesses: 2 } })),
    ),
    JSON.stringify({
      mcpServers: {
        a: {
          command: 'node',
          args: ['server.js'],
          outputTransport: 'streamableHttp',
          maxProcesses: 2,
        },
      },
    }),
  )
})

test('the URL limits reach the entry, its own or the top level', () => {
  const config = configOf(
    {
      a: { ...http, stateful: true, maxProcesses: 2 },
      b: { ...sse, maxSessions: 3 },
    },
    { requestTimeout: 30000 },
  )
  assert.deepEqual(run(config).limits, { requestTimeout: 30000 })
  assert.deepEqual(run(config, 'b').limits, {
    maxSessions: 3,
    requestTimeout: 30000,
  })
})

const doesNotApply = (
  servers: unknown,
  key: string,
  reason: string,
  at = 'mcpServers.a',
) =>
  assert.equal(errorOf(servers), `${at}.${key}: Does not apply here: ${reason}`)

test('a remote server has no process to manage', () => {
  doesNotApply(
    { a: { ...remote, outputTransport: 'sse', maxProcesses: 2 } },
    'maxProcesses',
    'it reaches a remote server, so there is no server process to manage',
  )
  // On a combined server, and on a combined entry of remote servers only.
  doesNotApply(
    {
      a: {
        outputTransport: 'sse',
        mcpServers: { far: { ...remote, processSharing: 'all' } },
      },
    },
    'processSharing',
    'it reaches a remote server, so there is no server process to manage',
    'mcpServers.a.mcpServers.far',
  )
  doesNotApply(
    {
      a: {
        outputTransport: 'sse',
        processSharing: 'all',
        mcpServers: { far: remote },
      },
    },
    'processSharing',
    'it reaches a remote server, so there is no server process to manage',
  )
})

test('processes are kept ready in every sharing mode, within the maximum', () => {
  // Without sharing they are spares: each goes to one client (#433).
  for (const sharing of [{}, { processSharing: 'none' }])
    assert.equal(
      run(configOf({ a: { ...sse, ...sharing, minProcesses: 1 } })).processes
        ?.minProcesses,
      1,
    )
  assert.equal(
    errorOf({
      a: { ...sse, processSharing: 'none', minProcesses: 3, maxProcesses: 2 },
    }),
    `mcpServers.a.minProcesses: Can't be more than "maxProcesses" (2)`,
  )
  // Each condition on its own: no maximum, within it, above it.
  configOf({ a: { ...sse, processSharing: 'all', minProcesses: 2 } })
  configOf({
    a: { ...sse, processSharing: 'all', minProcesses: 2, maxProcesses: 2 },
  })
  assert.equal(
    errorOf({
      a: { ...sse, processSharing: 'all', minProcesses: 3, maxProcesses: 2 },
    }),
    `mcpServers.a.minProcesses: Can't be more than "maxProcesses" (2)`,
  )
})

test('an idle limit applies only where processes outlive a client', () => {
  doesNotApply(
    { a: { ...sse, processSharing: 'all', processIdleTimeout: 5 } },
    'processIdleTimeout',
    'only "processSharing": "sequential" keeps idle processes',
  )
  configOf({
    a: { ...sse, processSharing: 'sequential', processIdleTimeout: 5 },
  })
  // These apply in every mode.
  for (const key of ['maxProcesses', 'processStartTimeout'])
    configOf({ a: { ...sse, [key]: 5 } })
})

test('the process tuning keys of the 4.5.0 release candidates are unknown keys', () => {
  for (const key of [
    'processMaxMemory',
    'processRestart',
    'processMaxRequests',
    'processMaxAge',
    'maxQueuedRequests',
    'queueTimeout',
    'processStopTimeout',
  ]) {
    // On an entry, at the top level, and on a combined server, as any key
    // the gateway does not know.
    assert.match(
      errorOf({ a: { ...http, maxProcesses: 1, [key]: 1 } }),
      new RegExp(`^mcpServers\\.a\\.${key}: Unknown key "${key}"\\.`),
    )
    assert.match(
      errorOf({ a: { ...http, maxProcesses: 1 } }, { [key]: 1 }),
      new RegExp(`^${key}: Unknown key "${key}"\\.`),
    )
    assert.match(
      errorOf({
        a: {
          outputTransport: 'streamableHttp',
          mcpServers: { m: { ...local, [key]: 1 } },
        },
      }),
      new RegExp(
        `^mcpServers\\.a\\.mcpServers\\.m\\.${key}: Unknown key "${key}"\\.`,
      ),
    )
  }
})

test('a session limit needs sessions', () => {
  for (const served of [
    sse,
    { ...local, outputTransport: 'ws' },
    { ...http, stateful: true },
  ])
    configOf({ a: { ...served, maxSessions: 2 } })
  configOf({ a: { ...http, maxSessions: 2 } }, { stateful: true })
  doesNotApply(
    { a: { ...http, maxSessions: 2 } },
    'maxSessions',
    'only SSE, WebSocket and stateful Streamable HTTP have sessions',
  )
})

test('a request timeout applies wherever requests are served', () => {
  configOf({ a: { ...http, requestTimeout: 1 } })
  configOf({ a: { ...sse, requestTimeout: 1 } })
  configOf({ a: { ...remote, outputTransport: 'sse', requestTimeout: 1 } })
})

test('a server on stdio belongs to the client that started the gateway', () => {
  for (const key of ['processSharing', 'maxSessions'])
    assert.equal(
      errorOf({
        a: {
          ...remote,
          outputTransport: 'stdio',
          [key]: key === 'processSharing' ? 'all' : 1,
        },
      }),
      `mcpServers.a.${key}: The client that starts the gateway owns a server served on stdio, so this does not apply. It applies to servers served over SSE, WebSocket or Streamable HTTP`,
    )
  // Top-level defaults pass it by, and apply to the servers that can take them.
  configOf(
    { a: { ...remote, outputTransport: 'stdio' }, b: sse },
    { processSharing: 'all', requestTimeout: 5 },
  )
})

test('a top-level setting must apply to some server', () => {
  const nowhere =
    'Applies to no server in this file. Set it on the servers it is for, or check "processSharing" and how they are served'
  for (const [top, key] of [
    [{ processIdleTimeout: 5 }, 'processIdleTimeout'],
    [{ maxSessions: 2 }, 'maxSessions'],
    // Spares come only from a server's own minProcesses (#505): a top-level
    // one passes an unshared server by, as it always did.
    [{ minProcesses: 1 }, 'minProcesses'],
  ] as const)
    assert.equal(
      errorOf(
        { r: { ...remote, outputTransport: 'streamableHttp' }, a: http },
        top,
      ),
      `${key}: ${nowhere}`,
      key,
    )
  // With only a remote server, process settings have nothing to apply to.
  assert.equal(
    errorOf(
      { r: { ...remote, outputTransport: 'sse' } },
      { processSharing: 'all' },
    ),
    `processSharing: ${nowhere}`,
  )
  // Set over by every server it could apply to: it applies to none.
  assert.equal(
    errorOf({ a: { ...sse, maxSessions: 3 } }, { maxSessions: 2 }),
    `maxSessions: ${nowhere}`,
  )
  // Used by one server and passed by for another: fine, and only the one
  // it applies to has it.
  const passed = configOf(
    { a: { ...sse, processSharing: 'sequential' }, b: sse },
    { processIdleTimeout: 5 },
  )
  assert.equal(run(passed, 'a').processes?.processIdleTimeout, 5)
  assert.equal(run(passed, 'b').processes?.processIdleTimeout, undefined)
  // The same for a top-level minProcesses: the shared server keeps one
  // ready, the unshared one starts none up front (#505 must not change it).
  const kept = configOf(
    { a: { ...sse, processSharing: 'sequential' }, b: sse },
    { minProcesses: 1 },
  )
  assert.equal(run(kept, 'a').processes?.minProcesses, 1)
  assert.equal(run(kept, 'b').processes?.minProcesses, undefined)
  // Nor does an entry's own for its unshared members.
  const members = run(
    configOf({
      a: {
        outputTransport: 'sse',
        minProcesses: 1,
        mcpServers: {
          shared: { ...local, processSharing: 'all' },
          unshared: local,
        },
      },
    }),
  ).members!
  assert.equal(members[0].processes?.minProcesses, 1)
  assert.equal(members[1].processes?.minProcesses, undefined)
  // An entry's minProcesses that none of its members can keep is refused,
  // as it was; the reason now names spares too.
  assert.match(
    errorOf({
      a: {
        outputTransport: 'sse',
        minProcesses: 1,
        mcpServers: { one: local, two: local },
      },
    }),
    /^mcpServers\.a\.minProcesses: .*none can be kept ready\. Use "sequential" or "all", or set minProcesses on the server itself for spare processes/,
  )
  // Set by an entry, a combined server takes it as its own default.
  configOf({
    a: {
      outputTransport: 'sse',
      processSharing: 'all',
      mcpServers: { near: local },
    },
  })
})
