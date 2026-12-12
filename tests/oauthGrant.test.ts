import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  LockBusyError,
  LockLostError,
  type HeldLock,
} from '../src/lib/fileLock.js'
import { discover } from '../src/lib/oauthDiscovery.js'
import { setTimeout as delay } from 'node:timers/promises'
import {
  accessToken,
  clientToken,
  type GrantRequest,
  BACKOFF,
  EARLY,
  LoginRequiredError,
  refreshIn,
  requestKey,
  saveLogin,
  tokenName,
  type GrantContext,
  type GrantValue,
} from '../src/lib/oauthGrant.js'
import {
  FileOAuthStorage,
  OAuthConflictError,
  RACES,
  type OAuthRecord,
  type OAuthStorage,
} from '../src/lib/oauthStorage.js'
import {
  clientKey,
  ClientKeyError,
  OAuthTokenError,
  requestTokens,
} from '../src/lib/oauthTokens.js'
import {
  startOAuthServer,
  type OAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'

// Keeping a grant alive: refreshed only when needed, once across every
// process, never sending a rotating refresh token twice, and asking for a
// new login only when nothing else can help.

const run = promisify(execFile)

// An authorization server with a client, a store, and a grant in it from
// a first token request.
const setUp = async (t: TestContext, options: OAuthServerOptions = {}) => {
  const as = await startOAuthServer({ clients: { gw: '' }, ...options })
  t.after(() => as.close())
  const dir = mkdtempSync(join(tmpdir(), 'oauth-grant-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { authServer } = await discover(new URL(as.resource))
  const storage = new FileOAuthStorage(join(dir, 'oauth'), {
    lock: { poll: 5 },
  })
  const record: OAuthRecord = {
    kind: 'grant',
    key: { principal: 'local', issuer: as.issuer, resource: 'r' },
  }
  const context: GrantContext = {
    storage,
    record,
    server: authServer,
    client: { clientId: 'gw' },
  }
  return { as, storage, record, context, dir: storage.dir }
}

// Logs in with the device flow, the quickest way to a real grant.
const login = async (as: OAuthServer, context: GrantContext) => {
  const device = await fetch(`${as.issuer}/device`, {
    method: 'POST',
    body: new URLSearchParams({ client_id: 'gw' }),
  }).then((res) => res.json())
  as.approveDevices()
  const tokens = await requestTokens(context.server, context.client, {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: device.device_code,
  })
  await saveLogin(context, tokens)
  as.grants = {}
  return tokens
}

const grantOf = async (context: GrantContext) =>
  (await context.storage.read(context.record))!

// Changes the kept grant, as time, or another process, would.
const change = async (context: GrantContext, fields: Partial<GrantValue>) => {
  const kept = await grantOf(context)
  await context.storage.write(
    context.record,
    { ...(kept.value as GrantValue), ...fields },
    kept.generation,
  )
}

// A token granted an hour ago, that ends in `left` ms.
const ending = (left: number): Partial<GrantValue> => ({
  issuedAt: Date.now() - 3600_000,
  expiresAt: Date.now() + left,
})

// Let the second request reach the pending-refresh lookup before the first
// fails. Its own store should still be able to obtain a token.
async function requestWhileAnotherFails(
  t: TestContext,
  first: GrantContext,
  second: GrantContext,
  request: (context: GrantContext) => Promise<string>,
) {
  const failure = new Error('first store could not take the lock')
  let rejectLock!: (error: Error) => void
  const lock = new Promise<never>((_, reject) => (rejectLock = reject))
  let entered!: () => void
  const waiting = new Promise<void>((resolve) => (entered = resolve))
  t.mock.method(first.storage, 'lock', () => {
    entered()
    return lock
  })
  const failed = assert.rejects(request(first), (error) => error === failure)
  await Promise.race([waiting, failed])
  const read = second.storage.read.bind(second.storage)
  const reject = () => rejectLock(failure)
  t.mock.method(
    second.storage,
    'read',
    async (record: OAuthRecord) => {
      const result = await read(record)
      setImmediate(reject)
      return result
    },
    { times: 1 },
  )
  try {
    return await request(second)
  } finally {
    reject()
    await failed
  }
}

test('without a login there is no token, and the user is told to log in', async (t) => {
  const { context, as } = await setUp(t)
  await assert.rejects(accessToken(context), {
    name: 'LoginRequiredError',
    message: 'Login required: not logged in yet',
  })
  assert.deepEqual(as.grants, {})
})

test('a token good for more than a minute is used as it is', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  assert.equal(await accessToken(context), tokens.accessToken)
  assert.equal(
    await accessToken(context, 'some-other-token'),
    tokens.accessToken,
  )
  assert.deepEqual(as.grants, {})
})

test('a token about to expire, or just refused, is refreshed, and the rotated refresh token kept', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  await change(context, ending(30_000))
  const before = await grantOf(context)
  const next = await accessToken(context)
  assert.notEqual(next, tokens.accessToken)
  assert.equal(as.grants.refresh_token, 1)
  const after = await grantOf(context)
  const value = after.value as GrantValue
  // The marker, then the tokens: two generations.
  assert.equal(after.generation, before.generation + 2)
  assert.equal(value.accessToken, next)
  assert.notEqual(value.refreshToken, tokens.refreshToken)
  assert.equal(value.inflight, undefined)
  assert.equal(value.clientId, 'gw')
  assert.equal(value.tokenType, 'Bearer')
  // Refused by the resource: refreshed even though it has not expired.
  const { as: other, context: fresh } = await setUp(t)
  const first = await login(other, fresh)
  const second = await accessToken(fresh, first.accessToken)
  assert.notEqual(second, first.accessToken)
  assert.equal(other.grants.refresh_token, 1)
  // The same refusal again, from a request sent before: no second refresh.
  assert.equal(await accessToken(fresh, first.accessToken), second)
  assert.equal(other.grants.refresh_token, 1)
})

test('many callers in one process refreshing at once send one refresh', async (t) => {
  const { as, context } = await setUp(t, { reuseRevokes: true })
  const { accessToken: refused } = await login(as, context)
  const tokens = await Promise.all(
    Array.from({ length: 10 }, () => accessToken(context, refused)),
  )
  assert.equal(new Set(tokens).size, 1)
  assert.equal(as.grants.refresh_token, 1)
  assert.equal(as.revoked.size, 0)
  // One of them takes the lock; the rest wait on it in this process.
  let locks = 0
  const callers = Array.from({ length: 5 }, () => ({
    ...context,
    storage: Object.assign(Object.create(context.storage), {
      lock: (...args: Parameters<OAuthStorage['lock']>) => {
        locks++
        return context.storage.lock(...args)
      },
    }),
  }))
  await Promise.all(callers.map((caller) => accessToken(caller, tokens[0])))
  assert.equal(locks, 1)
})

test('a refresh failure in one OAuth directory does not affect the same key in another', async (t) => {
  const { as, context, dir } = await setUp(t)
  const second = {
    ...context,
    storage: new FileOAuthStorage(join(dir, '..', 'other')),
  }
  await login(as, context)
  await login(as, second)
  await change(context, ending(0))
  await change(second, ending(0))

  const token = await requestWhileAnotherFails(t, context, second, accessToken)
  assert.equal(await accessToken(second), token)
  assert.equal(as.grants.refresh_token, 1)
})

test('processes refreshing one rotating grant at once send one refresh, and the grant survives', async (t) => {
  const { as, context, dir } = await setUp(t, { reuseRevokes: true })
  const { accessToken: refused } = await login(as, context)
  const worker = join(import.meta.dirname, 'helpers', 'oauth-grant-worker.ts')
  const server = JSON.stringify(context.server)
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      run(process.execPath, [
        '--import',
        'tsx',
        worker,
        dir,
        server,
        JSON.stringify(context.client),
        refused,
      ]),
    ),
  )
  const tokens = results.map((one) => one.stdout)
  assert.equal(new Set(tokens).size, 1, String(tokens))
  assert.equal(as.grants.refresh_token, 1)
  assert.equal(as.revoked.size, 0)
  assert.equal(await accessToken(context), tokens[0])
})

