import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { EntryOAuth } from '../src/config/cliForEntry.js'
import type { OAuthSettings } from '../src/config/oauthSettings.js'
import {
  LoginDenialError,
  type LoginDenial,
  type LoginEvent,
} from '../src/lib/loginDenial.js'
import { probing } from '../src/lib/serverHealth.js'
import type { GrantValue } from '../src/lib/oauthGrant.js'
import { FileOAuthStorage, type OAuthRecord } from '../src/lib/oauthStorage.js'
import { UpstreamAuth } from '../src/lib/upstreamAuth.js'
import type { Fetch } from '../src/lib/upstreamFetch.js'
import {
  ConnectPage,
  type Connect,
  type Started,
} from '../src/lib/connectPage.js'
import { remoteFor, remoteLogin } from '../src/lib/redirects.js'
import type { RemoteServer } from '../src/lib/upstreamPeer.js'
import { startOAuthServer, type OAuthServer } from './helpers/oauth-server.js'
import { Browser } from './helpers/browser.js'
import { pendingTimers } from './helpers/own-timers.js'

// A wait that never ends fails the test, rather than hang the run.
const WAITS = { timeout: 30_000 }

// Signing each user in to a remote server with their own account
// (`tokenSharing: "user"`): a request from a user with no grant is answered
// with their link to the connect page, which starts their login once they
// proved who they are; their requests then carry their own token, and
// never another's. Against real authorization servers on loopback: one is
// the issuer of the users' tokens, the other the remote server's.

const BASE = 'https://gw.example'

const principalOf = (issuer: string, subject: string) =>
  `user:${createHash('sha256').update(`sg-principal-v1\0${issuer}\0${subject}`).digest('hex')}`

interface User {
  name: string
  auth: UpstreamAuth
  fetch: Fetch
  user: { id: string; issuer: string }
  record: OAuthRecord
}

interface Setup {
  idp: OAuthServer
  as: OAuthServer
  page: ConnectPage
  connect: Connect
  storage: FileOAuthStorage
  logins: LoginEvent[]
  infos: string[]
  errors: string[]
  dir: string
  /**
   * The browser `name` uses, signed in at both servers as them (from now,
   * and again whenever it opens a link).
   */
  browser(name: string): Browser
  /** A user's sign-in, as one gateway process has it. */
  userOf(
    name: string | undefined,
    settings?: OAuthSettings,
    server?: string,
    /** Whether the library listens for logins (onLogin). */
    listened?: boolean,
  ): User
  /** Where the page listens. */
  local: string
}

