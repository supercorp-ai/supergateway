import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig, type Config } from '../src/config/configFile.js'
import { cliForEntry } from '../src/config/cliForEntry.js'
import { servedEntries } from '../src/invocation.js'
import {
  conflicts,
  mergeOAuth,
  readOAuth,
  type OAuthSettings,
} from '../src/config/oauthSettings.js'
import { printableConfig } from '../src/config/printableConfig.js'
import type { InnerServer } from '../src/config/configTypes.js'

// A remote server's `oauth` block in a config file. A file that loads today
// keeps loading, whatever its `oauth` holds: what is wrong is said when that
// server first asks for a login, never as a load failure.

const remote = { url: 'https://r.example/mcp', type: 'streamableHttp' }
const local = { command: 'node', args: ['server.js'] }

const loaded = (value: unknown) => {
  const result = loadConfig('servers.json', JSON.stringify(value), {})
  assert.ok('config' in result, JSON.stringify(result))
  return result as { config: Config; warnings: string[] }
}

const read = (value: unknown) => {
  const warnings: string[] = []
  const block = readOAuth(value, ['oauth'], warnings)
  return { block, warnings }
}

test('registration defaults and authorization parameters stay with their owner', () => {
  for (const field of [
    'clientPrivateKey',
    'clientPrivateKeyFile',
    'callbackPort',
    'redirectUrl',
  ]) {
    const top = { settings: { [field]: 'value' }, problems: [] }
    assert.ok(
      mergeOAuth(top, undefined, ['oauth'])!.problems.includes(
        `oauth.${field} is one server's: set it on the entry`,
      ),
    )
  }
  for (const name of [
    'response_type',
    'response_mode',
    'client_id',
    'redirect_uri',
    'scope',
    'state',
    'code_challenge',
    'code_challenge_method',
    'resource',
    'request',
    'request_uri',
  ]) {
    const authorizationParams = { [name]: 'other' }
    assert.deepEqual(read({ authorizationParams }).block, {
      settings: { authorizationParams },
      problems: [
        `oauth.authorizationParams cannot set ${name}; supergateway sets it`,
      ],
    })
  }
  assert.deepEqual(read({ registration: 'auto' }).block, {
    settings: { registration: 'auto' },
    problems: [],
  })
  const settings = {
    registration: 'cimd',
    authorizationUrl: 'http://localhost/authorize',
  }
  assert.deepEqual(read(settings).block, { settings, problems: [] })
})

test('every field is read as written, and true is all defaults', () => {
  const settings = {
    clientId: 'gw',
    clientSecret: 's',
    clientSecretFile: 'secret.txt',
    clientPrivateKey: '-----BEGIN PRIVATE KEY-----',
    clientPrivateKeyFile: 'key.pem',
    tokenEndpointAuthMethod: 'client_secret_post',
    registration: 'dcr',
    grant: 'authorization_code',
    loginMethod: 'device',
    scopes: ['read', 'write'],
    authServerMetadataUrl: 'http://127.0.0.1:9/meta',
    tokenUrl: 'https://as.example/token',
    authorizationUrl: 'https://as.example/authorize',
    issuer: ['https://a', 'https://b'],
    resource: false,
    authorizationParams: { audience: 'api' },
    redirectUrl: 'http://127.0.0.1:8080/cb',
    callbackPort: 8080,
    callbackHost: '127.0.0.1',
    callbackListen: '0.0.0.0',
    loginTimeout: 60000,
    loginWait: 1000,
    tokenSharing: 'shared',
  }
  // Read as written: what conflicts is said once merged (see below).
  assert.deepEqual(read(settings), {
    block: {
      settings,
      problems: [],
    },
    warnings: [],
  })
  for (const grant of ['authorization_code', 'client_credentials'])
    assert.deepEqual(read({ grant }).block, {
      settings: { grant },
      problems: [],
    })
  for (const loginMethod of ['browser', 'print', 'paste', 'device'])
    assert.deepEqual(read({ loginMethod }).block, {
      settings: { loginMethod },
      problems: [],
    })
  // 4.5.0 release candidates' "auto" (now the default, left out) and
  // "hosted" (now "tokenSharing": "user"'s own) are not taken.
  for (const loginMethod of ['auto', 'hosted'])
    assert.deepEqual(read({ loginMethod }).block, {
      settings: {},
      problems: [
        'oauth.loginMethod must be one of "browser", "print", "paste", "device"',
      ],
    })
  for (const method of [
    'none',
    'client_secret_basic',
    'client_secret_post',
    'private_key_jwt',
  ])
    assert.deepEqual(read({ tokenEndpointAuthMethod: method }).block, {
      settings: { tokenEndpointAuthMethod: method },
      problems: [],
    })
  assert.deepEqual(
    read({
      scopes: '',
      clientMetadataUrl: 'https://c/id',
      resource: 'https://r',
    }).block,
    {
      settings: {
        scopes: '',
        clientMetadataUrl: 'https://c/id',
        resource: 'https://r',
      },
      problems: [],
    },
  )
  assert.deepEqual(read(true).block, { settings: {}, problems: [] })
  assert.deepEqual(read({}), {
    block: { settings: {}, problems: [] },
    warnings: [],
  })
  assert.equal(read(false).block, false)
})

