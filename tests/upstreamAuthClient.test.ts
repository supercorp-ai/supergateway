import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { JWK } from 'jose'
import type { OAuthSettings } from '../src/config/oauthSettings.js'
import { LockBusyError } from '../src/lib/fileLock.js'
import { LoginDenialError } from '../src/lib/loginDenial.js'
import type { GrantValue } from '../src/lib/oauthGrant.js'
import { FileOAuthStorage, type OAuthRecord } from '../src/lib/oauthStorage.js'
import { pauseAfterRefusal, UpstreamAuth } from '../src/lib/upstreamAuth.js'
import type { Fetch } from '../src/lib/upstreamFetch.js'
import {
  startOAuthServer,
  type OAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'

// A remote server signed in to without anyone signing in: a client that is
// its own account (client_credentials), a client that proves itself with a
// key (private_key_jwt), a server known only by its endpoints; and what
// status() says of each.

interface Options {
  as?: OAuthServerOptions
  settings?: OAuthSettings
  /** How the MCP server answers, before the token check. */
  answer?: (token: string | undefined) => Response | undefined
}

// Where the authorization server sends the browser back to, and going there.
const browse = async (url: string) => {
  const res = await fetch(url, { redirect: 'manual' })
  await res.text()
  const back = await fetch(res.headers.get('location')!)
  await back.text()
}

const challenge = (as: OAuthServer) =>
  `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp"`

const setUp = async (t: TestContext, o: Options = {}) => {
  const as = await startOAuthServer({ clients: { svc: 's3cret' }, ...o.as })
  t.after(() => as.close())
  const dir = mkdtempSync(join(tmpdir(), 'upstream-auth-client-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const storage = new FileOAuthStorage(join(dir, 'oauth'), {
    lock: { poll: 5 },
  })
  const seen: (string | null)[] = []
  const opened: string[] = []
  const logs: string[] = []
  const send: Fetch = async (_input, init = {}) => {
    const header = new Headers(init.headers).get('authorization')
    seen.push(header)
    const token = header?.replace(/^Bearer /, '')
    const own = o.answer?.(token)
    if (own) return own
    if (token && as.valid.has(token)) return new Response('ok')
    return new Response('no', {
      status: 401,
      headers: { 'www-authenticate': challenge(as) },
    })
  }
  const auth = new UpstreamAuth({
    url: new URL(as.resource),
    headers: {},
    logger: { info: () => {}, error: (...args) => logs.push(args.join(' ')) },
    oauth: {
      settings: {
        grant: 'client_credentials',
        issuer: as.issuer,
        clientId: 'svc',
        clientSecret: 's3cret',
        ...o.settings,
      },
      problems: [],
      server: 'remote',
    },
    storage,
    openBrowser: async (url) => {
      opened.push(url)
      // A user who signs in at once.
      void browse(url).catch(() => {})
      return true
    },
  })
  const record: OAuthRecord = {
    kind: 'grant',
    key: {
      principal: 'local',
      issuer: as.issuer,
      resource: as.resource,
      clientId: 'svc',
    },
  }
  const grantOf = async () =>
    (await storage.read(record))?.value as GrantValue | undefined
  return {
    as,
    auth,
    fetch: auth.wrap(send),
    storage,
    record,
    grantOf,
    seen,
    opened,
    logs,
    dir,
  }
}

// A denial: its category, and, if given, its message and exactly why.
const denied =
  (reason: string, message?: RegExp, code?: string) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof LoginDenialError, String(error))
    assert.equal(error.denial.reason, reason)
    if (message) assert.match(error.message, message)
    if (code) assert.equal(error.denial.code, code)
    return true
  }

const tokenRequests = (as: OAuthServer) =>
  as.requests.filter((one) => one.path === '/token').length

test('a client that is its own account gets a token when asked, with no one signing in', async (t) => {
  const setup = await setUp(t, { settings: { scopes: 'read' } })
  const response = await setup.fetch(setup.as.resource)
  assert.equal(response.status, 200)
  assert.deepEqual(setup.as.grants, { client_credentials: 1 })
  assert.equal(setup.opened.length, 0)
  // One grant, kept under the client and what it asked for.
  const [kept, ...more] = await setup.storage.list('grant')
  assert.deepEqual(more, [])
  assert.match(kept.key.request, /^[0-9a-f]{32}$/)
  assert.deepEqual(kept.key, { ...setup.record.key, request: kept.key.request })
  const grant = kept.value as GrantValue
  assert.equal(grant.clientId, 'svc')
  assert.equal(grant.scope, 'read')
  assert.deepEqual(setup.seen, [null, `Bearer ${grant.accessToken}`])
  // No login under way was ever written.
  assert.deepEqual(await setup.storage.list('pending'), [])
  // Sent from the start from now on.
  await setup.fetch(setup.as.resource)
  assert.equal(setup.seen[2], `Bearer ${grant.accessToken}`)
  assert.equal(setup.as.grants.client_credentials, 1)
  assert.deepEqual(setup.auth.status(), {
    state: 'authorized',
    resource: setup.as.resource,
    registration: 'preRegistered',
    expiresAt: new Date(grant.expiresAt!).toISOString(),
  })
})

