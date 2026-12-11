import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { authServerAt, covers, discover } from '../src/lib/oauthDiscovery.js'
import { OAuthBusyError, OAuthHttpError } from '../src/lib/oauthHttp.js'
import {
  startOAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'

// Finding how to sign in to an MCP server: its resource metadata names
// authorization servers, and each describes itself. What is found must be
// for this resource and this issuer, or it is not used.

const server = async (t: TestContext, options: OAuthServerOptions = {}) => {
  const started = await startOAuthServer(options)
  t.after(() => started.close())
  return started
}
const paths = (as: { requests: Array<{ path: string }> }) =>
  as.requests.map((one) => one.path)

test('the resource names its server, which describes itself at its well-known URL', async (t) => {
  const as = await server(t)
  const found = await discover(new URL(as.resource))
  assert.equal(found.resource, as.resource)
  assert.equal(found.resourceId, as.resource)
  assert.deepEqual(found.scopesSupported, ['read', 'write'])
  assert.equal(found.authServer.issuer, as.issuer)
  assert.equal(found.authServer.tokenEndpoint.href, `${as.issuer}/token`)
  assert.equal(
    found.authServer.authorizationEndpoint?.href,
    `${as.issuer}/authorize`,
  )
  assert.equal(
    found.authServer.registrationEndpoint?.href,
    `${as.issuer}/register`,
  )
  assert.equal(
    found.authServer.deviceAuthorizationEndpoint?.href,
    `${as.issuer}/device`,
  )
  assert.equal(found.authServer.revocationEndpoint?.href, `${as.issuer}/revoke`)
  assert.deepEqual(found.authServer.codeChallengeMethods, ['S256'])
  assert.deepEqual(found.authServer.authMethods, [
    'client_secret_basic',
    'client_secret_post',
    'none',
  ])
  assert.equal(found.authServer.sendsIssuer, false)
  assert.equal(found.authServer.acceptsClientUrl, false)
  assert.equal(found.authServer.guessed, false)
  assert.deepEqual(paths(as), [
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-authorization-server',
  ])
})

test('an issuer with a path is looked up where RFC 8414 and OpenID Connect each put it', async (t) => {
  for (const [metadata, last] of [
    ['oauth', '/.well-known/oauth-authorization-server/tenant-a'],
    ['oidc', '/.well-known/openid-configuration/tenant-a'],
    ['oidc-appended', '/tenant-a/.well-known/openid-configuration'],
  ] as const) {
    const as = await server(t, { issuerPath: '/tenant-a', metadata })
    const found = await discover(new URL(as.resource))
    assert.equal(found.authServer.issuer, as.issuer, metadata)
    assert.equal(paths(as).at(-1), last, metadata)
    // Never the root, which may be another tenant's.
    assert.ok(
      !paths(as).includes('/.well-known/oauth-authorization-server'),
      metadata,
    )
  }
})

test('resource metadata missing at the path, or a login page in its place, is looked for at the root', async (t) => {
  const as = await server(t, { prm: 'root' })
  assert.equal(
    (await discover(new URL(as.resource))).authServer.issuer,
    as.issuer,
  )
  assert.deepEqual(paths(as).slice(0, 2), [
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-protected-resource',
  ])
  // A server at the root has only the root to look at.
  const root = await server(t, {
    prm: 'root',
    prmChange: (prm) => ({ ...prm, resource: `${root.origin}/` }),
  })
  await discover(new URL(root.origin))
  assert.equal(paths(root)[0], '/.well-known/oauth-protected-resource')
})

test('a server with no resource metadata is its own authorization server, as before MCP 2025-06-18', async (t) => {
  const described = await server(t, { prm: 'html' })
  const found = await discover(new URL(described.resource))
  assert.equal(found.authServer.issuer, described.origin)
  assert.equal(found.authServer.guessed, false)
  assert.equal(found.resource, described.resource)
  assert.equal(found.scopesSupported, undefined)
  // Without metadata, the server's own URL, less what varies per request.
  const queried = await discover(new URL(`${described.resource}?v=2#top`))
  assert.equal(queried.resource, `${described.resource}?v=2`)
  assert.equal(queried.resourceId, described.resource)

  const bare = await server(t, { prm: 'none', metadata: 'none' })
  const guessed = await discover(new URL(bare.resource))
  assert.equal(guessed.authServer.guessed, true)
  assert.equal(guessed.authServer.issuer, bare.origin)
  assert.equal(
    guessed.authServer.authorizationEndpoint?.href,
    `${bare.origin}/authorize`,
  )
  assert.equal(guessed.authServer.tokenEndpoint.href, `${bare.origin}/token`)
  assert.equal(
    guessed.authServer.registrationEndpoint?.href,
    `${bare.origin}/register`,
  )
  assert.deepEqual(guessed.authServer.codeChallengeMethods, ['S256'])
  // Nothing is known of it beyond that: a login without `iss` is taken, and
  // no metadata document is offered as the client.
  assert.equal(guessed.authServer.sendsIssuer, false)
  assert.equal(guessed.authServer.acceptsClientUrl, false)
})

test('a guessed address that sends the gateway to another site is passed over; one it was pointed to is an error', async (t) => {
  // Slack's OpenID Connect address redirects to its sign-in page.
  const slack = await server(t, {
    metadata: 'oidc',
    awayFrom: [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/mcp',
    ],
    prm: 'root',
  })
  const found = await discover(new URL(slack.resource))
  assert.equal(found.authServer.issuer, slack.issuer)
  assert.deepEqual(paths(slack), [
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-authorization-server',
    '/.well-known/openid-configuration',
  ])
  // Pointed to by the server's 401, or by the configuration: not guessed.
  const hinted = await server(t, {
    awayFrom: ['/.well-known/oauth-protected-resource/mcp'],
  })
  await assert.rejects(
    discover(new URL(hinted.resource), {
      resourceMetadataUrl: `${hinted.origin}/.well-known/oauth-protected-resource/mcp`,
    }),
    { name: 'OAuthRedirectError' },
  )
  const configured = await server(t, {
    awayFrom: ['/.well-known/oauth-authorization-server'],
  })
  await assert.rejects(
    discover(new URL(configured.resource), {
      authServerMetadataUrl: `${configured.issuer}/.well-known/oauth-authorization-server`,
    }),
    { name: 'OAuthRedirectError' },
  )
  // Other failures at a guessed address are still failures.
  const broken = await server(t)
  await assert.rejects(
    discover(new URL(broken.resource), {
      request: { maxBytes: 10 },
    }),
    /answered with more than 10 bytes/,
  )
})

test('metadata for another resource is refused before any authorization server is asked', async (t) => {
  for (const other of ['https://evil.example/mcp', 'RESOURCE/other']) {
    const as = await server(t, {
      prmChange: (prm) => ({
        ...prm,
        resource: other === 'RESOURCE/other' ? `${prm.resource}/other` : other,
      }),
    })
    const named = other === 'RESOURCE/other' ? `${as.resource}/other` : other
    await assert.rejects(discover(new URL(as.resource)), {
      name: 'OAuthDiscoveryError',
      message: `The metadata at ${as.origin}/.well-known/oauth-protected-resource/mcp is for the resource ${named}, not ${as.resource}; it is not used`,
    })
    assert.equal(paths(as).length, 1)
  }
  // The same URL spelled differently is the same resource.
  const as = await server(t, {
    prmChange: (prm) => ({
      ...prm,
      resource: String(prm.resource).replace('http://', 'HTTP://'),
    }),
  })
  assert.ok((await discover(new URL(as.resource))).authServer)
  // A resource named by hand stands for the one expected, and is the one sent.
  const named = await server(t, {
    prmChange: (prm) => ({ ...prm, resource: 'https://api.example/mcp' }),
  })
  const found = await discover(new URL(named.resource), {
    resource: 'https://api.example/mcp',
  })
  assert.equal(found.resource, 'https://api.example/mcp')
  assert.equal(found.resourceId, 'https://api.example/mcp')
  // Or none at all, for servers that refuse it.
  const none = await discover(new URL(named.resource), {
    resource: false,
  }).catch((error) => error)
  assert.match(none.message, /is for the resource https:\/\/api.example\/mcp/)
  // Sent or not, it is the same resource, and its grant the same one.
  const plain = await server(t)
  const unsent = await discover(new URL(plain.resource), { resource: false })
  assert.equal(unsent.resource, undefined)
  assert.equal(unsent.resourceId, plain.resource)
  const renamed = await discover(new URL(plain.resource), {
    resource: 'https://elsewhere.example/',
  }).catch((error) => error)
  assert.match(renamed.message, /is for the resource/)
})

test('metadata that names another issuer belongs to someone else, and is refused', async (t) => {
  const as = await server(t, {
    metadataChange: (metadata) => ({
      ...metadata,
      issuer: `${metadata.issuer}/other`,
    }),
  })
  await assert.rejects(discover(new URL(as.resource)), (error: Error) => {
    assert.equal(error.name, 'OAuthDiscoveryError')
    assert.match(
      error.message,
      new RegExp(
        `is for the issuer ${as.issuer}/other, not ${as.issuer}; it is not used`.replace(
          /[.*+?^${}()|[\]\\/]/g,
          '\\$&',
        ),
      ),
    )
    return true
  })
})

test('of several authorization servers, the first that can be used is', async (t) => {
  const as = await server(t, {
    prmChange: (prm) => ({
      ...prm,
      authorization_servers: [
        'http://127.0.0.1:1',
        'https://as.example/?tenant=x',
        ...(prm.authorization_servers as string[]),
      ],
    }),
  })
  assert.equal(
    (await discover(new URL(as.resource))).authServer.issuer,
    as.issuer,
  )
  // When none can, each says why; one that could not be reached is down,
  // for now, not misconfigured.
  const none = await server(t, {
    prmChange: (prm) => ({
      ...prm,
      authorization_servers: ['https://as.example/?tenant=x'],
    }),
    metadata: 'none',
  })
  await assert.rejects(discover(new URL(none.resource)), {
    name: 'OAuthDiscoveryError',
    message:
      /^No usable authorization server for .*https:\/\/as\.example\/\?tenant=x: The issuer .* has a query/,
  })
  const down = await server(t, {
    prmChange: (prm) => ({
      ...prm,
      authorization_servers: ['http://127.0.0.1:1', 'https://as.example/?x'],
    }),
  })
  await assert.rejects(
    discover(new URL(down.resource)),
    (error: Error) =>
      error instanceof OAuthHttpError &&
      error.unreachable &&
      /^Could not reach .*127\.0\.0\.1:1/.test(error.message),
  )
  // The same for the one issuer configured, whose metadata is all there is.
  const pinned = await server(t, { prm: 'none' })
  await assert.rejects(
    discover(new URL(pinned.resource), { issuer: 'http://127.0.0.1:1' }),
    (error: Error) => error instanceof OAuthHttpError && error.unreachable,
  )
  // Each says why, one after another.
  const twice = await server(t, {
    prmChange: (prm) => ({
      ...prm,
      authorization_servers: ['https://as.example/?a', 'https://as.example/?b'],
    }),
  })
  await assert.rejects(discover(new URL(twice.resource)), {
    message: `No usable authorization server for ${twice.resource}. https://as.example/?a: The issuer https://as.example/?a has a query; issuers have none; https://as.example/?b: The issuer https://as.example/?b has a query; issuers have none`,
  })
  const silent = await server(t, { metadata: 'none' })
  await assert.rejects(discover(new URL(silent.resource)), {
    message: `No usable authorization server for ${silent.resource}. ${silent.issuer}: no metadata found`,
  })
})

test('an issuer pinned by configuration is the only one used, and must be one the resource names', async (t) => {
  const as = await server(t)
  assert.equal(
    (await discover(new URL(as.resource), { issuer: as.issuer })).authServer
      .issuer,
    as.issuer,
  )
  await assert.rejects(
    discover(new URL(as.resource), { issuer: 'https://other.example' }),
    {
      message: `The resource ${as.resource} does not name the issuer https://other.example that is configured; it names ${as.issuer}`,
    },
  )
})

test('metadata named by configuration is used as it is, and still checked', async (t) => {
  const as = await server(t)
  const url = `${as.origin}/.well-known/oauth-authorization-server`
  const found = await discover(new URL(as.resource), {
    authServerMetadataUrl: url,
  })
  assert.equal(found.authServer.issuer, as.issuer)
  assert.equal(found.resource, as.resource)
  assert.deepEqual(found.scopesSupported, ['read', 'write'])
  await assert.rejects(
    discover(new URL(as.resource), {
      authServerMetadataUrl: url,
      issuer: 'https://pinned.example',
    }),
    {
      message:
        /is for the issuer http:\/\/127\.0\.0\.1:\d+, not https:\/\/pinned.example;/,
    },
  )
  await assert.rejects(
    discover(new URL(as.resource), {
      authServerMetadataUrl: `${as.origin}/nothing`,
    }),
    {
      message: `No authorization server metadata at ${as.origin}/nothing (it answered 404)`,
    },
  )
  await assert.rejects(
    discover(new URL(as.resource), {
      authServerMetadataUrl: 'http://as.example/x',
    }),
    { name: 'OAuthHttpError', message: /authServerMetadataUrl must use https/ },
  )
})

test('the resource metadata a 401 points to is the one used', async (t) => {
  const as = await server(t, { prm: 'root' })
  const at = `${as.origin}/.well-known/oauth-protected-resource`
  await discover(new URL(as.resource), { resourceMetadataUrl: at })
  assert.deepEqual(paths(as)[0], '/.well-known/oauth-protected-resource')
  await assert.rejects(
    discover(new URL(as.resource), {
      resourceMetadataUrl: `${as.origin}/.well-known/oauth-protected-resource/elsewhere`,
    }),
    {
      message: `The server pointed to resource metadata at ${as.origin}/.well-known/oauth-protected-resource/elsewhere, and none is there`,
    },
  )
  // Where it points must be safe to go.
  await assert.rejects(
    discover(new URL(as.resource), {
      resourceMetadataUrl: 'http://mcp.example/prm',
    }),
    {
      message:
        'The resource_metadata URL must use https (http only on this machine): http://mcp.example/prm',
    },
  )
})

test('metadata that is incomplete or unsafe is refused, and says what is wrong', async (t) => {
  const cases: Array<[OAuthServerOptions, RegExp]> = [
    [{ prmChange: ({ resource, ...rest }) => rest }, /names no resource$/],
    [
      { prmChange: (prm) => ({ ...prm, authorization_servers: [] }) },
      /names no authorization server$/,
    ],
    [
      { prmChange: (prm) => ({ ...prm, authorization_servers: [1] }) },
      /names no authorization server$/,
    ],
    [
      { metadataChange: ({ token_endpoint, ...rest }) => rest },
      /names no token_endpoint/,
    ],
    [
      {
        metadataChange: (metadata) => ({
          ...metadata,
          token_endpoint: 'http://as.example/token',
        }),
      },
      /The token_endpoint must use https/,
    ],
  ]
  for (const [options, message] of cases) {
    const as = await server(t, options)
    await assert.rejects(
      discover(new URL(as.resource)),
      { message },
      String(message),
    )
  }
  // An issuer with a query is not an issuer.
  const queried = await server(t, {
    prmChange: (prm) => ({
      ...prm,
      authorization_servers: ['https://as.example/?a=1'],
    }),
  })
  await assert.rejects(discover(new URL(queried.resource)), {
    message:
      /https:\/\/as.example\/\?a=1: The issuer https:\/\/as.example\/\?a=1 has a query/,
  })
})

test('a jwks_uri is kept as written, never checked: signing in never uses it', async (t) => {
  for (const jwks_uri of [
    'http://keys.example.com/jwks',
    'not a url',
    7,
    undefined,
  ]) {
    const as = await server(t, {
      metadataChange: (metadata) => ({ ...metadata, jwks_uri }),
    })
    const found = await discover(new URL(as.resource))
    assert.equal(found.authServer.jwksUri, jwks_uri)
    assert.equal(found.authServer.tokenEndpoint.href, `${as.issuer}/token`)
  }
})

test('what the metadata says it supports is read as lists, and only as lists', async (t) => {
  const as = await server(t, {
    iss: true,
    metadataChange: (metadata) => ({
      ...metadata,
      code_challenge_methods_supported: 'S256',
      scopes_supported: ['a', 2],
      client_id_metadata_document_supported: true,
    }),
  })
  const { authServer } = await discover(new URL(as.resource))
  assert.deepEqual(authServer.codeChallengeMethods, [])
  assert.equal(authServer.scopesSupported, undefined)
  assert.equal(authServer.sendsIssuer, true)
  assert.equal(authServer.acceptsClientUrl, true)
  // Only true is yes.
  const unsure = await server(t, {
    metadataChange: (metadata) => ({
      ...metadata,
      authorization_response_iss_parameter_supported: 'true',
      client_id_metadata_document_supported: 'true',
    }),
  })
  const said = (await discover(new URL(unsure.resource))).authServer
  assert.equal(said.sendsIssuer, false)
  assert.equal(said.acceptsClientUrl, false)
})

test('metadata named by configuration must be metadata, and needs no resource metadata', async (t) => {
  const as = await server(t, { prm: 'html' })
  await assert.rejects(
    discover(new URL(as.resource), {
      authServerMetadataUrl: `${as.origin}/.well-known/oauth-protected-resource`,
    }),
    { message: /No authorization server metadata at .* \(it answered 200\)/ },
  )
  const found = await discover(new URL(as.resource), {
    authServerMetadataUrl: `${as.origin}/.well-known/oauth-authorization-server`,
    issuer: as.issuer,
  })
  assert.equal(found.authServer.issuer, as.issuer)
  assert.equal(found.scopesSupported, undefined)
})

test('metadata that is not an object is no metadata', async (t) => {
  const as = await server(t, { metadataChange: () => 'not an object' })
  await assert.rejects(discover(new URL(as.resource)), {
    message: `No usable authorization server for ${as.resource}. ${as.issuer}: no metadata found`,
  })
})

test('a resource that is not a URL is not this one', async (t) => {
  const as = await server(t, {
    prmChange: (prm) => ({ ...prm, resource: 'not a url' }),
  })
  await assert.rejects(discover(new URL(as.resource)), {
    message: /is for the resource not a url, not/,
  })
})

test('metadata for the server’s origin, or a path above it, covers it, and names the resource used', async (t) => {
  for (const [named, ok] of [
    ['', true],
    ['/', true],
    ['/mcp', true],
    ['/mcp/', true],
    ['/mc', false],
    ['/mcp/deeper', false],
    ['/mcp?tenant=1', false],
  ] as const) {
    const as = await server(t, {
      prmChange: (prm) => ({
        ...prm,
        resource: `${new URL(String(prm.resource)).origin}${named}`,
      }),
    })
    const found = discover(new URL(as.resource))
    if (ok)
      assert.equal(
        (await found).resource,
        `${new URL(as.resource).origin}${named}`,
        named,
      )
    else await assert.rejects(found, /is for the resource/, named)
  }
})

test('a resource covers only the paths below it, never one it merely ends', () => {
  for (const [named, expected, ok] of [
    ['https://mcp.example/mcp', 'https://mcp.example/mcp/tools', true],
    ['https://mcp.example/a/', 'https://mcp.example/a/b/c', true],
    ['https://mcp.example/mcp', 'https://mcp.example/tenant/mcp', false],
    ['https://mcp.example/b/c', 'https://mcp.example/a/b/c', false],
  ] as const)
    assert.equal(covers(named, expected), ok, `${named} ${expected}`)
})

test('an issuer that differs only by a trailing slash is the same, and the metadata’s own spelling is kept', async (t) => {
  const as = await server(t, {
    metadataChange: (metadata) => ({
      ...metadata,
      issuer: `${metadata.issuer}/`,
    }),
  })
  const found = await discover(new URL(as.resource))
  assert.equal(found.authServer.issuer, `${as.issuer}/`)
  // Pinned with or without one.
  for (const issuer of [as.issuer, `${as.issuer}/`])
    assert.equal(
      (await discover(new URL(as.resource), { issuer })).authServer.issuer,
      `${as.issuer}/`,
    )
  const named = await discover(new URL(as.resource), {
    authServerMetadataUrl: `${as.issuer}/.well-known/oauth-authorization-server`,
    issuer: as.issuer,
  })
  assert.equal(named.authServer.issuer, `${as.issuer}/`)
  // Metadata with no issuer, or one that is not a string, is no one's.
  for (const issuer of [undefined, 7]) {
    const odd = await server(t, {
      metadataChange: (metadata) => ({ ...metadata, issuer }),
    })
    await assert.rejects(
      discover(new URL(odd.resource)),
      /No usable authorization server/,
    )
  }
})

test('metadata named by configuration with no issuer in it is refused', async (t) => {
  const as = await server(t, {
    metadataChange: (metadata) => ({ ...metadata, issuer: undefined }),
  })
  await assert.rejects(
    discover(new URL(as.resource), {
      authServerMetadataUrl: `${as.issuer}/.well-known/oauth-authorization-server`,
    }),
    { name: 'OAuthDiscoveryError', message: /is for the issuer undefined/ },
  )
})

test('a remote server cannot steer discovery at this machine', async (t) => {
  // A server elsewhere, answered here without the network.
  const answers: Record<string, unknown> = {
    'https://mcp.example/.well-known/oauth-protected-resource/mcp': {
      resource: 'https://mcp.example/mcp',
      authorization_servers: ['http://localhost:9/', 'https://as.example'],
    },
    'https://as.example/.well-known/oauth-authorization-server': {
      issuer: 'https://as.example',
      token_endpoint: 'http://127.0.0.1:9/token',
    },
  }
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    const body = answers[String(url)]
    return body ? Response.json(body) : new Response('', { status: 404 })
  })
  await assert.rejects(
    discover(new URL('https://mcp.example/mcp')),
    (error: Error) => {
      assert.match(
        error.message,
        /http:\/\/localhost:9\/: The issuer points at this machine, and https:\/\/mcp\.example is not on it/,
      )
      assert.match(
        error.message,
        /https:\/\/as\.example: The token_endpoint points at this machine, and https:\/\/as\.example is not on it/,
      )
      return true
    },
  )
})

