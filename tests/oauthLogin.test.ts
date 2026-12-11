import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as timers from 'node:timers/promises'
import * as callbacks from '../src/lib/oauthCallback.js'
import type { CallbackOptions } from '../src/lib/oauthCallback.js'
import { discover, type AuthServer } from '../src/lib/oauthDiscovery.js'
import type { GrantValue } from '../src/lib/oauthGrant.js'
import {
  login,
  loginScope,
  OAuthLoginError,
  PEEK,
  RESUMABLE,
  WAIT,
  type LoginContext,
  type LoginPrompt,
  type PendingValue,
} from '../src/lib/oauthLogin.js'
import {
  FileOAuthStorage,
  type OAuthRecord,
  type OAuthStorage,
} from '../src/lib/oauthStorage.js'
import {
  startOAuthServer,
  type OAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'
import { pendingTimers } from './helpers/own-timers.js'

// Signing in: in a browser that comes back to this machine, by pasting the
// address back, or with a device code; once per grant across processes,
// resumed after a restart, and never taking an answer that is not its own.

interface SetUp {
  as: OAuthServer
  storage: FileOAuthStorage
  record: OAuthRecord
  pending: OAuthRecord
  context: LoginContext
  prompts: LoginPrompt[]
  opened: string[]
  server: AuthServer
}

const setUp = async (
  t: TestContext,
  options: OAuthServerOptions = {},
  change: Partial<LoginContext> = {},
): Promise<SetUp> => {
  const as = await startOAuthServer({ clients: { gw: '' }, ...options })
  t.after(() => as.close())
  const dir = mkdtempSync(join(tmpdir(), 'oauth-login-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { authServer } = await discover(new URL(as.resource))
  const storage = new FileOAuthStorage(join(dir, 'oauth'), {
    lock: { poll: 5 },
  })
  const record: OAuthRecord = {
    kind: 'grant',
    key: { principal: 'local', issuer: as.issuer, resource: as.resource },
  }
  const prompts: LoginPrompt[] = []
  const opened: string[] = []
  const context: LoginContext = {
    storage,
    record,
    server: authServer,
    clientSettings: { clientId: 'gw' },
    method: 'browser',
    resource: as.resource,
    scope: 'read',
    onPrompt: (prompt) => prompts.push(prompt),
    openBrowser: async (url) => {
      opened.push(url)
      void browse(url).catch(() => {})
      return true
    },
    ...change,
  }
  return {
    as,
    storage,
    record,
    pending: { kind: 'pending', key: record.key },
    context,
    prompts,
    opened,
    server: authServer,
  }
}

// Where the authorization server sends the browser back to, after the
// user signs in.
const landing = async (url: string) => {
  const res = await fetch(url, { redirect: 'manual' })
  await res.text()
  return new URL(res.headers.get('location')!)
}

// What the browser was last shown when it came back.
let shown: Promise<string> = Promise.resolve('')

// A browser on this machine: signs in, and goes where it is sent back to.
const browse = async (url: string, change?: (back: URL) => void) => {
  const back = await landing(url)
  change?.(back)
  const res = await fetch(back)
  shown = res.text()
  await shown
  return res.status
}

// The user signs in at whatever address they are shown.
// A login left once its address was shown, its record kept for the next.
// `run`: this login, or one loaded again with its waits shortened, whose
// errors are of its own class.
const leftAtPrompt = async (setup: SetUp, run = login) => {
  const controller = new AbortController()
  const shown = setup.context.onPrompt
  setup.context.signal = controller.signal
  setup.context.onPrompt = (prompt) => {
    shown(prompt)
    controller.abort()
  }
  await assert.rejects(
    run(setup.context),
    run === login
      ? rejects('cancelled')
      : { name: 'OAuthLoginError', failure: 'cancelled' },
  )
  setup.context.signal = undefined
  setup.context.onPrompt = shown
}

const signInWhenShown = (setup: SetUp) => {
  setup.context.onPrompt = (prompt) => {
    setup.prompts.push(prompt)
    void browse(prompt.url).catch(() => {})
  }
}

const grantOf = async (setup: SetUp) =>
  (await setup.storage.read(setup.record))?.value as GrantValue | undefined

const pendingOf = async (setup: SetUp) =>
  (await setup.storage.read(setup.pending))?.value as PendingValue | undefined

const rejects =
  (failure: string, message?: RegExp, code?: string) => (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, failure)
    if (message) assert.match(error.message, message)
    assert.equal(error.serverError, code)
    return true
  }

test('a browser login asks for a code with PKCE, state and the resource, and keeps the grant it brings back', async (t) => {
  const setup = await setUp(t, { iss: true })
  setup.context.request = {
    originHeaders: {
      origin: setup.as.origin,
      headers: { 'x-login-test': 'exchange' },
    },
  }
  const result = await login(setup.context)
  const exchange = setup.as.requests.find((r) => r.path === '/token')
  assert.equal(exchange?.headers['x-login-test'], 'exchange')
  // Told so only once the code was exchanged.
  assert.match(await shown, /Signed in\./)
  assert.equal(setup.prompts.length, 1)
  const [prompt] = setup.prompts
  assert.equal(prompt.method, 'browser')
  assert.equal(prompt.issuer, setup.as.issuer)
  assert.equal(prompt.resource, setup.as.resource)
  assert.equal(prompt.resumed, false)
  assert.equal(prompt.runByAnother, false)
  // Nobody named: the prompt names nobody.
  assert.equal('server' in prompt, false)
  assert.equal('principal' in prompt, false)
  assert.deepEqual(setup.opened, [prompt.url])
  assert.ok(prompt.expiresAt > Date.now())
  assert.ok(prompt.expiresAt <= Date.now() + WAIT)
  const asked = new URL(prompt.url)
  assert.equal(asked.origin + asked.pathname, `${setup.as.issuer}/authorize`)
  const q = asked.searchParams
  assert.equal(q.get('response_type'), 'code')
  assert.equal(q.get('client_id'), 'gw')
  assert.match(q.get('redirect_uri')!, /^http:\/\/localhost:\d+\/callback$/)
  assert.equal(q.get('scope'), 'read')
  assert.equal(q.get('resource'), setup.as.resource)
  assert.equal(q.get('code_challenge_method'), 'S256')
  assert.match(q.get('code_challenge')!, /^[\w-]{43}$/)
  assert.match(q.get('state')!, /^[\w-]{43}$/)
  const grant = (await grantOf(setup))!
  assert.equal(grant.clientId, 'gw')
  assert.ok(setup.as.valid.has(grant.accessToken))
  assert.deepEqual(result, {
    clientId: 'gw',
    scope: 'read',
    expiresAt: grant.expiresAt,
  })
  assert.ok(grant.loggedInAt! <= Date.now())
  // The login is done: nothing is kept to resume.
  assert.equal(await pendingOf(setup), undefined)
  // The code was exchanged with its verifier and redirect.
  const exchange = setup.as.requests.find((one) =>
    one.body.includes('grant_type=authorization_code'),
  )!
  const form = new URLSearchParams(exchange.body)
  assert.equal(form.get('redirect_uri'), q.get('redirect_uri'))
  assert.match(form.get('code_verifier')!, /^[\w-]{43}$/)
  assert.equal(form.get('resource'), setup.as.resource)
})

test('without a scope or resource, none is asked for; more parameters are added, but never over the login’s own', async (t) => {
  const setup = await setUp(
    t,
    {},
    {
      scope: undefined,
      resource: undefined,
      authorizationParams: { prompt: 'consent', audience: 'api' },
    },
  )
  await login(setup.context)
  const q = new URL(setup.prompts[0].url).searchParams
  assert.equal(q.has('scope'), false)
  assert.equal(q.has('resource'), false)
  assert.equal(q.get('prompt'), 'consent')
  assert.equal(q.get('audience'), 'api')
  for (const name of [
    'response_type',
    'client_id',
    'redirect_uri',
    'scope',
    'state',
    'code_challenge',
    'code_challenge_method',
    'resource',
    'response_mode',
    'request',
    'request_uri',
  ]) {
    const other = await setUp(t, {}, { authorizationParams: { [name]: 'x' } })
    await assert.rejects(
      login(other.context),
      rejects('unsupported', new RegExp(`cannot set ${name}`)),
    )
    assert.equal(other.prompts.length, 0)
  }
})

test('a registered client is asked for once, and its redirect’s port is used again by the next login', async (t) => {
  const setup = await setUp(t, { clients: {} }, { clientSettings: {} })
  const first = await login(setup.context)
  assert.notEqual(first.clientId, 'gw')
  const port = new URL(
    new URL(setup.prompts[0].url).searchParams.get('redirect_uri')!,
  ).port
  const second = await login(setup.context)
  assert.equal(second.clientId, first.clientId)
  assert.equal(
    new URL(new URL(setup.prompts[1].url).searchParams.get('redirect_uri')!)
      .port,
    port,
  )
  const registrations = setup.as.requests.filter((one) =>
    one.path.endsWith('/register'),
  )
  assert.equal(registrations.length, 1)
  assert.deepEqual(JSON.parse(registrations[0].body).redirect_uris, [
    `http://localhost:${port}/callback`,
  ])
  assert.deepEqual(JSON.parse(registrations[0].body).grant_types, [
    'authorization_code',
    'refresh_token',
  ])
})

test('a kept redirect’s port in use is passed over for a free one', async (t) => {
  const setup = await setUp(t, { clients: {} }, { clientSettings: {} })
  await login(setup.context)
  const redirect = new URL(
    new URL(setup.prompts[0].url).searchParams.get('redirect_uri')!,
  )
  const { createServer } = await import('node:http')
  const taken = createServer()
  await new Promise<void>((resolve) =>
    taken.listen(Number(redirect.port), '127.0.0.1', resolve),
  )
  t.after(() => new Promise((resolve) => taken.close(resolve)))
  await login(setup.context)
  const next = new URL(
    new URL(setup.prompts[1].url).searchParams.get('redirect_uri')!,
  )
  assert.notEqual(next.port, redirect.port)
  // A new redirect needs a new registration where they are matched exactly.
  assert.equal(
    setup.as.requests.filter((one) => one.path.endsWith('/register')).length,
    2,
  )
})

test('a completed sign-in releases the listener on its storage lock', async (t) => {
  const caller = new AbortController().signal
  const setup = await setUp(t, {}, { signal: caller })
  const signal = new AbortController().signal
  const storage = setup.storage
  setup.context.storage = {
    read: (r) => storage.read(r),
    write: (r, v, g) => storage.write(r, v, g),
    remove: (r, g) => storage.remove(r, g),
    list: (k, m) => storage.list(k, m),
    lock: (r, fn, options) =>
      storage.lock(r, (held) => fn({ ...held, signal }), options),
  }
  await login(setup.context)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  assert.equal(getEventListeners(caller, 'abort').length, 0)
})

test('a configured port is the only one tried', async (t) => {
  const { createServer } = await import('node:http')
  const taken = createServer()
  await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => taken.close(resolve)))
  const port = (taken.address() as { port: number }).port
  const setup = await setUp(t, {}, { callbackPort: port })
  await assert.rejects(
    login(setup.context),
    rejects('failed', /Port \d+ is in use/),
  )
  assert.equal(setup.prompts.length, 0)
  assert.equal(await pendingOf(setup), undefined)
})