test('a refresh token the server no longer accepts means a new login, remembered', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  as.options.tokenFailures = [{ status: 400, body: { error: 'invalid_grant' } }]
  await assert.rejects(accessToken(context, tokens.accessToken), {
    name: 'LoginRequiredError',
    message:
      'Login required: the authorization server no longer accepts the refresh token',
  })
  as.grants = {}
  const value = (await grantOf(context)).value as GrantValue
  assert.equal(value.inflight, undefined)
  assert.equal(value.accessToken, tokens.accessToken)
  assert.match(value.loginRequired!.reason, /no longer accepts/)
  // Remembered: no more refreshes are sent until a login.
  await assert.rejects(accessToken(context), LoginRequiredError)
  assert.deepEqual(as.grants, {})
  // A new login clears it.
  await login(as, context)
  assert.ok(await accessToken(context))
})

test('a client the server forgot means a new login too', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  await assert.rejects(
    accessToken(
      {
        ...context,
        client: {
          clientId: 'gw',
          clientSecret: 'wrong',
          authMethod: 'client_secret_post',
        },
      },
      tokens.accessToken,
    ),
    {
      message:
        'Login required: the authorization server no longer knows this client',
    },
  )
})

test('a server that cannot answer now leaves the tokens as they were, and is not asked again for a while', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  as.options.tokenFailures = [
    { status: 503, body: { error: 'temporarily_unavailable' } },
    { status: 503, body: { error: 'temporarily_unavailable' } },
  ]
  const before = (await grantOf(context)).value as GrantValue
  await assert.rejects(accessToken(context, tokens.accessToken), {
    name: 'OAuthTokenError',
    failure: 'transient',
  })
  const after = (await grantOf(context)).value as GrantValue
  assert.equal(after.refreshToken, before.refreshToken)
  assert.equal(after.inflight, undefined)
  assert.equal(after.loginRequired, undefined)
  assert.equal(after.backoff!.failures, 1)
  assert.match(after.backoff!.reason, /temporarily_unavailable/)
  assert.ok(after.backoff!.until - Date.now() <= BACKOFF)
  // Paused: refused here, the server not asked.
  const asked = as.grants.refresh_token ?? 0
  await assert.rejects(accessToken(context, tokens.accessToken), {
    failure: 'transient',
    message: /^Refreshing is paused until .* after it failed: /,
  })
  assert.equal(as.grants.refresh_token ?? 0, asked)
  // A token still good is used meanwhile.
  assert.equal(await accessToken(context), tokens.accessToken)
  // Failing again pauses for twice as long.
  await change(context, { backoff: { ...after.backoff!, until: 0 } })
  await assert.rejects(accessToken(context, tokens.accessToken))
  const twice = ((await grantOf(context)).value as GrantValue).backoff!
  assert.equal(twice.failures, 2)
  assert.ok(twice.until - Date.now() > BACKOFF)
  // Once the pause is over, a refresh that works clears it.
  await change(context, { backoff: { ...twice, until: 0 } })
  assert.notEqual(
    await accessToken(context, tokens.accessToken),
    tokens.accessToken,
  )
  assert.equal(
    ((await grantOf(context)).value as GrantValue).backoff,
    undefined,
  )
})

test('pauses grow to five minutes and no longer', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  as.options.tokenFailures = [{ status: 429, body: '' }]
  await change(context, {
    backoff: { until: 0, failures: 20, reason: 'before' },
  })
  await assert.rejects(accessToken(context, tokens.accessToken))
  const { backoff } = (await grantOf(context)).value as GrantValue
  assert.equal(backoff!.failures, 21)
  assert.ok(backoff!.until - Date.now() <= 300_000)
  assert.ok(backoff!.until - Date.now() > 299_000)
})

test('a refresh lost on the way is sent again at once with the same token', async (t) => {
  const { as, context } = await setUp(t, { reuseRevokes: false })
  const tokens = await login(as, context)
  as.options.tokenFailures = [{ hang: true }]
  const quick = { ...context, timeout: 2000 }
  const next = await accessToken(quick, tokens.accessToken)
  assert.notEqual(next, tokens.accessToken)
  assert.equal(as.grants.hung, 1)
  assert.equal(as.grants.refresh_token, 1)
  const sent = as.requests
    .map((one) => new URLSearchParams(one.body))
    .filter((form) => form.get('grant_type') === 'refresh_token')
    .map((form) => form.get('refresh_token'))
  assert.deepEqual(sent, [tokens.refreshToken, tokens.refreshToken])
})

test('a refresh lost twice is left marked, and the next holder sends it again', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  as.options.tokenFailures = [{ hang: true }, { hang: true }]
  const quick = { ...context, timeout: 2000 }
  const sent = Date.now()
  await assert.rejects(accessToken(quick, tokens.accessToken), {
    name: 'OAuthTokenError',
    failure: 'unknown',
  })
  const marked = (await grantOf(context)).value as GrantValue
  // When it was sent.
  const { startedAt } = marked.inflight!
  assert.ok(startedAt >= sent && startedAt <= Date.now(), String(startedAt))
  assert.equal(marked.refreshToken, tokens.refreshToken)
  assert.equal(marked.loginRequired, undefined)
  assert.ok(marked.backoff)
  await change(context, { backoff: undefined })
  const next = await accessToken(quick, tokens.accessToken)
  assert.notEqual(next, tokens.accessToken)
  assert.equal(
    ((await grantOf(context)).value as GrantValue).inflight,
    undefined,
  )
})