test('a client token that has ended is replaced before the request is sent: the server never sees it go without', async (t) => {
  const setup = await setUp(t)
  await setup.fetch(setup.as.resource)
  const grant = (await setup.grantOf())!
  await setup.storage.write(
    setup.record,
    { ...grant, expiresAt: Date.now() - 1 },
    (await setup.storage.read(setup.record))!.generation,
  )
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  const next = (await setup.grantOf())!.accessToken
  assert.notEqual(next, grant.accessToken)
  assert.deepEqual(setup.seen.slice(2), [`Bearer ${next}`])
  assert.equal(setup.as.grants.client_credentials, 2)
})

test('a request sent no token while asking is paused is told of the pause, even after a token of that grant was refused', async (t) => {
  let refuseAll = false
  const setup = await setUp(t, {
    answer: () =>
      refuseAll
        ? new Response('no', {
            status: 401,
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
          })
        : undefined,
  })
  await setup.fetch(setup.as.resource)
  refuseAll = true
  await assert.rejects(setup.fetch(setup.as.resource), denied('tokenRejected'))
  // The refused token ends; a new one cannot be had for now.
  const grant = (await setup.grantOf())!
  await setup.storage.write(
    setup.record,
    { ...grant, expiresAt: Date.now() - 1 },
    (await setup.storage.read(setup.record))!.generation,
  )
  setup.as.options.tokenFailures = [
    { status: 503, body: { error: 'temporarily_unavailable' } },
  ]
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginFailed', /temporarily_unavailable/, 'tokenRequestFailed'),
  )
  // Sent without one, as asking waits: the pause is what is said.
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied(
      'loginFailed',
      /Getting a token is paused until/,
      'tokenRequestFailed',
    ),
  )
  assert.equal(setup.seen.at(-1), null)
})

test('two clients of one resource keep their own tokens', async (t) => {
  const setup = await setUp(t, {
    as: { clients: { svc: 's3cret', other: 'x' } },
  })
  await setup.fetch(setup.as.resource)
  const other = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: {
      settings: {
        grant: 'client_credentials',
        issuer: setup.as.issuer,
        clientId: 'other',
        clientSecret: 'x',
      },
      problems: [],
      server: 'other',
    },
    storage: setup.storage,
    openBrowser: async () => false,
  })
  const send: Fetch = async (_input, init = {}) => {
    const token = new Headers(init.headers).get('authorization')?.slice(7)
    return token && setup.as.valid.has(token)
      ? new Response('ok')
      : new Response(null, {
          status: 401,
          headers: { 'www-authenticate': challenge(setup.as) },
        })
  }
  assert.equal((await other.wrap(send)(setup.as.resource)).status, 200)
  assert.equal(setup.as.grants.client_credentials, 2)
  const kept = await setup.storage.list('grant')
  assert.deepEqual(kept.map((one) => one.key.clientId).sort(), ['other', 'svc'])
})

test('a client token the server stops taking is replaced; one refused as soon as it is got is said once', async (t) => {
  let refuseAll = false
  const setup = await setUp(t, {
    answer: () =>
      refuseAll
        ? new Response('no', {
            status: 401,
            headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
          })
        : undefined,
  })
  await setup.fetch(setup.as.resource)
  const first = (await setup.grantOf())!.accessToken
  setup.as.valid.clear()
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.notEqual((await setup.grantOf())!.accessToken, first)
  assert.equal(setup.as.grants.client_credentials, 2)

  // The resource refuses every token: one new one is tried, then said.
  refuseAll = true
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('tokenRejected', /refused the token .* issued for it/),
  )
  // Two new ones were tried, one at each 401.
  assert.equal(setup.as.grants.client_credentials, 4)
  const status = setup.auth.status()
  assert.equal(status.state, 'loginRequired')
  assert.equal(status.code, 'tokenRejected')
  assert.match(String(status.error), /refused the token/)
  // Not asked for again for that token.
  await assert.rejects(setup.fetch(setup.as.resource), denied('tokenRejected'))
  assert.equal(setup.as.grants.client_credentials, 4)
})