test('values that cannot be used are problems for the login, never for the load', () => {
  const { block, warnings } = read({
    clientId: '',
    clientSecret: '',
    clientSecretFile: 7,
    clientPrivateKey: '',
    clientPrivateKeyFile: false,
    tokenEndpointAuthMethod: 'tls_client_auth',
    clientMetadataUrl: 'https://c.example/',
    registration: 'manual',
    grant: 'device_code',
    loginMethod: 'tv',
    scopes: [],
    authServerMetadataUrl: 'ftp://x',
    tokenUrl: 'token',
    authorizationUrl: 'ftp://x/authorize',
    issuer: [1],
    resource: true,
    authorizationParams: { n: 1 },
    redirectUrl: 'not a url',
    callbackPort: 70000,
    callbackHost: 1,
    callbackListen: null,
    loginTimeout: 0,
    loginWait: 1.5,
    tokenSharing: 'everyone',
  })
  assert.deepEqual(warnings, [])
  assert.deepEqual((block as { settings: object }).settings, {})
  assert.deepEqual((block as { problems: string[] }).problems, [
    'oauth.clientId must be a string',
    'oauth.clientSecret must be a string',
    'oauth.clientSecretFile must be a file path',
    'oauth.clientPrivateKey must be a PEM or JWK private key',
    'oauth.clientPrivateKeyFile must be a file path',
    'oauth.tokenEndpointAuthMethod must be one of "none", "client_secret_basic", "client_secret_post", "private_key_jwt"',
    'oauth.clientMetadataUrl must be an https URL with a path',
    'oauth.registration must be one of "auto", "cimd", "dcr"',
    'oauth.grant must be one of "authorization_code", "client_credentials" (for a device login, set "loginMethod": "device")',
    'oauth.loginMethod must be one of "browser", "print", "paste", "device"',
    'oauth.scopes must be a string or a list of strings',
    'oauth.authServerMetadataUrl must be an http(s) URL',
    'oauth.tokenUrl must be an http(s) URL',
    'oauth.authorizationUrl must be an http(s) URL',
    'oauth.issuer must be a string or a list of strings',
    'oauth.resource must be a string, or false to name none',
    'oauth.authorizationParams must be an object of strings',
    'oauth.redirectUrl must be an http(s) URL',
    'oauth.callbackPort must be a port, 0 to 65535',
    'oauth.callbackHost must be a host name',
    'oauth.callbackListen must be an address',
    'oauth.loginTimeout must be a positive number of ms',
    'oauth.loginWait must be a positive number of ms',
    'oauth.tokenSharing must be one of "shared", "user"',
  ])
  for (const value of ['x', 1, null, []])
    assert.deepEqual(read(value).block, {
      settings: {},
      problems: ['oauth must be true, false or an object'],
    })
  assert.deepEqual(
    (
      read({ clientMetadataUrl: 'http://c.example/id' }).block as {
        problems: string[]
      }
    ).problems,
    ['oauth.clientMetadataUrl must be an https URL with a path'],
  )
  assert.deepEqual(
    (read({ authorizationParams: [] }).block as { problems: string[] })
      .problems,
    ['oauth.authorizationParams must be an object of strings'],
  )
  assert.deepEqual(
    (read({ authorizationParams: null }).block as { problems: string[] })
      .problems,
    ['oauth.authorizationParams must be an object of strings'],
  )
  assert.deepEqual(
    (read({ callbackPort: -1 }).block as { problems: string[] }).problems,
    ['oauth.callbackPort must be a port, 0 to 65535'],
  )
  assert.deepEqual(
    (read({ callbackPort: 1.5 }).block as { problems: string[] }).problems,
    ['oauth.callbackPort must be a port, 0 to 65535'],
  )
  assert.deepEqual(
    (read({ loginWait: '5' }).block as { problems: string[] }).problems,
    ['oauth.loginWait must be a positive number of ms'],
  )
  // Values of another type altogether.
  assert.deepEqual(
    (
      read({
        loginMethod: 5,
        authServerMetadataUrl: 5,
        scopes: 5,
        authorizationParams: 'x',
        callbackPort: '80',
      }).block as { problems: string[] }
    ).problems,
    [
      'oauth.loginMethod must be one of "browser", "print", "paste", "device"',
      'oauth.authServerMetadataUrl must be an http(s) URL',
      'oauth.scopes must be a string or a list of strings',
      'oauth.authorizationParams must be an object of strings',
      'oauth.callbackPort must be a port, 0 to 65535',
    ],
  )
  // Partly right is wrong: a URL in a list, a list with an empty name in it,
  // parameters not all strings.
  assert.deepEqual(
    (
      read({
        tokenUrl: ['https://as.example/token'],
        issuer: ['https://as.example', ''],
        authorizationParams: { prompt: 'consent', max_age: 0 },
      }).block as { problems: string[] }
    ).problems,
    [
      'oauth.tokenUrl must be an http(s) URL',
      'oauth.issuer must be a string or a list of strings',
      'oauth.authorizationParams must be an object of strings',
    ],
  )
  // Every port is one, the first and the last.
  for (const callbackPort of [0, 65535])
    assert.deepEqual(read({ callbackPort }).block, {
      settings: { callbackPort },
      problems: [],
    })
})

