import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import * as http from 'node:http'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import {
  CallbackPortError,
  listenForCallback,
  type Callback,
} from '../src/lib/oauthCallback.js'

// The listener the browser comes back to after signing in: on this
// machine only, for this login's state only, once, giving nothing away.

const listen = async (
  t: TestContext,
  redirect: string,
  host?: string,
  // Short, so a page nobody tells is answered at once.
  holdFor = 10,
) => {
  const callback = await listenForCallback({
    redirectUri: new URL(redirect),
    state: 'the-state',
    host,
    holdFor,
  })
  t.after(() => callback.close())
  return callback
}

const at = (callback: Callback, query: string, host = '127.0.0.1') => {
  const url = new URL(callback.redirectUri)
  url.hostname = host
  url.search = query
  return url
}

// Whether this machine can listen on ::1.
const ipv6 = await new Promise<boolean>((resolve) => {
  const server = createServer()
  server.once('error', () => resolve(false))
  server.listen(0, '::1', () => server.close(() => resolve(true)))
})

test('the default redirect is listened on at one free port, on 127.0.0.1 and ::1, and takes this login’s answer once', async (t) => {
  const callback = await listen(
    t,
    'http://localhost:0/callback',
    undefined,
    60_000,
  )
  const port = Number(new URL(callback.redirectUri).port)
  assert.ok(port > 0)
  assert.equal(callback.redirectUri, `http://localhost:${port}/callback`)
  const answered = fetch(at(callback, '?code=c1&state=the-state&iss=x'))
  const { params } = await callback.answer
  // The page waits until the code is exchanged, and only then says so.
  let shown = false
  void answered.then(() => (shown = true))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(shown, false)
  await callback.signedIn()
  const res = await answered
  assert.equal(res.status, 200)
  assert.match(await res.text(), /Signed in\. You can close this tab\./)
  for (const [name, value] of [
    ['content-type', 'text/html; charset=utf-8'],
    ['cache-control', 'no-store'],
    ['referrer-policy', 'no-referrer'],
    ['x-content-type-options', 'nosniff'],
    ['content-security-policy', "default-src 'none'"],
    ['connection', 'close'],
  ])
    assert.equal(res.headers.get(name), value)
  assert.equal(params.get('code'), 'c1')
  assert.equal(params.get('iss'), 'x')
  // Used once: the same answer again is turned away.
  const again = await fetch(at(callback, '?code=c1&state=the-state'))
  assert.equal(again.status, 400)
  await again.text()
  if (ipv6) {
    const v6 = await fetch(at(callback, '?state=other', '[::1]'))
    assert.equal(v6.status, 400)
    await v6.text()
  }
})

test('an answer for another login, another path or another method is turned away, and the login still waits', async (t) => {
  const callback = await listen(
    t,
    'http://localhost:0/callback',
    undefined,
    60_000,
  )
  let settled = false
  void callback.answer.then(() => (settled = true))
  const another =
    /<p>This is not the sign-in supergateway is waiting for\. Start it again from the terminal\.<\/p>/
  const turned = [
    ['?code=c&state=<script>alert(1)</script>', 'GET', 400, another],
    ['?code=c', 'GET', 400, another],
    ['?code=c&state=the-state', 'POST', 405, /<p>Not allowed\.<\/p>/],
  ] as const
  for (const [query, method, status, says] of turned) {
    const res = await fetch(at(callback, query), { method })
    assert.equal(res.status, status)
    const body = await res.text()
    assert.doesNotMatch(body, /script|alert|code=/)
    assert.match(body, says)
  }
  const elsewhere = at(callback, '?code=c&state=the-state')
  elsewhere.pathname = '/favicon.ico'
  const missing = await fetch(elsewhere)
  assert.equal(missing.status, 404)
  assert.match(await missing.text(), /<p>Not found\.<\/p>/)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(settled, false)
  const answered = fetch(at(callback, '?code=c2&state=the-state'))
  assert.equal((await callback.answer).params.get('code'), 'c2')
  // Stopped before the code was exchanged: no sign-in, and the page says so.
  await callback.close()
  const res = await answered
  assert.equal(res.status, 200)
  assert.match(await res.text(), /did not complete/)
})

test('a page held too long says to look at the terminal, and is told nothing more', async (t) => {
  const callback = await listen(t, 'http://localhost:0/callback', undefined, 30)
  const res = await fetch(at(callback, '?code=c&state=the-state'))
  assert.match(
    await res.text(),
    /taking a while\. Return to the terminal to see whether it completed\./,
  )
  await callback.answer
  // Settled already: these tell the page nothing.
  await callback.signedIn()
  await callback.close()
})

