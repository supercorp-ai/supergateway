// Inputs accepted by the published 4.4.0 CLI. Both processes get the same
// file, argv and upstream server. Never resolve a candidate through src/.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { startGuardedMcp, type GuardedMcpServer } from './guarded-mcp-server.js'
import { startOAuthServer } from './oauth-server.js'

const execute = promisify(execFile)

export function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  return { file: join(dir, 'shared config.jsonc'), store: join(dir, 'tokens') }
}

export async function through(
  entry: string,
  args: string[],
  store: string,
  name: string,
) {
  const client = new Client({ name: 'legacy-cli', version: '1' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, ...args],
    stderr: 'pipe',
    env: { SUPERGATEWAY_OAUTH_DIR: store },
  })
  let log = ''
  transport.stderr!.on('data', (chunk) => {
    log += chunk
  })
  try {
    await client.connect(transport, { timeout: 15000 })
    const { tools } = await client.listTools()
    const result = await client.callTool({ name, arguments: {} })
    assert.equal(result.isError ?? false, false)
    return { names: tools.map((tool) => tool.name), content: result.content }
  } catch (e) {
    throw new Error(log, { cause: e })
  } finally {
    await client.close()
  }
}

export async function workingConfigs(
  t: TestContext,
  baseline: string,
  candidate: string,
) {
  const { file, store } = workspace(t)
  const as = await startOAuthServer({ clients: { svc: 'fixture-secret' } })
  t.after(() => as.close())
  let credential: string | undefined
  const mcp = await startGuardedMcp(
    (token) => token === credential,
    () => 'Bearer',
    (token) => token ?? 'public',
  )
  t.after(() => mcp.close())
  const remote = { url: mcp.origin + '/mcp', type: 'http' }
  const service = {
    issuer: as.issuer,
    grant: 'client_credentials',
    clientId: 'svc',
    clientSecret: 'fixture-secret',
  }
  for (const sample of [
    {
      label: 'client-owned settings on a public server',
      server: {
        ...remote,
        oauth: { client_id: 'client', extra: true, valueOf: 'client' },
      },
    },
    {
      label: 'fields the gateway does not understand',
      server: { ...remote, oauth: { loginMethod: 'external', scopes: 42 } },
    },
    {
      label: 'client stores a string instead of a settings object',
      server: { ...remote, oauth: 'client-managed' },
    },
    {
      label: 'a configured service still works without a challenge',
      server: { ...remote, oauth: service },
    },
    {
      label: 'inherited fixed token',
      top: { oauth: {}, oauth2Bearer: 'fixed' },
      server: { ...remote, toolNames: { whoami: 'identity' } },
      token: 'fixed',
      name: 'identity',
    },
    {
      label: 'SSE header with a client OAuth block',
      server: {
        url: mcp.origin + '/sse',
        type: 'sse',
        headers: { Authorization: 'Bearer static' },
        oauth: { clientId: 'client' },
      },
      token: 'static',
    },
    {
      label: 'combined member with a fixed token',
      server: {
        outputTransport: 'stdio',
        mcpServers: {
          far: {
            ...remote,
            oauth: true,
            oauth2Bearer: 'member',
            toolPrefix: 'far_',
          },
        },
      },
      token: 'member',
      name: 'far_whoami',
    },
    {
      label: 'entry opts out of inherited OAuth',
      top: { oauth: service },
      server: { ...remote, oauth: false },
    },
  ]) {
    credential = sample.token
    const name = sample.name ?? 'whoami'
    writeFileSync(
      file,
      '// ' +
        sample.label +
        '\n' +
        JSON.stringify({
          ...sample.top,
          mcpServers: { remote: sample.server },
        }),
    )
    const args = ['--config', file]
    const was = await through(baseline, args, store, name)
    assert.ok(was.names.includes(name), sample.label)
    assert.deepEqual(
      was.content,
      [{ type: 'text', text: credential ?? 'public' }],
      sample.label,
    )
    assert.deepEqual(
      await through(candidate, args, store, name),
      was,
      sample.label,
    )
    assert.equal(mcp.refused, 0, sample.label)
    assert.equal(as.requests.length, 0, sample.label)
    assert.equal(existsSync(store), false, sample.label)
  }
}

export async function fixedFlags(
  t: TestContext,
  baseline: string,
  candidate: string,
) {
  const { store } = workspace(t)
  const mcp = await startGuardedMcp(
    (token) => token === 'legacy',
    () => 'Bearer',
    (token) => token,
  )
  t.after(() => mcp.close())
  for (const args of [
    ['--streamableHttp', mcp.origin + '/mcp', '--oauth2Bearer', 'legacy'],
    ['--sse', mcp.origin + '/sse', '--header', 'Authorization: Bearer legacy'],
  ]) {
    const was = await through(baseline, args, store, 'whoami')
    assert.deepEqual(was.content, [{ type: 'text', text: 'legacy' }])
    assert.deepEqual(await through(candidate, args, store, 'whoami'), was)
  }
  assert.equal(mcp.refused, 0)
  assert.equal(existsSync(store), false)
}

