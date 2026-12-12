import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { getEventListeners, once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { EntryOAuth } from '../src/config/cliForEntry.js'
import type { OAuthSettings } from '../src/config/oauthSettings.js'
import { LockBusyError } from '../src/lib/fileLock.js'
import { LoginDenialError } from '../src/lib/loginDenial.js'
import { probing } from '../src/lib/serverHealth.js'
import type { GrantValue } from '../src/lib/oauthGrant.js'
import { OAuthHttpError } from '../src/lib/oauthHttp.js'
import type { LoginPrompt } from '../src/lib/oauthLogin.js'
import {
  defaultOAuthDir,
  FileOAuthStorage,
  OAuthConflictError,
  RACES,
  type OAuthRecord,
} from '../src/lib/oauthStorage.js'
import {
  challengeOf,
  localLogins,
  loginsOf,
  OPENS,
  signOut,
  UpstreamAuth,
} from '../src/lib/upstreamAuth.js'
import { upstreamFetch, type Fetch } from '../src/lib/upstreamFetch.js'
import {
  startOAuthServer,
  type OAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'
import { pendingTimers } from './helpers/own-timers.js'

// Signing in to a remote server for the requests sent to it: nothing until
// it asks, one login for every request that needs one, each request sent
// again at most once, and a denial with where to sign in when the user is
// slower than the client.

interface SetUp {
  as: OAuthServer
  auth: UpstreamAuth
  fetch: Fetch
  storage: FileOAuthStorage
  record: OAuthRecord
  /** The Authorization header of each request the MCP server got. */
  seen: (string | null)[]
  opened: string[]
  logs: string[]
  dir: string
}

interface Options {
  as?: OAuthServerOptions
  settings?: OAuthSettings
  problems?: string[]
  headers?: Record<string, string>
  /** Signs in at each address opened; true unless set. */
  signIn?: boolean
  /** How the MCP server answers a request, after the token check. */
  answer?: (
    token: string | undefined,
  ) => Response | undefined | Promise<Response | undefined>
  node?: string
  storage?: FileOAuthStorage
}

const challenge = (as: OAuthServer) =>
  `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp"`

// Where the authorization server sends the browser back to, and going there.
const browse = async (url: string) => {
  const res = await fetch(url, { redirect: 'manual' })
  await res.text()
  const back = await fetch(res.headers.get('location')!)
  await back.text()
}

const setUp = async (t: TestContext, o: Options = {}): Promise<SetUp> => {
  const as = await startOAuthServer({ clients: { gw: '' }, ...o.as })
  t.after(() => as.close())
  const dir = mkdtempSync(join(tmpdir(), 'upstream-auth-'))
  t.after(async () => {
    // A login still letting go of its locks first; Windows may hold a
    // folder a while after that, so the removal tries again, and what it
    // cannot remove of a temporary folder is left to the system.
    for (let i = 0; i < 300 && auth['running']; i++) await delay(10)
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const storage =
    o.storage ?? new FileOAuthStorage(join(dir, 'oauth'), { lock: { poll: 5 } })
  const seen: (string | null)[] = []
  const opened: string[] = []
  const logs: string[] = []
  // The MCP server: any token the authorization server considers valid.
  const send: Fetch = async (_input, init = {}) => {
    const header = new Headers(init.headers).get('authorization')
    seen.push(header)
    const token = header?.replace(/^Bearer /, '')
    const own = await o.answer?.(token)
    if (own) return own
    if (token && as.valid.has(token)) return new Response('ok')
    return new Response('no', {
      status: 401,
      headers: { 'www-authenticate': challenge(as) },
    })
  }
  const oauth: EntryOAuth = {
    settings: { clientId: 'gw', ...o.settings },
    problems: o.problems ?? [],
    server: 'remote',
  }
  const auth = new UpstreamAuth({
    url: new URL(as.resource),
    headers: o.headers ?? {},
    logger: { info: () => {}, error: (...args) => logs.push(args.join(' ')) },
    oauth,
    storage,
    node: o.node,
    openBrowser: async (url) => {
      opened.push(url)
      if (o.signIn ?? true) void browse(url).catch(() => {})
      return true
    },
  })
  return {
    as,
    auth,
    fetch: auth.wrap(send),
    storage,
    record: {
      kind: 'grant',
      key: { principal: 'local', issuer: as.issuer, resource: as.resource },
    },
    seen,
    opened,
    logs,
    dir,
  }
}

const grantOf = async (setup: SetUp) =>
  (await setup.storage.read(setup.record))?.value as GrantValue | undefined

// The running login's address, once it has one (a slow store shows it after
// the request has stopped waiting).
const addressOf = async (setup: SetUp) => {
  for (let i = 0; i < 1000 && !setup.auth['running']?.prompt; i++)
    await delay(10)
  return setup.auth['running']!.prompt!.url
}

// Until the running login has ended.
const loginEnded = async (setup: SetUp) => {
  for (let i = 0; i < 1000 && setup.auth['running']; i++) await delay(10)
  assert.equal(setup.auth['running'], undefined)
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

test('a server that never asks for a token is sent none, and nothing is looked up', async (t) => {
  const setup = await setUp(t, { answer: () => new Response('ok') })
  const response = await setup.fetch(setup.as.resource, {
    method: 'POST',
    body: '{}',
  })
  assert.equal(response.status, 200)
  assert.deepEqual(setup.seen, [null])
  assert.equal(setup.as.requests.length, 0)
  assert.equal(await grantOf(setup), undefined)
})

test('a 401 starts a login, and the request is sent again with its token, which later requests are sent from the start', async (t) => {
  const setup = await setUp(t)
  const response = await setup.fetch(setup.as.resource, {
    method: 'POST',
    body: '{}',
  })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'ok')
  assert.equal(setup.opened.length, 1)
  assert.equal(setup.seen.length, 2)
  assert.equal(setup.seen[0], null)
  const grant = (await grantOf(setup))!
  assert.equal(setup.seen[1], `Bearer ${grant.accessToken}`)
  // What it was asked for, as configured: nothing was.
  assert.deepEqual(grant.requested, {})
  assert.equal((await setup.auth['context']()).scope, undefined)
  const reads = t.mock.method(setup.auth as any, 'grant')
  await setup.auth['using'](grant.accessToken)
  assert.equal(reads.mock.callCount(), 0)
  reads.mock.restore()
  assert.match(
    setup.logs.join('\n'),
    /remote: sign in to http:\/\/127\.0\.0\.1:\d+: open http/,
  )
  await setup.fetch(setup.as.resource, { method: 'POST', body: '{}' })
  assert.equal(setup.seen.length, 3)
  assert.equal(setup.seen[2], `Bearer ${grant.accessToken}`)
  assert.equal(setup.opened.length, 1)
})

test('a token the server stops taking is refreshed once, and the request sent again', async (t) => {
  const setup = await setUp(t)
  await setup.fetch(setup.as.resource)
  const first = (await grantOf(setup))!.accessToken
  setup.as.valid.delete(first)
  const response = await setup.fetch(setup.as.resource)
  assert.equal(response.status, 200)
  assert.equal(setup.as.grants.refresh_token, 1)
  const second = (await grantOf(setup))!.accessToken
  assert.notEqual(second, first)
  assert.deepEqual(setup.seen.slice(-2), [
    `Bearer ${first}`,
    `Bearer ${second}`,
  ])
  assert.equal(setup.opened.length, 1)
})

test('requests that need a login at once share one', async (t) => {
  const setup = await setUp(t)
  const answers = await Promise.all(
    [1, 2, 3].map(() => setup.fetch(setup.as.resource)),
  )
  assert.deepEqual(
    answers.map((one) => one.status),
    [200, 200, 200],
  )
  assert.equal(setup.opened.length, 1)
  assert.equal(setup.as.grants.authorization_code, 1)
})

test('a request waits for a login at most loginWait, then is told where to sign in, and the login goes on', async (t) => {
  const setup = await setUp(t, {
    signIn: false,
    // Long enough for the address to be known, on a slow machine too.
    settings: { loginWait: 2000 },
  })
  let denial: LoginDenialError | undefined
  await assert.rejects(setup.fetch(setup.as.resource), (error) => {
    denied(
      'loginRequired',
      /^MCP error -31401: Login required: sign in to .* for remote: open http/,
    )(error)
    denial = error as LoginDenialError
    return true
  })
  const { denial: said } = denial!
  assert.equal(said.url, setup.opened[0])
  assert.equal(said.server, 'remote')
  assert.equal(said.issuer, setup.as.issuer)
  assert.equal(said.resource, setup.as.resource)
  assert.ok(Date.parse(said.expiresAt!) > Date.now())
  assert.equal(said.userCode, undefined)
  await browse(said.url!)
  for (let i = 0; i < 200 && !(await grantOf(setup)); i++) await delay(10)
  const response = await setup.fetch(setup.as.resource)
  assert.equal(response.status, 200)
  assert.equal(setup.opened.length, 1)
})

test('a device login is told with its code and the page with the code filled in', async (t) => {
  const setup = await setUp(t, {
    // Long enough for the code to be known, on a slow machine too.
    settings: { loginMethod: 'device', loginWait: 2000 },
  })
  await assert.rejects(setup.fetch(setup.as.resource), (error) => {
    denied(
      'loginRequired',
      /open http.*\/activate and enter ABCD-EFGH/,
      'notLoggedIn',
    )(error)
    const { denial } = error as LoginDenialError
    assert.equal(denial.userCode, 'ABCD-EFGH')
    assert.match(denial.url!, /activate\?user_code=ABCD-EFGH$/)
    return true
  })
  assert.match(setup.logs.join('\n'), /and enter ABCD-EFGH/)
  assert.equal(setup.opened.length, 0)
  setup.as.approveDevices()
  for (let i = 0; i < 300 && !(await grantOf(setup)); i++) await delay(10)
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
})

test('a request told before the address is known says where to look', async (t) => {
  const setup = await setUp(t, { settings: { loginWait: 1 }, signIn: false })
  // Discovery is done; the login has not shown anything within 1 ms.
  await assert.rejects(setup.fetch(setup.as.resource), (error) => {
    const { denial } = error as LoginDenialError
    if (denial.url === undefined) {
      assert.match(denial.message, /the address is in the gateway's log/)
      assert.equal(denial.expiresAt, undefined)
    }
    return true
  })
})

test('a fixed header keeps a tool refusal intact even with client-owned oauth settings', async (t) => {
  const headers = { aUtHoRiZaTiOn: 'Bearer kept' }
  const setup = await setUp(t, { headers, signIn: false })
  // Check explicit login first. A missing conflict check must fail here
  // without starting a device flow and waiting for a user.
  await assert.rejects(
    setup.auth.loginNow({
      method: 'device',
      onPrompt: () => {},
      send: async () => {
        throw new Error('unexpected discovery with fixed credentials')
      },
    }),
    /"oauth" and an Authorization header .* both set for remote/,
  )
  const refusal = await setup.fetch(setup.as.resource, { headers })
  assert.equal(refusal.status, 401)
  assert.equal(await refusal.text(), 'no')
  assert.deepEqual(setup.seen, ['Bearer kept'])
  assert.deepEqual(setup.opened, [])
  assert.equal(setup.as.requests.length, 0)
})

test('what is wrong with the settings is said when a login would start, and nothing is asked of anyone', async (t) => {
  const cases: [Options, RegExp][] = [
    [
      { problems: ['mcpServers.x.oauth.xaa is not supported'] },
      /xaa is not supported/,
    ],
    [{ settings: { loginMethod: 'paste' } }, /needs a terminal to paste into/],
    [{ node: '18.20.0' }, /needs Node 20 or later/],
  ]
  for (const [options, message] of cases) {
    const setup = await setUp(t, options)
    await assert.rejects(
      setup.fetch(setup.as.resource),
      denied('loginFailed', message),
    )
    assert.equal(setup.as.requests.length, 0, String(message))
  }
  // Node 20 itself is enough.
  const twenty = await setUp(t, { node: '20.0.0' })
  assert.equal((await twenty.fetch(twenty.as.resource)).status, 200)
})

test('a login that cannot work is not started again; one that failed for now is', async (t) => {
  // No client configured, and none can register.
  const lasting = await setUp(t, {
    as: { registration: false },
    settings: { clientId: undefined },
  })
  await assert.rejects(
    lasting.fetch(lasting.as.resource),
    denied('loginFailed', /does not let clients register/),
  )
  const asked = lasting.as.requests.length
  await assert.rejects(
    lasting.fetch(lasting.as.resource),
    denied('loginFailed', /does not let clients register/),
  )
  assert.equal(lasting.as.requests.length, asked)

  // One that cannot work as configured: not tried again either.
  const reserved = await setUp(t, {
    settings: { authorizationParams: { state: 'mine' } },
  })
  for (let again = 0; again < 2; again++)
    await assert.rejects(
      reserved.fetch(reserved.as.resource),
      denied('loginFailed', /authorizationParams cannot set state/),
    )
  assert.equal(
    reserved.as.requests.filter((one) => one.path.includes('/.well-known/'))
      .length,
    reserved.as.requests.length,
  )
  assert.equal(reserved.opened.length, 0)
  // Said until a restart, as what no login mends.
  assert.match(
    String(reserved.auth.status().error),
    /authorizationParams cannot set state/,
  )

  // The user turned it down: asked again by the next request.
  const later = await setUp(t, { as: { deny: true } })
  await assert.rejects(
    later.fetch(later.as.resource),
    denied('loginFailed', /denied|turned/i),
  )
  later.as.options.deny = false
  // The denied login's pending record is let go: a new one starts.
  assert.equal((await later.fetch(later.as.resource)).status, 200)
  assert.equal(later.opened.length, 2)
})

test('the server failing to answer is not a lasting failure', async (t) => {
  const setup = await setUp(t, {
    as: { tokenFailures: [{ status: 500, body: { error: 'server_error' } }] },
  })
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginFailed'))
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  // Nor its registration endpoint, busy or failing just then.
  for (const status of [429, 503]) {
    const registering = await setUp(t, {
      settings: { clientId: undefined },
      as: { registrationChange: () => ({ status, body: {} }) },
    })
    await assert.rejects(
      registering.fetch(registering.as.resource),
      denied(
        'loginFailed',
        /The registration endpoint at .* answered \d+: try again later/,
        'unavailable',
      ),
    )
    registering.as.options.registrationChange = undefined
    assert.equal((await registering.fetch(registering.as.resource)).status, 200)
  }
  // Nor its answer to the redirect, that it could not sign anyone in then.
  for (const error of ['server_error', 'temporarily_unavailable']) {
    const answering = await setUp(t, { as: { authorizeError: error } })
    await assert.rejects(
      answering.fetch(answering.as.resource),
      denied('loginFailed', new RegExp(error)),
    )
    answering.as.options.authorizeError = undefined
    assert.equal((await answering.fetch(answering.as.resource)).status, 200)
  }
})

test('a refusal that came back in the redirect is not a lasting failure: any client given the address could have sent it', async (t) => {
  for (const error of ['invalid_scope', 'unauthorized_client']) {
    const setup = await setUp(t, { as: { authorizeError: error } })
    await assert.rejects(
      setup.fetch(setup.as.resource),
      denied('loginFailed', new RegExp(`did not sign you in \\(${error}\\)`)),
    )
    setup.as.options.authorizeError = undefined
    assert.equal((await setup.fetch(setup.as.resource)).status, 200)
    assert.equal(setup.opened.length, 2)
  }
})

test('browsers stop opening after three logins nobody completed, until one does', async (t) => {
  const setup = await setUp(t, {
    signIn: false,
    // Long enough for a slow machine: each login here ends by the user.
    settings: { loginWait: 1, loginTimeout: 30_000 },
  })
  const pending: OAuthRecord = { kind: 'pending', key: setup.record.key }
  // The user turns each login down: none completed.
  setup.as.options.deny = true
  const unanswered = async () => {
    await assert.rejects(setup.fetch(setup.as.resource))
    await browse(await addressOf(setup))
    await loginEnded(setup)
    // Not resumed, so it would open anew.
    const kept = await setup.storage.read(pending)
    if (kept) await setup.storage.remove(pending, kept.generation)
  }
  // Past the brake more than once: it is said once, when it first holds.
  for (let i = 0; i < OPENS + 3; i++) await unanswered()
  assert.equal(setup.opened.length, OPENS)
  assert.equal(
    setup.logs.filter((line) => /not opening a browser again/.test(line))
      .length,
    1,
  )
})

test('a token the server refuses right after the login is said to be refused, and not asked for again', async (t) => {
  const setup = await setUp(t, {
    // Refuses every token, issued or not.
    answer: () =>
      new Response('no', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
      }),
  })
  await assert.rejects(
    setup.fetch(setup.as.resource, { method: 'POST', body: '{}' }),
    denied(
      'tokenRejected',
      /refused the token .* issued for it \(resource http.*\/mcp, scopes as the server chose\): check "resource"/,
    ),
  )
  assert.equal(setup.as.grants.authorization_code, 1)
  assert.equal(setup.as.grants.refresh_token, 1)
  const sent = setup.seen.length
  await assert.rejects(setup.fetch(setup.as.resource), (error) => {
    denied('tokenRejected', undefined, 'tokenRejected')(error)
    const { denial } = error as LoginDenialError
    assert.equal(denial.issuer, setup.as.issuer)
    assert.equal(denial.resource, setup.as.resource)
    return true
  })
  assert.equal(setup.seen.length, sent + 1)
  assert.equal(setup.as.grants.refresh_token, 1)
  assert.equal(setup.opened.length, 1)
})

test('a 403 for scope signs in again, for the scopes it names as well', async (t) => {
  let first: string | undefined
  const setup = await setUp(t, {
    settings: { scopes: 'read' },
    answer: (token) => {
      if (!token) return undefined
      first ??= token
      if (token !== first) return undefined
      return new Response('no', {
        status: 403,
        headers: {
          'www-authenticate':
            'Bearer error="insufficient_scope", scope="admin"',
        },
      })
    },
  })
  setup.as.options.scopes = ['read', 'admin']
  const response = await setup.fetch(setup.as.resource)
  assert.equal(response.status, 200)
  const asked = setup.opened.map((url) =>
    new URL(url).searchParams.get('scope'),
  )
  assert.deepEqual(asked, ['read', 'read admin'])
  // A 403 for anything else is the server's answer.
  const other = await setUp(t, {
    answer: () => new Response('no', { status: 403 }),
  })
  assert.equal((await other.fetch(other.as.resource)).status, 403)
  assert.equal(other.opened.length, 0)
  // A 401 naming scopes asks for what is configured: only a step-up adds.
  const named = await setUp(t, {
    settings: { scopes: 'read' },
    answer: (token) =>
      token
        ? undefined
        : new Response('no', {
            status: 401,
            headers: {
              'www-authenticate': `${challenge(named.as)}, scope="admin"`,
            },
          }),
  })
  assert.equal((await named.fetch(named.as.resource)).status, 200)
  assert.equal(new URL(named.opened[0]).searchParams.get('scope'), 'read')
})

test('a grant given less than is configured now needs a login, asked for all of it', async (t) => {
  const setup = await setUp(t, { settings: { scopes: 'read' } })
  await setup.fetch(setup.as.resource)
  const wider = await setUp(t, {
    settings: { scopes: ['read', 'write'] },
    storage: setup.storage,
  })
  // The same server's grant: the second setup's server is another, so
  // point it at the first.
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: {
      settings: { clientId: 'gw', scopes: ['read', 'write'] },
      problems: [],
      server: 'remote',
    },
    storage: setup.storage,
    openBrowser: async (url) => {
      wider.opened.push(url)
      void browse(url)
      return true
    },
  })
  const send: Fetch = async (_input, init = {}) => {
    const token = new Headers(init.headers).get('authorization')?.slice(7)
    return token && setup.as.valid.has(token)
      ? new Response('ok')
      : new Response('no', {
          status: 401,
          headers: { 'www-authenticate': challenge(setup.as) },
        })
  }
  assert.equal((await auth.wrap(send)(setup.as.resource)).status, 200)
  assert.equal(new URL(wider.opened[0]).searchParams.get('scope'), 'read write')
  assert.deepEqual((await grantOf(setup))!.requested, { scope: 'read write' })
})

test('a request whose body cannot be sent twice is answered as it came', async (t) => {
  const setup = await setUp(t)
  const response = await setup.fetch(setup.as.resource, {
    method: 'POST',
    body: new ReadableStream(),
    duplex: 'half',
  } as RequestInit)
  assert.equal(response.status, 401)
  assert.equal(setup.as.requests.length, 0)
})

test('metadata that cannot be found fails the login, and is looked for again next time', async (t) => {
  const setup = await setUp(t)
  setup.auth['options'].oauth.settings.authServerMetadataUrl =
    `${setup.as.origin}/nothing`
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginFailed', undefined, 'loginFailed'),
  )
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginFailed'))
  // Twice: the resource's metadata was asked for each time.
  assert.equal(
    setup.as.requests.filter((one) => one.path.includes('protected-resource'))
      .length,
    2,
  )
  assert.equal(setup.auth.status().code, 'loginFailed')
})

test('metadata that cannot be reached fails the request as a server that cannot be reached does, says nobody must sign in, and is looked for again', async (t) => {
  const setup = await setUp(t, {
    settings: { authServerMetadataUrl: 'http://127.0.0.1:1/nothing' },
  })
  const unreachable = (error: Error) =>
    error instanceof OAuthHttpError &&
    error.unreachable &&
    !(error instanceof LoginDenialError)
  await assert.rejects(setup.fetch(setup.as.resource), unreachable)
  await assert.rejects(setup.fetch(setup.as.resource), unreachable)
  assert.equal(
    setup.as.requests.filter((one) => one.path.includes('protected-resource'))
      .length,
    2,
  )
  // Down for now: nothing to mend. But the server asked, and nothing is
  // kept for it: nobody is signed in, reachable or not. The resource its
  // metadata named is known.
  assert.deepEqual(setup.auth.status(), {
    state: 'loginRequired',
    code: 'notLoggedIn',
    resource: setup.as.resource,
  })
  // What is kept decides: another server's grant, a client's of its own,
  // or a login under way, is not one; one under the resource its metadata
  // named (its origin) may be, and whether it is still good cannot be told.
  const value = {
    accessToken: 'at',
    tokenType: 'Bearer',
    clientId: 'gw',
    issuedAt: Date.now(),
  }
  const down = { authServerMetadataUrl: 'http://127.0.0.1:1/nothing' }
  const svc = { ...down, grant: 'client_credentials', clientId: 'svc' }
  for (const [records, state, settings] of [
    [
      [
        { kind: 'grant', resource: '/other' },
        { kind: 'grant', resource: '', clientId: 'svc' },
        { kind: 'pending', resource: '' },
      ],
      { state: 'loginRequired', code: 'notLoggedIn' },
      down,
    ],
    [[{ kind: 'grant', resource: '' }], { state: 'none' }, down],
    // A client that is its own account: only its own client's.
    [
      [{ kind: 'grant', resource: '' }],
      { state: 'loginRequired', code: 'notLoggedIn' },
      svc,
    ],
    [
      [{ kind: 'grant', resource: '', clientId: 'svc' }],
      { state: 'none' },
      svc,
    ],
  ] as const) {
    const kept = await setUp(t, { settings })
    const origin = new URL(kept.as.resource).origin
    for (const { kind, resource, ...more } of records)
      await kept.storage.write(
        {
          kind,
          key: {
            principal: 'local',
            issuer: kept.as.issuer,
            resource: `${origin}${resource}`,
            ...more,
          },
        },
        value,
        0,
      )
    await assert.rejects(kept.fetch(kept.as.resource), unreachable)
    assert.deepEqual(
      kept.auth.status(),
      { ...state, resource: kept.as.resource },
      JSON.stringify(records),
    )
  }
})

test('an authorization server configured that the resource does not name is warned about, and used', async (t) => {
  const setup = await setUp(t, {
    as: {
      prmChange: (prm) => ({
        ...prm,
        authorization_servers: [
          'https://other.example',
          'https://second.example',
        ],
      }),
    },
  })
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: { 'x-access': 'pass' },
    logger: {
      info: () => {},
      error: (...args) => setup.logs.push(args.join(' ')),
    },
    oauth: {
      settings: {
        clientId: 'gw',
        authServerMetadataUrl: `${setup.as.origin}/.well-known/oauth-authorization-server`,
      },
      problems: [],
      server: 'remote',
    },
    storage: setup.storage,
    openBrowser: async (url) => {
      void browse(url)
      return true
    },
  })
  const send: Fetch = async (_input, init = {}) => {
    const token = new Headers(init.headers).get('authorization')?.slice(7)
    return token && setup.as.valid.has(token)
      ? new Response('ok')
      : new Response('no', {
          status: 401,
          headers: { 'www-authenticate': challenge(setup.as) },
        })
  }
  assert.equal((await auth.wrap(send)(setup.as.resource)).status, 200)
  assert.match(
    setup.logs.join('\n'),
    /the authorization server configured, http.*, is not one http.*\/mcp names \(https:\/\/other\.example, https:\/\/second\.example\)/,
  )
  // The configured headers went to the MCP server's own origin, for its
  // metadata; never Authorization.
  const prm = setup.as.requests.find((one) =>
    one.path.includes('protected-resource'),
  )!
  assert.equal(prm.headers['x-access'], 'pass')
})