test('issuers may be pinned as a list, any of which the resource names; what it names is said', async (t) => {
  const as = await server(t)
  const many = await server(t, {
    prmChange: (prm) => ({
      ...prm,
      authorization_servers: ['https://one.example', 'https://two.example'],
    }),
  })
  await assert.rejects(
    discover(new URL(many.resource), { issuer: 'https://elsewhere.example' }),
    /it names https:\/\/one\.example, https:\/\/two\.example$/,
  )
  const found = await discover(new URL(as.resource), {
    issuer: ['https://other.example', `${as.issuer}/`],
  })
  assert.equal(found.authServer.issuer, as.issuer)
  assert.deepEqual(found.listed, [as.issuer])
  await assert.rejects(
    discover(new URL(as.resource), {
      issuer: ['https://a.example', 'https://b.example'],
    }),
    {
      message: `The resource ${as.resource} does not name the issuer https://a.example or https://b.example that is configured; it names ${as.issuer}`,
    },
  )
  const url = `${as.origin}/.well-known/oauth-authorization-server`
  const named = await discover(new URL(as.resource), {
    authServerMetadataUrl: url,
    issuer: ['https://a.example', as.issuer],
  })
  assert.deepEqual(named.listed, [as.issuer])
  await assert.rejects(
    discover(new URL(as.resource), {
      authServerMetadataUrl: url,
      issuer: ['https://a.example', 'https://b.example'],
    }),
    { message: /not https:\/\/a\.example or https:\/\/b\.example;/ },
  )
  // A server without resource metadata lists none.
  const old = await server(t, { prm: 'none' })
  assert.equal((await discover(new URL(old.resource))).listed, undefined)
  assert.equal(
    (
      await discover(new URL(old.resource), {
        authServerMetadataUrl: `${old.origin}/.well-known/oauth-authorization-server`,
      })
    ).listed,
    undefined,
  )
})