test('a refusal, or an answer without a code, is passed on with a page that does not claim success', async (t) => {
  for (const query of [
    '?error=access_denied&error_description=<b>no</b>&state=the-state',
    // An error is no sign-in, even with a code beside it.
    '?error=access_denied&code=c&state=the-state',
    '?state=the-state',
    '?code=&state=the-state',
  ]) {
    const callback = await listen(t, 'http://localhost:0/callback')
    // Said at once: there is nothing to wait for.
    const res = await fetch(at(callback, query))
    assert.equal(res.status, 200)
    const body = await res.text()
    assert.match(body, /did not complete/)
    await callback.signedIn()
    assert.doesNotMatch(body, /<b>|no<\/b>/)
    const { params } = await callback.answer
    assert.equal(params.get('state'), 'the-state')
  }
})

test('a configured port is used as given, and one in use is refused with what to do', async (t) => {
  const taken = createServer()
  await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => taken.close(resolve)))
  const port = (taken.address() as AddressInfo).port
  await assert.rejects(
    listenForCallback({
      redirectUri: new URL(`http://localhost:${port}/callback`),
      state: 's',
    }),
    (error: Error) =>
      error instanceof CallbackPortError &&
      error.message.includes(`Port ${port} is in use`) &&
      error.message.includes('callbackPort'),
  )
  taken.close()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const callback = await listen(t, `http://localhost:${port}/callback`)
  assert.equal(callback.redirectUri, `http://localhost:${port}/callback`)
})

test('a redirect to one address, or a host to listen on, is listened on there alone', async (t) => {
  const v4 = await listen(t, 'http://127.0.0.1:0/back')
  assert.match(v4.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/back$/)
  const res = await fetch(at(v4, '?code=c&state=the-state'))
  assert.equal(res.status, 200)
  await res.text()
  // Only localhost is listened for on both addresses.
  if (ipv6) await assert.rejects(fetch(at(v4, '?state=x', '[::1]')))
  const any = await listen(t, 'http://localhost:0/callback', '127.0.0.1')
  assert.match(any.redirectUri, /^http:\/\/localhost:\d+\/callback$/)
  if (ipv6) {
    // Only 127.0.0.1 was asked for.
    await assert.rejects(fetch(at(any, '?state=x', '[::1]')))
    const v6 = await listen(t, 'http://[::1]:0/callback')
    assert.match(v6.redirectUri, /^http:\/\/\[::1\]:\d+\/callback$/)
    // ::1 alone, not every address.
    await assert.rejects(fetch(at(v6, '?state=x')))
    const answer = await fetch(at(v6, '?code=c&state=the-state', '[::1]'))
    assert.equal(answer.status, 200)
    await answer.text()
  }
})

test('only an http redirect can be listened on', async () => {
  await assert.rejects(
    listenForCallback({
      redirectUri: new URL('https://localhost:0/callback'),
      state: 's',
    }).then(async (listening) => {
      // Listened on after all: stopped, so the failure is the only one.
      await listening.close()
      return listening
    }),
    (error: Error) =>
      error instanceof CallbackPortError &&
      error.name === 'CallbackPortError' &&
      error.message ===
        'Only an http redirect URI on this machine can be listened on: https://localhost:0/callback',
  )
})

test('closing stops listening, and may be done more than once', async (t) => {
  const callback = await listen(t, 'http://localhost:0/callback')
  const first = callback.close()
  assert.equal(callback.close(), first)
  await first
  await assert.rejects(fetch(at(callback, '?state=the-state')))
})

test('closing does not wait on a browser that is still sending its request', async (t) => {
  const callback = await listen(t, 'http://localhost:0/callback')
  const socket = connect(
    Number(new URL(callback.redirectUri).port),
    '127.0.0.1',
  )
  t.after(() => socket.destroy())
  // Its connection is cut, as closing should.
  socket.on('error', () => {})
  // Half a request: the connection is busy, not idle.
  await new Promise((resolve) => socket.once('connect', resolve))
  await new Promise((resolve) =>
    socket.write('GET /callback?state=x HTTP/1.1\r\nHost: x\r\n', resolve),
  )
  const closed = new Promise((resolve) => socket.once('close', resolve))
  let late: NodeJS.Timeout | undefined
  const outcome = await Promise.race([
    callback.close().then(() => closed),
    new Promise((resolve) => (late = setTimeout(resolve, 10_000, 'late'))),
  ])
  clearTimeout(late)
  assert.notEqual(outcome, 'late')
})