test('reserved fields and the login’s own parameters are problems; conflicting secrets wait for the merge', () => {
  const { block } = read({
    xaa: true,
    enterpriseManaged: true,
    account: 'work',
    bearerTokenType: 'id_token',
    registrationToken: 'r',
    registrationTokenFile: 'r.txt',
    appendOfflineAccess: false,
    dpop: true,
    tokenExchange: true,
    audience: 'api',
    authorizationParams: { scope: 'x', prompt: 'consent' },
    clientSecret: 'a',
    clientSecretFile: 'b',
    clientMetadataUrl: 'https://c.example/id',
  })
  assert.deepEqual((block as { problems: string[] }).problems, [
    'oauth.xaa (enterprise-managed authorization) is not supported in this version',
    'oauth.enterpriseManaged (enterprise-managed authorization) is not supported in this version',
    'oauth.account (several accounts at one server) is not supported in this version',
    'oauth.bearerTokenType (sending an ID token) is not supported in this version',
    'oauth.registrationToken (initial access tokens for registration) is not supported in this version',
    'oauth.registrationTokenFile (initial access tokens for registration) is not supported in this version',
    'oauth.appendOfflineAccess (leaving offline_access out) is not supported in this version',
    'oauth.dpop (DPoP) is not supported in this version',
    'oauth.tokenExchange (token exchange) is not supported in this version',
    'oauth.audience (token exchange (for an Auth0 audience, use authorizationParams)) is not supported in this version',
    'oauth.authorizationParams cannot set scope; supergateway sets it',
  ])
})