test('a client secret in a file is read when it is used', async (t) => {
  const setup = await setUp(t, { as: { clients: { gw: 'sekret' } } })
  const file = join(setup.dir, 'secret')
  writeFileSync(file, 'sekret\n')
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: {
      settings: { clientId: 'gw', clientSecretFile: file },
      problems: [],
      server: 'remote',
    },
    storage: setup.storage,
    openBrowser: async (url) => {
      void browse(url)
      return true
    },
  })
  const send: Fetch = async (_input, init = {}) => {
    const token = new Headers(init.headers).get('authorization')?.slice(7)
    return token && setup.as.valid.has(token)
      ? new Response('ok')
      : new Response('no', {
          status: 401,
          headers: { 'www-authenticate': challenge(setup.as) },
        })
  }
  assert.equal((await auth.wrap(send)(setup.as.resource)).status, 200)
})

test('a refresh uses the client registered for the grant, and forgets it when the server no longer knows it', async (t) => {
  const setup = await setUp(t, { settings: { clientId: undefined } })
  await setup.fetch(setup.as.resource)
  const grant = (await grantOf(setup))!
  assert.match(grant.clientId, /^dyn-/)
  setup.as.valid.delete(grant.accessToken)
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  const refresh = setup.as.requests.filter(
    (one) => one.path === '/token' && one.body.includes('refresh_token'),
  )
  assert.equal(refresh.length, 1)
  assert.match(refresh[0].body, new RegExp(`client_id=${grant.clientId}`))
  // Forgotten by the server: the registration goes, and a login registers
  // anew.
  setup.as.valid.clear()
  setup.as.options.tokenFailures = [
    { status: 401, body: { error: 'invalid_client' } },
  ]
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  const now = (await grantOf(setup))!
  assert.notEqual(now.clientId, grant.clientId)
  assert.equal(setup.opened.length, 2)
})

