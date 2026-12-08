import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readOAuth } from '../src/config/oauthSettings.js'
import { isLoopback } from '../src/lib/oauthHttp.js'
import {
  DEFAULT_CLIENT,
  adopted,
  clientFor,
  forgetClient,
  grantClient,
  issuerKey,
  registeredBy,
  type ClientNeeds,
  type Registration,
} from '../src/lib/oauthClient.js'
import { discover, type AuthServer } from '../src/lib/oauthDiscovery.js'
import {
  FileOAuthStorage,
  OAuthConflictError,
  OAuthStorageError,
  recordId,
  type OAuthRecord,
  type OAuthStorage,
} from '../src/lib/oauthStorage.js'
import {
  startOAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'

// Which client the gateway signs in as: one registered in advance, a
// metadata document, or one it registers itself and keeps, so every
// process and every restart signs in as the same client.

const needs: ClientNeeds = {
  redirectUri: 'http://localhost:4321/callback',
  grantTypes: ['authorization_code', 'refresh_token'],
}

const setUp = async (t: TestContext, options: OAuthServerOptions = {}) => {
  const as = await startOAuthServer(options)
  t.after(() => as.close())
  const dir = mkdtempSync(join(tmpdir(), 'oauth-client-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { authServer } = await discover(new URL(as.resource))
  as.requests.length = 0
  return { as, authServer, storage: new FileOAuthStorage(join(dir, 'oauth')) }
}
// Rewrites the record as a later version would write it: a format this one
// can't read.
const newer = (storage: FileOAuthStorage, record: OAuthRecord) => {
  const base = `${record.kind}-${recordId(record).slice(0, 32)}`
  for (const name of readdirSync(storage.dir).filter((one) =>
    one.startsWith(base),
  )) {
    const path = join(storage.dir, name)
    writeFileSync(
      path,
      JSON.stringify({
        ...JSON.parse(readFileSync(path, 'utf8')),
        format: 2,
        requires: ['somethingNew'],
      }),
    )
  }
}
const registrations = (as: { requests: Array<{ path: string }> }) =>
  as.requests.filter((one) => one.path === '/register')

test('a client registered in advance is used as configured, and nothing is registered', async (t) => {
  const { as, authServer, storage } = await setUp(t)
  const client = await clientFor(
    authServer,
    { clientId: 'pre', clientSecret: 's', authMethod: 'client_secret_post' },
    needs,
    storage,
  )
  assert.deepEqual(client, {
    clientId: 'pre',
    clientSecret: 's',
    authMethod: 'client_secret_post',
  })
  assert.equal(as.requests.length, 0)
})

test('a metadata document is the client id where the server accepts one', async (t) => {
  const { as, authServer, storage } = await setUp(t)
  const cimd = { ...authServer, acceptsClientUrl: true }
  const url = 'https://gw.example/oauth/client.json'
  assert.deepEqual(
    await clientFor(cimd, { clientMetadataUrl: url }, needs, storage),
    {
      clientId: url,
      authMethod: 'none',
    },
  )
  assert.deepEqual(
    await clientFor(
      cimd,
      { clientMetadataUrl: url, registration: 'cimd' },
      needs,
      storage,
    ),
    { clientId: url, authMethod: 'none' },
  )
  assert.equal(as.requests.length, 0)
  // Not accepted: registered instead, unless told to use the document.
  const registered = await clientFor(
    authServer,
    { clientMetadataUrl: url },
    needs,
    storage,
  )
  assert.match(registered.clientId, /^dyn-/)
  await assert.rejects(
    clientFor(
      authServer,
      { clientMetadataUrl: url, registration: 'cimd' },
      needs,
      storage,
    ),
    {
      name: 'OAuthClientError',
      message: `The authorization server ${as.issuer} does not accept client metadata documents; leave registration out, or set clientId`,
    },
  )
  // Told to register: registered, though the document would do.
  const forced = await clientFor(
    cimd,
    { clientMetadataUrl: url, registration: 'dcr' },
    { ...needs, redirectUri: 'http://localhost:1/callback' },
    storage,
  )
  assert.match(forced.clientId, /^dyn-/)
})

test('a client registered here asks for what a native public client needs, and is kept', async (t) => {
  const { as, authServer, storage } = await setUp(t)
  const first = await clientFor(
    authServer,
    {},
    { ...needs, scope: 'read' },
    storage,
  )
  assert.match(first.clientId, /^dyn-/)
  assert.equal(first.clientSecret, undefined)
  assert.equal(first.authMethod, 'none')
  const [request] = registrations(as)
  assert.deepEqual(JSON.parse(request.body), {
    client_name: 'supergateway',
    application_type: 'native',
    redirect_uris: [needs.redirectUri],
    grant_types: needs.grantTypes,
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    scope: 'read',
  })
  // Kept: the next process, or the next start, uses the same client.
  const again = await clientFor(
    authServer,
    {},
    needs,
    new FileOAuthStorage(storage.dir),
  )
  assert.deepEqual(again, first)
  assert.equal(registrations(as).length, 1)
  // Another redirect URI is another registration.
  const other = await clientFor(
    authServer,
    {},
    { ...needs, redirectUri: 'http://localhost:9/callback' },
    storage,
  )
  assert.notEqual(other.clientId, first.clientId)
  // A flow with no redirect registers without one.
  await clientFor(
    authServer,
    {},
    { grantTypes: ['client_credentials'] },
    storage,
  )
  const last = JSON.parse(registrations(as).at(-1)!.body)
  assert.deepEqual(last.redirect_uris, [])
  assert.deepEqual(last.response_types, [])
  assert.equal('scope' in last, false)
})

test('processes registering at the same moment end up as one client', async (t) => {
  const { authServer, storage } = await setUp(t)
  const clients = await Promise.all(
    [1, 2, 3].map(() =>
      clientFor(authServer, {}, needs, new FileOAuthStorage(storage.dir)),
    ),
  )
  assert.equal(new Set(clients.map((one) => one.clientId)).size, 1)
})

test('a registration whose secret has expired, or is about to, is made again', async (t) => {
  let expires = Math.floor(Date.now() / 1000) + 30
  const { as, authServer, storage } = await setUp(t, {
    registrationChange: (answer) => ({
      body: {
        ...answer,
        client_secret: 'sec',
        token_endpoint_auth_method: 'client_secret_post',
        client_secret_expires_at: expires,
      },
    }),
  })
  const first = await clientFor(authServer, {}, needs, storage)
  assert.equal(first.clientSecret, 'sec')
  assert.equal(first.authMethod, 'client_secret_post')
  expires = 0
  const second = await clientFor(authServer, {}, needs, storage)
  assert.notEqual(second.clientId, first.clientId)
  // 0 means it never expires.
  assert.deepEqual(await clientFor(authServer, {}, needs, storage), second)
  assert.equal(registrations(as).length, 2)
})

test('what a server answers to a registration is checked before it is kept', async (t) => {
  const answers: Array<[unknown, number, RegExp]> = [
    [
      { error: 'invalid_redirect_uri' },
      400,
      /refused to register supergateway \(invalid_redirect_uri\)/,
    ],
    [{}, 201, /refused to register supergateway \(status 201\)/],
    [{ client_id: '' }, 201, /\(status 201\)/],
    ['not json', 500, /\(status 500\)/],
    ['<html>registered</html>', 201, /\(status 201\)/],
    [{ client_id: 'half' }, 400, /\(status 400\)/],
  ]
  for (const [body, status, message] of answers) {
    const { authServer, storage } = await setUp(t, {
      registrationChange: () => ({ status, body }),
    })
    await assert.rejects(clientFor(authServer, {}, needs, storage), {
      name: 'OAuthClientError',
      message,
    })
  }
  // A way to authenticate this cannot do is no registration to use.
  const keyed = await setUp(t, {
    registrationChange: (answer) => ({
      body: { ...answer, token_endpoint_auth_method: 'private_key_jwt' },
    }),
  })
  await assert.rejects(clientFor(keyed.authServer, {}, needs, keyed.storage), {
    name: 'OAuthClientError',
    message: `The authorization server ${keyed.authServer.issuer} registered supergateway to authenticate with private_key_jwt, which it cannot do. Register it by hand, and set clientId`,
  })
  // Odd fields are left out, not trusted.
  const { authServer, storage } = await setUp(t, {
    registrationChange: (answer) => ({
      body: {
        ...answer,
        client_secret: '',
        // Not said: left to the server's default.
        token_endpoint_auth_method: undefined,
        client_secret_expires_at: 'never',
      },
    }),
  })
  const client = await clientFor(authServer, {}, needs, storage)
  assert.equal(client.clientSecret, undefined)
  assert.equal(client.authMethod, undefined)
})

test('a registration is kept whole, as the server answered it; one this version cannot use is made again, in memory only', async (t) => {
  const { as, authServer, storage } = await setUp(t, {
    registrationChange: (answer) => ({
      body: {
        ...answer,
        registration_access_token: 'rat',
        registration_client_uri: 'https://as.example/register/1',
      },
    }),
  })
  const before = Date.now()
  const first = await clientFor(authServer, {}, needs, storage)
  const record = {
    kind: 'client' as const,
    key: { issuer: authServer.issuer, redirectUri: needs.redirectUri! },
  }
  const kept = (await storage.read(record))!
  const value = kept.value as Registration
  assert.equal(value.metadata!.client_id, first.clientId)
  assert.equal(value.metadata!.registration_access_token, 'rat')
  assert.equal(
    value.metadata!.registration_client_uri,
    'https://as.example/register/1',
  )
  assert.ok(value.registeredAt! >= before && value.registeredAt! <= Date.now())
  // Registered by a later version, to authenticate in a way this one
  // cannot: registered again, but never written over the later version's,
  // so the two never take turns replacing each other's.
  const later = { ...value, authMethod: 'private_key_jwt' }
  await storage.write(record, later, kept.generation)
  const again = await clientFor(authServer, {}, needs, storage)
  assert.notEqual(again.clientId, first.clientId)
  assert.equal(registrations(as).length, 2)
  assert.deepEqual(await storage.read(record), {
    value: later,
    generation: kept.generation + 1,
  })
  // Made once for the process, not at every login, nor for another entry's
  // store on the same directory; while it is made, another login waits
  // for it rather than making its own.
  assert.deepEqual(await clientFor(authServer, {}, needs, storage), again)
  assert.deepEqual(
    await clientFor(authServer, {}, needs, new FileOAuthStorage(storage.dir)),
    again,
  )
  assert.equal(registrations(as).length, 2)
  // A grant issued to it is refreshed with it; one at another server is
  // not, whatever its client id.
  const found = await grantClient(authServer, {}, again.clientId, storage)
  assert.deepEqual(found.client, again)
  const elsewhere = { ...authServer, issuer: 'https://other.example' }
  assert.deepEqual(await grantClient(elsewhere, {}, again.clientId, storage), {
    client: { clientId: again.clientId, authMethod: 'none' },
  })
  // Forgotten, as a server that no longer knows it makes it: this one
  // only, the later version's left as it is, and the next login makes
  // another (two at once wait for the same one).
  await found.forget!()
  assert.deepEqual((await storage.read(record))?.value, later)
  const [third, fourth] = await Promise.all([
    clientFor(authServer, {}, needs, storage),
    clientFor(authServer, {}, needs, storage),
  ])
  assert.deepEqual(fourth, third)
  assert.notEqual(third.clientId, again.clientId)
  assert.equal(registrations(as).length, 3)
})

test('a registration still being made in memory is no client yet: a grant is not refreshed as it, nor is it forgotten', async (t) => {
  const { authServer, storage } = await setUp(t)
  // A registration endpoint that answers only when the test says.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  let asked!: () => void
  const reached = new Promise<void>((resolve) => (asked = resolve))
  const { createServer } = await import('node:http')
  let registered = 0
  const endpoint = createServer((req, res) => {
    registered++
    asked()
    void held.then(() => {
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ client_id: 'held' }))
    })
  })
  await new Promise<void>((resolve) => endpoint.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => endpoint.close(resolve)))
  const server = {
    ...authServer,
    registrationEndpoint: new URL(
      `http://127.0.0.1:${(endpoint.address() as { port: number }).port}/register`,
    ),
  }
  const record = {
    kind: 'client' as const,
    key: { issuer: server.issuer, redirectUri: needs.redirectUri! },
  }
  await storage.write(
    record,
    { clientId: 'later', authMethod: 'tls_client_auth' },
    0,
  )
  const making = clientFor(server, {}, needs, storage)
  await reached
  assert.deepEqual(await grantClient(server, {}, 'held', storage), {
    client: { clientId: 'held', authMethod: 'none' },
  })
  await forgetClient(server, needs, storage, 'held')
  release()
  assert.equal((await making).clientId, 'held')
  // Made now: found, and the same one for the next login, made once.
  assert.equal(
    (await grantClient(server, {}, 'held', storage)).client.clientId,
    'held',
  )
  assert.equal((await clientFor(server, {}, needs, storage)).clientId, 'held')
  assert.equal(registered, 1)
  assert.equal((await storage.read(record))?.generation, 1)
})

