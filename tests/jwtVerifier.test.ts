import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { SignJWT } from 'jose'
import {
  JwtVerifier,
  KEYS_COOLDOWN,
  KEYS_MAX_AGE,
  KEYS_RETRY,
  KEYS_STALE,
  MAX_TOKEN,
  RETRY_AFTER,
  bearerOf,
} from '../src/lib/jwtVerifier.js'
import { inboundJwtOf, type InboundJwt } from '../src/lib/inboundAuth.js'
import type { JwtSettings } from '../src/config/jwtSettings.js'
import {
  signingKey,
  startOAuthServer,
  type OAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'

// The checks on an access token, against a real authorization server on
// loopback that signs them and publishes its keys. The clock is the test's:
// `at` is what the verifier takes to be now.

interface Setup {
  as: OAuthServer
  verifier: JwtVerifier
  jwt: InboundJwt
  lines: string[]
  /** The verifier's clock, in ms. */
  at: { now: number }
}

const setUp = async (
  t: TestContext,
  settings: Partial<JwtSettings> = {},
  options: OAuthServerOptions = {},
): Promise<Setup> => {
  const as = await startOAuthServer({ jwt: {}, ...options })
  t.after(() => as.close())
  const resolved = inboundJwtOf(
    {
      jwt: { issuer: as.issuer, resource: as.resource, ...settings },
      outputTransport: 'streamableHttp',
      streamableHttpPath: '/mcp',
    },
    '24.0.0',
  )
  const { jwt } = resolved as { jwt: InboundJwt }
  const lines: string[] = []
  const record = (...args: unknown[]) => lines.push(args.join(' '))
  const at = { now: Date.now() }
  const verifier = new JwtVerifier(
    jwt,
    { info: record, error: record },
    () => at.now,
  )
  return { as, verifier, jwt, lines, at }
}

const bearer = (token: string) => `Bearer ${token}`

// The verdict's refusal, or a failure naming what passed.
const refusal = async (setup: Setup, authorization: string | undefined) => {
  const verdict = await setup.verifier.verify(authorization)
  assert.ok('refusal' in verdict, `passed: ${JSON.stringify(verdict)}`)
  return verdict.refusal
}

const invalid = (reason: string) => ({
  status: 401,
  error: 'invalid_token',
  reason,
})

// The requests the verifier made of the authorization server.
const fetched = (as: OAuthServer) => as.requests.map((request) => request.path)

const b64 = (value: object) =>
  Buffer.from(JSON.stringify(value)).toString('base64url')

test('a valid token passes, as its user, with its scopes and client', async (t) => {
  const setup = await setUp(t)
  const token = await setup.as.mint({ scope: 'read write', sub: 'alice' })
  const verdict = await setup.verifier.verify(bearer(token))
  assert.ok('auth' in verdict)
  const { principal, scopes, clientId } = verdict.auth
  // The id: the issuer and subject, hashed, each after a NUL.
  const id = `user:${createHash('sha256')
    .update(`sg-principal-v1\0${setup.as.issuer}\0alice`)
    .digest('hex')}`
  assert.deepEqual(
    { ...principal, claims: undefined },
    {
      id,
      type: 'user',
      issuer: setup.as.issuer,
      subject: 'alice',
      claims: undefined,
    },
  )
  assert.equal(principal.claims?.sub, 'alice')
  assert.equal(principal.claims?.aud, setup.as.resource)
  assert.deepEqual(scopes, ['read', 'write'])
  assert.equal(clientId, 'client-1')
  // The issuer's metadata, then its keys: once, for every token after.
  assert.deepEqual(fetched(setup.as), [
    '/.well-known/oauth-authorization-server',
    '/jwks',
  ])
  for (let i = 0; i < 3; i++)
    assert.ok('auth' in (await setup.verifier.verify(bearer(token))))
  assert.equal(setup.as.jwksFetches, 1)
  assert.deepEqual(setup.lines, [])
})

test('the same user has the same id from any token; another user, or issuer, another', async (t) => {
  const setup = await setUp(t)
  const idOf = async (changes: Record<string, unknown>) => {
    const verdict = await setup.verifier.verify(
      bearer(await setup.as.mint(changes)),
    )
    assert.ok('auth' in verdict)
    return verdict.auth.principal.id
  }
  const alice = await idOf({ sub: 'alice', scope: 'read' })
  assert.equal(await idOf({ sub: 'alice', scope: 'write', jti: 'x' }), alice)
  assert.notEqual(await idOf({ sub: 'bob' }), alice)
  assert.match(alice, /^user:[0-9a-f]{64}$/)
})

test('no token is answered with the challenge alone; another scheme is no token', async (t) => {
  const setup = await setUp(t)
  const none = { status: 401, reason: 'no access token was sent' }
  for (const header of [
    undefined,
    '',
    'Bearer',
    'Bearer   ',
    'Basic dXNlcjpwYXNz',
    'DPoP abc.def.ghi',
    'Token x',
    'Bearerx abc',
  ])
    assert.deepEqual(await refusal(setup, header), none, String(header))
  // Nothing was fetched for any of them.
  assert.deepEqual(fetched(setup.as), [])
})

test('the scheme is any case, and the token is what follows the spaces', () => {
  assert.equal(bearerOf('Bearer a.b.c'), 'a.b.c')
  assert.equal(bearerOf('bearer a.b.c'), 'a.b.c')
  assert.equal(bearerOf('BEARER \t a.b.c  '), 'a.b.c')
  assert.equal(bearerOf(' Bearer a.b.c'), undefined)
  assert.equal(bearerOf('Bearer'), undefined)
  assert.equal(bearerOf(undefined), undefined)
})

test('what is plainly no token for it is refused before any key is fetched', async (t) => {
  const setup = await setUp(t)
  const valid = await setup.as.mint()
  const [header, payload, signature] = valid.split('.')
  const cases: [string, string][] = [
    // An opaque token, as many issuers give: no fetch for it (J9).
    ['at-0123456789abcdef', 'the token is not a signed JWT'],
    // Too long, however well-formed (J11).
    [`${header}.${payload}.${'A'.repeat(MAX_TOKEN)}`, 'the token is too long'],
    // Unsigned: `alg: none` has an empty signature.
    [
      `${b64({ alg: 'none', typ: 'JWT' })}.${payload}.`,
      'the token is not a signed JWT',
    ],
    // `none`, with a signature anyway.
    [
      `${b64({ alg: 'none' })}.${payload}.${signature}`,
      'the token is signed with an algorithm not accepted',
    ],
    [`${header}.${payload}`, 'the token is not a signed JWT'],
    [`${header}.${payload}.${signature}.x`, 'the token is not a signed JWT'],
    [`${header}.${payload}.${signature}=`, 'the token is not a signed JWT'],
    // Parts that are not JSON.
    [
      `${b64({ alg: 'ES256' }).slice(2)}.${payload}.${signature}`,
      'the token is not a signed JWT',
    ],
    [`${header}.e30x.${signature}`, 'the token is not a signed JWT'],
    // A header with no alg, or not a string.
    [
      `${b64({ kid: 'a' })}.${payload}.${signature}`,
      'the token is signed with an algorithm not accepted',
    ],
    [
      `${b64({ alg: 1 })}.${payload}.${signature}`,
      'the token is signed with an algorithm not accepted',
    ],
  ]
  for (const [token, reason] of cases)
    assert.deepEqual(
      await refusal(setup, bearer(token)),
      invalid(reason),
      reason,
    )
  // At the limit, a token is looked at.
  const longest = `${header}.${payload}.${'A'.repeat(MAX_TOKEN - header.length - payload.length - 2)}`
  assert.equal(longest.length, MAX_TOKEN)
  assert.notEqual(
    (await refusal(setup, bearer(longest))).reason,
    'the token is too long',
  )
  assert.equal(setup.as.jwksFetches, 1)
})

test('HS256 signed with the issuer’s public key (algorithm confusion) is refused unfetched', async (t) => {
  const setup = await setUp(t)
  const [key] = setup.as.keys
  const now = Math.floor(Date.now() / 1000)
  for (const secret of [
    new TextEncoder().encode(JSON.stringify(key.publicJwk)),
    new TextEncoder().encode(key.publicJwk.x!),
  ]) {
    const token = await new SignJWT({
      iss: setup.as.issuer,
      sub: 'mallory',
      aud: setup.as.resource,
      exp: now + 600,
    })
      .setProtectedHeader({ alg: 'HS256', kid: key.kid })
      .sign(secret)
    assert.deepEqual(
      await refusal(setup, bearer(token)),
      invalid('the token is signed with an algorithm not accepted'),
    )
  }
  assert.deepEqual(fetched(setup.as), [])
})

test('only the configured algorithms: ES256 refused where only RS256 is', async (t) => {
  const setup = await setUp(t, { algorithms: ['RS256'] })
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint())),
    invalid('the token is signed with an algorithm not accepted'),
  )
  assert.deepEqual(fetched(setup.as), [])
})

