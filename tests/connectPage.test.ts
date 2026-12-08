import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ConnectPage,
  LIMITS,
  type Connect,
  type ConnectLimits,
  type LoginChallenge,
  type Started,
  type UserLogin,
} from '../src/lib/connectPage.js'
import {
  startOAuthServer,
  type OAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'
import { Browser } from './helpers/browser.js'

// The connect page on its own: a link for one user and server, proven at
// the issuer of the gateway's `jwt` (a real one, on loopback), then handed
// to the server's login, which is a stand-in here that sends the browser
// to a stand-in authorization server. What it refuses, and how it says so.

const BASE = 'https://gw.example'
const UPSTREAM = 'https://up.example'

const principalOf = (issuer: string, subject: string) =>
  `user:${createHash('sha256').update(`sg-principal-v1\0${issuer}\0${subject}`).digest('hex')}`

interface Setup {
  page: ConnectPage
  connect: Connect
  idp: OAuthServer
  browser: Browser
  /** Where the browser's requests go: the page, the stand-in server. */
  rewrite(url: string): string
  /** Where the page's server listens. */
  local: string
  lines: string[]
  /** What came back to the server's login, each time. */
  answers: string[]
  /** How many times the page started a login. */
  starts: number
  /**
   * What `subject`'s link is for, as the server's auth asks for it; `start`
   * starts their login from now on.
   */
  login(subject?: string, more?: { start?: Setup['start'] }): UserLogin
  /** Starts a user's login: the stand-in, unless a test says otherwise. */
  start: (
    principal: { id: string; issuer: string },
    challenge: LoginChallenge,
  ) => Promise<Started>
  /** Another server's part of the page. */
  siteFor(server: string): Connect
  /** How the stand-in login ends, once its answer comes. */
  outcome: () => Promise<void>
  dir: string
}

const setUp = async (
  t: TestContext,
  {
    idp: idpOptions = {},
    limits = {},
    oidc,
    now,
  }: {
    idp?: OAuthServerOptions
    limits?: Partial<ConnectLimits>
    oidc?: {
      clientId: string
      clientSecret?: string
      clientSecretFile?: string
    }
    now?: () => number
  } = {},
): Promise<Setup> => {
  const idp = await startOAuthServer({
    jwt: { subject: 'alice' },
    metadata: 'oidc',
    iss: true,
    ...idpOptions,
  })
  t.after(() => idp.close())
  const lines: string[] = []
  const logger = {
    info: (...args: unknown[]) => lines.push(args.map(String).join(' ')),
    error: (...args: unknown[]) => lines.push(args.map(String).join(' ')),
  }
  const page = new ConnectPage(logger, { ...LIMITS, ...limits }, now)
  t.after(() => page.close())
  // The page's server; anything else gets 418.
  const server = createServer((req, res) =>
    page.handle(req, res, () => {
      res.writeHead(418)
      res.end('passed on')
    }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  // The stand-in authorization server: approves, and sends the browser
  // back to the page with a code.
  const upstream = createServer((req, res) => {
    const url = new URL(req.url!, UPSTREAM)
    const back = new URL(connect.redirectUri)
    back.search = new URLSearchParams({
      code: 'upstream-code',
      state: url.searchParams.get('state')!,
    }).toString()
    res.writeHead(302, { location: back.href })
    res.end()
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(
    () =>
      new Promise<void>((resolve) => {
        upstream.closeAllConnections()
        upstream.close(() => resolve())
      }),
  )
  const upstreamLocal = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`
  const rewrite = (url: string) =>
    url.startsWith(BASE)
      ? local + url.slice(BASE.length)
      : url.startsWith(UPSTREAM)
        ? upstreamLocal + url.slice(UPSTREAM.length)
        : url
  const browser = new Browser(rewrite)
  const dir = mkdtempSync(join(tmpdir(), 'connect-page-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  // The stand-in login: what the server's would send the browser to, and
  // how it ends once its answer comes.
  const standIn = async (): Promise<Started> => {
    setup.starts++
    const state = `up-${setup.starts}`
    const given = new AbortController()
    t.after(() => given.abort())
    const answered = connect.answer(state, given.signal)
    const done = answered.then((url) => {
      setup.answers.push(url)
      return setup.outcome()
    })
    done.catch(() => {})
    return { url: `${UPSTREAM}/authorize?state=${state}`, done }
  }
  const siteFor = (server: string) =>
    page.site({
      server,
      baseUrl: BASE,
      jwt: {
        ...(oidc && { oidc }),
        algorithms: ['ES256'],
        clockSkew: 60_000,
      },
      tokenDir: dir,
      start: (...args) => setup.start(...args),
    })
  const connect = siteFor('files')
  const setup: Setup = {
    page,
    connect,
    siteFor,
    idp,
    browser,
    rewrite,
    local,
    lines,
    answers: [],
    starts: 0,
    outcome: async () => {},
    start: standIn,
    dir,
    login: (subject = 'alice', more = {}) => {
      if (more.start) setup.start = more.start
      return {
        principal: {
          id: principalOf(idp.issuer, subject),
          issuer: idp.issuer,
        },
        issuer: UPSTREAM,
        challenge: { status: 401, scope: 'read' },
      }
    },
  }
  return setup
}

const headersOf = (response: Response) =>
  Object.fromEntries(response.headers.entries())

// What every page and redirect of the connect page carries.
const assertSafe = (response: Response) => {
  const headers = headersOf(response)
  assert.equal(headers['cache-control'], 'no-store')
  assert.equal(headers['x-content-type-options'], 'nosniff')
  assert.equal(headers['x-frame-options'], 'DENY')
  assert.match(
    headers['content-security-policy'],
    /^default-src 'none'; style-src 'sha256-[\w+/=]+'; frame-ancestors 'none'; base-uri 'none'$/,
  )
  assert.match(headers['referrer-policy'], /^(no-referrer|same-origin)$/)
}

test('a link is made once per user and server, and its page says what it is for', async (t) => {
  const setup = await setUp(t)
  const alice = await setup.connect.link(setup.login())
  assert.equal(alice.fresh, true)
  assert.match(
    alice.url,
    /^https:\/\/gw\.example\/\.supergateway\/login\/[\w-]{43}$/,
  )
  assert.ok(alice.expiresAt > Date.now() + 9 * 60_000)
  // The same while it lives.
  const again = await setup.connect.link(setup.login())
  assert.deepEqual(again, { ...alice, fresh: false })
  // Another user's, and another server's, are their own.
  const bob = await setup.connect.link(setup.login('bob'))
  const other = await setup.siteFor('other').link(setup.login('alice'))
  assert.equal(new Set([alice.url, bob.url, other.url]).size, 3)
  const response = await setup.browser.request(alice.url)
  assert.equal(response.status, 200)
  assertSafe(response)
  // The button's POST must carry the page's origin.
  assert.equal(response.headers.get('referrer-policy'), 'same-origin')
  assert.match(
    response.headers.get('content-type')!,
    /^text\/html; charset=utf-8$/,
  )
  const body = await response.text()
  assert.match(body, /<title>Connect files<\/title>/)
  assert.ok(body.includes(`First sign in to ${setup.idp.issuer}`))
  assert.ok(body.includes(`then to ${UPSTREAM}`))
  assert.match(
    body,
    /<form method="post"><button type="submit">Continue<\/button><\/form>/,
  )
  // Opening it uses nothing: a link previewer leaves it.
  assert.equal((await setup.browser.request(alice.url)).status, 200)
  const head = await setup.browser.request(alice.url, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(setup.starts, 0)
})

test('names on the page are escaped, and nothing a request sends is repeated', async (t) => {
  const setup = await setUp(t)
  const link = await setup
    .siteFor('<script>"x"&\'y\'</script>')
    .link(setup.login())
  const body = await (await setup.browser.request(link.url)).text()
  assert.ok(!body.includes('<script>'))
  assert.ok(
    body.includes('&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;'),
  )
  for (const path of [
    '/.supergateway/oidc/callback?state=<b>s</b>&error=<i>e</i>&error_description=<u>d</u>',
    '/.supergateway/oauth/callback?state=<b>s</b>&code=<i>c</i>',
    '/.supergateway/login/<b>x</b>',
  ]) {
    const response = await setup.browser.request(`${BASE}${path}`)
    assertSafe(response)
    const text = await response.text()
    assert.ok(!/<[biu]>/.test(text), text)
    assert.ok(!text.includes('&lt;b&gt;'), text)
  }
})

test('the whole way: proven at the issuer, then signed in to the server, in one browser', async (t) => {
  const setup = await setUp(t)
  const link = await setup.connect.link(setup.login())
  const visit = await setup.browser.connect(link.url)
  assert.equal(visit.response.status, 200, visit.body)
  assertSafe(visit.response)
  assert.match(visit.body, /You are signed in to files/)
  // Through the issuer, back to the page, through the server, back.
  const paths = visit.visited.map((url) => new URL(url).pathname)
  assert.deepEqual(paths, [
    new URL(link.url).pathname,
    '/authorize',
    '/.supergateway/oidc/callback',
    '/authorize',
    '/.supergateway/oauth/callback',
  ])
  assert.equal(new URL(visit.visited[1]).origin, setup.idp.origin)
  assert.equal(new URL(visit.visited[3]).origin, UPSTREAM)
  // The login was handed what came back, at the address it was sent to.
  assert.equal(setup.starts, 1)
  assert.deepEqual(setup.answers, [
    `${BASE}/.supergateway/oauth/callback?code=upstream-code&state=up-1`,
  ])
  // The browser's cookie: one per sign-in, renewed once proven, then gone.
  const cookies = setup.browser.setCookies
  assert.equal(cookies.length, 3)
  const name = cookies[0].split('=')[0]
  assert.match(name, /^sg-connect-[\w-]{43}$/)
  assert.ok(cookies.every((cookie) => cookie.startsWith(`${name}=`)))
  assert.match(
    cookies[0],
    /^sg-connect-[\w-]{43}=[\w-]{43}; Path=\/\.supergateway; Max-Age=900; HttpOnly; SameSite=Lax; Secure$/,
  )
  assert.notEqual(cookies[0].split(';')[0], cookies[1].split(';')[0])
  assert.match(cookies[1], /; HttpOnly; SameSite=Lax; Secure$/)
  assert.match(
    cookies[2],
    /=; Path=\/\.supergateway; Max-Age=0; HttpOnly; SameSite=Lax; Secure$/,
  )
  assert.equal(setup.browser.cookies('gw.example').size, 0)
  // The issuer was asked for who it is with openid, a nonce and PKCE.
  const asked = new URL(visit.visited[1]).searchParams
  assert.equal(asked.get('scope'), 'openid')
  assert.ok(asked.get('nonce'))
  assert.equal(asked.get('code_challenge_method'), 'S256')
  assert.equal(asked.get('redirect_uri'), `${BASE}/.supergateway/oidc/callback`)
  // The link was used: it is gone.
  const used = await setup.browser.request(link.url)
  assert.equal(used.status, 404)
  assert.match(await used.text(), /has expired, or was used already/)
  // And the next one asked for is new.
  assert.equal((await setup.connect.link(setup.login())).fresh, true)
})

test('under a base path, on loopback http: the cookie is scoped there, and not Secure', async (t) => {
  const setup = await setUp(t)
  const base = `${setup.local}/gw`
  const connect = setup.page.site({
    server: 'files',
    baseUrl: `${base}/`,
    jwt: { algorithms: ['ES256'], clockSkew: 0 },
    tokenDir: setup.dir,
    start: setup.start,
  })
  assert.equal(connect.redirectUri, `${base}/.supergateway/oauth/callback`)
  const link = await connect.link(setup.login())
  assert.ok(link.url.startsWith(`${base}/.supergateway/login/`))
  // Served at the gateway's own path: a proxy took /gw off.
  const browser = new Browser((url) =>
    url.replace(`${base}/`, `${setup.local}/`),
  )
  const posted = await browser.request(link.url, {
    method: 'POST',
    headers: { origin: setup.local },
  })
  assert.equal(posted.status, 303)
  assert.match(
    browser.setCookies[0],
    /; Path=\/gw\/\.supergateway; Max-Age=900; HttpOnly; SameSite=Lax$/,
  )
  // Ended (someone else signed in), its cookie goes the same way.
  setup.idp.signedIn = 'bob'
  const ended = await browser.follow(posted.headers.get('location')!)
  assert.equal(ended.response.status, 403, ended.body)
  assert.match(
    browser.setCookies.at(-2)!,
    /^sg-connect-[\w-]{43}=; Path=\/gw\/\.supergateway; Max-Age=0; HttpOnly; SameSite=Lax$/,
  )
  assert.equal(
    browser.setCookies.at(-1)!,
    'sg-other-account=1; Path=/gw/.supergateway; Max-Age=600; HttpOnly; SameSite=Lax',
  )
})

test('a link someone else opens is refused, and used up', async (t) => {
  const setup = await setUp(t)
  const link = await setup.connect.link(setup.login('alice'))
  // Mallory has the link, and signs in as herself.
  setup.idp.signedIn = 'mallory'
  const visit = await setup.browser.connect(link.url)
  assert.equal(visit.response.status, 403)
  assert.match(
    visit.body,
    /You signed in to .* as someone other than the user this link was made for\. Ask your MCP client for a new link, and sign in with the account it uses: you will be asked which\./,
  )
  // Entra, say, gives each app its own subject for one account.
  assert.match(
    visit.body,
    /If that was the account, .* may give this app another subject for it than your client&#39;s tokens carry: tell the gateway&#39;s operator\./,
  )
  assert.equal(setup.starts, 0)
  assert.match(
    setup.lines.join('\n'),
    /Connect page: files: someone other than the user a link was made for signed in with it; refused/,
  )
  // Nothing of who either is was logged.
  assert.ok(!/alice|mallory|user:/.test(setup.lines.join('\n')))
  // The cookie went with the sign-in; this browser is to choose next time.
  assert.deepEqual(
    [...setup.browser.cookies('gw.example')],
    [['sg-other-account', '1']],
  )
  assert.match(
    setup.browser.setCookies.at(-1)!,
    /^sg-other-account=1; Path=\/\.supergateway; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/,
  )
  assert.equal((await setup.browser.request(link.url)).status, 404)
  // Alice asks again, is asked which account, and gets on.
  setup.idp.signedIn = 'alice'
  // What the issuer is asked, and how the sign-in ends.
  const signIn = async () => {
    const { url } = await setup.connect.link(setup.login('alice'))
    const posted = await setup.browser.request(url, {
      method: 'POST',
      headers: { origin: BASE },
    })
    const to = posted.headers.get('location')!
    const visit = await setup.browser.follow(to)
    assert.equal(visit.response.status, 200, visit.body)
    return new URL(to).searchParams.get('prompt')
  }
  assert.equal(await signIn(), 'select_account')
  assert.equal(setup.browser.cookies('gw.example').size, 0)
  // Once.
  assert.equal(await signIn(), null)
})

// The browser's steps one at a time, up to the issuer's answer.
const toIssuerAnswer = async (setup: Setup, browser = setup.browser) => {
  const link = await setup.connect.link(setup.login())
  const posted = await browser.request(link.url, {
    method: 'POST',
    headers: { origin: BASE },
  })
  assert.equal(posted.status, 303)
  assertSafe(posted)
  assert.equal(posted.headers.get('referrer-policy'), 'no-referrer')
  const atIssuer = await browser.request(posted.headers.get('location')!)
  const answer = atIssuer.headers.get('location')!
  assert.ok(answer.startsWith(`${BASE}/.supergateway/oidc/callback?`))
  return answer
}

test('the issuer’s answer is taken once, and only in the browser that started it', async (t) => {
  const setup = await setUp(t)
  const answer = await toIssuerAnswer(setup)
  // Replayed elsewhere: another browser has no cookie for it, and the
  // sign-in is ended, so the replay costs the user only a retry.
  const other = new Browser((url) => url.replace(BASE, setup.local))
  const stolen = await other.request(answer)
  assert.equal(stolen.status, 400)
  assert.match(await stolen.text(), /was started in another browser/)
  const late = await setup.browser.request(answer)
  assert.equal(late.status, 400)
  assert.match(await late.text(), /not a sign-in the gateway is waiting for/)
  assert.equal(setup.starts, 0)

  // A cookie with the right name and another value is no better.
  const second = await toIssuerAnswer(setup)
  const [name] = [...setup.browser.cookies('gw.example').keys()].slice(-1)
  const forged = await other.request(second, {
    headers: { cookie: `${name}=${'x'.repeat(43)}` },
  })
  assert.equal(forged.status, 400)
  // As is the right value under another name: the cookie is the flow's.
  const fourth = await toIssuerAnswer(setup)
  const [[ownName, ownValue]] = [...setup.browser.cookies('gw.example')].slice(
    -1,
  )
  const renamed = await other.request(fourth, {
    headers: { cookie: `sg-connect-${'0'.repeat(43)}=${ownValue}` },
  })
  assert.equal(renamed.status, 400, ownName)
  assert.match(await renamed.text(), /was started in another browser/)

  // Proven once, a replay finds nothing.
  const third = await toIssuerAnswer(setup)
  const proven = await setup.browser.request(third)
  assert.equal(proven.status, 303)
  const replay = await setup.browser.request(third)
  assert.equal(replay.status, 400)
  assert.equal(setup.starts, 1)
})

test('the two sign-ins’ answers can’t be swapped, and the first cookie is not good for the second', async (t) => {
  const setup = await setUp(t)
  const answer = await toIssuerAnswer(setup)
  const oidcState = new URL(answer).searchParams.get('state')!
  // The issuer's answer, sent where the server's comes back.
  const swapped = await setup.browser.request(
    `${BASE}/.supergateway/oauth/callback?code=c&state=${oidcState}`,
  )
  assert.equal(swapped.status, 400)
  // What the browser held before it was proven.
  const before = new Map(setup.browser.cookies('gw.example'))
  const proven = await setup.browser.request(answer)
  assert.equal(proven.status, 303)
  const upstreamState = new URL(
    proven.headers.get('location')!,
  ).searchParams.get('state')!
  // The server's state, sent where the issuer's comes back.
  const back = await setup.browser.request(
    `${BASE}/.supergateway/oidc/callback?code=c&state=${upstreamState}`,
  )
  assert.equal(back.status, 400)
  // The server's answer with the cookie from before: not this browser's now.
  const old = new Browser((url) => url.replace(BASE, setup.local))
  const [[name, value]] = [...before]
  const stale = await old.request(
    `${BASE}/.supergateway/oauth/callback?code=c&state=${upstreamState}`,
    { headers: { cookie: `${name}=${value}` } },
  )
  assert.equal(stale.status, 400)
  assert.deepEqual(setup.answers, [])
  // The browser that holds it now completes it.
  const done = await setup.browser.request(
    `${BASE}/.supergateway/oauth/callback?code=c&state=${upstreamState}`,
  )
  assert.equal(done.status, 200)
  assert.equal(setup.answers.length, 1)
  // Once.
  const replay = await setup.browser.request(
    `${BASE}/.supergateway/oauth/callback?code=c&state=${upstreamState}`,
  )
  assert.equal(replay.status, 400)
  assert.equal(setup.answers.length, 1)
})

test('the button works only from the page itself (CSRF)', async (t) => {
  const setup = await setUp(t)
  const link = await setup.connect.link(setup.login())
  for (const headers of [
    { origin: 'https://evil.example' },
    // A page with no-referrer would post with this: not the page's own.
    { origin: 'null' },
    // No Origin, and nothing else saying where from.
    {},
    { 'sec-fetch-site': 'cross-site' },
  ]) {
    const refused = await setup.browser.request(link.url, {
      method: 'POST',
      headers,
    })
    assert.equal(refused.status, 403, JSON.stringify(headers))
    assertSafe(refused)
    assert.match(await refused.text(), /only be used from its own page/)
  }
  // Refused posts leave the link.
  assert.equal(setup.starts, 0)
  const sameOrigin = await setup.browser.request(link.url, {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-origin' },
  })
  assert.equal(sameOrigin.status, 303)
})

test('links and sign-ins expire', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now })
  const link = await setup.connect.link(setup.login())
  assert.equal(link.expiresAt, now + LIMITS.linkLife)
  now += LIMITS.linkLife
  const expired = await setup.browser.request(link.url)
  assert.equal(expired.status, 404)
  assert.match(await expired.text(), /This link has expired/)
  // The next one asked for is new.
  assert.equal((await setup.connect.link(setup.login())).fresh, true)
  const answer = await toIssuerAnswer(setup)
  now += LIMITS.flowLife
  const late = await setup.browser.request(answer)
  assert.equal(late.status, 400)
  assert.equal(setup.starts, 0)
})

test('links, and sign-ins under way, are bounded in all and per user', async (t) => {
  const setup = await setUp(t, {
    limits: { links: 2, flowsPerUser: 1, flows: 2 },
  })
  const first = await setup.connect.link(setup.login('a'))
  await setup.connect.link(setup.login('b'))
  // The oldest goes.
  await setup.connect.link(setup.login('c'))
  assert.equal((await setup.browser.request(first.url)).status, 404)
  // One sign-in under way per user here.
  await toIssuerAnswer(setup)
  const twice = await setup.connect.link(setup.login())
  const busy = await setup.browser.request(twice.url, {
    method: 'POST',
    headers: { origin: BASE },
  })
  assert.equal(busy.status, 429)
  assert.match(await busy.text(), /Too many sign-ins of yours are under way/)
  // Refused, the link is left for when there is room.
  assert.equal((await setup.browser.request(twice.url)).status, 200)
  assert.equal((await setup.connect.link(setup.login())).fresh, false)
  // Two in all.
  const bob = await setup.connect.link(setup.login('bob'))
  const posted = await setup.browser.request(bob.url, {
    method: 'POST',
    headers: { origin: BASE },
  })
  assert.equal(posted.status, 303)
  const carol = await setup.connect.link(setup.login('carol'))
  const full = await setup.browser.request(carol.url, {
    method: 'POST',
    headers: { origin: BASE },
  })
  assert.equal(full.status, 503)
  assert.match(await full.text(), /too many sign-ins under way/)
  assert.equal((await setup.browser.request(carol.url)).status, 200)
})

for (const [name, idp, said] of [
  [
    'publishes no metadata',
    { metadata: 'none' },
    /publishes no OpenID Connect metadata/,
  ],
  [
    'has no authorization endpoint',
    {
      metadataChange: (m: Record<string, unknown>) => {
        delete m.authorization_endpoint
      },
    },
    /names no authorization endpoint/,
  ],
  [
    'does not do PKCE with S256',
    {
      metadataChange: (m: Record<string, unknown>) => {
        m.code_challenge_methods_supported = ['plain']
      },
    },
    /does not support PKCE with S256/,
  ],
  [
    'does not let the gateway register',
    { registration: false },
    /does not let clients register themselves/,
  ],
] as const)
  test(`an issuer that ${name} is said so in the log; the user is told to try again`, async (t) => {
    const setup = await setUp(t, { idp: idp as OAuthServerOptions })
    const link = await setup.connect.link(setup.login())
    const visit = await setup.browser.connect(link.url)
    assert.equal(visit.response.status, 502)
    assert.match(
      visit.body,
      /Could not reach .* to confirm who you are\. Try again from your MCP client/,
    )
    assert.match(
      setup.lines.join('\n'),
      new RegExp(
        `Connect page: files: could not send a user to sign in at .*: .*${said.source}`,
      ),
    )
  })

test('an issuer that could not be reached is asked again by the next user', async (t) => {
  const setup = await setUp(t, { idp: { metadata: 'none' } })
  await setup.browser.connect((await setup.connect.link(setup.login())).url)
  setup.idp.options.metadata = 'oidc'
  const visit = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(visit.response.status, 200)
})

test('the gateway registers itself with the issuer as a web client, once', async (t) => {
  const setup = await setUp(t)
  await setup.browser.connect((await setup.connect.link(setup.login())).url)
  await setup.browser.connect((await setup.connect.link(setup.login())).url)
  const registered = setup.idp.requests.filter((r) => r.path === '/register')
  assert.equal(registered.length, 1)
  const asked = JSON.parse(registered[0].body)
  assert.equal(asked.application_type, 'web')
  assert.deepEqual(asked.redirect_uris, [`${BASE}/.supergateway/oidc/callback`])
  assert.deepEqual(asked.grant_types, ['authorization_code'])
  assert.equal(asked.scope, 'openid')
})

test('a client the issuer no longer knows is registered again at the next sign-in, and only then', async (t) => {
  const setup = await setUp(t)
  const registrations = () =>
    setup.idp.requests.filter((r) => r.path === '/register').length
  setup.idp.options.tokenFailures = [
    { status: 400, body: { error: 'invalid_grant' } },
  ]
  const once = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(once.response.status, 502)
  setup.idp.options.tokenFailures = [
    { status: 401, body: { error: 'invalid_client' } },
  ]
  const forgotten = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(forgotten.response.status, 502)
  assert.equal(registrations(), 1)
  const again = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(again.response.status, 200)
  assert.equal(registrations(), 2)
})

test('a client registered in advance is used, its secret read from a file', async (t) => {
  const pub = await setUp(t, {
    idp: { clients: { 'gw-oidc': '' } },
    oidc: { clientId: 'gw-oidc' },
  })
  assert.equal(
    (await pub.browser.connect((await pub.connect.link(pub.login())).url))
      .response.status,
    200,
  )
  assert.equal(pub.idp.requests.filter((r) => r.path === '/register').length, 0)
  const secret = await setUp(t, {
    idp: { clients: { 'gw-oidc': 'sh' } },
    oidc: { clientId: 'gw-oidc', clientSecret: 'sh' },
  })
  assert.equal(
    (
      await secret.browser.connect(
        (await secret.connect.link(secret.login())).url,
      )
    ).response.status,
    200,
  )
  const file = await setUp(t, { idp: { clients: { 'gw-oidc': 'from-file' } } })
  writeFileSync(join(file.dir, 'secret'), 'from-file\n')
  const site = file.page.site({
    server: 'files',
    start: file.start,
    baseUrl: BASE,
    jwt: {
      oidc: { clientId: 'gw-oidc', clientSecretFile: join(file.dir, 'secret') },
      algorithms: ['ES256'],
      clockSkew: 0,
    },
    tokenDir: file.dir,
  })
  assert.equal(
    (await file.browser.connect((await site.link(file.login())).url)).response
      .status,
    200,
  )
  const exchange = file.idp.requests.filter((r) => r.path === '/token').at(-1)!
  assert.equal(
    exchange.headers.authorization,
    `Basic ${Buffer.from('gw-oidc:from-file').toString('base64')}`,
  )
})

test('turned down at the issuer, or an answer that proves nothing: said, and ended', async (t) => {
  const setup = await setUp(t, { idp: { deny: true } })
  const denied = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(denied.response.status, 403)
  assert.match(
    denied.body,
    /You did not sign in to .*\. Try again from your MCP client/,
  )
  // Not a failure of the gateway's: not logged.
  assert.ok(!/could not confirm/.test(setup.lines.join('\n')))
  setup.idp.options.deny = false
  setup.idp.options.idTokenChange = (claims) => {
    claims.aud = 'someone-else'
  }
  const failed = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(failed.response.status, 502)
  assert.match(failed.body, /Could not confirm who you are with/)
  assert.match(
    setup.lines.join('\n'),
    /Connect page: files: could not confirm who signed in: The ID token .* does not check out/,
  )
  assert.equal(setup.starts, 0)
})

test('what the server’s login says once the user is proven', async (t) => {
  const setup = await setUp(t)
  const visit = async (more: { start: Setup['start'] }) =>
    setup.browser.connect(
      (await setup.connect.link(setup.login('alice', more))).url,
    )
  // Signed in already, in another tab.
  const connected = await visit({ start: async () => ({ connected: true }) })
  assert.equal(connected.response.status, 200)
  assert.match(connected.body, /You are signed in to files/)
  assert.match(connected.response.headers.get('set-cookie')!, /Max-Age=0/)
  // Another process signs them in.
  const elsewhere = await visit({ start: async () => ({ elsewhere: true }) })
  assert.equal(elsewhere.response.status, 409)
  assert.match(
    elsewhere.body,
    /A sign-in of yours to https:\/\/up\.example is already under way, started for files or another server that signs in there\. Finish it, or try again from your client in a few minutes\./,
  )
  // The login could not start.
  const failed = await visit({
    start: () => Promise.reject(new Error('the store is read-only')),
  })
  assert.equal(failed.response.status, 502)
  assert.match(failed.body, /Could not start signing you in to files\./)
  assert.ok(!failed.body.includes('read-only'))
  assert.match(
    setup.lines.join('\n'),
    /Connect page: files: could not start signing a user in to https:\/\/up\.example: the store is read-only/,
  )
  // Anything else unexpected is a 500, said in the log only.
  const broken = await visit({
    start: async () => ({ url: 'not a url', done: Promise.resolve() }),
  })
  assert.equal(broken.response.status, 500)
  assert.match(broken.body, /Something went wrong/)
  assert.match(setup.lines.join('\n'), /Connect page: TypeError/)
})

test('the last page says how the server’s login ended, waiting so long for it', async (t) => {
  const setup = await setUp(t, { limits: { holdFor: 200 } })
  const visit = async () =>
    setup.browser.connect((await setup.connect.link(setup.login())).url)
  setup.outcome = () => Promise.reject(new Error('invalid_grant'))
  const failed = await visit()
  assert.equal(failed.response.status, 502)
  assert.match(failed.body, /Signing in to files did not complete\. Try again/)
  assert.ok(!failed.body.includes('invalid_grant'))
  setup.outcome = () => new Promise(() => {})
  const slow = await visit()
  assert.equal(slow.response.status, 202)
  assert.match(slow.body, /is taking a while/)
})

test('an answer for a login that gave up waiting is not taken', async (t) => {
  const setup = await setUp(t)
  const given = new AbortController()
  const link = await setup.connect.link(
    setup.login('alice', {
      start: async () => {
        const answered = setup.connect.answer('up-gone', given.signal)
        answered.catch(() => {})
        given.abort(new Error('timed out'))
        await assert.rejects(answered, /timed out/)
        return {
          url: `${UPSTREAM}/authorize?state=up-gone`,
          done: answered.then(),
        }
      },
    }),
  )
  const visit = await setup.browser.connect(link.url)
  assert.equal(visit.response.status, 400)
  assert.match(visit.body, /not a sign-in the gateway is waiting for/)
  // Given up on before it was asked: rejected at once.
  const aborted = new AbortController()
  aborted.abort(new Error('already'))
  await assert.rejects(setup.connect.answer('s', aborted.signal), /already/)
})

test('stopping ends every login waiting on the page, and the next is refused', async (t) => {
  const setup = await setUp(t)
  const waiting = setup.connect.answer('s', new AbortController().signal)
  setup.page.close()
  await assert.rejects(waiting, /The gateway is stopping/)
  // Refused at once, never left waiting.
  await assert.rejects(
    Promise.race([
      setup.connect.answer('t', new AbortController().signal),
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error('left waiting')), 1000),
      ),
    ]),
    /The gateway is stopping/,
  )
})

test('only its own paths are answered; others are passed on', async (t) => {
  const setup = await setUp(t)
  const status = async (path: string, init: RequestInit = {}) =>
    (await setup.browser.request(`${BASE}${path}`, init)).status
  assert.equal(await status('/mcp'), 418)
  assert.equal(await status('/.supergatewayx'), 418)
  assert.equal(await status('/.supergateway'), 404)
  assert.equal(await status('/.supergateway/'), 404)
  assert.equal(await status('/.supergateway/login/short'), 404)
  assert.equal(await status('/.supergateway/other'), 404)
  const link = await setup.connect.link(setup.login())
  const path = new URL(link.url).pathname
  assert.equal(await status(path, { method: 'PUT' }), 405)
  assert.equal(
    await status('/.supergateway/oidc/callback', { method: 'POST' }),
    405,
  )
  assert.equal(
    await status('/.supergateway/oauth/callback', { method: 'DELETE' }),
    405,
  )
  // Callbacks with no state are no sign-in's.
  assert.equal(await status('/.supergateway/oidc/callback'), 400)
  assert.equal(await status('/.supergateway/oauth/callback'), 400)
  // The button of a link that is gone.
  const gone = await setup.browser.request(
    `${BASE}/.supergateway/login/${'x'.repeat(43)}`,
    { method: 'POST', headers: { origin: BASE } },
  )
  assert.equal(gone.status, 404)
  assert.match(await gone.text(), /This link has expired, or was used already/)
  // None of that used the link.
  assert.equal(await status(path), 200)
})

test('an issuer that does not say which PKCE methods it takes is sent S256', async (t) => {
  const setup = await setUp(t, {
    idp: {
      metadataChange: (metadata) => {
        delete metadata.code_challenge_methods_supported
        return metadata
      },
    },
  })
  const posted = await setup.browser.request(
    (await setup.connect.link(setup.login())).url,
    { method: 'POST', headers: { origin: BASE } },
  )
  const toIssuer = posted.headers.get('location')!
  assert.equal(
    new URL(toIssuer).searchParams.get('code_challenge_method'),
    'S256',
  )
  const visit = await setup.browser.follow(toIssuer)
  assert.equal(visit.response.status, 200, visit.body)
})

test('a step that fails once its page has begun is not answered twice', async (t) => {
  const setup = await setUp(t)
  let written = 0
  const res = {
    headersSent: false,
    writeHead() {
      written++
      this.headersSent = true
      throw new Error('the connection broke')
    },
    end() {},
  }
  setup.page.handle(
    {
      url: '/.supergateway/oidc/callback',
      method: 'GET',
      headers: {},
    } as never,
    res as never,
    () => assert.fail('passed on'),
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(written, 1)
  assert.ok(
    setup.lines.some((line) =>
      /^Connect page: Error: the connection broke/.test(line),
    ),
    setup.lines.join('\n'),
  )
})

// Another gateway process on the same token store: its own page, its own
// logins (a stand-in each, as in setUp), the same users and server.
const replica = async (t: TestContext, setup: Setup) => {
  const page = new ConnectPage(setup.page['logger'])
  t.after(() => page.close())
  const server = createServer((req, res) =>
    page.handle(req, res, () => {
      res.writeHead(418)
      res.end()
    }),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  const other = {
    page,
    local: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    starts: 0,
    answers: [] as string[],
    connect: undefined as unknown as Connect,
  }
  other.connect = page.site({
    server: 'files',
    baseUrl: BASE,
    jwt: { algorithms: ['ES256'], clockSkew: 60_000 },
    tokenDir: setup.dir,
    start: async (): Promise<Started> => {
      other.starts++
      const state = `there-${other.starts}`
      const given = new AbortController()
      t.after(() => given.abort())
      const done = other.connect
        .answer(state, given.signal)
        .then((url) => void other.answers.push(url))
      done.catch(() => {})
      return { url: `${UPSTREAM}/authorize?state=${state}`, done }
    },
  })
  return other
}

// A browser whose requests to the gateway go wherever `at()` says, as a
// load balancer without sticky routing sends them.
const balanced = (setup: Setup, at: () => string) =>
  new Browser((url) =>
    url.startsWith(BASE) ? at() + url.slice(BASE.length) : setup.rewrite(url),
  )

test('gateways sharing a token store share links and sign-ins: each step can reach either', async (t) => {
  const here = await setUp(t)
  const there = await replica(t, here)
  const link = await here.connect.link(here.login())
  // Asked for in either, the same link while it lives.
  assert.deepEqual(await there.connect.link(here.login()), {
    ...link,
    fresh: false,
  })
  let at = there.local
  const browser = balanced(here, () => at)
  // Opened in the other, and pressed there.
  assert.equal((await browser.request(link.url)).status, 200)
  const posted = await browser.request(link.url, {
    method: 'POST',
    headers: { origin: BASE },
  })
  assert.equal(posted.status, 303)
  // Used once, in all of them.
  at = here.local
  const again = await browser.request(link.url, {
    method: 'POST',
    headers: { origin: BASE },
  })
  assert.equal(again.status, 404)
  // The issuer's answer reaches this one, which starts the login here.
  const atIssuer = await browser.request(posted.headers.get('location')!)
  const proven = await browser.request(atIssuer.headers.get('location')!)
  assert.equal(proven.status, 303)
  assert.equal(here.starts, 1)
  assert.equal(there.starts, 0)
  // The server's answer comes back to the other: this one's login takes
  // it, and the other's page says how it ended.
  at = there.local
  const visit = await browser.follow(proven.headers.get('location')!)
  assert.equal(visit.response.status, 200, visit.body)
  assert.match(visit.body, /You are signed in to files/)
  assert.deepEqual(here.answers, [
    `${BASE}/.supergateway/oauth/callback?code=upstream-code&state=up-1`,
  ])
  assert.deepEqual(there.answers, [])
  // Nothing of it is left in the store.
  assert.deepEqual(
    await here.connect.underWay(here.login().principal.id),
    undefined,
  )
  assert.equal(
    readdirSync(here.dir).filter(
      (name) =>
        /^(link|signin)-[0-9a-f]{32}\.\d+\.json$/.test(name) &&
        !JSON.parse(readFileSync(join(here.dir, name), 'utf8')).removed,
    ).length,
    0,
  )
})

test('a link pressed in two gateways at once is used by one', async (t) => {
  const here = await setUp(t)
  const there = await replica(t, here)
  const link = await here.connect.link(here.login())
  const press = (local: string) =>
    balanced(here, () => local).request(link.url, {
      method: 'POST',
      headers: { origin: BASE },
    })
  const statuses = (await Promise.all([press(here.local), press(there.local)]))
    .map((response) => response.status)
    .sort()
  assert.deepEqual(statuses, [303, 404])
})

test('sign-ins under way are counted across gateways on one store', async (t) => {
  const here = await setUp(t, { limits: { flowsPerUser: 1 } })
  const there = await replica(t, here)
  await toIssuerAnswer(here)
  // The other gateway's limit is its own; the count is the store's.
  there.page['limits'] = { ...LIMITS, flowsPerUser: 1 }
  const second = await here.connect.link(here.login())
  const busy = await balanced(here, () => there.local).request(second.url, {
    method: 'POST',
    headers: { origin: BASE },
  })
  assert.equal(busy.status, 429)
})

test('the issuer’s answer, taken in two gateways at once, is taken once', async (t) => {
  const here = await setUp(t)
  const there = await replica(t, here)
  const answer = await toIssuerAnswer(here)
  const to = (local: string) => balanced(here, () => local)
  const cookie = [...here.browser.cookies('gw.example')]
    .map(([name, value]) => `${name}=${value}`)
    .join('; ')
  const statuses = (
    await Promise.all(
      [here.local, there.local].map((local) =>
        to(local).request(answer, { headers: { cookie } }),
      ),
    )
  )
    .map((response) => response.status)
    .sort()
  assert.deepEqual(statuses, [303, 400])
  assert.equal(here.starts + there.starts, 1)
})