test('a grant written by a newer version is a failure to sign in, and is left as it is', async (t) => {
  const setup = await setUp(t)
  await setup.fetch(setup.as.resource)
  const kept = (await setup.storage.read(setup.record))!
  await setup.storage.write(
    setup.record,
    { ...(kept.value as object), tokenType: 'DPoP' },
    kept.generation,
  )
  setup.as.valid.clear()
  const sent = setup.seen.length
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied(
      'loginFailed',
      /remote: the token store: The grant was written by a newer supergateway/,
    ),
  )
  // Said before anything is sent: the store failed, not the server.
  assert.equal(setup.seen.length, sent)
  assert.equal(
    ((await grantOf(setup)) as unknown as { tokenType: string }).tokenType,
    'DPoP',
  )
})

test('a registration written by a newer version is left as it is, and signing in as one made for this process only is said in the log', async (t) => {
  // One redirect for both logins, so both look for the same registration.
  const free = createServer().listen(0, '127.0.0.1')
  await once(free, 'listening')
  const callbackPort = (free.address() as AddressInfo).port
  await new Promise((done) => free.close(done))
  const setup = await setUp(t, {
    settings: { clientId: undefined, callbackPort },
  })
  await setup.fetch(setup.as.resource)
  const kept = (await setup.storage.read(setup.record))!
  await setup.storage.remove(setup.record, kept.generation)
  const dir = join(setup.dir, 'oauth')
  const [name] = readdirSync(dir).filter((one) => one.startsWith('client-'))
  const path = join(dir, name)
  writeFileSync(
    path,
    JSON.stringify({
      ...JSON.parse(readFileSync(path, 'utf8')),
      format: 2,
      requires: ['somethingNew'],
    }),
  )
  setup.as.valid.clear()
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(
    setup.logs.filter((one) =>
      one.includes(
        'as a client registered for this process only: the one kept for',
      ),
    ).length,
    1,
  )
})