test('any other refusal to refresh needs a login too, rather than asking again and again', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  as.options.tokenFailures = [
    { status: 400, body: { error: 'invalid_target' } },
  ]
  await assert.rejects(accessToken(context, tokens.accessToken), {
    name: 'LoginRequiredError',
    code: 'refreshRefused',
    message:
      /^Login required: the authorization server refused to refresh: .*\(invalid_target\)$/,
  })
  const value = (await grantOf(context)).value as GrantValue
  assert.equal(value.loginRequired!.code, 'refreshRefused')
  // The server's own word, kept as it said it.
  assert.equal(value.loginRequired!.serverError, 'invalid_target')
  assert.equal(value.inflight, undefined)
  assert.equal(value.accessToken, tokens.accessToken)
})

test('a refusal that is not about the scope is not asked again without one', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  await change(context, { scope: 'read' })
  as.options.tokenFailures = [
    { status: 400, body: { error: 'invalid_target' } },
  ]
  await assert.rejects(accessToken(context, tokens.accessToken), {
    code: 'refreshRefused',
  })
  const scopes = as.requests
    .filter((request) => request.body?.includes('grant_type=refresh'))
    .map((request) => new URLSearchParams(request.body).get('scope'))
  assert.deepEqual(scopes, ['read'])
})

test('a grant issued to another client, or whose refresh token has expired, needs a login without asking the server', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  await assert.rejects(
    accessToken(
      { ...context, client: { clientId: 'other' } },
      tokens.accessToken,
    ),
    {
      code: 'clientChanged',
      message:
        'Login required: the grant was issued to the client gw, and other is configured now',
    },
  )
  // Not kept: a gateway configured with the grant's own client still uses
  // it.
  assert.equal((await grantOf(context)).value.loginRequired, undefined)
  assert.ok(await accessToken(context, tokens.accessToken))
  const second = await login(as, context)
  await change(context, { refreshTokenExpiresAt: Date.now() - 1 })
  await assert.rejects(accessToken(context, second.accessToken), {
    code: 'refreshTokenExpired',
    message: 'Login required: the refresh token has expired',
  })
  assert.equal(as.grants.refresh_token, undefined)
  // Not yet expired: refreshed as usual, and the new one's end kept.
  const third = await login(as, context)
  await change(context, { refreshTokenExpiresAt: Date.now() + 60_000 })
  as.options.refreshExpiresIn = 7200
  await accessToken(context, third.accessToken)
  const value = (await grantOf(context)).value as GrantValue
  assert.ok(value.refreshTokenExpiresAt! > Date.now() + 7000_000)
})

test('a grant is never refreshed at a server other than its own', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  // Its own, named with a trailing slash, is its own.
  assert.ok(
    await accessToken(
      { ...context, server: { ...context.server, issuer: `${as.issuer}/` } },
      tokens.accessToken,
    ),
  )
  await assert.rejects(
    accessToken({
      ...context,
      server: { ...context.server, issuer: 'https://evil.example' },
    }),
    {
      message: `The grant for ${as.issuer} cannot be refreshed at https://evil.example`,
    },
  )
})

test('a refresh token refused after a refresh was interrupted says the interrupted one may have used it', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  await change(context, { inflight: { startedAt: Date.now() - 60_000 } })
  as.options.tokenFailures = [{ status: 400, body: { error: 'invalid_grant' } }]
  await assert.rejects(accessToken(context, tokens.accessToken), {
    code: 'refreshTokenRefused',
    message:
      'Login required: the authorization server no longer accepts the refresh token (a refresh that was interrupted may have used it)',
  })
})

test('a token that lives a minute or less is used for half its life, not refreshed at every call', async (t) => {
  const { as, context } = await setUp(t, { expiresIn: 30 })
  const tokens = await login(as, context)
  for (let call = 0; call < 5; call++)
    assert.equal(await accessToken(context), tokens.accessToken)
  assert.equal(as.grants.refresh_token, undefined)
})

test('tokens a holder got after losing its lock are kept if the grant still holds the token it spent', async (t) => {
  const { as, context, record } = await setUp(t)
  const tokens = await login(as, context)
  const real = context.storage
  let writes = 0
  // While this holder waited for its answer, another took the lock, sent
  // the same refresh token, was refused, and marked the grant.
  const raced: OAuthStorage = Object.assign(Object.create(real), {
    write: async (r: OAuthRecord, v: unknown, g: number) => {
      if (++writes === 2) {
        const kept = (await real.read(record))!
        await real.write(
          record,
          {
            ...(kept.value as GrantValue),
            inflight: undefined,
            loginRequired: {
              code: 'refreshTokenRefused',
              reason: 'x',
              at: 1,
            },
          },
          kept.generation,
        )
      }
      return real.write(r, v, g)
    },
  })
  const next = await accessToken(
    { ...context, storage: raced },
    tokens.accessToken,
  )
  assert.notEqual(next, tokens.accessToken)
  const value = (await grantOf(context)).value as GrantValue
  assert.equal(value.accessToken, next)
  assert.equal(value.loginRequired, undefined)
  assert.notEqual(value.refreshToken, tokens.refreshToken)
})

test('tokens got after a logout are not kept', async (t) => {
  const { as, context, record } = await setUp(t)
  const tokens = await login(as, context)
  const real = context.storage
  let writes = 0
  const raced: OAuthStorage = Object.assign(Object.create(real), {
    write: async (r: OAuthRecord, v: unknown, g: number) => {
      if (++writes === 2) {
        const kept = (await real.read(record))!
        await real.remove(record, kept.generation)
      }
      return real.write(r, v, g)
    },
  })
  await assert.rejects(
    accessToken({ ...context, storage: raced }, tokens.accessToken),
    { code: 'notLoggedIn' },
  )
  assert.equal(await real.read(record), undefined)
})

test('a grant with no refresh token needs a login once its token expires', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  await change(context, { ...ending(10_000), refreshToken: undefined })
  await assert.rejects(accessToken(context), {
    code: 'noRefreshToken',
    message:
      'Login required: the access token expired, and there is no refresh token',
  })
  assert.equal(
    ((await grantOf(context)).value as GrantValue).accessToken,
    tokens.accessToken,
  )
})

