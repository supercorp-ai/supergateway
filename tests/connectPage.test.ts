import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { getEventListeners, once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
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
  claimFor,
  forgetUser,
  hostedClientUrl,
  type Connect,
  type ConnectLimits,
  type LoginChallenge,
  type MadeLink,
  type Started,
  type UserLogin,
} from '../src/lib/connectPage.js'
import {
  FileOAuthStorage,
  OAuthConflictError,
  RACES,
  type OAuthRecord,
  type OAuthStorage,
} from '../src/lib/oauthStorage.js'
import {
  startOAuthServer,
  type OAuthServer,
  type OAuthServerOptions,
} from './helpers/oauth-server.js'
import { Browser } from './helpers/browser.js'
import { userId } from '../src/lib/principal.js'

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
    principalClaims,
    issuers,
  }: {
    idp?: OAuthServerOptions
    /** The issuers `jwt` takes, as configured: the idp's, if not said. */
    issuers?: (idp: OAuthServer) => string[]
    principalClaims?: { accessToken: string; idToken: string }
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
        issuers: issuers?.(idp) ?? [idp.issuer],
        ...(oidc && { oidc }),
        algorithms: ['ES256'],
        clockSkew: 60_000,
        ...(principalClaims && { principalClaims }),
      },
      oauthDir: dir,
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
  assert.ok(
    body.includes(
      '<p>Your MCP client needs you to sign in to files with your own account.</p>',
    ),
  )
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
  assert.match(visit.body, /<title>files connected<\/title>/)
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
  // At an https baseUrl, a `__Host-` one: Secure, for the whole origin, no
  // Domain, so no other host can set or overwrite it.
  const cookies = setup.browser.setCookies
  assert.equal(cookies.length, 3)
  const name = cookies[0].split('=')[0]
  assert.match(name, /^__Host-sg-connect-[\w-]{43}$/)
  assert.ok(cookies.every((cookie) => cookie.startsWith(`${name}=`)))
  assert.match(
    cookies[0],
    /^__Host-sg-connect-[\w-]{43}=[\w-]{43}; Path=\/; Max-Age=900; HttpOnly; SameSite=Lax; Secure$/,
  )
  assert.notEqual(cookies[0].split(';')[0], cookies[1].split(';')[0])
  assert.match(
    cookies[1],
    /; Path=\/; Max-Age=900; HttpOnly; SameSite=Lax; Secure$/,
  )
  assert.match(
    cookies[2],
    /=; Path=\/; Max-Age=0; HttpOnly; SameSite=Lax; Secure$/,
  )
  assert.ok(cookies.every((cookie) => !/domain=/i.test(cookie)))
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
    jwt: { issuers: [setup.idp.issuer], algorithms: ['ES256'], clockSkew: 0 },
    oauthDir: setup.dir,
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

test('at an https baseUrl, a cookie counts only under its `__Host-` name, which no other host can set', async (t) => {
  const setup = await setUp(t)
  const answer = await toServerAnswer(setup)
  const [[name, value]] = [...setup.browser.cookies('gw.example')]
  assert.match(name, /^__Host-sg-connect-[\w-]{43}$/)
  // The server's answer, with the cookie's value under the name an http
  // page's would have, as another host could have set it: not this one's.
  const unprefixed = await fetch(setup.rewrite(answer), {
    headers: { cookie: `${name.slice('__Host-'.length)}=${value}` },
    redirect: 'manual',
  })
  assert.equal(unprefixed.status, 400)
  assert.match(await unprefixed.text(), /not a sign-in the gateway is waiting/)
  assert.deepEqual(setup.answers, [])
  // Under its own name it is.
  assert.equal((await setup.browser.request(answer)).status, 200)
  assert.equal(setup.answers.length, 1)
  // The cookie that asks the issuer to let the user choose, the same way.
  for (const [cookie, prompt] of [
    ['sg-other-account=1', null],
    ['__Host-sg-other-account=1', 'select_account'],
  ] as const) {
    const { url } = await setup.connect.link(setup.login())
    const pressed = await fetch(setup.rewrite(url), {
      method: 'POST',
      headers: { origin: BASE, cookie },
      redirect: 'manual',
    })
    assert.equal(pressed.status, 303)
    assert.equal(
      new URL(pressed.headers.get('location')!).searchParams.get('prompt'),
      prompt,
      cookie,
    )
  }
})

test('the issuer’s keys are where its `jwt.jwksUrl` says, if it says', async (t) => {
  // The issuer's metadata names no keys: only the configured URL has them.
  const setup = await setUp(t, {
    idp: {
      metadataChange: (metadata) => {
        delete metadata.jwks_uri
      },
    },
  })
  const site = (jwksUrl?: string) =>
    setup.page.site({
      server: 'files',
      baseUrl: BASE,
      jwt: {
        issuers: [setup.idp.issuer],
        ...(jwksUrl && { jwksUrl }),
        algorithms: ['ES256'],
        clockSkew: 60_000,
      },
      oauthDir: setup.dir,
      start: (...args) => setup.start(...args),
    })
  const visit = async (connect: Connect) =>
    setup.browser.connect((await connect.link(setup.login())).url)
  const without = await visit(site())
  assert.equal(without.response.status, 502, without.body)
  assert.match(setup.lines.join('\n'), /metadata names no jwks_uri/)
  const configured = await visit(
    site(`${setup.idp.issuer.replace(/\/$/, '')}/jwks`),
  )
  assert.equal(configured.response.status, 200, configured.body)
  assert.match(configured.body, /You are signed in to files/)
})