// One gateway process; given `another`'s, another process beside it, with
// the same servers and token store.
const setUp = async (t: TestContext, another?: Setup): Promise<Setup> => {
  const idp =
    another?.idp ??
    (await startOAuthServer({ jwt: {}, metadata: 'oidc', iss: true }))
  if (!another) t.after(() => idp.close())
  const as =
    another?.as ?? (await startOAuthServer({ clients: { gw: '' }, iss: true }))
  if (!another) t.after(() => as.close())
  const dir =
    another?.dir ?? mkdtempSync(join(tmpdir(), 'upstream-auth-per-user-'))
  const infos: string[] = []
  const errors: string[] = []
  const logger = {
    info: (...args: unknown[]) => infos.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
  }
  const page = new ConnectPage(logger)
  const server = createServer((req, res) =>
    page.handle(req, res, () => {
      res.writeHead(404)
      res.end()
    }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const auths: UpstreamAuth[] = []
  t.after(async () => {
    page.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    // Logins letting go of their locks first.
    for (let i = 0; i < 300 && auths.some((auth) => auth['running']); i++)
      await delay(10)
    // The first process's store, removed with it.
    if (!another)
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
      } catch {}
  })
  // Each server's part of the page; a user's login starts in their
  // latest sign-in to it, as a process's view of them would.
  const latest = new Map<string, UpstreamAuth>()
  const sites = new Map<string, Connect>()
  const siteOf = (server: string) => {
    let site = sites.get(server)
    if (!site)
      sites.set(
        server,
        (site = page.site({
          server,
          baseUrl: BASE,
          jwt: {
            issuers: [idp.issuer],
            algorithms: ['ES256'],
            clockSkew: 60_000,
          },
          oauthDir: join(dir, 'oauth'),
          start: (user, challenge) =>
            latest.get(`${server}\0${user.id}`)!.connectLogin(challenge),
        })),
      )
    return site
  }
  const connect = siteOf('remote')
  const storage = new FileOAuthStorage(join(dir, 'oauth'), {
    lock: { poll: 5 },
  })
  const logins: LoginEvent[] = []
  // The remote server: who a token is for, if it takes it.
  const send: Fetch = async (_input, init = {}) => {
    const token = new Headers(init.headers)
      .get('authorization')
      ?.replace(/^Bearer /, '')
    if (token && as.valid.has(token))
      return new Response(as.subjects.get(token))
    return new Response('no', {
      status: 401,
      headers: {
        'www-authenticate': `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp", scope="read"`,
      },
    })
  }
  const setup: Setup = {
    idp,
    as,
    page,
    connect,
    storage,
    logins,
    infos,
    errors,
    dir,
    local,
    browser: (name) => {
      idp.signedIn = name
      as.signedIn = `${name}@up`
      const browser = new Browser((url) => url.replace(BASE, local))
      const connect = browser.connect.bind(browser)
      // Whoever opens a link is signed in as `name` at both servers.
      browser.connect = (link, origin) => {
        idp.signedIn = name
        as.signedIn = `${name}@up`
        return connect(link, origin)
      }
      return browser
    },
    userOf: (name, settings = {}, server = 'remote', listened = true) => {
      const user = name && {
        id: principalOf(idp.issuer, name),
        issuer: idp.issuer,
      }
      const oauth: EntryOAuth = {
        settings: { clientId: 'gw', tokenSharing: 'user', ...settings },
        problems: [],
        server,
      }
      const auth = new UpstreamAuth({
        url: new URL(as.resource),
        headers: {},
        logger,
        oauth,
        storage,
        openBrowser: async () => assert.fail('no browser is opened'),
        ...(listened && { onLogin: (event) => logins.push(event) }),
        ...(user && { user, connect: siteOf(server) }),
      })
      auths.push(auth)
      if (user) latest.set(`${server}\0${user.id}`, auth)
      return {
        name: name ?? '',
        auth,
        fetch: auth.wrap(send),
        user: user || { id: '', issuer: '' },
        record: {
          kind: 'grant',
          key: {
            principal: user ? user.id : 'local',
            issuer: as.issuer,
            resource: as.resource,
          },
        },
      }
    },
  }
  return setup
}

// The denial a request got, if it got one.
const denialOf = async (promise: Promise<unknown>): Promise<LoginDenial> => {
  const error = await promise.then(
    (response) => assert.fail(`answered: ${String(response)}`),
    (error: unknown) => error,
  )
  assert.ok(error instanceof LoginDenialError, String(error))
  return error.denial
}

const whoami = async (user: User) => (await user.fetch(BASE)).text()

// Once a request of `user`'s waits for a login (or is about to be sent its
// link): from inside, never guessed by sleeping.
const waiting = (user: User) =>
  new Promise<void>((resolve) => {
    const auth = user.auth as unknown as Record<string, Function>
    const afterLogin = auth.afterLogin
    auth.afterLogin = function (this: unknown, ...args: unknown[]) {
      auth.afterLogin = afterLogin
      const waits = afterLogin.apply(this, args)
      resolve()
      return waits
    }
  })

// What each start of `user`'s login from the page gave it.
const started = (user: User) => {
  const got: Started[] = []
  const start = user.auth.connectLogin.bind(user.auth)
  user.auth.connectLogin = async (challenge) => {
    const one = await start(challenge)
    got.push(one)
    return one
  }
  return got
}

// Once a login asks for `record`'s lock (another holds it).
const askedFor = (setup: Setup, kind: OAuthRecord['kind']) =>
  new Promise<void>((resolve) => {
    const lock = setup.storage.lock.bind(setup.storage)
    setup.storage.lock = (record, fn) => {
      if (record.kind === kind) {
        setup.storage.lock = lock
        resolve()
      }
      return lock(record, fn)
    }
  })

const grantOf = async (setup: Setup, user: User) =>
  (await setup.storage.read(user.record))?.value as GrantValue | undefined

test('a request from no user is refused, and no grant is looked at', async (t) => {
  const setup = await setUp(t)
  const nobody = setup.userOf(undefined)
  const denial = await denialOf(nobody.fetch(BASE))
  assert.equal(denial.reason, 'userRequired')
  assert.equal(denial.code, 'userRequired')
  assert.match(
    denial.message,
    /^remote: each user signs in to it with their own account \("tokenSharing": "user"\), and this request is from no user \(no access token, an API key, or a token a service got for itself\): send it with a user's access token that "jwt" accepts$/,
  )
  assert.equal(denial.url, undefined)
  // Not even the authorization server was looked for.
  assert.deepEqual(setup.as.requests, [])
  assert.deepEqual(setup.logins, [])
  assert.deepEqual(nobody.auth.status(), { state: 'none' })
  // A health check is no one too.
  assert.equal(
    (await denialOf(probing.run(true, () => nobody.fetch(BASE)))).reason,
    'userRequired',
  )
})

test('a user with no grant is sent their link; once they connect, their requests are theirs alone', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  const bob = setup.userOf('bob')
  const denial = await denialOf(alice.fetch(BASE))
  assert.equal(denial.reason, 'loginRequired')
  assert.equal(denial.code, 'notLoggedIn')
  assert.match(
    denial.url!,
    /^https:\/\/gw\.example\/\.supergateway\/login\/[\w-]{43}$/,
  )
  assert.equal(
    denial.message,
    `Login required: sign in to ${setup.as.issuer} for remote with your own account: open ${denial.url}`,
  )
  assert.equal(denial.server, 'remote')
  assert.equal(denial.issuer, setup.as.issuer)
  assert.equal(denial.resource, setup.as.resource)
  assert.ok(Date.parse(denial.expiresAt!) > Date.now())
  // Told once, with who it is for: their id, nothing else of theirs.
  assert.deepEqual(setup.logins, [
    {
      type: 'prompt',
      server: 'remote',
      issuer: setup.as.issuer,
      resource: setup.as.resource,
      url: denial.url,
      expiresAt: denial.expiresAt,
      principal: alice.user.id,
    },
  ])
  assert.deepEqual(setup.infos, [
    `remote: a user needs to sign in to ${setup.as.issuer}; their client is sent a link to the connect page`,
  ])
  // Counted as to sign in, with nothing of the link.
  assert.deepEqual(alice.auth.status(), {
    state: 'loginRequired',
    resource: setup.as.resource,
    code: 'notLoggedIn',
  })
  // Asked again, the same link, not told again.
  assert.equal((await denialOf(alice.fetch(BASE))).url, denial.url)
  assert.equal(setup.logins.length, 1)
  // Bob gets his own.
  const bobs = await denialOf(bob.fetch(BASE))
  assert.notEqual(bobs.url, denial.url)
  assert.equal(setup.logins[1].principal, bob.user.id)
  // Alice connects.
  const visit = await setup.browser('alice').connect(denial.url!)
  assert.equal(visit.response.status, 200, visit.body)
  assert.match(visit.body, /You are signed in to remote/)
  assert.equal(await whoami(alice), 'alice@up')
  assert.equal(alice.auth.status().state, 'authorized')
  assert.equal(bob.auth.status().state, 'loginRequired')
  // The grant is hers, kept under her id, and not under anyone else's.
  assert.equal((await grantOf(setup, alice))?.clientId, 'gw')
  assert.deepEqual(
    (await setup.storage.list('grant')).map((one) => one.key.principal),
    [alice.user.id],
  )
  // Bob is still told to sign in: never sent Alice's token.
  assert.equal((await denialOf(bob.fetch(BASE))).url, bobs.url)
  await setup.browser('bob').connect(bobs.url!)
  assert.equal(await whoami(bob), 'bob@up')
  assert.equal(await whoami(alice), 'alice@up')
  assert.equal(alice.auth.status().state, 'authorized')
  // No log line says who anyone is.
  assert.ok(
    !/alice|bob|user:/.test([...setup.infos, ...setup.errors].join('\n')),
  )
})

