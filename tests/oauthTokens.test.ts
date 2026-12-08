import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { AuthServer } from '../src/lib/oauthDiscovery.js'
import {
  authMethod,
  OAuthTokenError,
  requestTokens,
  revokeToken,
  startDeviceLogin,
  type OAuthClientInfo,
} from '../src/lib/oauthTokens.js'

// The token endpoint, as real servers answer it: what is taken from an
// answer, and what each kind of failure means for the grant.

interface Answer {
  status?: number
  type?: string
  body?: unknown
  /** Never answers. */
  hang?: boolean
  location?: string
}

const endpoint = async (t: TestContext, answers: Answer[]) => {
  const seen: Array<{
    headers: IncomingMessage['headers']
    form: URLSearchParams
    path: string
  }> = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    seen.push({
      headers: req.headers,
      form: new URLSearchParams(Buffer.concat(chunks).toString()),
      path: req.url!,
    })
    const answer = answers.shift() ?? {}
    if (answer.hang) return
    res.writeHead(answer.status ?? 200, {
      'content-type': answer.type ?? 'application/json',
      ...(answer.location ? { location: answer.location } : {}),
    })
    res.end(
      typeof answer.body === 'string'
        ? answer.body
        : JSON.stringify(answer.body ?? {}),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const as: AuthServer = {
    issuer: origin,
    tokenEndpoint: new URL('/token', origin),
    deviceAuthorizationEndpoint: new URL('/device', origin),
    revocationEndpoint: new URL('/revoke', origin),
    codeChallengeMethods: ['S256'],
    sendsIssuer: false,
    acceptsClientUrl: false,
    guessed: false,
  }
  return { as, seen, origin }
}

const pub: OAuthClientInfo = { clientId: 'gw' }
const refresh = { grant_type: 'refresh_token', refresh_token: 'rt-1' }

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => assert.fail('it succeeded'),
    (error: unknown) => error,
  )
  assert.ok(error instanceof OAuthTokenError, String(error))
  return error
}

test('the client authenticates as configured, or as the server says it can', () => {
  const as = { authMethods: undefined } as AuthServer
  assert.equal(authMethod(pub, as), 'none')
  assert.equal(
    authMethod({ clientId: 'a', clientSecret: 's' }, as),
    'client_secret_basic',
  )
  const post = { authMethods: ['client_secret_post'] } as AuthServer
  assert.equal(
    authMethod({ clientId: 'a', clientSecret: 's' }, post),
    'client_secret_post',
  )
  const both = {
    authMethods: ['client_secret_post', 'client_secret_basic'],
  } as AuthServer
  assert.equal(
    authMethod({ clientId: 'a', clientSecret: 's' }, both),
    'client_secret_basic',
  )
  const neither = { authMethods: ['private_key_jwt'] } as AuthServer
  assert.equal(
    authMethod({ clientId: 'a', clientSecret: 's' }, neither),
    'client_secret_basic',
  )
  assert.equal(
    authMethod(
      { clientId: 'a', clientSecret: 's', authMethod: 'client_secret_post' },
      as,
    ),
    'client_secret_post',
  )
})

test('a secret goes in a Basic header, encoded, or in the form; a public client sends only its id', async (t) => {
  const { as, seen } = await endpoint(t, [
    { body: { access_token: 'a' } },
    { body: { access_token: 'a' } },
    { body: { access_token: 'a' } },
  ])
  await requestTokens(
    as,
    { clientId: 'gw:1 é', clientSecret: 's/3+%' },
    refresh,
  )
  await requestTokens(
    as,
    { clientId: 'gw', clientSecret: 's', authMethod: 'client_secret_post' },
    refresh,
  )
  await requestTokens(as, pub, { ...refresh, scope: undefined })
  const basic = Buffer.from(
    seen[0].headers.authorization!.slice(6),
    'base64',
  ).toString()
  assert.equal(basic, 'gw%3A1%20%C3%A9:s%2F3%2B%25')
  assert.equal(seen[0].form.get('client_id'), null)
  assert.equal(seen[0].form.get('refresh_token'), 'rt-1')
  assert.equal(seen[1].headers.authorization, undefined)
  assert.equal(seen[1].form.get('client_id'), 'gw')
  assert.equal(seen[1].form.get('client_secret'), 's')
  assert.equal(seen[2].form.get('client_id'), 'gw')
  assert.equal(seen[2].form.get('client_secret'), null)
  assert.equal(seen[2].form.has('scope'), false)
})