test('a registration in a format only a later version reads is left as it is: one is made, in memory only, and said once', async (t) => {
  let refuse = false
  const { as, authServer, storage } = await setUp(t, {
    registrationChange: () =>
      refuse ? { status: 500, body: { error: 'server_error' } } : undefined,
  })
  const warned: string[] = []
  const settings = { warn: (message: string) => warned.push(message) }
  const record = {
    kind: 'client' as const,
    key: { issuer: authServer.issuer, redirectUri: needs.redirectUri! },
  }
  await storage.write(record, { clientId: 'later' }, 0)
  const [name] = readdirSync(storage.dir).filter((one) => one.endsWith('.json'))
  const path = join(storage.dir, name)
  // As a later version writes it: a newer format, and what a reader must
  // understand.
  writeFileSync(
    path,
    JSON.stringify({
      ...JSON.parse(readFileSync(path, 'utf8')),
      format: 2,
      requires: ['somethingNew'],
    }),
  )
  const written = readFileSync(path, 'utf8')
  await assert.rejects(storage.read(record), /written by a newer supergateway/)
  // A registration that fails is tried again at the next login.
  refuse = true
  await assert.rejects(clientFor(authServer, settings, needs, storage))
  await assert.rejects(clientFor(authServer, settings, needs, storage))
  assert.equal(registrations(as).length, 2)
  refuse = false
  const client = await clientFor(authServer, settings, needs, storage)
  assert.match(client.clientId, /^dyn-/)
  assert.deepEqual(
    await clientFor(authServer, settings, needs, storage),
    client,
  )
  assert.equal(registrations(as).length, 3)
  // Said at each registration made, not at each login.
  const said = `Signing in to ${authServer.issuer} as a client registered for this process only: the one kept for ${needs.redirectUri} was written by a newer supergateway, and is left as it is`
  assert.deepEqual(warned, [said, said, said])
  // Nothing written: the later version's record is as it was, alone.
  assert.equal(readFileSync(path, 'utf8'), written)
  assert.deepEqual(
    readdirSync(storage.dir).filter((one) => one.endsWith('.json')),
    [name],
  )
  // Forgotten from memory, it is not looked for in the record, which
  // can't be read.
  await forgetClient(authServer, needs, storage, client.clientId)
  assert.equal(readFileSync(path, 'utf8'), written)
  // One that is no record at all is left as it is too, and said so.
  writeFileSync(path, '{"not a record')
  warned.length = 0
  const another = await clientFor(authServer, settings, needs, storage)
  assert.notEqual(another.clientId, client.clientId)
  assert.deepEqual(warned, [
    `Signing in to ${authServer.issuer} as a client registered for this process only: the one kept for ${needs.redirectUri} is not a record this version can read, and is left as it is`,
  ])
  assert.equal(readFileSync(path, 'utf8'), '{"not a record')
  // Without a warning sink, nothing is said, and the same holds.
  await forgetClient(authServer, needs, storage, another.clientId)
  assert.match(
    (await clientFor(authServer, {}, needs, storage)).clientId,
    /^dyn-/,
  )
})

