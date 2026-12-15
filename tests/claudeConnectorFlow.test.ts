import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { startSupergateway, type SupergatewayConfig } from 'supergateway'
import { startOAuthServer } from './helpers/oauth-server.js'
import { unusedPort } from './helpers/gateway-process.js'
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js'

// Claude sends 2025-11-25. The SDK under test may predate it (the SDK
// matrix goes back to 1.18), and then refuses it in the header: the flow is
// about sign-in, so it speaks the newest version that SDK knows.
const VERSION = LATEST_PROTOCOL_VERSION

// Claude's custom connectors, step by step as they document it
// (claude.com/docs/connectors/building/authentication): a 401 naming the
// resource metadata; metadata whose `resource` is the connector URL exactly;
// the first authorization server only; RFC 8414 metadata with S256;
// registration (DCR) with Claude's callback; PKCE S256 and `resource` on
// every request; the challenge's scope; form-encoded token requests; and
// refreshing a token, proactively or on a 401, without starting over.
// Requests carry no Origin: Claude connects from Anthropic's servers.
// tests/live/claudeConnector.mts runs the real Claude against a gateway.

const options = { timeout: 60000 }
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback'
// What Claude reaches the gateway at, through a tunnel or a proxy.
const BASE = 'https://mcp.example'
const CONNECTOR = `${BASE}/mcp`
const mock = {
  command: process.execPath,
  args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
}
const b64 = (bytes: Buffer) => bytes.toString('base64url')

const setUp = async (
  t: TestContext,
  jwt: Record<string, unknown>,
  top: Record<string, unknown>,
) => {
  const as = await startOAuthServer({
    jwt: {},
    scopes: ['mcp:use', 'offline_access'],
  })
  t.after(() => as.close())
  const port = await unusedPort()
  const gateway = await startSupergateway({
    config: {
      host: '127.0.0.1',
      port,
      baseUrl: BASE,
      outputTransport: 'streamableHttp',
      ...top,
      mcpServers: {
        files: { ...mock, path: '/', jwt: { issuer: as.issuer, ...jwt } },
      },
    } as SupergatewayConfig,
  })
  t.after(() => gateway.close())
  // The tunnel: what Claude asks of BASE reaches the gateway.
  const local = (url: string) => url.replace(BASE, `http://127.0.0.1:${port}`)
  return { as, local }
}

const headers = (token?: string, session?: string) => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': VERSION,
  ...(token && { authorization: `Bearer ${token}` }),
  ...(session && { 'mcp-session-id': session }),
})

const post = async (
  url: string,
  body: unknown,
  token?: string,
  session?: string,
) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: headers(token, session),
    body: JSON.stringify(body),
  })
  const text = await res.text()
  const events = text
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)))
  return { res, json: events.at(-1) ?? (text ? JSON.parse(text) : undefined) }
}

const initialize = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: {
    protocolVersion: VERSION,
    capabilities: {},
    clientInfo: { name: 'claude-ai', version: '0.1.0' },
  },
})
const add = (id: number, a: number, b: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'add', arguments: { a, b } },
})
const textOf = (json: { result?: { content?: Array<{ text?: string }> } }) =>
  json?.result?.content?.[0]?.text