test('a refresh that hands back the very token the server refused: a sign-in, said as refreshRefused', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  await setup.browser('alice').connect((await denialOf(alice.fetch(BASE))).url!)
  assert.equal(await whoami(alice), 'alice@up')
  const { accessToken } = (await grantOf(setup, alice))!
  setup.as.valid.delete(accessToken)
  setup.as.options.tokenFailures = [
    {
      status: 200,
      body: {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: 3600,
      },
    },
  ]
  const denial = await denialOf(alice.fetch(BASE))
  assert.equal(denial.reason, 'loginRequired')
  assert.equal(denial.code, 'refreshRefused')
  assert.ok(denial.url)
  assert.equal(alice.auth.status().code, 'refreshRefused')
})

test('each user’s token is refreshed with their own grant', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  const bob = setup.userOf('bob')
  for (const user of [alice, bob])
    await setup
      .browser(user.name)
      .connect((await denialOf(user.fetch(BASE))).url!)
  const bobsBefore = (await grantOf(setup, bob))!.accessToken
  // Alice's token stops being taken: hers is refreshed, his untouched.
  setup.as.valid.delete((await grantOf(setup, alice))!.accessToken)
  assert.equal(await whoami(alice), 'alice@up')
  assert.equal(setup.as.grants.refresh_token, 1)
  assert.equal((await grantOf(setup, bob))!.accessToken, bobsBefore)
  assert.equal(await whoami(bob), 'bob@up')
})

test(
  'a request waits for the user’s login under way, up to loginWait',
  WAITS,
  async (t) => {
    const setup = await setUp(t)
    const alice = setup.userOf('alice', { loginWait: 5000 })
    const link = (await denialOf(alice.fetch(BASE))).url!
    // Alice has proven who she is, and is at the server's sign-in page.
    const browser = setup.browser('alice')
    const posted = await browser.request(link, {
      method: 'POST',
      headers: { origin: BASE },
    })
    const atIssuer = await browser.request(posted.headers.get('location')!)
    const proven = await browser.request(atIssuer.headers.get('location')!)
    const signInPage = proven.headers.get('location')!
    assert.ok(signInPage.startsWith(`${setup.as.origin}/authorize?`))
    assert.equal(alice.auth.status().state, 'loginRequired')
    // Her client asks now, and is answered once she is through.
    const entered = waiting(alice)
    const asked = whoami(alice)
    await entered
    const done = await browser.follow(signInPage)
    assert.equal(done.response.status, 200, done.body)
    assert.equal(await asked, 'alice@up')
    // The server's sign-in was asked for what its challenge named, and
    // comes back to the connect page.
    const q = new URL(signInPage).searchParams
    assert.equal(q.get('scope'), 'read')
    assert.equal(q.get('redirect_uri'), `${BASE}/.supergateway/oauth/callback`)
    assert.equal(q.get('client_id'), 'gw')
  },
)

test('past loginWait, a request is sent a new link; the login goes on', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice', { loginWait: 50 })
  const first = (await denialOf(alice.fetch(BASE))).url!
  const browser = setup.browser('alice')
  const posted = await browser.request(first, {
    method: 'POST',
    headers: { origin: BASE },
  })
  const atIssuer = await browser.request(posted.headers.get('location')!)
  const proven = await browser.request(atIssuer.headers.get('location')!)
  const signInPage = proven.headers.get('location')!
  // The first link was used: the next is new.
  const second = await denialOf(alice.fetch(BASE))
  assert.notEqual(second.url, first)
  assert.equal(setup.logins.length, 2)
  // Opened in another tab, it joins the login under way.
  const other = setup.browser('alice')
  const posted2 = await other.request(second.url!, {
    method: 'POST',
    headers: { origin: BASE },
  })
  const atIssuer2 = await other.request(posted2.headers.get('location')!)
  const proven2 = await other.request(atIssuer2.headers.get('location')!)
  assert.equal(proven2.headers.get('location'), signInPage)
  // The first tab completes it; the second's answer finds it done.
  assert.equal((await browser.follow(signInPage)).response.status, 200)
  assert.equal((await other.follow(signInPage)).response.status, 400)
  assert.equal(await whoami(alice), 'alice@up')
  assert.equal(setup.as.grants.authorization_code, 1)
})

