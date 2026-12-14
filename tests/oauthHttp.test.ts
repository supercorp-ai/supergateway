import { readFileSync } from 'node:fs'
import { getEventListeners } from 'node:events'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  getJson,
  isLoopback,
  OAuthHttpError,
  oauthUrl,
  postForm,
  postJson,
  proxyIgnored,
} from '../src/lib/oauthHttp.js'

// The rules every request OAuth makes on its own follows: where it may go,
// how long it may take, how much it may read, and what it makes of the
// answer.

const serve = async (
  t: TestContext,
  handle: (req: IncomingMessage, res: ServerResponse, body: string) => void,
) => {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    handle(req, res, Buffer.concat(chunks).toString())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test('only this machine counts as loopback, however it is spelled', () => {
  for (const host of [
    'localhost',
    'LOCALHOST',
    'localhost.',
    '127.0.0.1',
    '127.1.2.3',
    '[::1]',
    '::1',
  ])
    assert.equal(isLoopback(host), true, host)
  for (const host of [
    '0.0.0.0',
    '[::]',
    '[::ffff:127.0.0.1]',
    '128.0.0.1',
    'localhost.example.com',
    'example.com',
    '10.0.0.1',
  ])
    assert.equal(isLoopback(host), false, host)
})

test('OAuth goes over https, or http to this machine, and to plain URLs only', () => {
  assert.equal(
    oauthUrl('https://as.example/x', 'issuer').href,
    'https://as.example/x',
  )
  assert.equal(oauthUrl('http://127.0.0.1:9/t', 'issuer').port, '9')
  assert.equal(oauthUrl('http://[::1]/t', 'issuer').hostname, '[::1]')
  const refused: Array<[string, RegExp]> = [
    ['not a url', /The token_endpoint is not a URL: not a url/],
    ['http://as.example/token', /must use https \(http only on this machine\)/],
    ['ftp://as.example/', /must use https/],
    // Only http is let through for this machine, not any other scheme.
    ['ftp://localhost/', /must use https/],
    ['ws://127.0.0.1:9/', /must use https/],
    ['javascript:alert(1)', /must use https/],
    [
      'https://user:pw@as.example/',
      /must not carry a user name: https:\/\/as.example$/,
    ],
    ['https://as.example/#x', /must not have a fragment/],
    ['https://:pw@as.example/', /must not carry a user name/],
  ]
  for (const [url, message] of refused)
    assert.throws(() => oauthUrl(url, 'token_endpoint'), {
      name: 'OAuthHttpError',
      message,
    })
})

test('JSON answers are read, and only JSON or forms count as a body', async (t) => {
  const origin = await serve(t, (req, res) => {
    const answers: Record<string, [string, string]> = {
      '/json': ['application/json; charset=utf-8', '{"a":1}'],
      // Space is allowed before a parameter's `;` (RFC 9110 §8.3.1).
      '/spaced': ['application/json ; charset=utf-8', '{"a":2}'],
      '/plus': ['application/jwk-set+json', '{"keys":[]}'],
      '/form': [
        'application/x-www-form-urlencoded',
        'access_token=x&scope=a%20b',
      ],
      '/html': ['text/html', '<html>Sign in</html>'],
      '/array': ['application/json', '[1,2]'],
      '/broken': ['application/json', '{"a'],
      '/null': ['application/json', 'null'],
      '/none': ['', 'x'],
    }
    // No body at all: a form with nothing in it.
    if (req.url === '/no-content') {
      res.writeHead(204, {
        'content-type': 'application/x-www-form-urlencoded',
      })
      res.end()
      return
    }
    const [type, body] = answers[req.url!]
    res.writeHead(200, type ? { 'content-type': type } : {})
    res.end(body)
  })
  const body = async (path: string) =>
    (await getJson(new URL(path, origin), 'metadata')).body
  assert.deepEqual(await body('/json'), { a: 1 })
  assert.deepEqual(await body('/spaced'), { a: 2 })
  assert.deepEqual(await body('/plus'), { keys: [] })
  assert.deepEqual(await body('/form'), { access_token: 'x', scope: 'a b' })
  assert.deepEqual(await body('/no-content'), {})
  for (const path of ['/html', '/array', '/broken', '/null', '/none'])
    assert.equal(await body(path), undefined, path)
})

test('requests ask for JSON, and carry only what OAuth gives them', async (t) => {
  const seen: Array<{ headers: IncomingMessage['headers']; body: string }> = []
  const origin = await serve(t, (req, res, body) => {
    seen.push({ headers: req.headers, body })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const url = new URL('/token', origin)
  await postForm(url, 'token endpoint', new URLSearchParams({ a: 'b c' }), {
    authorization: 'Basic eDp5',
  })
  await postJson(url, 'registration endpoint', { redirect_uris: ['x'] })
  await postForm(url, 'token endpoint', new URLSearchParams({ a: '1' }))
  const answer = await getJson(url, 'metadata')
  assert.equal(answer.status, 200)
  assert.equal(answer.url.href, url.href)
  assert.equal(seen[0].body, 'a=b+c')
  assert.equal(
    seen[0].headers['content-type'],
    'application/x-www-form-urlencoded',
  )
  assert.equal(seen[0].headers.authorization, 'Basic eDp5')
  assert.equal(seen[1].body, '{"redirect_uris":["x"]}')
  assert.equal(seen[1].headers['content-type'], 'application/json')
  assert.equal(seen[3].headers.authorization, undefined)
  const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
  for (const { headers } of seen) {
    assert.equal(headers.accept, 'application/json')
    // Named, so firewalls that turn away Node's own let it through.
    assert.equal(headers['user-agent'], `supergateway/${version}`)
    assert.equal(headers.cookie, undefined)
  }
})

test('redirects are followed within one site only, and not for ever', async (t) => {
  const elsewhere = await serve(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"stolen":true}')
  })
  let hops = 0
  const origin = await serve(t, (req, res) => {
    if (req.url === '/moved') {
      res.writeHead(301, { location: '/here' })
      return res.end()
    }
    if (req.url === '/away') {
      res.writeHead(302, { location: `${elsewhere}/x` })
      return res.end()
    }
    if (req.url === '/loop') {
      hops++
      res.writeHead(307, { location: '/loop' })
      return res.end()
    }
    if (req.url === '/no-location') {
      res.writeHead(302)
      return res.end()
    }
    if (req.url === '/not-modified') {
      res.writeHead(304, { location: '/here' })
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"here":true}')
  })
  const moved = await getJson(new URL('/moved', origin), 'metadata')
  assert.deepEqual(moved.body, { here: true })
  assert.equal(moved.url.pathname, '/here')
  await assert.rejects(getJson(new URL('/away', origin), 'metadata'), {
    name: 'OAuthRedirectError',
    message: `The metadata at ${origin} redirected to another site (${elsewhere}); OAuth follows redirects only within one site`,
  })
  await assert.rejects(getJson(new URL('/loop', origin), 'metadata'), {
    message: `The metadata at ${origin}/loop redirected too many times`,
  })
  assert.equal(hops, 6)
  // A 3xx with nowhere to go, or one that is no redirect, is just an answer.
  assert.equal(
    (await getJson(new URL('/not-modified', origin), 'metadata')).status,
    304,
  )
  assert.equal(
    (await getJson(new URL('/no-location', origin), 'metadata')).status,
    302,
  )
})

test('an answer too big is refused without reading the rest', async (t) => {
  let written = 0
  const origin = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url === '/small') return res.end('{"a":1}')
    const chunk = Buffer.alloc(64 * 1024, 32)
    const more = () => {
      while (written < 100 * 1024 * 1024) {
        written += chunk.length
        if (!res.write(chunk)) return res.once('drain', more)
      }
      res.end()
    }
    res.on('close', () => (written = Infinity))
    more()
  })
  await assert.rejects(
    getJson(new URL('/big', origin), 'resource metadata', { maxBytes: 1000 }),
    {
      name: 'OAuthHttpError',
      message: `The resource metadata at ${origin}/big answered with more than 1000 bytes`,
    },
  )
  assert.deepEqual(
    (await getJson(new URL('/small', origin), 'x', { maxBytes: 7 })).body,
    { a: 1 },
  )
})