test('the answer must come from the server signed in to (RFC 9207)', async (t) => {
  const cases: Array<[OAuthServerOptions, (back: URL) => void, RegExp]> = [
    [
      { iss: true },
      (back) => back.searchParams.set('iss', 'https://evil.example'),
      /came back from https:\/\/evil\.example, not http/,
    ],
    [
      { iss: true },
      (back) => back.searchParams.delete('iss'),
      /came back from an unnamed server/,
    ],
    [
      {},
      (back) => back.searchParams.set('iss', 'https://evil.example'),
      /came back from https:\/\/evil\.example/,
    ],
  ]
  for (const [options, change, message] of cases) {
    const setup = await setUp(t, options, {
      openBrowser: async (url) => {
        void browse(url, change).catch(() => {})
        return true
      },
    })
    await assert.rejects(login(setup.context), (error) => {
      rejects('mismatch', message)(error)
      assert.ok((error as Error).message.endsWith(`not ${setup.server.issuer}`))
      return true
    })
    assert.equal(await grantOf(setup), undefined)
    // Failed for good: the next login starts anew.
    assert.equal(await pendingOf(setup), undefined)
  }
  // An issuer sent back with one trailing slash more is the same.
  const setup = await setUp(
    t,
    { iss: true },
    {
      openBrowser: async (url) => {
        void browse(url, (back) =>
          back.searchParams.set('iss', `${back.searchParams.get('iss')}/`),
        ).catch(() => {})
        return true
      },
    },
  )
  await login(setup.context)
  assert.ok(await grantOf(setup))
})