test('a link someone else opens is refused, and used up', async (t) => {
  const setup = await setUp(t)
  const link = await setup.connect.link(setup.login('alice'))
  // Mallory has the link, and signs in as herself.
  setup.idp.signedIn = 'mallory'
  const visit = await setup.browser.connect(link.url)
  assert.equal(visit.response.status, 403)
  // Never said to be someone else: that cannot be told from an issuer
  // that names one person differently to each app.
  assert.match(
    visit.body,
    /Who you signed in to .* as could not be matched to the user this link was made for\. Ask your MCP client for a new link, and sign in with the account it uses: you will be asked which\./,
  )
  assert.match(
    visit.body,
    /If that was the account, .* may name it differently to this app than your client&#39;s tokens do: tell the gateway&#39;s operator \(&quot;jwt\.principalClaim&quot;\)\./,
  )
  // Each line its own paragraph, nothing between.
  assert.match(visit.body, /you will be asked which\.<\/p><p>If that was/)
  assert.equal(setup.starts, 0)
  assert.match(
    setup.lines.join('\n'),
    /Connect page: files: who signed in with a link could not be matched to the user it was made for; refused\.$/m,
  )
  // Nothing of who either is was logged.
  assert.ok(!/alice|mallory|user:/.test(setup.lines.join('\n')))
  // The cookie went with the sign-in; this browser is to choose next time.
  assert.deepEqual(
    [...setup.browser.cookies('gw.example')],
    [['__Host-sg-other-account', '1']],
  )
  assert.match(
    setup.browser.setCookies.at(-1)!,
    /^__Host-sg-other-account=1; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/,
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
  // Told by its cookie wherever it is among others.
  const among = await fetch(
    setup.rewrite((await setup.connect.link(setup.login('alice'))).url),
    {
      method: 'POST',
      headers: {
        origin: BASE,
        cookie: 'theme=dark; __Host-sg-other-account=1',
      },
      redirect: 'manual',
    },
  )
  assert.equal(among.status, 303)
  assert.equal(
    new URL(among.headers.get('location')!).searchParams.get('prompt'),
    'select_account',
  )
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

test('an issuer known to name each user differently to each app is said, with what the operator is to set', async (t) => {
  const ENTRA = 'https://login.microsoftonline.com/tenant/v2.0'
  for (const principalClaims of [
    undefined,
    { accessToken: 'oid', idToken: 'oid' },
  ]) {
    const setup = await setUp(t, {
      principalClaims,
      issuers: () => [ENTRA],
      // Neither the pairwise `sub` nor `oid` is the access token's subject.
      idp: {
        idTokenChange: (claims) => {
          claims.oid = `${claims.sub}-oid`
          claims.sub = `${claims.sub}-pairwise`
        },
      },
    })
    // Entra's metadata, as the stand-in issuer's.
    setup.page['metadata'].set(ENTRA, setup.page['issuerOf'](setup.idp.issuer))
    const login = setup.login('alice')
    // Her access tokens' issuer, as Entra names it.
    login.principal = { id: principalOf(ENTRA, 'alice'), issuer: ENTRA }
    const visit = await setup.browser.connect(
      (await setup.connect.link(login)).url,
    )
    assert.equal(visit.response.status, 403)
    const log = setup.lines.join('\n')
    if (principalClaims) {
      // Set already: nothing more to say than that they did not match.
      assert.match(visit.body, /Ask your MCP client for a new link/)
      assert.ok(!/principalClaim&quot;:/.test(visit.body))
      assert.ok(!/set "jwt"/.test(log))
      continue
    }
    assert.match(
      visit.body,
      /Who you signed in to https:\/\/login\.microsoftonline\.com\/tenant\/v2\.0 as could not be matched to the user this link was made for: .* names users differently to each app, and the gateway is not set up for that yet\. Tell the gateway&#39;s operator; this page&#39;s log says what to set\./,
    )
    assert.match(
      log,
      /could not be matched to the user it was made for; refused\. https:\/\/login\.microsoftonline\.com\/tenant\/v2\.0 names users differently to each app: set "jwt": \{"principalClaim": "oid"\}/,
    )
  }
})

test('which issuers are known to name each user differently to each app, and the claim that names them', () => {
  for (const issuer of [
    'https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0',
    'https://sts.windows.net/9188040d-6c67-4c5b-b112-36a304b66dad/',
  ])
    assert.equal(claimFor(issuer), '"oid"')
  for (const issuer of [
    'https://acme.okta.com/oauth2/default',
    'https://acme.oktapreview.com/oauth2/aus1',
    'https://acme.okta-emea.com/oauth2',
    'https://okta.com/oauth2/default',
  ])
    assert.equal(claimFor(issuer), '{"accessToken": "uid", "idToken": "sub"}')
  for (const issuer of [
    // Okta's org server: its access tokens are for Okta's own APIs.
    'https://acme.okta.com',
    'https://acme.okta.com/oauth2default',
    'https://acme.okta.com/apps/oauth2/default',
    'https://notokta.com/oauth2/default',
    'https://okta.com.evil.example/oauth2/default',
    'https://login.microsoftonline.com.evil.example/t/v2.0',
    'https://accounts.google.com',
    'not a url',
  ])
    assert.equal(claimFor(issuer), undefined, issuer)
})

test('the issuer’s answer is taken once, and only in the browser that started it', async (t) => {
  const setup = await setUp(t)
  const answer = await toIssuerAnswer(setup)
  const [[name, value]] = [...setup.browser.cookies('gw.example')]
  const id = name.slice('__Host-sg-connect-'.length)
  // Replayed elsewhere: another browser has no cookie for it.
  const other = new Browser((url) => url.replace(BASE, setup.local))
  const stolen = await other.request(answer)
  assert.equal(stolen.status, 400)
  assert.match(await stolen.text(), /was started in another browser/)
  // A cookie with the right name and another value is no better.
  const forged = await other.request(answer, {
    headers: { cookie: `${name}=${'x'.repeat(43)}` },
  })
  assert.equal(forged.status, 400)
  // As is the right value under another name: the cookie is the flow's.
  for (const renamed of [
    `__Host-sg-connect-${'0'.repeat(43)}`,
    // An https page's sign-in takes its cookie only as a `__Host-` one,
    // which no other host can have set.
    `sg-connect-${id}`,
  ]) {
    const response = await other.request(answer, {
      headers: { cookie: `${renamed}=${value}` },
    })
    assert.equal(response.status, 400, renamed)
    assert.match(await response.text(), /was started in another browser/)
  }
  // None of them ended it: knowing its state is not enough to cancel the
  // sign-in of the browser that holds its cookie.
  assert.equal(setup.starts, 0)
  const proven = await setup.browser.request(answer)
  assert.equal(proven.status, 303)
  assert.equal(setup.starts, 1)
  // Proven once, a replay finds nothing.
  const replay = await setup.browser.request(answer)
  assert.equal(replay.status, 400)
  assert.match(await replay.text(), /not a sign-in the gateway is waiting for/)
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
  // The next one asked for is new; the expired one is gone from the store,
  // looked through for it.
  const next = await setup.connect.link(setup.login())
  assert.equal(next.fresh, true)
  assert.deepEqual(
    (await storeOf(setup).list('link')).map(({ value }) => value.expiresAt),
    [next.expiresAt],
  )
  const answer = await toIssuerAnswer(setup)
  now += LIMITS.flowLife
  const late = await setup.browser.request(answer)
  assert.equal(late.status, 400)
  assert.equal(setup.starts, 0)
})

test('the oldest link goes, whichever order the store lists them in', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now, limits: { links: 2 } })
  const store = storeOf(setup)
  const list = store.list.bind(store)
  for (const order of [
    <T>(all: T[]) => all,
    <T>(all: T[]) => [...all].reverse(),
  ]) {
    store.list = async (kind, match) => {
      // Oldest first, then as `order` puts them.
      const all = await list(kind, match)
      all.sort(
        (a, b) =>
          (a.value as { expiresAt: number }).expiresAt -
          (b.value as { expiresAt: number }).expiresAt,
      )
      return order(all)
    }
    const older = await setup.connect.link(setup.login(`old-${now}`))
    now += 1
    const newer = await setup.connect.link(setup.login(`new-${now}`))
    // Listed again, in that order, for the next.
    now += 60_000
    await setup.connect.link(setup.login(`next-${now}`))
    now += 1
    assert.equal((await setup.browser.request(older.url)).status, 404)
    assert.equal((await setup.browser.request(newer.url)).status, 200)
  }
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
  const lookups = () =>
    setup.idp.requests.filter((r) => r.path.startsWith('/.well-known/')).length
  await setup.browser.connect((await setup.connect.link(setup.login())).url)
  const looked = lookups()
  assert.ok(looked > 0)
  await setup.browser.connect((await setup.connect.link(setup.login())).url)
  // Its metadata too, looked up once.
  assert.equal(lookups(), looked)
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
      issuers: [file.idp.issuer],
      oidc: { clientId: 'gw-oidc', clientSecretFile: join(file.dir, 'secret') },
      algorithms: ['ES256'],
      clockSkew: 0,
    },
    oauthDir: file.dir,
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

test('the issuer’s error is logged printable: it cannot rewrite the log line', async (t) => {
  const setup = await setUp(t, {
    idp: { authorizeError: 'server\x1b[2J\u202e\u2028error' },
  })
  const failed = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(failed.response.status, 502)
  const logged = setup.lines.join('\n')
  assert.match(
    logged,
    /Connect page: files: could not confirm who signed in: \S+ did not sign the user in \(server \[2J {2}error\)/,
  )
  assert.ok(!/[\x1b\u202e\u2028]/.test(logged), JSON.stringify(logged))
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
  // Long enough that a failed login is seen before the page stops waiting,
  // even on a slow Windows runner.
  const setup = await setUp(t, { limits: { holdFor: 2000 } })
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
        await assert.rejects(promptly(answered), /timed out/)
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
  await assert.rejects(
    promptly(setup.connect.answer('s', aborted.signal)),
    /already/,
  )
})

test('stopping ends every login waiting on the page, and the next is refused', async (t) => {
  const setup = await setUp(t)
  const waiting = setup.connect.answer('s', new AbortController().signal)
  const wakers = setup.page['wakers']
  assert.equal(wakers.listenerCount('answer:s'), 1)
  setup.page.close()
  // Given up at once: nothing is left waiting.
  assert.equal(wakers.listenerCount('answer:s'), 0)
  await assert.rejects(promptly(waiting), /The gateway is stopping/)
  // The next is refused at once.
  await assert.rejects(
    promptly(setup.connect.answer('t', new AbortController().signal)),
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
  // A link's id only where a link's page is.
  const [, , , id] = path.split('/')
  assert.equal(await status(`/.supergateway/other/login/${id}`), 404)
  assert.equal(await status(`${path}/x`), 404)
  assert.equal(await status(`${path}x`), 404)
  // What each says, under the gateway's name, with no button.
  const said = async (path: string, init: RequestInit = {}) =>
    (await setup.browser.request(`${BASE}${path}`, init)).text()
  assert.match(
    await said('/.supergateway/other'),
    /<title>supergateway<\/title>.*<p>Not found\.<\/p><\/html>$/,
  )
  assert.match(
    await said(path, { method: 'PUT' }),
    /<title>supergateway<\/title>.*<p>Not allowed\.<\/p><\/html>$/,
  )
  // Callbacks with no state are no sign-in's.
  assert.equal(await status('/.supergateway/oidc/callback'), 400)
  assert.equal(await status('/.supergateway/oauth/callback'), 400)
  assert.match(
    await said('/.supergateway/oauth/callback'),
    /This is not a sign-in the gateway is waiting for/,
  )
  // The button of a link that is gone.
  const gone = await setup.browser.request(
    `${BASE}/.supergateway/login/${'x'.repeat(43)}`,
    { method: 'POST', headers: { origin: BASE } },
  )
  assert.equal(gone.status, 404)
  const goneBody = await gone.text()
  assert.match(goneBody, /This link has expired, or was used already/)
  assert.match(goneBody, /<title>Link expired<\/title>/)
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
    jwt: {
      issuers: [setup.idp.issuer],
      algorithms: ['ES256'],
      clockSkew: 60_000,
    },
    oauthDir: setup.dir,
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
  // it, and the other's page says how it ended, as soon as it looks again
  // however long it would wait.
  at = there.local
  there.page['limits'] = { ...LIMITS, holdFor: 60_000 }
  const asked = Date.now()
  const visit = await browser.follow(proven.headers.get('location')!)
  assert.equal(visit.response.status, 200, visit.body)
  assert.ok(Date.now() - asked < 30_000)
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

// The page's store, shared by its servers here.
const storeOf = (setup: Pick<Setup, 'page'>) =>
  (
    setup.page as unknown as { sites: Map<string, { storage: OAuthStorage }> }
  ).sites.get('files')!.storage

type Stored = Record<string, unknown> | undefined

// Once, the next `op` on the page's store that `when` picks runs `instead`
// (given the real one) in its place: a race lost, or the store failing.
const intercept = (
  setup: Pick<Setup, 'page'>,
  op: 'write' | 'remove',
  when: (record: OAuthRecord, value: Stored) => boolean,
  instead: (
    real: () => Promise<unknown>,
    record: OAuthRecord,
  ) => Promise<unknown>,
) => {
  const storage = storeOf(setup) as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >
  const real = storage[op]
  storage[op] = function (this: unknown, ...args: unknown[]) {
    const record = args[0] as OAuthRecord
    if (!when(record, op === 'write' ? (args[1] as Stored) : undefined))
      return real.apply(this, args)
    storage[op] = real
    return instead(() => real.apply(this, args), record)
  }
}

const conflict = (record: OAuthRecord) => new OAuthConflictError(record, 0)

// `answer`, or a failure if it is left waiting: a login's wait must end
// when it is given up on, never be left for the test runner to time out.
function promptly(answer: Promise<unknown>) {
  let timer!: NodeJS.Timeout
  return Promise.race([
    answer,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('left waiting')), 5000)
    }),
  ]).finally(() => clearTimeout(timer))
}

// Refused as no sign-in the page waits for, and said so.
const notThis = async (response: Response | Promise<Response>) => {
  const refused = await response
  assert.equal(refused.status, 400)
  assert.match(
    await refused.text(),
    /This is not a sign-in the gateway is waiting for: it may have been completed or expired\./,
  )
}

// Up to where the server's authorization server sends the browser back.
const toServerAnswer = async (setup: Setup) => {
  const proven = await setup.browser.request(await toIssuerAnswer(setup))
  assert.equal(proven.status, 303)
  const atServer = await setup.browser.request(proven.headers.get('location')!)
  return atServer.headers.get('location')!
}

test('a link asked for twice at once is made once, and told once', async (t) => {
  const setup = await setUp(t)
  const [one, two] = await Promise.all([
    setup.connect.link(setup.login()),
    setup.connect.link(setup.login()),
  ])
  assert.equal(one.url, two.url)
  // Whichever was made first is told; the other is not.
  assert.deepEqual([one.fresh, two.fresh].sort(), [false, true])
})

test('a page serving no server yet, or not the one a link is for, knows no link', async (t) => {
  const setup = await setUp(t)
  const link = await setup.connect.link(setup.login())
  const path = new URL(link.url).pathname
  const ask = async (page: ConnectPage) => {
    const server = createServer((req, res) =>
      page.handle(req, res, () => res.end()),
    )
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      return (await fetch(`${at}${path}`)).status
    } finally {
      server.closeAllConnections()
      server.close()
    }
  }
  const empty = new ConnectPage(setup.page['logger'])
  t.after(() => empty.close())
  assert.equal(await ask(empty), 404)
  // Another gateway on the same store, serving another server.
  const other = new ConnectPage(setup.page['logger'])
  t.after(() => other.close())
  other.site({
    server: 'not-files',
    baseUrl: BASE,
    jwt: { issuers: [setup.idp.issuer], algorithms: ['ES256'], clockSkew: 0 },
    oauthDir: setup.dir,
    start: setup.start,
  })
  assert.equal(await ask(other), 404)
  assert.equal(await ask(setup.page), 200)
})