test('an answer too slow, headers or body, is given up on in time', async (t) => {
  const origin = await serve(t, (req, res) => {
    if (req.url === '/trickle') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{')
      return
    }
    // Never answers at all.
  })
  for (const path of ['/silent', '/trickle']) {
    const started = Date.now()
    await assert.rejects(
      getJson(new URL(path, origin), 'token endpoint', { timeout: 200 }),
      (error: OAuthHttpError) => {
        assert.equal(error.name, 'OAuthHttpError')
        assert.equal(
          error.message,
          `The token endpoint at ${origin} did not answer within 200 ms`,
        )
        // Worth trying again later, and why it failed kept.
        assert.equal(error.unreachable, true)
        assert.ok(error.cause instanceof Error, String(error.cause))
        return true
      },
      path,
    )
    assert.ok(Date.now() - started < 5000, path)
  }
})

test('a request the caller stops is stopped, and says so', async (t) => {
  const origin = await serve(t, () => {})
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error('stopping')), 50)
  await assert.rejects(
    getJson(new URL('/x', origin), 'metadata', { signal: controller.signal }),
    {
      name: 'OAuthHttpError',
      message: /^Could not reach the metadata at .*: /,
    },
  )
  // Already stopped before it began: stopped at once, not at the deadline.
  const stopped = AbortSignal.abort(new Error('stopped'))
  const began = Date.now()
  await assert.rejects(
    getJson(new URL('/x', origin), 'metadata', { signal: stopped }),
    { name: 'OAuthHttpError', message: /^Could not reach the metadata/ },
  )
  assert.ok(Date.now() - began < 5000)
})

