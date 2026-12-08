import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig, type Config } from '../src/config/configFile.js'
import { servedEntries } from '../src/invocation.js'
import { printableConfig } from '../src/config/printableConfig.js'
import { ASYMMETRIC } from '../src/config/jwtSettings.js'

// `jwt` in a config file: the access tokens a listening server takes. No
// file that loads today has it (an unknown key fails a load), so a `jwt`
// that is wrong in any way fails the load: a server whose check can't be
// honoured is never started open.

const local = { command: 'node', args: ['server.js'] }
const remote = { url: 'https://r.example/mcp', type: 'streamableHttp' }
const issuer = 'https://as.example'

const load = (value: unknown) =>
  loadConfig('servers.json', JSON.stringify(value, null, 2), {})

const loaded = (value: unknown) => {
  const result = load(value)
  assert.ok('config' in result, JSON.stringify(result))
  return result.config as Config
}

// The load's error, without where in the file it is.
const refused = (value: unknown) => {
  const result = load(value)
  assert.ok('error' in result, `loaded: ${JSON.stringify(value)}`)
  return result.error.replace(/^Error: servers\.json:\d+:\d+: /, '')
}

// A loaded config as the command line passes it on, with no keys of its own.
const overridden = (config: Config) =>
  ({ config, extraKeys: [], extraKeyFiles: [] }) as never

const onEntry = (jwt: unknown) => ({ mcpServers: { a: { ...local, jwt } } })

test('every field is kept as written, for the entry and for --printConfig', () => {
  const jwt = {
    issuer: [issuer, 'http://127.0.0.1:9000/tenant'],
    audience: ['https://gw.example/a/mcp', 'api://gw'],
    requiredScopes: 'mcp:read mcp:write',
    resource: 'https://gw.example/a/mcp',
    authorizationServers: issuer,
    resourceName: 'Files',
    resourceDocumentation: 'https://gw.example/docs#use',
    algorithms: ['RS256', 'ES256'],
    clockSkew: 0,
  }
  const config = loaded(onEntry(jwt))
  assert.deepEqual(config.entries[0].jwt, jwt)
  const [{ argv }] = servedEntries(overridden(config), false)
  assert.deepEqual(argv.jwt, jwt)
  assert.deepEqual(
    (printableConfig(config) as { mcpServers: { a: { jwt: unknown } } })
      .mcpServers.a.jwt,
    jwt,
  )
  // One jwksUrl, for one issuer; scopes as a list.
  const one = {
    issuer,
    jwksUrl: 'https://as.example/keys',
    requiredScopes: ['a', 'b:c'],
  }
  assert.deepEqual(loaded(onEntry(one)).entries[0].jwt, one)
})

test('a top-level jwt is every entry’s, and an entry’s own replaces it', () => {
  const top = { issuer }
  const own = { issuer: 'https://other.example' }
  const config = loaded({
    jwt: top,
    mcpServers: { a: local, b: { ...local, jwt: own } },
  })
  const served = servedEntries(overridden(config), true)
  assert.deepEqual(
    served.map(({ argv }) => argv.jwt),
    [top, own],
  )
})

test('anything but an object is refused, and false says what to do instead', () => {
  for (const value of ['https://as.example', [issuer], null, 1, true])
    assert.match(
      refused(onEntry(value)),
      /jwt: Expected an object with "issuer"/,
    )
  assert.match(
    refused(onEntry(false)),
    /jwt: There is no "jwt": false\. To serve one server without it, set "jwt" on the servers that need it/,
  )
})