test('which of a user’s sign-ins are under way: theirs, for this server, at the server, not ended', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now })
  const storage = storeOf(setup)
  const alice = setup.login('alice').principal
  const base = {
    server: 'files',
    principal: alice,
    issuer: UPSTREAM,
    challenge: { status: 401 },
    cookie: '00',
    expiresAt: now + 60_000,
    upstream: { state: 's', expiresAt: now + 30_000 },
  }
  // Each sign-in, and its place among its user's: found by those.
  const write = async (
    id: string,
    value: object,
    place: { user?: string; server?: string } = {},
  ) => {
    await storage.write({ kind: 'signin', key: { signin: id } }, value, 0)
    const user: OAuthRecord = {
      kind: 'user',
      key: { user: place.user ?? alice.id },
    }
    const kept = await storage.read(user)
    const was = (kept?.value as { signins: object[] } | undefined) ?? {
      links: {},
      signins: [],
    }
    await storage.write(
      user,
      {
        ...was,
        signins: [
          ...was.signins,
          { id, server: place.server ?? 'files', expiresAt: now + 60_000 },
        ],
      },
      kept?.generation ?? 0,
    )
  }
  const id = (n: number) => `${'s'.repeat(42)}${n}`
  await write(id(1), base, { server: 'other' })
  await write(id(2), base, { user: setup.login('bob').principal.id })
  await write(id(3), { ...base, upstream: undefined })
  await write(id(4), { ...base, upstream: { state: 's', expiresAt: now - 1 } })
  await write(id(5), { ...base, outcome: 'failed' })
  // Named among hers, but ended.
  await write(id(8), base)
  await storage.remove({ kind: 'signin', key: { signin: id(8) } }, 1)
  // Hers, but not named among them: not looked for.
  await storage.write({ kind: 'signin', key: { signin: id(9) } }, base, 0)
  assert.equal(await setup.connect.underWay(alice.id), undefined)
  // Ending with its sign-in, or its login, whichever is first.
  await write(id(6), { ...base, expiresAt: now + 20_000 })
  await write(id(7), base)
  assert.equal(await setup.connect.underWay(alice.id), now + 30_000)
  now += 31_000
  assert.equal(await setup.connect.underWay(alice.id), undefined)
})

test('a token store that fails at any step: a 500, said in the log', async (t) => {
  const setup = await setUp(t)
  const disk = () => Promise.reject(new Error('disk failed'))
  const failedAt = async (status: Promise<number>) => {
    assert.equal(await status, 500)
    assert.match(setup.lines.join('\n'), /Connect page: Error: disk failed/)
    setup.lines.length = 0
  }
  // Using the link.
  intercept(setup, 'remove', (record) => record.kind === 'link', disk)
  const link = await setup.connect.link(setup.login())
  await failedAt(
    setup.browser
      .request(link.url, { method: 'POST', headers: { origin: BASE } })
      .then((r) => r.status),
  )
  // Taking the issuer's answer.
  intercept(
    setup,
    'write',
    (record, value) => record.kind === 'signin' && !value!.proving,
    disk,
  )
  const answer = await toIssuerAnswer(setup)
  await failedAt(setup.browser.request(answer).then((r) => r.status))
  // Keeping the server's login, once it started.
  intercept(
    setup,
    'write',
    (record, value) =>
      record.kind === 'signin' && value!.upstream !== undefined,
    disk,
  )
  await failedAt(
    setup.browser.request(await toIssuerAnswer(setup)).then((r) => r.status),
  )
  // Keeping the server's.
  intercept(
    setup,
    'write',
    (record, value) => record.kind === 'signin' && value!.answer !== undefined,
    disk,
  )
  const back = await toServerAnswer(setup)
  await failedAt(setup.browser.request(back).then((r) => r.status))
})