test('a sign-in turned down, refused or without a code is reported as such, as the redirect brought it', async (t) => {
  const denied = await setUp(t, { deny: true })
  await assert.rejects(login(denied.context), (error: OAuthLoginError) => {
    rejects(
      'denied',
      /did not sign you in \(access_denied\)/,
      'access_denied',
    )(error)
    assert.equal(error.redirected, true)
    return true
  })
  assert.equal(await pendingOf(denied), undefined)
  for (const [change, failure, message, code] of [
    [
      (back: URL) => {
        back.searchParams.delete('code')
        back.searchParams.set('error', 'invalid_scope')
        back.searchParams.set(
          'error_description',
          'no\nsuch\x00scope '.repeat(40),
        )
      },
      'refused',
      /\(invalid_scope: no such scope no such/,
      'invalid_scope',
    ],
    [
      (back: URL) => back.searchParams.delete('code'),
      'refused',
      /came back from .* without a code/,
      undefined,
    ],
    // The server could not sign anyone in just then: it may pass.
    ...(['server_error', 'temporarily_unavailable'] as const).map(
      (error) =>
        [
          (back: URL) => {
            back.searchParams.delete('code')
            back.searchParams.set('error', error)
          },
          'failed',
          new RegExp(`\\(${error}\\)`),
          error,
        ] as const,
    ),
  ] as const) {
    const setup = await setUp(
      t,
      {},
      {
        openBrowser: async (url) => {
          void browse(url, change).catch(() => {})
          return true
        },
      },
    )
    await assert.rejects(login(setup.context), (error: OAuthLoginError) => {
      rejects(failure, message, code)(error)
      assert.ok(error.message.length < 400)
      assert.equal(error.redirected, true)
      return true
    })
    assert.equal(await pendingOf(setup), undefined)
  }
})

test('a prompt says which server, member and user the login is for', async (t) => {
  const setup = await setUp(t)
  setup.context.for = {
    server: 'studio',
    member: 'video',
    principal: 'user:5f1d',
  }
  await login(setup.context)
  const [prompt] = setup.prompts
  assert.equal(prompt.server, 'studio')
  assert.equal(prompt.member, 'video')
  assert.equal(prompt.principal, 'user:5f1d')
})

test('a code the server will not exchange is refused, and one it could not answer for fails', async (t) => {
  const refused = await setUp(t, {
    tokenFailures: [{ status: 400, body: { error: 'invalid_grant' } }],
  })
  await assert.rejects(
    login(refused.context),
    rejects('refused', /invalid_grant/, 'invalid_grant'),
  )
  // The browser came back with a code, and is not told it signed in.
  assert.match(await shown, /did not complete/)
  assert.equal(await pendingOf(refused), undefined)
  const failed = await setUp(t, {
    tokenFailures: [{ status: 502, body: 'bad gateway', type: 'text/html' }],
  })
  await assert.rejects(login(failed.context), rejects('failed', /status 502/))
  const busy = await setUp(t, {
    tokenFailures: [
      { status: 503, body: { error: 'temporarily_unavailable' } },
    ],
  })
  await assert.rejects(
    login(busy.context),
    rejects('failed', /temporarily_unavailable/, 'temporarily_unavailable'),
  )
  // Busy said with a 400, or any error with a 429 or 500, may pass too.
  for (const [status, code] of [
    [400, 'temporarily_unavailable'],
    [429, 'invalid_grant'],
    [500, 'invalid_grant'],
  ] as const) {
    const passing = await setUp(t, {
      tokenFailures: [{ status, body: { error: code } }],
    })
    await assert.rejects(
      login(passing.context),
      rejects('failed', new RegExp(code), code),
    )
  }
  const thrown = await setUp(t)
  // Anything else that goes wrong is passed on as it is.
  const original = thrown.storage.write.bind(thrown.storage)
  let writes = 0
  thrown.storage.write = async (...args) => {
    if (args[0].kind === 'grant' && writes++ === 0) throw new Error('disk gone')
    return original(...args)
  }
  await assert.rejects(login(thrown.context), /disk gone/)
})

test('a registration the server forgot is let go when the code is refused for it, so the next login registers anew', async (t) => {
  const setup = await setUp(
    t,
    {
      clients: {},
      tokenFailures: [{ status: 401, body: { error: 'invalid_client' } }],
    },
    { clientSettings: {} },
  )
  await assert.rejects(
    login(setup.context),
    rejects('refused', /invalid_client/, 'invalid_client'),
  )
  assert.deepEqual(await setup.storage.list('client'), [])
  await login(setup.context)
  assert.equal(
    setup.as.requests.filter((one) => one.path.endsWith('/register')).length,
    2,
  )
})

test('a code refused for any other reason keeps the client registered for it', async (t) => {
  const setup = await setUp(
    t,
    {
      clients: {},
      tokenFailures: [{ status: 400, body: { error: 'invalid_grant' } }],
    },
    { clientSettings: {} },
  )
  await assert.rejects(
    login(setup.context),
    rejects('refused', /invalid_grant/, 'invalid_grant'),
  )
  assert.equal((await setup.storage.list('client')).length, 1)
})

test('a kept login kept until this very moment is started anew', async (t) => {
  const setup = await setUp(t, {}, { openBrowser: async () => false })
  await leftAtPrompt(setup)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const kept = (await setup.storage.read(setup.pending))!
  await setup.storage.write(
    setup.pending,
    { ...(kept.value as PendingValue), expiresAt: now },
    kept.generation,
  )
  signInWhenShown(setup)
  await login(setup.context)
  assert.equal(setup.prompts[1].resumed, false)
  assert.notEqual(setup.prompts[1].url, setup.prompts[0].url)
})

test('a login nobody completes in time is kept, and the next one resumes it at the same address', async (t) => {
  const setup = await setUp(
    t,
    {},
    {
      // Long enough that the login is kept before it times out, on a slow
      // Windows runner too.
      timeout: 2000,
      openBrowser: async (url) => {
        setup.opened.push(url)
        return false
      },
    },
  )
  await assert.rejects(
    login(setup.context),
    rejects(
      'timeout',
      /^Nobody signed in within 2 s; signing in again resumes it for a while$/,
    ),
  )
  const kept = (await pendingOf(setup))!
  assert.equal(kept.url, setup.prompts[0].url)
  assert.equal(kept.clientId, 'gw')
  assert.ok(kept.expiresAt > Date.now() + RESUMABLE - 5000)
  // The address is still listened on by the next login, which shows it
  // again without opening another tab.
  setup.context.timeout = undefined
  signInWhenShown(setup)
  await login(setup.context)
  assert.equal(setup.prompts[1].url, setup.prompts[0].url)
  assert.equal(setup.prompts[1].resumed, true)
  assert.equal(setup.opened.length, 1)
  assert.ok(await grantOf(setup))
})

test('a kept login is started anew if it expired, or would ask for anything else: scopes, resource, parameters, redirect, port or client', async (t) => {
  const changes: Array<[string, (setup: SetUp) => Promise<void> | void]> = [
    [
      'expired',
      async (setup) => {
        const kept = (await setup.storage.read(setup.pending))!
        await setup.storage.write(
          setup.pending,
          { ...(kept.value as PendingValue), expiresAt: Date.now() - 1 },
          kept.generation,
        )
      },
    ],
    ['scope', (setup) => void (setup.context.scope = 'read write')],
    [
      'redirect',
      (setup) => void (setup.context.redirectUrl = 'http://127.0.0.1:0/back'),
    ],
    ['port', (setup) => void (setup.context.callbackPort = 0)],
    [
      'client',
      (setup) => void (setup.context.clientSettings = { clientId: 'other' }),
    ],
    ['resource', (setup) => void (setup.context.resource = undefined)],
    [
      'parameters',
      (setup) => void (setup.context.authorizationParams = { audience: 'api' }),
    ],
    [
      'not a code login',
      async (setup) => {
        const kept = (await setup.storage.read(setup.pending))!
        await setup.storage.write(
          setup.pending,
          { ...(kept.value as PendingValue), codeVerifier: undefined },
          kept.generation,
        )
      },
    ],
    [
      'a redirect not the default',
      async (setup) => {
        const kept = (await setup.storage.read(setup.pending))!
        await setup.storage.write(
          setup.pending,
          {
            ...(kept.value as PendingValue),
            redirectUri: 'https://app.example/back',
          },
          kept.generation,
        )
      },
    ],
    [
      'a redirect configured before, none now',
      (setup) => void (setup.context.redirectUrl = undefined),
    ],
  ]
  for (const [what, change] of changes) {
    const setup = await setUp(
      t,
      { clients: { gw: '', other: '' } },
      {
        openBrowser: async () => false,
        ...(what === 'a redirect configured before, none now' && {
          redirectUrl: 'http://127.0.0.1:0/back',
        }),
      },
    )
    await leftAtPrompt(setup)
    await change(setup)
    signInWhenShown(setup)
    await login(setup.context)
    assert.equal(setup.prompts[1].resumed, false, what)
    assert.notEqual(setup.prompts[1].url, setup.prompts[0].url, what)
  }
})

test('a kept login is resumed at a configured redirect, and at a configured port that matches', async (t) => {
  for (const change of [
    { redirectUrl: 'http://127.0.0.1:0/back' },
    { callbackPort: 0 },
  ]) {
    const setup = await setUp(
      t,
      {},
      {
        ...change,
        openBrowser: async () => false,
      },
    )
    await leftAtPrompt(setup)
    const kept = (await pendingOf(setup))!
    // The port listened on first is the one asked for now.
    const port = Number(new URL(kept.redirectUri!).port)
    if ('redirectUrl' in change) setup.context.redirectUrl = kept.redirectUri
    else setup.context.callbackPort = port
    signInWhenShown(setup)
    await login(setup.context)
    assert.equal(setup.prompts[1].resumed, true)
  }
})

test('a kept login whose redirect is taken now, or whose client cannot be had, is not resumed', async (t) => {
  const setup = await setUp(t, {}, { openBrowser: async () => false })
  await leftAtPrompt(setup)
  const kept = (await pendingOf(setup))!
  const { createServer } = await import('node:http')
  const taken = createServer()
  await new Promise<void>((resolve) =>
    taken.listen(Number(new URL(kept.redirectUri!).port), '127.0.0.1', resolve),
  )
  t.after(() => new Promise((resolve) => taken.close(resolve)))
  setup.context.openBrowser = async (url) => {
    void browse(url).catch(() => {})
    return true
  }
  await login(setup.context)
  assert.equal(setup.prompts[1].resumed, false)
  // A client that cannot be had now fails the login, and listens no more.
  const dcr = await setUp(
    t,
    { clients: {} },
    {
      clientSettings: {},
      // Long enough for slow runners to show the address first.
      timeout: 2000,
      openBrowser: async () => false,
    },
  )
  await assert.rejects(login(dcr.context), rejects('timeout'))
  assert.equal(dcr.prompts.length, 1)
  const port = new URL((await pendingOf(dcr))!.redirectUri!).port
  dcr.as.options.registration = false
  await assert.rejects(
    login(dcr.context),
    rejects('unsupported', /refused to register/),
  )
  await assert.rejects(fetch(`http://127.0.0.1:${port}/callback`))
})

test('a client that cannot be had for a new login stops it, and listens no more', async (t) => {
  const setup = await setUp(
    t,
    { clients: {}, registration: false },
    {
      clientSettings: {},
      callbackPort: 0,
    },
  )
  await assert.rejects(login(setup.context), (error: unknown) => {
    rejects('unsupported', /does not let clients register/)(error)
    // Why, kept.
    assert.equal((error as Error).cause instanceof Error, true)
    return true
  })
  assert.equal(setup.prompts.length, 0)
  assert.equal(await pendingOf(setup), undefined)
})

test('a login stopped by its caller is cancelled, one whose lock was taken over is superseded, and both are kept', async (t) => {
  const controller = new AbortController()
  let remaining = -1
  const setup = await setUp(
    t,
    {},
    {
      signal: controller.signal,
      onPrompt: () => {
        controller.abort()
        remaining = getEventListeners(controller.signal, 'abort').length
      },
      // Nobody signs in: only the stop can end it.
      openBrowser: async () => false,
    },
  )
  await assert.rejects(
    login(setup.context),
    rejects('cancelled', /^The sign-in was cancelled$/),
  )
  assert.equal(remaining, 0)
  assert.ok(await pendingOf(setup))
  // A caller's signal already aborted stops it at once.
  const early = await setUp(
    t,
    { clients: {} },
    {
      signal: AbortSignal.abort(),
      clientSettings: {},
    },
  )
  const seen = early.as.requests.length
  await assert.rejects(login(early.context), rejects('cancelled'))
  assert.equal(early.prompts.length, 0)
  // Not even a registration was asked for.
  assert.equal(early.as.requests.length, seen)
  // The lock lost.
  const lost = new AbortController()
  const taken = await setUp(
    t,
    {},
    {
      onPrompt: () => lost.abort(),
      openBrowser: async () => false,
    },
  )
  const storage = taken.storage
  taken.context.storage = {
    read: (r) => storage.read(r),
    write: (r, v, e) => storage.write(r, v, e),
    remove: (r, e) => storage.remove(r, e),
    list: (k, m) => storage.list(k, m),
    lock: (r, fn) =>
      storage.lock(r, (held) =>
        fn({ ...held, signal: lost.signal, check: held.check }),
      ),
  }
  await assert.rejects(
    login(taken.context),
    rejects('superseded', /^Another process took this sign-in over$/),
  )
})

test('a browser that cannot be opened, or an opener that throws, leaves the address shown', async (t) => {
  for (const openBrowser of [
    async () => false,
    () => {
      throw new Error('no display')
    },
    async () => {
      throw new Error('no display')
    },
  ]) {
    const setup = await setUp(
      t,
      {},
      {
        openBrowser: openBrowser as LoginContext['openBrowser'],
        onPrompt: (prompt) => {
          setup.prompts.push(prompt)
          void browse(prompt.url).catch(() => {})
        },
      },
    )
    await login(setup.context)
    assert.ok(await grantOf(setup))
  }
})

test('with no opener given, the system’s is used', async (t) => {
  if (process.platform === 'win32') return t.skip('rundll32 is always found')
  const path = process.env.PATH
  process.env.PATH = ''
  t.after(() => (process.env.PATH = path))
  const setup = await setUp(
    t,
    {},
    {
      openBrowser: undefined,
      onPrompt: (prompt) => void browse(prompt.url).catch(() => {}),
    },
  )
  await login(setup.context)
  assert.ok(await grantOf(setup))
})

test('pasting back the address the browser ended at signs in, without opening a browser', async (t) => {
  for (const shape of [
    (back: URL) => back.href,
    (back: URL) => `  ${back.search}\n`,
    (back: URL) => back.search.slice(1),
  ]) {
    let landed: URL | undefined
    const setup = await setUp(
      t,
      {},
      {
        method: 'paste',
        onPrompt: (prompt) => {
          setup.prompts.push(prompt)
          landed = undefined
          void landing(prompt.url).then((back) => (landed = back))
        },
        readAnswer: async () => {
          while (!landed) await new Promise((resolve) => setTimeout(resolve, 5))
          return shape(landed)
        },
      },
    )
    await login(setup.context)
    assert.deepEqual(setup.opened, [])
    assert.equal(setup.prompts[0].method, 'paste')
    assert.ok(await grantOf(setup))
  }
})

test('a pasted address from another sign-in is refused, and the login is kept to paste again', async (t) => {
  const setup = await setUp(
    t,
    {},
    {
      method: 'paste',
      readAnswer: async () => 'http://localhost:1/callback?code=c&state=other',
    },
  )
  await assert.rejects(
    login(setup.context),
    rejects('mismatch', /not the one this sign-in ends at/),
  )
  assert.ok(await pendingOf(setup))
  const bare = await setUp(
    t,
    {},
    {
      method: 'paste',
      readAnswer: async () => 'just-a-code',
    },
  )
  await assert.rejects(login(bare.context), rejects('mismatch'))
  // What is pasted is read as it is: only a ? that starts it is dropped,
  // so a state with one after it is another sign-in's.
  let landed: URL | undefined
  const marked = await setUp(
    t,
    {},
    {
      method: 'paste',
      onPrompt: (prompt) =>
        void landing(prompt.url).then((back) => (landed = back)),
      readAnswer: async () => {
        while (!landed) await new Promise((resolve) => setTimeout(resolve, 5))
        return landed.search.slice(1).replace(/(state=[^&]*)/, '$1?')
      },
    },
  )
  await assert.rejects(
    login(marked.context),
    rejects('mismatch', /not the one this sign-in ends at/),
  )
})

test('pasting needs somewhere to paste into', async (t) => {
  const setup = await setUp(t, {}, { method: 'paste', readAnswer: undefined })
  await assert.rejects(
    login(setup.context),
    rejects('unsupported', /somewhere to paste/),
  )
})

test('when pasting, a browser on this machine coming back still completes the login', async (t) => {
  let answered = false
  let pasteSignal!: AbortSignal
  const setup = await setUp(
    t,
    {},
    {
      method: 'paste',
      onPrompt: (prompt) => void browse(prompt.url).catch(() => {}),
      readAnswer: (signal) =>
        new Promise((_, reject) => {
          pasteSignal = signal
          signal.addEventListener(
            'abort',
            () => {
              answered = true
              reject(new Error('stopped'))
            },
            { once: true },
          )
        }),
    },
  )
  await login(setup.context)
  assert.ok(await grantOf(setup))
  // The paste was let go once the browser came back.
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(answered, true)
  assert.equal(getEventListeners(pasteSignal, 'abort').length, 0)
})

test('a redirect elsewhere than this machine is pasted back, and without somewhere to paste it is refused at once', async (t) => {
  let landed: URL | undefined
  const setup = await setUp(
    t,
    {},
    {
      redirectUrl: 'https://app.example/oauth/back',
      onPrompt: (prompt) => {
        setup.prompts.push(prompt)
        void landing(prompt.url).then((back) => (landed = back))
      },
      readAnswer: async () => {
        while (!landed) await new Promise((resolve) => setTimeout(resolve, 5))
        return landed.href
      },
    },
  )
  await login(setup.context)
  assert.equal(
    new URL(setup.prompts[0].url).searchParams.get('redirect_uri'),
    'https://app.example/oauth/back',
  )
  // The browser was opened as asked, though the answer is pasted.
  assert.equal(setup.opened.length, 1)
  assert.equal(landed!.origin, 'https://app.example')
  assert.ok(await grantOf(setup))
  const none = await setUp(
    t,
    {},
    {
      redirectUrl: 'https://app.example/oauth/back',
    },
  )
  await assert.rejects(
    login(none.context),
    rejects('unsupported', /not on this machine/),
  )
  assert.equal(none.prompts.length, 0)
  const https = await setUp(t, {}, { redirectUrl: 'https://localhost/back' })
  await assert.rejects(
    login(https.context),
    rejects('unsupported', /not on this machine/),
  )
  const bad = await setUp(t, {}, { redirectUrl: 'http://app.example/back' })
  await assert.rejects(
    login(bad.context),
    rejects('failed', /The redirectUrl must use https/),
  )
})

test('a redirect configured on this machine is listened on at the port it names', async (t) => {
  const setup = await setUp(t, {}, { redirectUrl: 'http://127.0.0.1:0/back' })
  await login(setup.context)
  const redirect = new URL(setup.prompts[0].url).searchParams.get(
    'redirect_uri',
  )!
  assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/back$/)
  assert.ok(await grantOf(setup))
})

