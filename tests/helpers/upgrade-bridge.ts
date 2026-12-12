import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import { launchGateway, stdioRpc } from './gateway-process.js'
import { workspace, through } from './legacy-cli.js'
import { startOAuthServer } from './oauth-server.js'
import { startGuardedMcp, type GuardedMcpServer } from './guarded-mcp-server.js'

// A working server may refuse just one tool or forget an established
// session. Keep the listener up so that a reconnect needs no port race.
async function peer(t: TestContext, metadata: string, valid?: Set<string>) {
  const calls: string[] = []
  const headers: (string | undefined)[] = []
  const deleted: string[] = []
  const sessions: string[] = []
  const server = createServer(async (req, res) => {
    const session = String(req.headers['mcp-session-id'])
    if (req.method === 'DELETE') {
      deleted.push(session)
      return res.writeHead(204).end()
    }
    if (req.method !== 'POST') return res.writeHead(405).end()
    let text = ''
    for await (const chunk of req) text += chunk
    const { method, id, params } = JSON.parse(text)
    if (id === undefined) return res.writeHead(202).end()
    const reply = (result: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    }
    headers.push(req.headers.authorization)
    if (method === 'initialize') {
      const key = 'session-' + (sessions.length + 1)
      sessions.push(key)
      res.setHeader('mcp-session-id', key)
      return reply({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'selective', version: '1' },
      })
    }
    if (method === 'tools/list')
      return reply({
        tools: ['read', 'private', 'scope', 'forbidden', 'expire'].map(
          (name) => ({ name, inputSchema: { type: 'object' } }),
        ),
      })
    const name = params.name
    calls.push(name + '/' + session)
    if (name === 'read')
      return reply({ content: [{ type: 'text', text: 'public' }] })
    if (
      name === 'private' &&
      valid?.has(req.headers.authorization?.slice(7) ?? '')
    )
      return reply({ content: [{ type: 'text', text: 'signed in' }] })
    if (name === 'expire') return res.writeHead(404).end('session gone')
    if (name === 'forbidden') return res.writeHead(403).end('unavailable')
    const scope = name === 'scope'
    res.writeHead(scope ? 403 : 401, {
      'www-authenticate':
        'Bearer resource_metadata="' +
        metadata +
        '"' +
        (scope ? ', error="insufficient_scope", scope="write"' : ''),
    })
    res.end('restricted')
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  t.after(
    () =>
      new Promise<void>((done) => {
        server.close(() => done())
        server.closeAllConnections()
      }),
  )
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp',
    calls,
    headers,
    sessions,
    deleted,
  }
}

type Scenario =
  | 'clientRoot'
  | 'clientEntry'
  | 'denials'
  | 'fixedDenials'
  | 'reconnect'
  | 'service'