test('a grant is kept under its issuer without a trailing slash, and signed in, refreshed and said at the server that spells it with one', async (t) => {
  // Its metadata says its issuer ends in a slash, as Auth0's does.
  const setup = await setUp(t, { as: { issuerSlash: true } })
  assert.match(setup.as.issuer, /\/$/)
  setup.auth['options'].oauth.settings.issuer = setup.as.issuer
  setup.as.options.prmChange = (prm) => ({
    ...prm,
    authorization_servers: [setup.as.issuer.slice(0, -1)],
  })
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  const record = {
    kind: 'grant' as const,
    key: { ...setup.record.key, issuer: setup.as.issuer.slice(0, -1) },
  }
  const kept = (await setup.storage.read(record))?.value as GrantValue
  assert.ok(kept, 'kept under the issuer without its slash')
  assert.doesNotMatch(setup.logs.join('\n'), /is not one/)
  assert.equal(await setup.storage.read(setup.record), undefined)
  // Refreshed under that key.
  setup.as.valid.clear()
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(setup.opened.length, 1)
  assert.notDeepEqual((await setup.storage.read(record))?.value, kept)
  // `supergateway oauth login` says the issuer as the server spells it.
  const got = await setup.auth.loginNow({
    method: 'browser',
    onPrompt: () => {},
    send: async () =>
      new Response('no', {
        status: 401,
        headers: { 'www-authenticate': challenge(setup.as) },
      }),
  })
  assert.equal(got.issuer, setup.as.issuer)
})

test('oauth login asks the server as a gateway would, and says which server each prompt is for', async (t) => {
  const setup = await setUp(t, { headers: { 'x-tenant': 't1' } })
  const asked: RequestInit[] = []
  const prompts: LoginPrompt[] = []
  const got = await setup.auth.loginNow({
    method: 'browser',
    onPrompt: (prompt) => void prompts.push(prompt),
    send: async (_url, init = {}) => {
      asked.push(init)
      // No body to let go of.
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': challenge(setup.as) },
      })
    },
  })
  assert.equal(got.issuer, setup.as.issuer)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].method, 'POST')
  assert.deepEqual(asked[0].headers, {
    'x-tenant': 't1',
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  })
  assert.deepEqual(JSON.parse(String(asked[0].body)), {
    jsonrpc: '2.0',
    id: 0,
    method: 'ping',
  })
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0].server, 'remote')
  assert.equal('principal' in prompts[0], false)
})

test('oauth login refuses what cannot work, before asking anyone', async (t) => {
  const send: Fetch = async () => assert.fail('nothing is asked')
  const how = { method: 'browser' as const, onPrompt: () => {}, send }
  const setup = await setUp(t, { problems: ['one is wrong', 'two is too'] })
  await assert.rejects(setup.fetch(setup.as.resource), (error) => {
    denied('loginFailed', /one is wrong; two is too/)(error)
    const { denial } = error as LoginDenialError
    assert.ok(!('issuer' in denial))
    assert.ok(!('resource' in denial))
    return true
  })
  await assert.rejects(setup.auth.loginNow(how), {
    name: 'OAuthLoginError',
    failure: 'unsupported',
    message: 'one is wrong; two is too',
  })
  const each = await setUp(t, { settings: { tokenSharing: 'user' } })
  await assert.rejects(each.auth.loginNow(how), {
    name: 'OAuthLoginError',
    failure: 'unsupported',
    message: /^remote signs in each user with their own account/,
  })
  // A server that does not ask, and names nowhere to sign in.
  const bare = await setUp(t, { as: { prm: 'none', metadata: 'none' } })
  await assert.rejects(
    bare.auth.loginNow({
      ...how,
      send: async () => new Response('open', { status: 200 }),
    }),
    {
      name: 'OAuthLoginError',
      failure: 'unsupported',
      message: /does not ask for a login \(it answered 200 without a token\)/,
    },
  )
})

test('oauth logout counts what it removed, asked or not, and a logout stopped removes nothing', async (t) => {
  const setup = await setUp(t)
  await setup.fetch(setup.as.resource)
  const asks: Fetch = async () =>
    new Response('no', {
      status: 401,
      headers: { 'www-authenticate': challenge(setup.as) },
    })
  assert.equal((await setup.auth.logout({ send: asks })).removed, 1)
  assert.equal(await grantOf(setup), undefined)
  // Signed in again; the server cannot be asked now.
  await setup.fetch(setup.as.resource)
  const down: Fetch = async () => {
    throw new Error('could not reach it')
  }
  const out = await setup.auth.logout({ send: down })
  assert.equal(out.removed, 1)
  assert.match(out.warnings[0], /removed without being revoked/)
  assert.equal(await grantOf(setup), undefined)
  // Stopped while it asks: it fails, and what is kept stays.
  await setup.fetch(setup.as.resource)
  const stop = new AbortController()
  const stopped: Fetch = async () => {
    stop.abort(new Error('stopped'))
    throw new Error('stopped')
  }
  await assert.rejects(
    setup.auth.logout({ send: stopped, signal: stop.signal }),
    /stopped/,
  )
  assert.ok(await grantOf(setup))
  // With nothing kept too: stopped is stopped, never "nothing to remove".
  const fresh = await setUp(t)
  const halt = new AbortController()
  await assert.rejects(
    fresh.auth.logout({
      send: async () => {
        halt.abort(new Error('halted'))
        throw new Error('halted')
      },
      signal: halt.signal,
    }),
    /halted/,
  )
})