test('a server without browser sign-in, or without PKCE S256, cannot be signed in to that way', async (t) => {
  for (const [change, message] of [
    [
      (m: Record<string, unknown>) => void delete m.authorization_endpoint,
      /offers no browser sign-in; sign in with a device code$/,
    ],
    [
      (m: Record<string, unknown>) => {
        delete m.authorization_endpoint
        delete m.device_authorization_endpoint
      },
      /offers no browser sign-in$/,
    ],
    [
      (m: Record<string, unknown>) =>
        void (m.code_challenge_methods_supported = ['plain']),
      /does not support PKCE with S256/,
    ],
  ] as const) {
    const setup = await setUp(t, {
      metadataChange: (m) => {
        change(m)
        return m
      },
    })
    await assert.rejects(login(setup.context), rejects('unsupported', message))
    assert.equal(setup.prompts.length, 0)
  }
  // A server that lists no methods at all (Entra) still gets S256.
  const entra = await setUp(t, {
    metadataChange: (m) => {
      delete m.code_challenge_methods_supported
      return m
    },
  })
  await login(entra.context)
  assert.equal(
    new URL(entra.prompts[0].url).searchParams.get('code_challenge_method'),
    'S256',
  )
})

test('a grant is signed in to only at its own server', async (t) => {
  const setup = await setUp(t)
  setup.context.record = {
    kind: 'grant',
    key: { ...setup.record.key, issuer: 'https://other.example' },
  }
  await assert.rejects(
    login(setup.context),
    /The grant for https:\/\/other\.example cannot be signed in to at http/,
  )
})

test('logins of one grant at once in a process take turns, and the later uses the grant the first brought', async (t) => {
  const setup = await setUp(t)
  const device: LoginPrompt[] = []
  setup.context.openBrowser = async () => false
  let held!: () => void
  const holding = new Promise<void>((resolve) => (held = resolve))
  let seen!: () => void
  const shownToSecond = new Promise<void>((resolve) => (seen = resolve))
  // The first holds the lock once it shows its address: only then does the
  // second ask, and the user signs in once the second shows it too.
  setup.context.onPrompt = (prompt) => {
    setup.prompts.push(prompt)
    held()
    void shownToSecond.then(() => browse(prompt.url)).catch(() => {})
  }
  const firstLogin = login(setup.context)
  await holding
  const second = login({
    ...setup.context,
    method: 'device',
    onPrompt: (shown) => {
      device.push(shown)
      seen()
    },
  })
  const first = await firstLogin
  assert.deepEqual(await second, first)
  assert.equal(setup.prompts.length, 1)
  // The second showed the first's address, and never started a device login
  // of its own.
  assert.equal(device.length, 1)
  assert.equal(device[0].runByAnother, true)
  assert.equal(device[0].url, setup.prompts[0].url)
  // Done, the next is a login of its own: a login asked for is done.
  signInWhenShown(setup)
  await login(setup.context)
  assert.equal(setup.prompts.length, 2)
})

// A store that, as the login takes the lock, has another process write the
// grant first, as if it held the lock until then: a login, or a refresh of
// the grant there was.
const writtenMeanwhile = (setup: SetUp, value: Partial<GrantValue>) => {
  const storage = setup.storage
  setup.context.storage = {
    read: (r) => storage.read(r),
    write: (r, v, e) => storage.write(r, v, e),
    remove: (r, e) => storage.remove(r, e),
    list: (k, m) => storage.list(k, m),
    lock: async (r, fn) => {
      const kept = await storage.read(setup.record)
      await storage.write(
        setup.record,
        {
          ...(kept?.value as GrantValue | undefined),
          clientId: 'gw',
          tokenType: 'Bearer',
          accessToken: 'theirs',
          issuedAt: Date.now(),
          ...value,
        },
        kept?.generation ?? 0,
      )
      return storage.lock(r, fn)
    },
  }
}

test('a login waiting while another signed in uses its grant, unless that one needs a login too, or was only refreshed', async (t) => {
  const setup = await setUp(t)
  writtenMeanwhile(setup, { scope: 'read', expiresAt: 123, loggedInAt: 1 })
  assert.deepEqual(await login(setup.context), {
    clientId: 'gw',
    scope: 'read',
    expiresAt: 123,
  })
  assert.equal(setup.prompts.length, 0)
  const required = await setUp(t)
  writtenMeanwhile(required, {
    loggedInAt: 1,
    loginRequired: { code: 'refreshTokenRefused', reason: 'r', at: 1 },
  })
  await login(required.context)
  assert.equal(required.prompts.length, 1)
  assert.ok(required.as.valid.has((await grantOf(required))!.accessToken))
  // A grant refreshed meanwhile keeps the login it had: signing in again
  // was asked for, and is done.
  const refreshed = await setUp(t)
  await login(refreshed.context)
  writtenMeanwhile(refreshed, {})
  await login(refreshed.context)
  assert.equal(refreshed.prompts.length, 2)
})

test('a login in another process is shown to one waiting for it, which then uses its grant', async (t) => {
  const setup = await setUp(t)
  const worker = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      join(import.meta.dirname, 'helpers', 'oauth-login-worker.ts'),
      setup.storage.dir,
      JSON.stringify(setup.server),
      setup.as.resource,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  t.after(() => worker.kill())
  const exited = new Promise((resolve) => worker.once('exit', resolve))
  const lines: Array<Record<string, unknown>> = []
  let buffer = ''
  worker.stdout.on('data', (chunk) => {
    buffer += chunk
    for (let end; (end = buffer.indexOf('\n')) >= 0;) {
      lines.push(JSON.parse(buffer.slice(0, end)))
      buffer = buffer.slice(end + 1)
    }
  })
  while (!lines.length) await new Promise((resolve) => setTimeout(resolve, 20))
  const theirs = lines[0] as unknown as LoginPrompt
  assert.equal(theirs.runByAnother, false)
  // This process's login waits on the worker's, past the lock's own wait,
  // shows its address, and signing in there completes both.
  signInWhenShown(setup)
  const started = Date.now()
  const result = await login(setup.context)
  assert.ok(Date.now() - started >= PEEK)
  assert.equal(setup.prompts.length, 1)
  assert.equal(setup.prompts[0].url, theirs.url)
  assert.equal(setup.prompts[0].runByAnother, true)
  assert.equal(setup.prompts[0].resumed, true)
  await exited
  const done = lines.at(-1) as { result: unknown }
  assert.deepEqual(result, done.result)
  assert.equal(setup.as.grants.authorization_code, 1)
})

test('the scopes to ask for: configured, else challenged, else listed, with those granted, and offline_access where offered', () => {
  assert.equal(loginScope({ configured: ' a  b ', challenged: 'x' }), 'a b')
  assert.equal(loginScope({ configured: ['a', 'b c'] }), 'a b c')
  assert.equal(loginScope({ configured: '' }), undefined)
  // Whatever was granted before stays asked for: another entry sharing the
  // grant may need it.
  assert.equal(loginScope({ configured: 'a b', granted: 'b c' }), 'a b c')
  assert.equal(loginScope({ configured: '', granted: 'c' }), 'c')
  assert.equal(
    loginScope({
      configured: 'a',
      serverScopes: ['offline_access'],
    }),
    'a',
  )
  assert.equal(
    loginScope({ challenged: 'x y', resourceScopes: ['z'], granted: 'y w' }),
    'x y w',
  )
  assert.equal(loginScope({ resourceScopes: ['z', 'q'] }), 'z q')
  assert.equal(
    loginScope({
      resourceScopes: ['z'],
      serverScopes: ['offline_access', 'z'],
    }),
    'z offline_access',
  )
  assert.equal(
    loginScope({
      resourceScopes: ['z', 'offline_access'],
      serverScopes: ['offline_access'],
    }),
    'z offline_access',
  )
  // Nothing asked for: the server's defaults, which offline_access alone
  // would narrow.
  assert.equal(loginScope({ serverScopes: ['offline_access'] }), undefined)
  assert.equal(loginScope({}), undefined)
})

// The login module with polling waits recorded and cut short.
const polling = async (t: TestContext, name: string) => {
  const waits: number[] = []
  t.mock.module('node:timers/promises', {
    namedExports: {
      ...timers,
      setTimeout: (
        ms: number,
        value: unknown,
        options?: { signal?: AbortSignal },
      ) => {
        waits.push(ms)
        return timers.setTimeout(Math.min(ms, 20), value, options)
      },
    },
  })
  const loaded = (await import(
    `../src/lib/oauthLogin.js?${name}`
  )) as typeof import('../src/lib/oauthLogin.js')
  return { ...loaded, waits }
}