test('races another process wins: each step goes on, or says the sign-in is no longer', async (t) => {
  const setup = await setUp(t, { limits: { links: 1 } })
  // The oldest link, evicted by another process first.
  await setup.connect.link(setup.login('bob'))
  intercept(
    setup,
    'remove',
    (record) => record.kind === 'link',
    async (real) => {
      await real()
      throw conflict({ kind: 'link', key: {} })
    },
  )
  const link = await setup.connect.link(setup.login())
  assert.equal(link.fresh, true)
  // The issuer's answer taken by another process first.
  intercept(
    setup,
    'write',
    (record, value) =>
      record.kind === 'signin' && !value!.proving && !value!.upstream,
    async () => {
      throw conflict({ kind: 'signin', key: {} })
    },
  )
  await notThis(setup.browser.request(await toIssuerAnswer(setup)))
  assert.equal(setup.starts, 0)
  // The sign-in ended by another process as its login started.
  intercept(
    setup,
    'write',
    (record, value) =>
      record.kind === 'signin' && value!.upstream !== undefined,
    async () => {
      throw conflict({ kind: 'signin', key: {} })
    },
  )
  const ended = await setup.browser.request(await toIssuerAnswer(setup))
  assert.equal(ended.status, 400)
  assert.match(
    await ended.text(),
    /This is not a sign-in the gateway is waiting for/,
  )
  // The answer taken, and how the login ended kept, after a lost race
  // each; the sign-in removed by another process as it ends.
  for (const lost of [
    (value: Stored) => value!.taken === true,
    (value: Stored) => value!.outcome !== undefined,
  ])
    intercept(
      setup,
      'write',
      (record, value) => record.kind === 'signin' && lost(value),
      async () => {
        throw conflict({ kind: 'signin', key: {} })
      },
    )
  intercept(
    setup,
    'remove',
    (record) => record.kind === 'signin',
    async (real) => {
      await real()
      throw conflict({ kind: 'signin', key: {} })
    },
  )
  const visit = await setup.browser.request(await toServerAnswer(setup))
  assert.equal(visit.status, 200)
  assert.match(await visit.text(), /You are signed in to files/)
})

test('how a login ended, if it can’t be kept, is said in the log; the page says it is taking a while', async (t) => {
  // Long enough that the login's end is seen before the page stops
  // waiting, even on a slow Windows runner.
  const setup = await setUp(t, { limits: { holdFor: 2000 } })
  intercept(
    setup,
    'write',
    (record, value) => record.kind === 'signin' && value!.outcome !== undefined,
    () => Promise.reject(new Error('disk failed')),
  )
  const visit = await setup.browser.request(await toServerAnswer(setup))
  assert.equal(visit.status, 202)
  assert.match(
    setup.lines.join('\n'),
    /Connect page: files: could not keep how a sign-in ended: Error: disk failed/,
  )
})

test('an answer that came twice, taken or not, or after its login failed, or after its sign-in went, is not taken', async (t) => {
  // Long enough that a failed login is seen before the page stops waiting,
  // even on a slow Windows runner.
  const setup = await setUp(t, { limits: { holdFor: 2000 } })
  // Twice: the second finds it answered.
  setup.outcome = () => new Promise(() => {})
  const answer = await toServerAnswer(setup)
  const first = setup.browser.request(answer)
  for (let i = 0; i < 1000 && setup.answers.length === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 5))
  await notThis(setup.browser.request(answer))
  assert.equal((await first).status, 202)
  // Failed before it took it.
  let fail!: (error: Error) => void
  setup.start = async () => ({
    url: `${UPSTREAM}/authorize?state=up-failing`,
    done: new Promise<void>((_, reject) => (fail = reject)),
  })
  intercept(
    setup,
    'write',
    (record, value) => record.kind === 'signin' && value!.answer !== undefined,
    async (real) => {
      const written = await real()
      fail(new Error('gave up'))
      return written
    },
  )
  await notThis(setup.browser.request(await toServerAnswer(setup)))
  // Gone (another process ended it) while the page waited.
  setup.start = async () => ({
    url: `${UPSTREAM}/authorize?state=up-gone`,
    done: new Promise<void>(() => {}),
  })
  intercept(
    setup,
    'write',
    (record, value) => record.kind === 'signin' && value!.answer !== undefined,
    async (real, record) => {
      const written = (await real()) as number
      await storeOf(setup).remove(record, written)
      return written
    },
  )
  const gone = await setup.browser.request(await toServerAnswer(setup))
  assert.equal(gone.status, 202)
  // Twice, before any login took the first: the second finds it answered.
  setup.start = async () => ({
    url: `${UPSTREAM}/authorize?state=up-untaken`,
    done: new Promise<void>(() => {}),
  })
  let written!: () => void
  const kept = new Promise<void>((resolve) => (written = resolve))
  intercept(
    setup,
    'write',
    (record, value) => record.kind === 'signin' && value!.answer !== undefined,
    async (real) => {
      const generation = await real()
      written()
      return generation
    },
  )
  const untaken = await toServerAnswer(setup)
  const waiting = setup.browser.request(untaken)
  await kept
  assert.equal((await setup.browser.request(untaken)).status, 400)
  assert.equal((await waiting).status, 202)
})

test('another tab’s sign-in that joined a login takes no answer once the login took one', async (t) => {
  // Long enough that the login's end is seen before the page stops
  // waiting, even on a slow Windows runner.
  const setup = await setUp(t, { limits: { holdFor: 2000 } })
  const standIn = setup.start
  // One login for both: the second sign-in joins the first's.
  const joined = () => {
    let started: Promise<Started> | undefined
    setup.start = (...args) => (started ??= standIn(...args))
  }
  const other = new Browser(setup.rewrite)
  const tab = (browser: Browser) =>
    toServerAnswer({ ...setup, browser } as Setup)
  joined()
  const first = await tab(setup.browser)
  const second = await tab(other)
  assert.equal(setup.starts, 1)
  // Marking the other as answered fails: it is left to the page, which
  // finds the login ended.
  intercept(
    setup,
    'write',
    (record, value) => record.kind === 'signin' && value!.answered === true,
    () => Promise.reject(new Error('disk failed')),
  )
  assert.equal((await setup.browser.request(first)).status, 200)
  await notThis(other.request(second))
  // Marked, while the login still runs: the other's answer is not taken.
  setup.outcome = () => new Promise(() => {})
  joined()
  const third = await tab(setup.browser)
  const fourth = await tab(other)
  assert.equal(setup.starts, 2)
  assert.equal((await setup.browser.request(third)).status, 202)
  await notThis(other.request(fourth))
  assert.equal(setup.answers.length, 2)
})

test('another tab’s answer that arrives before its login is seen to end is still not taken', async (t) => {
  const setup = await setUp(t, { limits: { holdFor: 2000 } })
  const standIn = setup.start
  let started: Promise<Started> | undefined
  setup.start = (...args) => (started ??= standIn(...args))
  const other = new Browser(setup.rewrite)
  const tab = (browser: Browser) =>
    toServerAnswer({ ...setup, browser } as Setup)
  const first = await tab(setup.browser)
  const second = await tab(other)
  assert.equal(setup.starts, 1)
  // The login's end, on its way to the other's sign-in, is held until the
  // other's page has written its answer.
  let reached!: () => void
  const outcomeHeld = new Promise<void>((resolve) => (reached = resolve))
  let asked!: () => void
  const answerWritten = new Promise<void>((resolve) => (asked = resolve))
  const storage = storeOf(setup) as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >
  const write = storage.write
  let held = false
  storage.write = async function (this: unknown, ...args: unknown[]) {
    const record = args[0] as OAuthRecord
    const value = args[1] as Record<string, unknown> | undefined
    if (record.kind === 'signin' && !value?.taken) {
      if (held && value?.answer !== undefined) asked()
      if (!held && value?.outcome !== undefined) {
        held = true
        reached()
        await answerWritten
      }
    }
    return write.apply(this, args)
  }
  t.after(() => {
    storage.write = write
  })
  // Marking the other as answered fails, and how the login ended reaches
  // the other's sign-in only after its page has taken its answer and
  // started waiting: the slow order a busy machine can give.
  intercept(
    setup,
    'write',
    (record, value) => record.kind === 'signin' && value!.answered === true,
    () => Promise.reject(new Error('disk failed')),
  )
  const firstDone = setup.browser.request(first)
  await outcomeHeld
  await notThis(other.request(second))
  assert.equal((await firstDone).status, 200)
  assert.equal(setup.answers.length, 1)
})

test('a sign-in gone while its login waits for the answer is skipped; the login gives up in time', async (t) => {
  const setup = await setUp(t)
  const given = new AbortController()
  let answered!: Promise<string>
  setup.start = async () => {
    answered = setup.connect.answer('up-skipped', given.signal)
    answered.catch(() => {})
    return {
      url: `${UPSTREAM}/authorize?state=up-skipped`,
      done: answered.then(),
    }
  }
  const proven = await setup.browser.request(await toIssuerAnswer(setup))
  assert.equal(proven.status, 303)
  const [, id] = [...setup.browser.cookies('gw.example')][0][0].split(
    'sg-connect-',
  )
  const store = storeOf(setup)
  const record = { kind: 'signin', key: { signin: id } } as const
  // The login looks for it again, and finds it gone, before it gives up.
  const read = store.read.bind(store)
  let missed!: () => void
  const looked = new Promise<void>((resolve) => (missed = resolve))
  store.read = async (asked) => {
    const stored = await read(asked)
    if (asked.kind === 'signin' && asked.key.signin === id && !stored) missed()
    return stored
  }
  await store.remove(record, (await read(record))!.generation)
  await looked
  given.abort(new Error('timed out'))
  await assert.rejects(promptly(answered), /timed out/)
})