// Explicit endpoints: an authorization server without metadata (GitHub
// apps, Slack, Salesforce), configured by its token and login addresses.

test('a server configured by its endpoints is not looked up, and is known by its issuer, else its token endpoint', async (t) => {
  const as = await server(t, { prm: 'none', metadata: 'none' })
  const endpoints = {
    tokenUrl: 'https://login.example/oauth/token/?v=1',
    authorizationUrl: 'https://login.example/oauth/authorize',
  }
  const found = await discover(new URL(`${as.resource}?q=1`), { endpoints })
  assert.deepEqual(found.authServer, {
    // Known by its token endpoint, less its query and one trailing
    // slash, so the same server configured either way is one login.
    issuer: 'https://login.example/oauth/token',
    authorizationEndpoint: new URL(endpoints.authorizationUrl),
    tokenEndpoint: new URL(endpoints.tokenUrl),
    codeChallengeMethods: [],
    sendsIssuer: false,
    acceptsClientUrl: false,
    guessed: false,
    issuerFromTokenUrl: true,
  })
  const plain = await discover(new URL(as.resource), {
    endpoints: { tokenUrl: 'https://login.example/oauth/token' },
  })
  assert.equal(plain.authServer.issuer, 'https://login.example/oauth/token')
  // Only one slash goes: a path that ends in two keeps one.
  const doubled = await discover(new URL(as.resource), {
    endpoints: { tokenUrl: 'https://login.example/oauth/token//' },
  })
  assert.equal(doubled.authServer.issuer, 'https://login.example/oauth/token/')
  // At the root, the origin alone.
  const root = await discover(new URL(as.resource), {
    endpoints: { tokenUrl: 'https://login.example/' },
  })
  assert.equal(root.authServer.issuer, 'https://login.example')
  assert.equal(found.resource, `${as.resource}?q=1`)
  assert.equal(found.resourceId, as.resource)
  assert.equal(found.scopesSupported, undefined)
  assert.equal(found.listed, undefined)
  // Only the resource's metadata was looked for; no server's.
  assert.ok(paths(as).every((path) => path.includes('protected-resource')))

  // An issuer configured names it; a token endpoint alone is enough.
  const named = await discover(new URL(as.resource), {
    endpoints: { tokenUrl: endpoints.tokenUrl },
    issuer: 'https://login.example',
  })
  assert.equal(named.authServer.issuer, 'https://login.example')
  assert.equal(named.authServer.authorizationEndpoint, undefined)
  assert.equal(named.authServer.issuerFromTokenUrl, undefined)
})