test('a client the server refuses is paused, a minute then longer, and its secret file read again after', async (t) => {
  const secret = join(mkdtempSync(join(tmpdir(), 'client-secret-')), 'secret')
  t.after(() => {
    try {
      rmSync(secret, { force: true, maxRetries: 10 })
    } catch {}
  })
  writeFileSync(secret, 'wrong\n')
  const setup = await setUp(t, {
    settings: { clientSecret: undefined, clientSecretFile: secret },
  })
  const started = Date.now()
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginFailed', /invalid_client/),
  )
  const status = setup.auth.status()
  assert.equal(status.state, 'paused')
  assert.equal(status.code, 'tokenRequestFailed')
  assert.match(String(status.error), /invalid_client/)
  assert.ok(!JSON.stringify(status).includes('wrong'))
  const pause = Date.parse(status.retryAt!) - started
  assert.ok(
    pause >= 60_000 && pause < 61_000 + (Date.now() - started),
    String(pause),
  )
  // Not asked again meanwhile, and told why.
  const asked = tokenRequests(setup.as)
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied(
      'loginFailed',
      /Getting a token is paused until \S+ after it failed: .*invalid_client/,
    ),
  )
  assert.equal(tokenRequests(setup.as), asked)
  // The secret mended in its file; once the pause is over, it is read again.
  writeFileSync(secret, 's3cret\n')
  ;(setup.auth as unknown as { retryAt: number }).retryAt = Date.now()
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(setup.auth.status().state, 'authorized')
  // A minute, doubled at each refusal in a row, up to an hour.
  assert.deepEqual(
    [1, 2, 3, 6, 7, 20].map(pauseAfterRefusal),
    [60_000, 120_000, 240_000, 1_920_000, 3_600_000, 3_600_000],
  )
})

test('a server that cannot give a client token now is asked again only after a pause, which status shows', async (t) => {
  const setup = await setUp(t, {
    as: {
      tokenFailures: [
        { status: 503, body: { error: 'temporarily_unavailable' } },
        { status: 503, body: { error: 'temporarily_unavailable' } },
      ],
    },
  })
  const started = Date.now()
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginFailed', /temporarily_unavailable/, 'tokenRequestFailed'),
  )
  const paused = setup.auth.status()
  assert.equal(paused.state, 'paused')
  assert.equal(paused.code, 'tokenRequestFailed')
  assert.match(String(paused.error), /temporarily_unavailable/)
  assert.equal(paused.resource, setup.as.resource)
  const first = Date.parse(paused.retryAt!) - started
  assert.ok(
    first >= 1000 && first < 2000 + (Date.now() - started),
    String(first),
  )
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied(
      'loginFailed',
      /Getting a token is paused until/,
      'tokenRequestFailed',
    ),
  )
  assert.equal(tokenRequests(setup.as), 1)
  // Each pause in a row is longer.
  const auth = setup.auth as unknown as { retryAt: number }
  auth.retryAt = Date.now() - 1
  const second = Date.now()
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginFailed'))
  // The pause runs from the failure, which came between these two moments:
  // twice the first, however long the request took on a slow runner.
  pausedFor(setup.auth.status().retryAt!, second, Date.now(), 2000)
  // Once the pause is over, the next request gets a token, and it is all
  // forgotten.
  auth.retryAt = Date.now() - 1
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  const status = setup.auth.status()
  assert.equal(status.state, 'authorized')
  assert.equal('code' in status || 'retryAt' in status, false)
})

// A pause of `ms` from a failure that came between `before` and `after`
// ends at `retryAt`: exact, however long the request took.
const pausedFor = (
  retryAt: string,
  before: number,
  after: number,
  ms: number,
) => {
  const at = Date.parse(retryAt)
  assert.ok(
    at - after <= ms && ms <= at - before,
    `retry at ${at}: ${at - after}..${at - before} ms past the request, not ${ms}`,
  )
}

test('pauses for a client token stop growing at five minutes', async (t) => {
  const setup = await setUp(t, {
    as: {
      tokenFailures: Array.from({ length: 12 }, () => ({ status: 503 })),
    },
  })
  const auth = setup.auth as unknown as { retryAt: number }
  let before = 0
  let after = 0
  for (let i = 0; i < 12; i++) {
    auth.retryAt = Date.now() - 1
    before = Date.now()
    await assert.rejects(setup.fetch(setup.as.resource), denied('loginFailed'))
    after = Date.now()
  }
  // Five minutes from when it failed, between `before` and `after`.
  pausedFor(setup.auth.status().retryAt!, before, after, 300_000)
})

