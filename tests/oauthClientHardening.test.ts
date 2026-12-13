import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { loadConfig, type Config } from '../src/config/configFile.js'
import type { OAuthSettings } from '../src/config/oauthSettings.js'
import { mergeOAuth, readOAuth } from '../src/config/oauthSettings.js'
import { clientFor } from '../src/lib/oauthClient.js'
import { discover, type AuthServer } from '../src/lib/oauthDiscovery.js'
import type { GrantValue } from '../src/lib/oauthGrant.js'
import { oauthUrl, printable } from '../src/lib/oauthHttp.js'
import { login, type LoginContext } from '../src/lib/oauthLogin.js'
import {
  defaultOAuthDir,
  FileOAuthStorage,
  othersWrite,
  type OAuthRecord,
} from '../src/lib/oauthStorage.js'
import { requestTokens, startDeviceLogin } from '../src/lib/oauthTokens.js'
import { UpstreamAuth } from '../src/lib/upstreamAuth.js'
import type { Fetch } from '../src/lib/upstreamFetch.js'
import { signInName } from '../src/lib/urlCredentials.js'
import { EXIT, runOAuthCommand } from '../src/loginCommand.js'
import { startGuardedMcp } from './helpers/guarded-mcp-server.js'
import { startOAuthServer, type OAuthServer } from './helpers/oauth-server.js'

// Signing in to a remote server sends what the authorization servers it
// names should get, and shows what they say safely: a client secret only
// to the server meant, nothing at this machine on a remote server's word,
// no key from the server's URL on the terminal, and no control characters
// from an authorization server's text.

const directory = (t: TestContext, prefix = 'oauth-hardening-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {}
  })
  return dir
}

// Where the authorization server sends the browser back to, after the user
// signs in, changed as a test says, and going there.
const browse = async (url: string, change?: (back: URL) => void) => {
  const res = await fetch(url, { redirect: 'manual' })
  await res.text()
  const back = new URL(res.headers.get('location')!)
  change?.(back)
  await (await fetch(back)).text()
}

const ESC = /[\u0000-\u001f\u007f-\u009f‮]/

test('control characters and invisible formatting in what an authorization server wrote are shown as spaces', () => {
  assert.equal(
    printable('a\u001b[2Jb\u0085c‮d e\u0000f\u007fg\u009bh­i'),
    'a [2Jb c d e f g h i',
  )
  assert.equal(
    printable('https://as.example/tenant ü'),
    'https://as.example/tenant ü',
  )
})

test('a config file that gives a client secret or key names where it goes: issuer or tokenUrl, else its login fails (the file still loads)', () => {
  const problems = (oauth: object, top?: object) => {
    const loaded = loadConfig(
      'servers.json',
      JSON.stringify({
        ...(top && { oauth: top }),
        mcpServers: {
          remote: {
            url: 'https://r.example/mcp',
            type: 'streamableHttp',
            oauth,
          },
        },
      }),
      {},
    )
    assert.ok('config' in loaded, JSON.stringify(loaded))
    return (loaded.config as Config).entries[0].oauth!.problems
  }
  const unpinned = [
    'A client secret or private key needs issuer or tokenUrl, so it goes only to the server meant',
  ]
  const secret = { clientId: 'gw', clientSecret: 's' }
  assert.deepEqual(problems(secret), unpinned)
  assert.deepEqual(
    problems({ clientId: 'gw', clientSecretFile: '/run/s' }),
    unpinned,
  )
  assert.deepEqual(
    problems({ clientId: 'gw', clientPrivateKey: 'a key' }),
    unpinned,
  )
  assert.deepEqual(
    problems({ clientId: 'gw', clientPrivateKeyFile: '/run/k' }),
    unpinned,
  )
  assert.deepEqual(problems({ ...secret, issuer: 'https://as.example' }), [])
  // The top level's issuer counts: the entry's sign-in is the two as one.
  assert.deepEqual(problems(secret, { issuer: 'https://as.example' }), [])
  assert.deepEqual(
    problems({ ...secret, tokenUrl: 'https://as.example/token' }),
    [],
  )
  assert.deepEqual(problems({ clientId: 'gw' }), [])
  // A client that is its own account says so in its own words, once.
  assert.deepEqual(problems({ ...secret, grant: 'client_credentials' }), [
    '"grant": "client_credentials" needs issuer or tokenUrl, so its credentials go only to the server meant',
  ])
  // The command line can name no issuer: its login checks the server
  // against the one signed in to before instead.
  const cli = readOAuth(secret, ['oauth'], [])
  assert.deepEqual(mergeOAuth(undefined, cli, ['oauth'])!.problems, [])
})