test(
  'a request waits for the user’s login under way in another process, and uses its grant',
  WAITS,
  async (t) => {
    const here = await setUp(t)
    const there = await setUp(t, here)
    const alice = here.userOf('alice', { loginWait: 20_000 })
    const link = (await denialOf(alice.fetch(BASE))).url!
    // Her link opened, and the server's sign-in started, through the other.
    const theirs = there.userOf('alice')
    const browser = new Browser((url) => url.replace(BASE, there.local))
    here.idp.signedIn = 'alice'
    here.as.signedIn = 'alice@up'
    const posted = await browser.request(link, {
      method: 'POST',
      headers: { origin: BASE },
    })
    assert.equal(posted.status, 303)
    const atIssuer = await browser.request(posted.headers.get('location')!)
    const proven = await browser.request(atIssuer.headers.get('location')!)
    const signInPage = proven.headers.get('location')!
    assert.ok(signInPage.startsWith(`${here.as.origin}/authorize?`))
    assert.equal(theirs.auth.busy(), true)
    assert.equal(alice.auth.busy(), false)
    // Her client asks this process now: it waits, and is answered once she
    // is through there.
    const entered = waiting(alice)
    const asked = whoami(alice)
    await entered
    assert.equal((await browser.follow(signInPage)).response.status, 200)
    assert.equal(await asked, 'alice@up')
    assert.equal(here.as.grants.authorization_code, 1)
    // Told once: the link was this process's.
    assert.equal(here.logins.length, 1)
    assert.equal(there.logins.length, 0)
  },
)

test('with no login of theirs under way anywhere, a request is sent the link at once', async (t) => {
  const here = await setUp(t)
  const there = await setUp(t, here)
  const alice = here.userOf('alice', { loginWait: 20_000 })
  const link = (await denialOf(alice.fetch(BASE))).url!
  // Proven at the other, whose login is then turned down.
  there.userOf('alice')
  here.as.options.deny = true
  here.idp.signedIn = 'alice'
  const visit = await new Browser((url) =>
    url.replace(BASE, there.local),
  ).connect(link)
  assert.equal(visit.response.status, 502, visit.body)
  const started = Date.now()
  const again = await denialOf(alice.fetch(BASE))
  assert.equal(again.reason, 'loginRequired')
  assert.ok(Date.now() - started < 5000)
})

test('a link opened once the user is signed in (in another process) says so', async (t) => {
  const setup = await setUp(t)
  const here = setup.userOf('alice')
  const link = (await denialOf(here.fetch(BASE))).url!
  // Another gateway process, with the same store, signs her in.
  const there = setup.userOf('alice', {}, 'remote-too')
  await setup.browser('alice').connect((await denialOf(there.fetch(BASE))).url!)
  const visit = await setup.browser('alice').connect(link)
  assert.equal(visit.response.status, 200)
  assert.match(visit.body, /You are signed in to remote/)
  assert.equal(setup.as.grants.authorization_code, 1)
  assert.equal(await whoami(here), 'alice@up')
})

test('a login started from the page in a view no request asked through says no reason', async (t) => {
  const setup = await setUp(t)
  const asked = setup.userOf('alice')
  const link = (await denialOf(asked.fetch(BASE))).url!
  // The latest view of her, which no request of hers went through.
  const fresh = setup.userOf('alice')
  const browser = setup.browser('alice')
  const posted = await browser.request(link, {
    method: 'POST',
    headers: { origin: BASE },
  })
  const atIssuer = await browser.request(posted.headers.get('location')!)
  const proven = await browser.request(atIssuer.headers.get('location')!)
  const status = fresh.auth.status()
  assert.deepEqual(status, {
    state: 'loginRequired',
    resource: setup.as.resource,
    url: fresh.auth['running']!.prompt!.url,
  })
  const done = await browser.follow(proven.headers.get('location')!)
  assert.equal(done.response.status, 200, done.body)
  assert.equal(await whoami(fresh), 'alice@up')
})

test('the page joins a login under way, even once a grant is there; with none under way, a grant there is connected, and one it cannot read is said', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  const link = (await denialOf(alice.fetch(BASE))).url!
  const asked = {
    status: 401,
    resourceMetadata: `${setup.as.origin}/.well-known/oauth-protected-resource/mcp`,
    scope: 'read',
  }
  // Her login, started from the page.
  const browser = setup.browser('alice')
  const posted = await browser.request(link, {
    method: 'POST',
    headers: { origin: BASE },
  })
  const atIssuer = await browser.request(posted.headers.get('location')!)
  const proven = await browser.request(atIssuer.headers.get('location')!)
  // A grant lands meanwhile (another process's): the login under way is
  // still the one the page goes on with.
  const grant = (token: string): GrantValue => ({
    clientId: 'gw',
    tokenType: 'Bearer',
    accessToken: token,
    issuedAt: Date.now(),
    loggedInAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
  })
  await setup.storage.write(alice.record, grant('at-meanwhile'), 0)
  const joined = await alice.auth.connectLogin(asked)
  assert.equal(
    'url' in joined && joined.url,
    alice.auth['running']!.prompt!.url,
  )
  const done = await browser.follow(proven.headers.get('location')!)
  assert.equal(done.response.status, 200, done.body)
  // Signed in, nothing under way: connected, with no login started.
  assert.deepEqual(await alice.auth.connectLogin(asked), { connected: true })
  assert.equal(alice.auth['running'], undefined)
  // A grant this version cannot read: said, and no login started over it.
  const kept = (await setup.storage.read(alice.record))!
  await setup.storage.write(
    alice.record,
    { ...(kept.value as GrantValue), tokenType: 'DPoP' as 'Bearer' },
    kept.generation,
  )
  await assert.rejects(alice.auth.connectLogin(asked), {
    name: 'OAuthStorageError',
  })
  assert.equal(alice.auth['running'], undefined)
})

