import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  identityOf,
  identityUrl,
  IdentityError,
  type IdentityRequest,
} from '../src/lib/oidcLogin.js'
import { authServerMetadata } from '../src/lib/oauthDiscovery.js'
import {
  startOAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'

// Proving who someone is at the issuer of the gateway's `jwt`, for the
// connect page: OpenID Connect's code flow, against a real authorization
// server on loopback, and every way its answer can fail to prove it.

const REDIRECT = 'https://gw.example/.supergateway/oidc/callback'
const CHECK = { algorithms: ['ES256'], clockSkew: 60_000, issuer: '' }

// The id a `jwt` server gives the principal of this issuer and subject,
// worked out here as the README says, not by the gateway's code.
const principalOf = (issuer: string, subject: string) =>
  `user:${createHash('sha256').update(`sg-principal-v1\0${issuer}\0${subject}`).digest('hex')}`

const setUp = async (t: TestContext, options: OAuthServerOptions = {}) => {
  const as = await startOAuthServer({
    jwt: { subject: 'alice' },
    metadata: 'oidc',
    clients: { web: '' },
    ...options,
  })
  t.after(() => as.close())
  const server = (await authServerMetadata(as.issuer, new URL(as.issuer)))!
  const request: IdentityRequest = {
    server,
    client: { clientId: 'web' },
    redirectUri: REDIRECT,
    scope: 'openid',
    state: 'state-1',
    nonce: 'nonce-1',
    codeVerifier: 'v'.repeat(43),
  }
  // What the issuer sends the browser back with.
  const answer = async (to = request) => {
    const response = await fetch(identityUrl(to), { redirect: 'manual' })
    const location = new URL(response.headers.get('location')!)
    assert.equal(location.origin + location.pathname, REDIRECT)
    return location.searchParams
  }
  return { as, request, answer }
}

const refused = async (
  promise: Promise<unknown>,
  kind: 'denied' | 'failed',
  message: RegExp,
) => {
  const error = await promise.then(
    () => assert.fail('it was proven'),
    (error: unknown) => error,
  )
  assert.ok(error instanceof IdentityError, String(error))
  assert.equal(error.name, 'IdentityError')
  assert.equal(error.kind, kind)
  assert.match(error.message, message)
  return error
}

test('the sign-in asks for openid, with state, nonce and PKCE (S256)', async (t) => {
  const { request } = await setUp(t)
  const url = new URL(identityUrl(request))
  const q = url.searchParams
  assert.equal(url.pathname, '/authorize')
  assert.equal(q.get('response_type'), 'code')
  assert.equal(q.get('client_id'), 'web')
  assert.equal(q.get('redirect_uri'), REDIRECT)
  assert.equal(q.get('scope'), 'openid')
  assert.equal(q.get('state'), 'state-1')
  assert.equal(q.get('nonce'), 'nonce-1')
  assert.equal(q.get('code_challenge_method'), 'S256')
  assert.equal(
    q.get('code_challenge'),
    createHash('sha256').update('v'.repeat(43)).digest('base64url'),
  )
  // The account signed in already is used, unless asked to choose.
  assert.equal(q.get('prompt'), null)
  assert.equal(
    new URL(identityUrl(request, true)).searchParams.get('prompt'),
    'select_account',
  )
})

test('who signed in is the principal a `jwt` server gives their tokens', async (t) => {
  const { as, request, answer } = await setUp(t)
  assert.deepEqual(
    await identityOf(request, await answer(), { ...CHECK, issuer: as.issuer }),
    {
      principal: principalOf(as.issuer, 'alice'),
    },
  )
  // Someone else, signed in at the same issuer.
  as.signedIn = 'bob'
  assert.deepEqual(
    await identityOf(request, await answer(), { ...CHECK, issuer: as.issuer }),
    {
      principal: principalOf(as.issuer, 'bob'),
    },
  )
  // Made from the issuer as configured, as the access-token check makes
  // it: one trailing slash is no other issuer, nor another user.
  assert.deepEqual(
    await identityOf(request, await answer(), {
      ...CHECK,
      issuer: `${as.issuer}/`,
    }),
    { principal: principalOf(as.issuer, 'bob') },
  )
  // The code was exchanged with the verifier and redirect sent.
  const exchange = as.requests.filter((r) => r.path === '/token').at(-1)!
  const form = new URLSearchParams(exchange.body)
  assert.equal(form.get('code_verifier'), 'v'.repeat(43))
  assert.equal(form.get('redirect_uri'), REDIRECT)
})

test('with "principalClaim", the claim it names is who signed in: Entra’s oid, asked for with profile', async (t) => {
  // Entra: `sub` is pairwise, one for each app; `oid` is the user's.
  const { as, request, answer } = await setUp(t, {
    idTokenChange: (claims) => {
      claims.oid = `${claims.sub}-oid`
      claims.sub = `${claims.sub}-pairwise-for-this-app`
    },
  })
  const entra = { ...request, scope: 'openid profile' }
  assert.equal(
    new URL(identityUrl(entra)).searchParams.get('scope'),
    'openid profile',
  )
  assert.deepEqual(
    await identityOf(entra, await answer(entra), {
      ...CHECK,
      issuer: as.issuer,
      principalClaim: 'oid',
    }),
    { principal: principalOf(as.issuer, 'alice-oid') },
  )
  // Without it, the subject is `sub`, as before.
  assert.deepEqual(
    await identityOf(request, await answer(), { ...CHECK, issuer: as.issuer }),
    {
      principal: principalOf(as.issuer, 'alice-pairwise-for-this-app'),
    },
  )
  // A token that names no such claim, or not as a string, proves nobody.
  for (const missing of [undefined, '', 7]) {
    as.options.idTokenChange = (claims) => {
      claims.oid = missing
    }
    await refused(
      identityOf(request, await answer(), {
        ...CHECK,
        issuer: as.issuer,
        principalClaim: 'oid',
      }),
      'failed',
      /names no oid, the claim "principalClaim" names users by$/,
    )
  }
})

test('a confidential client authenticates the exchange', async (t) => {
  const { as, request, answer } = await setUp(t, {
    clients: { web: 's3cret' },
  })
  const confidential = {
    ...request,
    client: { clientId: 'web', clientSecret: 's3cret' },
  }
  assert.deepEqual(
    await identityOf(confidential, await answer(confidential), {
      ...CHECK,
      issuer: as.issuer,
    }),
    { principal: principalOf(as.issuer, 'alice') },
  )
})

test('turned down is `denied`; any other error is `failed`, said safely', async (t) => {
  const { as, request, answer } = await setUp(t)
  as.options.deny = true
  await refused(
    identityOf(request, await answer(), CHECK),
    'denied',
    /did not sign the user in \(access_denied\)/,
  )
  const error = await refused(
    identityOf(
      request,
      new URLSearchParams({ error: `bad\nline${'x'.repeat(200)}` }),
      CHECK,
    ),
    'failed',
    /did not sign the user in \(bad line/,
  )
  // No line breaks, and only so much of what was sent.
  assert.ok(!error.message.includes('\n'))
  assert.ok(error.message.length < 200)
})

// Control characters (C0, DEL, C1) and invisible formatting (a direction
// override, line and paragraph separators): what the issuer writes could
// otherwise rewrite the log line it is shown in.
const HIDDEN = '\x1b[2J\x7f\u0085\u202e\u2028\u2029\u200b'
const hides = (text: string) => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)

test('the issuer’s error, its description and its iss are logged printable', async (t) => {
  const { request } = await setUp(t)
  const error = await refused(
    identityOf(
      request,
      new URLSearchParams({
        error: `server${HIDDEN}error`,
        error_description: `try${HIDDEN}later`,
      }),
      CHECK,
    ),
    'failed',
    /did not sign the user in \(server \[2J {6}error: try \[2J {6}later\)$/,
  )
  assert.ok(!hides(error.message), JSON.stringify(error.message))
  // Only so much of the description, too.
  const long = await refused(
    identityOf(
      request,
      new URLSearchParams({
        error: 'server_error',
        error_description: 'x'.repeat(500),
      }),
      CHECK,
    ),
    'failed',
    /\(server_error: x{200}\)$/,
  )
  assert.ok(long.message.length < 400)
  const named = await setUp(t, { iss: true })
  const other = await named.answer()
  other.set('iss', `https://evil.example/${HIDDEN}`)
  const mixed = await refused(
    identityOf(named.request, other, CHECK),
    'failed',
    /^The sign-in came back from https:\/\/evil\.example\/ \[2J {6}, not /,
  )
  assert.ok(!hides(mixed.message), JSON.stringify(mixed.message))
  // Only so much of the iss, too.
  const longer = await named.answer()
  longer.set('iss', `https://evil.example/${'x'.repeat(500)}`)
  await refused(
    identityOf(named.request, longer, CHECK),
    'failed',
    /^The sign-in came back from https:\/\/evil\.example\/x{179}, not /,
  )
})

test('an answer from another server, or one unnamed where the issuer names itself, is refused (RFC 9207)', async (t) => {
  const named = await setUp(t, { iss: true })
  const params = await named.answer()
  assert.equal(params.get('iss'), named.as.issuer)
  // As sent, it checks out.
  await identityOf(named.request, params, CHECK)
  const other = await named.answer()
  other.set('iss', 'https://evil.example')
  await refused(
    identityOf(named.request, other, CHECK),
    'failed',
    /came back from https:\/\/evil\.example, not /,
  )
  const unnamed = await named.answer()
  unnamed.delete('iss')
  await refused(
    identityOf(named.request, unnamed, CHECK),
    'failed',
    /came back from an unnamed server/,
  )
  // From a server that does not name itself, no iss is fine.
  const plain = await setUp(t)
  const without = await plain.answer()
  assert.equal(without.get('iss'), null)
  await identityOf(plain.request, without, CHECK)
})

test('no code, or one the issuer will not exchange, is no proof', async (t) => {
  const { request, answer } = await setUp(t)
  await refused(
    identityOf(request, new URLSearchParams({ state: 'state-1' }), CHECK),
    'failed',
    /without a code/,
  )
  const params = await answer()
  await identityOf(request, params, CHECK)
  // A code is used once.
  const again = await refused(
    identityOf(request, params, CHECK),
    'failed',
    /invalid_grant/,
  )
  assert.ok(again.cause instanceof Error)
})

test('an issuer that sends no ID token is not one to prove anyone with', async (t) => {
  // Without keys, the mock is a plain OAuth server.
  const { request, answer } = await setUp(t, { jwt: undefined })
  await refused(
    identityOf(request, await answer(), CHECK),
    'failed',
    /sent no ID token: it may not be an OpenID Connect provider/,
  )
})

test('the issuer’s keys that can’t be had fail it, said why', async (t) => {
  const missing = await setUp(t, {
    metadataChange: (metadata) => {
      delete metadata.jwks_uri
    },
  })
  const unnamed = await refused(
    identityOf(missing.request, await missing.answer(), CHECK),
    'failed',
    /Could not get the keys of .*: its metadata names no jwks_uri/,
  )
  assert.equal(
    (unnamed.cause as Error).message,
    'its metadata names no jwks_uri',
  )
  const failing = await setUp(t, { jwksFailures: [{ status: 500 }] })
  await refused(
    identityOf(failing.request, await failing.answer(), CHECK),
    'failed',
    /The JWKS at http:\/\/127\.0\.0\.1:\d+ answered 500: try again later/,
  )
  const notFound = await setUp(t, {
    jwksFailures: [{ status: 404, body: { keys: [] } }],
  })
  await refused(
    identityOf(notFound.request, await notFound.answer(), CHECK),
    'failed',
    /jwks answered 404 without a key set/,
  )
  for (const body of [{}, null]) {
    const empty = await setUp(t, { jwksFailures: [{ status: 200, body }] })
    await refused(
      identityOf(empty.request, await empty.answer(), CHECK),
      'failed',
      /jwks answered 200 without a key set/,
    )
  }
  // A remote issuer can't point the gateway at this machine.
  const elsewhere = await setUp(t)
  const steered = {
    ...elsewhere.request,
    server: {
      ...elsewhere.request.server,
      issuer: 'https://idp.example',
      jwksUri: `${elsewhere.as.origin}/jwks`,
    },
  }
  await refused(
    identityOf(steered, await elsewhere.answer(), CHECK),
    'failed',
    /The jwks_uri points at this machine/,
  )
})

for (const [name, change, message] of [
  ['for another client', { aud: 'other' }, /does not check out: .*"aud"/],
  ['from another issuer', { iss: 'https://evil.example' }, /"iss"/],
  ['expired', { exp: 1000, iat: 900 }, /"exp"/],
  ['without iat', { iat: undefined }, /"iat"/],
  ['without sub', { sub: undefined }, /"sub"/],
] as const)
  test(`an ID token ${name} does not check out`, async (t) => {
    const { request, answer } = await setUp(t, {
      idTokenChange: (claims) => {
        Object.assign(claims, change)
        for (const [key, value] of Object.entries(claims))
          if (value === undefined) delete claims[key]
      },
    })
    const error = await refused(
      identityOf(request, await answer(), CHECK),
      'failed',
      message,
    )
    // What jose said, kept as the cause.
    assert.ok(error.message.endsWith(`: ${(error.cause as Error).message}`))
  })

test('an ID token signed with an algorithm not accepted does not check out', async (t) => {
  const { request, answer } = await setUp(t)
  await refused(
    identityOf(request, await answer(), { ...CHECK, algorithms: ['RS256'] }),
    'failed',
    /does not check out/,
  )
})

test('times are checked with the clock skew the `jwt` server allows', async (t) => {
  // Expired 30 s ago: within a minute's skew, not without one.
  const { request, answer } = await setUp(t, {
    idTokenChange: (claims) => {
      claims.exp = Math.floor(Date.now() / 1000) - 30
    },
  })
  await identityOf(request, await answer(), CHECK)
  await refused(
    identityOf(request, await answer(), { ...CHECK, clockSkew: 0 }),
    'failed',
    /"exp"/,
  )
  // Two minutes ago is past a minute's skew.
  const late = await setUp(t, {
    idTokenChange: (claims) => {
      claims.exp = Math.floor(Date.now() / 1000) - 120
    },
  })
  await refused(
    identityOf(late.request, await late.answer(), CHECK),
    'failed',
    /"exp"/,
  )
})

test('an ID token for another sign-in (its nonce) is refused', async (t) => {
  for (const nonce of ['other', undefined]) {
    const { request, answer } = await setUp(t, {
      idTokenChange: (claims) => {
        if (nonce === undefined) delete claims.nonce
        else claims.nonce = nonce
      },
    })
    await refused(
      identityOf(request, await answer(), CHECK),
      'failed',
      /is not for this sign-in \(its nonce differs\)/,
    )
  }
})

test('one audience in an array identifies the client without a separate azp', async (t) => {
  const { as, request, answer } = await setUp(t, {
    idTokenChange: (claims) => {
      claims.aud = ['web']
      delete claims.azp
    },
  })
  assert.deepEqual(
    await identityOf(request, await answer(), { ...CHECK, issuer: as.issuer }),
    { principal: principalOf(as.issuer, 'alice') },
  )
  as.options.idTokenChange = (claims) => {
    claims.aud = ['web']
    claims.azp = 'web'
  }
  assert.deepEqual(
    await identityOf(request, await answer(), { ...CHECK, issuer: as.issuer }),
    { principal: principalOf(as.issuer, 'alice') },
  )
  as.options.idTokenChange = (claims) => {
    claims.aud = ['web']
    claims.azp = 'other'
  }
  await refused(
    identityOf(request, await answer(), CHECK),
    'failed',
    /issued to another client/,
  )
})

test('among several audiences, the token must have been issued to this client (azp)', async (t) => {
  const several = await setUp(t, {
    idTokenChange: (claims) => {
      claims.aud = ['web', 'other']
    },
  })
  await refused(
    identityOf(several.request, await several.answer(), CHECK),
    'failed',
    /names several audiences, and was issued to another client/,
  )
  several.as.options.idTokenChange = (claims) => {
    claims.aud = ['web', 'other']
    claims.azp = 'other'
  }
  await refused(
    identityOf(several.request, await several.answer(), CHECK),
    'failed',
    /issued to another client/,
  )
  several.as.options.idTokenChange = (claims) => {
    claims.aud = ['web', 'other']
    claims.azp = 'web'
  }
  assert.deepEqual(
    await identityOf(several.request, await several.answer(), {
      ...CHECK,
      issuer: several.as.issuer,
    }),
    { principal: principalOf(several.as.issuer, 'alice') },
  )
})

test('a subject that is not a name is no one', async (t) => {
  for (const sub of ['', 5]) {
    const { request, answer } = await setUp(t, {
      idTokenChange: (claims) => {
        claims.sub = sub
      },
    })
    await refused(
      identityOf(request, await answer(), CHECK),
      'failed',
      /names no subject/,
    )
  }
})

test('an issuer that names itself with a trailing slash checks out as it names itself', async (t) => {
  const { as, request, answer } = await setUp(t, { issuerSlash: true })
  assert.ok(as.issuer.endsWith('/'))
  assert.deepEqual(
    await identityOf(request, await answer(), { ...CHECK, issuer: as.issuer }),
    { principal: principalOf(as.issuer.replace(/\/$/, ''), 'alice') },
  )
})

test('an issuer written with a trailing slash is the same issuer', async (t) => {
  const { as, request, answer } = await setUp(t, {
    idTokenChange: (claims) => {
      claims.iss = `${claims.iss}/`
    },
  })
  // It checks out; its principal is made from the issuer as configured,
  // not as the token spells it, as a `jwt` server's is.
  assert.deepEqual(
    await identityOf(request, await answer(), { ...CHECK, issuer: as.issuer }),
    { principal: principalOf(as.issuer, 'alice') },
  )
})