test('unknown fields are warned about, with the name meant where another client uses it', () => {
  // Every name another client uses, and the one it means here.
  const hints = {
    scope: 'scopes',
    client_id: 'clientId',
    CLIENT_ID: 'clientId',
    oauthClientId: 'clientId',
    client_secret: 'clientSecret',
    redirectUri: 'redirectUrl',
    redirect_uri: 'redirectUrl',
    authorizationServer: 'issuer',
    omitResource: '"resource": false',
    mode: 'loginMethod',
    timeout: 'loginTimeout',
  }
  const { block, warnings } = read({
    ...Object.fromEntries(Object.keys(hints).map((key) => [key, 'x'])),
    shiny: 1,
  })
  assert.deepEqual(block, { settings: {}, problems: [] })
  assert.deepEqual(warnings, [
    ...Object.entries(hints).map(
      ([key, meant]) =>
        `Ignored oauth.${key}: it is not a supergateway setting. Did you mean ${meant}?`,
    ),
    'Ignored oauth.shiny: it is not a supergateway setting',
  ])
})

test('an entry’s settings go over the top level’s, which cannot hold one server’s registration', () => {
  const top = {
    settings: { scopes: 'read', clientId: 'x', loginWait: 5 },
    problems: ['top'],
  }
  const own = { settings: { scopes: 'write' }, problems: ['own'] }
  assert.deepEqual(mergeOAuth(top, own, ['oauth']), {
    settings: { scopes: 'write', clientId: 'x', loginWait: 5 },
    problems: [
      'top',
      "oauth.clientId is one server's: set it on the entry",
      'own',
    ],
  })
  assert.deepEqual(
    mergeOAuth(top, undefined, ['oauth'])!.settings,
    top.settings,
  )
  assert.deepEqual(mergeOAuth(undefined, own, ['oauth']), own)
  assert.deepEqual(mergeOAuth(false, own, ['oauth']), own)
  assert.equal(mergeOAuth(top, false, ['oauth']), undefined)
  assert.equal(mergeOAuth(undefined, undefined, ['oauth']), undefined)
  assert.equal(mergeOAuth(false, undefined, ['oauth']), undefined)
})

test('a remote server bridged to stdio takes its oauth, and the top level’s', () => {
  const { config, warnings } = loaded({
    oauthDir: '/var/tokens',
    oauth: { scopes: 'read' },
    mcpServers: { a: { ...remote, oauth: { clientId: 'gw', shiny: 1 } } },
  })
  assert.deepEqual(warnings, [
    'Ignored mcpServers.a.oauth.shiny: it is not a supergateway setting',
  ])
  const [entry] = config.entries
  assert.deepEqual(entry.oauth, {
    settings: { scopes: 'read', clientId: 'gw' },
    problems: [],
  })
  assert.equal(config.gateway.oauthDir, '/var/tokens')
  const run = cliForEntry(config, entry, [], [])
  assert.deepEqual(run.oauth, {
    settings: { scopes: 'read', clientId: 'gw' },
    problems: [],
    server: 'a',
    oauthDir: '/var/tokens',
  })
  const [served] = servedEntries(
    { config, extraKeys: [], extraKeyFiles: [] } as never,
    false,
  )
  assert.deepEqual(served.argv.signIn, run.oauth)
  // The top level alone turns it on; an entry's false turns it off.
  const top = loaded({ oauth: true, mcpServers: { a: remote } }).config
  assert.deepEqual(top.entries[0].oauth, { settings: {}, problems: [] })
  const off = loaded({
    oauth: true,
    mcpServers: { a: { ...remote, oauth: false } },
  }).config
  assert.equal(off.entries[0].oauth, undefined)
  assert.equal(cliForEntry(off, off.entries[0], [], []).oauth, undefined)
  // A file without it runs as before.
  assert.equal(
    loaded({ mcpServers: { a: remote } }).config.entries[0].oauth,
    undefined,
  )
})