test('stopping while the last page waits for the login: it says the login is taking a while', async (t) => {
  const setup = await setUp(t, { limits: { holdFor: 30_000 } })
  setup.outcome = () => new Promise(() => {})
  const answer = await toServerAnswer(setup)
  const visit = setup.browser.request(answer)
  for (let i = 0; i < 1000 && setup.answers.length === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 5))
  // Once it waits to be woken, stopping wakes it at once.
  const wakers = setup.page['wakers']
  const napping = () =>
    wakers.eventNames().some((topic) => String(topic).startsWith('outcome:'))
  for (let i = 0; i < 2000 && !napping(); i++)
    await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(napping())
  const started = Date.now()
  setup.page.close()
  assert.ok(!napping())
  assert.equal((await visit).status, 202)
  assert.ok(Date.now() - started < 5000)
})

test('the issuer forgetting a registered client, when the store can’t forget it too, still says so', async (t) => {
  const setup = await setUp(t)
  // Registered first.
  await setup.browser.connect((await setup.connect.link(setup.login())).url)
  setup.idp.options.tokenFailures = [
    { status: 401, body: { error: 'invalid_client' } },
  ]
  intercept(
    setup,
    'remove',
    (record) => record.kind === 'client',
    () => Promise.reject(new Error('disk failed')),
  )
  const visit = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(visit.response.status, 502)
  assert.match(visit.body, /Could not confirm who you are with/)
})

// What the page's store is asked, while `during` runs: how many listings,
// and how many records read.
const counted = async (setup: Pick<Setup, 'page'>, during: () => unknown) => {
  const storage = storeOf(setup)
  const { list, read } = storage
  const asked = { lists: 0, reads: 0 }
  storage.list = (...args) => (asked.lists++, list.apply(storage, args))
  storage.read = (...args) => (asked.reads++, read.apply(storage, args))
  try {
    await during()
  } finally {
    storage.list = list
    storage.read = read
  }
  return asked
}

const press = (setup: Setup, url: string, browser = setup.browser) =>
  browser.request(url, { method: 'POST', headers: { origin: BASE } })

test('a request’s lookups never list the store, however full: a user’s are found by their record', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now })
  // Others' links and sign-ins: the store listed once, for the limits.
  for (let i = 0; i < 20; i++) {
    const browser = new Browser(setup.rewrite)
    const link = await setup.connect.link(setup.login(`user-${i}`))
    assert.equal((await press(setup, link.url, browser)).status, 303)
  }
  const alice = setup.login('alice')
  // Whether hers is under way: her record, and nothing else.
  assert.deepEqual(
    await counted(setup, () => setup.connect.underWay(alice.principal.id)),
    { lists: 0, reads: 1 },
  )
  // Her link made, and pressed: by key, the limits as last listed.
  let link!: MadeLink
  const making = await counted(setup, async () => {
    link = await setup.connect.link(alice)
  })
  assert.equal(making.lists, 0)
  assert.ok(making.reads <= 3, `${making.reads} reads`)
  const pressing = await counted(setup, async () => {
    assert.equal((await press(setup, link.url)).status, 303)
  })
  assert.equal(pressing.lists, 0)
  assert.ok(pressing.reads <= 4, `${pressing.reads} reads`)
  // Hers under way, read by its id.
  const under = await counted(setup, async () => {
    assert.equal(await setup.connect.underWay(alice.principal.id), undefined)
  })
  assert.deepEqual(under, { lists: 0, reads: 2 })
  // A minute on, a new link lists the links, and the users' records, once.
  now += 60_000
  const later = await counted(setup, () =>
    setup.connect.link(setup.login('bob')),
  )
  assert.equal(later.lists, 2)
  const next = await counted(setup, () =>
    setup.connect.link(setup.login('carol')),
  )
  assert.equal(next.lists, 0)
})

test('a user’s sign-ins are counted exactly, pressed at once for two servers', async (t) => {
  const setup = await setUp(t, { limits: { flowsPerUser: 1 } })
  const files = await setup.connect.link(setup.login())
  const other = await setup.siteFor('other').link(setup.login())
  const statuses = await Promise.all(
    [files, other].map((link) =>
      press(setup, link.url, new Browser(setup.rewrite)).then(
        (response) => response.status,
      ),
    ),
  )
  assert.deepEqual(statuses.sort(), [303, 429])
})

test('a sign-in that does not start gives its place back', async (t) => {
  const setup = await setUp(t, {
    limits: { flowsPerUser: 1, flows: 1 },
    idp: { metadata: 'none' },
  })
  const places = async (subject = 'alice') =>
    (
      (
        await storeOf(setup).read({
          kind: 'user',
          key: { user: setup.login(subject).principal.id },
        })
      )?.value as { signins: unknown[] }
    ).signins.length
  // The issuer could not be reached.
  const unreached = await press(
    setup,
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(unreached.status, 502)
  assert.equal(await places(), 0)
  setup.idp.options.metadata = 'oidc'
  // The link used by another process first.
  intercept(
    setup,
    'remove',
    (record) => record.kind === 'link',
    async (real) => {
      await real()
      throw conflict({ kind: 'link', key: {} })
    },
  )
  const lost = await press(setup, (await setup.connect.link(setup.login())).url)
  assert.equal(lost.status, 404)
  assert.equal(await places(), 0)
  // Room for no more in all.
  const bob = await setup.connect.link(setup.login('bob'))
  assert.equal(
    (await press(setup, bob.url, new Browser(setup.rewrite))).status,
    303,
  )
  const full = await press(setup, (await setup.connect.link(setup.login())).url)
  assert.equal(full.status, 503)
  assert.equal(await places(), 0)
  assert.equal(await places('bob'), 1)
})

test('a sign-in that ends gives its place back, and a user’s record goes once nothing in it is left', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now, limits: { flowsPerUser: 1 } })
  const user: OAuthRecord = {
    kind: 'user',
    key: { user: setup.login().principal.id },
  }
  const visit = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(visit.response.status, 200)
  // Ended: another can start at once.
  setup.idp.signedIn = 'mallory'
  const answer = await toIssuerAnswer(setup)
  // Her link gone by its time; her sign-in ended, someone else signed in.
  now += LIMITS.linkLife
  assert.equal((await setup.browser.request(answer)).status, 403)
  assert.equal(await storeOf(setup).read(user), undefined)
})

test('users’ records are cleared once all in them expired, when the store is next listed', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now })
  await setup.connect.link(setup.login('alice'))
  now += LIMITS.linkLife + 60_000
  await setup.connect.link(setup.login('bob'))
  const users = await storeOf(setup).list('user')
  assert.deepEqual(
    users.map(({ key }) => key.user),
    [setup.login('bob').principal.id],
  )
})

test('users’ logins left by a process that stopped are cleared a minute after they expired, when sign-ins are next listed', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now })
  const store = storeOf(setup)
  const pending = (principal: string, expiresAt: unknown) =>
    store.write(
      { kind: 'pending', key: { issuer: 'https://as', principal } },
      { method: 'hosted', clientId: 'c', expiresAt },
      0,
    )
  await pending('user:gone', now - 60_000)
  await pending('user:just', now - 59_000)
  await pending('user:odd', 'never')
  // Not a time, however it compares.
  await pending('user:text', '0')
  await pending('local', now - 3600_000)
  await press(setup, (await setup.connect.link(setup.login())).url)
  const left = async () =>
    (await store.list('pending')).map(({ key }) => key.principal).sort()
  assert.deepEqual(await left(), [
    'local',
    'user:just',
    'user:odd',
    'user:text',
  ])
  // Listed again a minute on.
  now += 60_000
  await press(
    setup,
    (await setup.connect.link(setup.login('bob'))).url,
    new Browser(setup.rewrite),
  )
  assert.deepEqual(await left(), ['local', 'user:odd', 'user:text'])
})

test('what is used or ends here is no longer counted, before the store is listed again', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, {
    now: () => now,
    limits: { links: 2, flows: 1 },
  })
  const bob = await setup.connect.link(setup.login('bob'))
  now += 1
  // Hers, the newer, used; then her sign-in ends.
  const visit = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(visit.response.status, 200)
  // Room for one more link without his going, and for another sign-in.
  const carol = await setup.connect.link(setup.login('carol'))
  assert.equal((await setup.browser.request(bob.url)).status, 200)
  assert.equal(
    (await press(setup, carol.url, new Browser(setup.rewrite))).status,
    303,
  )
})

