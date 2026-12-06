import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import express from 'express'
import { gatewayTimeout, unusedPort } from './helpers/gateway-process.js'

// A request the gateway never answers fails the test instead of hanging it.
const options = { timeout: gatewayTimeout(10000) }

// Several servers on one port, in process: which server a request reaches,
// what the gateway answers itself, and what its shutdown stops.

const mounted = (path: string, name: string) => {
  const app = express()
  app.get(`${path === '/' ? '' : path}/hello`, (_req, res) => {
    res.send(name)
  })
  return app
}

test('a request reaches the server with the longest path that holds it', async () => {
  const { mountFor } = await import('../src/lib/serve.js')
  const mounts = [
    { path: '/' },
    { path: '/git' },
    { path: '/git/hub' },
    { path: '/fs' },
  ]
  const owner = (path: string) => mountFor(mounts, path)?.path
  // map: longest prefix, by whole segments
  assert.equal(owner('/git'), '/git')
  assert.equal(owner('/git/sse'), '/git')
  assert.equal(owner('/git/hub/mcp'), '/git/hub')
  assert.equal(owner('/github/sse'), '/')
  assert.equal(owner('/fs/mcp'), '/fs')
  assert.equal(owner('/elsewhere'), '/')
  // map: without a root server, a path nobody holds has no owner
  assert.equal(mountFor(mounts.slice(1), '/github/sse'), undefined)
  assert.equal(mountFor([], '/git'), undefined)
  // map: a shorter path listed later doesn't take it back
  assert.equal(
    mountFor([{ path: '/git' }, { path: '/' }], '/git/sse')?.path,
    '/git',
  )
})

test('a URL another server or the health endpoint would receive is a conflict', async () => {
  const { routeConflict } = await import('../src/lib/serve.js')
  const one = {
    name: 'one',
    path: '/one',
    routes: ['/one/sse', '/one/message'],
  }
  const root = { name: 'root', path: '/', routes: ['/sse', '/message'] }
  const sse = { name: 'sse', path: '/sse', routes: ['/sse/mcp'] }
  // map: no conflict
  assert.equal(routeConflict([one, sse], ['/healthz']), undefined)
  assert.equal(routeConflict([], ['/healthz']), undefined)
  // map: another server's path holds the URL
  assert.equal(
    routeConflict([root, sse], []),
    '"root" serves /sse, but "sse" at /sse would receive it. Give one of them a different "path"',
  )
  // map: the gateway's health endpoint answers the URL
  assert.equal(
    routeConflict([one, sse], ['/one/message']),
    '"one" serves /one/message, which is also the gateway\'s health endpoint',
  )
})