export async function exercise(
  t: TestContext,
  entry: string,
  scenario: Scenario,
) {
  const { file, store } = workspace(t)
  const fixed = scenario === 'fixedDenials' || scenario === 'reconnect'
  const reconnect = scenario === 'reconnect'
  const service = scenario === 'service'
  let resource: string
  const as = await startOAuthServer({
    clients: { svc: 'fixture-secret' },
    prmChange: (prm) => ({ ...prm, resource }),
  })
  t.after(() => as.close())
  const upstream = await peer(
    t,
    as.origin + '/.well-known/oauth-protected-resource/mcp',
    as.valid,
  )
  // An unintended discovery must fail locally before registration or
  // interactive login, even when testing the previous behavior.
  resource = service ? new URL(upstream.url).origin : 'https://other.invalid'
  const client = { client_id: 'desktop', client_secret: 'client-private' }
  const remote = {
    ...(scenario === 'clientEntry' && { oauth: client }),
    type: 'http',
    url: upstream.url,
    ...(fixed && { oauth2Bearer: 'fixed', oauth: { loginMethod: 'device' } }),
    ...(service && {
      oauth: {
        clientId: 'svc',
        clientSecret: 'fixture-secret',
        grant: 'client_credentials',
        issuer: as.issuer,
      },
    }),
  }
  writeFileSync(
    file,
    JSON.stringify({
      ...(scenario === 'clientRoot' && { oauth: client }),
      mcpServers: { remote },
    }),
  )
  const gw = launchGateway(
    t,
    ['--config', file],
    { SUPERGATEWAY_OAUTH_DIR: store },
    [],
    entry,
  )
  await gw.ready()
  let id = 0
  const send = (method: string, params: object) =>
    stdioRpc(gw, { jsonrpc: '2.0', id: ++id, method, params })
  const init = await send('initialize', {
    protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0],
    clientInfo: { name: 'legacy', version: '1' },
    capabilities: {},
  })
  assert.equal(init.result?.serverInfo.name, 'selective', gw.errors())
  const list = await send('tools/list', {})
  assert.deepEqual(
    list.result.tools.map((tool: { name: string }) => tool.name),
    ['read', 'private', 'scope', 'forbidden', 'expire'],
  )
  const call = (name: string) => send('tools/call', { name, arguments: {} })
  const read = async () => {
    assert.deepEqual((await call('read')).result, {
      content: [{ type: 'text', text: 'public' }],
    })
  }
  await read()
  const errors: Record<string, unknown> = {}
  const actions = reconnect
    ? ['expire']
    : ['forbidden', 'private', 'scope', 'private']
  const expected = ['read/session-1']
  for (const name of actions) {
    const { error, result } = await call(name)
    expected.push(name + '/session-1')
    if (service && name === 'private') {
      // Only the first private call should need a retry.
      if (!('private' in errors)) expected.push('private/session-1')
      assert.deepEqual(result, {
        content: [{ type: 'text', text: 'signed in' }],
      })
      errors.private = null
    } else {
      assert.ok(error, name)
      if (name in errors) assert.deepEqual(error, errors[name])
      errors[name] = error
      if (name === 'forbidden') {
        assert.match(error.message, /HTTP 403/)
        assert.equal(as.requests.length, 0)
      }
      if (service && name === 'scope')
        assert.equal(error.data.supergateway.code, 'scopeRequired')
    }
    await read()
    expected.push(reconnect ? 'read/session-2' : 'read/session-1')
  }
  // One desktop client closes stdin, another receives a termination signal.
  if (reconnect) gw.child.stdin.end()
  else gw.interrupt('SIGTERM')
  assert.deepEqual(await gw.exited, { code: 0, signal: null })
  assert.deepEqual(
    upstream.sessions,
    reconnect ? ['session-1', 'session-2'] : ['session-1'],
  )
  assert.deepEqual(upstream.deleted, [upstream.sessions.at(-1)])
  assert.deepEqual(upstream.calls, expected)
  if (service) {
    assert.equal(as.grants.client_credentials, 1)
    assert.equal(as.valid.size, 1)
    assert.deepEqual(
      [...new Set(upstream.headers)],
      [undefined, 'Bearer ' + [...as.valid][0]],
    )
  } else {
    assert.deepEqual(
      [...new Set(upstream.headers)],
      [fixed ? 'Bearer fixed' : undefined],
    )
    assert.equal(as.requests.length, 0)
    assert.equal(existsSync(store), false)
  }
  assert.doesNotMatch(gw.output(), /\[supergateway\]/)
  assert.doesNotMatch(gw.output() + gw.errors(), /client-private/)
  if (scenario === 'clientRoot' || scenario === 'clientEntry') {
    assert.match((errors.private as Error).message, /HTTP 401/)
    assert.match((errors.scope as Error).message, /HTTP 403/)
  }
  const warnings =
    gw.errors().split('answered 401 Unauthorized: it needs a login').length - 1
  return { ...errors, warnings }
}

// Use real installed CLIs in both directions. Re-reading a grant with the
// very code that wrote it would also pass after a breaking format change.
export async function storedLogin(
  t: TestContext,
  writer: string,
  candidate: string,
) {
  const { file, store } = workspace(t)
  let mcp: GuardedMcpServer
  const as = await startOAuthServer({
    clients: { gw: '' },
    prmChange: (prm) => ({ ...prm, resource: mcp.origin }),
  })
  t.after(() => as.close())
  mcp = await startGuardedMcp(
    (token) => token !== undefined && as.valid.has(token),
    () =>
      'Bearer resource_metadata="' +
      as.origin +
      '/.well-known/oauth-protected-resource/mcp"',
    (token) => as.subjects.get(token!),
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
            clientId: 'gw',
            loginMethod: 'device',
            loginWait: 15000,
          },
        },
      },
    }),
  )
  const args = ['--config', file]
  const author = launchGateway(
    t,
    args,
    { SUPERGATEWAY_OAUTH_DIR: store },
    [],
    writer,
  )
  const ready = stdioRpc(author, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0],
      capabilities: {},
      clientInfo: { name: 'writer', version: '1' },
    },
  })
  const [handshake] = await Promise.all([
    ready,
    author
      .waitFor(
        () => as.requests.some((req) => req.path.endsWith('/device')),
        'request a device login',
      )
      .then(() => as.approveDevices()),
  ])
  assert.equal(handshake.result?.serverInfo.name, 'guarded', author.errors())
  author.child.stdin.end()
  assert.equal((await author.exited).code, 0)
  assert.ok(existsSync(store))
  const token = [...as.valid][0]
  assert.ok(token)
  const before = { ...as.grants }
  // Then expire the original token. The candidate must persist its rotated
  // grant so a rollback can still use it without another interactive login.
  for (const [index, entry] of [candidate, candidate, writer].entries()) {
    if (index === 1) as.valid.delete(token)
    const who = await through(entry, args, store, 'whoami')
    assert.deepEqual(who.content, [{ type: 'text', text: as.signedIn }])
    assert.deepEqual(
      as.grants,
      index === 0 ? before : { ...before, refresh_token: 1 },
    )
    assert.equal(as.revoked.size, 0)
    assert.equal(
      as.requests.filter((req) => req.path.endsWith('/device')).length,
      1,
    )
  }
}