test('the tokens are taken as granted, however a server spells them', async (t) => {
  const now = Date.now()
  const answers: Array<[unknown, Partial<Record<string, unknown>>]> = [
    [
      {
        access_token: 'a',
        token_type: 'Bearer',
        refresh_token: 'r',
        scope: 'read write',
        expires_in: 3600,
      },
      { refreshToken: 'r', scope: 'read write', lifetime: 3600 },
    ],
    // GitHub: lower-case type, comma-separated scopes, no expiry.
    [
      { access_token: 'a', token_type: 'bearer', scope: 'repo,read:org' },
      { refreshToken: undefined, scope: 'repo read:org', lifetime: undefined },
    ],
    [
      { access_token: 'a', expires_in: '120' },
      { lifetime: 120, scope: undefined },
    ],
    [
      { access_token: 'a', expires_in: null, refresh_token: '' },
      { lifetime: undefined, refreshToken: undefined },
    ],
    [{ access_token: 'a', expires_in: '' }, { lifetime: undefined }],
    [{ access_token: 'a', expires_in: 'soon' }, { lifetime: undefined }],
    [{ access_token: 'a', expires_in: 0 }, { lifetime: undefined }],
    [{ access_token: 'a', expires_in: -5 }, { lifetime: undefined }],
    [{ access_token: 'a', expires_in: 1.5 }, { lifetime: 1.5 }],
    // Absurd lifetimes are capped at ten years, not overflowed.
    [
      { access_token: 'a', expires_in: 1e20 },
      { lifetime: 10 * 365 * 24 * 3600 },
    ],
    // GitHub and Entra say how long the refresh token lives.
    [
      { access_token: 'a', refresh_token: 'r', refresh_token_expires_in: 900 },
      { refreshLifetime: 900 },
    ],
    // OpenID Connect: an ID token, if one is sent.
    [{ access_token: 'a', id_token: 'h.p.s' }, { idToken: 'h.p.s' }],
    [{ access_token: 'a', id_token: '' }, { idToken: undefined }],
    [{ access_token: 'a', id_token: 7 }, { idToken: undefined }],
  ]
  const { as } = await endpoint(
    t,
    answers.map(([body]) => ({ body })),
  )
  for (const [body, expected] of answers) {
    const tokens = await requestTokens(as, pub, refresh)
    const what = JSON.stringify(body)
    assert.equal(tokens.accessToken, 'a', what)
    assert.equal(tokens.tokenType, 'Bearer', what)
    if ('refreshToken' in expected)
      assert.equal(tokens.refreshToken, expected.refreshToken, what)
    if ('scope' in expected) assert.equal(tokens.scope, expected.scope, what)
    assert.equal(tokens.idToken, expected.idToken, what)
    assert.equal('idToken' in tokens, expected.idToken !== undefined, what)
    if (expected.refreshLifetime === undefined)
      assert.equal(tokens.refreshTokenExpiresAt, undefined, what)
    else
      assert.ok(
        Math.abs(
          ((tokens.refreshTokenExpiresAt ?? 0) - now) / 1000 -
            Number(expected.refreshLifetime),
        ) < 5,
        what,
      )
    if (expected.lifetime === undefined)
      assert.equal(tokens.expiresAt, undefined, what)
    else {
      const lifetime = ((tokens.expiresAt ?? 0) - now) / 1000
      assert.ok(
        Math.abs(lifetime - Number(expected.lifetime)) < 5,
        `${what}: ${lifetime}`,
      )
    }
  }
})