test(
  'several servers share the port: health, routing, 404 and upgrades',
  options,
  async (t) => {
    const { serveMounts } = await import('../src/lib/serve.js')
    const info: unknown[][] = []
    const upgrades: string[] = []
    const socket =
      (name: string) =>
      (req: { url?: string }, sock: import('node:stream').Duplex) => {
        upgrades.push(`${name} ${req.url}`)
        sock.end('HTTP/1.1 418 Teapot\r\nConnection: close\r\n\r\n')
      }
    const mount = (path: string, name: string, ws?: string) => ({
      app: mounted(path, name),
      path,
      ...(ws ? { upgrade: { path: ws, handle: socket(name) } } : {}),
      listening: (host: string | undefined, port: number) =>
        info.push([name, host, port]),
      close: async () => {},
    })
    const port = await unusedPort()
    const server = serveMounts({
      port,
      host: '127.0.0.1',
      logger: { info: (...args) => info.push(args), error() {} },
      mounts: [
        mount('/', 'root'),
        mount('/a', 'a', '/a/ws'),
        mount('/b', 'b', '/b/ws'),
      ],
      healthEndpoints: ['/healthz'],
    })
    const get = (path: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        request({ port, host: '127.0.0.1', path }, (res) => {
          let body = ''
          res.on('data', (chunk) => (body += chunk))
          res.on('end', () => resolve({ status: res.statusCode!, body }))
        })
          .on('error', reject)
          .end()
      })
    const upgrade = (path: string) =>
      new Promise<number>((resolve, reject) => {
        request({
          port,
          host: '127.0.0.1',
          path,
          headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
        })
          .on('upgrade', (res) => resolve(res.statusCode!))
          .on('response', (res) => resolve(res.statusCode!))
          .on('error', reject)
          .end()
      })
    for (let i = 0; i < 100 && info.length < 4; i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    t.after(() => server.close())

    // map: listening is logged once, then each server's URLs
    assert.deepEqual(info, [
      [`Listening on port ${port}`],
      ['root', '127.0.0.1', port],
      ['a', '127.0.0.1', port],
      ['b', '127.0.0.1', port],
    ])
    // map: the gateway's health endpoint, ahead of every server
    assert.deepEqual(await get('/healthz'), { status: 200, body: 'ok' })
    // map: each request reaches its own server
    assert.deepEqual(await get('/hello'), { status: 200, body: 'root' })
    assert.deepEqual(await get('/a/hello'), { status: 200, body: 'a' })
    assert.deepEqual(await get('/b/hello?x=1'), { status: 200, body: 'b' })
    // map: a request its server doesn't route gets Express's 404
    assert.equal((await get('/a/nothing')).status, 404)

    // map: an upgrade goes to the server whose WebSocket path it names, and
    // one for no such path to the first, which refuses it as ws would
    assert.equal(await upgrade('/b/ws?token=1'), 418)
    assert.equal(await upgrade('/a/ws'), 418)
    assert.equal(await upgrade('/nowhere'), 418)
    assert.deepEqual(upgrades, ['b /b/ws?token=1', 'a /a/ws', 'a /nowhere'])
  },
)

test(
  'without a root server, a path no server holds gets the 404',
  options,
  async (t) => {
    const { serveMounts } = await import('../src/lib/serve.js')
    const port = await unusedPort()
    let ready!: () => void
    const listening = new Promise<void>((resolve) => (ready = resolve))
    const server = serveMounts({
      port,
      host: '127.0.0.1',
      logger: { info() {}, error() {} },
      mounts: [
        {
          app: mounted('/a', 'a'),
          path: '/a',
          listening: () => ready(),
          close: async () => {},
        },
      ],
      healthEndpoints: [],
    })
    await listening
    t.after(() => server.close())
    const status = await new Promise<number>((resolve, reject) => {
      request({ port, host: '127.0.0.1', path: '/b/hello' }, (res) => {
        res.resume()
        resolve(res.statusCode!)
      })
        .on('error', reject)
        .end()
    })
    // map: unheld path
    assert.equal(status, 404)
  },
)

test(
  'a logger with events gets listening as an event when the caller describes the port, as text otherwise',
  options,
  async (t) => {
    const { serveMounts } = await import('../src/lib/serve.js')
    const listen = async (
      describe?: (port: number) => Record<string, unknown>,
    ) => {
      const info: unknown[][] = []
      const events: unknown[][] = []
      let ready!: () => void
      const listening = new Promise<void>((resolve) => (ready = resolve))
      const port = await unusedPort()
      const server = serveMounts({
        port,
        host: '127.0.0.1',
        logger: {
          info: (...args) => info.push(args),
          error() {},
          event: (...args) => events.push(args),
        },
        mounts: [
          {
            app: mounted('/', 'root'),
            path: '/',
            listening: () => ready(),
            close: async () => {},
            status: () => ({}) as never,
          },
        ],
        healthEndpoints: [],
        ...(describe && { describe }),
      })
      await listening
      t.after(() => server.close())
      return { port, info, events }
    }
    // map: described, it is one event with the text line as its msg
    const described = await listen((port) => ({ port, servers: [] }))
    assert.deepEqual(described.events, [
      [
        'listening',
        `Listening on port ${described.port}`,
        { port: described.port, servers: [] },
      ],
    ])
    assert.deepEqual(described.info, [])
    // map: nothing to describe it with, it is the text line it always was
    const plain = await listen()
    assert.deepEqual(plain.events, [])
    assert.deepEqual(plain.info, [[`Listening on port ${plain.port}`]])
  },
)