test('a server that does not rotate keeps the refresh token good, and the scope as granted', async (t) => {
  const { as, context } = await setUp(t, { rotate: false })
  const tokens = await login(as, context)
  await accessToken(context, tokens.accessToken)
  const value = (await grantOf(context)).value as GrantValue
  assert.equal(value.refreshToken, tokens.refreshToken)
  assert.equal(value.scope, tokens.scope)
  // Sent with every refresh: the resource, and the scope granted, or the
  // one configured when the server granted none it named.
  const sent = () => new URLSearchParams(as.requests.at(-1)!.body)
  const configured = { ...context, resource: 'https://r/mcp', scope: 'read' }
  await accessToken(configured, value.accessToken)
  assert.equal(sent().get('resource'), 'https://r/mcp')
  assert.equal(sent().get('scope'), 'read')
  // Never more than was granted, which many servers refuse.
  await change(context, { scope: 'read write' })
  await accessToken(
    { ...configured, scope: 'read write admin' },
    ((await grantOf(context)).value as GrantValue).accessToken,
  )
  assert.equal(sent().get('scope'), 'read write')
})

test('a refresh refused for its scope is sent again without one, and never names one again', async (t) => {
  for (const error of ['invalid_scope', 'invalid_request']) {
    const { as, context } = await setUp(t)
    const tokens = await login(as, context)
    await change(context, { scope: 'read' })
    as.options.tokenFailures = [{ status: 400, body: { error } }]
    const scopes = () =>
      as.requests
        .filter((request) => request.body?.includes('grant_type=refresh'))
        .map((request) => new URLSearchParams(request.body).get('scope'))
    const first = await accessToken(context, tokens.accessToken)
    assert.deepEqual(scopes(), ['read', null], error)
    const value = (await grantOf(context)).value as GrantValue
    assert.equal(value.accessToken, first, error)
    assert.equal(value.refreshScope, 'omit', error)
    // Every process shares what was learned, even one configured with a scope.
    await accessToken({ ...context, scope: 'read' }, first)
    assert.deepEqual(scopes(), ['read', null, null], error)
    assert.equal(
      ((await grantOf(context)).value as GrantValue).refreshScope,
      'omit',
      error,
    )
    // Refused without one too: only a login can help.
    as.options.tokenFailures = [{ status: 400, body: { error } }]
    await assert.rejects(
      accessToken(
        context,
        ((await grantOf(context)).value as GrantValue).accessToken,
      ),
      { code: 'refreshRefused' },
      error,
    )
  }
})

test('a server failing with a scope error is failing, not refusing the scope', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  await change(context, { scope: 'read' })
  as.options.tokenFailures = [{ status: 503, body: { error: 'invalid_scope' } }]
  await assert.rejects(accessToken(context, tokens.accessToken), {
    name: 'OAuthTokenError',
    failure: 'transient',
  })
  const value = (await grantOf(context)).value as GrantValue
  assert.equal(value.refreshScope, undefined)
  assert.equal(value.backoff!.failures, 1)
})

test('a grant a newer supergateway wrote is neither used nor refreshed nor marked', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  await change(context, { tokenType: 'DPoP' as 'Bearer' })
  const before = await grantOf(context)
  for (const refused of [undefined, tokens.accessToken])
    await assert.rejects(accessToken(context, refused), {
      name: 'OAuthStorageError',
      message:
        'The grant was written by a newer supergateway (its tokens are DPoP); it is left as it is',
    })
  assert.deepEqual(await grantOf(context), before)
  assert.equal(as.grants.refresh_token, undefined)
})

test('what a grant holds that this version does not know survives its refreshes, failures and logins', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  const later = { boundKey: 'k1', account: { hint: 'a' } }
  await change(context, later as Partial<GrantValue>)
  const kept = async () => {
    const value = (await grantOf(context)).value as Record<string, unknown>
    return { boundKey: value.boundKey, account: value.account }
  }
  const refreshed = await accessToken(context, tokens.accessToken)
  assert.deepEqual(await kept(), later)
  as.options.tokenFailures = [
    { status: 503, body: '' },
    { status: 503, body: '' },
  ]
  await assert.rejects(accessToken(context, refreshed), { failure: 'unknown' })
  assert.deepEqual(await kept(), later)
  await change(context, { backoff: undefined })
  as.options.tokenFailures = [{ status: 400, body: { error: 'invalid_grant' } }]
  await assert.rejects(accessToken(context, refreshed), {
    code: 'refreshTokenRefused',
  })
  assert.deepEqual(await kept(), later)
  // A login starts the grant anew, keeping only what it does not decide.
  await login(as, context)
  const value = (await grantOf(context)).value as GrantValue
  assert.deepEqual(await kept(), later)
  assert.equal(value.loginRequired, undefined)
  assert.equal(value.backoff, undefined)
  assert.equal(value.inflight, undefined)
})

test('a client the server no longer knows is let go of before the grant says so', async (t) => {
  const { as, context } = await setUp(t)
  // With nothing to let go of (a client configured, not registered).
  const first = await login(as, context)
  as.options.tokenFailures = [{ status: 401, body: '' }]
  await assert.rejects(accessToken(context, first.accessToken), {
    code: 'clientUnknown',
  })
  const unsaid = (await grantOf(context)).value as GrantValue
  assert.equal(unsaid.loginRequired!.serverError, undefined)
  const tokens = await login(as, context)
  const order: string[] = []
  as.options.tokenFailures = [
    { status: 401, body: { error: 'invalid_client' } },
  ]
  await assert.rejects(
    accessToken(
      {
        ...context,
        clientRefused: async () => {
          order.push(
            String(
              ((await grantOf(context)).value as GrantValue).loginRequired,
            ),
          )
        },
      },
      tokens.accessToken,
    ),
    { code: 'clientUnknown' },
  )
  assert.deepEqual(order, ['undefined'])
  const value = (await grantOf(context)).value as GrantValue
  assert.equal(value.loginRequired!.code, 'clientUnknown')
  assert.equal(value.loginRequired!.serverError, 'invalid_client')
})

test('a holder that lost its lock uses what the new holder saved, or says what went wrong', async (t) => {
  const { as, context, record } = await setUp(t)
  const tokens = await login(as, context)
  const real = context.storage
  // The new holder's tokens, saved while this one slept.
  const theirs = {
    ...((await grantOf(context)).value as GrantValue),
    accessToken: 'theirs',
  }
  const lostLock = (saved: boolean): OAuthStorage => ({
    read: (r) => real.read(r),
    write: (r, v, g) => real.write(r, v, g),
    remove: (r, g) => real.remove(r, g),
    list: (k, m) => real.list(k, m),
    lock: async (r, fn) => {
      const kept = (await real.read(r))!
      if (saved) await real.write(r, theirs, kept.generation)
      const held: HeldLock = {
        signal: AbortSignal.abort(),
        check: async () => {
          throw new LockLostError('x')
        },
      }
      return fn(held)
    },
  })
  assert.equal(
    await accessToken(
      { ...context, storage: lostLock(true) },
      tokens.accessToken,
    ),
    'theirs',
  )
  // Lost, and nothing better saved: the loss is what the caller hears.
  const kept = await real.read(record)
  await real.write(
    record,
    { ...(kept!.value as GrantValue), accessToken: tokens.accessToken },
    kept!.generation,
  )
  await assert.rejects(
    accessToken({ ...context, storage: lostLock(false) }, tokens.accessToken),
    LockLostError,
  )
  // Any other failure of the store is passed on as it is.
  const broken: OAuthStorage = {
    ...lostLock(false),
    read: (r) => real.read(r),
    lock: async () => {
      // Even if a usable token appears meanwhile, a broken store is reported.
      const prior = (await real.read(record))!
      await real.write(record, theirs, prior.generation)
      throw new Error('disk gone')
    },
  }
  await assert.rejects(
    accessToken({ ...context, storage: broken }, tokens.accessToken),
    /disk gone/,
  )
})