test('an issuer is required, as an https URL (http only on this machine) with no query', () => {
  assert.match(
    refused(onEntry({})),
    /jwt: Add "issuer": the URL of the server that issues the tokens/,
  )
  for (const [value, message] of [
    ['', /Expected a non-empty string/],
    [' ', /Expected a non-empty string/],
    [7, /Expected a non-empty string/],
    ['as.example', /"as\.example" is not an http\(s\) URL/],
    ['ftp://as.example', /is not an http\(s\) URL/],
    ['http://as.example', /Must use https \(http only on this machine\)/],
    ['https://u:p@as.example', /must not carry a user name or password/],
    ['https://u@as.example', /must not carry a user name or password/],
    ['https://:p@as.example', /must not carry a user name or password/],
    ['https://as.example/#x', /must not have a fragment/],
    ['https://as.example/?tenant=a', /An issuer has no query/],
    ['https://as.example/\n', /no control characters/],
    ['https://as.example/\u007f', /no control characters/],
    [[], /Expected a value or a non-empty list/],
    [[null], /Expected a non-empty string/],
  ] as const)
    assert.match(refused(onEntry({ issuer: value })), message, String(value))
  for (const value of [
    'http://127.0.0.1:1',
    'http://localhost',
    'http://[::1]',
  ])
    assert.ok('config' in load(onEntry({ issuer: value })), value)
  // In a list, the one that is wrong is named.
  assert.match(
    refused(onEntry({ issuer: [issuer, 'http://as.example'] })),
    /jwt\.issuer\[1\]: Must use https/,
  )
})

test('an issuer given as an object, and the reserved fields, are not supported in this version', () => {
  assert.match(
    refused(onEntry({ issuer: [{ issuer, jwksUrl: `${issuer}/k` }] })),
    /jwt\.issuer\[0\]: An issuer with its own keys, audience or algorithms is not supported in this version/,
  )
  assert.match(
    refused(onEntry({ issuer: { issuer } })),
    /is not supported in this version/,
  )
  for (const key of [
    'introspectionUrl',
    'introspectionClientId',
    'introspectionClientSecret',
    'introspectionClientSecretFile',
  ])
    assert.match(
      refused(onEntry({ issuer, [key]: 'x' })),
      new RegExp(
        `jwt\\.${key}: "${key}" \\(checking opaque tokens by introspection\\) is not supported in this version`,
      ),
    )
  assert.match(
    refused(onEntry({ issuer, principalClaim: 'email' })),
    /"principalClaim" \(naming users by a claim other than sub\) is not supported in this version/,
  )
})

test('an unknown field fails the load, with the name meant when it is a known spelling', () => {
  for (const [key, meant] of [
    ['issuers', 'issuer'],
    ['iss', 'issuer'],
    ['aud', 'audience'],
    ['audiences', 'audience'],
    ['jwksUri', 'jwksUrl'],
    ['jwks_uri', 'jwksUrl'],
    ['jwks', 'jwksUrl'],
    ['scopes', 'requiredScopes'],
    ['requiredScope', 'requiredScopes'],
    ['required_scopes', 'requiredScopes'],
    ['authorizationServer', 'authorizationServers'],
    ['authorization_servers', 'authorizationServers'],
    ['resource_name', 'resourceName'],
    ['resource_documentation', 'resourceDocumentation'],
    ['algs', 'algorithms'],
    ['supportedAlgorithms', 'algorithms'],
    ['clockTolerance', 'clockSkew'],
    ['leeway', 'clockSkew'],
  ])
    assert.match(
      refused(onEntry({ issuer, [key]: 'x' })),
      new RegExp(
        `jwt\\.${key}: Unknown key "${key}"\\. Did you mean "${meant}"\\?$`,
      ),
    )
  assert.match(
    refused(onEntry({ issuer, colour: 'blue' })),
    /jwt\.colour: Unknown key "colour"\.$/,
  )
})

test('jwksUrl is one fetchable URL, and only for one issuer', () => {
  assert.match(
    refused(
      onEntry({
        issuer: [issuer, 'https://b.example'],
        jwksUrl: `${issuer}/k`,
      }),
    ),
    /jwt\.jwksUrl: One "jwksUrl" can't hold the keys of several issuers/,
  )
  // A list of one issuer is one issuer.
  assert.ok(
    'config' in load(onEntry({ issuer: [issuer], jwksUrl: `${issuer}/k` })),
  )
  assert.match(
    refused(onEntry({ issuer, jwksUrl: 'http://as.example/k' })),
    /jwt\.jwksUrl: Must use https/,
  )
  assert.match(
    refused(onEntry({ issuer, jwksUrl: ['https://a/k'] })),
    /jwt\.jwksUrl: Expected a non-empty string/,
  )
})