test('what expires before the store is listed again is no longer counted', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, {
    now: () => now,
    limits: { flows: 1, flowLife: 30_000 },
  })
  const alice = await setup.connect.link(setup.login())
  assert.equal((await press(setup, alice.url)).status, 303)
  now += 30_000
  const bob = await setup.connect.link(setup.login('bob'))
  assert.equal(
    (await press(setup, bob.url, new Browser(setup.rewrite))).status,
    303,
  )
})

test('a sign-in ended in a gateway that never counted any gives its place back', async (t) => {
  const setup = await setUp(t, { limits: { flowsPerUser: 1 } })
  const there = await replica(t, setup)
  setup.idp.signedIn = 'mallory'
  const answer = await toIssuerAnswer(setup)
  // Taken at the other, where someone else signed in: ended there.
  const [[name, value]] = [...setup.browser.cookies('gw.example')]
  const ended = await fetch(answer.replace(BASE, there.local), {
    headers: { cookie: `${name}=${value}` },
    redirect: 'manual',
  })
  assert.equal(ended.status, 403)
  assert.equal(
    (await press(setup, (await setup.connect.link(setup.login())).url)).status,
    303,
  )
})

test('another gateway’s sign-ins count toward all from the next listing, a minute on', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now, limits: { flows: 2 } })
  const there = await replica(t, setup)
  assert.equal(
    (await press(setup, (await setup.connect.link(setup.login())).url)).status,
    303,
  )
  const bob = await there.connect.link(setup.login('bob'))
  assert.equal(
    (
      await press(
        setup,
        bob.url,
        balanced(setup, () => there.local),
      )
    ).status,
    303,
  )
  now += 60_000
  const carol = await setup.connect.link(setup.login('carol'))
  assert.equal(
    (await press(setup, carol.url, new Browser(setup.rewrite))).status,
    503,
  )
})

test('a browser with many sign-ins is looked at for its newest few, as many as a user may have', async (t) => {
  const setup = await setUp(t)
  const answer = await toServerAnswer(setup)
  const [[name, value]] = [...setup.browser.cookies('gw.example')]
  const bogus = (n: number) =>
    Array.from(
      { length: n },
      (_, i) => `sg-connect-${String(i).padStart(43, 'x')}=v`,
    )
  const send = (cookies: string[]) =>
    fetch(setup.rewrite(answer), {
      headers: { cookie: cookies.join('; ') },
      redirect: 'manual',
    })
  // Five newer than it: it is not looked up, and they are, only.
  const older = await counted(setup, async () => {
    const response = await send([`${name}=${value}`, ...bogus(5)])
    assert.equal(response.status, 400)
  })
  assert.equal(older.reads, 5)
  // Other cookies are not sign-ins: they take no place among the newest.
  const others = Array.from({ length: 5 }, (_, i) => `unrelated-cookie-${i}=v`)
  // Its value as sent, whatever space is around it.
  const response = await send([`${name}=${value} `, ...others, ...bogus(4)])
  assert.equal(response.status, 200)
})

test('where the gateway’s own client document is: https, and not this machine', () => {
  assert.equal(
    hostedClientUrl('https://gw.example'),
    'https://gw.example/.supergateway/client.json',
  )
  assert.equal(
    hostedClientUrl('https://gw.example:8443/team'),
    'https://gw.example:8443/team/.supergateway/client.json',
  )
  for (const base of [
    'http://gw.example',
    'https://localhost',
    'https://127.0.0.1:8443',
    'https://[::1]',
    'https://app.localhost',
  ])
    assert.equal(hostedClientUrl(base), undefined, base)
})

test('the gateway’s own client document: public, asked of no hook, the one its URL names', async (t) => {
  const page = new ConnectPage({ info: () => {}, error: () => {} })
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
  const { port } = server.address() as AddressInfo
  const ask = (method = 'GET', host = 'gw.example') =>
    new Promise<{
      status: number
      headers: Record<string, unknown>
      body: string
    }>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method,
          path: '/.supergateway/client.json',
          headers: { host },
        },
        (res) => {
          let body = ''
          res.on('data', (chunk) => (body += chunk))
          res.on('end', () =>
            resolve({ status: res.statusCode!, headers: res.headers, body }),
          )
        },
      )
      req.on('error', reject)
      req.end()
    })
  const dir = mkdtempSync(join(tmpdir(), 'connect-page-client-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const hooked: string[] = []
  const site = (server: string, baseUrl: string) =>
    page.site({
      server,
      baseUrl,
      jwt: { issuers: [], algorithms: ['ES256'], clockSkew: 60_000 },
      oauthDir: dir,
      start: async () => assert.fail('no sign-in'),
      // A hook that refuses whatever has no token would refuse the
      // authorization server: it is not asked.
      request: async (req) => {
        hooked.push(req.url!)
        return { status: 401, message: 'no token' }
      },
    })
  // Served nowhere yet; nor at a base no authorization server can reach.
  assert.equal((await ask()).status, 404)
  const local = site('local', 'http://127.0.0.1:8000')
  assert.equal(local.clientMetadataUrl, undefined)
  assert.equal((await ask()).status, 404)
  // One served at https: its own, whatever the host asked for.
  const files = site('files', 'https://gw.example/')
  const url = 'https://gw.example/.supergateway/client.json'
  assert.equal(files.clientMetadataUrl, url)
  assert.equal(
    files.redirectUri,
    'https://gw.example/.supergateway/oauth/callback',
  )
  const got = await ask('GET', 'proxy.internal')
  assert.equal(got.status, 200)
  assert.equal(got.headers['content-type'], 'application/json')
  assert.equal(got.headers['cache-control'], 'public, max-age=3600')
  assert.deepEqual(JSON.parse(got.body), {
    client_id: url,
    client_name: 'supergateway',
    client_uri: 'https://github.com/supercorp-ai/supergateway',
    application_type: 'web',
    redirect_uris: [files.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  })
  const head = await ask('HEAD')
  assert.equal(head.status, 200)
  assert.equal(head.body, '')
  for (const method of ['POST', 'PUT', 'OPTIONS'])
    assert.equal((await ask(method)).status, 405, method)
  // Another server at the same base: still the one document.
  site('notes', 'https://gw.example')
  assert.equal((await ask('GET', 'proxy.internal')).status, 200)
  // At another host too: each host its own; a host it is not, none.
  site('mail', 'https://mail.example')
  assert.equal(
    JSON.parse((await ask('GET', 'mail.example')).body).client_id,
    'https://mail.example/.supergateway/client.json',
  )
  assert.equal(JSON.parse((await ask()).body).client_id, url)
  assert.equal((await ask('GET', 'proxy.internal')).status, 404)
  // Two at one host, under two paths: the host does not say which.
  site('team', 'https://mail.example/team')
  assert.equal((await ask('GET', 'mail.example')).status, 404)
  assert.equal((await ask()).status, 200)
  assert.deepEqual(hooked, [])
})

test('a sign-in left part way holds the user’s place only until it expires', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now, limits: { flowsPerUser: 1 } })
  // Pressed, then left at the issuer.
  await toIssuerAnswer(setup)
  // A link made later, which outlives it: still no place.
  now += LIMITS.linkLife
  const next = await setup.connect.link(setup.login())
  assert.equal(next.fresh, true)
  assert.equal((await press(setup, next.url)).status, 429)
  // Once the sign-in has expired, the place is the user's again.
  now += LIMITS.flowLife - LIMITS.linkLife
  assert.equal((await press(setup, next.url)).status, 303)
})

test('a user forgotten for one server: their record changed as it is now, however often another process changes it; one that cannot be read is left', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'connect-page-forget-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const store = new FileOAuthStorage(dir)
  const record: OAuthRecord = { kind: 'user', key: { user: 'user:a' } }
  const later = Date.now() + 60_000
  await store.write(
    record,
    {
      links: { remote: { id: 'l1', expiresAt: later } },
      signins: [{ id: 's1', server: 'other', expiresAt: later }],
    },
    0,
  )
  // Another process adds a link each time, before this one writes.
  let races = 0
  const racing = (most: number): OAuthStorage =>
    Object.assign(Object.create(store), {
      write: async (one: OAuthRecord, value: unknown, generation: number) => {
        if (one.kind === 'user' && races < most) {
          races++
          const now = (await store.read(record))!
          const theirs = now.value as { links: object }
          await store.write(
            record,
            {
              ...theirs,
              links: {
                ...theirs.links,
                [`third${races}`]: { id: `l${races}`, expiresAt: later },
              },
            },
            now.generation,
          )
        }
        return store.write(one, value, generation)
      },
    })
  await forgetUser(racing(2), 'user:a', 'remote')
  assert.equal(races, 2)
  assert.deepEqual((await store.read(record))!.value, {
    links: {
      third1: { id: 'l1', expiresAt: later },
      third2: { id: 'l2', expiresAt: later },
    },
    signins: [{ id: 's1', server: 'other', expiresAt: later }],
  })
  // Changed every time: given up on, said.
  races = 0
  await assert.rejects(
    forgetUser(racing(Infinity), 'user:a', 'third1'),
    OAuthConflictError,
  )
  assert.equal(races, RACES)
  // A record that cannot be read: left for a logout of one server, gone
  // with one of every server.
  const [file] = readdirSync(dir).filter((one) => one.endsWith('.json'))
  writeFileSync(join(dir, file), '{')
  assert.equal(await forgetUser(store, 'user:a', 'other'), 0)
  assert.ok(readdirSync(dir).includes(file))
  assert.equal(await forgetUser(store, 'user:a'), 0)
  assert.ok(!readdirSync(dir).includes(file))
  assert.equal(await store.read(record), undefined)
})