test('a setting that cannot work never fails the load', () => {
  const { config, warnings } = loaded({
    oauth: { clientId: 'x', xaa: 1 },
    mcpServers: { a: { ...remote, oauth: { loginMethod: 'tv' } } },
  })
  assert.deepEqual(warnings, [])
  assert.deepEqual(config.entries[0].oauth!.problems, [
    'oauth.xaa (enterprise-managed authorization) is not supported in this version',
    "oauth.clientId is one server's: set it on the entry",
    'mcpServers.a.oauth.loginMethod must be one of "browser", "print", "paste", "device"',
  ])
})

test('oauth on a local or combined entry is set aside as before; remote servers served over HTTP, and combined ones, take theirs', () => {
  const { config, warnings } = loaded({
    oauth: { scopes: 'read' },
    mcpServers: {
      a: { ...local, outputTransport: 'sse', oauth: {} },
      b: {
        ...remote,
        outputTransport: 'streamableHttp',
        path: '/b',
        oauth: { clientId: 'gw' },
      },
      c: { ...remote, outputTransport: 'sse', path: '/c' },
      d: {
        outputTransport: 'ws',
        path: '/d',
        oauth: {},
        mcpServers: {
          inner: { ...remote, oauth: { loginMethod: 'device' } },
          plain: remote,
          off: { ...remote, oauth: false },
          proc: { ...local, oauth: {} },
        },
      },
    },
  })
  assert.deepEqual(warnings, [
    'Ignored mcpServers.a.oauth: it is a setting for the client app, not the gateway',
    'Ignored mcpServers.d.oauth: it is a setting for the client app, not the gateway',
    'Ignored mcpServers.d.mcpServers.proc.oauth: it is a setting for the client app, not the gateway',
  ])
  const [a, b, c, d] = config.entries
  assert.equal(a.oauth, undefined)
  assert.deepEqual(b.oauth!.settings, { scopes: 'read', clientId: 'gw' })
  assert.deepEqual(c.oauth!.settings, { scopes: 'read' })
  assert.equal(d.oauth, undefined)
  const members = (d.server as { members: InnerServer[] }).members
  assert.deepEqual(
    members.map((member) => member.oauth?.settings),
    [
      { scopes: 'read', loginMethod: 'device' },
      { scopes: 'read' },
      undefined,
      undefined,
    ],
  )
  // Each member's own name, under its entry's, in the run it is given.
  const run = cliForEntry(config, d, [], [])
  assert.deepEqual(
    run.members!.map((member) => member.upstream?.oauth?.server),
    ['d/inner', 'd/plain', undefined, undefined],
  )
})