test('a client wanting more scopes is told to configure them: no one can grant them', async (t) => {
  let more = false
  const setup = await setUp(t, {
    answer: (token) =>
      token && more
        ? new Response(null, {
            status: 403,
            headers: {
              'www-authenticate':
                'Bearer error="insufficient_scope", scope="admin"',
            },
          })
        : undefined,
  })
  await setup.fetch(setup.as.resource)
  more = true
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied(
      'loginFailed',
      /wants the scopes admin for this, which the client was not granted: add them to "scopes"$/,
    ),
  )
  assert.equal(setup.as.grants.client_credentials, 1)
  assert.equal(setup.opened.length, 0)
})

test('a client may prove itself with a key, inline or in a file read when used', async (t) => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'k1' } as JWK
  const pem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
  const setup = await setUp(t, {
    as: { clients: {}, keyClients: { svc: jwk } },
    settings: {
      clientSecret: undefined,
      clientPrivateKey: JSON.stringify({
        ...pair.privateKey.export({ format: 'jwk' }),
        kid: 'k1',
      }),
    },
  })
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(setup.as.assertions.length, 1)
  assert.equal(setup.as.assertions[0].claims.aud, setup.as.issuer)
  assert.equal(setup.as.assertions[0].header.kid, 'k1')

  // From a file: a broken key is said by the file's name, never its text,
  // and the fixed file is read by the next request.
  const file = join(setup.dir, 'key.pem')
  writeFileSync(file, 'garbage PRIVATE')
  const fromFile = await setUp(t, {
    as: { clients: {}, keyClients: { svc: jwk } },
    settings: { clientSecret: undefined, clientPrivateKeyFile: file },
  })
  await assert.rejects(
    fromFile.fetch(fromFile.as.resource),
    (error: unknown) =>
      denied(
        'loginFailed',
        /clientPrivateKeyFile \(.*key\.pem\) is not a private key/,
      )(error) && !(error as Error).message.includes('garbage'),
  )
  writeFileSync(file, pem)
  assert.equal((await fromFile.fetch(fromFile.as.resource)).status, 200)
  assert.equal(fromFile.as.assertions.length, 1)
})

test('a server known only by its endpoints is signed in to there, and its grant kept under them', async (t) => {
  const setup = await setUp(t, {
    as: { metadata: 'none' },
    settings: { issuer: undefined },
  })
  const tokenUrl = `${setup.as.issuer}/token`
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: {
      info: () => {},
      error: (...args) => setup.logs.push(args.join(' ')),
    },
    oauth: {
      settings: {
        grant: 'client_credentials',
        tokenUrl,
        clientId: 'svc',
        clientSecret: 's3cret',
      },
      problems: [],
      server: 'remote',
    },
    storage: setup.storage,
    openBrowser: async () => false,
  })
  const send: Fetch = async (_input, init = {}) => {
    const token = new Headers(init.headers).get('authorization')?.slice(7)
    return token && setup.as.valid.has(token)
      ? new Response('ok')
      : new Response(null, {
          status: 401,
          headers: { 'www-authenticate': challenge(setup.as) },
        })
  }
  assert.equal((await auth.wrap(send)(setup.as.resource)).status, 200)
  const [kept] = await setup.storage.list('grant')
  assert.deepEqual(kept.key, {
    principal: 'local',
    issuer: tokenUrl,
    resource: setup.as.resource,
    clientId: 'svc',
  })
  assert.ok(
    setup.as.requests.every(
      (one) => !one.path.includes('oauth-authorization-server'),
    ),
  )
  assert.deepEqual(setup.logs, [])
})

test('an issuer named beside endpoints that the resource does not list is warned about, and used', async (t) => {
  const setup = await setUp(t)
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: {
      info: () => {},
      error: (...args) => setup.logs.push(args.join(' ')),
    },
    oauth: {
      settings: {
        grant: 'client_credentials',
        issuer: 'https://login.example',
        tokenUrl: `${setup.as.issuer}/token`,
        clientId: 'svc',
        clientSecret: 's3cret',
      },
      problems: [],
      server: 'remote',
    },
    storage: setup.storage,
    openBrowser: async () => false,
  })
  const send: Fetch = async (_input, init = {}) => {
    const token = new Headers(init.headers).get('authorization')?.slice(7)
    return token && setup.as.valid.has(token)
      ? new Response('ok')
      : new Response(null, {
          status: 401,
          headers: { 'www-authenticate': challenge(setup.as) },
        })
  }
  assert.equal((await auth.wrap(send)(setup.as.resource)).status, 200)
  assert.deepEqual(setup.logs, [
    `remote: the authorization server configured, https://login.example, is not one ${setup.as.resource} names (${setup.as.issuer})`,
  ])
  const [kept] = await setup.storage.list('grant')
  assert.equal(kept.key.issuer, 'https://login.example')
})