test("the logins kept for one principal are theirs alone: the gateway's, or a user's", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'logins-of-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const storage = new FileOAuthStorage(join(dir, 'oauth'))
  const key = (principal: string) => ({
    principal,
    issuer: 'https://as.example',
    resource: 'https://r.example/mcp',
  })
  for (const principal of ['local', 'user:a'])
    for (const kind of ['grant', 'pending'] as const)
      await storage.write({ kind, key: key(principal) }, { principal }, 0)
  const of = (logins: Awaited<ReturnType<typeof loginsOf>>) =>
    logins.map((one) => [one.kind, one.key.principal])
  assert.deepEqual(of(await localLogins(storage)), [
    ['grant', 'local'],
    ['pending', 'local'],
  ])
  assert.deepEqual(of(await loginsOf(storage, 'user:a')), [
    ['grant', 'user:a'],
    ['pending', 'user:a'],
  ])
})

test('a challenge is read as RFC 6750 writes it', () => {
  const read = (header: string | null, status = 401) =>
    challengeOf(
      new Response(null, {
        status,
        headers: header === null ? {} : { 'www-authenticate': header },
      }),
    )
  assert.deepEqual(read(null), {
    status: 401,
    resourceMetadata: undefined,
    scope: undefined,
    error: undefined,
  })
  assert.deepEqual(
    read(
      'Basic realm="x", Bearer realm="a, b", error="insufficient_scope", scope="read \\"write\\"", resource_metadata=https://r/.well-known/x, ERROR="later"',
      403,
    ),
    {
      status: 403,
      resourceMetadata: 'https://r/.well-known/x',
      scope: 'read "write"',
      error: 'insufficient_scope',
    },
  )
  assert.equal(read('Basic realm="x"').error, undefined)
  assert.equal(read('Bearer scope = "read write"').scope, 'read write')
  assert.equal(read('Bearer scope! = "other"').scope, undefined)
  assert.equal(read('Bearer scope!="other"').scope, undefined)
})

// A second gateway's UpstreamAuth for the same server and store.
const another = (
  setup: SetUp,
  settings: OAuthSettings,
  logs: string[] = [],
  openBrowser: (url: string) => Promise<boolean> = async (url) => {
    void browse(url).catch(() => {})
    return true
  },
  wanted = challenge(setup.as),
) => {
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: (...args) => logs.push(args.join(' ')) },
    oauth: {
      settings: { clientId: 'gw', ...settings },
      problems: [],
      server: 'remote',
    },
    storage: setup.storage,
    openBrowser,
  })
  const send: Fetch = async (_input, init = {}) => {
    const token = new Headers(init.headers).get('authorization')?.slice(7)
    return token && setup.as.valid.has(token)
      ? new Response('ok')
      : new Response(null, {
          status: 401,
          headers: { 'www-authenticate': wanted },
        })
  }
  return auth.wrap(send)
}

test('a refresh that hands back the token refused signs in again', async (t) => {
  const setup = await setUp(t)
  await setup.fetch(setup.as.resource)
  const first = (await grantOf(setup))!.accessToken
  setup.as.valid.delete(first)
  setup.as.options.tokenFailures = [
    { status: 200, body: { access_token: first, token_type: 'Bearer' } },
  ]
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(
    setup.as.requests.filter(
      (one) => one.path === '/token' && one.body.includes('refresh_token'),
    ).length,
    1,
  )
  assert.equal(setup.opened.length, 2)
  assert.notEqual((await grantOf(setup))!.accessToken, first)
})

test('a refresh that fails for now is a failure to sign in, and refreshing waits a while', async (t) => {
  const setup = await setUp(t)
  await setup.fetch(setup.as.resource)
  setup.as.valid.clear()
  setup.as.options.tokenFailures = [
    { status: 500, body: { error: 'server_error' } },
  ]
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied(
      'loginFailed',
      /^MCP error -31401: remote: .*server_error/,
      'refreshFailed',
    ),
  )
  const asked = setup.as.requests.length
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginFailed', /Refreshing is paused until/, 'refreshFailed'),
  )
  assert.equal(setup.as.requests.length, asked)
  assert.equal(setup.opened.length, 1)
})

test('a refresh the token store holds up is unavailable for now, not a failed refresh', async (t) => {
  const setup = await setUp(t)
  await setup.fetch(setup.as.resource)
  setup.as.valid.clear()
  setup.storage.lock = () =>
    Promise.reject(new LockBusyError(String(setup.record.key.resource), 1))
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginFailed', /Waited 1 ms for the lock/, 'unavailable'),
  )
  assert.notEqual(setup.auth.status().state, 'paused')
})

test('a login granted less than configured is a failure to sign in, not a token', async (t) => {
  const setup = await setUp(t, { settings: { scopes: ['read', 'write'] } })
  setup.as.options.tokenFailures = [
    {
      status: 200,
      body: { access_token: 'narrow', token_type: 'Bearer', scope: 'read' },
    },
  ]
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginFailed'))
  assert.ok(!setup.seen.includes('Bearer narrow'))
})

test('a refused code is a lasting failure: the next request is told so without asking anyone', async (t) => {
  const setup = await setUp(t, {
    as: {
      tokenFailures: [{ status: 400, body: { error: 'invalid_grant' } }],
    },
  })
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginFailed'))
  const asked = setup.as.requests.length
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginFailed'))
  assert.equal(setup.as.requests.length, asked)
  assert.equal(setup.opened.length, 1)
})

test('the brake on browsers lets go once a login completes', async (t) => {
  const setup = await setUp(t, {
    signIn: false,
    // Long enough for a slow machine: each login here ends by the user.
    settings: { loginWait: 100, loginTimeout: 30_000 },
  })
  const address = () => addressOf(setup)
  const ended = () => loginEnded(setup)
  // The user turns each login down: none completed.
  setup.as.options.deny = true
  const unanswered = async () => {
    await assert.rejects(setup.fetch(setup.as.resource))
    await browse(await address())
    await ended()
  }
  for (let i = 0; i < OPENS; i++) await unanswered()
  assert.equal(setup.opened.length, OPENS)
  // The next login opens nothing; its address is in the log, and the user
  // signs in there.
  setup.as.options.deny = false
  await assert.rejects(setup.fetch(setup.as.resource))
  await browse(await address())
  await ended()
  assert.equal(setup.opened.length, OPENS)
  assert.ok(await grantOf(setup))
  // Signed in: the next login opens a browser again.
  await setup.storage.remove(
    setup.record,
    (await setup.storage.read(setup.record))!.generation,
  )
  await assert.rejects(setup.fetch(setup.as.resource))
  const last = await address()
  // Opened just after its address is known.
  for (let i = 0; i < 1000 && setup.opened.length === OPENS; i++)
    await delay(10)
  assert.deepEqual(setup.opened.slice(OPENS), [last])
  // Turned down, so it does not wait out its time.
  setup.as.options.deny = true
  await browse(last)
  await ended()
})

test('a login another gateway runs is shown as theirs', async (t) => {
  const setup = await setUp(t, {
    settings: { loginMethod: 'device', loginWait: 50 },
  })
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginRequired'))
  const logs: string[] = []
  const fetch = another(setup, { loginMethod: 'device', loginWait: 1500 }, logs)
  await assert.rejects(fetch(setup.as.resource), denied('loginRequired'))
  // Said once its login has looked (PEEK) for another's, which a slow
  // machine may do only after the request has stopped waiting.
  for (let i = 0; i < 1000 && !/another supergateway/.test(logs.join()); i++)
    await delay(10)
  assert.match(
    logs.join('\n'),
    /^remote: another supergateway is signing in to http.*; to complete it, open http.*\/activate and enter ABCD-EFGH$/m,
  )
  setup.as.approveDevices()
  for (let i = 0; i < 300 && !(await grantOf(setup)); i++) await delay(10)
  assert.equal((await fetch(setup.as.resource)).status, 200)
})

test('a successful response with a scope challenge is returned on the first request', async (t) => {
  const setup = await setUp(t, {
    answer: () =>
      new Response('ok', {
        headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' },
      }),
  })
  assert.equal(await (await setup.fetch(setup.as.resource)).text(), 'ok')
  assert.deepEqual(setup.seen, [null])
  assert.deepEqual(setup.opened, [])
})

test('a 403 for scope that names none asks again for what is configured', async (t) => {
  let first: string | undefined
  const setup = await setUp(t, {
    settings: { scopes: 'read' },
    answer: (token) => {
      if (!token) return undefined
      first ??= token
      if (token !== first) return undefined
      return new Response(null, {
        status: 403,
        headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' },
      })
    },
  })
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.deepEqual(
    setup.opened.map((url) => new URL(url).searchParams.get('scope')),
    ['read', 'read'],
  )
})