test('a GitHub-style form answer is read like JSON', async (t) => {
  const { as } = await endpoint(t, [
    {
      type: 'application/x-www-form-urlencoded',
      body: 'access_token=gho_x&token_type=bearer&scope=repo',
    },
    {
      type: 'application/x-www-form-urlencoded',
      body: 'error=bad_verification_code&error_description=The+code+is+wrong',
    },
  ])
  assert.equal((await requestTokens(as, pub, refresh)).accessToken, 'gho_x')
  const error = await failure(requestTokens(as, pub, refresh))
  assert.equal(error.failure, 'invalidGrant')
  assert.equal(error.serverError, 'bad_verification_code')
  assert.match(error.message, /\(bad_verification_code: The code is wrong\)$/)
})

test('each refusal says what it means for the grant', async (t) => {
  const cases: Array<[Answer, string, string | undefined]> = [
    [
      { status: 400, body: { error: 'invalid_grant' } },
      'invalidGrant',
      'invalid_grant',
    ],
    // GitHub sends its errors with status 200.
    [
      { status: 200, body: { error: 'invalid_grant' } },
      'invalidGrant',
      'invalid_grant',
    ],
    [
      { status: 401, body: { error: 'invalid_client' } },
      'invalidClient',
      'invalid_client',
    ],
    [
      { status: 400, body: { error: 'unauthorized_client' } },
      'invalidClient',
      'unauthorized_client',
    ],
    [{ status: 401, body: '' }, 'invalidClient', undefined],
    [
      { status: 400, body: { error: 'invalid_scope' } },
      'rejected',
      'invalid_scope',
    ],
    [{ status: 400, body: '' }, 'rejected', undefined],
    [
      { status: 403, type: 'text/html', body: '<html>blocked</html>' },
      'rejected',
      undefined,
    ],
    [
      { status: 503, body: { error: 'temporarily_unavailable' } },
      'transient',
      'temporarily_unavailable',
    ],
    [
      { status: 500, body: { error: 'server_error' } },
      'transient',
      'server_error',
    ],
    // A proxy's own 5xx can come after the server acted.
    [
      { status: 502, type: 'text/html', body: '<html>bad gateway</html>' },
      'unknown',
      undefined,
    ],
    [{ status: 504, body: '' }, 'unknown', undefined],
    [
      { status: 500, body: { error: 'database_down' } },
      'transient',
      'database_down',
    ],
    // GitHub's own names.
    [
      { status: 200, body: { error: 'bad_refresh_token' } },
      'invalidGrant',
      'bad_refresh_token',
    ],
    [
      { status: 200, body: { error: 'incorrect_client_credentials' } },
      'invalidClient',
      'incorrect_client_credentials',
    ],
    [{ status: 429, body: '' }, 'transient', undefined],
    [
      { status: 400, body: { error: 'authorization_pending' } },
      'pending',
      'authorization_pending',
    ],
    [{ status: 400, body: { error: 'slow_down' } }, 'slowDown', 'slow_down'],
    [
      { status: 400, body: { error: 'expired_token' } },
      'expired',
      'expired_token',
    ],
    [
      { status: 400, body: { error: 'access_denied' } },
      'denied',
      'access_denied',
    ],
    // An answer with no tokens in it: what happened is unknown.
    [{ status: 200, body: {} }, 'unknown', undefined],
    [{ status: 200, body: { access_token: '' } }, 'unknown', undefined],
    [
      { status: 200, type: 'text/html', body: '<html>ok</html>' },
      'unknown',
      undefined,
    ],
  ]
  const { as, origin } = await endpoint(
    t,
    cases.map(([answer]) => answer),
  )
  for (const [answer, kind, code] of cases) {
    const error = await failure(requestTokens(as, pub, refresh))
    const what = JSON.stringify(answer)
    assert.equal(error.failure, kind, what)
    assert.equal(error.serverError, code, what)
    assert.ok(error.message.includes(origin), what)
    assert.ok(!error.message.includes('rt-1'), what)
  }
})