test('a device login shows the code and page, polls until approved, and keeps the grant', async (t) => {
  const { login, waits } = await polling(t, 'device')
  const setup = await setUp(
    t,
    {
      tokenFailures: [
        { status: 400, body: { error: 'slow_down' } },
        { status: 503, body: { error: 'temporarily_unavailable' } },
        { status: 502, body: 'down', type: 'text/plain' },
      ],
      // Not PEEK, so the polls are told from the looks for another login.
      deviceInterval: 2,
    },
    { method: 'device' },
  )
  setup.context.onPrompt = (prompt) => {
    setup.prompts.push(prompt)
    setTimeout(() => setup.as.approveDevices(), 200)
  }
  const result = await login(setup.context)
  const [prompt] = setup.prompts
  assert.equal(prompt.method, 'device')
  assert.equal(prompt.userCode, 'ABCD-EFGH')
  assert.equal(prompt.url, `${setup.as.issuer}/activate`)
  assert.equal(
    prompt.verificationUriComplete,
    `${setup.as.issuer}/activate?user_code=ABCD-EFGH`,
  )
  assert.equal(prompt.resumed, false)
  assert.ok(prompt.expiresAt <= Date.now() + WAIT)
  assert.deepEqual(setup.opened, [])
  assert.equal(result.clientId, 'gw')
  assert.ok(setup.as.valid.has((await grantOf(setup))!.accessToken))
  assert.equal(await pendingOf(setup), undefined)
  // The server's interval, then five seconds more once it asked to slow
  // down, until approved. Between them, looks for another process's login,
  // as many as the lock and the polls took.
  const [first, ...rest] = waits.filter((ms) => ms !== PEEK)
  assert.equal(first, 2000)
  assert.ok(rest.length >= 2, String(waits))
  assert.deepEqual(new Set(rest), new Set([7000]))
  const start = setup.as.requests.find((one) => one.path.endsWith('/device'))!
  const form = new URLSearchParams(start.body)
  assert.equal(form.get('scope'), 'read')
  assert.equal(form.get('resource'), setup.as.resource)
})

test('a device login cut short is resumed with the same code', async (t) => {
  const { login, OAuthLoginError } = await polling(t, 'device-resume')
  const setup = await setUp(t, {}, { method: 'device', timeout: 2000 })
  await assert.rejects(login(setup.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'timeout')
    return true
  })
  const kept = (await pendingOf(setup))!
  assert.equal(kept.userCode, 'ABCD-EFGH')
  // Approved at once: a login still polling long after has missed it, and
  // fails then, not at the code's end ten minutes on.
  setup.context.timeout = 20_000
  setup.context.onPrompt = (prompt) => {
    setup.prompts.push(prompt)
    setup.as.approveDevices()
  }
  await login(setup.context)
  assert.equal(setup.prompts[1].resumed, true)
  assert.equal(
    setup.as.requests.filter((one) => one.path.endsWith('/device')).length,
    1,
  )
  // Another scope, or another client, is a new device login. The one cut
  // short is not shown meanwhile, though it is kept and live: it asks
  // something else, so it is no login this one waits on.
  for (const change of [
    (s: SetUp) => void (s.context.scope = 'write'),
    (s: SetUp) => void (s.context.clientSettings = { clientId: 'other' }),
  ]) {
    const again = await setUp(
      t,
      // Each device login's own code, as servers give.
      { clients: { gw: '', other: '' }, deviceUserCodes: 'each' },
      { method: 'device' },
    )
    await leftAtPrompt(again, login)
    assert.equal((await pendingOf(again))!.userCode, 'ABCD-EFGH')
    const before = again.prompts.length
    change(again)
    again.context.timeout = 20_000
    again.context.onPrompt = (prompt) => {
      again.prompts.push(prompt)
      again.as.approveDevices()
    }
    // The lock slow to come: this login looks for another's meanwhile.
    const storage = again.context.storage as FileOAuthStorage
    const lock = storage.lock.bind(storage)
    storage.lock = async (...args: Parameters<typeof lock>) => {
      await timers.setTimeout(150)
      return lock(...args)
    }
    await login(again.context)
    // Its own new code alone: never the one cut short as another's.
    assert.deepEqual(
      again.prompts
        .slice(before)
        .map(({ userCode, resumed, runByAnother }) => ({
          userCode,
          resumed,
          runByAnother,
        })),
      [{ userCode: 'ABCD-EFG2', resumed: false, runByAnother: false }],
    )
  }
})

test('a device login turned down, expired or refused says so, and is not kept', async (t) => {
  const { login, OAuthLoginError } = await polling(t, 'device-fail')
  for (const [body, failure] of [
    [{ error: 'access_denied' }, 'denied'],
    [{ error: 'expired_token' }, 'expired'],
    [{ error: 'invalid_grant' }, 'refused'],
  ] as const) {
    const setup = await setUp(
      t,
      {
        tokenFailures: [{ status: 400, body }],
      },
      { method: 'device' },
    )
    await assert.rejects(login(setup.context), (error: unknown) => {
      assert.ok(error instanceof OAuthLoginError, String(error))
      assert.equal(error.failure, failure)
      return true
    })
    assert.equal(await pendingOf(setup), undefined)
  }
  // An answer with no device code in it: refused, with no error to go by.
  const none = await setUp(
    t,
    { failing: { '/device': 200 } },
    { method: 'device' },
  )
  await assert.rejects(login(none.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'refused')
    assert.match(
      error.message,
      /is missing device_code, user_code or verification_uri$/,
    )
    return true
  })
})

test('a device code that runs out while waiting ends the login', async (t) => {
  const { login, OAuthLoginError } = await polling(t, 'device-expiry')
  const setup = await setUp(t, { deviceExpiresIn: 1 }, { method: 'device' })
  await assert.rejects(login(setup.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'expired')
    assert.match(
      error.message,
      /device code expired before the sign-in was approved/,
    )
    return true
  })
  assert.ok(setup.prompts[0].expiresAt <= Date.now())
})

test('a device login where the server offers none, or will not start one, is refused', async (t) => {
  const { login, OAuthLoginError } = await polling(t, 'device-none')
  const none = await setUp(
    t,
    {
      metadataChange: (m) => {
        delete m.device_authorization_endpoint
        return m
      },
    },
    { method: 'device' },
  )
  await assert.rejects(login(none.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'unsupported')
    assert.equal(
      error.message,
      `The authorization server ${none.as.issuer} offers no device sign-in`,
    )
    return true
  })
  const unknown = await setUp(
    t,
    {},
    {
      method: 'device',
      clientSettings: { clientId: 'stranger' },
    },
  )
  await assert.rejects(login(unknown.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'refused')
    assert.equal(error.serverError, 'invalid_client')
    return true
  })
  // Anything else is passed on as it is.
  const broken = await setUp(t, {}, { method: 'device' })
  broken.server.deviceAuthorizationEndpoint = new URL('http://127.0.0.1:1/x')
  await assert.rejects(login(broken.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'failed')
    return true
  })
  const odd = await setUp(t, {}, { method: 'device' })
  odd.context.storage = {
    read: (r) => odd.storage.read(r),
    write: async () => {
      throw new TypeError('odd')
    },
    remove: (r, e) => odd.storage.remove(r, e),
    list: (k, m) => odd.storage.list(k, m),
    lock: (r, fn) => odd.storage.lock(r, fn),
  }
  await assert.rejects(login(odd.context), TypeError)
})

test('a device login cancelled while polling stops at once', async (t) => {
  const { login, OAuthLoginError } = await polling(t, 'device-cancel')
  const controller = new AbortController()
  const setup = await setUp(
    t,
    {},
    {
      method: 'device',
      signal: controller.signal,
      onPrompt: () => setTimeout(() => controller.abort(), 60),
    },
  )
  await assert.rejects(login(setup.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'cancelled')
    return true
  })
  assert.ok(await pendingOf(setup))
})

test('a browser login that is listened for does not wait on a paste as well', async (t) => {
  let asked = 0
  const setup = await setUp(
    t,
    {},
    {
      readAnswer: async () => {
        asked++
        return ''
      },
    },
  )
  await login(setup.context)
  assert.equal(asked, 0)
  assert.ok(await grantOf(setup))
})

test('a pending login that cannot be let go does not fail a login that succeeded', async (t) => {
  const setup = await setUp(t)
  const storage = setup.storage
  setup.context.storage = {
    read: (r) => storage.read(r),
    write: (r, v, e) => storage.write(r, v, e),
    remove: async () => {
      throw new Error('read-only now')
    },
    list: (k, m) => storage.list(k, m),
    lock: (r, fn) => storage.lock(r, fn),
  }
  await login(setup.context)
  assert.ok(await grantOf(setup))
})

test('a device code kept past its end is not resumed', async (t) => {
  const { login } = await polling(t, 'device-stale')
  const setup = await setUp(t, {}, { method: 'device' })
  await leftAtPrompt(setup, login)
  const kept = (await setup.storage.read(setup.pending))!
  await setup.storage.write(
    setup.pending,
    { ...(kept.value as PendingValue), expiresAt: Date.now() - 1 },
    kept.generation,
  )
  setup.context.timeout = undefined
  setup.context.onPrompt = (prompt) => {
    setup.prompts.push(prompt)
    setup.as.approveDevices()
  }
  await login(setup.context)
  assert.equal(setup.prompts[1].resumed, false)
  assert.equal(
    setup.as.requests.filter((one) => one.path.endsWith('/device')).length,
    2,
  )
})

test('a device login cancelled during a poll the server has not answered stops at once', async (t) => {
  const { login, OAuthLoginError } = await polling(t, 'device-hang')
  const controller = new AbortController()
  let stopped = 0
  const setup: SetUp = await setUp(
    t,
    { tokenFailures: [{ hang: true }] },
    {
      method: 'device',
      signal: controller.signal,
      // Once the poll is under way, unanswered. Not waited for: the
      // login polls once the prompt is shown.
      onPrompt: () =>
        void (async () => {
          for (let i = 0; i < 1000 && setup.as.grants.hung !== 1; i++)
            await timers.setTimeout(10)
          stopped = Date.now()
          controller.abort()
        })(),
    },
  )
  await assert.rejects(login(setup.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'cancelled')
    return true
  })
  assert.equal(setup.as.grants.hung, 1)
  assert.ok(Date.now() - stopped < 5000)
})