// A gateway signing in to the resource `as` guards with `settings` (as the
// command line gives them: no issuer), keeping its logins in `storage`.
const gateway = (
  as: OAuthServer,
  settings: OAuthSettings,
  storage: FileOAuthStorage,
  opened: string[] = [],
) =>
  new UpstreamAuth({
    url: new URL(as.resource),
    headers: {},
    logger: { info: () => {}, error: () => {} },
    oauth: {
      settings,
      problems: [],
      server: 'http://mcp.example/mcp?…',
    },
    storage,
    openBrowser: async (url) => {
      opened.push(url)
      void browse(url).catch(() => {})
      return true
    },
  })

test('a client secret from the command line goes only to the authorization server signed in to before, if there was one', async (t) => {
  const as = await startOAuthServer({
    clients: { gw: 's3cret', pub: '' },
    registration: true,
  })
  t.after(() => as.close())
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const key = pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
  const send: Fetch = async () =>
    new Response('no', {
      status: 401,
      headers: {
        'www-authenticate': `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp"`,
      },
    })
  const how = { method: 'browser' as const, onPrompt: () => {}, send }
  const at = (issuer: string, more: Record<string, string> = {}) =>
    ({
      kind: 'grant',
      key: { principal: 'local', issuer, resource: as.resource, ...more },
    }) as OAuthRecord
  const grant: GrantValue = {
    clientId: 'gw',
    tokenType: 'Bearer',
    accessToken: 'old',
    issuedAt: Date.now(),
  }
  const old = 'https://old.example'
  // A store holding these grants, and how a login with `settings` goes.
  const tried = async (settings: OAuthSettings, kept: OAuthRecord[]) => {
    const storage = new FileOAuthStorage(join(directory(t), 'oauth'))
    for (const one of kept) await storage.write(one, grant, 0)
    const tokens = as.grants.authorization_code ?? 0
    const opened: string[] = []
    const auth = gateway(as, settings, storage, opened)
    const outcome = await auth.loginNow(how).then(
      () => 'signed in',
      (error: Error) => error,
    )
    if (outcome instanceof Error) {
      // Nothing was sent: no browser, no token request.
      assert.deepEqual(opened, [])
      assert.equal(as.grants.authorization_code ?? 0, tokens)
    }
    return { outcome, storage, auth }
  }
  const secret = { clientId: 'gw', clientSecret: 's3cret' }
  // A first sign-in trusts the server the resource names.
  assert.equal((await tried(secret, [])).outcome, 'signed in')
  // Signed in at another before: not sent, and the fix said.
  const moved = await tried(secret, [at(old)])
  assert.ok(moved.outcome instanceof Error)
  assert.equal(moved.outcome.name, 'OAuthLoginError')
  assert.equal((moved.outcome as { failure?: string }).failure, 'mismatch')
  assert.equal(
    moved.outcome.message,
    `Not using the client secret with ${as.issuer}: http://mcp.example/mcp?… was signed in to at ${old} before, and names ${as.issuer} now. If ${as.issuer} is right, set "issuer": "${as.issuer}" in a config file, or run supergateway oauth logout and sign in again`,
  )
  // A gateway's request is refused the same way, until it is mended.
  await assert.rejects(
    moved.auth.wrap(send)(as.resource),
    /Not using the client secret with/,
  )
  // Logging out removes the login at the old server (it is not asked
  // anything); then signing in works.
  assert.equal((await moved.auth.logout({ send })).removed, 1)
  assert.deepEqual(await moved.storage.list('grant'), [])
  await moved.auth.loginNow(how)
  assert.deepEqual(
    (await moved.storage.list('grant')).map((one) => one.key.issuer),
    [as.issuer],
  )
  // Signed in at this one before too: it was trusted then.
  assert.equal(
    (await tried(secret, [at(old), at(as.issuer)])).outcome,
    'signed in',
  )
  // A private key is held back the same way.
  const keyed = await tried(
    { clientId: 'gw', clientPrivateKey: key as string },
    [at(old)],
  )
  assert.match(
    String(keyed.outcome),
    /Not using the private key with http:\/\/127\.0\.0\.1:\d+: /,
  )
  // Not held back: nothing secret is sent, or the server is named.
  for (const settings of [
    // A secret with no client id is not sent (the client registers).
    { clientSecret: 's3cret' },
    { clientId: 'pub' },
    { ...secret, issuer: as.issuer },
    {
      ...secret,
      tokenUrl: `${as.issuer}/token`,
      authorizationUrl: `${as.issuer}/authorize`,
    },
  ])
    assert.equal(
      (await tried(settings, [at(old)])).outcome,
      'signed in',
      JSON.stringify(settings),
    )
  // A client that is its own account's grant names its server: not this.
  assert.equal(
    (await tried(secret, [at(old, { clientId: 'svc' })])).outcome,
    'signed in',
  )
})