test('settings that cannot work together are problems once the top level’s and the entry’s are one', () => {
  const key = '-----BEGIN PRIVATE KEY-----'
  const said = (settings: OAuthSettings) => conflicts(settings)
  assert.deepEqual(said({}), [])
  // A private key, and how it is given.
  assert.deepEqual(
    said({ clientId: 'c', clientPrivateKey: key, clientPrivateKeyFile: 'k' }),
    ['Set clientPrivateKey or clientPrivateKeyFile, not both'],
  )
  assert.deepEqual(said({ clientId: 'c', clientPrivateKeyFile: 'k' }), [])
  assert.deepEqual(said({ clientId: 'c', clientPrivateKey: key }), [])
  assert.deepEqual(
    said({ clientId: 'c', clientPrivateKey: key, clientSecret: 's' }),
    ['Set a client secret or a private key, not both'],
  )
  assert.deepEqual(
    said({ clientId: 'c', clientPrivateKeyFile: 'k', clientSecretFile: 's' }),
    ['Set a client secret or a private key, not both'],
  )
  assert.deepEqual(said({ clientId: 'c', clientSecret: 's' }), [])
  assert.deepEqual(said({ clientSecret: 'a', clientSecretFile: 'b' }), [
    'Set clientSecret or clientSecretFile, not both',
  ])
  assert.deepEqual(said({ clientSecretFile: 'b' }), [])
  assert.deepEqual(said({ clientPrivateKey: key }), [
    'clientPrivateKey is the key of a client registered in advance: set clientId too',
  ])
  assert.deepEqual(
    said({
      clientId: 'c',
      clientPrivateKey: key,
      tokenEndpointAuthMethod: 'client_secret_basic',
    }),
    [
      'A private key authenticates with "tokenEndpointAuthMethod": "private_key_jwt", not "client_secret_basic"',
    ],
  )
  assert.deepEqual(
    said({
      clientId: 'c',
      clientPrivateKey: key,
      tokenEndpointAuthMethod: 'private_key_jwt',
    }),
    [],
  )
  assert.deepEqual(said({ tokenEndpointAuthMethod: 'none' }), [])
  assert.deepEqual(said({ tokenEndpointAuthMethod: 'private_key_jwt' }), [
    '"tokenEndpointAuthMethod": "private_key_jwt" needs clientPrivateKey or clientPrivateKeyFile',
  ])
  // A metadata document names a public client: with no client registered
  // in advance, it is the one used, and any client credential is refused
  // the same way.
  for (const credential of [
    { clientSecret: 's' },
    { clientSecretFile: 's' },
    { clientPrivateKeyFile: 'k' },
  ])
    assert.ok(
      said({
        ...credential,
        clientMetadataUrl: 'https://c.example/id',
      }).includes(
        'clientMetadataUrl names a public client, which has no secret or key',
      ),
      JSON.stringify(credential),
    )
  assert.deepEqual(said({ clientMetadataUrl: 'https://c.example/id' }), [])
  // A client registered in advance comes first: the document is not used.
  for (const credential of [
    { clientSecret: 's' },
    { clientSecretFile: 's' },
    { clientPrivateKey: key },
  ])
    assert.deepEqual(
      said({
        clientId: 'c',
        ...credential,
        clientMetadataUrl: 'https://c.example/id',
      }),
      [],
      JSON.stringify(credential),
    )
  const cimd = [
    '"registration": "cimd" signs in as a public client, which has no secret or key',
  ]
  assert.deepEqual(said({ clientSecret: 's', registration: 'cimd' }), cimd)
  assert.deepEqual(
    said({ clientId: 'c', clientPrivateKey: key, registration: 'cimd' }),
    cimd,
  )
  assert.deepEqual(said({ registration: 'cimd' }), [])
  assert.deepEqual(said({ clientSecret: 's', registration: 'dcr' }), [])
  // Endpoints given by hand.
  assert.deepEqual(said({ authorizationUrl: 'https://a/authorize' }), [
    'authorizationUrl needs tokenUrl too',
  ])
  assert.deepEqual(
    said({ authorizationUrl: 'https://a/authorize', tokenUrl: 'https://a/t' }),
    [],
  )
  assert.deepEqual(
    said({ tokenUrl: 'https://a/t', authServerMetadataUrl: 'https://a/m' }),
    [
      'Set tokenUrl or authServerMetadataUrl, not both: tokenUrl is for a server without metadata',
    ],
  )
  assert.deepEqual(said({ authServerMetadataUrl: 'https://a/m' }), [])
  assert.deepEqual(said({ tokenUrl: 'https://a/t', issuer: ['x', 'y'] }), [
    'With tokenUrl, issuer names the one server: give one',
  ])
  assert.deepEqual(said({ tokenUrl: 'https://a/t', issuer: ['x'] }), [])
  assert.deepEqual(said({ tokenUrl: 'https://a/t', issuer: 'x' }), [])
  assert.deepEqual(said({ issuer: ['x', 'y'] }), [])
  // A client that is its own account.
  const cc = { grant: 'client_credentials' as const }
  assert.deepEqual(
    said({ ...cc, issuer: 'x', clientId: 'c', clientSecret: 's' }),
    [],
  )
  assert.deepEqual(
    said({
      ...cc,
      tokenUrl: 'https://a/t',
      clientId: 'c',
      clientPrivateKey: key,
    }),
    [],
  )
  assert.deepEqual(said({ ...cc, clientId: 'c', clientSecretFile: 's' }), [
    '"grant": "client_credentials" needs issuer or tokenUrl, so its credentials go only to the server meant',
  ])
  const credentials = [
    '"grant": "client_credentials" needs clientId, and clientSecret or clientPrivateKey',
  ]
  assert.deepEqual(said({ ...cc, issuer: 'x', clientId: 'c' }), credentials)
  assert.deepEqual(said({ ...cc, issuer: 'x', clientSecret: 's' }), credentials)
  assert.deepEqual(
    said({
      ...cc,
      issuer: 'x',
      clientId: 'c',
      clientSecret: 's',
      loginMethod: 'browser',
    }),
    [
      '"grant": "client_credentials" has no one to sign in: leave loginMethod out',
    ],
  )
  assert.deepEqual(
    said({ grant: 'authorization_code', loginMethod: 'device' }),
    [],
  )
  // Across the top level and the entry.
  assert.deepEqual(
    mergeOAuth(
      { settings: { grant: 'client_credentials', issuer: 'x' }, problems: [] },
      { settings: { clientId: 'c' }, problems: [] },
      ['oauth'],
    )!.problems,
    credentials,
  )
  // A metadata document at the top level and a secret or key on the
  // entry: said the same way as when written together. (A credential at the
  // top level is one server's, and said so as well.)
  const metadataUrl = { clientMetadataUrl: 'https://c.example/id' }
  const publicClient =
    'clientMetadataUrl names a public client, which has no secret or key'
  const misplaced = (key: string) =>
    `oauth.${key} is one server's: set it on the entry`
  for (const [top, own, said] of [
    [metadataUrl, { clientSecret: 's' }, [publicClient]],
    [metadataUrl, { clientSecretFile: 's' }, [publicClient]],
    // An entry's own confidential client, beside a default document.
    [metadataUrl, { clientId: 'c', clientSecret: 's' }, []],
    [metadataUrl, { clientId: 'c', clientPrivateKeyFile: 'k' }, []],
    [
      { clientSecretFile: 's' },
      metadataUrl,
      [misplaced('clientSecretFile'), publicClient],
    ],
    [
      { clientSecret: 's' },
      { clientSecretFile: 'f' },
      [
        misplaced('clientSecret'),
        'Set clientSecret or clientSecretFile, not both',
      ],
    ],
  ] as const)
    assert.deepEqual(
      mergeOAuth(
        { settings: top, problems: [] },
        { settings: own, problems: [] },
        ['oauth'],
      )!.problems,
      said,
      JSON.stringify([top, own]),
    )
})