test('a server that cannot be reached, or whose certificate is not trusted, is named with what to do', async (t) => {
  const cause = (code: string) =>
    Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(code), { code }),
    })
  let next: Error = cause('ECONNREFUSED')
  t.mock.method(globalThis, 'fetch', async () => {
    throw next
  })
  const url = new URL('https://as.example/token')
  await assert.rejects(getJson(url, 'token endpoint'), {
    message:
      'Could not reach the token endpoint at https://as.example: fetch failed',
  })
  for (const code of [
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  ]) {
    next = cause(code)
    await assert.rejects(getJson(url, 'token endpoint'), (error: Error) => {
      assert.match(error.message, new RegExp(`does not trust \\(${code}\\)`))
      assert.match(error.message, /NODE_EXTRA_CA_CERTS/)
      assert.match(error.message, /NODE_USE_SYSTEM_CA=1/)
      assert.equal(error.cause, next)
      return true
    })
  }
  next = new TypeError('fetch failed')
  await assert.rejects(
    getJson(url, 'token endpoint'),
    /^OAuthHttpError: Could not reach/,
  )
})

test('a proxy fetch will not use is noticed, so it can be named once', () => {
  assert.equal(proxyIgnored({}, []), undefined)
  assert.equal(
    proxyIgnored({ HTTPS_PROXY: 'http://p:3128' }, []),
    'HTTPS_PROXY',
  )
  assert.equal(
    proxyIgnored({ https_proxy: 'http://p:3128' }, []),
    'https_proxy',
  )
  assert.equal(
    proxyIgnored({ HTTPS_PROXY: 'http://p', NODE_USE_ENV_PROXY: '1' }, []),
    undefined,
  )
  assert.equal(
    proxyIgnored({ HTTPS_PROXY: 'http://p' }, ['--use-env-proxy']),
    undefined,
  )
  // With nothing said, this process's own.
  assert.equal(typeof (proxyIgnored() ?? ''), 'string')
})

test('a request that fails while a proxy is set that fetch passes by says so', async (t) => {
  const saved = { ...process.env }
  t.after(() => {
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'NODE_USE_ENV_PROXY'])
      if (saved[name] === undefined) delete process.env[name]
      else process.env[name] = saved[name]
  })
  delete process.env.https_proxy
  delete process.env.NODE_USE_ENV_PROXY
  process.env.HTTPS_PROXY = 'http://proxy.example:3128'
  // AbortSignal.timeout does not keep the process alive, and nothing else
  // here does while the request waits for it.
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  const hint =
    '. HTTPS_PROXY is set, but Node uses it only with NODE_USE_ENV_PROXY=1 (Node 22.21+ or 24+)'
  t.mock.method(globalThis, 'fetch', async (_: unknown, init: RequestInit) => {
    if (String(_).endsWith('/slow'))
      return new Promise((_resolve, reject) =>
        init.signal!.addEventListener('abort', () =>
          reject(init.signal!.reason),
        ),
      )
    throw new TypeError('fetch failed')
  })
  await assert.rejects(
    getJson(new URL('https://as.example/token'), 'token endpoint'),
    {
      message: `Could not reach the token endpoint at https://as.example: fetch failed${hint}`,
    },
  )
  await assert.rejects(
    getJson(new URL('https://as.example/slow'), 'token endpoint', {
      timeout: 50,
    }),
    {
      message: `The token endpoint at https://as.example did not answer within 50 ms${hint}`,
    },
  )
  // Told to use it: nothing to say.
  process.env.NODE_USE_ENV_PROXY = '1'
  await assert.rejects(
    getJson(new URL('https://as.example/token'), 'token endpoint'),
    {
      message:
        'Could not reach the token endpoint at https://as.example: fetch failed',
    },
  )
})