test('logging out removes the logins kept for the server at an authorization server it named before, unrevoked, and revokes the current one', async (t) => {
  const as = await startOAuthServer({ clients: { gw: '' } })
  t.after(() => as.close())
  const storage = new FileOAuthStorage(join(directory(t), 'oauth'))
  const send: Fetch = async () =>
    new Response('no', {
      status: 401,
      headers: {
        'www-authenticate': `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp"`,
      },
    })
  const auth = gateway(as, { clientId: 'gw' }, storage)
  await auth.loginNow({ method: 'browser', onPrompt: () => {}, send })
  const old: OAuthRecord = {
    kind: 'grant',
    key: {
      principal: 'local',
      issuer: 'https://old.example',
      resource: as.resource,
    },
  }
  await storage.write(old, { clientId: 'gw', tokenType: 'Bearer' }, 0)
  const out = await auth.logout({ send })
  assert.deepEqual(out, { removed: 2, warnings: [] })
  assert.deepEqual(await storage.list('grant'), [])
  // The current one's tokens went back to the server that issued them.
  assert.ok(as.revocations.length > 0)
})

test('a URL a remote server names may not point at this machine however it is spelled; one a local server names may', () => {
  const remote = new URL('https://mcp.example/mcp')
  for (const url of [
    'https://127.0.0.1/',
    'https://localhost./',
    'https://0.0.0.0/',
    'https://0/',
    'https://[::]/',
    'https://[0:0:0:0:0:0:0:0]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:7f00:1]/',
    'https://[::ffff:0.0.0.0]/',
    'https://kc.localhost/',
    'https://kc.LOCALHOST./',
  ])
    assert.throws(() => oauthUrl(url, 'issuer', remote), {
      name: 'OAuthHttpError',
      message: `The issuer points at this machine, and https://mcp.example is not on it: ${new URL(url).href}`,
    })
  // Elsewhere is fine, IPv4 in IPv6 too; so are names only like localhost.
  for (const url of [
    'https://as.example/',
    'https://[::ffff:10.0.0.1]/',
    'https://[2001:db8::1]/',
    'https://10.0.0.1/',
    'https://localhost.example/',
    'https://notlocalhost/',
  ])
    assert.equal(oauthUrl(url, 'issuer', remote).href, new URL(url).href)
  // A local Keycloak for a local server, however either is spelled.
  for (const from of [
    'http://127.0.0.1:3000/mcp',
    'https://mcp.localhost/mcp',
    'https://[::ffff:7f00:1]/mcp',
    'https://0.0.0.0/mcp',
    'https://[::]/mcp',
  ])
    assert.equal(
      oauthUrl('https://kc.localhost/realms/a', 'issuer', new URL(from))
        .hostname,
      'kc.localhost',
    )
  // One configured may point anywhere.
  assert.equal(oauthUrl('https://[::]/token', 'tokenUrl').hostname, '[::]')
  // Plain http stays for loopback alone.
  assert.throws(
    () => oauthUrl('http://0.0.0.0/token', 'tokenUrl'),
    /must use https \(http only on this machine\)/,
  )
})