test('--printConfig shows oauth as written, its secrets hidden', () => {
  const { config } = loaded({
    oauth: { scopes: 'read' },
    mcpServers: {
      a: {
        ...remote,
        outputTransport: 'streamableHttp',
        path: '/a',
        oauth: {
          clientId: 'c',
          clientSecret: 'SECRET-1',
          authorizationParams: { audience: 'api' },
        },
      },
      b: {
        ...remote,
        url: 'https://b.example/mcp',
        outputTransport: 'streamableHttp',
        path: '/b',
        oauth: { clientId: 'k', clientPrivateKey: 'PRIVATE-KEY-2' },
      },
      combo: {
        outputTransport: 'streamableHttp',
        path: '/combo',
        mcpServers: {
          m: {
            ...remote,
            url: 'https://m.example/mcp',
            oauth: { clientId: 'm', clientSecret: 'SECRET-3' },
          },
        },
      },
    },
  })
  type Printed = {
    mcpServers: Record<
      string,
      { oauth?: unknown; mcpServers?: Record<string, { oauth?: unknown }> }
    >
  }
  const printed = printableConfig(config) as Printed
  const text = JSON.stringify(printed)
  for (const secret of ['SECRET-1', 'PRIVATE-KEY-2', 'SECRET-3'])
    assert.ok(!text.includes(secret), secret)
  // As written: the top level's own, and each server's own.
  assert.deepEqual((printed as { oauth?: unknown }).oauth, { scopes: 'read' })
  assert.deepEqual(printed.mcpServers.a.oauth, {
    clientId: 'c',
    clientSecret: '<redacted>',
    authorizationParams: { audience: 'api' },
  })
  assert.deepEqual(printed.mcpServers.b.oauth, {
    clientId: 'k',
    clientPrivateKey: '<redacted>',
  })
  assert.deepEqual(printed.mcpServers.combo.mcpServers!.m.oauth, {
    clientId: 'm',
    clientSecret: '<redacted>',
  })
  // The library's own config, whose caller gave the secrets, keeps them.
  const own = printableConfig(config, false) as Printed
  assert.equal(
    (own.mcpServers.a.oauth as { clientSecret: string }).clientSecret,
    'SECRET-1',
  )
  // The top level's own oauth is kept for `supergateway oauth login <url>`.
  assert.deepEqual(config.oauth, {
    settings: { scopes: 'read' },
    problems: [],
  })
  assert.equal(loaded({ mcpServers: { a: remote } }).config.oauth, undefined)
})