test('a registration the server no longer knows, whose sign-in never comes back, is let go when the login times out', async (t) => {
  // The server shows its own error page for a client it forgot (RFC 6749
  // §4.1.2.1): the browser is never sent back.
  const setup = await setUp(t, { clients: {} }, { clientSettings: {} })
  const { createServer } = await import('node:http')
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = (probe.address() as { port: number }).port
  await new Promise((resolve) => probe.close(resolve))
  const redirectUri = `http://localhost:${port}/callback`
  await setup.storage.write(
    { kind: 'client', key: { issuer: setup.as.issuer, redirectUri } },
    { clientId: 'forgotten' },
    0,
  )
  const statuses: number[] = []
  setup.context.timeout = 2000
  setup.context.openBrowser = async (url) => {
    void browse(url).then(
      (status) => statuses.push(status),
      () => {},
    )
    return true
  }
  await assert.rejects(login(setup.context), rejects('timeout'))
  assert.equal(
    new URL(setup.prompts[0].url).searchParams.get('client_id'),
    'forgotten',
  )
  assert.deepEqual(await setup.storage.list('client'), [])
  // The next login registers anew, and signs in.
  setup.context.timeout = undefined
  setup.context.openBrowser = async (url) => {
    void browse(url).catch(() => {})
    return true
  }
  const result = await login(setup.context)
  assert.notEqual(result.clientId, 'forgotten')
  // A client configured is the user's: never let go.
  const configured = await setUp(
    t,
    { clients: {} },
    { clientSettings: { clientId: 'mine' }, timeout: 2000 },
  )
  // Even one kept as a registration, as when a user configures the id a
  // registration gave them.
  await configured.storage.write(
    {
      kind: 'client',
      key: { issuer: configured.as.issuer, redirectUri },
    },
    { clientId: 'mine' },
    0,
  )
  await assert.rejects(login(configured.context), rejects('timeout'))
  assert.equal(
    new URL(configured.prompts[0].url).searchParams.get('redirect_uri'),
    redirectUri,
  )
  assert.deepEqual(
    (await configured.storage.list('client')).map(
      (one) => (one.value as { clientId: string }).clientId,
    ),
    ['mine'],
  )
})

test('a prompt that cannot be shown fails the login', async (t) => {
  const setup = await setUp(
    t,
    {},
    {
      onPrompt: async () => {
        throw new Error('chat is down')
      },
    },
  )
  await assert.rejects(login(setup.context), /chat is down/)
  assert.equal(await grantOf(setup), undefined)
})

test('what cannot be stored, or a lock lost, fails the login as a login failure', async (t) => {
  const { OAuthConflictError, OAuthStorageError } =
    await import('../src/lib/oauthStorage.js')
  const { LockLostError } = await import('../src/lib/fileLock.js')
  for (const error of [
    new OAuthStorageError('Could not save the pending record'),
    new OAuthConflictError({ kind: 'pending', key: {} }, 0),
    new LockLostError('/x'),
  ]) {
    const setup = await setUp(t)
    const storage = setup.storage
    setup.context.storage = {
      read: (r) => storage.read(r),
      write: async (r, v, e) => {
        if (r.kind === 'pending') throw error
        return storage.write(r, v, e)
      },
      remove: (r, e) => storage.remove(r, e),
      list: (k, m) => storage.list(k, m),
      lock: (r, fn) => storage.lock(r, fn),
    }
    await assert.rejects(login(setup.context), (thrown: unknown) => {
      rejects('failed')(thrown)
      assert.equal((thrown as Error).cause, error)
      return true
    })
  }
})

test('a lock another holds past the store’s own wait is asked for again; one given up on is let go unused', async (t) => {
  const { LockBusyError } = await import('../src/lib/fileLock.js')
  const setup = await setUp(t)
  const storage = setup.storage
  let busy = 2
  setup.context.storage = {
    read: (r) => storage.read(r),
    write: (r, v, e) => storage.write(r, v, e),
    remove: (r, e) => storage.remove(r, e),
    list: (k, m) => storage.list(k, m),
    lock: async (r, fn) => {
      if (busy-- > 0) throw new LockBusyError('/x', 1)
      return storage.lock(r, fn)
    },
  }
  await login(setup.context)
  assert.equal(busy, -1)
  // Given up on while waiting: when the lock comes, nothing runs under it.
  const controller = new AbortController()
  const late = await setUp(t, {}, { signal: controller.signal })
  let granted: () => void
  const lockFree = new Promise<void>((resolve) => (granted = resolve))
  let ran: unknown = 'not yet'
  let held: () => void
  const lockHeld = new Promise<void>((resolve) => (held = resolve))
  late.context.storage = {
    read: (r) => late.storage.read(r),
    write: (r, v, e) => late.storage.write(r, v, e),
    remove: (r, e) => late.storage.remove(r, e),
    list: (k, m) => late.storage.list(k, m),
    lock: async (r, fn) => {
      // Given up on while it waits for the lock.
      setTimeout(() => controller.abort(), 30)
      await lockFree
      return late.storage.lock(r, async (lock) => {
        ran = await fn(lock)
        held!()
        return ran
      })
    },
  }
  await assert.rejects(login(late.context), rejects('cancelled'))
  granted!()
  await Promise.race([lockHeld, timers.setTimeout(5000)])
  assert.equal(ran, undefined)
  assert.equal(late.prompts.length, 0)
  // Any other failure to lock is the login's.
  const broken = await setUp(t)
  broken.context.storage = {
    ...broken.context.storage,
    read: (r) => broken.storage.read(r),
    write: (r, v, e) => broken.storage.write(r, v, e),
    remove: (r, e) => broken.storage.remove(r, e),
    list: (k, m) => broken.storage.list(k, m),
    lock: async () => {
      throw new LockLostError('/y')
    },
  }
  const { LockLostError } = await import('../src/lib/fileLock.js')
  await assert.rejects(login(broken.context), rejects('failed'))
})

test('a login with no client configured is shown another process’s login of what it asks, whatever client that registered', async (t) => {
  // Its own client is known only under the lock, which another holds
  // throughout: the one there registered a client of its own.
  const setup = await setUp(t, {}, { clientSettings: {} })
  const storage = setup.storage
  setup.context.storage = {
    read: async (r) =>
      r.kind === 'pending'
        ? {
            value: {
              method: 'browser',
              clientId: 'registered-elsewhere',
              scope: setup.context.scope,
              resource: setup.context.resource,
              expiresAt: Date.now() + 60000,
              url: 'https://a.example/elsewhere',
            } satisfies PendingValue,
            generation: 1,
          }
        : storage.read(r),
    write: (r, v, e) => storage.write(r, v, e),
    remove: (r, e) => storage.remove(r, e),
    list: (k, m) => storage.list(k, m),
    lock: () => new Promise(() => {}),
  }
  const { login } = await polling(t, 'watch-registered')
  const controller = new AbortController()
  setup.context.signal = controller.signal
  // Given up on once shown; not shown, in a few seconds.
  setup.context.timeout = 3000
  setup.context.onPrompt = (prompt) => {
    setup.prompts.push(prompt)
    controller.abort()
  }
  await assert.rejects(login(setup.context))
  assert.deepEqual(
    setup.prompts.map(({ url, runByAnother }) => ({ url, runByAnother })),
    [{ url: 'https://a.example/elsewhere', runByAnother: true }],
  )
})

test('while another holds the login, what it shows is looked at again, and a failure to look is ignored', async (t) => {
  // Held elsewhere for a while: the pending record changes, then cannot be
  // read, then the lock comes free as one look is under way.
  const setup = await setUp(t)
  const storage = setup.storage
  // Asking what this login would: another process's login of it.
  const pending = (url: string): PendingValue => ({
    method: 'browser',
    clientId: 'gw',
    scope: setup.context.scope,
    resource: setup.context.resource,
    expiresAt: Date.now() + 60000,
    url,
  })
  let reads = 0
  let released = false
  let free: () => void
  const lockFree = new Promise<void>((resolve) => (free = resolve))
  let lookDone: () => void
  const lastLook = new Promise<void>((resolve) => (lookDone = resolve))
  let holding: () => void
  const held = new Promise<void>((resolve) => (holding = resolve))
  setup.context.storage = {
    read: async (r) => {
      if (r.kind !== 'pending' || released) return storage.read(r)
      reads++
      if (reads === 1) return undefined
      if (reads === 2)
        return { value: pending('https://a.example/1'), generation: 1 }
      if (reads === 3)
        return { value: pending('https://a.example/1'), generation: 1 }
      if (reads === 4) throw new Error('busy')
      if (reads === 5)
        return { value: pending('https://a.example/2'), generation: 2 }
      // A look under way as the lock comes free: not shown. The login's
      // own reads from here on are the store's.
      released = true
      free!()
      await held
      // Done once whatever it would show has been shown.
      setTimeout(() => lookDone!(), 20)
      return { value: pending('https://a.example/3'), generation: 3 }
    },
    write: (r, v, e) => storage.write(r, v, e),
    remove: (r, e) => storage.remove(r, e),
    list: (k, m) => storage.list(k, m),
    lock: async (r, fn) => {
      await lockFree
      return storage.lock(r, (lock) => {
        const running = fn(lock)
        holding!()
        return running
      })
    },
  }
  const { login, waits } = await polling(t, 'watch')
  setup.context.onPrompt = (prompt) => {
    setup.prompts.push(prompt)
    if (!prompt.runByAnother) void browse(prompt.url).catch(() => {})
  }
  await login(setup.context)
  await lastLook
  assert.ok(waits.filter((ms) => ms === PEEK).length >= 5)
  const shown = setup.prompts.filter((prompt) => prompt.runByAnother)
  assert.deepEqual(
    shown.map((prompt) => prompt.url),
    ['https://a.example/1', 'https://a.example/2'],
  )
  assert.equal(setup.prompts.at(-1)!.runByAnother, false)
})

test('a device login polls at least a second apart, never past its code’s end, and lets go a client the server forgot', async (t) => {
  const { login, waits } = await polling(t, 'device-bounds')
  for (const [interval, first] of [
    [0.01, 1000],
    [3_000_000, undefined],
  ] as const) {
    const setup = await setUp(t, {}, { method: 'device' })
    await leftAtPrompt(setup, login)
    const kept = (await setup.storage.read(setup.pending))!
    const value = kept.value as PendingValue
    await setup.storage.write(
      setup.pending,
      { ...value, interval },
      kept.generation,
    )
    setup.context.timeout = undefined
    setup.context.onPrompt = (prompt) => {
      setup.prompts.push(prompt)
      setup.as.approveDevices()
    }
    waits.length = 0
    await login(setup.context)
    // The last wait is the one poll before the approval is seen.
    const poll = waits.at(-1)!
    if (first) assert.equal(poll, first)
    else {
      assert.ok(poll <= value.expiresAt - Date.now() + 1000)
      assert.ok(poll > 500_000)
    }
  }
  // A registration the server forgot is let go when it refuses to start.
  const setup = await setUp(
    t,
    { clients: {} },
    {
      method: 'device',
      clientSettings: {},
    },
  )
  await setup.storage.write(
    { kind: 'client', key: { issuer: setup.as.issuer, redirectUri: '' } },
    { clientId: 'forgotten' },
    0,
  )
  await assert.rejects(login(setup.context), (error: Error) => {
    assert.equal((error as { failure?: string }).failure, 'refused')
    return true
  })
  assert.deepEqual(await setup.storage.list('client'), [])
})

