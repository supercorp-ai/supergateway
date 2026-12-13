import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  startSupergateway,
  type SupergatewayConfig,
  type SupergatewayServerConfig,
} from 'supergateway'
import { startOAuthServer, type OAuthServer } from './helpers/oauth-server.js'
import { requestTimeout } from './helpers/gateway-process.js'

// With `jwt`, what one user's client leaves in a server process stays that
// user's, end to end: a pool that keeps or shares processes keeps them to
// each user on the 2026-07-28 path, alone or combined; and a server whose
// SSE client gave up during initialize is taken over only by the same
// user's retry. The gateway is the built library (dist/).

const options = { timeout: 60000 }
const BASE = 'https://gw.example'
const pidPeer = {
  command: process.execPath,
  args: ['tests/helpers/modern-pid-peer.mjs'],
}

const issuerOf = async (t: TestContext, path: string) => {
  const as = await startOAuthServer({ jwt: { audience: `${BASE}${path}` } })
  t.after(() => as.close())
  return as
}

async function started(
  t: TestContext,
  server: SupergatewayServerConfig,
  as?: OAuthServer,
  outputTransport: SupergatewayConfig['outputTransport'] = 'streamableHttp',
) {
  const lines: string[] = []
  const log = (...args: unknown[]) => lines.push(args.map(String).join(' '))
  const gateway = await startSupergateway(
    {
      config: {
        host: '127.0.0.1',
        port: 0,
        baseUrl: BASE,
        outputTransport,
        mcpServers: {
          s: {
            ...server,
            path: '/',
            ...(as && { jwt: { issuer: as.issuer } }),
          } as SupergatewayServerConfig,
        },
      },
    },
    { logger: { info: log, error: log } },
  )
  t.after(() => gateway.close())
  return { url: `http://127.0.0.1:${gateway.port}`, lines }
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

// The process that answered a 2026-07-28 call of `pid`, for a client with
// these headers.
async function pidFor(
  t: TestContext,
  url: string,
  headers: Record<string, string> = {},
) {
  const { Client, StreamableHTTPClientTransport } =
    await import('@modelcontextprotocol/client')
  const client = new Client(
    { name: 'per-user', version: '1.0.0' },
    { versionNegotiation: { mode: { pin: '2026-07-28' } } },
  )
  t.after(() => client.close())
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers },
    }),
  )
  const result = (await client.callTool({ name: 'pid', arguments: {} })) as {
    content: { text: string }[]
  }
  await client.close()
  return result.content[0].text
}

test(
  'jwt, 2026-07-28: a kept process serves only the user it was kept for',
  options,
  async (t) => {
    const as = await issuerOf(t, '/mcp')
    const { url } = await started(
      t,
      { ...pidPeer, processSharing: 'sequential' },
      as,
    )
    const as_ = async (sub: string) =>
      pidFor(t, url, bearer(await as.mint({ sub })))
    const alice = await as_('alice')
    assert.notEqual(await as_('bob'), alice)
    assert.equal(await as_('alice'), alice)
  },
)

test(
  'jwt, 2026-07-28, servers combined: a kept process serves only the user it was kept for',
  options,
  async (t) => {
    const as = await issuerOf(t, '/mcp')
    // One server kept, one limited only, one as it comes: only the first
    // makes the servers differ per user.
    const combined = {
      mcpServers: {
        a: { ...pidPeer, processSharing: 'sequential' },
        b: { ...pidPeer, maxProcesses: 2, toolPrefix: 'b_' },
        c: { ...pidPeer, toolPrefix: 'c_' },
      },
    } satisfies SupergatewayServerConfig
    const { url } = await started(t, combined, as)
    const as_ = async (sub: string) =>
      pidFor(t, url, bearer(await as.mint({ sub })))
    const alice = await as_('alice')
    assert.notEqual(await as_('bob'), alice)
    assert.equal(await as_('alice'), alice)
    // Without `jwt`, every client is one, and keeps the process it was
    // kept for.
    const open = await started(t, combined)
    const first = await pidFor(t, open.url)
    assert.equal(await pidFor(t, open.url), first)
  },
)

// Servers combined whose list is the same for every client: a prompt's
// server is found from the list an earlier request fetched, whoever sent
// it. Each server writes down the methods it is asked.
const counted = (dir: string, prompt: string) => ({
  command: process.execPath,
  args: ['tests/helpers/stubborn-peer.mjs'],
  env: {
    CLEANUP_PIDS: dir,
    METHODS: join(dir, 'methods.log'),
    PROMPTS: prompt,
  },
})