test('the issuer must be configured; a trailing slash aside', async (t) => {
  const setup = await setUp(t)
  for (const iss of [
    'https://evil.example',
    `${setup.as.issuer}/x`,
    7,
    undefined,
  ])
    assert.deepEqual(
      await refusal(setup, bearer(await setup.as.mint({ iss }))),
      invalid('the token is from an issuer not accepted'),
      String(iss),
    )
  assert.deepEqual(fetched(setup.as), [])
  const verdict = await setup.verifier.verify(
    bearer(await setup.as.mint({ iss: `${setup.as.issuer}/` })),
  )
  assert.ok('auth' in verdict)
  // The principal's issuer is the token's own.
  assert.equal(verdict.auth.principal.issuer, `${setup.as.issuer}/`)
})

test('the token must be for this server: aud missing, wrong, or not a string', async (t) => {
  const setup = await setUp(t)
  for (const aud of [
    undefined,
    'https://other.example/mcp',
    `${setup.as.resource}/`,
    [],
    ['https://other.example'],
    7,
    [7],
  ])
    assert.deepEqual(
      await refusal(setup, bearer(await setup.as.mint({ aud }))),
      invalid('the token is not for this server'),
      JSON.stringify(aud),
    )
  assert.deepEqual(fetched(setup.as), [])
  // One of several is enough.
  assert.ok(
    'auth' in
      (await setup.verifier.verify(
        bearer(
          await setup.as.mint({
            aud: ['https://other.example', setup.as.resource],
          }),
        ),
      )),
  )
})