test('a login another process holds: the page says so; one it completes, connected', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  const link = (await denialOf(alice.fetch(BASE))).url!
  const pending: OAuthRecord = { kind: 'pending', key: alice.record.key }
  // Another process is signing her in, with its page open elsewhere.
  let release!: () => void
  let locked!: () => void
  const holding = new Promise<void>((resolve) => (locked = resolve))
  const held = setup.storage.lock(pending, async () => {
    locked()
    await setup.storage.write(
      pending,
      {
        method: 'hosted',
        clientId: 'gw',
        // What her login here asks too.
        scope: 'read',
        resource: alice.record.key.resource,
        expiresAt: Date.now() + 60_000,
        state: 'theirs',
        url: `${setup.as.origin}/authorize?state=theirs`,
      },
      0,
    )
    await new Promise<void>((resolve) => (release = resolve))
  })
  await holding
  const starts = started(alice)
  const visit = await setup.browser('alice').connect(link)
  assert.equal(visit.response.status, 409)
  assert.match(
    visit.body,
    /A sign-in of yours to .* is already under way, started for remote or another server that signs in there/,
  )
  release()
  await held
  assert.deepEqual(starts, [{ elsewhere: true }])
})

test('two servers at one resource, in one process: a sign-in for one is under way for the other, and its grant is both’s', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  const mirrored = setup.userOf('alice', {}, 'mirror')
  const link = (await denialOf(alice.fetch(BASE))).url!
  const other = (await denialOf(mirrored.fetch(BASE))).url!
  // Proven for remote; its login at the server under way.
  const browser = setup.browser('alice')
  const posted = await browser.request(link, {
    method: 'POST',
    headers: { origin: BASE },
  })
  const atIssuer = await browser.request(posted.headers.get('location')!)
  const proven = await browser.request(atIssuer.headers.get('location')!)
  const visit = await setup.browser('alice').connect(other)
  assert.equal(visit.response.status, 409)
  assert.match(
    visit.body,
    /A sign-in of yours to .* is already under way, started for mirror or another server that signs in there\. Finish it/,
  )
  assert.doesNotMatch(visit.body, /process/)
  const done = await browser.follow(proven.headers.get('location')!)
  assert.equal(done.response.status, 200, done.body)
  assert.equal(await whoami(alice), 'alice@up')
  assert.equal(await whoami(mirrored), 'alice@up')
})

test('a login completed by another process while this one waited: connected', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  const link = (await denialOf(alice.fetch(BASE))).url!
  const pending: OAuthRecord = { kind: 'pending', key: alice.record.key }
  let release!: () => void
  let locked!: () => void
  const holding = new Promise<void>((resolve) => (locked = resolve))
  const held = setup.storage.lock(pending, async () => {
    locked()
    await new Promise<void>((resolve) => (release = resolve))
  })
  await holding
  // The page's login waits for theirs, having read her grant first.
  const asking = askedFor(setup, 'pending')
  const starts = started(alice)
  const browser = setup.browser('alice')
  const visiting = browser.connect(link)
  await asking
  // Their login ends with a grant for her.
  const token = 'at-from-elsewhere'
  setup.as.valid.add(token)
  setup.as.subjects.set(token, 'alice@up')
  await setup.storage.write(
    alice.record,
    {
      clientId: 'gw',
      tokenType: 'Bearer',
      accessToken: token,
      issuedAt: Date.now(),
      loggedInAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    } satisfies GrantValue,
    0,
  )
  release()
  await held
  const visit = await visiting
  assert.equal(visit.response.status, 200, visit.body)
  assert.match(visit.body, /You are signed in to remote/)
  // Its login ended with no address to send her to: connected.
  assert.deepEqual(starts, [{ connected: true }])
  assert.equal(await whoami(alice), 'alice@up')
})

test('turned down at the server: the waiting request is told; the user may try again', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice', { loginWait: 5000 })
  const link = (await denialOf(alice.fetch(BASE))).url!
  setup.as.options.deny = true
  const browser = setup.browser('alice')
  const posted = await browser.request(link, {
    method: 'POST',
    headers: { origin: BASE },
  })
  const atIssuer = await browser.request(posted.headers.get('location')!)
  const proven = await browser.request(atIssuer.headers.get('location')!)
  const entered = waiting(alice)
  const asked = denialOf(alice.fetch(BASE))
  await entered
  const visit = await browser.follow(proven.headers.get('location')!)
  assert.equal(visit.response.status, 502)
  assert.match(visit.body, /Signing in to remote did not complete/)
  const denial = await asked
  assert.equal(denial.reason, 'loginFailed')
  assert.match(denial.message, /did not sign you in \(access_denied\)/)
  // Not for good: the next request gets a new link.
  setup.as.options.deny = false
  const again = await denialOf(alice.fetch(BASE))
  assert.equal(again.reason, 'loginRequired')
  await setup.browser('alice').connect(again.url!)
  assert.equal(await whoami(alice), 'alice@up')
})

test('a user’s problems with the settings are said before anything else', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  alice.auth['problems'].push('a problem')
  const denial = await denialOf(alice.fetch(BASE))
  assert.equal(denial.reason, 'loginFailed')
  assert.match(denial.message, /a problem/)
})

test('with no one listening for logins, a user is still sent their link', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice', {}, 'remote', false)
  const denial = await denialOf(alice.fetch(BASE))
  assert.equal(denial.reason, 'loginRequired')
  assert.match(denial.url!, /\/\.supergateway\/login\//)
  assert.deepEqual(setup.logins, [])
  await setup.browser('alice').connect(denial.url!)
  assert.equal(await whoami(alice), 'alice@up')
})