test('what was asked for is kept with the grant: the parameters, and the client’s metadata URL', async (t) => {
  const setup = await setUp(t, {
    as: { clients: { gw: 'sekret' } },
    settings: {
      clientSecret: 'sekret',
      authorizationParams: { audience: 'api' },
      clientMetadataUrl: 'https://client.example/id',
    },
  })
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(new URL(setup.opened[0]).searchParams.get('audience'), 'api')
  assert.deepEqual((await grantOf(setup))!.requested, {
    authorizationParams: { audience: 'api' },
    clientMetadataUrl: 'https://client.example/id',
  })
})

test('with resource false, the denials name none', async (t) => {
  const wait = await setUp(t, {
    signIn: false,
    settings: { resource: false, loginWait: 50 },
  })
  await assert.rejects(wait.fetch(wait.as.resource), (error) => {
    denied('loginRequired')(error)
    assert.equal((error as LoginDenialError).denial.resource, undefined)
    return true
  })
  const refused = await setUp(t, {
    settings: { resource: false, scopes: ['read', 'write'] },
    answer: () =>
      new Response(null, {
        status: 401,
        headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
      }),
  })
  // A request with no body (null) can be sent again, too.
  await assert.rejects(
    refused.fetch(refused.as.resource, { body: null }),
    (error) => {
      denied(
        'tokenRejected',
        /\(resource not named, scopes read write\)/,
      )(error)
      assert.equal((error as LoginDenialError).denial.resource, undefined)
      return true
    },
  )
})

test('a grant kept from before logins were dated is refused as one login', async (t) => {
  const setup = await setUp(t)
  await setup.fetch(setup.as.resource)
  const kept = (await setup.storage.read(setup.record))!
  const { loggedInAt: _, ...undated } = kept.value as GrantValue
  await setup.storage.write(setup.record, undated, kept.generation)
  // A new gateway, and a server that now refuses every token.
  const refuse: Fetch = async (_input, init = {}) => {
    setup.seen.push(new Headers(init.headers).get('authorization'))
    return new Response(null, {
      status: 401,
      headers: { 'www-authenticate': challenge(setup.as) },
    })
  }
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: {
      settings: { clientId: 'gw', loginWait: 50 },
      problems: [],
      server: 'remote',
    },
    storage: setup.storage,
    openBrowser: async () => true,
  })
  const fetch = auth.wrap(refuse)
  await assert.rejects(fetch(setup.as.resource), denied('tokenRejected'))
  const refreshed = setup.as.grants.refresh_token
  await assert.rejects(fetch(setup.as.resource), denied('tokenRejected'))
  assert.equal(setup.as.grants.refresh_token, refreshed)
  // Signed out meanwhile: a login, not the old login's refusal.
  await setup.storage.remove(
    setup.record,
    (await setup.storage.read(setup.record))!.generation,
  )
  await assert.rejects(fetch(setup.as.resource), denied('loginRequired'))
})

test('a grant removed while its token was out is signed in to again', async (t) => {
  let remove = false
  const setup: SetUp = await setUp(t, {
    answer: async (token) => {
      if (!remove || !token) return undefined
      // Another gateway signs out while this request is out.
      remove = false
      const kept = (await setup.storage.read(setup.record))!
      await setup.storage.remove(setup.record, kept.generation)
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': challenge(setup.as) },
      })
    },
  })
  await setup.fetch(setup.as.resource)
  remove = true
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(remove, false)
  assert.equal(setup.opened.length, 2)
})

test('the token store is the one configured, then $SUPERGATEWAY_OAUTH_DIR, then the default', async (t) => {
  const setup = await setUp(t)
  const env = { ...process.env }
  t.after(() => {
    process.env = env
  })
  const dirs = {
    configured: join(setup.dir, 'configured'),
    env: join(setup.dir, 'env'),
    xdg: join(setup.dir, 'xdg'),
  }
  process.env.SUPERGATEWAY_OAUTH_DIR = dirs.env
  process.env.XDG_CONFIG_HOME = dirs.xdg
  process.env.APPDATA = dirs.xdg
  const signIn = async (oauthDir?: string) => {
    const auth = new UpstreamAuth({
      url: new URL(setup.as.resource),
      headers: {},
      logger: { info: () => {}, error: () => {} },
      oauth: {
        settings: { clientId: 'gw' },
        problems: [],
        server: 'remote',
        oauthDir,
      },
      openBrowser: async (url) => {
        void browse(url).catch(() => {})
        return true
      },
    })
    const send: Fetch = async (_input, init = {}) => {
      const token = new Headers(init.headers).get('authorization')?.slice(7)
      return token && setup.as.valid.has(token)
        ? new Response('ok')
        : new Response('no', {
            status: 401,
            headers: { 'www-authenticate': challenge(setup.as) },
          })
    }
    assert.equal((await auth.wrap(send)(setup.as.resource)).status, 200)
  }
  const granted = async (dir: string) =>
    (await new FileOAuthStorage(dir).list('grant')).length
  await signIn(dirs.configured)
  assert.equal(await granted(dirs.configured), 1)
  await signIn()
  assert.equal(await granted(dirs.env), 1)
  delete process.env.SUPERGATEWAY_OAUTH_DIR
  await signIn()
  assert.equal(await granted(defaultOAuthDir()), 1)
})

test('an authorization server configured is not warned about when the resource names it, or names none', async (t) => {
  for (const prm of ['path', 'none'] as const) {
    const setup = await setUp(t, { as: { prm } })
    const logs: string[] = []
    const fetch = another(
      setup,
      {
        authServerMetadataUrl: `${setup.as.origin}/.well-known/oauth-authorization-server`,
      },
      logs,
      undefined,
      prm === 'none' ? 'Bearer' : challenge(setup.as),
    )
    assert.equal((await fetch(setup.as.resource)).status, 200, prm)
    assert.deepEqual(
      logs.filter((line) => /is not one/.test(line)),
      [],
    )
  }
})

test('requests waiting on one login are not told it is another gateway’s', async (t) => {
  // Waiting past PEEK, when a login looks for another's, on a slow machine
  // too.
  const setup = await setUp(t, { signIn: false, settings: { loginWait: 3000 } })
  const answers = await Promise.allSettled(
    [1, 2].map(() => setup.fetch(setup.as.resource)),
  )
  assert.deepEqual(
    answers.map((one) => one.status),
    ['rejected', 'rejected'],
  )
  assert.equal(setup.opened.length, 1)
  assert.deepEqual(
    setup.logs.filter((line) => /another supergateway/.test(line)),
    [],
  )
})

test('a login asks for the scopes the server challenged with, and keeps those granted before', async (t) => {
  let first: string | undefined
  const setup: SetUp = await setUp(t, {
    answer: (token) => {
      if (!token)
        return new Response(null, {
          status: 401,
          headers: {
            'www-authenticate': `${challenge(setup.as)}, scope="read"`,
          },
        })
      first ??= token
      if (token !== first) return undefined
      return new Response(null, {
        status: 403,
        headers: {
          'www-authenticate':
            'Bearer error="insufficient_scope", scope="admin"',
        },
      })
    },
  })
  setup.as.options.scopes = ['read', 'admin']
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.deepEqual(
    setup.opened.map((url) => new URL(url).searchParams.get('scope')),
    ['read', 'admin read'],
  )
})

test('an issuer configured that the resource does not name fails the login', async (t) => {
  const setup = await setUp(t, {
    settings: { issuer: 'https://other.example' },
  })
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginFailed', /does not name the issuer https:\/\/other\.example/),
  )
  assert.equal(setup.opened.length, 0)
})

test('upstreamFetch signs in with one UpstreamAuth for every request', async (t) => {
  const setup = await setUp(t)
  const oauthDir = join(setup.dir, 'own')
  const seen: (string | null)[] = []
  const logs: string[] = []
  const send: Fetch = async (_input, init = {}) => {
    const header = new Headers(init.headers).get('authorization')
    seen.push(header)
    const token = header?.slice(7)
    return token && setup.as.valid.has(token)
      ? new Response('ok')
      : new Response(null, {
          status: 401,
          headers: { 'www-authenticate': challenge(setup.as) },
        })
  }
  const fetch = upstreamFetch(send, {
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: (...args) => logs.push(args.join(' ')) },
    oauth: {
      settings: { clientId: 'gw', loginMethod: 'device', loginWait: 1 },
      problems: [],
      server: 'remote',
      oauthDir,
    },
  })
  // Nothing asked yet: nothing known.
  assert.deepEqual(fetch.login!(), { state: 'none' })
  await assert.rejects(fetch(setup.as.resource), denied('loginRequired'))
  assert.equal(fetch.login!().state, 'loginRequired')
  for (let i = 0; i < 300 && !/ABCD-EFGH/.test(logs.join('')); i++)
    await delay(10)
  setup.as.approveDevices()
  const storage = new FileOAuthStorage(oauthDir)
  for (let i = 0; i < 500 && !(await storage.list('grant')).length; i++)
    await delay(10)
  assert.equal((await fetch(setup.as.resource)).status, 200)
  // Known now: the next request carries the token from the start.
  const before = seen.length
  assert.equal((await fetch(setup.as.resource)).status, 200)
  assert.equal(seen.length, before + 1)
  assert.match(seen[before]!, /^Bearer /)
})

