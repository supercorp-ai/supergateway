import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  type OAuthClientProvider,
  UnauthorizedError,
} from '@modelcontextprotocol/sdk/client/auth.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js'
import { startSupergateway } from 'supergateway'
import { startOAuthServer } from './helpers/oauth-server.js'
import { unusedPort } from './helpers/gateway-process.js'

// The whole dance, as a real MCP client does it: the gateway's 401 sends
// the SDK to its resource metadata, then to the authorization server, where
// it registers (RFC 7591), signs in with PKCE for this resource (RFC 8707),
// and comes back with a token the gateway checks against the issuer's keys.

const options = { timeout: 60000 }
const mock = {
  command: process.execPath,
  args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
}
const REDIRECT = 'http://127.0.0.1:9/callback'

// A client app's storage, and its browser: the authorization URL is
// followed, and the code it is redirected back with kept.
class Provider implements OAuthClientProvider {
  information?: OAuthClientInformationMixed
  saved?: OAuthTokens
  verifier = ''
  code?: string
  get redirectUrl() {
    return REDIRECT
  }
  get clientMetadata() {
    return {
      client_name: 'sdk-test',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      // SDKs before the challenge's `scope` was read (1.18) ask for this.
      scope: 'read',
    }
  }
  clientInformation() {
    return this.information
  }
  saveClientInformation(information: OAuthClientInformationMixed) {
    this.information = information
  }
  tokens() {
    return this.saved
  }
  saveTokens(tokens: OAuthTokens) {
    this.saved = tokens
  }
  async redirectToAuthorization(url: URL) {
    const answer = await fetch(url, { redirect: 'manual' })
    const back = new URL(answer.headers.get('location')!)
    this.code = back.searchParams.get('code') ?? undefined
  }
  saveCodeVerifier(verifier: string) {
    this.verifier = verifier
  }
  codeVerifier() {
    return this.verifier
  }
}

const setUp = async (
  t: TestContext,
  outputTransport: 'streamableHttp' | 'sse',
) => {
  const as = await startOAuthServer({ jwt: {} })
  t.after(() => as.close())
  const port = await unusedPort()
  const base = `http://127.0.0.1:${port}`
  const gateway = await startSupergateway({
    config: {
      host: '127.0.0.1',
      port,
      baseUrl: base,
      outputTransport,
      mcpServers: {
        files: {
          ...mock,
          path: '/',
          jwt: { issuer: as.issuer, requiredScopes: 'read' },
        },
      },
    },
  })
  t.after(() => gateway.close())
  return { as, base }
}

for (const [outputTransport, path] of [
  ['streamableHttp', '/mcp'],
  ['sse', '/sse'],
] as const)
  test(
    `${outputTransport}: an MCP SDK client signs in and uses the server`,
    options,
    async (t) => {
      const { as, base } = await setUp(t, outputTransport)
      const url = new URL(`${base}${path}`)
      const provider = new Provider()
      const transport = () =>
        outputTransport === 'sse'
          ? new SSEClientTransport(url, { authProvider: provider })
          : new StreamableHTTPClientTransport(url, { authProvider: provider })
      const first = transport()
      await assert.rejects(
        new Client({ name: 'sdk', version: '1' }).connect(first),
        UnauthorizedError,
      )
      // It found the issuer through the gateway's metadata, registered, and
      // asked for a token for the gateway's URL with the scope it needs.
      assert.ok(provider.code, 'no code')
      assert.match(String(provider.information?.client_id), /^dyn-/)
      const authorize = as.requests.find((r) => r.path === '/authorize')!
      assert.ok(authorize)
      await first.finishAuth(provider.code!)
      const tokenRequest = new URLSearchParams(
        as.requests.find((r) => r.path === '/token')!.body,
      )
      assert.equal(tokenRequest.get('resource'), url.href)
      assert.ok(provider.saved?.access_token.split('.').length === 3)

      const client = new Client({ name: 'sdk', version: '1' })
      const second = transport()
      t.after(() => client.close())
      await client.connect(second)
      const { tools } = await client.listTools()
      assert.ok(tools.some((tool) => tool.name === 'add'))
      const result = await client.callTool({
        name: 'add',
        arguments: { a: 2, b: 3 },
      })
      assert.ok(JSON.stringify(result).includes('5'))
    },
  )