test('who signed in is matched by the issuer as configured, however the tokens spell it', async (t) => {
  const setup = await setUp(t, {
    issuers: (idp) => ['https://unrelated.example', `${idp.issuer}/`],
  })
  // The id the access-token check made, from the configured spelling; the
  // tokens' own `iss` has none.
  const login = setup.login()
  login.principal.id = userId(`${setup.idp.issuer}/`, 'alice')
  const link = await setup.connect.link(login)
  const visit = await setup.browser.connect(link.url)
  assert.equal(visit.response.status, 200, visit.body)
  assert.match(visit.body, /You are signed in to files/)
})

test('a link whose issuer the server no longer takes proves nobody', async (t) => {
  const setup = await setUp(t, {
    issuers: () => ['https://unrelated.example'],
  })
  const visit = await setup.browser.connect(
    (await setup.connect.link(setup.login())).url,
  )
  assert.equal(visit.response.status, 502)
  assert.match(visit.body, /Could not confirm who you are with/)
  assert.match(
    setup.lines.join('\n'),
    /could not confirm who signed in: http:\/\/127\.0\.0\.1:\d+ is no longer an issuer the server's "jwt" takes/,
  )
  assert.equal(setup.starts, 0)
})

test('forgetting a user: what is not theirs, or gone meanwhile, is not counted; the store failing otherwise is said', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'connect-page-forget-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const store = new FileOAuthStorage(dir)
  const later = Date.now() + 60_000
  const mine = {
    server: 'remote',
    principal: { id: 'user:a' },
    expiresAt: later,
  }
  // A link of theirs, one another process removes as this one would, and
  // one written by something else, naming no one.
  await store.write({ kind: 'link', key: { link: 'l1' } }, mine, 0)
  await store.write({ kind: 'signin', key: { signin: 's1' } }, mine, 0)
  await store.write(
    { kind: 'link', key: { link: 'l2' } },
    { expiresAt: later },
    0,
  )
  const record: OAuthRecord = { kind: 'user', key: { user: 'user:a' } }
  const links = {
    remote: { id: 'l1', expiresAt: later },
    other: { id: 'l3', expiresAt: later },
  }
  await store.write(record, { links, signins: [] }, 0)
  const meanwhile: OAuthStorage = Object.assign(Object.create(store), {
    discard: async (one: OAuthRecord) => {
      if (one.kind === 'signin') {
        await store.discard(one)
        return store.discard(one)
      }
      return store.discard(one)
    },
  })
  assert.equal(await forgetUser(meanwhile, 'user:a', 'remote'), 1)
  assert.deepEqual((await store.read(record))!.value, {
    links: { other: links.other },
    signins: [],
  })
  assert.ok(await store.read({ kind: 'link', key: { link: 'l2' } }))
  // A record with no sign-ins (another writer's): none are made up.
  const sparse: OAuthRecord = { kind: 'user', key: { user: 'user:b' } }
  await store.write(sparse, { links }, 0)
  assert.equal(await forgetUser(store, 'user:b', 'remote'), 0)
  assert.deepEqual((await store.read(sparse))!.value, {
    links: { other: links.other },
    signins: [],
  })
  // The store failing to read or write the user's record: said, as it is.
  const failing = (method: 'read' | 'write'): OAuthStorage =>
    Object.assign(Object.create(store), {
      [method]: async (one: OAuthRecord, ...rest: unknown[]) => {
        if (one.kind === 'user') throw new Error(`no ${method}`)
        return (store[method] as Function).call(store, one, ...rest)
      },
    })
  await assert.rejects(
    forgetUser(failing('read'), 'user:a', 'other'),
    /no read/,
  )
  await assert.rejects(
    forgetUser(failing('write'), 'user:a', 'third'),
    /no write/,
  )
})

test('servers kept in one directory share its store, and its limits; another directory is its own', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now, limits: { links: 2 } })
  const site = (server: string, oauthDir: string, baseUrl = BASE) =>
    setup.page.site({
      server,
      baseUrl,
      jwt: {
        issuers: [setup.idp.issuer],
        algorithms: ['ES256'],
        clockSkew: 60_000,
      },
      oauthDir,
      start: setup.start,
    })
  const notes = site('notes', setup.dir)
  // Two links in all, whichever server's: the oldest of three goes.
  const first = await setup.connect.link(setup.login('a'))
  now += 1
  const second = await notes.link(setup.login('b'))
  now += 1
  await setup.connect.link(setup.login('c'))
  assert.equal((await setup.browser.request(first.url)).status, 404)
  assert.equal((await setup.browser.request(second.url)).status, 200)
  // Another directory: kept there, and found there.
  const elsewhere = mkdtempSync(join(tmpdir(), 'connect-page-elsewhere-'))
  t.after(() => {
    try {
      rmSync(elsewhere, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  const mail = await site('mail', elsewhere).link(setup.login('d'))
  assert.ok(readdirSync(elsewhere).some((name) => name.startsWith('link-')))
  assert.equal((await setup.browser.request(mail.url)).status, 200)
  // A baseUrl's last slashes, however many, are not the page's.
  assert.equal(
    site('slashes', setup.dir, `${BASE}//`).redirectUri,
    `${BASE}/.supergateway/oauth/callback`,
  )
})

test('the cookie’s path is the page’s as a browser resolves it', async (t) => {
  const setup = await setUp(t)
  // At an http baseUrl (an https one's cookies are for the whole origin)
  // whose last segment is a dot: the page is at /team//.
  const odd = setup.page.site({
    server: 'odd',
    baseUrl: `${setup.local}/team//.`,
    jwt: { issuers: [setup.idp.issuer], algorithms: ['ES256'], clockSkew: 0 },
    oauthDir: setup.dir,
    start: setup.start,
  })
  const link = await odd.link(setup.login())
  const at = new URL(link.url).pathname
  assert.ok(at.startsWith('/team//.supergateway/login/'), at)
  // Served at the gateway's own path: a proxy took /team/ off.
  const browser = new Browser((url) =>
    url.startsWith(setup.local)
      ? setup.local + new URL(url).pathname.replace(/^\/team\/+/, '/')
      : url,
  )
  const posted = await browser.request(link.url, {
    method: 'POST',
    headers: { origin: setup.local },
  })
  assert.equal(posted.status, 303)
  assert.match(
    browser.setCookies[0],
    /^sg-connect-[\w-]{43}=[\w-]{43}; Path=\/team\/\/\.supergateway; /,
  )
})

test('a link this process kept is let go of once it expires', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now })
  const key = (subject: string) => `files\0${setup.login(subject).principal.id}`
  await setup.connect.link(setup.login('alice'))
  assert.deepEqual([...setup.page['live'].keys()], [key('alice')])
  now += LIMITS.linkLife
  await setup.connect.link(setup.login('bob'))
  assert.deepEqual([...setup.page['live'].keys()], [key('bob')])
})

test('stopping lets go of the links and logins this process kept', async (t) => {
  const setup = await setUp(t)
  setup.outcome = () => new Promise(() => {})
  await toServerAnswer(setup)
  assert.equal(setup.page['live'].size, 1)
  assert.equal(setup.page['relays'].size, 1)
  setup.page.close()
  assert.equal(setup.page['live'].size, 0)
  assert.equal(setup.page['relays'].size, 0)
})

test('a user’s sign-in is under way until its login stops waiting, else until the sign-in expires', async (t) => {
  let now = Date.now()
  const setup = await setUp(t, { now: () => now })
  const alice = setup.login().principal.id
  const standIn = setup.start
  // A login that says when it stops waiting.
  setup.start = async (...args) => ({
    ...(await standIn(...args)),
    expiresAt: now + 30_000,
  })
  const until = now + 30_000
  assert.equal(
    (await setup.browser.request(await toIssuerAnswer(setup))).status,
    303,
  )
  assert.equal(await setup.connect.underWay(alice), until)
  now = until
  assert.equal(await setup.connect.underWay(alice), undefined)
  // One that does not: the sign-in's own time.
  setup.start = standIn
  assert.equal(
    (await setup.browser.request(await toIssuerAnswer(setup))).status,
    303,
  )
  assert.equal(await setup.connect.underWay(alice), now + LIMITS.flowLife)
})