test('a login given up on while the lock is busy stops asking for it, and one timed out waiting says so', async (t) => {
  const { LockBusyError } = await import('../src/lib/fileLock.js')
  const controller = new AbortController()
  const setup = await setUp(t, {}, { signal: controller.signal })
  let asked = 0
  setup.context.storage = {
    read: (r) => setup.storage.read(r),
    write: (r, v, e) => setup.storage.write(r, v, e),
    remove: (r, e) => setup.storage.remove(r, e),
    list: (k, m) => setup.storage.list(k, m),
    lock: async () => {
      // Given up on while the lock is busy.
      if (++asked === 1) setTimeout(() => controller.abort(), 10)
      await new Promise((resolve) => setTimeout(resolve, 30))
      throw new LockBusyError('/x', 30)
    },
  }
  await assert.rejects(login(setup.context), rejects('cancelled'))
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(asked, 1)
  // Never given the lock in time.
  const waiting = await setUp(t, {}, { timeout: 50 })
  waiting.context.storage = {
    ...setup.context.storage,
    lock: () => new Promise(() => {}),
  }
  await assert.rejects(login(waiting.context), rejects('timeout'))
})

test('a registration that cannot be let go after a timeout still reports the timeout', async (t) => {
  const setup = await setUp(
    t,
    { clients: {} },
    {
      clientSettings: {},
      timeout: 2000,
      openBrowser: async () => false,
    },
  )
  const storage = setup.storage
  setup.context.storage = {
    read: (r) => storage.read(r),
    write: (r, v, e) => storage.write(r, v, e),
    remove: async (r, e) => {
      if (r.kind === 'client') throw new Error('read-only')
      return storage.remove(r, e)
    },
    list: (k, m) => storage.list(k, m),
    lock: (r, fn) => storage.lock(r, fn),
  }
  await assert.rejects(login(setup.context), rejects('timeout'))
  assert.equal((await storage.list('client')).length, 1)
})

test('a device login kept for another resource, or by a client no longer the one, is started anew', async (t) => {
  const { login } = await polling(t, 'device-resource')
  for (const [options, change, otherwise] of [
    [
      {},
      { clientSettings: { clientId: 'gw' } },
      { resource: 'https://elsewhere.example/mcp' },
    ],
    // A client registered, not configured: known only under the lock.
    [
      { clients: {} },
      { clientSettings: {} },
      { clientId: 'registered-before' },
    ],
  ] as const) {
    const setup = await setUp(
      t,
      // Each device login's own code, as servers give.
      { ...options, deviceUserCodes: 'each' },
      { method: 'device', ...change },
    )
    // Left once shown, its record kept.
    const shown = setup.context.onPrompt
    const controller = new AbortController()
    setup.context.signal = controller.signal
    setup.context.onPrompt = (prompt) => {
      shown(prompt)
      controller.abort()
    }
    await assert.rejects(login(setup.context))
    setup.context.signal = undefined
    const kept = (await setup.storage.read(setup.pending))!
    await setup.storage.write(
      setup.pending,
      { ...(kept.value as PendingValue), ...otherwise },
      kept.generation,
    )
    setup.prompts.length = 0
    setup.context.onPrompt = (prompt) => {
      setup.prompts.push(prompt)
      if (!prompt.runByAnother) setup.as.approveDevices()
    }
    await login(setup.context)
    // Its own, with a new code. Before the lock, a client registered is not
    // known yet: the one kept may be shown meanwhile as another's.
    const own = setup.prompts.filter((prompt) => !prompt.runByAnother)
    assert.deepEqual(
      own.map(({ userCode, resumed }) => ({ userCode, resumed })),
      [{ userCode: 'ABCD-EFG2', resumed: false }],
    )
    assert.equal(
      setup.as.requests.filter((one) => one.path.endsWith('/device')).length,
      2,
    )
  }
})