test('a login a running gateway cannot show is a lasting failure that says what to do', async (t) => {
  const setup = await setUp(t, {
    settings: {
      grant: undefined,
      clientSecret: undefined,
      loginMethod: 'paste',
    },
  })
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied(
      'loginFailed',
      /"loginMethod": "paste" needs a terminal to paste into, which a running gateway does not read: use "print", "browser" or "device", or sign in first with `supergateway oauth login`$/,
    ),
  )
  assert.equal(setup.as.requests.length, 0)
  const status = setup.auth.status()
  assert.equal(status.state, 'loginRequired')
  assert.equal(status.code, 'loginFailed')
})

test('a login that opens nothing ("print") shows its address, and a user who opens it signs in', async (t) => {
  const setup = await setUp(t, {
    settings: {
      grant: undefined,
      clientSecret: undefined,
      clientId: undefined,
      loginMethod: 'print',
    },
    as: { registration: true },
  })
  const answered = setup.fetch(setup.as.resource)
  const shown = () =>
    setup.logs.find((line) => /^remote: sign in to \S+: open /.test(line))
  for (let i = 0; i < 500 && !shown(); i++) await delay(10)
  await browse(/: open (\S+)$/.exec(shown()!)![1])
  assert.equal((await answered).status, 200)
  assert.deepEqual(setup.opened, [])
})

test('status says why a login is needed, and where the user is to go', async (t) => {
  const setup = await setUp(t, {
    settings: {
      grant: undefined,
      clientId: undefined,
      clientSecret: undefined,
      loginMethod: 'device',
      loginWait: 1,
    },
    as: { registration: true },
  })
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginRequired'))
  let status = setup.auth.status()
  for (let i = 0; i < 300 && !status.userCode; i++) {
    await delay(10)
    status = setup.auth.status()
  }
  assert.equal(status.state, 'loginRequired')
  assert.equal(status.code, 'notLoggedIn')
  assert.equal(status.resource, setup.as.resource)
  assert.ok(status.url)
  setup.as.approveDevices()
  const record = { ...setup.record, key: { ...setup.record.key } }
  delete (record.key as Record<string, string>).clientId
  for (let i = 0; i < 500 && !(await setup.storage.read(record)); i++)
    await delay(10)
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  // A client registered with the server (RFC 7591), once the login has
  // let go of what it held.
  for (let i = 0; i < 300 && setup.auth.status().state !== 'authorized'; i++)
    await delay(10)
  status = setup.auth.status()
  assert.equal(status.state, 'authorized')
  assert.equal(status.registration, 'dcr')
  assert.equal('code' in status, false)
})

test('a key proves the client in a browser login’s code exchange and in its refreshes', async (t) => {
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const setup = await setUp(t, {
    // Registered in advance with its key; it has no secret.
    as: {
      clients: { gw: 'never-sent' },
      keyClients: { gw: pair.publicKey.export({ format: 'jwk' }) as JWK },
    },
    settings: {
      grant: undefined,
      clientId: 'gw',
      clientSecret: undefined,
      clientPrivateKey: pair.privateKey
        .export({ type: 'pkcs1', format: 'pem' })
        .toString(),
      tokenEndpointAuthMethod: 'private_key_jwt',
    },
  })
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(setup.opened.length, 1)
  assert.deepEqual(setup.as.grants, { authorization_code: 1 })
  setup.as.valid.clear()
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(setup.as.grants.refresh_token, 1)
  assert.equal(setup.as.assertions.length, 2)
  for (const { header, claims } of setup.as.assertions) {
    assert.equal(header.alg, 'RS256')
    assert.equal(claims.aud, setup.as.issuer)
    assert.equal(claims.iss, 'gw')
  }
  assert.ok(setup.as.requests.every((one) => !one.body.includes('never-sent')))
})