test('a store that can’t be read now, or fails, is heard: nothing is registered instead', async (t) => {
  const { as, authServer } = await setUp(t)
  const failing = (error: Error) =>
    ({
      read: async () => {
        throw error
      },
    }) as unknown as OAuthStorage
  // No permission, a file busy: a record there, but not read now.
  await assert.rejects(
    clientFor(
      authServer,
      {},
      needs,
      failing(new OAuthStorageError('Could not read x')),
    ),
    /Could not read x/,
  )
  await assert.rejects(
    clientFor(authServer, {}, needs, failing(new Error('disk on fire'))),
    /disk on fire/,
  )
  assert.equal(registrations(as).length, 0)
})

test('a store of another kind keeps what it can’t use in memory too, one registration for its life', async (t) => {
  const { as, authServer } = await setUp(t)
  const store = {
    read: async () => {
      throw new OAuthStorageError('newer', { unreadable: 'newer' })
    },
    list: async () => [],
  } as unknown as OAuthStorage
  const first = await clientFor(authServer, {}, needs, store)
  assert.deepEqual(await clientFor(authServer, {}, needs, store), first)
  assert.deepEqual(
    (await grantClient(authServer, {}, first.clientId, store)).client,
    first,
  )
  // Another store, though alike, has its own.
  const other = { ...store } as OAuthStorage
  assert.notEqual(
    (await clientFor(authServer, {}, needs, other)).clientId,
    first.clientId,
  )
  assert.equal(registrations(as).length, 2)
  // A device login has no redirect to say.
  const warned: string[] = []
  await clientFor(
    authServer,
    { warn: (message) => warned.push(message) },
    { grantTypes: ['urn:ietf:params:oauth:grant-type:device_code'] },
    store,
  )
  assert.match(warned[0], /the one kept for logins without a redirect was/)
})