test("a sign-in names a server given by its URL without the URL's query, which can hold a key; what is sent keeps it", async (t) => {
  assert.equal(
    signInName(new URL('https://me:pw@mcp.example/mcp?k=1&x=2#top')),
    'https://redacted:redacted@mcp.example/mcp?…',
  )
  assert.equal(
    signInName(new URL('https://mcp.example/mcp#top')),
    'https://mcp.example/mcp#top',
  )
  let mcpOrigin = ''
  const as = await startOAuthServer({
    clients: { gw: '' },
    prmChange: (prm) => ({ ...prm, resource: `${mcpOrigin}/mcp?k=hidden` }),
  })
  t.after(() => as.close())
  const mcp = await startGuardedMcp(
    (token) => token !== undefined && as.valid.has(token),
    () =>
      `Bearer resource_metadata="${as.origin}/.well-known/oauth-protected-resource/mcp"`,
  )
  t.after(() => mcp.close())
  mcpOrigin = mcp.origin
  const tokens = join(directory(t), 'tokens')
  let said = ''
  const code = await runOAuthCommand(
    [
      'login',
      `${mcp.origin}/mcp?k=hidden`,
      '--oauthDir',
      tokens,
      '--oauthClientId',
      'gw',
    ],
    {
      env: {},
      stdin: Object.assign(new PassThrough(), { isTTY: false }),
      stderr: { write: (text: string) => (said += text) },
      readFile: (path) => readFileSync(path, 'utf8'),
      openBrowser: async (url) => {
        void browse(url).catch(() => {})
        return true
      },
    },
  )
  assert.equal(code, EXIT.done, said)
  assert.match(
    said,
    new RegExp(
      `^Sign in to ${as.issuer} for ${mcp.origin}/mcp\\?…: open http\\S+\nLogged in to ${mcp.origin}/mcp\\?… at `,
    ),
  )
  // The resource named in the sign-in keeps its query.
  const authorize = as.requests.find((one) => one.path === '/authorize')!
  assert.equal(
    new URLSearchParams(authorize.query).get('resource'),
    `${mcp.origin}/mcp?k=hidden`,
  )
})