test('audience, resourceName: non-empty strings; resource and resourceDocumentation: web URLs', () => {
  assert.match(
    refused(onEntry({ issuer, audience: '' })),
    /jwt\.audience: Expected a non-empty string/,
  )
  assert.match(
    refused(onEntry({ issuer, audience: [] })),
    /jwt\.audience: Expected a value or a non-empty list/,
  )
  assert.match(
    refused(onEntry({ issuer, audience: ['a', 1] })),
    /jwt\.audience\[1\]: Expected a non-empty string/,
  )
  assert.match(
    refused(onEntry({ issuer, resourceName: '' })),
    /jwt\.resourceName: Expected a non-empty string/,
  )
  assert.match(
    refused(onEntry({ issuer, resource: 'https://gw.example/mcp?x=1' })),
    /jwt\.resource: A resource has no query/,
  )
  assert.match(
    refused(onEntry({ issuer, resource: 'gw.example/mcp' })),
    /jwt\.resource: "gw\.example\/mcp" is not an http\(s\) URL/,
  )
  assert.match(
    refused(onEntry({ issuer, resource: 'https://gw.example/mcp#a' })),
    /jwt\.resource: A URL here must not have a fragment/,
  )
  // A resource may be plain http on another machine: it is warned about
  // when the gateway starts, not refused (a proxy may add https before it).
  assert.ok(
    'config' in load(onEntry({ issuer, resource: 'http://gw.example/mcp' })),
  )
  assert.ok(
    'config' in
      load(onEntry({ issuer, resourceDocumentation: 'http://docs.example/x' })),
  )
  assert.match(
    refused(onEntry({ issuer, resourceDocumentation: 'mailto:a@b.c' })),
    /jwt\.resourceDocumentation: "mailto:a@b\.c" is not an http\(s\) URL/,
  )
  assert.match(
    refused(onEntry({ issuer, authorizationServers: ['http://as.example'] })),
    /jwt\.authorizationServers\[0\]: Must use https/,
  )
})

test('requiredScopes: scope tokens, so the challenge that names them stays well-formed', () => {
  for (const value of ['a b', 'mcp:read', '!#$%&()*+,-./:;<=>?@[]^_`{|}~'])
    assert.ok(
      'config' in load(onEntry({ issuer, requiredScopes: value })),
      value,
    )
  for (const value of ['a  b', ' a', 'a ', 'a"b', 'a\\b', 'é'])
    assert.match(
      refused(onEntry({ issuer, requiredScopes: value })),
      /jwt\.requiredScopes: Expected scopes separated by single spaces, each of printable characters other than " and \\/,
      value,
    )
  for (const value of ['a b', 'a"', 'a\\'])
    assert.match(
      refused(onEntry({ issuer, requiredScopes: ['ok', value] })),
      /jwt\.requiredScopes\[1\]: A scope is printable characters other than space, " and \\; give each scope as its own string/,
      value,
    )
  assert.match(
    refused(onEntry({ issuer, requiredScopes: [] })),
    /Expected a value or a non-empty list/,
  )
})

test('algorithms: asymmetric only; none and shared secrets are refused by name', () => {
  for (const name of ASYMMETRIC)
    assert.ok('config' in load(onEntry({ issuer, algorithms: [name] })), name)
  assert.match(
    refused(onEntry({ issuer, algorithms: ['RS256', 'none'] })),
    /jwt\.algorithms\[1\]: "none" is refused: tokens are checked only against the issuer's published public keys, so an unsigned token is never accepted/,
  )
  for (const name of ['HS256', 'HS384', 'HS512', 'hs256'])
    assert.match(
      refused(onEntry({ issuer, algorithms: [name] })),
      new RegExp(
        `"${name}" is refused: .* so one signed with a shared secret is never accepted`,
      ),
    )
  for (const value of ['RS256', [], {}])
    assert.match(
      refused(onEntry({ issuer, algorithms: value })),
      /jwt\.algorithms: Expected a non-empty list of algorithms, such as \["RS256"\]/,
    )
  for (const value of ['rs256', 'RSA-OAEP', 1, 'NONE'])
    assert.match(
      refused(onEntry({ issuer, algorithms: [value] })),
      /jwt\.algorithms\[0\]: Expected one of "RS256", .*"Ed25519"/,
      String(value),
    )
})