test('a registration in memory whose secret has run out, or is about to, is made again', async (t) => {
  let expires = Math.floor(Date.now() / 1000) + 30
  const { as, authServer, storage } = await setUp(t, {
    registrationChange: (answer) => ({
      body: {
        ...answer,
        client_secret: 'sec',
        token_endpoint_auth_method: 'client_secret_post',
        client_secret_expires_at: expires,
      },
    }),
  })
  const record = {
    kind: 'client' as const,
    key: { issuer: authServer.issuer, redirectUri: needs.redirectUri! },
  }
  await storage.write(
    record,
    { clientId: 'later', authMethod: 'private_key_jwt' },
    0,
  )
  const first = await clientFor(authServer, {}, needs, storage)
  assert.equal(first.clientSecret, 'sec')
  expires = Math.floor(Date.now() / 1000) + 3600
  const second = await clientFor(authServer, {}, needs, storage)
  assert.notEqual(second.clientId, first.clientId)
  // Good for an hour: kept.
  assert.deepEqual(await clientFor(authServer, {}, needs, storage), second)
  assert.equal(registrations(as).length, 2)
  assert.equal((await storage.read(record))?.generation, 1)
})

test('a server that registers nobody says what to do instead', async (t) => {
  const { as, authServer, storage } = await setUp(t, { registration: false })
  await assert.rejects(clientFor(authServer, {}, needs, storage), {
    name: 'OAuthClientError',
    message: `The authorization server ${as.issuer} does not let clients register themselves. Register supergateway with it, and set clientId (and clientSecret, if it gives one)`,
  })
})