test('what an authorization server writes reaches the terminal without control characters: issuers, errors, their descriptions and iss', async (t) => {
  const clean = (error: unknown) => {
    const message = (error as Error).message
    assert.doesNotMatch(message, ESC, JSON.stringify(message))
    return true
  }
  // An issuer the resource names.
  const listing = await startOAuthServer({
    prmChange: (prm) => ({
      ...prm,
      authorization_servers: [`${listing.issuer}/\u001b[2J\u009b31m`],
    }),
  })
  t.after(() => listing.close())
  await assert.rejects(discover(new URL(listing.resource)), (error) => {
    clean(error)
    assert.match((error as Error).message, /\/ \[2J 31m: no metadata found/)
    return true
  })
  // Metadata naming another issuer, with control characters.
  const naming = await startOAuthServer({
    metadataChange: (metadata) => ({
      ...metadata,
      issuer: `${naming.issuer}\u001b]0;owned\u0007`,
    }),
  })
  t.after(() => naming.close())
  await assert.rejects(discover(new URL(naming.resource)), (error) => {
    clean(error)
    assert.match(
      (error as Error).message,
      /is for the issuer \S+ \]0;owned , not/,
    )
    return true
  })
  // Metadata whose issuer is taken from itself is not taken with them.
  await assert.rejects(
    discover(new URL(naming.resource), {
      authServerMetadataUrl: `${naming.issuer}/.well-known/oauth-authorization-server`,
    }),
    (error) => clean(error) && /is for the issuer/.test(String(error)),
  )
  // A token endpoint's error, its description, and a token type.
  const tokens = await startOAuthServer({
    clients: { gw: '' },
    tokenFailures: [
      {
        status: 400,
        body: {
          error: 'invalid_request\u001b[2J',
          error_description: 'bad\u009b31m‮gnirts',
        },
      },
      { status: 200, body: { access_token: 'a', token_type: 'MAC\u001b[2J' } },
    ],
  })
  t.after(() => tokens.close())
  const { authServer } = await discover(new URL(tokens.resource))
  const ask = () =>
    requestTokens(
      authServer,
      { clientId: 'gw' },
      { grant_type: 'client_credentials' },
    )
  await assert.rejects(ask(), (error) => {
    clean(error)
    assert.match(String(error), /\(invalid_request \[2J: bad 31m gnirts\)/)
    return true
  })
  await assert.rejects(
    ask(),
    (error) => clean(error) && /a MAC \[2J token/.test(String(error)),
  )
  // A registration refused, or made with a method it can't name.
  for (const body of [
    { error: 'invalid\u001b[2J' },
    { client_id: 'c', token_endpoint_auth_method: 'mtls\u001b[2J' },
  ]) {
    const registering = await startOAuthServer({
      registration: true,
      registrationChange: () => ({
        status: 'error' in body ? 400 : 201,
        body,
      }),
    })
    t.after(() => registering.close())
    const found = await discover(new URL(registering.resource))
    await assert.rejects(
      clientFor(
        found.authServer,
        { registration: 'dcr' },
        {
          redirectUri: 'http://localhost/callback',
          grantTypes: ['authorization_code'],
        },
        new FileOAuthStorage(join(directory(t), 'oauth')),
      ),
      (error) => clean(error) && /\[2J/.test(String(error)),
    )
  }
  // What comes back with the browser: an error and its description, and
  // an `iss` that names another server.
  const signing = await startOAuthServer({ clients: { gw: '' }, iss: true })
  t.after(() => signing.close())
  const signedIn = await discover(new URL(signing.resource))
  const context = (change: (back: URL) => void): LoginContext => ({
    storage: new FileOAuthStorage(join(directory(t), 'oauth'), {
      lock: { poll: 5 },
    }),
    record: {
      kind: 'grant',
      key: {
        principal: 'local',
        issuer: signing.issuer,
        resource: signing.resource,
      },
    },
    server: signedIn.authServer,
    clientSettings: { clientId: 'gw' },
    method: 'browser',
    resource: signing.resource,
    onPrompt: () => {},
    openBrowser: async (url) => {
      void browse(url, change).catch(() => {})
      return true
    },
  })
  await assert.rejects(
    login(
      context((back) => {
        back.searchParams.delete('code')
        back.searchParams.set('error', 'server_broke\u001b[2J')
        back.searchParams.set('error_description', 'see\u0085here')
      }),
    ),
    (error) =>
      clean(error) && /\(server_broke \[2J: see here\)/.test(String(error)),
  )
  await assert.rejects(
    login(
      context((back) =>
        back.searchParams.set('iss', 'https://evil.example/\u001b[2J'),
      ),
    ),
    (error) =>
      clean(error) &&
      /came back from https:\/\/evil\.example\/ \[2J, not/.test(String(error)),
  )
})

test('a device code with control characters of any kind is not shown', async (t) => {
  const device = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        device_code: 'd',
        user_code: 'ABCD\u0085EFGH',
        verification_uri: 'http://127.0.0.1/activate',
      }),
    )
  })
  await new Promise<void>((resolve) => device.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => device.close(resolve)))
  const origin = `http://127.0.0.1:${(device.address() as AddressInfo).port}`
  const server: AuthServer = {
    issuer: origin,
    tokenEndpoint: new URL(`${origin}/token`),
    deviceAuthorizationEndpoint: new URL(`${origin}/device`),
    codeChallengeMethods: [],
    sendsIssuer: false,
    acceptsClientUrl: false,
    guessed: false,
  }
  await assert.rejects(startDeviceLogin(server, { clientId: 'gw' }, {}), {
    message: `The device login answer from ${origin} has a user_code with control characters`,
  })
})