test('a refresh that fails for now is said in status as a pause, until when', async (t) => {
  const setup = await setUp(t, {
    as: { clients: { gw: '' } },
    settings: { grant: undefined, clientId: 'gw', clientSecret: undefined },
  })
  await setup.fetch(setup.as.resource)
  setup.as.valid.clear()
  setup.as.options.tokenFailures = [{ status: 503 }]
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginFailed'))
  const status = setup.auth.status()
  const record = { ...setup.record, key: { ...setup.record.key } }
  delete (record.key as Record<string, string>).clientId
  const grant = (await setup.storage.read(record))!.value as GrantValue
  assert.deepEqual(status, {
    state: 'paused',
    code: 'refreshFailed',
    resource: setup.as.resource,
    registration: 'preRegistered',
    retryAt: new Date(grant.backoff!.until).toISOString(),
  })
  // Once it is over, the next refresh is tried, and the pause forgotten.
  await setup.storage.write(
    record,
    { ...grant, backoff: { ...grant.backoff!, until: Date.now() - 1 } },
    (await setup.storage.read(record))!.generation,
  )
  ;(setup.auth as unknown as { retryAt: number }).retryAt = Date.now() - 1
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(setup.auth.status().state, 'authorized')
  assert.equal(setup.auth.status().code, undefined)
})

test('a client asked for more scopes without being told which is told to configure them', async (t) => {
  let more = false
  const setup = await setUp(t, {
    answer: (token) =>
      token && more
        ? new Response(null, {
            status: 403,
            headers: {
              'www-authenticate': 'Bearer error="insufficient_scope"',
            },
          })
        : undefined,
  })
  await setup.fetch(setup.as.resource)
  more = true
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied(
      'loginFailed',
      /wants the scopes \(not named\) for this/,
      'scopeRequired',
    ),
  )
})

test('a client whose tokens were refused is authorized again once a new token is taken', async (t) => {
  let refuseAll = false
  const setup = await setUp(t, {
    answer: () => (refuseAll ? new Response('no', { status: 401 }) : undefined),
  })
  await setup.fetch(setup.as.resource)
  refuseAll = true
  await assert.rejects(setup.fetch(setup.as.resource), denied('tokenRejected'))
  assert.equal(setup.auth.status().code, 'tokenRejected')
  // The resource takes tokens again; the one kept runs out, and the next
  // request takes a new one.
  refuseAll = false
  const kept = (await setup.storage.read(setup.record))!
  await setup.storage.write(
    setup.record,
    { ...(kept.value as GrantValue), expiresAt: Date.now() - 1 },
    kept.generation,
  )
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  const status = setup.auth.status()
  assert.equal(status.state, 'authorized')
  assert.equal(status.code, undefined)
  assert.equal(status.error, undefined)
})

test('a logout whose store fails for another reason fails', async (t) => {
  const setup = await setUp(t)
  await setup.fetch(setup.as.resource)
  const broken = Object.assign(Object.create(setup.storage), {
    read: async () => {
      throw new TypeError('the disk is on fire')
    },
  })
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: {
      settings: {
        grant: 'client_credentials',
        issuer: setup.as.issuer,
        clientId: 'svc',
        clientSecret: 's3cret',
      },
      problems: [],
      server: 'remote',
    },
    storage: broken,
    openBrowser: async () => false,
  })
  await assert.rejects(
    auth.logout({
      send: async () =>
        new Response(null, {
          status: 401,
          headers: { 'www-authenticate': challenge(setup.as) },
        }),
    }),
    /the disk is on fire/,
  )
})