test('the redirect’s host can be an address, and the listener somewhere else', async (t) => {
  // GitHub-style servers want 127.0.0.1 in the redirect; the kept port is
  // used again at that host, and a redirect at another host is not one.
  const setup = await setUp(
    t,
    { clients: {} },
    { clientSettings: {}, callbackHost: '127.0.0.1' },
  )
  await login(setup.context)
  const redirect = (n: number) =>
    new URL(new URL(setup.prompts[n].url).searchParams.get('redirect_uri')!)
  assert.match(redirect(0).href, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  await login(setup.context)
  assert.equal(redirect(1).href, redirect(0).href)
  // The same issuer's registration at 127.0.0.1 is not localhost's.
  const other = await setUp(t, { clients: {} }, { clientSettings: {} })
  const kept = await setup.storage.list('client')
  for (const one of kept)
    await other.storage.write(
      { kind: 'client', key: { ...one.key, issuer: other.as.issuer } },
      one.value,
      0,
    )
  await login(other.context)
  assert.match(
    new URL(other.prompts[0].url).searchParams.get('redirect_uri')!,
    /^http:\/\/localhost:\d+\/callback$/,
  )
  assert.notEqual(
    new URL(new URL(other.prompts[0].url).searchParams.get('redirect_uri')!)
      .port,
    redirect(0).port,
  )
})

test('where the server takes a metadata document, a login signs in as supergateway’s own, at a redirect it lists', async (t) => {
  const published = JSON.parse(
    readFileSync(
      join(import.meta.dirname, '..', 'docs', 'oauth', 'v1', 'client.json'),
      'utf8',
    ),
  ) as { client_id: string; redirect_uris: string[] }
  for (const callbackHost of [undefined, '127.0.0.1']) {
    const setup = await setUp(
      t,
      {
        // Known to it as a public client, at any redirect.
        clients: { [published.client_id]: '' },
        metadataChange: (metadata) => ({
          ...metadata,
          client_id_metadata_document_supported: true,
        }),
      },
      // Bounded only so a document that drifts fails rather than hangs.
      { clientSettings: {}, callbackHost, timeout: 30000 },
    )
    const grant = await login(setup.context)
    assert.equal(grant.clientId, published.client_id)
    const asked = new URL(setup.prompts[0].url).searchParams
    assert.equal(asked.get('client_id'), published.client_id)
    // The redirect is one the document lists, but for its port.
    const redirect = new URL(asked.get('redirect_uri')!)
    assert.notEqual(redirect.port, '')
    redirect.port = ''
    assert.ok(
      published.redirect_uris.includes(redirect.href),
      `${redirect.href} is not in the document`,
    )
    // Nothing registered, nothing kept but the grant.
    assert.equal(
      setup.as.requests.filter((one) => one.path.endsWith('/register')).length,
      0,
    )
    assert.deepEqual(await setup.storage.list('client'), [])
  }
})

test('an IPv6 host is written in brackets, and the listener listens where it is told', async (t) => {
  const setup = await setUp(
    t,
    {},
    { callbackHost: '::1', callbackListen: '127.0.0.1', timeout: 20_000 },
  )
  const controller = new AbortController()
  setup.context.signal = controller.signal
  let answered: number | undefined
  setup.context.openBrowser = async (url) => {
    const redirect = new URL(new URL(url).searchParams.get('redirect_uri')!)
    assert.equal(redirect.hostname, '[::1]')
    // Listening on 127.0.0.1, as told, though the redirect names ::1.
    const res = await fetch(
      `http://127.0.0.1:${redirect.port}${redirect.pathname}?state=wrong`,
    )
    await res.text()
    answered = res.status
    // Answered: nothing more to wait for.
    controller.abort()
    return true
  }
  await assert.rejects(login(setup.context), rejects('cancelled'))
  assert.equal(answered, 400)
})

// `hosted`: the browser comes back to the gateway's connect page, which
// hands over what it was sent. Nothing listens here, even on loopback,
// where the gateway's own port is the page's.
test('a hosted login takes the answer the gateway’s page was sent, and opens no browser', async (t) => {
  // A port something already listens on: the gateway's.
  const busy = await startOAuthServer()
  t.after(() => busy.close())
  const redirectUrl = `${busy.origin}/.supergateway/oauth/callback`
  let landed: URL | undefined
  const setup = await setUp(
    t,
    { registration: true },
    {
      method: 'hosted',
      clientSettings: {},
      redirectUrl,
      onPrompt: (prompt) => {
        setup.prompts.push(prompt)
        void landing(prompt.url).then((back) => (landed = back))
      },
      readAnswer: async () => {
        while (!landed) await new Promise((resolve) => setTimeout(resolve, 5))
        return landed.href
      },
    },
  )
  await login(setup.context)
  assert.deepEqual(setup.opened, [])
  assert.equal(setup.prompts[0].method, 'hosted')
  assert.equal(landed!.href.split('?')[0], redirectUrl)
  assert.ok(await grantOf(setup))
  // It registered as a web client, for that page.
  const registered = setup.as.requests.find((r) => r.path === '/register')!
  const asked = JSON.parse(registered.body)
  assert.equal(asked.application_type, 'web')
  assert.deepEqual(asked.redirect_uris, [redirectUrl])
})

test('a browser login still registers as a native client', async (t) => {
  const setup = await setUp(t, {}, { clientSettings: {} })
  signInWhenShown(setup)
  await login(setup.context)
  const registered = setup.as.requests.find((r) => r.path === '/register')!
  assert.equal(JSON.parse(registered.body).application_type, 'native')
})

test('a hosted login needs the page’s address, and what it is sent', async (t) => {
  for (const change of [
    { readAnswer: undefined, redirectUrl: 'https://gw.example/cb' },
    { readAnswer: async () => '', redirectUrl: undefined },
  ]) {
    const setup = await setUp(t, {}, { method: 'hosted', ...change })
    await assert.rejects(
      login(setup.context),
      rejects(
        'unsupported',
        /Signing in through the gateway's own page needs that page's address, and what is sent to it/,
      ),
    )
    assert.equal(setup.prompts.length, 0)
  }
})

test('a server configured by its endpoints alone, that names itself, is told how to be named', async (t) => {
  const setup = await setUp(t, { iss: true })
  const { authServer } = await discover(new URL(setup.as.resource), {
    endpoints: {
      tokenUrl: setup.server.tokenEndpoint.href,
      authorizationUrl: setup.server.authorizationEndpoint!.href,
    },
  })
  const record: OAuthRecord = {
    kind: 'grant',
    key: { ...setup.record.key, issuer: authServer.issuer },
  }
  const error = await login({
    ...setup.context,
    record,
    server: authServer,
  }).then(
    () => assert.fail('signed in'),
    (error: unknown) => error as Error,
  )
  assert.ok(error instanceof OAuthLoginError, String(error))
  assert.equal(error.failure, 'mismatch')
  assert.equal(
    error.message,
    `The sign-in came back from ${setup.as.issuer}, not ${authServer.issuer}: if ${setup.as.issuer} is the server configured, set its "issuer" to ${setup.as.issuer}`,
  )
  // A server whose issuer was looked up or configured is not told so.
  const named = await setUp(
    t,
    { iss: true },
    {
      openBrowser: async (url) => {
        void browse(url, (back) =>
          back.searchParams.set('iss', 'https://evil.example'),
        ).catch(() => {})
        return true
      },
    },
  )
  await assert.rejects(login(named.context), (error: Error) => {
    assert.doesNotMatch(error.message, /set its "issuer"/)
    return true
  })
})

test('a login turned down keeps the client it registered: only one timed out lets it go', async (t) => {
  const setup = await setUp(
    t,
    { clients: {}, deny: true },
    { clientSettings: {} },
  )
  await assert.rejects(
    login(setup.context),
    rejects('denied', undefined, 'access_denied'),
  )
  assert.equal((await setup.storage.list('client')).length, 1)
})

test('a redirect kept for another server’s client is not this login’s to use again', async (t) => {
  // The ports the login listens at, as it asks for them: whether a port
  // is tried does not hang on what the system hands out for any free one.
  const tried: string[] = []
  t.mock.module('../src/lib/oauthCallback.js', {
    namedExports: {
      ...callbacks,
      listenForCallback: (options: CallbackOptions) => {
        tried.push(new URL(options.redirectUri).port)
        return callbacks.listenForCallback(options)
      },
    },
  })
  const copy = 'redirect-kept-elsewhere'
  const { login } = (await import(
    `../src/lib/oauthLogin.js?${copy}`
  )) as typeof import('../src/lib/oauthLogin.js')
  const setup = await setUp(t)
  await setup.storage.write(
    {
      kind: 'client',
      key: {
        issuer: 'https://other.example',
        redirectUri: 'http://localhost:1/callback',
      },
    },
    { clientId: 'theirs' },
    0,
  )
  await login(setup.context)
  assert.deepEqual(tried, ['0'])
})

test('a metadata document’s client the server refuses is not looked for among registrations', async (t) => {
  const setup = await setUp(
    t,
    {
      clients: {},
      metadataChange: (metadata) => ({
        ...metadata,
        client_id_metadata_document_supported: true,
      }),
    },
    {
      method: 'device',
      clientSettings: {
        clientMetadataUrl: 'https://gw.example/client.json',
        registration: 'cimd',
      },
    },
  )
  const storage = setup.storage
  setup.context.storage = {
    read: async (r) => {
      if (r.kind === 'client') throw new Error('registrations unreadable')
      return storage.read(r)
    },
    write: (r, v, e) => storage.write(r, v, e),
    remove: (r, e) => storage.remove(r, e),
    list: (k, m) => storage.list(k, m),
    lock: (r, fn) => storage.lock(r, fn),
  }
  await assert.rejects(
    login(setup.context),
    rejects('refused', /invalid_client/, 'invalid_client'),
  )
})

test('a device login the server cannot start now keeps the client it registered', async (t) => {
  const setup = await setUp(
    t,
    { clients: {}, failing: { '/device': 503 } },
    { method: 'device', clientSettings: {} },
  )
  await assert.rejects(login(setup.context), rejects('failed'))
  assert.equal((await setup.storage.list('client')).length, 1)
})

test('a device login registers for the device grant, and the scope it asks for', async (t) => {
  const { login } = await polling(t, 'device-register')
  const setup = await setUp(
    t,
    { clients: {} },
    { method: 'device', clientSettings: {} },
  )
  setup.context.onPrompt = (prompt) => {
    setup.prompts.push(prompt)
    setup.as.approveDevices()
  }
  await login(setup.context)
  const registrations = setup.as.requests.filter((one) =>
    one.path.endsWith('/register'),
  )
  assert.equal(registrations.length, 1)
  const asked = JSON.parse(registrations[0].body)
  assert.deepEqual(asked.grant_types, [
    'urn:ietf:params:oauth:grant-type:device_code',
    'refresh_token',
  ])
  assert.equal(asked.scope, 'read')
  assert.deepEqual(asked.redirect_uris, [])
})

test('a device login is started with the request settings it was given', async (t) => {
  const controller = new AbortController()
  const setup = await setUp(
    t,
    {},
    {
      method: 'device',
      signal: controller.signal,
      onPrompt: () => controller.abort(),
    },
  )
  setup.context.request = {
    originHeaders: {
      origin: setup.as.origin,
      headers: { 'x-access': 'yes' },
    },
  }
  await assert.rejects(login(setup.context), rejects('cancelled'))
  const started = setup.as.requests.filter((one) => one.path === '/device')
  assert.equal(started.length, 1)
  assert.equal(started[0].headers['x-access'], 'yes')
})

test('a device login cancelled between polls stops at once, however long the server has it wait', async (t) => {
  const controller = new AbortController()
  let stopped = 0
  const setup = await setUp(
    t,
    { deviceInterval: 30 },
    {
      method: 'device',
      signal: controller.signal,
      onPrompt: () => {
        stopped = Date.now()
        controller.abort()
      },
    },
  )
  await assert.rejects(login(setup.context), rejects('cancelled'))
  // Not after the 30 s the server asked for.
  assert.ok(Date.now() - stopped < 10_000)
})

test('another process’s login that has run out is not shown to one waiting for it', async (t) => {
  const { login, OAuthLoginError } = await polling(t, 'watch-ran-out')
  const setup = await setUp(t)
  // Kept until this very moment: already over.
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const storage = setup.storage
  const controller = new AbortController()
  setup.context.signal = controller.signal
  let looks = 0
  setup.context.storage = {
    read: async (r) => {
      if (r.kind !== 'pending') return storage.read(r)
      // Given up on after a few looks.
      if (++looks === 5) controller.abort()
      return {
        value: {
          method: 'browser',
          clientId: 'gw',
          scope: setup.context.scope,
          resource: setup.context.resource,
          expiresAt: now,
          url: 'https://a.example/ran-out',
        } satisfies PendingValue,
        generation: 1,
      }
    },
    write: (r, v, e) => storage.write(r, v, e),
    remove: (r, e) => storage.remove(r, e),
    list: (k, m) => storage.list(k, m),
    lock: () => new Promise(() => {}),
  }
  await assert.rejects(login(setup.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'cancelled')
    return true
  })
  assert.ok(looks >= 5)
  assert.deepEqual(setup.prompts, [])
})

test('a login given up on while another holds it leaves nothing waiting behind', async (t) => {
  // Its waits made timers, so the ones the login module sets are counted,
  // and no other the process holds.
  t.mock.module('node:timers/promises', {
    namedExports: {
      ...timers,
      setTimeout: (
        ms: number,
        value: unknown,
        options?: { signal?: AbortSignal },
      ) =>
        new Promise((resolve, reject) => {
          const signal = options?.signal
          if (signal?.aborted) return reject(signal.reason)
          const timer = setTimeout(() => resolve(value), ms)
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              reject(signal.reason)
            },
            { once: true },
          )
        }),
    },
  })
  const copy = 'given-up-while-held'
  const { login, OAuthLoginError } = (await import(
    `../src/lib/oauthLogin.js?${copy}`
  )) as typeof import('../src/lib/oauthLogin.js')
  const setup = await setUp(t)
  const storage = setup.storage
  const controller = new AbortController()
  setup.context.signal = controller.signal
  setup.context.storage = {
    read: (r) => storage.read(r),
    write: (r, v, e) => storage.write(r, v, e),
    remove: (r, e) => storage.remove(r, e),
    list: (k, m) => storage.list(k, m),
    // Held by another; given up on once asked for.
    lock: () => {
      setImmediate(() => controller.abort())
      return new Promise(() => {})
    },
  }
  const pending = pendingTimers(t, /src[\\/]lib[\\/]oauthLogin\./)
  await assert.rejects(login(setup.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'cancelled')
    return true
  })
  // Its next look at the other login, a second off, is not waited for.
  assert.equal(pending.size, 0)
})

test('a device code kept until this very moment is not resumed', async (t) => {
  const { login } = await polling(t, 'device-kept-to-now')
  const setup = await setUp(t, {}, { method: 'device' })
  await leftAtPrompt(setup, login)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const kept = (await setup.storage.read(setup.pending))!
  await setup.storage.write(
    setup.pending,
    { ...(kept.value as PendingValue), expiresAt: now },
    kept.generation,
  )
  setup.context.onPrompt = (prompt) => {
    setup.prompts.push(prompt)
    setup.as.approveDevices()
  }
  await login(setup.context)
  assert.equal(setup.prompts[1].resumed, false)
})

test('a device code that ends as polling begins is not polled', async (t) => {
  const { login, OAuthLoginError } = await polling(t, 'device-ends-now')
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const setup = await setUp(t, { deviceExpiresIn: 60 }, { method: 'device' })
  setup.context.onPrompt = (prompt) => {
    setup.prompts.push(prompt)
    setup.as.approveDevices()
    // The code's last moment.
    now = prompt.expiresAt
  }
  await assert.rejects(login(setup.context), (error: unknown) => {
    assert.ok(error instanceof OAuthLoginError, String(error))
    assert.equal(error.failure, 'expired')
    return true
  })
  assert.equal(
    setup.as.requests.filter((one) => one.path.endsWith('/token')).length,
    0,
  )
})