test('a login is saved over whatever was there, and gives up only on a store that never settles', async (t) => {
  const { as, context } = await setUp(t)
  await login(as, context)
  const generation = await saveLogin(context, {
    accessToken: 'new',
    tokenType: 'Bearer',
  })
  assert.equal(
    ((await grantOf(context)).value as GrantValue).accessToken,
    'new',
  )
  assert.ok(generation > 1)
  let writes = 0
  const restless = {
    read: async () => ({ value: {}, generation: 1 }),
    write: async () => {
      writes++
      throw new OAuthConflictError(context.record, 1)
    },
  } as unknown as OAuthStorage
  await assert.rejects(
    saveLogin(
      { ...context, storage: restless },
      { accessToken: 'x', tokenType: 'Bearer' },
    ),
    OAuthConflictError,
  )
  assert.equal(writes, RACES)
  const failing = {
    read: async () => undefined,
    write: async () => {
      throw new Error('read-only')
    },
  } as unknown as OAuthStorage
  await assert.rejects(
    saveLogin(
      { ...context, storage: failing },
      { accessToken: 'x', tokenType: 'Bearer' },
    ),
    /read-only/,
  )
})

test('a refresh is planned for well before expiry, and not at all when it cannot happen', () => {
  const now = 1_000_000
  const grant = (
    expiresIn?: number,
    refreshToken: string | undefined = 'r',
    lifetime = 3600_000,
  ): GrantValue => ({
    clientId: 'c',
    tokenType: 'Bearer',
    accessToken: 'a',
    refreshToken,
    issuedAt: now + (expiresIn ?? 0) - lifetime,
    expiresAt: expiresIn === undefined ? undefined : now + expiresIn,
  })
  assert.equal(refreshIn(grant(3600_000), now), 3600_000 * 0.8)
  // Near the end: a minute before it wins over 80%.
  assert.equal(refreshIn(grant(100_000), now), 100_000 - EARLY)
  assert.equal(refreshIn(grant(30_000), now), 0)
  assert.equal(refreshIn(grant(-5), now), 0)
  // A token that lives two minutes or less is refreshed at half its life
  // at the latest, not at once.
  assert.equal(refreshIn(grant(30_000, 'r', 30_000), now), 15_000)
  assert.equal(refreshIn(grant(100_000, 'r', 100_000), now), 50_000)
  assert.equal(refreshIn(grant(undefined), now), undefined)
  assert.equal(refreshIn(grant(3600_000, ''), now), undefined)
  assert.ok(refreshIn(grant(3600_000))! <= 3600_000)
})

test('tokens are named in logs by a short one-way digest', () => {
  assert.equal(tokenName('secret-token'), tokenName('secret-token'))
  assert.equal(tokenName('secret-token').length, 12)
  assert.ok(!tokenName('secret-token').includes('secret'))
})

test('a token the server gave no expiry is used until the resource refuses it', async (t) => {
  const { as, context } = await setUp(t, { expiresIn: undefined })
  const tokens = await login(as, context)
  assert.equal(
    ((await grantOf(context)).value as GrantValue).expiresAt,
    undefined,
  )
  assert.equal(await accessToken(context), tokens.accessToken)
  assert.deepEqual(as.grants, {})
})

test('a refresh answer that says nothing of scope keeps the scope granted', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  as.options.tokenFailures = [
    { status: 200, body: { access_token: 'no-scope', token_type: 'Bearer' } },
  ]
  assert.equal(await accessToken(context, tokens.accessToken), 'no-scope')
  const value = (await grantOf(context)).value as GrantValue
  assert.equal(value.scope, tokens.scope)
  assert.equal(value.refreshToken, tokens.refreshToken)
})

test('a holder that lost its lock mid-refresh, or whose save lost the race, uses the new holder’s tokens', async (t) => {
  const { as, context, record } = await setUp(t)
  const tokens = await login(as, context)
  const real = context.storage
  const theirs = async () => {
    const kept = (await real.read(record))!
    await real.write(
      record,
      {
        ...(kept.value as GrantValue),
        inflight: undefined,
        accessToken: 'theirs',
        refreshToken: 'their-refresh',
      },
      kept.generation,
    )
  }
  // Told at its check that the lock is gone, after the new holder saved.
  const lost: OAuthStorage = {
    read: (r) => real.read(r),
    write: (r, v, g) => real.write(r, v, g),
    remove: (r, g) => real.remove(r, g),
    list: (k, m) => real.list(k, m),
    lock: (r, fn) =>
      real.lock(r, (held) =>
        fn({
          signal: held.signal,
          check: async () => {
            await theirs()
            throw new LockLostError('x')
          },
        }),
      ),
  }
  assert.equal(
    await accessToken({ ...context, storage: lost }, tokens.accessToken),
    'theirs',
  )
  // Its save of the new tokens found the grant moved on.
  const kept = (await real.read(record))!
  await real.write(
    record,
    {
      ...(kept.value as GrantValue),
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
    },
    kept.generation,
  )
  let writes = 0
  const raced: OAuthStorage = {
    ...lost,
    lock: (r, fn) => real.lock(r, fn),
    write: async (r, v, g) => {
      if (++writes === 2) await theirs()
      return real.write(r, v, g)
    },
  }
  assert.equal(
    await accessToken({ ...context, storage: raced }, tokens.accessToken),
    'theirs',
  )
})

test('a store that fails to keep refreshed tokens says so', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  const real = context.storage
  let writes = 0
  const full: OAuthStorage = Object.assign(Object.create(real), {
    write: async (r: OAuthRecord, v: unknown, g: number) => {
      if (++writes === 2) throw new Error('disk full')
      return real.write(r, v, g)
    },
  })
  await assert.rejects(
    accessToken({ ...context, storage: full }, tokens.accessToken),
    /disk full/,
  )
})