test('a resource left out of requests is left out of the denial too', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice', { resource: false })
  const denial = await denialOf(alice.fetch(BASE))
  assert.equal(denial.reason, 'loginRequired', denial.message)
  assert.equal(denial.issuer, setup.as.issuer)
  assert.equal('resource' in denial, false)
})

test('a token store that fails as the page starts the login: the page says so, and the log why', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  const link = (await denialOf(alice.fetch(BASE))).url!
  // Her grant can no longer be read.
  await setup.storage.write(alice.record, {} as GrantValue, 0)
  const store = join(setup.dir, 'oauth')
  for (const name of readdirSync(store, { recursive: true }) as string[]) {
    const path = join(store, name)
    if (/grant-/.test(name) && statSync(path).isFile()) writeFileSync(path, '{')
  }
  const visit = await setup.browser('alice').connect(link)
  assert.equal(visit.response.status, 502, visit.body)
  assert.match(visit.body, /Could not start signing you in to remote/)
  assert.ok(
    setup.errors.some((line) =>
      /^Connect page: remote: could not start signing a user in to .*: .*is not a record this can read/.test(
        line,
      ),
    ),
    setup.errors.join('\n'),
  )
  assert.equal(setup.as.grants.authorization_code ?? 0, 0)
})

test('each user’s view of a server is the same each time, and is no one else’s; status counts views, never names them', () => {
  const remote: RemoteServer = {
    url: new URL('https://r.example/mcp'),
    type: 'streamableHttp',
    headers: {},
    oauth: { settings: { tokenSharing: 'user' }, problems: [], server: 'r' },
  }
  const principal = (subject: string) => ({
    id: principalOf('https://idp.example', subject),
    type: 'user',
    issuer: 'https://idp.example',
    subject,
  })
  const alice = principal('alice')
  const view = remoteFor(remote, alice)
  assert.notEqual(view, remote)
  assert.deepEqual(view.user, { id: alice.id, issuer: alice.issuer })
  assert.equal(remoteFor(remote, principal('alice')), view)
  // A view is already one user's: never another's.
  assert.equal(remoteFor(view, principal('bob')), view)
  // No user: the server itself, which sends no one's grant.
  assert.equal(remoteFor(remote, undefined), remote)
  // One account for everyone: the server itself.
  const shared: RemoteServer = {
    ...remote,
    oauth: { ...remote.oauth!, settings: { tokenSharing: 'shared' } },
  }
  assert.equal(remoteFor(shared, alice), shared)
  // A user whose request has not reached the server yet is counted, in no
  // state.
  assert.deepEqual(remoteLogin(remote), {
    state: 'none',
    tokenSharing: 'user',
    users: {
      total: 1,
      authorized: 0,
      refreshing: 0,
      paused: 0,
      loginRequired: 0,
    },
  })
})

// `user`'s view of when a login of theirs, under way in another process,
// stops waiting: as `until` says each time it is asked.
const underWayElsewhere = (
  setup: Setup,
  user: User,
  until: () => number | undefined,
) => {
  const options = user.auth['options'] as { connect: Connect }
  options.connect = { ...setup.connect, underWay: async () => until() }
}