export async function challenged(
  t: TestContext,
  baseline: string,
  candidate: string,
) {
  const { file, store } = workspace(t)
  let mcp: GuardedMcpServer
  const as = await startOAuthServer({
    clients: { svc: 'fixture-secret' },
    prmChange: (prm) => ({ ...prm, resource: mcp.origin }),
  })
  t.after(() => as.close())
  mcp = await startGuardedMcp(
    (token) => token !== undefined && as.valid.has(token),
    () =>
      'Bearer resource_metadata="' +
      as.origin +
      '/.well-known/oauth-protected-resource/mcp"',
    () => 'service',
  )
  t.after(() => mcp.close())
  writeFileSync(
    file,
    JSON.stringify({
      mcpServers: {
        remote: {
          url: mcp.origin + '/mcp',
          type: 'http',
          oauth: {
            grant: 'client_credentials',
            issuer: as.issuer,
            clientId: 'svc',
            clientSecret: 'fixture-secret',
          },
        },
      },
    }),
  )
  const args = ['--config', file]
  await assert.rejects(
    through(baseline, args, store, 'whoami'),
    /401|unauthorized/i,
  )
  assert.ok(
    mcp.refused > 0,
    'the baseline must reach the upstream and be refused',
  )
  assert.equal(as.requests.length, 0)
  assert.equal(mcp.initializes, 0)
  const refused = mcp.refused
  const result = await through(candidate, args, store, 'whoami')
  assert.ok(mcp.refused > refused)
  assert.equal(as.grants.client_credentials, 1)
  assert.deepEqual(result.content, [{ type: 'text', text: 'service' }])
}

export async function printed(
  t: TestContext,
  baseline: string,
  candidate: string,
) {
  const { file } = workspace(t)
  writeFileSync(
    file,
    JSON.stringify({
      port: 8000,
      apiKey: 'private-key',
      cors: true,
      mcpServers: {
        local: {
          command: 'node',
          args: ['server with spaces.js'],
          env: { NAME: 'private-variable' },
          outputTransport: 'streamableHttp',
          stateful: true,
        },
        remote: {
          url: 'http://127.0.0.1:1/mcp?token=private-query',
          type: 'http',
          oauth2Bearer: 'private-bearer',
          headers: { 'X-Group': 'one' },
        },
      },
    }),
  )
  const config = ['--config', file, '--port', '9001']
  const run = async (entry: string, args: string[]) =>
    execute(process.execPath, [entry, ...args], { timeout: 15000 })
  const check = await run(baseline, [...config, '--checkConfig'])
  assert.match(check.stdout, /is valid: 2 servers/)
  assert.deepEqual(await run(candidate, [...config, '--checkConfig']), check)
  for (const args of [
    config,
    [
      '--stdio',
      'node server.js',
      '--tools',
      '--stateful',
      '--outputTransport',
      'streamableHttp',
      '--sessionTimeout',
      '3210',
    ],
    [
      '--streamableHttp=http://127.0.0.1:1/mcp',
      '--header',
      'x-team: abc',
      '--oauth2Bearer',
      'private-bearer',
      '--toolName',
      'old=new',
    ],
    [
      '--sse',
      'http://127.0.0.1:1/sse',
      '--header',
      'Authorization: Bearer private-token',
      '--header',
      'x-name: a:b',
    ],
  ]) {
    const flags = [...args, '--printConfig']
    const was = await run(baseline, flags)
    const now = await run(candidate, flags)
    assert.doesNotMatch(now.stdout + now.stderr, /private-/)
    assert.deepEqual(
      JSON.parse(now.stdout),
      JSON.parse(was.stdout),
      args.join(' '),
    )
    assert.equal(now.stderr, was.stderr)
  }
}

export async function sharedReports(
  t: TestContext,
  baseline: string,
  candidate: string,
) {
  const { file } = workspace(t)
  writeFileSync(
    file,
    JSON.stringify({
      oauth: 'private-secret',
      mcpServers: {
        remote: {
          url: 'http://127.0.0.1:1/mcp',
          type: 'http',
          oauth: { clientId: 'client', clientSecret: 'private-secret' },
        },
      },
    }),
  )
  const observe = async (entry: string) => {
    const run = (flag: string) =>
      execute(process.execPath, [entry, '--config', file, flag], {
        timeout: 15000,
      })
    const printed = await run('--printConfig')
    const checked = await run('--checkConfig')
    assert.doesNotMatch(
      printed.stdout + printed.stderr + checked.stdout + checked.stderr,
      /private-secret/,
    )
    assert.equal(checked.stderr, printed.stderr)
    const { oauth: clientValue, ...config } = JSON.parse(printed.stdout)
    const { oauth, ...remote } = config.mcpServers.remote
    config.mcpServers.remote = remote
    return {
      checked: checked.stdout,
      config,
      oauth,
      clientValue,
      warning: printed.stderr,
    }
  }
  return [await observe(baseline), await observe(candidate)] as const
}