test('a registration the server forgot is forgotten here too, and only that one', async (t) => {
  const { as, authServer, storage } = await setUp(t)
  const first = await clientFor(authServer, {}, needs, storage)
  await forgetClient(authServer, needs, storage, 'someone-else')
  assert.deepEqual(await clientFor(authServer, {}, needs, storage), first)
  await forgetClient(authServer, needs, storage, first.clientId)
  const second = await clientFor(authServer, {}, needs, storage)
  assert.notEqual(second.clientId, first.clientId)
  assert.equal(registrations(as).length, 2)
  // Nothing kept: nothing to forget.
  await forgetClient(
    authServer,
    { ...needs, redirectUri: 'http://x/cb' },
    storage,
    'x',
  )
})

test('a store that fails is heard; one another writer won is read again', async (t) => {
  const { authServer } = await setUp(t)
  const stored = { value: { clientId: 'theirs' }, generation: 1 }
  let reads = 0
  const fake = (write: () => Promise<number>, again: unknown): OAuthStorage =>
    ({
      read: async () => (reads++ === 0 ? undefined : again),
      write,
      remove: async () => {
        throw new OAuthConflictError({ kind: 'client', key: {} }, 1)
      },
    }) as unknown as OAuthStorage
  const conflict = async () => {
    throw new OAuthConflictError({ kind: 'client', key: {} }, 0)
  }
  reads = 0
  assert.equal(
    (await clientFor(authServer, {}, needs, fake(conflict, stored))).clientId,
    'theirs',
  )
  reads = 0
  await assert.rejects(
    clientFor(authServer, {}, needs, fake(conflict, undefined)),
    OAuthConflictError,
  )
  reads = 0
  await assert.rejects(
    clientFor(
      authServer,
      {},
      needs,
      fake(async () => {
        throw new Error('disk full')
      }, undefined),
    ),
    /disk full/,
  )
  // Forgetting one another process replaced already is not an error...
  reads = 1
  await forgetClient(
    authServer,
    needs,
    fake(conflict, { value: { clientId: 'c' }, generation: 1 }),
    'c',
  )
  // ...but a store that fails is.
  const broken = {
    read: async () => ({ value: { clientId: 'c' }, generation: 1 }),
    remove: async () => {
      throw new Error('read-only')
    },
  } as unknown as OAuthStorage
  await assert.rejects(
    forgetClient(authServer, needs, broken, 'c'),
    /read-only/,
  )
})

test('a kept record that is not a registration this version knows is left as it is: one is made in memory', async (t) => {
  const { as, authServer, storage } = await setUp(t)
  const record = {
    kind: 'client' as const,
    key: {
      issuer: (authServer as AuthServer).issuer,
      redirectUri: needs.redirectUri!,
    },
  }
  await storage.write(record, { something: 'else' }, 0)
  const client = await clientFor(authServer, {}, needs, storage)
  assert.match(client.clientId, /^dyn-/)
  assert.deepEqual(await storage.read(record), {
    value: { something: 'else' },
    generation: 1,
  })
  assert.equal(registrations(as).length, 1)
})

test('a registration good for a long while is kept; nothing kept that is not one is used', async (t) => {
  const expires = Math.floor(Date.now() / 1000) + 3600
  const { as, authServer, storage } = await setUp(t, {
    registrationChange: (answer) => ({
      body: {
        ...answer,
        client_secret: 'sec',
        token_endpoint_auth_method: 'client_secret_basic',
        client_secret_expires_at: expires,
      },
    }),
  })
  const first = await clientFor(authServer, {}, needs, storage, {
    timeout: 5000,
  })
  assert.equal(first.authMethod, 'client_secret_basic')
  assert.deepEqual(await clientFor(authServer, {}, needs, storage), first)
  assert.equal(registrations(as).length, 1)
  const record = {
    kind: 'client' as const,
    key: {
      issuer: authServer.issuer,
      redirectUri: 'http://localhost:7/callback',
    },
  }
  await storage.write(record, null, 0)
  const other = await clientFor(
    authServer,
    {},
    { ...needs, redirectUri: 'http://localhost:7/callback' },
    storage,
  )
  assert.match(other.clientId, /^dyn-/)
})

test('registration asks to authenticate as the server takes it: none where it can, else with a secret', async (t) => {
  const cases: [string[] | undefined, string][] = [
    [undefined, 'none'],
    [[], 'none'],
    [['client_secret_basic', 'none'], 'none'],
    [['client_secret_basic', 'client_secret_post'], 'client_secret_post'],
    [['client_secret_basic'], 'client_secret_basic'],
    [['private_key_jwt'], 'none'],
  ]
  for (const [methods, asked] of cases) {
    const { as, authServer, storage } = await setUp(t)
    const client = await clientFor(
      { ...authServer, authMethods: methods },
      {},
      needs,
      storage,
    )
    const sent = JSON.parse(registrations(as)[0].body)
    assert.equal(sent.token_endpoint_auth_method, asked, String(methods))
    // The secret it gets back is used.
    assert.equal(client.authMethod, asked)
    assert.equal(client.clientSecret === undefined, asked === 'none')
  }
})