test('client-owned OAuth fields named like object methods are ordinary unknown fields', () => {
  const { block, warnings } = read({ valueOf: 'client', constructor: 'legacy' })
  assert.deepEqual(block, { settings: {}, problems: [] })
  assert.deepEqual(warnings, [
    'Ignored oauth.valueOf: it is not a supergateway setting',
    'Ignored oauth.constructor: it is not a supergateway setting',
  ])
})

test('client-only values never enable sign-in on a shared file', () => {
  for (const oauth of [
    null,
    'secret',
    ['client'],
    1,
    { client_id: 'other' },
    { constructor: 'desktop' },
  ]) {
    const { config } = loaded({
      outputTransport: 'streamableHttp',
      oauth,
      mcpServers: { a: remote, b: { ...remote, oauth } },
    })
    assert.equal(config.oauth, undefined)
    for (const entry of config.entries) {
      assert.equal(entry.oauth, undefined)
      assert.equal(cliForEntry(config, entry, [], []).oauth, undefined)
    }
  }
  const { config } = loaded({
    outputTransport: 'streamableHttp',
    mcpServers: {
      empty: { ...remote, oauth: {} },
      on: { ...remote, oauth: true },
      mixed: { ...remote, oauth: { client_id: 'old', scopes: 'read' } },
      invalid: { ...remote, oauth: { loginMethod: 'bad' } },
      reserved: { ...remote, oauth: { dpop: true } },
    },
  })
  const [empty, on, mixed, invalid, reserved] = config.entries
  assert.deepEqual(empty.oauth, { settings: {}, problems: [] })
  assert.deepEqual(on.oauth, empty.oauth)
  assert.deepEqual(mixed.oauth?.settings, { scopes: 'read' })
  assert.match(invalid.oauth!.problems[0], /loginMethod/)
  assert.match(reserved.oauth!.problems[0], /dpop/)
  const inherited = loaded({
    oauth: { scopes: 'top' },
    mcpServers: { a: { ...remote, oauth: { client_id: 'other' } } },
  })
  assert.deepEqual(inherited.config.entries[0].oauth?.settings, {
    scopes: 'top',
  })
})