test('a configured audience replaces the resource', async (t) => {
  const setup = await setUp(t, { audience: ['api://gw', 'https://gw.example'] })
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint())),
    invalid('the token is not for this server'),
  )
  assert.ok(
    'auth' in
      (await setup.verifier.verify(
        bearer(await setup.as.mint({ aud: 'api://gw' })),
      )),
  )
})

test('times: expired, not yet valid, issued in the future, each within the skew', async (t) => {
  const setup = await setUp(t)
  const now = Math.floor(setup.at.now / 1000)
  const skew = setup.jwt.clockSkew / 1000
  const passes = async (claims: Record<string, unknown>) =>
    'auth' in (await setup.verifier.verify(bearer(await setup.as.mint(claims))))
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint({ exp: now - skew - 1 }))),
    invalid('the token has expired'),
  )
  assert.ok(await passes({ exp: now - skew + 1 }))
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint({ nbf: now + skew + 2 }))),
    invalid('the token is not valid yet'),
  )
  assert.ok(await passes({ nbf: now + skew - 1 }))
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint({ iat: now + skew + 2 }))),
    invalid('the token was issued in the future'),
  )
  assert.ok(await passes({ iat: now + skew - 1 }))
  assert.ok(await passes({ iat: undefined }))
  // Not a number.
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint({ exp: 'soon' }))),
    invalid('the token\'s "exp" claim is not valid'),
  )
  // The clock is the verifier's: an hour on, the same token has expired.
  const token = await setup.as.mint()
  setup.at.now += 3600000 + setup.jwt.clockSkew + 1000
  assert.deepEqual(
    await refusal(setup, bearer(token)),
    invalid('the token has expired'),
  )
})