test('a token that is not Bearer is refused rather than sent wrongly', async (t) => {
  const { as } = await endpoint(t, [
    { body: { access_token: 'a', token_type: 'DPoP' } },
  ])
  const error = await failure(requestTokens(as, pub, refresh))
  assert.equal(error.failure, 'rejected')
  assert.match(
    error.message,
    /granted a DPoP token; only Bearer tokens are supported/,
  )
})

test('what a server says about an error is kept short and on one line', async (t) => {
  const { as } = await endpoint(t, [
    {
      status: 400,
      body: {
        error: 'invalid_grant',
        error_description: `line\none\u0007${'x'.repeat(500)}`,
      },
    },
  ])
  const error = await failure(requestTokens(as, pub, refresh))
  assert.ok(!/[\n\u0007]/.test(error.message))
  assert.ok(error.message.length < 300, String(error.message.length))
  assert.match(error.message, /line one x/)
})

test('a request refused before it was sent spends nothing; one lost after may have', async (t) => {
  // Nothing listening: refused before anything was sent.
  const spare = createServer()
  await new Promise<void>((resolve) => spare.listen(0, '127.0.0.1', resolve))
  const port = (spare.address() as AddressInfo).port
  await new Promise((resolve) => spare.close(resolve))
  const closed: AuthServer = {
    issuer: `http://127.0.0.1:${port}`,
    tokenEndpoint: new URL(`http://127.0.0.1:${port}/token`),
    codeChallengeMethods: [],
    sendsIssuer: false,
    acceptsClientUrl: false,
    guessed: false,
  }
  assert.equal(
    (await failure(requestTokens(closed, pub, refresh))).failure,
    'transient',
  )
  // Sent, and then no answer in time.
  const { as } = await endpoint(t, [{ hang: true }])
  const lost = await failure(requestTokens(as, pub, refresh, { timeout: 200 }))
  assert.equal(lost.failure, 'unknown')
  assert.match(lost.message, /did not answer within 200 ms/)
})

test('a device login starts with what the user must type, and where', async (t) => {
  const { as, seen } = await endpoint(t, [
    {
      body: {
        device_code: 'dc',
        user_code: 'ABCD',
        verification_uri: 'https://as.example/activate',
        verification_uri_complete: 'https://as.example/activate?c=ABCD',
        expires_in: 900,
        interval: 2,
      },
    },
    // Google's spelling, and no timings.
    {
      body: {
        device_code: 'dc',
        user_code: 'X',
        verification_url: 'https://g.co/device',
      },
    },
    { body: { device_code: 'dc', user_code: '' } },
    { body: { user_code: 'U', verification_uri: 'https://v' } },
    { body: { device_code: 'dc', user_code: 'U' } },
    { type: 'text/html', body: '<html>ok</html>' },
    { status: 400, body: { error: 'invalid_scope' } },
  ])
  const started = Date.now()
  const device = await startDeviceLogin(as, pub, { scope: 'read' })
  assert.equal(device.deviceCode, 'dc')
  assert.equal(device.userCode, 'ABCD')
  assert.equal(device.verificationUri, 'https://as.example/activate')
  assert.equal(
    device.verificationUriComplete,
    'https://as.example/activate?c=ABCD',
  )
  assert.equal(device.interval, 2)
  assert.ok(Math.abs(device.expiresAt - started - 900000) < 5000)
  assert.equal(seen[0].form.get('scope'), 'read')
  assert.equal(seen[0].path, '/device')
  const google = await startDeviceLogin(as, pub, {})
  assert.equal(google.verificationUri, 'https://g.co/device')
  assert.equal(google.verificationUriComplete, undefined)
  assert.equal(google.interval, 5)
  assert.ok(Math.abs(google.expiresAt - started - 600000) < 5000)
  for (let more = 0; more < 3; more++)
    assert.match(
      (await failure(startDeviceLogin(as, pub, {}, { timeout: 5000 }))).message,
      /missing device_code, user_code or verification_uri/,
    )
  const missing = await failure(startDeviceLogin(as, pub, {}))
  assert.equal(missing.failure, 'rejected')
  assert.match(
    missing.message,
    /missing device_code, user_code or verification_uri/,
  )
  const refused = await failure(startDeviceLogin(as, pub, {}))
  assert.equal(refused.serverError, 'invalid_scope')
  assert.match(refused.message, /The device login at .* was refused/)
  const none = await failure(
    startDeviceLogin(
      { ...as, deviceAuthorizationEndpoint: undefined },
      pub,
      {},
    ),
  )
  assert.match(none.message, /does not offer device login$/)
})