test('clockSkew: whole ms from 0 to five minutes', () => {
  for (const value of [0, 1, 60000, 300000])
    assert.ok('config' in load(onEntry({ issuer, clockSkew: value })))
  for (const value of [-1, 300001, 1.5, '60000', null])
    assert.match(
      refused(onEntry({ issuer, clockSkew: value })),
      /jwt\.clockSkew: Expected a whole number of ms from 0 to 300000/,
      String(value),
    )
})

test('jwt is about a URL: not set on one of the servers combined on it', () => {
  assert.match(
    refused({
      mcpServers: { a: { mcpServers: { one: { ...local, jwt: { issuer } } } } },
    }),
    /mcpServers\.a\.mcpServers\.one\.jwt/,
  )
  // On the entry that combines them, it is.
  assert.ok(
    'config' in
      load({
        mcpServers: { a: { jwt: { issuer }, mcpServers: { one: local } } },
      }),
  )
})

test('a value from the environment is checked as written', () => {
  const result = loadConfig(
    'servers.json',
    JSON.stringify(onEntry({ issuer: '${ISSUER}' })),
    { ISSUER: 'http://as.example' },
  )
  assert.ok('error' in result)
  assert.match(result.error, /jwt\.issuer: Must use https/)
})

// B5: with `jwt`, everyone the issuer signs in gets in, and a remote
// server's `oauth` would reach it as one account for all of them.
test('jwt with a remote server’s oauth needs "tokenSharing": "shared", said where the oauth is', () => {
  const message =
    /"jwt" lets in everyone its issuer signs in, and this "oauth" would reach the remote server as one account for all of them\. If that is meant, set "tokenSharing": "shared" here; an account per user \("user"\) is not supported in this version/
  // On the entry.
  const own = refused({
    mcpServers: { a: { ...remote, jwt: { issuer }, oauth: true } },
  })
  assert.match(own, /^mcpServers\.a\.oauth: /)
  assert.match(own, message)
  // From the top level, either of them.
  assert.match(
    refused({ oauth: true, jwt: { issuer }, mcpServers: { a: remote } }),
    /^oauth: .*"jwt" lets in everyone/,
  )
  assert.match(
    refused({ oauth: {}, mcpServers: { a: { ...remote, jwt: { issuer } } } }),
    /^oauth: /,
  )
  // A combined entry's remote server, from the entry's jwt.
  assert.match(
    refused({
      mcpServers: {
        a: {
          jwt: { issuer },
          mcpServers: { one: { ...remote, oauth: { clientId: 'gw' } } },
        },
      },
    }),
    /^mcpServers\.a\.mcpServers\.one\.oauth: .*"tokenSharing": "shared"/,
  )
  // And from the top level's, through the entry.
  assert.match(
    refused({
      jwt: { issuer },
      oauth: true,
      mcpServers: { a: { mcpServers: { one: remote, two: local } } },
    }),
    /^oauth: .*"jwt" lets in everyone/,
  )
  // Said, it loads; and without either, nothing changes.
  for (const value of [
    {
      mcpServers: {
        a: { ...remote, jwt: { issuer }, oauth: { tokenSharing: 'shared' } },
      },
    },
    {
      jwt: { issuer },
      oauth: { tokenSharing: 'shared' },
      mcpServers: { a: { mcpServers: { one: remote } } },
    },
    { mcpServers: { a: { ...remote, oauth: true } } },
    { mcpServers: { a: { ...remote, jwt: { issuer } } } },
    // Off for the server: nothing to share.
    {
      jwt: { issuer },
      oauth: true,
      mcpServers: { a: { ...remote, oauth: false } },
    },
    // A server with a process has no sign-in.
    { jwt: { issuer }, oauth: true, mcpServers: { a: local } },
  ])
    assert.ok('config' in load(value), JSON.stringify(value))
})