test('a URL a remote server names may not point at this machine; one a local server names, or one configured, may', () => {
  const remote = new URL('https://mcp.example/mcp')
  const local = new URL('http://localhost:3000/mcp')
  for (const url of [
    'http://localhost:8080/token',
    'https://127.0.0.1/token',
    'https://[::1]/token',
  ]) {
    assert.throws(() => oauthUrl(url, 'token_endpoint', remote), {
      name: 'OAuthHttpError',
      message: `The token_endpoint points at this machine, and https://mcp.example is not on it: ${new URL(url).href}`,
    })
    assert.equal(oauthUrl(url, 'token_endpoint', local).href, new URL(url).href)
    assert.equal(oauthUrl(url, 'token_endpoint').href, new URL(url).href)
  }
  assert.equal(
    oauthUrl('https://as.example/token', 'token_endpoint', remote).href,
    'https://as.example/token',
  )
  // IPv4 in IPv6 is the whole address, not one that only ends like it.
  assert.throws(
    () => oauthUrl('https://[::ffff:7f00:1]/token', 'token_endpoint', remote),
    /points at this machine/,
  )
  assert.equal(
    oauthUrl('https://[1:0:0:0:0:ffff:7f00:1]/token', 'token_endpoint', remote)
      .href,
    'https://[1::ffff:7f00:1]/token',
  )
  // Its last group may take all four digits (127.0.1.0), and the address
  // ends there: one with a group after it is another address.
  assert.throws(
    () =>
      oauthUrl('https://[::ffff:127.0.1.0]/token', 'token_endpoint', remote),
    /points at this machine/,
  )
  assert.equal(
    oauthUrl('https://[::ffff:7f00:1:2]/token', 'token_endpoint', remote).href,
    'https://[::ffff:7f00:1:2]/token',
  )
  // A name that starts like a loopback address is a name.
  for (const url of ['https://127.as.example/token', 'https://0.as.example/']) {
    assert.equal(oauthUrl(url, 'token_endpoint', remote).href, url)
  }
})

test('a POST is followed only where it stays a POST; other redirects are its answer', async (t) => {
  const origin = await serve(t, (req, res, body) => {
    if (req.url === '/see-other') {
      res.writeHead(303, { location: '/here' })
      return res.end()
    }
    if (req.url === '/temporary') {
      res.writeHead(307, { location: '/here' })
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ method: req.method, body }))
  })
  const form = new URLSearchParams({ a: '1' })
  const kept = await postForm(
    new URL('/temporary', origin),
    'token endpoint',
    form,
  )
  assert.deepEqual(kept.body, { method: 'POST', body: 'a=1' })
  const other = await postForm(
    new URL('/see-other', origin),
    'token endpoint',
    form,
  )
  assert.equal(other.status, 303)
  assert.equal(other.body, undefined)
  // A GET follows them all.
  assert.deepEqual(
    (await getJson(new URL('/see-other', origin), 'metadata')).body,
    { method: 'GET', body: '' },
  )
})

test('a caller’s signal is let go once a request is done', async (t) => {
  const origin = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const controller = new AbortController()
  for (let request = 0; request < 3; request++)
    await getJson(new URL('/x', origin), 'metadata', {
      signal: controller.signal,
    })
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
})

test('headers for the MCP server’s own origin go there only, and never as Authorization', async (t) => {
  const seen: IncomingMessage['headers'][] = []
  const origin = await serve(t, (req, res) => {
    seen.push(req.headers)
    if (req.url === '/hop') {
      res.writeHead(302, { location: '/end' })
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const other = await serve(t, (req, res) => {
    seen.push(req.headers)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const originHeaders = {
    origin,
    headers: { 'CF-Access-Client-Id': 'id', Authorization: 'Bearer no' },
  }
  await getJson(new URL(`${origin}/hop`), 'resource metadata', {
    originHeaders,
  })
  await getJson(new URL(`${other}/meta`), 'authorization server metadata', {
    originHeaders,
  })
  assert.equal(seen.length, 3)
  for (const headers of seen.slice(0, 2)) {
    assert.equal(headers['cf-access-client-id'], 'id')
    assert.equal(headers.authorization, undefined)
  }
  assert.equal(seen[2]['cf-access-client-id'], undefined)
  // The request's own headers win: they are OAuth's.
  await postForm(
    new URL(`${origin}/token`),
    'token endpoint',
    new URLSearchParams(),
    { 'CF-Access-Client-Id': 'mine' },
    { originHeaders },
  )
  assert.equal(seen[3]['cf-access-client-id'], 'mine')
})