test('a grant is refreshed by its own client: the one configured, the document, or the registration kept', async (t) => {
  const { authServer, storage } = await setUp(t)
  assert.deepEqual(
    await grantClient(
      authServer,
      { clientId: 'pre', clientSecret: 's', authMethod: 'client_secret_basic' },
      'other',
      storage,
    ),
    {
      client: {
        clientId: 'pre',
        clientSecret: 's',
        authMethod: 'client_secret_basic',
      },
    },
  )
  assert.deepEqual(
    await grantClient(
      authServer,
      { clientMetadataUrl: 'https://c.example/id' },
      'https://c.example/id',
      storage,
    ),
    { client: { clientId: 'https://c.example/id', authMethod: 'none' } },
  )
  const registered = await clientFor(authServer, {}, needs, storage)
  const found = await grantClient(
    authServer,
    { clientMetadataUrl: 'https://c.example/id' },
    registered.clientId,
    storage,
  )
  assert.deepEqual(found.client, registered)
  // Forgetting it lets the next login register again.
  await found.forget!()
  assert.equal((await storage.list('client')).length, 0)
  assert.deepEqual(
    await grantClient(authServer, {}, registered.clientId, storage),
    {
      client: { clientId: registered.clientId, authMethod: 'none' },
    },
  )
  // A registration without a redirect is found and forgotten too.
  const deviceOnly = await clientFor(
    authServer,
    {},
    { grantTypes: ['urn:ietf:params:oauth:grant-type:device_code'] },
    storage,
  )
  const again = await grantClient(authServer, {}, deviceOnly.clientId, storage)
  await again.forget!()
  assert.equal((await storage.list('client')).length, 0)
})

test('status names the way the client got in: registered in advance, a metadata document, or registered here', () => {
  const settings = {
    clientId: 'gw',
    clientMetadataUrl: 'https://gw.example/client.json',
  }
  assert.equal(registeredBy(settings, 'gw'), 'preRegistered')
  assert.equal(registeredBy(settings, 'https://gw.example/client.json'), 'cimd')
  assert.equal(registeredBy(settings, 'abc123'), 'dcr')
  assert.equal(registeredBy({}, 'abc123'), 'dcr')
})

