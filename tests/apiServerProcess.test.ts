import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocket } from 'ws'
import {
  startSupergateway,
  type SupergatewayFlags,
  type SupergatewayOptions,
  type Logger,
} from 'supergateway'
import { initialize, rpc } from './helpers/gateway-process.js'

// serverProcess: each client's server process gets its own env, and
// processes are shared or reused only between clients with the same key.

const whoami = {
  command: process.execPath,
  args: ['tests/helpers/whoami-peer.mjs'],
}
const whoamiCommand = `"${process.execPath}" tests/helpers/whoami-peer.mjs`
const options = { timeout: 30000 }
const local = { port: 0, host: '127.0.0.1' }

const started = async (
  t: { after: (fn: () => Promise<void>) => void },
  flags: SupergatewayFlags,
  hooks: SupergatewayOptions,
) => {
  const gateway = await startSupergateway(flags, hooks)
  t.after(() => gateway.close())
  return gateway
}

// The user a request is for, by its header; their token as the env.
const perUser: SupergatewayOptions['serverProcess'] = ({ headers }) => {
  const user = headers['x-user'] as string | undefined
  return user ? { env: { ENV_PEER_VALUE: `token-of-${user}` } } : undefined
}

type Me = { pid: number; value: string | null }

const post = async (url: string, body: object, headers: object = {}) => {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  const json = text.startsWith('{')
    ? JSON.parse(text)
    : JSON.parse(/data: (.*)/.exec(text)![1])
  return { response, json }
}

// Who served an initialize: its instructions.
const initializedBy = async (url: string, user?: string): Promise<Me> => {
  const { json } = await post(url, initialize(), user ? { 'x-user': user } : {})
  return JSON.parse(json.result.instructions)
}

test(
  "stateless: each request's process gets its client's env, or none",
  options,
  async (t) => {
    const gateway = await started(
      t,
      { stdio: whoamiCommand, outputTransport: 'streamableHttp', ...local },
      { serverProcess: perUser },
    )
    const url = gateway.servers[0].url!
    assert.equal((await initializedBy(url, 'ann')).value, 'token-of-ann')
    assert.equal((await initializedBy(url, 'bob')).value, 'token-of-bob')
    assert.equal((await initializedBy(url)).value, null)
  },
)