test('a device login whose code or page could not be shown safely is refused; a bad shortcut is dropped', async (t) => {
  const answer = (change: Record<string, unknown>) => ({
    body: {
      device_code: 'dc',
      user_code: 'ABCD',
      verification_uri: 'https://as.example/activate',
      ...change,
    },
  })
  const { as } = await endpoint(t, [
    answer({ user_code: 'AB\x1b[2J\x1b[HCD' }),
    answer({ user_code: 'AB\nCD' }),
    answer({ verification_uri: 'javascript:alert(1)' }),
    answer({ verification_uri: 'http://as.example/activate' }),
    answer({
      verification_uri_complete: 'file:///etc/passwd',
      expires_in: 10 * 365 * 24 * 3600,
    }),
  ])
  for (const message of [
    /has a user_code with control characters$/,
    /has a user_code with control characters$/,
    /The verification_uri must use https/,
    /The verification_uri must use https/,
  ]) {
    const refused = await failure(startDeviceLogin(as, pub, {}))
    assert.equal(refused.failure, 'rejected')
    assert.match(refused.message, message)
  }
  const started = Date.now()
  const device = await startDeviceLogin(as, pub, {})
  assert.equal(device.verificationUriComplete, undefined)
  // Waited on for a day at most.
  assert.ok(device.expiresAt - started <= 24 * 3600 * 1000 + 5000)
})

test('revoking is tried where offered, and never fails the caller', async (t) => {
  const { as, seen } = await endpoint(t, [
    { status: 200 },
    { status: 400 },
    { hang: true },
  ])
  assert.equal(await revokeToken(as, pub, 'rt-9', 'refresh_token'), true)
  assert.equal(seen[0].form.get('token'), 'rt-9')
  assert.equal(seen[0].form.get('token_type_hint'), 'refresh_token')
  assert.equal(await revokeToken(as, pub, 'rt-9', 'refresh_token'), false)
  assert.equal(
    await revokeToken(as, pub, 'at', 'access_token', { timeout: 100 }),
    false,
  )
  assert.equal(
    await revokeToken(
      { ...as, revocationEndpoint: undefined },
      pub,
      'x',
      'access_token',
    ),
    false,
  )
})

test('a client told to send a secret it does not have sends an empty one', async (t) => {
  const { as, seen } = await endpoint(t, [
    { body: { access_token: 'a' } },
    { body: { access_token: 'a' } },
  ])
  await requestTokens(
    as,
    { clientId: 'gw', authMethod: 'client_secret_basic' },
    refresh,
  )
  await requestTokens(
    as,
    { clientId: 'gw', authMethod: 'client_secret_post' },
    refresh,
  )
  assert.equal(
    Buffer.from(seen[0].headers.authorization!.slice(6), 'base64').toString(),
    'gw:',
  )
  assert.equal(seen[1].form.get('client_secret'), '')
})

test('a token endpoint that sends the request elsewhere may have acted on it', async (t) => {
  const { as } = await endpoint(t, [
    { status: 307, location: 'https://elsewhere.example/token' },
  ])
  const away = await failure(requestTokens(as, pub, refresh))
  assert.equal(away.failure, 'unknown')
  assert.match(away.message, /redirected to another site/)
})