test('no skew: a second past its expiry, a token has expired', async (t) => {
  const setup = await setUp(t, { clockSkew: 0 })
  const now = Math.floor(setup.at.now / 1000)
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint({ exp: now - 1 }))),
    invalid('the token has expired'),
  )
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint({ iat: now + 2 }))),
    invalid('the token was issued in the future'),
  )
})

test('exp and a non-empty sub are required', async (t) => {
  const setup = await setUp(t)
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint({ exp: undefined }))),
    invalid('the token has no expiry'),
  )
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint({ sub: undefined }))),
    invalid('the token has no "sub" claim'),
  )
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint({ sub: '' }))),
    invalid('the token names no subject'),
  )
  assert.deepEqual(
    await refusal(setup, bearer(await setup.as.mint({ sub: 7 }))),
    invalid('the token names no subject'),
  )
})

test('a token signed by a key other than the one it names does not verify', async (t) => {
  const setup = await setUp(t)
  const other = await signingKey()
  const token = await setup.as.sign(
    {
      iss: setup.as.issuer,
      sub: 'mallory',
      aud: setup.as.resource,
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    { key: other, kid: setup.as.keys[0].kid },
  )
  assert.deepEqual(
    await refusal(setup, bearer(token)),
    invalid('the token signature does not verify'),
  )
  // A changed payload under a good signature, the same.
  const [h, , s] = (await setup.as.mint()).split('.')
  const forged = `${h}.${b64({
    iss: setup.as.issuer,
    sub: 'admin',
    aud: setup.as.resource,
    exp: Math.floor(Date.now() / 1000) + 600,
  })}.${s}`
  assert.deepEqual(
    await refusal(setup, bearer(forged)),
    invalid('the token signature does not verify'),
  )
})

test('a key not published: fetched for once, then not again until the cooldown', async (t) => {
  const setup = await setUp(t)
  assert.ok(
    'auth' in (await setup.verifier.verify(bearer(await setup.as.mint()))),
  )
  assert.equal(setup.as.jwksFetches, 1)
  const stranger = await signingKey()
  const claims = {
    iss: setup.as.issuer,
    sub: 'mallory',
    aud: setup.as.resource,
    exp: Math.floor(Date.now() / 1000) + 3600,
  }
  const unknown = await setup.as.sign(claims, { key: stranger })
  // An unknown kid is a reason to look again, but not sooner than the
  // cooldown since the last fetch: the first fetch was just now.
  assert.deepEqual(
    await refusal(setup, bearer(unknown)),
    invalid('the token is signed with a key the issuer does not publish'),
  )
  assert.equal(setup.as.jwksFetches, 1)
  setup.at.now += KEYS_COOLDOWN
  assert.deepEqual(
    await refusal(setup, bearer(unknown)),
    invalid('the token is signed with a key the issuer does not publish'),
  )
  assert.equal(setup.as.jwksFetches, 2)
  // However many ask: one fetch per cooldown.
  for (let i = 0; i < 5; i++) await refusal(setup, bearer(unknown))
  setup.at.now += KEYS_COOLDOWN - 1
  await refusal(setup, bearer(unknown))
  assert.equal(setup.as.jwksFetches, 2)
  // A token with no kid is checked against every key that fits.
  const noKid = await new SignJWT(claims)
    .setProtectedHeader({ alg: 'ES256' })
    .sign(setup.as.keys[0].privateKey)
  assert.ok('auth' in (await setup.verifier.verify(bearer(noKid))))
})

test('the issuer rotates its keys: a new kid is fetched for, and the old key stops working', async (t) => {
  const setup = await setUp(t)
  const old = await setup.as.mint()
  assert.ok('auth' in (await setup.verifier.verify(bearer(old))))
  setup.at.now += KEYS_COOLDOWN
  await setup.as.rotateKeys()
  const fresh = await setup.as.mint()
  // Still has the old key: the old token checks out until the keys are
  // fetched again.
  assert.ok('auth' in (await setup.verifier.verify(bearer(old))))
  assert.ok('auth' in (await setup.verifier.verify(bearer(fresh))))
  assert.equal(setup.as.jwksFetches, 2)
  assert.deepEqual(
    await refusal(setup, bearer(old)),
    invalid('the token is signed with a key the issuer does not publish'),
  )
  // Keeping the old one beside the new, both work.
  setup.at.now += KEYS_COOLDOWN
  await setup.as.rotateKeys(true)
  assert.ok(
    'auth' in (await setup.verifier.verify(bearer(await setup.as.mint()))),
  )
  assert.ok('auth' in (await setup.verifier.verify(bearer(fresh))))
})

test('keys are fetched again when older than their age, single-flight', async (t) => {
  const setup = await setUp(t)
  const token = await setup.as.mint({
    exp: Math.floor(Date.now() / 1000) + 86400,
  })
  const all = await Promise.all(
    Array.from({ length: 5 }, () => setup.verifier.verify(bearer(token))),
  )
  assert.ok(all.every((verdict) => 'auth' in verdict))
  assert.equal(setup.as.jwksFetches, 1)
  setup.at.now += KEYS_MAX_AGE - 1
  await setup.verifier.verify(bearer(token))
  assert.equal(setup.as.jwksFetches, 1)
  setup.at.now += 1
  await Promise.all(
    Array.from({ length: 5 }, () => setup.verifier.verify(bearer(token))),
  )
  assert.equal(setup.as.jwksFetches, 2)
})

test('keys that can’t be had: 503 with Retry-After, said once, never let in; retried after a while', async (t) => {
  const setup = await setUp(t, {}, { jwksFailures: [{}, {}, {}] })
  const token = await setup.as.mint()
  const down = {
    status: 503,
    reason: "the issuer's keys can't be had: it answered 500 without a key set",
    retryAfter: RETRY_AFTER,
  }
  assert.deepEqual(await refusal(setup, bearer(token)), down)
  assert.deepEqual(await refusal(setup, bearer(token)), down)
  assert.equal(setup.as.jwksFetches, 1)
  setup.at.now += KEYS_RETRY
  assert.deepEqual(await refusal(setup, bearer(token)), down)
  assert.equal(setup.as.jwksFetches, 2)
  // Said once, with where, and nothing of the token.
  assert.deepEqual(setup.lines, [
    `Could not fetch the keys to check access tokens with from ${setup.as.issuer}/jwks: it answered 500 without a key set`,
  ])
  setup.at.now += KEYS_RETRY
  // A body that is no key set is as bad, and, being another failure, said.
  setup.as.options.jwksFailures = [{ status: 200 }]
  assert.equal((await refusal(setup, bearer(token))).status, 503)
  assert.match(setup.lines[1], /: it answered 200 without a key set$/)
  setup.at.now += KEYS_RETRY
  assert.ok('auth' in (await setup.verifier.verify(bearer(token))))
  // Once it works, the same failure as before is said again.
  setup.at.now += KEYS_MAX_AGE
  setup.as.options.jwksFailures = [{ status: 200 }]
  assert.ok('auth' in (await setup.verifier.verify(bearer(token))))
  assert.equal(setup.lines.length, 3)
})

test('keys past their age are used while the issuer can’t be reached, for a day', async (t) => {
  const setup = await setUp(t)
  const token = await setup.as.mint({
    exp: Math.floor(Date.now() / 1000) + 3 * 86400,
  })
  const start = setup.at.now
  assert.ok('auth' in (await setup.verifier.verify(bearer(token))))
  setup.as.options.jwksFailures = Array.from({ length: 50 }, () => ({}))
  setup.at.now = start + KEYS_MAX_AGE
  assert.ok('auth' in (await setup.verifier.verify(bearer(token))))
  assert.equal(setup.as.jwksFetches, 2)
  setup.at.now = start + KEYS_STALE - 1
  assert.ok('auth' in (await setup.verifier.verify(bearer(token))))
  setup.at.now = start + KEYS_STALE
  assert.equal((await refusal(setup, bearer(token))).status, 503)
  // A key not seen yet, while fetching fails, is 503 too: it may be good.
  setup.at.now = start
  const stranger = await setup.as.sign(
    {
      iss: setup.as.issuer,
      sub: 'a',
      aud: setup.as.resource,
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    { key: await signingKey() },
  )
  setup.at.now = start + KEYS_STALE - 1
  assert.deepEqual(await refusal(setup, bearer(stranger)), {
    status: 503,
    reason:
      "the token is signed with a key not yet seen, and the issuer's keys can't be had: it answered 500 without a key set",
    retryAfter: RETRY_AFTER,
  })
})

test('an issuer whose metadata names no keys, or that has none: 503, said once', async (t) => {
  const setup = await setUp(
    t,
    {},
    { metadataChange: (m) => ({ ...m, jwks_uri: undefined }) },
  )
  const token = await setup.as.mint()
  const refused = await refusal(setup, bearer(token))
  assert.equal(refused.status, 503)
  assert.match(
    refused.reason,
    /the issuer's keys can't be had: the metadata of http:\/\/127\.0\.0\.1:\d+ names no jwks_uri; set "jwksUrl" in "jwt"/,
  )
  await refusal(setup, bearer(token))
  assert.equal(setup.lines.length, 1)
  assert.match(
    setup.lines[0],
    /^Could not find the keys of http:\/\/127\.0\.0\.1:\d+ to check access tokens with: the metadata/,
  )
  // Looked for again only after a while.
  const asked = setup.as.requests.length
  await refusal(setup, bearer(token))
  assert.equal(setup.as.requests.length, asked)
  setup.at.now += KEYS_RETRY
  await refusal(setup, bearer(token))
  assert.ok(setup.as.requests.length > asked)

  const bare = await setUp(t, {}, { metadata: 'none' })
  const none = await refusal(bare, bearer(await bare.as.mint()))
  assert.equal(none.status, 503)
  assert.match(
    none.reason,
    /publishes no metadata to find its keys by; set "jwksUrl" in "jwt"/,
  )
})

test('a configured jwksUrl is used as it is, with no metadata asked for', async (t) => {
  let setup!: Setup
  setup = await setUp(t, {}, { metadata: 'none' })
  const direct = new JwtVerifier(
    { ...setup.jwt, jwksUrl: `${setup.as.issuer}/jwks` },
    { info() {}, error() {} },
    () => setup.at.now,
  )
  assert.ok('auth' in (await direct.verify(bearer(await setup.as.mint()))))
  assert.deepEqual(fetched(setup.as), ['/jwks'])
})

test('several issuers: each token checked with its own issuer’s keys', async (t) => {
  const a = await startOAuthServer({ jwt: {} })
  const b = await startOAuthServer({ jwt: {}, issuerPath: '/tenant' })
  t.after(() => Promise.all([a.close(), b.close()]))
  const resource = 'https://gw.example/mcp'
  const { jwt } = inboundJwtOf(
    {
      jwt: { issuer: [a.issuer, b.issuer], resource },
      outputTransport: 'streamableHttp',
      streamableHttpPath: '/mcp',
    },
    '24.0.0',
  ) as { jwt: InboundJwt }
  const verifier = new JwtVerifier(jwt, { info() {}, error() {} })
  const fromA = await verifier.verify(bearer(await a.mint({ aud: resource })))
  const fromB = await verifier.verify(bearer(await b.mint({ aud: resource })))
  assert.ok('auth' in fromA && 'auth' in fromB)
  assert.equal(fromB.auth.principal.issuer, b.issuer)
  // B's token claiming to be A's: A's keys don't verify it.
  const forged = await b.sign({
    iss: a.issuer,
    sub: 'x',
    aud: resource,
    exp: Math.floor(Date.now() / 1000) + 600,
  })
  const verdict = await verifier.verify(bearer(forged))
  assert.ok('refusal' in verdict)
  assert.equal(verdict.refusal.status, 401)
  assert.equal(b.requests.filter((r) => r.path.endsWith('/jwks')).length, 1)
})

test('required scopes: every one, from scope or scp; else 403 insufficient_scope', async (t) => {
  const setup = await setUp(t, { requiredScopes: 'read write' })
  const passes = async (changes: Record<string, unknown>) => {
    const verdict = await setup.verifier.verify(
      bearer(await setup.as.mint(changes)),
    )
    return 'auth' in verdict ? verdict.auth.scopes : verdict.refusal
  }
  assert.deepEqual(await passes({ scope: 'write read admin' }), [
    'write',
    'read',
    'admin',
  ])
  assert.deepEqual(await passes({ scope: undefined, scp: 'read  write' }), [
    'read',
    'write',
  ])
  assert.deepEqual(
    await passes({ scope: undefined, scp: ['read', 'write', 7] }),
    ['read', 'write'],
  )
  // `scope` wins when both are there.
  assert.deepEqual(await passes({ scope: 'read', scp: 'read write' }), {
    status: 403,
    error: 'insufficient_scope',
    reason: 'the token lacks the scope write',
  })
  assert.deepEqual(await passes({ scope: undefined }), {
    status: 403,
    error: 'insufficient_scope',
    reason: 'the token lacks the scope read write',
  })
  assert.deepEqual(await passes({ scope: 7, scp: 8 }), {
    status: 403,
    error: 'insufficient_scope',
    reason: 'the token lacks the scope read write',
  })
})

test('the client: client_id, else azp, else none', async (t) => {
  const setup = await setUp(t)
  const clientOf = async (changes: Record<string, unknown>) => {
    const verdict = await setup.verifier.verify(
      bearer(await setup.as.mint(changes)),
    )
    assert.ok('auth' in verdict)
    return verdict.auth.clientId
  }
  assert.equal(await clientOf({ client_id: 'c', azp: 'z' }), 'c')
  assert.equal(await clientOf({ client_id: undefined, azp: 'z' }), 'z')
  assert.equal(await clientOf({ client_id: undefined }), undefined)
  assert.equal(await clientOf({ client_id: 7, azp: 'z' }), 'z')
})

test('no refusal says anything of the token itself', async (t) => {
  const setup = await setUp(t, { requiredScopes: 'admin' })
  const secret = 'SECRET-subject-and-scope'
  for (const changes of [
    { sub: secret },
    { sub: secret, aud: secret },
    { sub: secret, iss: secret },
    { sub: secret, exp: 1 },
    { sub: secret, scope: secret },
  ]) {
    const verdict = await setup.verifier.verify(
      bearer(await setup.as.mint(changes)),
    )
    assert.ok('refusal' in verdict)
    assert.doesNotMatch(JSON.stringify(verdict), /SECRET/)
  }
  assert.doesNotMatch(setup.lines.join('\n'), /SECRET/)
})

test('a fetch still under way is waited for, not started again, however late the next ask', async (t) => {
  const setup = await setUp(t)
  const token = await setup.as.mint()
  // Both look up the keys before the first fetch answers; the second's
  // clock is past the retry gap.
  const first = setup.verifier.verify(bearer(token))
  setup.at.now += KEYS_RETRY
  const second = setup.verifier.verify(bearer(token))
  assert.ok('auth' in (await first) && 'auth' in (await second))
  assert.equal(setup.as.jwksFetches, 1)
})

test('a key set that is not one: null, or keys not a list', async (t) => {
  for (const body of [null, { keys: {} }, 'keys']) {
    const setup = await setUp(t, {}, { jwksFailures: [{ status: 200, body }] })
    assert.deepEqual(await refusal(setup, bearer(await setup.as.mint())), {
      status: 503,
      reason:
        "the issuer's keys can't be had: it answered 200 without a key set",
      retryAfter: RETRY_AFTER,
    })
  }
})

test('what jose refuses for a reason of its own is said plainly', async (t) => {
  const setup = await setUp(t)
  const [key] = setup.as.keys
  // A critical header extension no one here understands (RFC 7515 §4.1.11),
  // signed by hand: jose won't sign one it doesn't know either.
  const input = `${b64({ alg: 'ES256', kid: key.kid, crit: ['x-sg'], 'x-sg': 1 })}.${b64(
    {
      iss: setup.as.issuer,
      sub: 'a',
      aud: setup.as.resource,
      exp: Math.floor(Date.now() / 1000) + 600,
    },
  )}`
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key.privateKey,
    new TextEncoder().encode(input),
  )
  const token = `${input}.${Buffer.from(signature).toString('base64url')}`
  assert.deepEqual(
    await refusal(setup, bearer(token)),
    invalid('the token is not valid'),
  )
})