test(
  "stateful, SSE and WebSocket sessions start with their client's env",
  options,
  async (t) => {
    const gateway = await started(
      t,
      {
        ...local,
        config: {
          mcpServers: {
            http: {
              ...whoami,
              outputTransport: 'streamableHttp',
              stateful: true,
            },
            events: { ...whoami, outputTransport: 'sse' },
            socket: { ...whoami, outputTransport: 'ws' },
          },
        },
      },
      { serverProcess: perUser },
    )
    const [http, events, socket] = gateway.servers
    assert.equal((await initializedBy(http.url!, 'ann')).value, 'token-of-ann')

    // SSE: the session's process is started when the stream opens.
    const stream = await fetch(events.url!, { headers: { 'x-user': 'bob' } })
    const reader = stream.body!.getReader()
    const endpoint = /data: (.*)/.exec(
      new TextDecoder().decode((await reader.read()).value),
    )![1]
    const base = `http://127.0.0.1:${gateway.port}`
    await fetch(`${base}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-user': 'bob' },
      body: JSON.stringify(initialize()),
    })
    let text = ''
    while (!text.includes('instructions'))
      text += new TextDecoder().decode((await reader.read()).value)
    const answer = JSON.parse(/data: (\{.*\})/.exec(text)![1])
    assert.equal(JSON.parse(answer.result.instructions).value, 'token-of-bob')
    await reader.cancel()

    // WebSocket: the upgrade request is the client's.
    const ws = new WebSocket(socket.url!, { headers: { 'x-user': 'cy' } })
    await new Promise((resolve, reject) =>
      ws.once('open', resolve).once('error', reject),
    )
    const reply = new Promise<string>((resolve) =>
      ws.once('message', (data) => resolve(String(data))),
    )
    ws.send(JSON.stringify(initialize()))
    assert.equal(
      JSON.parse(JSON.parse(await reply).result.instructions).value,
      'token-of-cy',
    )
    ws.close()
  },
)

test(
  "a 2026-07-28 request's process gets its client's env",
  options,
  async (t) => {
    const gateway = await started(
      t,
      { stdio: whoamiCommand, outputTransport: 'streamableHttp', ...local },
      { serverProcess: perUser },
    )
    const call = (user: string) =>
      post(
        gateway.servers[0].url!,
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'whoami',
            arguments: {},
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' },
            },
          },
        },
        {
          'x-user': user,
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': 'whoami',
        },
      )
    const { json } = await call('dee')
    assert.equal(JSON.parse(json.result.content[0].text).value, 'token-of-dee')
  },
)

test(
  'a shared process is shared only within a key; with no key, within the same env',
  options,
  async (t) => {
    const sharing = (serverProcess: SupergatewayOptions['serverProcess']) =>
      started(
        t,
        {
          ...local,
          config: {
            mcpServers: {
              a: {
                ...whoami,
                outputTransport: 'streamableHttp',
                processSharing: 'all',
              },
            },
          },
        },
        { serverProcess },
      )
    // By env: ann twice on one process, bob on another.
    const byEnv = (await sharing(perUser)).servers[0].url!
    const [ann, again, bob] = [
      await initializedBy(byEnv, 'ann'),
      await initializedBy(byEnv, 'ann'),
      await initializedBy(byEnv, 'bob'),
    ]
    assert.equal(ann.pid, again.pid)
    assert.notEqual(ann.pid, bob.pid)
    assert.deepEqual([ann.value, bob.value], ['token-of-ann', 'token-of-bob'])

    // By a team key: ann and bob share their team's process, with the env of
    // the first of them to start it.
    const byTeam = (
      await sharing(({ headers }) => ({
        key: 'team-1',
        env: { ENV_PEER_VALUE: `token-of-${headers['x-user']}` },
      }))
    ).servers[0].url!
    const first = await initializedBy(byTeam, 'ann')
    const second = await initializedBy(byTeam, 'bob')
    assert.equal(first.pid, second.pid)
    assert.equal(second.value, 'token-of-ann')
  },
)

test(
  'combined servers start with the env; a remote server has none to take',
  options,
  async (t) => {
    const combined = await started(
      t,
      {
        ...local,
        config: {
          mcpServers: {
            both: {
              outputTransport: 'streamableHttp',
              mcpServers: {
                a: whoami,
                b: { url: 'http://127.0.0.1:1/mcp', type: 'http' },
              },
            },
          },
        },
      },
      { serverProcess: perUser },
    )
    const url = combined.servers[0].url!
    const { response } = await rpc(url, initialize())
    assert.equal(response.status, 200)
    const { json } = await post(
      url,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'whoami', arguments: {} },
      },
      { 'x-user': 'eve' },
    )
    assert.equal(JSON.parse(json.result.content[0].text).value, 'token-of-eve')

    const upstream = await started(
      t,
      { stdio: whoamiCommand, outputTransport: 'streamableHttp', ...local },
      {},
    )
    const remote = await started(
      t,
      {
        streamableHttp: upstream.servers[0].url,
        outputTransport: 'streamableHttp',
        ...local,
      },
      { serverProcess: perUser },
    )
    assert.equal(
      (await initializedBy(remote.servers[0].url!, 'fay')).value,
      null,
    )
  },
)

test(
  'a serverProcess hook that throws refuses with 500; its error goes to the logger',
  options,
  async (t) => {
    const lines: string[] = []
    const logger: Logger = {
      info: () => {},
      error: (...args) => lines.push(args.map(String).join(' ')),
    }
    const gateway = await started(
      t,
      { stdio: whoamiCommand, outputTransport: 'streamableHttp', ...local },
      {
        logger,
        serverProcess: () => {
          throw new Error('vault down')
        },
      },
    )
    const { response, messages } = await rpc(
      gateway.servers[0].url!,
      initialize(),
    )
    assert.equal(response.status, 500)
    assert.deepEqual(messages, [
      {
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'The server process could not be prepared',
        },
        id: null,
      },
    ])
    assert.ok(
      lines.some((line) =>
        /The serverProcess hook failed: .*vault down/.test(line),
      ),
    )
  },
)

test(
  'a key alone shares by key, {} changes nothing, and env in any order is one key',
  options,
  async (t) => {
    const sharing = (serverProcess: SupergatewayOptions['serverProcess']) =>
      started(
        t,
        {
          ...local,
          config: {
            mcpServers: {
              a: {
                ...whoami,
                outputTransport: 'streamableHttp',
                processSharing: 'all',
              },
            },
          },
        },
        { serverProcess },
      )
    // A key, no env: the processes are the key's, started as without the hook.
    const byKey = (
      await sharing(({ headers }) => ({ key: headers['x-user'] as string }))
    ).servers[0].url!
    const [ann, bob] = [
      await initializedBy(byKey, 'ann'),
      await initializedBy(byKey, 'bob'),
    ]
    assert.notEqual(ann.pid, bob.pid)
    assert.equal(ann.value, null)
    // {}: as without the hook, one shared process for everyone, whether the
    // hook answered {} or nothing.
    const nothing = (
      await sharing(({ headers }) =>
        headers['x-user'] === 'ann' ? {} : undefined,
      )
    ).servers[0].url!
    assert.equal(
      (await initializedBy(nothing, 'ann')).pid,
      (await initializedBy(nothing, 'bob')).pid,
    )
    // The same env, written in another order: the same key.
    const ordered = (
      await sharing(({ headers }) =>
        headers['x-user'] === 'ann'
          ? { env: { Z_VAR: '1', ENV_PEER_VALUE: 't', A_VAR: '2' } }
          : { env: { A_VAR: '2', Z_VAR: '1', ENV_PEER_VALUE: 't' } },
      )
    ).servers[0].url!
    assert.equal(
      (await initializedBy(ordered, 'ann')).pid,
      (await initializedBy(ordered, 'bob')).pid,
    )
  },
)

test(
  "servers combined on the 2026-07-28 path start with the client's env",
  options,
  async (t) => {
    const gateway = await started(
      t,
      {
        ...local,
        config: {
          mcpServers: {
            both: {
              outputTransport: 'streamableHttp',
              mcpServers: {
                a: {
                  command: process.execPath,
                  args: ['tests/helpers/modern-whoami-peer.mjs'],
                },
              },
            },
          },
        },
      },
      { serverProcess: perUser },
    )
    const { Client, StreamableHTTPClientTransport } =
      await import('@modelcontextprotocol/client')
    const client = new Client(
      { name: 'combined', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    )
    t.after(() => client.close())
    await client.connect(
      new StreamableHTTPClientTransport(new URL(gateway.servers[0].url!), {
        requestInit: { headers: { 'x-user': 'gus' } },
      }),
    )
    const result = (await client.callTool({
      name: 'whoami',
      arguments: {},
    })) as {
      content: { text: string }[]
    }
    assert.equal(result.content[0].text, 'token-of-gus')
  },
)