test(
  'a login under way in another process that brings no grant before it stops waiting: the request is sent its link',
  WAITS,
  async (t) => {
    const setup = await setUp(t)
    // loginWait as by default: the other's end comes first.
    const alice = setup.userOf('alice')
    const end = Date.now() + 1500
    underWayElsewhere(setup, alice, () => end)
    // A request that could be given up on, and is not.
    const { signal } = new AbortController()
    const denial = await denialOf(alice.fetch(BASE, { signal }))
    assert.equal(denial.reason, 'loginRequired')
    assert.ok(Date.now() >= end)
    assert.match(denial.url!, /\/\.supergateway\/login\//)
    // Each look's wait stopped listening for it as it ended.
    assert.equal(getEventListeners(signal, 'abort').length, 0)
  },
)

test(
  'a login under way in another process that ends without a grant: the request is sent its link then',
  WAITS,
  async (t) => {
    const setup = await setUp(t)
    const alice = setup.userOf('alice')
    // While it waits, a grant the server refused to refresh is written: a
    // new login of hers, though no sign-in.
    const refused = (loggedInAt: number) =>
      setup.storage.write(
        alice.record,
        {
          clientId: 'gw',
          tokenType: 'Bearer',
          accessToken: 'old',
          issuedAt: Date.now(),
          loggedInAt,
          loginRequired: {
            code: 'refreshTokenExpired',
            reason: 'expired',
            at: Date.now(),
          },
        },
        loggedInAt === 1 ? 0 : 1,
      )
    await refused(1)
    let asked = 0
    underWayElsewhere(setup, alice, () => {
      if (asked++ > 0) return undefined
      void refused(2)
      return Date.now() + 20_000
    })
    const started = Date.now()
    const denial = await denialOf(alice.fetch(BASE))
    assert.equal(denial.reason, 'loginRequired')
    assert.equal(asked, 2)
    assert.ok(Date.now() - started < 5000)
  },
)

test(
  'a login in another process that brings a grant while it is still under way: the request is sent with it at once',
  WAITS,
  async (t) => {
    const setup = await setUp(t)
    // Waited for much longer than the grant takes to come.
    const alice = setup.userOf('alice', { loginWait: 20_000 })
    // Never said to have ended: only the grant tells.
    underWayElsewhere(setup, alice, () => Date.now() + 60_000)
    const asked = alice.fetch(BASE)
    await waiting(alice)
    const token = 'at-from-elsewhere'
    setup.as.valid.add(token)
    setup.as.subjects.set(token, 'alice@up')
    await setup.storage.write(
      alice.record,
      {
        clientId: 'gw',
        tokenType: 'Bearer',
        accessToken: token,
        issuedAt: Date.now(),
        loggedInAt: Date.now(),
        expiresAt: Date.now() + 3_600_000,
      } satisfies GrantValue,
      0,
    )
    const started = Date.now()
    assert.equal(await (await asked).text(), 'alice@up')
    // Seen at a look, well before loginWait.
    assert.ok(Date.now() - started < 15_000)
  },
)

test(
  'a grant that is no new login is not what a login in another process brings: the request waits on',
  WAITS,
  async (t) => {
    const setup = await setUp(t)
    const alice = setup.userOf('alice', { loginWait: 2000 })
    await setup
      .browser('alice')
      .connect((await denialOf(alice.fetch(BASE))).url!)
    // Her token, good, but short of the scope the server now wants.
    const fetch = alice.auth.wrap(
      async () =>
        new Response('no', {
          status: 403,
          headers: {
            'www-authenticate':
              'Bearer error="insufficient_scope", scope="admin"',
          },
        }),
    )
    underWayElsewhere(setup, alice, () => Date.now() + 60_000)
    const before = (await grantOf(setup, alice))!
    const denial = await denialOf(fetch(BASE))
    assert.equal(denial.reason, 'loginRequired')
    assert.equal(denial.code, 'scopeRequired')
    assert.deepEqual(await grantOf(setup, alice), before)
  },
)

test(
  'a request given up on while it waits for a login in another process stops waiting',
  WAITS,
  async (t) => {
    const setup = await setUp(t)
    const alice = setup.userOf('alice')
    underWayElsewhere(setup, alice, () => Date.now() + 20_000)
    const pending = pendingTimers(t, /src[\\/]lib[\\/]upstreamAuth\./)
    const given = new AbortController()
    const asked = alice.fetch(BASE, { signal: given.signal })
    await waiting(alice)
    // Until its wait between looks listens for the request being given up.
    for (
      let i = 0;
      i < 1000 && !getEventListeners(given.signal, 'abort').length;
      i++
    )
      await delay(10)
    assert.equal(getEventListeners(given.signal, 'abort').length, 1)
    assert.equal(pending.size, 1)
    given.abort(new Error('client went away'))
    await assert.rejects(asked, /client went away/)
    // Its wait is let go of at once.
    assert.equal(pending.size, 0)
    // Given up on before it waits.
    await assert.rejects(
      alice.fetch(BASE, { signal: AbortSignal.abort(new Error('gone')) }),
      /gone/,
    )
  },
)

test('a link the token store can’t make: the request is told why', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  const options = alice.auth['options'] as { connect: Connect }
  options.connect = {
    ...setup.connect,
    link: () => Promise.reject(new Error('disk failed')),
  }
  const denial = await denialOf(alice.fetch(BASE))
  assert.equal(denial.reason, 'loginFailed')
  assert.match(denial.message, /disk failed/)
})

test('what fails a user’s login for every user: the gateway’s own client refused, or none possible; not a server that failed once', async (t) => {
  // The client set in the configuration, refused.
  const refused = await setUp(t)
  const alice = refused.userOf('alice')
  refused.as.options.tokenFailures = [
    { status: 401, body: { error: 'invalid_client' } },
  ]
  const link = (await denialOf(alice.fetch(BASE))).url!
  assert.equal(
    (await refused.browser('alice').connect(link)).response.status,
    502,
  )
  const lasting = await denialOf(alice.fetch(BASE))
  assert.equal(lasting.reason, 'loginFailed')
  assert.match(
    lasting.message,
    /signing in fails for every user, as the gateway is configured: .*invalid_client/,
  )
  assert.equal(lasting.url, undefined)
  // The token endpoint can also refuse the gateway's requested settings.
  for (const error of [
    'unsupported_response_type',
    'unsupported_grant_type',
    'invalid_scope',
  ]) {
    const unsupported = await setUp(t)
    unsupported.as.options.tokenFailures = [{ status: 400, body: { error } }]
    const first = unsupported.userOf('first')
    const start = (await denialOf(first.fetch(BASE))).url!
    assert.equal(
      (await unsupported.browser('first').connect(start)).response.status,
      502,
    )
    const denied = await denialOf(first.fetch(BASE))
    assert.equal(denied.reason, 'loginFailed')
    assert.equal(denied.url, undefined)
    assert.match(denied.message, new RegExp(error))
  }
  // An answer with no error of the server's: this sign-in's alone.
  const once = await setUp(t)
  const bob = once.userOf('bob')
  for (const status of [400, 500]) {
    once.as.options.tokenFailures = [
      { status, body: 'unavailable', type: 'text/plain' },
    ]
    const his = (await denialOf(bob.fetch(BASE))).url!
    assert.equal((await once.browser('bob').connect(his)).response.status, 502)
    assert.equal((await denialOf(bob.fetch(BASE))).reason, 'loginRequired')
  }
  // Nor one that may pass, whatever error it names.
  for (const status of [429, 503]) {
    once.as.options.tokenFailures = [
      { status, body: { error: 'unauthorized_client' } },
    ]
    const next = (await denialOf(bob.fetch(BASE))).url!
    assert.equal((await once.browser('bob').connect(next)).response.status, 502)
    assert.equal((await denialOf(bob.fetch(BASE))).reason, 'loginRequired')
  }
  // No way to identify the gateway: no client set, and none registered.
  const none = await setUp(t)
  none.as.options.registration = false
  const carol = none.userOf('carol', { clientId: undefined })
  const hers = (await denialOf(carol.fetch(BASE))).url!
  assert.equal((await none.browser('carol').connect(hers)).response.status, 502)
  const told = await denialOf(carol.fetch(BASE))
  assert.equal(told.reason, 'loginFailed')
  assert.match(told.message, /signing in fails for every user/)
})

