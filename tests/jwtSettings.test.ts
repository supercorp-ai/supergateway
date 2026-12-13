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
})

test('"principalClaim" is a claim name, or one for each kind of token', () => {
  for (const principalClaim of ['oid', { accessToken: 'uid', idToken: 'sub' }])
    assert.deepEqual(
      loaded(onEntry({ issuer, principalClaim })).entries[0].jwt,
      { issuer, principalClaim },
    )
  for (const [principalClaim, said] of [
    ['', /jwt\.principalClaim: Expected a non-empty string/],
    [7, /jwt\.principalClaim: Expected a claim name, or/],
    [
      ' oid',
      /jwt\.principalClaim: Expected the name of a top-level claim, such as "oid"/,
    ],
    [
      'realm.user',
      /jwt\.principalClaim: Expected the name of a top-level claim/,
    ],
    [
      null,
      /jwt\.principalClaim: Expected a claim name, or \{"accessToken": claim, "idToken": claim\}/,
    ],
    [['oid'], /jwt\.principalClaim: Expected a claim name, or/],
    [
      { accessToken: 'uid' },
      /jwt\.principalClaim: Add "idToken": the claim that names a user/,
    ],
    [{ idToken: 'sub' }, /jwt\.principalClaim: Add "accessToken"/],
    [{}, /jwt\.principalClaim: Add "accessToken"/],
    [
      { accessToken: 'uid', idToken: '' },
      /jwt\.principalClaim\.idToken: Expected a non-empty string/,
    ],
    [
      { accessToken: 'a.b', idToken: 'sub' },
      /jwt\.principalClaim\.accessToken: Expected the name of a top-level claim/,
    ],
    [
      { accessToken: 'uid', idToken: 'sub', id: 'x' },
      /jwt\.principalClaim\.id: Unknown key "id"/,
    ],
  ] as const)
    assert.match(refused(onEntry({ issuer, principalClaim })), said)
  // What other gateways call it.
  for (const key of ['userClaim', 'subjectClaim', 'claim'])
    assert.match(
      refused(onEntry({ issuer, [key]: 'oid' })),
      new RegExp(
        `jwt\\.${key}: Unknown key "${key}"\\. Did you mean "principalClaim"\\?`,
      ),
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
  // Each by its name, as configs spell them: the list is the default too.
  const names = [
    'RS256',
    'RS384',
    'RS512',
    'PS256',
    'PS384',
    'PS512',
    'ES256',
    'ES384',
    'ES512',
    'EdDSA',
    'Ed25519',
  ]
  assert.deepEqual(ASYMMETRIC, names)
  for (const name of names)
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
  // Named a shared secret only where its name begins so, and is a name.
  for (const value of ['rs256', 'RSA-OAEP', 1, 'NONE', 'XHS256', ['HS256']])
    assert.match(
      refused(onEntry({ issuer, algorithms: [value] })),
      new RegExp(
        `jwt\\.algorithms\\[0\\]: Expected one of ${names.map((name) => `"${name}"`).join(', ')}`,
      ),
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
    /"jwt" lets in everyone its issuer signs in, and this "oauth" would reach the remote server as one account for all of them\. If that is meant, set "tokenSharing": "shared" here; for each user's own account, "user"/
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

// `tokenSharing: "user"`: each user's own account at the remote server,
// through the gateway's connect page under `baseUrl`. With `jwt` (a file
// no version before loaded), what can't work fails the load; without it,
// as for every `oauth` problem, the login fails, and the file loads.
const BASE_URL = 'https://gw.example'
const perUser = (oauth: object = {}, more: object = {}) => ({
  baseUrl: BASE_URL,
  jwt: { issuer },
  mcpServers: {
    a: { ...remote, oauth: { tokenSharing: 'user', ...oauth }, ...more },
  },
})

test('"tokenSharing": "user" loads with "jwt" and an https or loopback "baseUrl"', () => {
  for (const value of [
    perUser(),
    { ...perUser(), baseUrl: 'http://127.0.0.1:8000/gw/' },
    { ...perUser(), baseUrl: 'http://localhost:8000' },
    // The entry's own baseUrl and jwt.
    {
      mcpServers: {
        a: {
          ...remote,
          baseUrl: BASE_URL,
          jwt: { issuer },
          oauth: { tokenSharing: 'user' },
        },
      },
    },
    // From the top level, for a combined entry's remote server.
    {
      baseUrl: BASE_URL,
      jwt: { issuer },
      oauth: { tokenSharing: 'user' },
      mcpServers: { a: { mcpServers: { one: remote, two: local } } },
    },
  ]) {
    const config = loaded(value)
    const entry = config.entries[0]
    const oauth =
      entry.oauth ??
      ('members' in entry.server ? entry.server.members[0].oauth : undefined)
    assert.equal(oauth?.settings.tokenSharing, 'user', JSON.stringify(value))
    assert.deepEqual(oauth?.problems, [], JSON.stringify(value))
  }
})

test('"tokenSharing": "user" without a usable "baseUrl" fails the load, said where', () => {
  const { baseUrl: _, ...noBase } = perUser()
  assert.match(
    refused(noBase),
    /^mcpServers\.a\.oauth: "tokenSharing": "user" sends each user a link to the gateway's connect page, which needs the URL people reach the gateway at: set "baseUrl" \(such as "https:\/\/mcp\.example\.com"\)/,
  )
  // Only http is allowed on this machine: not another scheme there.
  for (const baseUrl of [
    'http://gw.example',
    'ftp://gw.example',
    'ftp://127.0.0.1',
    'gw.example',
  ])
    assert.match(
      refused({ ...perUser(), baseUrl }),
      new RegExp(
        `"baseUrl" must be an https URL \\(http only on this machine\\) for the connect page of "tokenSharing": "user": its sign-ins and cookie must not cross a network in the clear\\. It is ${baseUrl.replace(/\./g, '\\.')}`,
      ),
      baseUrl,
    )
  for (const baseUrl of [
    'https://u:p@gw.example',
    'https://:p@gw.example',
    'https://gw.example/?a=1',
    'https://gw.example/#top',
  ])
    assert.match(
      refused({ ...perUser(), baseUrl }),
      /"baseUrl" must have no user name, password, query or fragment for the connect page/,
      baseUrl,
    )
})

test('"tokenSharing": "user" with a login that comes back to this machine fails the load', () => {
  for (const [key, value] of [
    ['callbackPort', 8765],
    ['callbackHost', '127.0.0.1'],
    ['callbackListen', '0.0.0.0'],
    ['redirectUrl', 'https://gw.example/cb'],
  ] as const)
    assert.match(
      refused(perUser({ [key]: value })),
      new RegExp(
        `^mcpServers\\.a\\.oauth: "${key}" is for a login that comes back to this machine\\. With "tokenSharing": "user", each user's comes back to the connect page, at "baseUrl"`,
      ),
    )
  // Each user signs in through the connect page: no method is set.
  for (const method of ['browser', 'print', 'paste', 'device'])
    assert.match(
      refused(perUser({ loginMethod: method })),
      new RegExp(
        `^mcpServers\\.a\\.oauth: "loginMethod": "${method}" signs in one account\\. With "tokenSharing": "user", each user signs in through the connect page: leave "loginMethod" out`,
      ),
    )
  // Nor is a client that is its own account anyone's.
  assert.match(
    refused(perUser({ grant: 'client_credentials', clientId: 'c' })),
    /^mcpServers\.a\.oauth: "grant": "client_credentials" makes the gateway's client its own account, which no user signs in to\. With "tokenSharing": "user", each user signs in with theirs: leave "grant" out/,
  )
})

test('without "jwt", "tokenSharing": "user" is a problem for the login, and the file loads', () => {
  const config = loaded({
    mcpServers: { a: { ...remote, oauth: { tokenSharing: 'user' } } },
  })
  assert.deepEqual(config.entries[0].oauth!.problems, [
    'mcpServers.a.oauth: "tokenSharing": "user" reaches the server as each user "jwt" lets in, and this server has no "jwt": set it, or use "tokenSharing": "shared"',
  ])
})

// "auto" and "hosted" were 4.5.0 release candidates' only: leaving the key
// out is the default, and the connect page is "tokenSharing": "user"'s own.
// Either is a value "loginMethod" does not take, wherever it is set: the
// login fails with it, as with any other, and the file loads.
test('"loginMethod": "auto" or "hosted" is a problem for the login, with or without "tokenSharing"', () => {
  for (const loginMethod of ['auto', 'hosted'])
    for (const value of [
      perUser({ loginMethod }),
      { mcpServers: { a: { ...remote, oauth: { loginMethod } } } },
      {
        jwt: { issuer },
        mcpServers: {
          a: { ...remote, oauth: { tokenSharing: 'shared', loginMethod } },
        },
      },
    ]) {
      const oauth = loaded(value).entries[0].oauth!
      assert.equal(oauth.settings.loginMethod, undefined, loginMethod)
      assert.deepEqual(
        oauth.problems,
        [
          'mcpServers.a.oauth.loginMethod must be one of "browser", "print", "paste", "device"',
        ],
        JSON.stringify(value),
      )
    }
})

test('jwt.oidc: the gateway’s own client at the issuer, checked', () => {
  const oidc = (value: unknown) => onEntry({ issuer, oidc: value })
  assert.deepEqual(loaded(oidc({ clientId: 'gw' })).entries[0].jwt!.oidc, {
    clientId: 'gw',
  })
  assert.deepEqual(
    loaded(oidc({ clientId: 'gw', clientSecretFile: '/run/secret' })).entries[0]
      .jwt!.oidc,
    { clientId: 'gw', clientSecretFile: '/run/secret' },
  )
  for (const [value, message] of [
    ['gw', /^mcpServers\.a\.jwt\.oidc: Expected an object with "clientId"/],
    [null, /Expected an object with "clientId"/],
    [['gw'], /Expected an object with "clientId"/],
    [
      {},
      /^mcpServers\.a\.jwt\.oidc: Add "clientId": the client the issuer registered the gateway as/,
    ],
    [
      { clientId: '' },
      /^mcpServers\.a\.jwt\.oidc\.clientId: Expected a non-empty string/,
    ],
    [{ clientId: 7 }, /jwt\.oidc\.clientId: Expected a non-empty string/],
    [
      { clientId: 'gw', clientSecret: ' ' },
      /jwt\.oidc\.clientSecret: Expected a non-empty string/,
    ],
    [
      { clientId: 'gw', clientSecretFile: '' },
      /jwt\.oidc\.clientSecretFile: Expected a non-empty string/,
    ],
    [
      { clientId: 'gw', clientSecret: 's', clientSecretFile: '/s' },
      /^mcpServers\.a\.jwt\.oidc: Set "clientSecret" or "clientSecretFile", not both/,
    ],
    [
      { client_id: 'gw' },
      /jwt\.oidc\.client_id: Unknown key "client_id"\. Did you mean "clientId"\?/,
    ],
    [
      { clientId: 'gw', secret: 's' },
      /Unknown key "secret"\. Did you mean "clientSecret"\?/,
    ],
    [
      { clientId: 'gw', client_secret: 's' },
      /Unknown key "client_secret"\. Did you mean "clientSecret"\?/,
    ],
    [
      { clientId: 'gw', clientSecretPath: 's' },
      /Did you mean "clientSecretFile"\?/,
    ],
    [
      { clientId: 'gw', scope: 'openid' },
      /jwt\.oidc\.scope: Unknown key "scope"\.$/,
    ],
  ] as const)
    assert.match(refused(oidc(value)), message, JSON.stringify(value))
  // One client is registered with one issuer.
  assert.match(
    refused(
      onEntry({
        issuer: [issuer, 'https://other.example'],
        oidc: { clientId: 'gw' },
      }),
    ),
    /^mcpServers\.a\.jwt\.oidc: One client can't be registered with several issuers\. Leave "oidc" out: the gateway registers itself with each issuer that lets it/,
  )
  // What other gateways call it, at jwt's level.
  for (const [key, hint] of [
    ['clientId', 'oidc\\.clientId'],
    ['client_id', 'oidc\\.clientId'],
    ['oauth', 'oidc'],
    ['client', 'oidc'],
  ])
    assert.match(
      refused(onEntry({ issuer, [key]: 'gw' })),
      new RegExp(`Unknown key "${key}"\\. Did you mean "${hint}"\\?`),
    )
})

test('--printConfig redacts the gateway’s client secret and each sign-in’s', () => {
  const config = loaded({
    outputTransport: 'streamableHttp',
    baseUrl: BASE_URL,
    jwt: { issuer, oidc: { clientId: 'gw-oidc', clientSecret: 'oidc-secret' } },
    mcpServers: {
      a: {
        ...remote,
        oauth: {
          tokenSharing: 'user',
          clientId: 'gw',
          clientSecret: 'up-secret',
        },
      },
      b: {
        mcpServers: {
          one: {
            ...remote,
            oauth: { tokenSharing: 'user', clientSecret: 'member-secret' },
          },
        },
      },
      c: { ...remote, oauth: { tokenSharing: 'user', clientId: 'public' } },
    },
  })
  const printed = JSON.stringify(printableConfig(config))
  for (const secret of ['oidc-secret', 'up-secret', 'member-secret'])
    assert.ok(!printed.includes(secret), secret)
  const shown = printableConfig(config) as {
    jwt: unknown
    mcpServers: Record<string, Record<string, unknown>>
  }
  assert.deepEqual(shown.jwt, {
    issuer,
    oidc: { clientId: 'gw-oidc', clientSecret: '<redacted>' },
  })
  // A sign-in as a file writes it.
  assert.deepEqual(shown.mcpServers.a.oauth, {
    tokenSharing: 'user',
    clientId: 'gw',
    clientSecret: '<redacted>',
  })
  assert.deepEqual(
    (shown.mcpServers.b.mcpServers as Record<string, { oauth: unknown }>).one
      .oauth,
    { tokenSharing: 'user', clientSecret: '<redacted>' },
  )
  // Without a secret, as written.
  assert.deepEqual(shown.mcpServers.c.oauth, {
    tokenSharing: 'user',
    clientId: 'public',
  })
  // Given to the library's configOf, which gave them, they are shown.
  const unredacted = JSON.stringify(printableConfig(config, false))
  for (const secret of ['oidc-secret', 'up-secret', 'member-secret'])
    assert.ok(unredacted.includes(secret), secret)
})

test('--printConfig prints each "oauth" as written: the top level’s not merged into the servers’, nothing dropped', () => {
  const file = {
    outputTransport: 'streamableHttp',
    baseUrl: BASE_URL,
    jwt: { issuer },
    oauth: { tokenSharing: 'user', scopes: ['read'], loginWait: 3000 },
    mcpServers: {
      own: { ...remote, oauth: { clientId: 'gw', clientSecret: 'up-secret' } },
      inherits: { ...remote },
      off: { ...remote, oauth: false },
      on: { ...remote, oauth: true },
      // A client may keep its own credentials in an unfamiliar shape.
      nothing: { ...remote, oauth: null },
      list: { ...remote, oauth: ['legacy-secret'] },
      scalar: { ...remote, oauth: 'legacy-secret' },
      nested: { ...remote, oauth: { clientId: { key: 'legacy-secret' } } },
      // A field this version does not know may be a secret: redacted.
      unknown: {
        ...remote,
        oauth: { client_secret: 'hint-secret', registrationToken: 'rt' },
      },
      both: {
        mcpServers: {
          one: { ...remote, oauth: { scopes: 'write' } },
          two: { ...remote },
        },
      },
    },
  }
  const config = loaded(file)
  const printed = printableConfig(config) as Record<string, unknown> & {
    mcpServers: Record<string, Record<string, unknown>>
  }
  assert.deepEqual(printed.oauth, file.oauth)
  assert.deepEqual(printed.mcpServers.own.oauth, {
    clientId: 'gw',
    clientSecret: '<redacted>',
  })
  assert.ok(!('oauth' in printed.mcpServers.inherits))
  assert.equal(printed.mcpServers.off.oauth, false)
  assert.equal(printed.mcpServers.on.oauth, true)
  assert.equal(printed.mcpServers.nothing.oauth, null)
  assert.equal(printed.mcpServers.list.oauth, '<redacted>')
  assert.equal(printed.mcpServers.scalar.oauth, '<redacted>')
  assert.deepEqual(printed.mcpServers.nested.oauth, { clientId: '<redacted>' })
  assert.doesNotMatch(JSON.stringify(printed), /legacy-secret/)
  assert.deepEqual(printed.mcpServers.unknown.oauth, {
    client_secret: '<redacted>',
    registrationToken: '<redacted>',
  })
  const both = printed.mcpServers.both.mcpServers as Record<
    string,
    Record<string, unknown>
  >
  assert.deepEqual(both.one.oauth, { scopes: 'write' })
  assert.ok(!('oauth' in both.two))
  // Unredacted, it is the file again: it loads as the same configuration.
  const again = printableConfig(config, false)
  assert.deepEqual(again, {
    ...file,
    mcpServers: {
      ...file.mcpServers,
      both: { mcpServers: file.mcpServers.both.mcpServers },
    },
  })
  assert.deepEqual(loaded(again), config)
})