test('on Windows, a token directory others can write to is refused, the default one or another; its access list is read once', async (t) => {
  // As on Windows: no user ids, so the access list is read.
  const real = process.getuid
  process.getuid = undefined
  t.after(() => {
    process.getuid = real
  })
  const me = 'S-1-5-21-1-2-3-1001'
  // As %APPDATA%'s: this user, SYSTEM and Administrators, inherited;
  // Users may read, and a creator owner's rule reaches only what is inside.
  const own = [
    me,
    'Allow 2032127 S-1-5-18',
    'Allow 2032127 S-1-5-32-544',
    `Allow 2032127 ${me}`,
    'Allow 268435456 S-1-3-0',
    'Allow 1179817 S-1-5-32-545',
    'Deny 278 S-1-1-0',
    '',
  ].join('\r\n')
  // A folder made at a drive's root: every signed-in user may change it.
  const open = `${own}Allow 1245631 S-1-5-11\r\n`
  let answer: string | Error = own
  const asked: string[][] = []
  t.mock.method(childProcess, 'execFile', ((
    command: string,
    args: string[],
    _options: unknown,
    done: (error: Error | null, stdout: string) => void,
  ) => {
    asked.push([command, ...args])
    if (answer instanceof Error) done(answer, '')
    else done(null, answer)
  }) as never)
  const base = directory(t, "o'auth’-")
  const record: OAuthRecord = {
    kind: 'grant',
    key: { principal: 'local', issuer: 'i', resource: 'r' },
  }
  const write = (dir: string) => new FileOAuthStorage(dir).write(record, {}, 0)
  const refused = (dir: string) => ({
    name: 'OAuthStorageError',
    message: `Others can write to ${dir}; tokens are not kept there (only you, SYSTEM and Administrators may have write access to it)`,
  })
  const defaultDir = defaultOAuthDir(
    { APPDATA: join(base, 'Roaming') },
    'win32',
  )
  const custom = join(base, 'custom')
  // The same rule for both, with the same outcome.
  answer = open
  await assert.rejects(write(defaultDir), refused(defaultDir))
  await assert.rejects(write(custom), refused(custom))
  // Asked of PowerShell, the path quoted in the script it is sent.
  const [command, ...args] = asked[0]
  assert.equal(command, 'powershell.exe')
  assert.deepEqual(args.slice(0, 3), [
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
  ])
  const script = Buffer.from(args[3], 'base64').toString('utf16le')
  assert.ok(
    script.includes(
      `-LiteralPath '${defaultDir.replace(/'/g, "''").replace(/’/g, '’’')}'`,
    ),
    script,
  )
  // Mended: taken, and not asked again while this process runs.
  answer = own
  assert.equal(await write(defaultDir), 1)
  assert.equal(await write(custom), 1)
  const count = asked.length
  answer = open
  await new FileOAuthStorage(custom).write(record, {}, 1)
  assert.equal(asked.length, count)
  // A list that can't be read is let be, as before.
  answer = new Error('powershell.exe is not allowed here')
  assert.equal(await write(join(base, 'unread')), 1)
  answer = 'Get-Acl : Access is denied.'
  assert.equal(await write(join(base, 'unparsed')), 1)
})

test('who may write to a directory, from its access list', () => {
  const me = 'S-1-5-21-9-9-9-500'
  const list = (...rules: string[]) => [me, ...rules].join('\n')
  assert.equal(othersWrite(list()), false)
  assert.equal(othersWrite(list(`Allow 2032127 ${me}`)), false)
  assert.equal(othersWrite(list('Allow 2032127 S-1-5-18')), false)
  assert.equal(othersWrite(list('Allow 2032127 S-1-3-4')), false)
  assert.equal(othersWrite(list('Deny 2032127 S-1-1-0')), false)
  // Read and execute, as numbers and generically.
  assert.equal(othersWrite(list('Allow 1179817 S-1-1-0')), false)
  assert.equal(othersWrite(list('Allow -1610612736 S-1-1-0')), false)
  // Adding a file, deleting one, taking it over, or generic write.
  for (const rights of [2, 4, 64, 65536, 262144, 524288, 268435456, 1073741824])
    assert.equal(
      othersWrite(list(`Allow ${rights} S-1-1-0`)),
      true,
      String(rights),
    )
  assert.equal(othersWrite('Allow 2 S-1-1-0'), false)
  assert.equal(othersWrite(''), false)
})