// node:http whose servers fail to listen as `refuse` says, for each try.
const failing = async (
  t: TestContext,
  name: string,
  refuse: (host: string, port: number, attempt: number) => string | undefined,
) => {
  const attempts = new Map<string, number>()
  const listened: Array<{ host: string; exclusive?: boolean }> = []
  const servers: Server[] = []
  t.mock.module('node:http', {
    namedExports: {
      ...http,
      createServer: (...args: Parameters<typeof http.createServer>) => {
        const server: Server = http.createServer(...args)
        servers.push(server)
        const listen = server.listen.bind(server) as (...a: unknown[]) => Server
        server.listen = ((
          options: { port: number; host: string; exclusive?: boolean },
          ready,
        ) => {
          listened.push(options)
          const count = (attempts.get(options.host) ?? 0) + 1
          attempts.set(options.host, count)
          const code = refuse(options.host, options.port, count)
          if (code === undefined) return listen(options, ready)
          process.nextTick(() =>
            server.emit(
              'error',
              Object.assign(new Error(`listen ${code}`), { code }),
            ),
          )
          return server
        }) as Server['listen']
        return server
      },
    },
  })
  const loaded = (await import(
    `../src/lib/oauthCallback.js?${name}`
  )) as typeof import('../src/lib/oauthCallback.js')
  return { ...loaded, attempts, listened, servers }
}

for (const code of ['EADDRNOTAVAIL', 'EAFNOSUPPORT'])
  test(`a machine without IPv6 (${code}) is listened on at 127.0.0.1 alone`, async (t) => {
    const { listenForCallback, attempts } = await failing(
      t,
      `no-ipv6-${code}`,
      (host) => (host === '::1' ? code : undefined),
    )
    const callback = await listenForCallback({
      redirectUri: new URL('http://localhost:0/callback'),
      state: 'the-state',
      holdFor: 10,
    })
    t.after(() => callback.close())
    assert.equal(attempts.get('::1'), 1)
    const res = await fetch(at(callback, '?code=c&state=the-state'))
    assert.equal(res.status, 200)
    await res.text()
  })

test('a free port taken on ::1 is given up for another, a few times; a configured one is not', async (t) => {
  const { listenForCallback, CallbackPortError, attempts, listened, servers } =
    await failing(t, 'v6-taken', (host, _port, attempt) =>
      host === '::1' && attempt < 3 ? 'EADDRINUSE' : undefined,
    )
  const callback = await listenForCallback({
    redirectUri: new URL('http://localhost:0/callback'),
    state: 'the-state',
    holdFor: 10,
  })
  t.after(() => callback.close())
  assert.equal(attempts.get('127.0.0.1'), 3)
  // Never shared with a cluster's other workers.
  assert.ok(listened.every((one) => one.exclusive === true))
  // A server listening keeps no listener from its listening: a later error
  // is not swallowed.
  const listening = servers.filter((one) => one.listening)
  assert.equal(listening.length, 2)
  for (const one of listening) assert.equal(one.listenerCount('error'), 0)
  const res = await fetch(at(callback, '?code=c&state=the-state'))
  assert.equal(res.status, 200)
  await res.text()
  // A configured port taken on ::1 is not this login's to use.
  attempts.clear()
  await assert.rejects(
    listenForCallback({
      redirectUri: new URL('http://localhost:39999/callback'),
      state: 's',
    }),
    (error: Error) =>
      error instanceof CallbackPortError &&
      /Port 39999 is in use/.test(error.message),
  )
})

test('a free port is looked for five times at most, and another failure is reported as it is', async (t) => {
  const { listenForCallback, CallbackPortError, attempts } = await failing(
    t,
    'v6-always-taken',
    (host) =>
      host === '::1'
        ? 'EADDRINUSE'
        : host === '10.9.9.9'
          ? 'EACCES'
          : undefined,
  )
  await assert.rejects(
    listenForCallback({
      redirectUri: new URL('http://localhost:0/callback'),
      state: 's',
    }),
    (error: Error) =>
      error instanceof CallbackPortError &&
      error.message ===
        'No port was free on every address of localhost after 5 tries; set callbackPort',
  )
  assert.equal(attempts.get('::1'), 5)
  await assert.rejects(
    listenForCallback({
      redirectUri: new URL('http://localhost:0/callback'),
      state: 's',
      host: '10.9.9.9',
    }),
    (error: Error) =>
      error instanceof CallbackPortError &&
      /^Could not listen for the sign-in at http:\/\/localhost:0: listen EACCES$/.test(
        error.message,
      ) &&
      (error.cause as NodeJS.ErrnoException).code === 'EACCES',
  )
  // Not looked for again: only a port taken is.
  assert.equal(attempts.get('10.9.9.9'), 1)
})

test('a redirect without a port is listened on at http’s own, 80', async (t) => {
  const ports: number[] = []
  const { listenForCallback, CallbackPortError } = await failing(
    t,
    'port-80',
    (_host, port) => {
      ports.push(port)
      return 'EACCES'
    },
  )
  await assert.rejects(
    listenForCallback({
      redirectUri: new URL('http://localhost/callback'),
      state: 's',
    }),
    CallbackPortError,
  )
  assert.deepEqual(ports, [80])
})