test('a refresh under way stops when its holder loses the lock', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  as.options.tokenFailures = [{ hang: true }]
  const real = context.storage
  const lost = new AbortController()
  let checks = 0
  const losing: OAuthStorage = Object.assign(Object.create(real), {
    lock: (r: OAuthRecord, fn: (held: HeldLock) => Promise<unknown>) =>
      real.lock(r, () =>
        fn({
          signal: lost.signal,
          check: async () => {
            if (++checks > 1) throw new LockLostError('x')
            setTimeout(() => lost.abort(new LockLostError('x')), 50)
          },
        }),
      ),
  })
  const began = Date.now()
  await assert.rejects(
    accessToken(
      { ...context, storage: losing, timeout: 10_000 },
      tokens.accessToken,
    ),
    LockLostError,
  )
  assert.ok(Date.now() - began < 5000)
})

test('a pause another process set while this one waited for the lock is kept to', async (t) => {
  const { as, context, record } = await setUp(t)
  const tokens = await login(as, context)
  const real = context.storage
  const paused: OAuthStorage = Object.assign(Object.create(real), {
    lock: async (r: OAuthRecord, fn: (held: HeldLock) => Promise<unknown>) => {
      const kept = (await real.read(record))!
      await real.write(
        record,
        {
          ...(kept.value as GrantValue),
          backoff: {
            until: Date.now() + 60_000,
            failures: 1,
            reason: 'theirs',
          },
        },
        kept.generation,
      )
      return real.lock(r, fn)
    },
  })
  await assert.rejects(
    accessToken({ ...context, storage: paused }, tokens.accessToken),
    { failure: 'transient', message: /after it failed: theirs$/ },
  )
  assert.equal(as.grants.refresh_token, undefined)
})

test('a grant given less, or something else, than is configured now needs a login, which is never kept', async (t) => {
  const { as, context } = await setUp(t)
  const asked = {
    scope: 'read',
    authorizationParams: { prompt: 'consent', audience: 'api' },
    clientMetadataUrl: 'https://c.example/id',
  }
  const tokens = await login(as, { ...context, requested: asked })
  const kept = (await grantOf(context)).value as GrantValue
  assert.deepEqual(kept.requested, asked)
  await change(context, { scope: 'read write' })
  // As asked, in any order, or asking for less: the token is used.
  const same = {
    ...asked,
    authorizationParams: { audience: 'api', prompt: 'consent' },
  }
  assert.equal(
    await accessToken({ ...context, requested: same }),
    tokens.accessToken,
  )
  assert.equal(
    await accessToken({ ...context, requested: { ...same, scope: ' write' } }),
    tokens.accessToken,
  )
  const changed = async (requested: GrantRequest, reason: RegExp) => {
    await assert.rejects(
      accessToken({ ...context, requested }),
      (error: unknown) => {
        assert.ok(error instanceof LoginRequiredError)
        assert.equal(error.code, 'requestChanged')
        assert.match(error.reason, reason)
        return true
      },
    )
  }
  await changed(
    { ...same, scope: 'read  admin ops' },
    /lacks the scopes admin ops, which are configured now/,
  )
  await changed(
    { ...same, authorizationParams: { audience: 'other', prompt: 'consent' } },
    /authorizationParams changed/,
  )
  await changed(
    { ...same, authorizationParams: undefined },
    /authorizationParams changed/,
  )
  await changed(
    { ...same, clientMetadataUrl: undefined },
    /clientMetadataUrl changed/,
  )
  // Never kept: the grant still serves a gateway configured as before.
  assert.equal(
    ((await grantOf(context)).value as GrantValue).loginRequired,
    undefined,
  )
  assert.equal(
    await accessToken({ ...context, requested: same }),
    tokens.accessToken,
  )
  // Only what is known on both sides counts: scopes the server did not
  // say are not missing, and a grant whose login did not say what it asked
  // for is compared by scope only.
  await change(context, { scope: undefined, requested: undefined })
  assert.equal(
    await accessToken({
      ...context,
      requested: { scope: 'admin', authorizationParams: { x: 'y' } },
    }),
    tokens.accessToken,
  )
  assert.equal(await accessToken(context), tokens.accessToken)
})

test('a refresh that finds the request changed meanwhile says so, by the same check', async (t) => {
  const { as, context } = await setUp(t)
  await login(as, { ...context, requested: { scope: 'read' } })
  await change(context, { ...ending(0), scope: 'read' })
  await assert.rejects(
    accessToken({ ...context, requested: { scope: 'read write' } }),
    (error: unknown) =>
      error instanceof LoginRequiredError && error.code === 'requestChanged',
  )
  assert.equal(as.grants.refresh_token, undefined)
})

// The client_credentials grant: a client that is its own account.

const clientSetUp = async (
  t: TestContext,
  options: OAuthServerOptions = {},
) => {
  const setup = await setUp(t, { clients: { svc: 's3cret' }, ...options })
  const context: GrantContext = {
    ...setup.context,
    client: { clientId: 'svc', clientSecret: 's3cret' },
    resource: setup.as.resource,
    scope: 'read write',
    requested: { scope: 'read write' },
  }
  return { ...setup, context }
}

const tokenForms = (as: OAuthServer) =>
  as.requests
    .filter((one) => one.path.endsWith('/token'))
    .map((one) => new URLSearchParams(one.body))

test('a client gets its own token, asked for once and then kept', async (t) => {
  const { as, context } = await clientSetUp(t)
  const token = await clientToken(context)
  assert.ok(as.valid.has(token))
  assert.deepEqual(as.grants, { client_credentials: 1 })
  const [form] = tokenForms(as)
  assert.equal(form.get('grant_type'), 'client_credentials')
  assert.equal(form.get('scope'), 'read write')
  assert.equal(form.get('resource'), as.resource)
  const kept = (await grantOf(context)).value as GrantValue
  assert.equal(kept.accessToken, token)
  assert.equal(kept.clientId, 'svc')
  assert.equal(kept.tokenType, 'Bearer')
  assert.equal(kept.refreshToken, undefined)
  assert.deepEqual(kept.requested, { scope: 'read write' })
  assert.equal(await clientToken(context), token)
  // A token refused before, not this one, changes nothing.
  assert.equal(await clientToken(context, 'an-older-one'), token)
  assert.deepEqual(as.grants, { client_credentials: 1 })
})