test('with an issuer configured and no resource metadata, credentials go only to that issuer, never to the resource', async (t) => {
  // The resource: no metadata of its own, and a /token that would take a
  // secret (an older server's, or someone else's).
  const resource = await startOAuthServer({
    prm: 'none',
    metadata: 'none',
    clients: { svc: 's3cret', gw: '' },
  })
  t.after(() => resource.close())
  const as = await startOAuthServer({
    prm: 'none',
    clients: { svc: 's3cret', gw: '' },
  })
  t.after(() => as.close())
  const dir = mkdtempSync(join(tmpdir(), 'upstream-auth-pin-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const send: Fetch = async (_input, init = {}) => {
    const token = new Headers(init.headers)
      .get('authorization')
      ?.replace(/^Bearer /, '')
    // No resource_metadata: nothing names a server.
    return token && as.valid.has(token)
      ? new Response('ok')
      : new Response('no', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer' },
        })
  }
  // A client that is its own account, and one a user signs in for.
  for (const settings of [
    { grant: 'client_credentials', clientId: 'svc', clientSecret: 's3cret' },
    { clientId: 'gw' },
  ] as OAuthSettings[]) {
    const auth = new UpstreamAuth({
      url: new URL(`${resource.origin}/mcp`),
      headers: {},
      logger: { info: () => {}, error: () => {} },
      oauth: {
        settings: { issuer: as.issuer, ...settings },
        problems: [],
        server: 'remote',
      },
      storage: new FileOAuthStorage(join(dir, String(settings.clientId))),
      openBrowser: async (url) => {
        void browse(url).catch(() => {})
        return true
      },
    })
    const answer = await auth.wrap(send)(`${resource.origin}/mcp`)
    assert.equal(answer.status, 200, JSON.stringify(settings))
  }
  assert.equal(as.grants.client_credentials, 1)
  assert.equal(as.grants.authorization_code, 1)
  // The resource was only asked for metadata: no token, no secret, no login.
  for (const one of resource.requests) {
    assert.match(one.path, /^\/\.well-known\//, one.path)
    assert.ok(!one.body.includes('s3cret'))
    assert.equal(one.headers.authorization, undefined)
  }
})

test('with an issuer configured that has no metadata, and no resource metadata, nothing is guessed', async (t) => {
  const resource = await startOAuthServer({
    prm: 'none',
    metadata: 'none',
    clients: { svc: 's3cret' },
  })
  t.after(() => resource.close())
  const dir = mkdtempSync(join(tmpdir(), 'upstream-auth-pin-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const auth = new UpstreamAuth({
    url: new URL(`${resource.origin}/mcp`),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: {
      settings: {
        grant: 'client_credentials',
        // The resource's own origin, which has no metadata.
        issuer: resource.origin,
        clientId: 'svc',
        clientSecret: 's3cret',
      },
      problems: [],
      server: 'remote',
    },
    storage: new FileOAuthStorage(dir),
    openBrowser: async () => false,
  })
  const send: Fetch = async () =>
    new Response('no', {
      status: 401,
      headers: { 'www-authenticate': 'Bearer' },
    })
  await assert.rejects(
    auth.wrap(send)(`${resource.origin}/mcp`),
    (error: Error) =>
      error instanceof LoginDenialError &&
      /has no resource metadata, and the issuer configured has no usable metadata either \(.*no metadata found\): set its tokenUrl/.test(
        error.message,
      ),
  )
  assert.equal(resource.grants.client_credentials, undefined)
  assert.ok(
    resource.requests.every((one) => one.path.startsWith('/.well-known/')),
  )
})

test('two entries sharing a client but asking for different things each keep their own token', async (t) => {
  const setup = await setUp(t)
  const make = (settings: OAuthSettings) =>
    new UpstreamAuth({
      url: new URL(setup.as.resource),
      headers: {},
      logger: { info: () => {}, error: () => {} },
      oauth: {
        settings: {
          grant: 'client_credentials',
          issuer: setup.as.issuer,
          clientId: 'svc',
          clientSecret: 's3cret',
          ...settings,
        },
        problems: [],
        server: 'remote',
      },
      storage: setup.storage,
      openBrowser: async () => false,
    })
  const send: Fetch = async (_input, init = {}) => {
    const token = new Headers(init.headers)
      .get('authorization')
      ?.replace(/^Bearer /, '')
    return token && setup.as.valid.has(token)
      ? new Response('ok')
      : new Response('no', {
          status: 401,
          headers: { 'www-authenticate': challenge(setup.as) },
        })
  }
  // By scope, and by what else is sent (Auth0's audience, say).
  for (const [one, other] of [
    [{ scopes: 'read' }, { scopes: 'write' }],
    [
      { authorizationParams: { audience: 'a' } },
      { authorizationParams: { audience: 'b' } },
    ],
  ] as Array<[OAuthSettings, OAuthSettings]>) {
    const before = setup.as.grants.client_credentials ?? 0
    const a = make(one).wrap(send)
    const b = make(other).wrap(send)
    for (let i = 0; i < 10; i++) {
      assert.equal((await a(setup.as.resource)).status, 200)
      assert.equal((await b(setup.as.resource)).status, 200)
    }
    assert.equal(setup.as.grants.client_credentials - before, 2)
  }
  // A grant each, the one with nothing configured keeping the key it had.
  const keys = (await setup.storage.list('grant')).map((one) => one.key)
  assert.equal(keys.length, 4)
  assert.ok(keys.every((key) => /^[0-9a-f]{32}$/.test(key.request)))
  const plain = make({}).wrap(send)
  assert.equal((await plain(setup.as.resource)).status, 200)
  const [kept] = (await setup.storage.list('grant')).filter(
    (one) => one.key.request === undefined,
  )
  assert.deepEqual(kept.key, setup.record.key)
  // The same scopes, however spelled, are one grant: one token between them.
  const before = setup.as.grants.client_credentials
  const spellings = [
    { scopes: 'write read' },
    { scopes: ' read  write read ' },
    { scopes: ['read', 'write', 'read'] },
  ].map((one) => make(one as OAuthSettings).wrap(send))
  for (let i = 0; i < 3; i++)
    for (const spelling of spellings)
      assert.equal((await spelling(setup.as.resource)).status, 200)
  assert.equal(setup.as.grants.client_credentials - before, 1)
  assert.equal((await setup.storage.list('grant')).length, 6)
})

test('a key that cannot sign is a lasting configuration failure when inline; a key file is read again', async (t) => {
  // An RSA-PSS key held to SHA-512 cannot make PS256.
  const { privateKey } = generateKeyPairSync('rsa-pss', {
    modulusLength: 2048,
    hashAlgorithm: 'sha512',
    mgf1HashAlgorithm: 'sha512',
    saltLength: 64,
  })
  const unsigning = privateKey
    .export({ type: 'pkcs8', format: 'pem' })
    .toString()
  const setup = await setUp(t, {
    settings: { clientSecret: undefined, clientPrivateKey: unsigning },
  })
  const cannot = denied(
    'loginFailed',
    /^.*: The client's private key cannot sign with PS256: /,
  )
  await assert.rejects(setup.fetch(setup.as.resource), cannot)
  const tokenRequests = () =>
    setup.as.requests.filter((one) => one.path.endsWith('/token')).length
  const asked = tokenRequests()
  // Said again, without asking the server again.
  await assert.rejects(setup.fetch(setup.as.resource), cannot)
  assert.equal(tokenRequests(), asked)
  const status = setup.auth.status()
  assert.equal(status.state, 'loginRequired')
  assert.equal(status.code, 'loginFailed')
  assert.match(status.error!, /cannot sign with PS256/)
  assert.equal(status.retryAt, undefined)

  // From a file: tried again at the next request, and mended there.
  const good = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const file = join(setup.dir, 'key.pem')
  writeFileSync(file, unsigning)
  const fromFile = await setUp(t, {
    as: {
      clients: {},
      keyClients: { svc: good.publicKey.export({ format: 'jwk' }) as JWK },
    },
    settings: { clientSecret: undefined, clientPrivateKeyFile: file },
  })
  await assert.rejects(fromFile.fetch(fromFile.as.resource), cannot)
  writeFileSync(file, good.privateKey.export({ type: 'pkcs8', format: 'pem' }))
  assert.equal((await fromFile.fetch(fromFile.as.resource)).status, 200)
})

test('a failure that may pass never says someone must sign in: a working token stays authorized, or paused while asking waits', async (t) => {
  const setup = await setUp(t, { as: { tokenFailures: [] } })
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(setup.auth.status().state, 'authorized')
  const auth = setup.auth as unknown as { retryAt: number }
  // The server cannot give a new one now: paused, with when.
  setup.as.options.tokenFailures!.push({
    status: 503,
    body: { error: 'temporarily_unavailable' },
  })
  setup.as.valid.clear()
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginFailed'))
  const paused = setup.auth.status()
  assert.equal(paused.state, 'paused')
  assert.equal(paused.code, 'tokenRequestFailed')
  assert.ok(paused.retryAt)
  // Once the pause is over, before anything is asked: what it was, never
  // loginRequired.
  auth.retryAt = Date.now() - 1
  assert.equal(setup.auth.status().state, 'authorized')
  // The store held up by another holder: the same.
  const lock = setup.storage.lock.bind(setup.storage)
  setup.storage.lock = () =>
    Promise.reject(new LockBusyError(String(setup.record.key.resource), 1))
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginFailed', undefined, 'unavailable'),
  )
  const held = setup.auth.status()
  assert.equal(held.state, 'authorized', JSON.stringify(held))
  assert.equal('code' in held, false)
  setup.storage.lock = lock
  // A refusal is not one that may pass: someone must mend it.
  setup.as.options.tokenFailures!.push({
    status: 401,
    body: { error: 'invalid_client' },
  })
  auth.retryAt = Date.now() - 1
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginFailed', undefined, 'loginFailed'),
  )
  auth.retryAt = Date.now() - 1
  assert.deepEqual(
    [setup.auth.status().state, setup.auth.status().code],
    ['loginRequired', 'loginFailed'],
  )
})