const modernRequest = (
  url: string,
  id: number,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof params.name === 'string' && { 'mcp-name': params.name }),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'lists', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  })

// With `jwt`, servers neither kept nor shared are the same for every user;
// without it, with one server kept, they are the same for every client.
for (const kind of ['jwt', 'kept'] as const)
  test(
    `2026-07-28, servers combined (${kind}): a prompt's server is found from a list fetched before`,
    options,
    async (t) => {
      const dir = mkdtempSync(join(tmpdir(), 'sg-lists-'))
      t.after(() =>
        rmSync(dir, { recursive: true, force: true, maxRetries: 10 }),
      )
      const as = kind === 'jwt' ? await issuerOf(t, '/mcp') : undefined
      const combined = {
        mcpServers: {
          a: {
            ...counted(dir, 'pa'),
            ...(kind === 'kept' && { processSharing: 'sequential' }),
          },
          b: { ...counted(dir, 'pb'), toolPrefix: 'b_' },
        },
      } as SupergatewayServerConfig
      const { url } = await started(t, combined, as)
      const headers = as ? bearer(await as.mint({ sub: 'alice' })) : undefined
      const asked = () =>
        readFileSync(join(dir, 'methods.log'), 'utf8').trim().split('\n')
      const listed = await modernRequest(url, 1, 'prompts/list', {}, headers)
      assert.equal(listed.status, 200, await listed.clone().text())
      assert.match(await listed.text(), /"pb"/)
      const before = asked()
      const got = await modernRequest(
        url,
        2,
        'prompts/get',
        { name: 'pb', arguments: {} },
        headers,
      )
      assert.equal(got.status, 200, await got.clone().text())
      assert.match(await got.text(), /"messages"/)
      // The get alone, to its own server: no list fetched again.
      assert.deepEqual(asked().slice(before.length), ['prompts/get'])
    },
  )

// --- SSE: a server left during initialize goes only to the same user.

const startup = requestTimeout(3000)

// An SSE session of `token`'s user: its stream and where it posts.
async function sseSession(t: TestContext, url: string, token: string) {
  const abort = new AbortController()
  t.after(() => abort.abort())
  const response = await fetch(`${url}/sse`, {
    headers: bearer(token),
    signal: abort.signal,
  })
  assert.equal(response.status, 200)
  const reader = response.body!.getReader()
  let text = ''
  const read = async (until: RegExp) => {
    while (!until.test(text))
      text += Buffer.from((await reader.read()).value!).toString()
    return until.exec(text)!
  }
  const endpoint = new URL(
    (await read(/event: endpoint\ndata: (.+)\n/))[1].trim(),
    url,
  )
  return {
    initialize: async (id: number) => {
      const posted = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...bearer(token) },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'retrying-agent', version: '1' },
          },
        }),
      })
      assert.equal(posted.status, 202)
    },
    // The process that answered its initialize.
    answeredBy: async () => (await read(/"version":"(\d+)"/))[1],
    leave: () => abort.abort(),
  }
}

test(
  "jwt, SSE: a server whose client left during initialize is never another user's",
  options,
  async (t) => {
    const as = await issuerOf(t, '/sse')
    const { url, lines } = await started(
      t,
      {
        command: process.execPath,
        args: ['tests/helpers/slow-start-peer.mjs', String(startup)],
      } as SupergatewayServerConfig,
      as,
      'sse',
    )
    const log = () => lines.join('\n')
    // Alice gives up while her server starts.
    const alice = await sseSession(t, url, await as.mint({ sub: 'alice' }))
    await alice.initialize(1)
    alice.leave()
    for (let i = 0; i < 100 && !/keeping the server/.test(log()); i++)
      await new Promise((done) => setTimeout(done, 20))
    assert.match(log(), /keeping the server/)
    // Bob's very same initialize is answered by his own server.
    const bob = await sseSession(t, url, await as.mint({ sub: 'bob' }))
    await bob.initialize(1)
    const bobs = await bob.answeredBy()
    assert.doesNotMatch(log(), /took over/)
    // Alice's retry, with a new token, takes hers over.
    const retry = await sseSession(
      t,
      url,
      await as.mint({ sub: 'alice', jti: 'retry' }),
    )
    await retry.initialize(2)
    const alices = await retry.answeredBy()
    assert.match(log(), /took over a server whose previous client left/)
    assert.notEqual(alices, bobs)
  },
)