test('a refresh asks for the scopes configured when the server never said which it granted', async (t) => {
  const setup = await setUp(t, { settings: { scopes: ['read', 'write'] } })
  setup.as.options.scopes = ['read', 'write']
  await setup.fetch(setup.as.resource)
  const kept = (await setup.storage.read(setup.record))!
  const { scope: _, ...unsaid } = kept.value as GrantValue
  await setup.storage.write(setup.record, unsaid, kept.generation)
  setup.as.valid.clear()
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  const refresh = setup.as.requests.filter(
    (one) => one.path === '/token' && one.body.includes('refresh_token'),
  )
  assert.equal(refresh.length, 1)
  assert.equal(new URLSearchParams(refresh[0].body).get('scope'), 'read write')
})

test('status says where signing in stands, from what is known', async (t) => {
  const events: unknown[] = []
  const setup = await setUp(t, {
    signIn: false,
    settings: { loginMethod: 'device', loginWait: 2000 },
  })
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: {
      // Long enough for the code to be known, on a slow machine too.
      settings: { clientId: 'gw', loginMethod: 'device', loginWait: 2000 },
      problems: [],
      server: 'remote',
    },
    storage: setup.storage,
    openBrowser: async () => true,
    onLogin: (event) => events.push(event),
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
  const fetch = auth.wrap(send)
  assert.deepEqual(auth.status(), { state: 'none' })
  await assert.rejects(fetch(setup.as.resource), denied('loginRequired'))
  const pending = auth.status()
  assert.equal(pending.state, 'loginRequired')
  assert.equal(pending.userCode, 'ABCD-EFGH')
  assert.match(pending.url!, /activate\?user_code=ABCD-EFGH$/)
  assert.equal(events.length, 1)
  const [event] = events as {
    type: string
    server: string
    url: string
    userCode: string
    verificationUri: string
    expiresAt: string
  }[]
  assert.equal(event.type, 'prompt')
  assert.equal(event.server, 'remote')
  assert.equal(event.url, pending.url)
  assert.equal(event.userCode, 'ABCD-EFGH')
  assert.match(event.verificationUri, /\/activate$/)
  assert.ok(Date.parse(event.expiresAt) > Date.now())
  setup.as.approveDevices()
  for (let i = 0; i < 300 && !(await grantOf(setup)); i++) await delay(10)
  assert.equal((await fetch(setup.as.resource)).status, 200)
  // The login's own end (its record let go) may come just after.
  for (let i = 0; i < 250 && auth.status().state !== 'authorized'; i++)
    await delay(10)
  const now = auth.status()
  assert.equal(now.state, 'authorized')
  const grant = (await grantOf(setup))!
  assert.equal(now.expiresAt, new Date(grant.expiresAt!).toISOString())
  // Refreshing, while a refused token is refreshed.
  setup.as.valid.clear()
  let during: string | undefined
  setup.as.options.tokenFailures = [{ hang: true }]
  const refreshing = fetch(setup.as.resource).catch(() => undefined)
  for (let i = 0; i < 1000 && during !== 'refreshing'; i++) {
    during = auth.status().state
    await delay(5)
  }
  assert.equal(during, 'refreshing')
  void refreshing
})

test('a server whose token says no expiry is authorized without one', async (t) => {
  const setup = await setUp(t, { as: { expiresIn: undefined } })
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: { settings: { clientId: 'gw' }, problems: [], server: 'remote' },
    storage: setup.storage,
    openBrowser: async (url) => {
      void browse(url).catch(() => {})
      return true
    },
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
  assert.deepEqual(auth.status(), {
    state: 'authorized',
    resource: setup.as.resource,
    registration: 'preRegistered',
  })
})

test('a login that cannot work is said in status, with why', async (t) => {
  const setup = await setUp(t, {
    as: { tokenFailures: [{ status: 400, body: { error: 'invalid_grant' } }] },
  })
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginFailed'))
  const said = setup.auth.status()
  assert.equal(said.state, 'loginRequired')
  assert.match(said.error!, /^remote: /)
})

test('a request given up on stops waiting for the login, which goes on', async (t) => {
  const setup = await setUp(t, { signIn: false, settings: { loginWait: 5000 } })
  const controller = new AbortController()
  const asked = setup.fetch(setup.as.resource, { signal: controller.signal })
  for (let i = 0; i < 200 && !setup.opened.length; i++) await delay(10)
  const reason = new Error('given up')
  controller.abort(reason)
  await assert.rejects(asked, (error) => error === reason)
  assert.equal(setup.auth.status().state, 'loginRequired')
  // One given up already never waits.
  await assert.rejects(
    setup.fetch(setup.as.resource, { signal: AbortSignal.abort(reason) }),
    (error) => error === reason,
  )
  assert.equal(setup.opened.length, 1)
  await browse(setup.opened[0])
  for (let i = 0; i < 200 && !(await grantOf(setup)); i++) await delay(10)
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
})

test('a request that waited for a login leaves no timer behind, nor a listener on its signal', async (t) => {
  const setup = await setUp(t, { settings: { loginWait: 60_000 } })
  const pending = pendingTimers(t, /src[\\/]lib[\\/]upstreamAuth\./)
  const { signal } = new AbortController()
  const response = await setup.fetch(setup.as.resource, { signal })
  assert.equal(response.status, 200)
  assert.equal(setup.opened.length, 1)
  // The wait was set, and let go of once the login ended.
  assert.equal(pending.size, 0)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('a health check uses a token kept, but never starts a login', async (t) => {
  // Long enough for the address to be known, on a slow machine too.
  const setup = await setUp(t, { signIn: false, settings: { loginWait: 2000 } })
  const probe = () => probing.run(true, () => setup.fetch(setup.as.resource))
  // Not asked yet: nothing is needed, and there is no why.
  assert.deepEqual(setup.auth.status(), { state: 'none' })
  await assert.rejects(
    probe(),
    denied('loginRequired', /: a client's request starts the login$/),
  )
  assert.equal(setup.opened.length, 0)
  // Asked, with nothing to give and no login under way: no address yet.
  assert.deepEqual(setup.auth.status(), {
    state: 'loginRequired',
    code: 'notLoggedIn',
    resource: setup.as.resource,
  })
  // A client's request starts one; a check is then told where, at once.
  await assert.rejects(setup.fetch(setup.as.resource), denied('loginRequired'))
  assert.equal(setup.opened.length, 1)
  await assert.rejects(probe(), denied('loginRequired', /: open http\S+$/))
  assert.equal(setup.opened.length, 1)
  await browse(setup.opened[0])
  for (let i = 0; i < 300 && !(await grantOf(setup)); i++) await delay(10)
  // A token the server stops taking is refreshed for a check too.
  setup.as.valid.clear()
  assert.equal((await probe()).status, 200)
  assert.equal(setup.opened.length, 1)
})

// A store whose grant reads can be held, or come back empty, at a moment a
// test picks.
class Watched extends FileOAuthStorage {
  before?: (record: OAuthRecord) => Promise<void> | undefined
  gone?: (record: OAuthRecord) => boolean
  override async read(record: OAuthRecord) {
    await this.before?.(record)
    return this.gone?.(record) ? undefined : super.read(record)
  }
}

const watched = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'upstream-auth-watched-'))
  // What Windows still holds of a temporary folder is left to the system.
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  return new Watched(dir, { lock: { poll: 5 } })
}

test('a login that has not shown its address yet is said without one', async (t) => {
  const storage = watched(t)
  const setup = await setUp(t, { storage, settings: { loginWait: 50 } })
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  // The login's first look at the store waits.
  storage.before = (record) => (record.kind === 'pending' ? held : undefined)
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginRequired', /: the address is in the gateway's log$/),
  )
  assert.deepEqual(setup.auth.status(), {
    state: 'loginRequired',
    code: 'notLoggedIn',
    resource: setup.as.resource,
  })
  release()
  for (let i = 0; i < 300 && !(await grantOf(setup)); i++) await delay(10)
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
})

test('a grant gone between its token and its expiry is authorized without one', async (t) => {
  const storage = watched(t)
  const setup = await setUp(t, { storage })
  await setup.fetch(setup.as.resource)
  assert.ok(setup.auth.status().expiresAt)
  // Another gateway's refresh replaces the token kept.
  setup.as.valid.clear()
  assert.equal((await another(setup, {})(setup.as.resource)).status, 200)
  // This one finds the new token; the grant is gone when it looks again.
  let reads = 0
  storage.gone = (record) => record.kind === 'grant' && ++reads === 3
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(reads >= 3, true)
  // The grant was gone when its client was looked for: not said.
  assert.deepEqual(setup.auth.status(), {
    state: 'authorized',
    resource: setup.as.resource,
  })
})