test('a server configured by its endpoints still reads what the resource says of itself', async (t) => {
  const as = await server(t)
  const found = await discover(new URL(as.resource), {
    endpoints: { tokenUrl: `${as.issuer}/token` },
  })
  assert.deepEqual(found.scopesSupported, ['read', 'write'])
  assert.deepEqual(found.listed, [as.issuer])
  assert.equal(found.authServer.issuer, `${as.issuer}/token`)
  assert.equal(found.authServer.revocationEndpoint, undefined)
  assert.deepEqual(paths(as), ['/.well-known/oauth-protected-resource/mcp'])
})

test('endpoints that are not safe to send credentials to are refused, by name', async (t) => {
  const as = await server(t, { prm: 'none' })
  const refused = async (
    endpoints: { tokenUrl: string; authorizationUrl?: string },
    message: RegExp,
  ) =>
    assert.rejects(discover(new URL(as.resource), { endpoints }), {
      name: 'OAuthHttpError',
      message,
    })
  await refused(
    { tokenUrl: 'http://login.example/token' },
    /^The tokenUrl must use https \(http only on this machine\)/,
  )
  await refused({ tokenUrl: 'not a url' }, /^The tokenUrl is not a URL/)
  await refused(
    {
      tokenUrl: 'https://login.example/token',
      authorizationUrl: 'https://u:p@login.example/authorize',
    },
    /^The authorizationUrl must not carry a user name/,
  )
})