test('a client token that is ending, refused or asked for otherwise is asked for again', async (t) => {
  const { as, context } = await clientSetUp(t)
  const first = await clientToken(context)
  await change(context, ending(30_000))
  const second = await clientToken(context)
  assert.notEqual(second, first)
  const third = await clientToken(context, second)
  assert.notEqual(third, second)
  assert.equal(as.grants.client_credentials, 3)
  // Asked for with other scopes or parameters now.
  const fourth = await clientToken({
    ...context,
    scope: 'read',
    requested: { scope: 'read' },
  })
  assert.notEqual(fourth, third)
  const audience = { scope: 'read', authorizationParams: { audience: 'api' } }
  const fifth = await clientToken({
    ...context,
    scope: 'read',
    requested: audience,
  })
  assert.notEqual(fifth, fourth)
  assert.equal(as.grants.client_credentials, 5)
  // The parameters go with the request, which they cannot take over.
  const form = tokenForms(as).at(-1)!
  assert.equal(form.get('audience'), 'api')
  const sneaky = {
    scope: 'read',
    authorizationParams: { audience: 'api', grant_type: 'password' },
  }
  await clientToken({ ...context, scope: 'read', requested: sneaky })
  assert.equal(tokenForms(as).at(-1)!.get('grant_type'), 'client_credentials')
  // The same again, in any order: kept.
  const kept = await clientToken({
    ...context,
    scope: 'read',
    requested: {
      authorizationParams: { grant_type: 'password', audience: 'api' },
      scope: 'read',
    },
  })
  assert.equal(as.grants.client_credentials, 6)
  assert.equal(kept, ((await grantOf(context)).value as GrantValue).accessToken)
})

test('a client token with exactly its margin left is still used; a moment less, and it is asked for again', async (t) => {
  const { as, context } = await clientSetUp(t)
  const first = await clientToken(context)
  // The clock stands still, so the margin left is exact.
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await change(context, { issuedAt: now - 3600_000, expiresAt: now + EARLY })
  assert.equal(await clientToken(context), first)
  assert.equal(as.grants.client_credentials, 1)
  now += 1
  assert.notEqual(await clientToken(context), first)
  assert.equal(as.grants.client_credentials, 2)
})

test("a client's grant is kept under one key for what it asks, however it is spelled, in every version", () => {
  const key = requestKey({
    scope: 'write read',
    authorizationParams: { b: '2', a: '1' },
  })
  // The key names the grant's file: a version that spelled it otherwise
  // would not find the grants kept before it.
  assert.equal(key, '026f1d80a2b99985c77d3dc137e51618')
  assert.equal(
    requestKey({
      scope: ' read  write read ',
      authorizationParams: { a: '1', b: '2' },
    }),
    key,
  )
  // Scopes are words: two are not one run together.
  assert.notEqual(requestKey({ scope: 'a b' }), requestKey({ scope: 'ab' }))
  assert.equal(requestKey({}), undefined)
})

test('a client granted less than it asked for keeps its token rather than asking at every request', async (t) => {
  const { as, context } = await clientSetUp(t)
  const first = await clientToken(context)
  await change(context, { scope: 'read' })
  assert.equal(await clientToken(context), first)
  assert.equal(as.grants.client_credentials, 1)
})

test('a client token with no expiry is used until the resource refuses it', async (t) => {
  const { as, context } = await clientSetUp(t, { expiresIn: undefined })
  const first = await clientToken(context)
  assert.equal(
    ((await grantOf(context)).value as GrantValue).expiresAt,
    undefined,
  )
  assert.equal(await clientToken(context), first)
  assert.notEqual(await clientToken(context, first), first)
  assert.equal(as.grants.client_credentials, 2)
})

test('many callers in one process ask for one client token', async (t) => {
  const { as, context } = await clientSetUp(t)
  let locks = 0
  const counted: GrantContext = {
    ...context,
    storage: Object.assign(Object.create(context.storage), {
      lock: (...args: Parameters<OAuthStorage['lock']>) => {
        locks++
        return context.storage.lock(...args)
      },
    }),
  }
  const tokens = await Promise.all(
    Array.from({ length: 10 }, () => clientToken(counted)),
  )
  assert.equal(new Set(tokens).size, 1)
  assert.equal(as.grants.client_credentials, 1)
  assert.equal(locks, 1)
})

const adapter = (store: FileOAuthStorage): OAuthStorage => ({
  read: store.read.bind(store),
  write: store.write.bind(store),
  remove: store.remove.bind(store),
  discard: store.discard.bind(store),
  list: store.list.bind(store),
  lock: store.lock.bind(store),
})

test('concurrent callers of one storage adapter share the client token request', async (t) => {
  const { as, context, storage } = await clientSetUp(t)
  const shared = { ...context, storage: adapter(storage) }
  const lock = t.mock.method(shared.storage, 'lock')
  const [first, second] = await Promise.all([
    clientToken(shared),
    clientToken(shared),
  ])
  assert.equal(first, second)
  assert.equal(as.grants.client_credentials, 1)
  assert.equal(lock.mock.callCount(), 1)
})

test('asking for a client token isolates distinct OAuth storage instances', async (t) => {
  const { as, context, storage, dir } = await clientSetUp(t)
  const first = { ...context, storage: adapter(storage) }
  const second = {
    ...context,
    storage: adapter(new FileOAuthStorage(join(dir, '..', 'other'))),
  }

  const token = await requestWhileAnotherFails(t, first, second, clientToken)
  const next = await clientToken(second, token)
  assert.notEqual(next, token)
  assert.equal(as.grants.client_credentials, 2)
})

test('processes asking for one client token at once ask the server once', async (t) => {
  const { as, context, dir } = await clientSetUp(t)
  const worker = join(import.meta.dirname, 'helpers', 'oauth-grant-worker.ts')
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      run(process.execPath, [
        '--import',
        'tsx',
        worker,
        dir,
        JSON.stringify(context.server),
        JSON.stringify(context.client),
        '',
        'client',
      ]),
    ),
  )
  const tokens = results.map((one) => one.stdout)
  assert.equal(new Set(tokens).size, 1, String(tokens))
  assert.equal(as.grants.client_credentials, 1)
  assert.ok(as.valid.has(tokens[0]))
})

test('a client token the server will not give is an error for every caller waiting, and the next one asks again', async (t) => {
  const { as, context } = await clientSetUp(t, {
    tokenFailures: [
      { status: 401, body: { error: 'invalid_client' } },
      { status: 503, body: { error: 'temporarily_unavailable' } },
    ],
  })
  const refused = await Promise.allSettled([
    clientToken(context),
    clientToken(context),
  ])
  for (const one of refused) {
    assert.equal(one.status, 'rejected')
    assert.ok(one.reason instanceof OAuthTokenError)
    assert.equal(one.reason.failure, 'invalidClient')
  }
  await assert.rejects(clientToken(context), (error: OAuthTokenError) => {
    assert.equal(error.failure, 'transient')
    return true
  })
  // Nothing was kept of either.
  assert.equal(await context.storage.read(context.record), undefined)
  assert.ok(as.valid.has(await clientToken(context)))
})

