import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig, type Config } from '../src/config/configFile.js'
import { cliForEntry } from '../src/config/cliForEntry.js'
import { servedEntries } from '../src/invocation.js'
import { mergeOAuth, readOAuth } from '../src/config/oauthSettings.js'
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

test('every field is read as written, and true is all defaults', () => {
  const settings = {
    clientId: 'gw',
    clientSecret: 's',
    tokenEndpointAuthMethod: 'client_secret_post',
    registration: 'dcr',
    grant: 'authorization_code',
    loginMethod: 'device',
    scopes: ['read', 'write'],
    authServerMetadataUrl: 'http://127.0.0.1:9/meta',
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
  assert.deepEqual(read(settings), {
    block: { settings, problems: [] },
    warnings: [],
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
    clientSecretFile: 7,
    tokenEndpointAuthMethod: 'private_key_jwt',
    clientMetadataUrl: 'https://c.example/',
    registration: 'manual',
    grant: 'device_code',
    loginMethod: 'tv',
    scopes: [],
    authServerMetadataUrl: 'ftp://x',
    issuer: [1],
    resource: true,
    authorizationParams: { n: 1 },
    redirectUrl: 'not a url',
    callbackPort: 70000,
    callbackHost: 1,
    callbackListen: null,
    loginTimeout: 0,
    loginWait: 1.5,
    tokenSharing: 'user',
  })
  assert.deepEqual(warnings, [])
  assert.deepEqual((block as { settings: object }).settings, {})
  assert.deepEqual((block as { problems: string[] }).problems, [
    'oauth.clientId must be a string',
    'oauth.clientSecretFile must be a file path',
    'oauth.tokenEndpointAuthMethod must be one of "none", "client_secret_basic", "client_secret_post"',
    'oauth.clientMetadataUrl must be an https URL with a path',
    'oauth.registration must be one of "auto", "cimd", "dcr"',
    'oauth.grant must be "authorization_code" (for a device login, set "loginMethod": "device")',
    'oauth.loginMethod must be one of "auto", "browser", "paste", "device"',
    'oauth.scopes must be a string or a list of strings',
    'oauth.authServerMetadataUrl must be an http(s) URL',
    'oauth.issuer must be a string or a list of strings',
    'oauth.resource must be a string, or false to name none',
    'oauth.authorizationParams must be an object of strings',
    'oauth.redirectUrl must be an http(s) URL',
    'oauth.callbackPort must be a port, 0 to 65535',
    'oauth.callbackHost must be a host name',
    'oauth.callbackListen must be an address',
    'oauth.loginTimeout must be a positive number of ms',
    'oauth.loginWait must be a positive number of ms',
    'oauth.tokenSharing must be "shared" (per-user tokens, "user", are not supported in this version)',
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
      'oauth.loginMethod must be one of "auto", "browser", "paste", "device"',
      'oauth.authServerMetadataUrl must be an http(s) URL',
      'oauth.scopes must be a string or a list of strings',
      'oauth.authorizationParams must be an object of strings',
      'oauth.callbackPort must be a port, 0 to 65535',
    ],
  )
})

test('reserved fields, the login’s own parameters and conflicting secrets are problems', () => {
  const { block } = read({
    xaa: true,
    account: 'work',
    tokenUrl: 'https://t',
    authorizationParams: { scope: 'x', prompt: 'consent' },
    clientSecret: 'a',
    clientSecretFile: 'b',
    clientMetadataUrl: 'https://c.example/id',
  })
  assert.deepEqual((block as { problems: string[] }).problems, [
    'oauth.xaa (enterprise-managed authorization) is not supported in this version',
    'oauth.account (several accounts at one server) is not supported in this version',
    'oauth.tokenUrl (servers without metadata) is not supported in this version',
    'oauth.authorizationParams cannot set scope; supergateway sets it',
    'Set oauth.clientSecret or clientSecretFile, not both',
    'oauth.clientMetadataUrl names a public client, which has no secret',
  ])
  assert.deepEqual(
    (
      read({ clientSecretFile: 'b', clientMetadataUrl: 'https://c.example/id' })
        .block as {
        problems: string[]
      }
    ).problems,
    ['oauth.clientMetadataUrl names a public client, which has no secret'],
  )
})

test('unknown fields are warned about, with the name meant where another client uses it', () => {
  const { block, warnings } = read({ scope: 'read', CLIENT_ID: 'x', shiny: 1 })
  assert.deepEqual(block, { settings: {}, problems: [] })
  assert.deepEqual(warnings, [
    'Ignored oauth.scope: it is not a supergateway setting. Did you mean scopes?',
    'Ignored oauth.CLIENT_ID: it is not a supergateway setting. Did you mean clientId?',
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
    tokenDir: '/var/tokens',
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
  assert.equal(config.gateway.tokenDir, '/var/tokens')
  const run = cliForEntry(config, entry, [], [])
  assert.deepEqual(run.oauth, {
    settings: { scopes: 'read', clientId: 'gw' },
    problems: [],
    server: 'a',
    tokenDir: '/var/tokens',
  })
  const [served] = servedEntries(
    { config, extraKeys: [], extraKeyFiles: [] } as never,
    false,
  )
  assert.deepEqual(served.argv.oauth, run.oauth)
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
    'mcpServers.a.oauth.loginMethod must be one of "auto", "browser", "paste", "device"',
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