test('a grant’s server is looked up by its issuer alone', async (t) => {
  const as = await server(t)
  const found = await authServerAt(as.issuer)
  assert.equal(found?.issuer, as.issuer)
  assert.equal(found?.revocationEndpoint?.href, `${as.issuer}/revoke`)
  const bare = await server(t, { metadata: 'none' })
  assert.equal(await authServerAt(bare.issuer), undefined)
})

test('an address guessed at that cannot answer now is passed over; if none has it, it is busy', async (t) => {
  // A proxy in front of the path answers 502; the root has the metadata.
  const root = await server(t, {
    prm: 'root',
    failing: { '/.well-known/oauth-protected-resource/mcp': 502 },
  })
  const found = await discover(new URL(root.resource))
  assert.equal(found.authServer.issuer, root.issuer)
  // The same for the issuer's: OpenID Connect's place, after RFC 8414's.
  const oidc = await server(t, {
    metadata: 'oidc',
    failing: { '/.well-known/oauth-authorization-server': 429 },
  })
  assert.equal(
    (await discover(new URL(oidc.resource))).authServer.issuer,
    oidc.issuer,
  )
  // Nowhere has it, and none could say: busy, not missing. Several could
  // not: the first is said.
  const both = await server(t, {
    metadata: 'oidc',
    failing: {
      '/.well-known/oauth-authorization-server': 503,
      '/.well-known/openid-configuration': 429,
    },
  })
  await assert.rejects(discover(new URL(both.resource)), (error: Error) => {
    assert.ok(error instanceof OAuthBusyError)
    assert.equal(
      error.message,
      `The authorization server metadata at ${both.origin} answered 503: try again later`,
    )
    return true
  })
  const prmBusy = await server(t, {
    prm: 'root',
    failing: {
      '/.well-known/oauth-protected-resource/mcp': 502,
      '/.well-known/oauth-protected-resource': 503,
    },
  })
  await assert.rejects(discover(new URL(prmBusy.resource)), (error: Error) => {
    assert.ok(error instanceof OAuthBusyError)
    assert.equal(
      error.message,
      `The resource metadata at ${prmBusy.origin} answered 502: try again later`,
    )
    return true
  })
  // One answered "not here" (or sent the gateway elsewhere): the server
  // has none, as if none could not say.
  for (const [failing, awayFrom] of [
    [{ '/.well-known/openid-configuration': 404 }, []],
    [{}, ['/.well-known/openid-configuration']],
  ] as const) {
    const none = await server(t, {
      metadata: 'oidc',
      failing: { '/.well-known/oauth-authorization-server': 503, ...failing },
      awayFrom: [...awayFrom],
    })
    await assert.rejects(
      discover(new URL(none.resource)),
      (error: Error) =>
        error.name === 'OAuthDiscoveryError' &&
        /: no metadata found$/.test(error.message),
    )
  }
  // So a resource whose metadata is nowhere is one from before it: its
  // origin's authorization server is used.
  const prmNone = await server(t, {
    prm: 'root',
    failing: {
      '/.well-known/oauth-protected-resource/mcp': 502,
      '/.well-known/oauth-protected-resource': 404,
    },
  })
  const legacy = await discover(new URL(prmNone.resource))
  assert.equal(legacy.listed, undefined)
  assert.equal(legacy.resourceId, prmNone.resource)
  assert.equal(legacy.authServer.issuer, prmNone.issuer)
})

test('an address the server pointed to, or the configuration named, that cannot answer now is busy', async (t) => {
  const as = await server(t, {
    prm: 'root',
    failing: {
      '/.well-known/oauth-protected-resource/mcp': 503,
      '/.well-known/oauth-authorization-server': 503,
    },
  })
  // Its 401 pointed at the path; the root, which has it, is not looked at.
  await assert.rejects(
    discover(new URL(as.resource), {
      resourceMetadataUrl: `${as.origin}/.well-known/oauth-protected-resource/mcp`,
    }),
    OAuthBusyError,
  )
  assert.ok(
    !paths(as).includes('/.well-known/oauth-protected-resource'),
    paths(as).join(' '),
  )
  await assert.rejects(
    discover(new URL(as.resource), {
      authServerMetadataUrl: `${as.origin}/.well-known/oauth-authorization-server`,
    }),
    (error: Error) => {
      assert.ok(error instanceof OAuthBusyError)
      assert.equal(
        error.message,
        `The authorization server metadata at ${as.origin} answered 503: try again later`,
      )
      return true
    },
  )
})