test('a client token kept by a newer supergateway is left as it is', async (t) => {
  const { as, context } = await clientSetUp(t)
  await clientToken(context)
  await change(context, { tokenType: 'DPoP' })
  await assert.rejects(clientToken(context), {
    name: 'OAuthStorageError',
    message: /written by a newer supergateway \(its tokens are DPoP\)/,
  })
  assert.equal(as.grants.client_credentials, 1)
})

test('a client token asked for while the lock was waited on is the one used', async (t) => {
  const { as, context } = await clientSetUp(t)
  // Another process holds the lock, and gets a token while this one waits.
  let release!: () => void
  let holding!: () => void
  const taken = new Promise<void>((resolve) => (holding = resolve))
  const held = context.storage.lock(context.record, async () => {
    holding()
    await new Promise<void>((resolve) => (release = resolve))
    const other = await requestTokens(context.server, context.client, {
      grant_type: 'client_credentials',
    })
    await saveLogin(context, other)
    return other.accessToken
  })
  await taken
  const waiting = clientToken(context)
  await delay(30)
  release()
  const theirs = await held
  assert.equal(await waiting, theirs)
  assert.equal(as.grants.client_credentials, 1)
})

test('a client token the server takes too long to give is given up on, as configured', async (t) => {
  const { as, context } = await clientSetUp(t, {
    tokenFailures: [{ hang: true }],
  })
  const started = Date.now()
  await assert.rejects(
    clientToken({ ...context, timeout: 200 }),
    (error: OAuthTokenError) => {
      assert.equal(error.failure, 'unknown')
      return true
    },
  )
  assert.ok(Date.now() - started < 5000)
  assert.equal(as.grants.hung, 1)
  // Not left in the way of the next.
  assert.ok(as.valid.has(await clientToken(context)))
})

test('a refresh paused after it failed says until when', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  as.options.tokenFailures = [{ status: 503 }]
  const before = Date.now()
  const failed = await accessToken(context, tokens.accessToken).then(
    () => assert.fail('it was refreshed'),
    (error: OAuthTokenError) => error,
  )
  const kept = (await grantOf(context)).value as GrantValue
  assert.equal(failed.retryAt, kept.backoff!.until)
  assert.ok(failed.retryAt! >= before + BACKOFF)
  // While paused, the same.
  const again = await accessToken(context, tokens.accessToken).then(
    () => assert.fail('it was refreshed'),
    (error: OAuthTokenError) => error,
  )
  assert.match(again.message, /Refreshing is paused until/)
  assert.equal(again.retryAt, kept.backoff!.until)
})

test('a refresh whose key cannot sign is the configuration’s failure: no pause is kept', async (t) => {
  const { as, context } = await setUp(t)
  await login(as, context)
  await change(context, ending(1000))
  // An RSA-PSS key held to SHA-512 cannot make PS256.
  const { privateKey } = generateKeyPairSync('rsa-pss', {
    modulusLength: 2048,
    hashAlgorithm: 'sha512',
    mgf1HashAlgorithm: 'sha512',
    saltLength: 64,
  })
  const signing: GrantContext = {
    ...context,
    client: {
      clientId: 'gw',
      authMethod: 'private_key_jwt',
      privateKey: clientKey(
        privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      ),
    },
  }
  await assert.rejects(accessToken(signing), ClientKeyError)
  assert.equal((await grantOf(context)).value.backoff, undefined)
  assert.deepEqual(as.grants, {})
})

test('at exactly their limits: a token with its margin left is used, a pause that ends now is over, and a refresh token that ends now has ended', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  // The clock stands still, so what is left is exact.
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await change(context, { issuedAt: now - 3600_000, expiresAt: now + EARLY })
  assert.equal(await accessToken(context), tokens.accessToken)
  assert.equal(as.grants.refresh_token, undefined)
  await change(context, { backoff: { until: now, failures: 1, reason: 'x' } })
  const next = await accessToken(context, tokens.accessToken)
  assert.notEqual(next, tokens.accessToken)
  assert.equal(as.grants.refresh_token, 1)
  await change(context, { refreshTokenExpiresAt: now })
  await assert.rejects(accessToken(context, next), {
    code: 'refreshTokenExpired',
  })
  assert.equal(as.grants.refresh_token, 1)
})

test('a grant whose refreshing is paused is refused without waiting for its lock', async (t) => {
  const { as, context } = await setUp(t)
  const tokens = await login(as, context)
  await change(context, {
    backoff: { until: Date.now() + 60_000, failures: 1, reason: 'down' },
  })
  const real = context.storage
  let locked = 0
  const counting: OAuthStorage = Object.assign(Object.create(real), {
    lock: (...args: Parameters<OAuthStorage['lock']>) => {
      locked++
      return real.lock(...args)
    },
  })
  await assert.rejects(
    accessToken({ ...context, storage: counting }, tokens.accessToken),
    { failure: 'transient', message: /after it failed: down$/ },
  )
  assert.equal(locked, 0)
})

test('a caller that gives up waiting for the lock uses the token its holder saved meanwhile', async (t) => {
  const { as, context, record } = await setUp(t)
  const tokens = await login(as, context)
  const real = context.storage
  // Another process refreshed and saved, and still holds the lock when
  // this one gives up on it.
  const busy: OAuthStorage = Object.assign(Object.create(real), {
    lock: async () => {
      const kept = (await real.read(record))!
      await real.write(
        record,
        {
          ...(kept.value as GrantValue),
          accessToken: 'saved-by-the-holder',
          issuedAt: Date.now(),
          expiresAt: Date.now() + 3600_000,
        },
        kept.generation,
      )
      throw new LockBusyError(`${record.kind}.lock`, 60000)
    },
  })
  assert.equal(
    await accessToken({ ...context, storage: busy }, tokens.accessToken),
    'saved-by-the-holder',
  )
})

test('a caller that gives up waiting for the lock, with no token saved meanwhile, is told the lock is busy', async (t) => {
  const { as, context, record } = await setUp(t)
  const tokens = await login(as, context)
  const real = context.storage
  // Another process holds the lock, and has saved nothing yet.
  const busy: OAuthStorage = Object.assign(Object.create(real), {
    lock: async () => {
      throw new LockBusyError(`${record.kind}.lock`, 60000)
    },
  })
  await assert.rejects(
    accessToken({ ...context, storage: busy }, tokens.accessToken),
    (error) =>
      error instanceof LockBusyError &&
      error.message === new LockBusyError(`${record.kind}.lock`, 60000).message,
  )
  // Nothing was written in its place.
  assert.equal(
    ((await real.read(record))!.value as GrantValue).accessToken,
    tokens.accessToken,
  )
})