for (const [name, top, wantScope] of [
  ['stateless', {}, undefined],
  ['stateful', { stateful: true }, undefined],
  ['stateful, with a required scope', { stateful: true }, 'mcp:use'],
] as const)
  test(
    `Claude's connector flow signs in and uses a ${name} server`,
    options,
    async (t) => {
      const { as, local } = await setUp(
        t,
        wantScope ? { requiredScopes: wantScope } : {},
        top,
      )

      // 1. Without a token: a 401 that names the metadata.
      const unsigned = await post(local(CONNECTOR), initialize(0))
      assert.equal(unsigned.res.status, 401)
      const challenge = unsigned.res.headers.get('www-authenticate') ?? ''
      const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1]
      assert.ok(metadataUrl, challenge)
      const challengeScope = /scope="([^"]+)"/.exec(challenge)?.[1]
      assert.equal(challengeScope, wantScope)

      // 2. The metadata, and the two paths Claude probes without the header.
      const prm = await (await fetch(local(metadataUrl))).json()
      assert.equal(prm.resource, CONNECTOR)
      for (const path of [
        '/.well-known/oauth-protected-resource/mcp',
        '/.well-known/oauth-protected-resource',
      ]) {
        const probe = await fetch(local(`${BASE}${path}`))
        assert.equal(probe.status, 200, path)
        assert.equal((await probe.json()).resource, CONNECTOR, path)
      }
      const issuer = prm.authorization_servers[0]
      assert.equal(issuer, as.issuer)

      // 3. The authorization server's metadata (RFC 8414).
      const asm = await (
        await fetch(`${issuer}/.well-known/oauth-authorization-server`)
      ).json()
      assert.ok(asm.code_challenge_methods_supported.includes('S256'))

      // 4. Registration (DCR), with Claude's callback.
      const registration = await (
        await fetch(asm.registration_endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Claude',
            redirect_uris: [CALLBACK],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        })
      ).json()
      assert.ok(registration.client_id)

      // 5. The scope: the challenge's, else scopes_supported, with
      // offline_access when the server lists it.
      let scope = challengeScope ?? (prm.scopes_supported ?? []).join(' ')
      if (scope && asm.scopes_supported.includes('offline_access'))
        scope = `${scope} offline_access`

      // 6. Authorize with PKCE S256 and `resource`; Claude's callback gets
      // the code (the redirect isn't followed).
      const verifier = b64(randomBytes(32))
      const authorize = new URL(asm.authorization_endpoint)
      for (const [key, value] of Object.entries({
        response_type: 'code',
        client_id: registration.client_id,
        redirect_uri: CALLBACK,
        code_challenge: b64(createHash('sha256').update(verifier).digest()),
        code_challenge_method: 'S256',
        state: b64(randomBytes(16)),
        resource: CONNECTOR,
        ...(scope && { scope }),
      }))
        authorize.searchParams.set(key, value)
      const back = new URL(
        (await fetch(authorize, { redirect: 'manual' })).headers.get(
          'location',
        )!,
      )
      assert.equal(back.origin, 'https://claude.ai')
      const code = back.searchParams.get('code')
      assert.ok(code, back.href)

      // 7. The token, form-encoded, with `resource`.
      const token = async (form: Record<string, string>) =>
        (
          await fetch(asm.token_endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              ...form,
              client_id: registration.client_id,
              resource: CONNECTOR,
            }),
          })
        ).json()
      const first = await token({
        grant_type: 'authorization_code',
        code,
        redirect_uri: CALLBACK,
        code_verifier: verifier,
      })
      assert.ok(first.access_token)

      // 8. Use the server.
      const init = await post(
        local(CONNECTOR),
        initialize(1),
        first.access_token,
      )
      assert.equal(init.res.status, 200)
      assert.equal(init.json.result.serverInfo.name, 'mock-server')
      const session = init.res.headers.get('mcp-session-id') ?? undefined
      assert.equal(session !== undefined, 'stateful' in top)
      const initialized = await fetch(local(CONNECTOR), {
        method: 'POST',
        headers: headers(first.access_token, session),
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
      })
      assert.equal(initialized.status, 202)
      const list = await post(
        local(CONNECTOR),
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        first.access_token,
        session,
      )
      assert.ok(
        list.json.result.tools.some(
          (tool: { name: string }) => tool.name === 'add',
        ),
      )
      const call = await post(
        local(CONNECTOR),
        add(3, 2, 3),
        first.access_token,
        session,
      )
      assert.equal(textOf(call.json), 'The sum of 2 and 3 is 5.')

      // 9. A refreshed token on the same session.
      const second = await token({
        grant_type: 'refresh_token',
        refresh_token: first.refresh_token,
      })
      assert.ok(second.access_token)
      assert.notEqual(second.access_token, first.access_token)
      const again = await post(
        local(CONNECTOR),
        add(4, 1, 1),
        second.access_token,
        session,
      )
      assert.equal(textOf(again.json), 'The sum of 1 and 1 is 2.')

      // 10. An expired token: a 401 with a challenge, which Claude answers
      // by refreshing; the session is still there afterwards.
      const expired = await as.mint({
        aud: CONNECTOR,
        scope: scope || 'read',
        exp: Math.floor(Date.now() / 1000) - 600,
      })
      const stale = await post(
        local(CONNECTOR),
        { jsonrpc: '2.0', id: 5, method: 'tools/list' },
        expired,
        session,
      )
      assert.equal(stale.res.status, 401)
      assert.match(stale.res.headers.get('www-authenticate') ?? '', /^Bearer /)
      const after = await post(
        local(CONNECTOR),
        { jsonrpc: '2.0', id: 6, method: 'tools/list' },
        second.access_token,
        session,
      )
      assert.equal(after.res.status, 200)

      // 11. A token for another resource is no way in.
      const elsewhere = await as.mint({
        aud: 'https://elsewhere.example/mcp',
        scope: scope || 'read',
      })
      const refused = await post(local(CONNECTOR), initialize(7), elsewhere)
      assert.equal(refused.res.status, 401)
    },
  )