test('a client configured with a key signs with it, at a server registered or not', async (t) => {
  const { generateKeyPairSync } = await import('node:crypto')
  const { clientKey } = await import('../src/lib/oauthTokens.js')
  const privateKey = clientKey(
    generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString(),
  )
  const as = await startOAuthServer({ registration: true })
  t.after(() => as.close())
  const { authServer } = await discover(new URL(as.resource))
  const looked = as.requests.length
  const dir = mkdtempSync(join(tmpdir(), 'oauth-client-key-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storage = new FileOAuthStorage(join(dir, 'oauth'))
  const settings = { clientId: 'svc', privateKey }
  assert.deepEqual(await clientFor(authServer, settings, needs, storage), {
    clientId: 'svc',
    clientSecret: undefined,
    authMethod: undefined,
    privateKey,
  })
  assert.deepEqual(
    (await grantClient(authServer, settings, 'svc', storage)).client,
    {
      clientId: 'svc',
      clientSecret: undefined,
      privateKey,
      authMethod: undefined,
    },
  )
  assert.equal(as.requests.length, looked)
})

// The client metadata document kept in the repository, for hosting at its
// own `client_id` (draft-ietf-oauth-client-id-metadata-document): what a
// gateway configured with it would send must be what it lists.
test('supergateway’s own document is the client where the server takes one and nothing else is set; else a registration', async (t) => {
  const { as, authServer, storage } = await setUp(t)
  const cimd = { ...authServer, acceptsClientUrl: true }
  const own = { clientId: DEFAULT_CLIENT.clientId, authMethod: 'none' }
  // Each loopback host the callback may be at, at any port, or none.
  for (const redirectUri of [
    'http://localhost:4321/callback',
    'http://127.0.0.1:1/callback',
    'http://[::1]:65535/callback',
    'http://localhost/callback',
  ]) {
    const code = { ...needs, redirectUri }
    assert.deepEqual(await clientFor(cimd, {}, code, storage), own)
    assert.deepEqual(
      await clientFor(cimd, { registration: 'cimd' }, code, storage),
      own,
    )
  }
  assert.equal(as.requests.length, 0)
  assert.deepEqual(await storage.list('client'), [])
  // A login it does not list: registered instead, or, told to use a
  // document, refused, saying why.
  const device = {
    grantTypes: [
      'urn:ietf:params:oauth:grant-type:device_code',
      'refresh_token',
    ],
  }
  const others: ClientNeeds[] = [
    { ...needs, redirectUri: 'https://gw.example/callback' },
    { ...needs, redirectUri: 'http://localhost:4321/oauth/callback' },
    { ...needs, redirectUri: 'http://localhost:4321/callback?x=1' },
    { ...needs, redirectUri: 'http://10.0.0.1:4321/callback' },
    { ...needs, grantTypes: [...needs.grantTypes, device.grantTypes[0]] },
    { grantTypes: needs.grantTypes },
    device,
  ]
  for (const other of others) {
    const registered = await clientFor(cimd, {}, other, storage)
    assert.match(registered.clientId, /^dyn-/, JSON.stringify(other))
    await assert.rejects(
      clientFor(cimd, { registration: 'cimd' }, other, storage),
      {
        name: 'OAuthClientError',
        message: `supergateway's own client metadata document is for signing in in the browser, with a redirect to http://localhost, 127.0.0.1 or [::1] at /callback (any port), not ${other.redirectUri ?? 'a device login'}: set clientMetadataUrl to a document of your own, or leave registration out`,
      },
    )
  }
  // One for each redirect (the last two have none, so share one).
  assert.equal(registrations(as).length, others.length - 1)
  // A document of one's own is used whatever the login.
  const url = 'https://gw.example/oauth/client.json'
  assert.deepEqual(
    await clientFor(cimd, { clientMetadataUrl: url }, device, storage),
    { clientId: url, authMethod: 'none' },
  )
  // A server that takes no document, or "dcr": registered.
  const plain = await clientFor(authServer, {}, needs, storage)
  assert.match(plain.clientId, /^dyn-/)
  assert.deepEqual(
    await clientFor(cimd, { registration: 'dcr' }, needs, storage),
    plain,
  )
  await assert.rejects(
    clientFor(authServer, { registration: 'cimd' }, needs, storage),
    /does not accept client metadata documents/,
  )
  // A grant issued to supergateway's own is refreshed as it, a public
  // client; one issued to a registration made before, as that one still.
  assert.deepEqual(
    await grantClient(cimd, {}, DEFAULT_CLIENT.clientId, storage),
    { client: own },
  )
  assert.deepEqual(
    (await grantClient(cimd, {}, plain.clientId, storage)).client,
    plain,
  )
  assert.equal(registeredBy({}, DEFAULT_CLIENT.clientId), 'cimd')
  assert.equal(registeredBy({}, plain.clientId), 'dcr')
})

test('a registration is kept under its issuer without a trailing slash, and one kept with it, as before, is found and moved', async (t) => {
  const { as, authServer, storage } = await setUp(t, { issuerSlash: true })
  assert.match(authServer.issuer, /\/$/)
  assert.equal(issuerKey(authServer.issuer), authServer.issuer.slice(0, -1))
  assert.equal(issuerKey(`${authServer.issuer}/`), authServer.issuer)
  const record = (issuer: string, redirectUri = needs.redirectUri!) => ({
    kind: 'client' as const,
    key: { issuer, redirectUri },
  })
  const now = record(issuerKey(authServer.issuer))
  const earlier = record(authServer.issuer)
  // Registered now: under the key without the slash.
  const made = await clientFor(authServer, {}, needs, storage)
  assert.equal(
    ((await storage.read(now))?.value as Registration).clientId,
    made.clientId,
  )
  assert.equal(await storage.read(earlier), undefined)
  // Kept as an earlier build kept it: used, not registered again, and
  // moved.
  const kept = (await storage.read(now))!
  await storage.write(earlier, kept.value, 0)
  await storage.remove(now, kept.generation)
  assert.deepEqual(await clientFor(authServer, {}, needs, storage), made)
  assert.equal(registrations(as).length, 1)
  assert.deepEqual((await storage.read(now))?.value, kept.value)
  assert.equal(await storage.read(earlier), undefined)
  // One kept under both: the one under the key is the one used, and the
  // other left as it is.
  const other = { ...(kept.value as Registration), clientId: 'other' }
  await storage.write(earlier, other, 0)
  assert.deepEqual(await clientFor(authServer, {}, needs, storage), made)
  assert.deepEqual((await storage.read(earlier))?.value, other)
  // A grant's client is found under either spelling, not yet moved, and
  // its server spelled either way; forgetting it moves it, then removes it.
  const elsewhere = record(authServer.issuer, 'http://localhost:9/callback')
  await storage.write(
    elsewhere,
    { ...(kept.value as Registration), clientId: 'there' },
    0,
  )
  const bare = { ...authServer, issuer: issuerKey(authServer.issuer) }
  for (const server of [authServer, bare]) {
    const found = await grantClient(server, {}, 'there', storage)
    assert.equal(found.client.clientId, 'there')
    assert.ok(found.forget)
  }
  const { forget } = await grantClient(authServer, {}, 'there', storage)
  await forget!()
  assert.equal(await storage.read(elsewhere), undefined)
  assert.equal(
    await storage.read(record(bare.issuer, 'http://localhost:9/callback')),
    undefined,
  )
  // Nothing taken to look for one kept as before: no lock where there is
  // none, nor where the issuer has no slash.
  const locked: string[] = []
  const spied = new Proxy(storage, {
    get: (target, name, receiver) =>
      name === 'lock'
        ? (one: { key: { issuer: string } }, ...rest: unknown[]) => {
            locked.push(one.key.issuer)
            return (target.lock as (...args: unknown[]) => unknown)(
              one,
              ...rest,
            )
          }
        : Reflect.get(target, name, receiver),
  }) as OAuthStorage
  const fresh = { ...needs, redirectUri: 'http://localhost:7/callback' }
  await clientFor(authServer, {}, fresh, spied)
  const plain = { ...authServer, issuer: issuerKey(authServer.issuer) }
  await clientFor(plain, {}, fresh, spied)
  assert.deepEqual(locked, [])
  // Where one is kept as before, its lock is taken to move it.
  await clientFor(authServer, {}, needs, spied)
  assert.deepEqual(locked, [authServer.issuer])
  // One kept as before that this version can't read is left as it is: a
  // login uses the one under the key, and forgetting that one leaves it.
  newer(storage, earlier)
  assert.deepEqual(await clientFor(authServer, {}, needs, storage), made)
  await forgetClient(authServer, needs, storage, made.clientId)
  assert.equal(await storage.read(now), undefined)
  await assert.rejects(storage.read(earlier), /newer supergateway/)
  // One kept in memory is found by the key without the slash too.
  const store = {
    read: async () => {
      throw new OAuthStorageError('newer', { unreadable: 'newer' })
    },
    list: async () => [],
  } as unknown as OAuthStorage
  const memory = await clientFor(authServer, {}, needs, store)
  const found = await grantClient(authServer, {}, memory.clientId, store)
  assert.deepEqual(found.client, memory)
  assert.ok(found.forget)
})

test('a record kept as before that is gone once its lock is held is left gone, and nothing written', async () => {
  const reads = [{ value: {}, generation: 1 }, undefined]
  const written: unknown[] = []
  const store = {
    read: async () => reads.shift(),
    lock: async (_record: unknown, fn: () => Promise<unknown>) => fn(),
    write: async (...args: unknown[]) => written.push(args),
    remove: async (...args: unknown[]) => written.push(args),
  } as unknown as OAuthStorage
  await adopted(
    store,
    { kind: 'client', key: { issuer: 'https://as', redirectUri: '' } },
    'https://as/',
  )
  assert.deepEqual(reads, [])
  assert.deepEqual(written, [])
})

test('the published client metadata document is the client the code signs in as', () => {
  const document = JSON.parse(
    readFileSync(
      join(import.meta.dirname, '..', 'docs', 'oauth', 'v1', 'client.json'),
      'utf8',
    ),
  ) as Record<string, unknown>
  // Its URL, which is its client id, is one `clientMetadataUrl` takes.
  assert.equal(document.client_id, DEFAULT_CLIENT.clientId)
  const warnings: string[] = []
  const block = readOAuth(
    { clientMetadataUrl: document.client_id },
    ['oauth'],
    warnings,
  )
  assert.deepEqual(block?.problems, [])
  assert.deepEqual(warnings, [])
  // What the code takes it to list.
  assert.deepEqual(document.redirect_uris, DEFAULT_CLIENT.redirectUris)
  assert.deepEqual(document.grant_types, DEFAULT_CLIENT.grantTypes)
  assert.equal(document.token_endpoint_auth_method, DEFAULT_CLIENT.authMethod)
  // Only what a client says of itself (RFC 7591 §2): a server's fields,
  // such as token_endpoint_auth_methods_supported, are not a client's.
  assert.deepEqual(Object.keys(document).sort(), [
    'application_type',
    'client_id',
    'client_name',
    'client_uri',
    'grant_types',
    'redirect_uris',
    'response_types',
    'token_endpoint_auth_method',
  ])
  // A public native client (servers match a native client's loopback
  // redirects at any port): nothing secret, nothing it does not use.
  assert.equal(document.application_type, 'native')
  assert.deepEqual(document.response_types, ['code'])
  for (const secret of ['client_secret', 'jwks', 'jwks_uri'])
    assert.equal(secret in document, false, secret)
  for (const uri of document.redirect_uris as string[]) {
    const url = new URL(uri)
    assert.equal(url.protocol, 'http:')
    assert.equal(url.port, '')
    assert.ok(isLoopback(url.hostname), uri)
  }
  // Well under the 5 KB servers read (CIMD -03 §10.11).
  assert.ok(JSON.stringify(document).length < 2000)
})
