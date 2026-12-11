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
import {
  inboundJwtOf,
  type InboundJwt,
  type TokenVerdict,
} from '../src/lib/inboundAuth.js'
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

// A gate the test opens: an answer held on it waits until then.
const gate = () => {
  let open!: () => void
  const shut = new Promise<void>((resolve) => (open = resolve))
  return { shut, open }
}

// Waits for what happens in the background, polling with a bound generous
// enough for the slowest runner: a test fails by it only if it never does.
const eventually = async (ready: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 2000 && !(await ready()); i++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(await ready(), 'never happened')
}

// How many requests for `path` the server has had: counted as they come,
// before any held answer.
const asked = (as: OAuthServer, path: string) =>
  as.requests.filter((request) => request.path.endsWith(path)).length

// A verdict, or a failure if it waits on what the test holds, which is
// never let go while this waits.
const promptly = (verdict: Promise<TokenVerdict>) => {
  let timer!: ReturnType<typeof setTimeout>
  return Promise.race([
    verdict.finally(() => clearTimeout(timer)),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('waited on the held fetch')),
        20000,
      )
    }),
  ])
}

// A token signed by a key the issuer has never published.
const fromStranger = async (as: OAuthServer) =>
  as.sign(
    {
      iss: as.issuer,
      sub: 'mallory',
      aud: as.resource,
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    { key: await signingKey() },
  )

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
  // Taken until its expiry, the skew past: when a connection it opened ends.
  assert.equal(
    verdict.expires,
    (principal.claims!.exp as number) * 1000 + setup.jwt.clockSkew,
  )
  assert.ok(setup.jwt.clockSkew > 0)
  // The issuer's metadata, then its keys: once, for every token after.
  assert.deepEqual(fetched(setup.as), [
    '/.well-known/oauth-authorization-server',
    '/jwks',
  ])
  for (let i = 0; i < 3; i++)
    assert.ok('auth' in (await setup.verifier.verify(bearer(token))))
  assert.equal(setup.as.jwksFetches, 1)
  assert.deepEqual(setup.lines, [])
  // A token that names no scopes has none.
  const unscoped = await setup.verifier.verify(
    bearer(await setup.as.mint({ scope: undefined })),
  )
  assert.ok('auth' in unscoped)
  assert.deepEqual(unscoped.auth.scopes, [])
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

test('with "principalClaim", the claim it names is who the user is; a token without it is refused', async (t) => {
  // Okta: an access token's `sub` is the login name, `uid` the user's id.
  const setup = await setUp(t, {
    principalClaim: { accessToken: 'uid', idToken: 'sub' },
  })
  const verdict = await setup.verifier.verify(
    bearer(await setup.as.mint({ sub: 'alice@example.com', uid: '00u-alice' })),
  )
  assert.ok('auth' in verdict)
  assert.equal(verdict.auth.principal.subject, '00u-alice')
  assert.equal(
    verdict.auth.principal.id,
    `user:${createHash('sha256')
      .update(['sg-principal-v1', setup.as.issuer, '00u-alice'].join('\0'))
      .digest('hex')}`,
  )
  // A login name reused by someone else later is not their id.
  const reused = await setup.verifier.verify(
    bearer(await setup.as.mint({ sub: 'alice@example.com', uid: '00u-other' })),
  )
  assert.ok('auth' in reused)
  assert.notEqual(reused.auth.principal.id, verdict.auth.principal.id)
  for (const uid of [undefined, '', 7])
    assert.deepEqual(
      await refusal(setup, bearer(await setup.as.mint({ uid }))),
      invalid(
        'the token names no uid, the claim "principalClaim" names users by',
      ),
    )
  // One name for both: Entra's `oid`.
  const entra = await setUp(t, { principalClaim: 'oid' })
  const named = await entra.verifier.verify(
    bearer(await entra.as.mint({ sub: 'pairwise', oid: 'alice-oid' })),
  )
  assert.ok('auth' in named)
  assert.equal(named.auth.principal.subject, 'alice-oid')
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
    // More before a signed JWT: base64 of spaces, and a space, which a
    // decoder skips, so the header still reads as JSON.
    [`ICAg ${header}.${payload}.${signature}`, 'the token is not a signed JWT'],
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

test('the id is made from the configured issuer: either spelling, configured or sent, is one user', async (t) => {
  const setup = await setUp(t)
  assert.doesNotMatch(setup.as.issuer, /\/$/)
  const id = `user:${createHash('sha256')
    .update(`sg-principal-v1\0${setup.as.issuer}\0alice`)
    .digest('hex')}`
  // Configured with and without the trailing slash, sent with and without.
  const slashed = new JwtVerifier(
    {
      ...setup.jwt,
      issuers: [`${setup.as.issuer}/`],
      jwksUrl: `${setup.as.issuer}/jwks`,
    },
    { info() {}, error() {} },
    () => setup.at.now,
  )
  for (const verifier of [setup.verifier, slashed])
    for (const iss of [setup.as.issuer, `${setup.as.issuer}/`]) {
      const verdict = await verifier.verify(
        bearer(await setup.as.mint({ iss, sub: 'alice' })),
      )
      assert.ok('auth' in verdict, iss)
      assert.equal(verdict.auth.principal.id, id, iss)
      // The principal's issuer is still the token's own.
      assert.equal(verdict.auth.principal.issuer, iss)
    }
})

test('an ID token is refused, said outright or by what only it carries', async (t) => {
  const setup = await setUp(t)
  const key = setup.as.keys.at(-1)!
  // Signed with the issuer's own key, with the header given whole: Okta's
  // and Cognito's tokens have no `typ`.
  const signed = async (
    header: Record<string, unknown>,
    changes: Record<string, unknown>,
  ) => {
    const now = Math.floor(Date.now() / 1000)
    return new SignJWT({
      iss: setup.as.issuer,
      sub: 'alice',
      aud: setup.as.resource,
      iat: now,
      exp: now + 3600,
      ...changes,
    })
      .setProtectedHeader({ alg: 'ES256', kid: key.kid, ...header })
      .sign(key.privateKey)
  }
  const verdict = async (
    header: Record<string, unknown>,
    changes: Record<string, unknown> = {},
  ) => setup.verifier.verify(bearer(await signed(header, changes)))
  const idToken = async (
    header: Record<string, unknown>,
    changes: Record<string, unknown> = {},
  ) =>
    assert.deepEqual(
      await verdict(header, changes),
      { refusal: invalid('the token is an ID token, not an access token') },
      JSON.stringify({ header, changes }),
    )
  const accessToken = async (
    header: Record<string, unknown>,
    changes: Record<string, unknown> = {},
  ) =>
    assert.ok(
      'auth' in (await verdict(header, changes)),
      JSON.stringify({ header, changes }),
    )
  // Said outright, whatever else it says: the header's type, in any case,
  // "application/" or not; Keycloak's typ claim; Cognito's token_use.
  await idToken({ typ: 'id_token+jwt' })
  await idToken({ typ: 'application/ID_TOKEN+JWT' })
  await idToken({ typ: 'JWT' }, { typ: 'ID' })
  await idToken({ typ: 'JWT' }, { typ: 'id', nonce: 'n' })
  // A typ claim that is no string says nothing: the nonce decides.
  await idToken({ typ: 'JWT' }, { typ: ['Bearer'], nonce: 'n' })
  await idToken({}, { token_use: 'id' })
  await idToken({ typ: 'at+jwt' }, { typ: 'ID' })
  await idToken({ typ: 'at+jwt' }, { token_use: 'id' })
  await idToken({}, { typ: 'Bearer', token_use: 'id' })
  // What only an ID token carries, on a token that does not say it is an
  // access token (Entra's and Auth0's header JWT; Okta's none).
  for (const claim of ['nonce', 'at_hash', 'c_hash', 's_hash']) {
    await idToken({ typ: 'JWT' }, { [claim]: 'x' })
    await idToken({}, { [claim]: 'x' })
  }
  // Keycloak's access tokens may carry the nonce: each way a token says it
  // is an access token is taken at its word.
  await accessToken({ typ: 'JWT' }, { typ: 'Bearer', nonce: 'n' })
  // Keycloak's claim in any case, and DPoP for a token bound to a key.
  await accessToken({ typ: 'JWT' }, { typ: 'bearer', nonce: 'n' })
  await accessToken({ typ: 'JWT' }, { typ: 'DPoP', nonce: 'n' })
  await accessToken({ typ: 'JWT' }, { typ: 'dpop', at_hash: 'h' })
  await accessToken({ typ: 'application/at+jwt' }, { nonce: 'n' })
  // "application/" only where the type begins.
  await idToken({ typ: 'aapplication/t+jwt' }, { nonce: 'n' })
  await accessToken({}, { token_use: 'access', nonce: 'n' })
  // Real providers' access tokens, as each documents them. Entra v2: header
  // JWT, and `aud` the API's client id, as an ID token's is.
  const guid = '00000000-0000-0000-0000-000000000001'
  const entra = new JwtVerifier(
    { ...setup.jwt, audiences: [guid] },
    { info() {}, error() {} },
    () => setup.at.now,
  )
  const v2 = await signed(
    { typ: 'JWT' },
    { aud: guid, azp: 'client', scp: 'read', ver: '2.0', oid: 'o' },
  )
  assert.ok('auth' in (await entra.verify(bearer(v2))))
  // Okta: no typ; Cognito: no typ, token_use access; Auth0's RFC 9068
  // profile: at+jwt; Keycloak: typ claim Bearer; a typ that is no string.
  await accessToken({}, { cid: 'c', uid: 'u', scp: ['read'], ver: 1 })
  await accessToken({}, { token_use: 'access', client_id: 'c' })
  await accessToken({ typ: 'at+jwt' }, { client_id: 'c' })
  await accessToken({ typ: 'JWT' }, { typ: 'Bearer', azp: 'c' })
  await accessToken({ typ: 7 })
  // The header's own nonce (Microsoft Graph's) is not looked at.
  await accessToken({ typ: 'JWT', nonce: 'n' })
  // Logged as any refusal is, by inboundAuth: nothing here.
  assert.deepEqual(setup.lines, [])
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
  // Issued exactly as far ahead as the skew allows: taken.
  setup.at.now = now * 1000
  assert.ok(await passes({ iat: now + skew }))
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
  // Its key is known: no reason to fetch the keys again, however long on.
  setup.at.now += KEYS_COOLDOWN
  assert.deepEqual(
    await refusal(setup, bearer(token)),
    invalid('the token signature does not verify'),
  )
  assert.equal(setup.as.jwksFetches, 1)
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
  // The verifier starts a background fetch before verification returns.
  // Count it when issued, even if the request has yet to reach the server.
  const fetches = t.mock.method(globalThis, 'fetch')
  setup.at.now += KEYS_MAX_AGE - 1
  await setup.verifier.verify(bearer(token))
  assert.equal(setup.as.jwksFetches, 1)
  assert.equal(fetches.mock.callCount(), 0)
  setup.at.now += 1
  // Used meanwhile, and fetched again once, in the background.
  const meanwhile = await Promise.all(
    Array.from({ length: 5 }, () => setup.verifier.verify(bearer(token))),
  )
  assert.ok(meanwhile.every((verdict) => 'auth' in verdict))
  await eventually(() => setup.as.jwksFetches === 2)
  await setup.verifier.verify(bearer(token))
  assert.equal(setup.as.jwksFetches, 2)
})

test('a token with a key it has is never held up by a fetch, however slow', async (t) => {
  const held = gate()
  const setup = await setUp(
    t,
    {},
    { hold: (path) => (path.endsWith('/jwks') ? held.shut : undefined) },
  )
  t.after(held.open)
  const good = await setup.as.mint()
  // The first fetch, with no keys yet, is waited for.
  const first = setup.verifier.verify(bearer(good))
  await eventually(() => asked(setup.as, '/jwks') === 1)
  held.open()
  assert.ok('auth' in (await first))
  // Anyone can send a token naming a key not seen: it is fetched for, and
  // only that token waits.
  const slow = gate()
  setup.as.options.hold = (path) =>
    path.endsWith('/jwks') ? slow.shut : undefined
  t.after(slow.open)
  setup.at.now += KEYS_COOLDOWN
  const stranger = setup.verifier.verify(bearer(await fromStranger(setup.as)))
  await eventually(() => asked(setup.as, '/jwks') === 2)
  assert.ok('auth' in (await promptly(setup.verifier.verify(bearer(good)))))
  slow.open()
  assert.deepEqual(
    ((await stranger) as { refusal: unknown }).refusal,
    invalid('the token is signed with a key the issuer does not publish'),
  )
  // Keys past their age, fetched again: used meanwhile, the new ones after.
  const later = gate()
  setup.as.options.hold = (path) =>
    path.endsWith('/jwks') ? later.shut : undefined
  t.after(later.open)
  setup.at.now += KEYS_MAX_AGE
  assert.ok('auth' in (await promptly(setup.verifier.verify(bearer(good)))))
  await eventually(() => asked(setup.as, '/jwks') === 3)
  assert.ok('auth' in (await promptly(setup.verifier.verify(bearer(good)))))
  await setup.as.rotateKeys()
  later.open()
  await eventually(
    async () => 'refusal' in (await setup.verifier.verify(bearer(good))),
  )
  assert.equal(asked(setup.as, '/jwks'), 3)
})

test('the next try is timed from when a fetch failed, not from when it began', async (t) => {
  const status = async (verdict: Promise<TokenVerdict>) => {
    const answered = await verdict
    return 'refusal' in answered ? answered.refusal.status : 200
  }
  const held = gate()
  const setup = await setUp(
    t,
    {},
    {
      jwksFailures: [{}, {}, {}],
      hold: (path) => (path.endsWith('/jwks') ? held.shut : undefined),
    },
  )
  t.after(held.open)
  const token = await setup.as.mint()
  const first = setup.verifier.verify(bearer(token))
  await eventually(() => asked(setup.as, '/jwks') === 1)
  // As long as a fetch that hangs until its timeout takes.
  setup.at.now += 2 * KEYS_RETRY
  held.open()
  assert.equal(await status(first), 503)
  setup.at.now += KEYS_RETRY - 1
  await refusal(setup, bearer(token))
  assert.equal(asked(setup.as, '/jwks'), 1)
  setup.at.now += 1
  await refusal(setup, bearer(token))
  assert.equal(asked(setup.as, '/jwks'), 2)

  // The same for the issuer's metadata.
  const where = '/.well-known/oauth-authorization-server'
  const slow = gate()
  const bare = await setUp(
    t,
    {},
    {
      metadataChange: (m) => ({ ...m, jwks_uri: undefined }),
      hold: (path) => (path === where ? slow.shut : undefined),
    },
  )
  t.after(slow.open)
  const unkeyed = await bare.as.mint()
  const looking = bare.verifier.verify(bearer(unkeyed))
  await eventually(() => asked(bare.as, where) === 1)
  bare.at.now += 2 * KEYS_RETRY
  slow.open()
  assert.equal(await status(looking), 503)
  bare.at.now += KEYS_RETRY - 1
  await refusal(bare, bearer(unkeyed))
  assert.equal(asked(bare.as, where), 1)
  bare.at.now += 1
  await refusal(bare, bearer(unkeyed))
  assert.equal(asked(bare.as, where), 2)
})

test('keys that can’t be had: 503 with Retry-After, said once, never let in; retried after a while', async (t) => {
  const setup = await setUp(t, {}, { jwksFailures: [{}, {}, {}] })
  const token = await setup.as.mint()
  const down = {
    status: 503,
    reason: "the issuer's keys can't be had",
    retryAfter: RETRY_AFTER,
  }
  assert.deepEqual(await refusal(setup, bearer(token)), down)
  assert.deepEqual(await refusal(setup, bearer(token)), down)
  assert.equal(setup.as.jwksFetches, 1)
  setup.at.now += KEYS_RETRY
  assert.deepEqual(await refusal(setup, bearer(token)), down)
  assert.equal(setup.as.jwksFetches, 2)
  // Said once, with where and why, and nothing of the token; the client is
  // told neither.
  assert.deepEqual(setup.lines, [
    `Could not fetch the keys to check access tokens with from ${setup.as.issuer}/jwks: The JWKS at ${new URL(setup.as.issuer).origin} answered 500: try again later`,
  ])
  setup.at.now += KEYS_RETRY
  // An answer that is not 200 is no key set, whatever its body says.
  setup.as.options.jwksFailures = [{ status: 404, body: { keys: [] } }]
  assert.equal((await refusal(setup, bearer(token))).status, 503)
  assert.match(setup.lines[1], /: it answered 404 without a key set$/)
  setup.at.now += KEYS_RETRY
  // A body that is no key set is as bad, and, being another failure, said.
  setup.as.options.jwksFailures = [{ status: 200 }]
  assert.equal((await refusal(setup, bearer(token))).status, 503)
  assert.match(setup.lines[2], /: it answered 200 without a key set$/)
  setup.at.now += KEYS_RETRY
  assert.ok('auth' in (await setup.verifier.verify(bearer(token))))
  // Once it works, the same failure as before is said again.
  setup.at.now += KEYS_MAX_AGE
  setup.as.options.jwksFailures = [{ status: 200 }]
  assert.ok('auth' in (await setup.verifier.verify(bearer(token))))
  await eventually(() => setup.lines.length === 4)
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
  await eventually(() => setup.lines.length === 1)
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
      "the token is signed with a key not yet seen, and the issuer's keys can't be had",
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
  assert.deepEqual(refused, {
    status: 503,
    reason: "the issuer's keys can't be had",
    retryAfter: RETRY_AFTER,
  })
  await refusal(setup, bearer(token))
  assert.equal(setup.lines.length, 1)
  assert.match(
    setup.lines[0],
    /^Could not find the keys of http:\/\/127\.0\.0\.1:\d+ to check access tokens with: the metadata of http:\/\/127\.0\.0\.1:\d+ names no jwks_uri; set "jwksUrl" in "jwt"$/,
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
  assert.equal(none.reason, "the issuer's keys can't be had")
  assert.match(
    bare.lines[0],
    /publishes no metadata to find its keys by; set "jwksUrl" in "jwt"$/,
  )
})

test('a jwks_uri the gateway may not fetch: 503, and said, as discovery never does', async (t) => {
  for (const [jwks_uri, why] of [
    [
      'http://keys.example.com/jwks',
      'The jwks_uri must use https (http only on this machine): http://keys.example.com/jwks',
    ],
    ['not a url', 'The jwks_uri is not a URL: not a url'],
  ]) {
    const setup = await setUp(
      t,
      {},
      { metadataChange: (m) => ({ ...m, jwks_uri }) },
    )
    assert.deepEqual(await refusal(setup, bearer(await setup.as.mint())), {
      status: 503,
      reason: "the issuer's keys can't be had",
      retryAfter: RETRY_AFTER,
    })
    assert.equal(
      setup.lines[0],
      `Could not find the keys of ${setup.as.issuer} to check access tokens with: ${why}`,
    )
    assert.equal(setup.as.jwksFetches, 0)
  }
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
  // Not named at all, as the hooks see it.
  const none = await setup.verifier.verify(
    bearer(await setup.as.mint({ client_id: undefined })),
  )
  assert.ok('auth' in none && !('clientId' in none.auth))
  assert.equal(await clientOf({ client_id: 7, azp: 'z' }), 'z')
})

test('a service: each issuer’s documented marker; a user otherwise; the same id either way', async (t) => {
  const setup = await setUp(t)
  const principalOf = async (changes: Record<string, unknown>) => {
    const verdict = await setup.verifier.verify(
      bearer(await setup.as.mint({ client_id: undefined, ...changes })),
    )
    assert.ok('auth' in verdict)
    return verdict.auth.principal
  }
  const typeOf = async (changes: Record<string, unknown>) =>
    (await principalOf({ sub: 'bot', ...changes })).type
  // Each marker alone.
  for (const [issuer, marker] of [
    ['RFC 9068', { client_id: 'bot' }],
    ['Okta', { cid: 'bot' }],
    ['Auth0', { gty: 'client-credentials' }],
    ['Auth0, RFC 9068 profile', { sub: 'app1@clients', client_id: 'app1' }],
    ['Entra', { idtyp: 'app' }],
    ['Entra, without idtyp', { oid: 'bot' }],
  ] as const)
    assert.equal(await typeOf(marker), 'service', issuer)
  // A user's token, as each of them issues one: the client it was issued
  // to (`azp`, `client_id`, `cid`), its grant, its object id, all another
  // than its subject.
  for (const [issuer, claims] of [
    ['none', {}],
    ['OpenID Connect', { azp: 'app1' }],
    ['RFC 9068', { client_id: 'app1' }],
    ['Okta', { cid: 'app1', uid: 'bot' }],
    ['Auth0', { gty: 'password', azp: 'app1' }],
    ['Auth0, RFC 9068 profile', { client_id: 'app1', sub: 'auth0|1' }],
    [
      'Auth0, a client named as the user is',
      { client_id: 'auth0', sub: 'auth0@client' },
    ],
    ['Entra', { azp: 'app1', oid: 'object-1', idtyp: 'user' }],
    ['no client, a subject that looks like one', { sub: 'undefined@clients' }],
  ] as const)
    assert.equal(await typeOf(claims), 'user', issuer)
  assert.equal(await typeOf({ azp: 'bot' }), 'user', 'azp is never a marker')
  // Whatever the type, one issuer and subject are one id: a claim that
  // changes never changes who someone is.
  const service = await principalOf({ sub: 'bot', cid: 'bot' })
  const user = await principalOf({ sub: 'bot' })
  assert.deepEqual([service.type, user.type], ['service', 'user'])
  assert.equal(service.id, user.id)
  assert.match(service.id, /^user:[0-9a-f]{64}$/)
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
      reason: "the issuer's keys can't be had",
      retryAfter: RETRY_AFTER,
    })
    assert.match(setup.lines[0], /: it answered 200 without a key set$/)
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