test('with no client configured, users sign in as the gateway’s own client document, where the server takes one; else as one registered, as ever', async (t) => {
  const setup = await setUp(t)
  const url = `${BASE}/.supergateway/client.json`
  assert.equal(setup.connect.clientMetadataUrl, url)
  // The authorization server takes documents: it fetches the gateway's.
  setup.as.options.clientDocuments = async (at) =>
    (await fetch(at.replace(BASE, setup.local))).json()
  const alice = setup.userOf('alice', { clientId: undefined })
  await setup.browser('alice').connect((await denialOf(alice.fetch(BASE))).url!)
  assert.equal(await whoami(alice), 'alice@up')
  assert.deepEqual(setup.as.documents, [url])
  assert.equal((await grantOf(setup, alice))?.clientId, url)
  assert.equal(alice.auth.status().registration, 'cimd')
  assert.equal(setup.as.grants.client_credentials, undefined)
  assert.ok(!setup.as.requests.some((one) => one.path.endsWith('/register')))
  // Refreshed as that client, a public one.
  setup.as.valid.delete((await grantOf(setup, alice))!.accessToken)
  assert.equal(await whoami(alice), 'alice@up')
  assert.equal(setup.as.grants.refresh_token, 1)
  assert.equal((await grantOf(setup, alice))?.clientId, url)
  // What is configured wins: a client, a document, or registering.
  const configured = async (settings: OAuthSettings) =>
    (
      await (
        setup.userOf('bob', settings).auth as unknown as {
          clientSettings(): Promise<{ clientMetadataUrl?: string }>
        }
      ).clientSettings()
    ).clientMetadataUrl
  assert.equal(await configured({}), undefined)
  assert.equal(
    await configured({
      clientId: undefined,
      clientMetadataUrl: 'https://cimd.example/c.json',
    }),
    'https://cimd.example/c.json',
  )
  assert.equal(
    await configured({ clientId: undefined, registration: 'dcr' }),
    undefined,
  )
  for (const registration of ['auto', 'cimd'] as const)
    assert.equal(await configured({ clientId: undefined, registration }), url)
})

test('an authorization server that does not take client documents: users’ client is registered, as ever', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice', { clientId: undefined })
  await setup.browser('alice').connect((await denialOf(alice.fetch(BASE))).url!)
  assert.equal(await whoami(alice), 'alice@up')
  assert.deepEqual(setup.as.documents, [])
  const clientId = (await grantOf(setup, alice))?.clientId
  assert.ok(clientId && !clientId.startsWith('https://'), clientId)
  assert.equal(alice.auth.status().registration, 'dcr')
  // Registered as what it is: a web page's client, not this machine's.
  const registered = setup.as.requests.find((one) =>
    one.path.endsWith('/register'),
  )!
  assert.equal(JSON.parse(registered.body).application_type, 'web')
})

test(
  'a login under way in another process whose wait ends this very moment is not looked at again: the request is sent its link',
  WAITS,
  async (t) => {
    const setup = await setUp(t)
    const alice = setup.userOf('alice', { loginWait: 0 })
    // From the look after the first, the store holds her sign-in: only a
    // look past the end of the wait would find it.
    const token = 'at-too-late'
    setup.as.valid.add(token)
    setup.as.subjects.set(token, 'alice@up')
    let looks: number | undefined
    underWayElsewhere(setup, alice, () => {
      looks = 0
      return Date.now() + 60_000
    })
    const read = setup.storage.read.bind(setup.storage)
    t.mock.method(setup.storage, 'read', async (record: OAuthRecord) => {
      if (record.kind !== 'grant' || looks === undefined || looks++ === 0)
        return read(record)
      return {
        value: {
          clientId: 'gw',
          tokenType: 'Bearer',
          accessToken: token,
          issuedAt: Date.now(),
          loggedInAt: Date.now(),
          expiresAt: Date.now() + 3_600_000,
        } satisfies GrantValue,
        generation: 1,
      }
    })
    // The clock stands still: the wait, of none, ends as it begins.
    const now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const denial = await denialOf(alice.fetch(BASE))
    assert.equal(denial.reason, 'loginRequired')
  },
)

test('a user sent their link still needs to sign in while another request of theirs looks at their grant', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  await denialOf(alice.fetch(BASE))
  // The next request's look at her grant as it refreshes, held up.
  const read = setup.storage.read.bind(setup.storage)
  let holding = true
  let looking!: () => void
  const looked = new Promise<void>((resolve) => (looking = resolve))
  let go!: () => void
  const held = new Promise<void>((resolve) => (go = resolve))
  t.mock.method(setup.storage, 'read', async (record: OAuthRecord) => {
    if (record.kind === 'grant' && holding && alice.auth['refreshing'] > 0) {
      holding = false
      looking()
      await held
    }
    return read(record)
  })
  const asked = denialOf(alice.fetch(BASE))
  await looked
  assert.equal(alice.auth['refreshing'], 1)
  assert.deepEqual(alice.auth.status(), {
    state: 'loginRequired',
    resource: setup.as.resource,
    code: 'notLoggedIn',
  })
  go()
  assert.equal((await asked).reason, 'loginRequired')
})

test('a request checks once when no other login is under way', async (t) => {
  const setup = await setUp(t)
  const alice = setup.userOf('alice')
  let checks = 0
  underWayElsewhere(setup, alice, () => {
    checks++
    return undefined
  })
  assert.equal((await denialOf(alice.fetch(BASE))).reason, 'loginRequired')
  assert.equal(checks, 1)
})