test('a browser login is told to onLogin by its address alone', async (t) => {
  const setup = await setUp(t, { signIn: false })
  const events: unknown[] = []
  const opened: string[] = []
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: { settings: { clientId: 'gw' }, problems: [], server: 'remote' },
    storage: setup.storage,
    openBrowser: async (url) => {
      opened.push(url)
      void browse(url).catch(() => {})
      return true
    },
    onLogin: (event) => events.push(event),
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
  assert.equal(events.length, 1)
  const [event] = events as Record<string, string>[]
  assert.deepEqual(Object.keys(event).sort(), [
    'expiresAt',
    'issuer',
    'resource',
    'server',
    'type',
    'url',
  ])
  assert.equal(event.type, 'prompt')
  assert.equal(event.server, 'remote')
  assert.equal(event.issuer, setup.as.issuer)
  assert.equal(event.resource, setup.as.resource)
  assert.equal(event.url, opened[0])
})

test('a login that names no resource tells onLogin of none', async (t) => {
  const setup = await setUp(t, { signIn: false })
  const events: Record<string, string>[] = []
  const auth = new UpstreamAuth({
    url: new URL(setup.as.resource),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: {
      settings: { clientId: 'gw', resource: false },
      problems: [],
      server: 'remote',
    },
    storage: setup.storage,
    openBrowser: async (url) => {
      void browse(url).catch(() => {})
      return true
    },
    onLogin: (event) => events.push(event as Record<string, string>),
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
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'prompt')
  assert.ok(!('resource' in events[0]), JSON.stringify(events[0]))
})

test('a login the token store fails is a failure for now, and the next request signs in', async (t) => {
  // A store whose next write of a login under way fails.
  class Failing extends FileOAuthStorage {
    failing = false
    override async write(
      record: OAuthRecord,
      value: unknown,
      expected: number,
    ) {
      if (this.failing && record.kind === 'pending') {
        this.failing = false
        throw new Error('no space left on device')
      }
      return super.write(record, value, expected)
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'upstream-auth-failing-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const storage = new Failing(dir, { lock: { poll: 5 } })
  const setup = await setUp(t, { storage })
  storage.failing = true
  await assert.rejects(
    setup.fetch(setup.as.resource),
    denied('loginFailed', /no space left on device/),
  )
  assert.equal(setup.opened.length, 0)
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(setup.opened.length, 1)
})

test('a token in use is never authorized with a reason: a check told more scope is needed says loginRequired', async (t) => {
  let scoped = false
  const setup = await setUp(t, {
    settings: { scopes: 'read' },
    answer: (token) =>
      token && scoped
        ? new Response('no', {
            status: 403,
            headers: {
              'www-authenticate':
                'Bearer error="insufficient_scope", scope="admin"',
            },
          })
        : undefined,
  })
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.deepEqual(Object.keys(setup.auth.status()).sort(), [
    'expiresAt',
    'registration',
    'resource',
    'state',
  ])
  assert.equal(setup.auth.status().state, 'authorized')
  // The server now wants more: a check is told, and starts no login.
  scoped = true
  await assert.rejects(
    probing.run(true, () => setup.fetch(setup.as.resource)),
    denied('loginRequired'),
  )
  assert.equal(setup.opened.length, 1)
  const status = setup.auth.status()
  assert.equal(status.state, 'loginRequired')
  assert.equal(status.code, 'scopeRequired')
  // A token given again clears it.
  scoped = false
  assert.equal((await setup.fetch(setup.as.resource)).status, 200)
  assert.equal(setup.auth.status().state, 'authorized')
  assert.equal(setup.auth.status().code, undefined)
})

test('signing out reads and removes a grant under its lock, and revokes every login it read once the lock is let go', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sign-out-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const storage = new FileOAuthStorage(join(dir, 'oauth'), {
    lock: { poll: 5 },
  })
  const record: OAuthRecord = {
    kind: 'grant',
    key: {
      principal: 'local',
      issuer: 'https://as.example',
      resource: 'https://r.example/mcp',
    },
  }
  const grant = (token: string, loggedInAt = 1): GrantValue => ({
    accessToken: token,
    tokenType: 'Bearer',
    clientId: 'gw',
    issuedAt: Date.now(),
    loggedInAt,
  })
  // What lands between signOut's first read and its removal: no login
  // takes the grant's lock, so the removal's fence is what catches it.
  const read = storage.read.bind(storage)
  const between = (land: () => Promise<unknown>) => {
    let reads = 0
    storage.read = async (one) => {
      const stored = await read(one)
      if (reads++ === 0) await land()
      return stored
    }
  }
  const revoked: string[] = []
  const revoking = async (value: GrantValue) => {
    revoked.push(value.accessToken)
    // Let go by now: a gateway refreshing is not held up.
    await storage.lock(record, async () => storage.read(record))
    return []
  }
  // A refresh of the same login, by a holder that slept through its lease:
  // removed too, and both the tokens read are revoked.
  const first = await storage.write(record, grant('at-1'), 0)
  between(() => storage.write(record, grant('at-2'), first))
  const out = await signOut(storage, record, revoking)
  storage.read = read
  assert.deepEqual(out, { removed: true, warnings: [] })
  assert.deepEqual(revoked, ['at-1', 'at-2'])
  // A writer still acting on what it read before is fenced off: the grant
  // stays gone.
  await assert.rejects(
    storage.write(record, grant('at-3'), first + 1),
    OAuthConflictError,
  )
  assert.equal(await storage.read(record), undefined)
  // A new login, finished between the read and the removal: the user's
  // latest word, kept, and said; the one it replaced is still revoked.
  revoked.length = 0
  const old = await storage.write(record, grant('OLD', 1), 0)
  between(() => storage.write(record, grant('FRESH', 2), old))
  assert.deepEqual(await signOut(storage, record, revoking), {
    removed: true,
    warnings: [
      'A login at https://as.example for https://r.example/mcp finished meanwhile: it is kept, and the one before it removed',
    ],
  })
  storage.read = read
  assert.deepEqual(revoked, ['OLD'])
  assert.equal(
    ((await storage.read(record))?.value as GrantValue).accessToken,
    'FRESH',
  )
  // The same login finished before the read: it is the one read, removed
  // and revoked.
  revoked.length = 0
  assert.deepEqual(await signOut(storage, record, revoking), {
    removed: true,
    warnings: [],
  })
  assert.deepEqual(revoked, ['FRESH'])
  // Removed by another between the read and the removal: gone all the
  // same, and what was read is revoked.
  revoked.length = 0
  await storage.write(record, grant('at-5'), 0)
  between(() => storage.discard(record))
  assert.deepEqual(await signOut(storage, record, revoking), {
    removed: true,
    warnings: [],
  })
  storage.read = read
  assert.deepEqual(revoked, ['at-5'])
  assert.equal(await storage.read(record), undefined)
  // Written over at every try: it gives up, after RACES, pausing between.
  const busy: OAuthRecord = {
    ...record,
    key: { ...record.key, resource: 'https://busy.example/mcp' },
  }
  await storage.write(busy, grant('at-4'), 0)
  const remove = storage.remove.bind(storage)
  let removes = 0
  storage.remove = async () => {
    removes++
    throw new OAuthConflictError(busy, 0)
  }
  await assert.rejects(
    signOut(storage, busy, async () => []),
    OAuthConflictError,
  )
  assert.equal(removes, RACES)
  // Anything else at once.
  removes = 0
  storage.remove = async () => {
    removes++
    throw new Error('disk full')
  }
  await assert.rejects(
    signOut(storage, busy, async () => []),
    /disk full/,
  )
  assert.equal(removes, 1)
  storage.remove = remove
  // A read that fails for another reason than what is kept is no damaged
  // grant: nothing is removed.
  let failed = 0
  storage.read = async (one) => {
    if (failed++ === 0) throw new Error('permission denied')
    return read(one)
  }
  await assert.rejects(
    signOut(storage, busy, async () => []),
    /permission denied/,
  )
  storage.read = read
  assert.ok(await storage.read(busy))
})

test('a missing grant needs no registered client lookup', async (t) => {
  const setup = await setUp(t)
  await setup.fetch(setup.as.resource)
  const kept = (await setup.storage.read(setup.record))!
  await setup.storage.remove(setup.record, kept.generation)
  setup.auth['options'].oauth.settings.clientId = undefined
  const lists = t.mock.method(setup.storage, 'list')
  const context = await setup.auth['context']()
  assert.equal(lists.mock.callCount(), 0)
  assert.deepEqual(context.client, { clientId: '' })
})