test('a sign-in that ends gives back its own place, not the user’s others', async (t) => {
  const setup = await setUp(t)
  const user: OAuthRecord = {
    kind: 'user',
    key: { user: setup.login().principal.id },
  }
  const placed = async () =>
    (
      (await storeOf(setup).read(user))!.value as {
        signins: Array<{ id: string }>
      }
    ).signins.map(({ id }) => id)
  const first = await toIssuerAnswer(setup)
  // The second signed in at the issuer as someone else: it ends.
  setup.idp.signedIn = 'mallory'
  const second = await toIssuerAnswer(setup)
  assert.equal((await placed()).length, 2)
  assert.equal((await setup.browser.request(second)).status, 403)
  assert.deepEqual(await placed(), [new URL(first).searchParams.get('state')])
})

test('the page and the login wake each other as soon as either writes', async (t) => {
  const setup = await setUp(t)
  const wakers = setup.page['wakers']
  const emitted: string[] = []
  const emit = wakers.emit.bind(wakers)
  wakers.emit = (topic: string | symbol, ...args: unknown[]) => {
    emitted.push(String(topic))
    return emit(topic, ...args)
  }
  let finish: (() => void) | undefined
  setup.outcome = () => new Promise<void>((resolve) => (finish = resolve))
  const back = await toServerAnswer(setup)
  const [flow] = [...setup.browser.cookies('gw.example').keys()]
  const waiting = `outcome:${flow.slice('__Host-sg-connect-'.length)}`
  const visit = setup.browser.request(back)
  // The login took the answer; the page waits to be woken by how it ends.
  const ready = () => finish !== undefined && wakers.listenerCount(waiting) > 0
  for (let i = 0; i < 2000 && !ready(); i++)
    await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(ready())
  // The login, waiting on its state, was woken by the answer.
  assert.ok(emitted.includes('answer:up-1'), emitted.join())
  finish!()
  assert.equal((await visit).status, 200)
  assert.ok(emitted.includes(waiting), emitted.join())
})

test('what can’t be a link’s or sign-in’s id is never looked for in the store', async (t) => {
  const setup = await setUp(t)
  const id = 'a'.repeat(43)
  // Too long, or with more before it: no id, however much of one it holds.
  const notIds = [`${id}a`, `!${id}`]
  const asked = await counted(setup, async () => {
    for (const state of notIds)
      await notThis(
        fetch(
          `${setup.local}/.supergateway/oidc/callback?state=${encodeURIComponent(state)}&code=c`,
        ),
      )
    await notThis(
      fetch(`${setup.local}/.supergateway/oauth/callback?state=s&code=c`, {
        headers: {
          cookie: notIds.map((one) => `sg-connect-${one}=v`).join('; '),
        },
      }),
    )
  })
  assert.deepEqual(asked, { lists: 0, reads: 0 })
})

test('a link is made under the store’s lock for its user and server; one this process keeps is told again without it', async (t) => {
  const here = await setUp(t)
  const there = await replica(t, here)
  const storage = storeOf(here)
  const locked: OAuthRecord[] = []
  const lock = storage.lock.bind(storage)
  storage.lock = (record, fn, options) => {
    locked.push(record)
    return lock(record, fn, options)
  }
  const lockOf = (subject: string): OAuthRecord => ({
    kind: 'link',
    key: { server: 'files', principal: here.login(subject).principal.id },
  })
  // The lock every gateway on the store takes, whatever its version.
  const made = await here.connect.link(here.login())
  assert.deepEqual(locked, [lockOf('alice')])
  assert.deepEqual(await here.connect.link(here.login()), {
    ...made,
    fresh: false,
  })
  assert.equal(locked.length, 1)
  // Another gateway's, found under the lock once, then kept here too.
  const theirs = await there.connect.link(here.login('bob'))
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await here.connect.link(here.login('bob')), {
      ...theirs,
      fresh: false,
    })
  assert.deepEqual(locked, [lockOf('alice'), lockOf('bob')])
})

test('a login that ends lets go of where its answer was looked for', async (t) => {
  const setup = await setUp(t)
  const visit = await setup.browser.request(await toServerAnswer(setup))
  assert.equal(visit.status, 200)
  assert.equal(setup.page['relays'].size, 0)
})

test('a login the gateway’s stopping ends is kept as failed, for a page another gateway shows', async (t) => {
  const setup = await setUp(t)
  const proven = await setup.browser.request(await toIssuerAnswer(setup))
  assert.equal(proven.status, 303)
  const [name] = [...setup.browser.cookies('gw.example').keys()]
  const flow = name.slice('__Host-sg-connect-'.length)
  const kept = once(setup.page['wakers'], `outcome:${flow}`)
  setup.page.close()
  await promptly(kept)
  const record = await storeOf(setup).read({
    kind: 'signin',
    key: { signin: flow },
  })
  assert.equal((record!.value as { outcome?: string }).outcome, 'failed')
})

test('the store failing as the login takes its answer fails the login, which took none', async (t) => {
  const setup = await setUp(t)
  const back = await toServerAnswer(setup)
  intercept(
    setup,
    'write',
    (record, value) => record.kind === 'signin' && value!.taken === true,
    () => Promise.reject(new Error('disk failed')),
  )
  // Not taken, so not told it connected; never taken on a later look.
  await notThis(setup.browser.request(back))
  assert.deepEqual(setup.answers, [])
})

test('a login that ends after its sign-in went keeps nothing, and says nothing', async (t) => {
  const setup = await setUp(t)
  let finish!: () => void
  setup.start = async () => ({
    url: `${UPSTREAM}/authorize?state=up-gone`,
    done: new Promise<void>((resolve) => (finish = resolve)),
  })
  const proven = await setup.browser.request(await toIssuerAnswer(setup))
  assert.equal(proven.status, 303)
  const [name] = [...setup.browser.cookies('gw.example').keys()]
  const record: OAuthRecord = {
    kind: 'signin',
    key: { signin: name.slice('__Host-sg-connect-'.length) },
  }
  const store = storeOf(setup)
  await store.remove(record, (await store.read(record))!.generation)
  // How it ended, as the page would keep it.
  const page = setup.page as unknown as Record<
    string,
    (...args: unknown[]) => Promise<void>
  >
  const update = page.update
  const kept: Promise<void>[] = []
  page.update = (...args) => {
    const one = update.apply(page, args)
    kept.push(one)
    return one
  }
  finish()
  // Asked as soon as the login ends, before anything else runs.
  await new Promise(setImmediate)
  assert.equal(kept.length, 1)
  await kept[0].catch(() => {})
  assert.equal(await store.read(record), undefined)
  assert.deepEqual(setup.lines, [])
})

test('a wait lets go of what it listened to each time it ends', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = new ConnectPage({ info: () => {}, error: () => {} })
  t.after(() => page.close())
  const given = new AbortController()
  const answer = (
    page as unknown as {
      answer(state: string, signal: AbortSignal): Promise<string>
    }
  ).answer('s', given.signal)
  answer.catch(() => {})
  const listening = () => [
    getEventListeners(given.signal, 'abort').length,
    getEventListeners(page['stopping'].signal, 'abort').length,
    page['wakers'].listenerCount('answer:s'),
  ]
  // Each nap, ended by the clock or by a write, then the next.
  for (const end of [
    () => t.mock.timers.tick(250),
    () => t.mock.timers.tick(250),
    () => page['wake']('answer:s'),
  ]) {
    await new Promise(setImmediate)
    assert.deepEqual(listening(), [1, 1, 1])
    end()
  }
  await new Promise(setImmediate)
  assert.deepEqual(listening(), [1, 1, 1])
  given.abort(new Error('given up'))
  await assert.rejects(answer, /given up/)
  assert.deepEqual(listening(), [0, 0, 0])
})

test('a page’s style is the one its policy lets in', async (t) => {
  const setup = await setUp(t)
  const response = await fetch(`${setup.local}/.supergateway/nothing`)
  assert.equal(response.status, 404)
  const style = /<style>(.*?)<\/style>/.exec(await response.text())![1]
  assert.match(style, /^body\{.+\}button\{.+\}$/)
  assert.equal(
    headersOf(response)['content-security-policy'].match(
      /style-src 'sha256-([\w+/=]+)'/,
    )![1],
    createHash('sha256').update(style).digest('base64'),
  )
})
