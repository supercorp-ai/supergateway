import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import {
  timedPeer,
  TimedModernChild,
  TIMED_OUT,
} from '../src/lib/requestTimeout.js'
import type { ChildOwner, Peer, StartPeer } from '../src/lib/peer.js'
import type { ModernChild } from '../src/lib/upstreamModernChild.js'

// requestTimeout's clock with stand-in servers: what times out, what is
// cancelled, and what arrives too late.

type Message = { [key: string]: any }

function fakeStart() {
  const written: Message[] = []
  let owner!: ChildOwner
  let ended = 0
  let stopped = 0
  const peer: Peer = {
    write: (message) => {
      written.push(message)
    },
    end: () => {
      ended++
    },
    stop: async () => {
      stopped++
    },
    gone: false,
  }
  const start: StartPeer = (o) => {
    owner = o
    return peer
  }
  return {
    start,
    written,
    say: (message: Message) => owner.message(message, JSON.stringify(message)),
    exit: () => owner.exit(0, null),
    get ended() {
      return ended
    },
    get stopped() {
      return stopped
    },
  }
}

function ownerOf() {
  const received: Message[] = []
  let exited = false
  const owner: ChildOwner = {
    message: (message) => received.push(message),
    nonJson() {},
    stderr() {},
    failure() {},
    exit: () => (exited = true),
    output: () => undefined,
  }
  return { owner, received, exited: () => exited }
}

const call = (id: number) => ({
  jsonrpc: '2.0' as const,
  id,
  method: 'tools/call',
})

test('a legacy request past its time is cancelled and answered with an error; its late answer dropped', async () => {
  const server = fakeStart()
  const client = ownerOf()
  const peer = timedPeer(server.start, 20)(client.owner)
  peer.write(call(1))
  peer.write(call(2))
  // Not timed: initialize, a notification, an answer to the server.
  peer.write({ jsonrpc: '2.0', id: 3, method: 'initialize' } as never)
  peer.write({ jsonrpc: '2.0', method: 'notifications/x' } as never)
  peer.write({ jsonrpc: '2.0', id: 9, result: {} } as never)
  server.say({ jsonrpc: '2.0', id: 2, result: { on: 'time' } })
  await delay(40)
  assert.deepEqual(
    server.written
      .filter((m) => m.method === 'notifications/cancelled')
      .map((m) => m.params.requestId),
    [1],
  )
  const timedOut = client.received.find((m) => m.id === 1)!
  assert.equal(timedOut.error.code, TIMED_OUT)
  assert.match(timedOut.error.message, /after 20 ms \(requestTimeout\)/)
  // The late answer is dropped; others pass.
  server.say({ jsonrpc: '2.0', id: 1, result: { late: true } })
  server.say({ jsonrpc: '2.0', id: 4, result: {} })
  server.say({ jsonrpc: '2.0', method: 'notifications/progress' })
  // An error that names no request passes too.
  server.say({ jsonrpc: '2.0', error: { code: -32700, message: 'parse' } })
  server.say({ jsonrpc: '2.0', id: 1, result: { again: true } })
  assert.deepEqual(
    client.received.map((m) => m.id ?? m.method),
    [2, 1, 4, 'notifications/progress', undefined, 1],
  )
  // The rest is the server's.
  peer.end()
  assert.equal(server.ended, 1)
  assert.equal(peer.gone, false)
  peer.write(call(5))
  await peer.stop()
  assert.equal(server.stopped, 1)
  await delay(40)
  // Stopped: nothing more times out.
  assert.equal(
    client.received.some((m) => m.id === 5),
    false,
  )
  // An exit stops the clock too, and is passed on.
  const other = fakeStart()
  const watcher = ownerOf()
  const timed = timedPeer(other.start, 20)(watcher.owner)
  timed.write(call(6))
  other.exit()
  await delay(40)
  assert.equal(watcher.exited(), true)
  assert.equal(watcher.received.length, 0)
})

function fakeChild() {
  const sent: Message[] = []
  const child: ModernChild & {
    finished: number
    closed: number
    held: unknown[]
  } = {
    finished: 0,
    closed: 0,
    held: [],
    start: async () => {},
    send: async (message) => {
      sent.push(message)
    },
    finish: async () => {
      child.finished++
    },
    close: async () => {
      child.closed++
      child.onclose?.()
    },
    hold: (drained) => {
      child.held.push(drained)
    },
  }
  return { child, sent }
}

test('a 2026-07-28 request past its time is cancelled and answered with an error', async () => {
  const { child, sent } = fakeChild()
  const timed = new TimedModernChild(child, 20)
  const received: Message[] = []
  const errors: Error[] = []
  let closed = 0
  timed.onmessage = (message) => received.push(message)
  timed.onerror = (error) => errors.push(error)
  timed.onclose = () => closed++
  await timed.start()
  await timed.send(call(1) as never)
  await delay(40)
  assert.equal(sent[1].method, 'notifications/cancelled')
  assert.equal(received[0].error.code, TIMED_OUT)
  // The late answer is dropped, a timely one passes.
  child.onmessage!({ jsonrpc: '2.0', id: 1, result: {} } as never)
  await timed.send(call(2) as never)
  child.onmessage!({ jsonrpc: '2.0', id: 2, result: {} } as never)
  assert.deepEqual(
    received.map((m) => m.id),
    [1, 2],
  )
  child.onerror!(new Error('broken'))
  assert.equal(errors[0].message, 'broken')
  timed.hold(undefined)
  assert.equal(child.held.length, 1)
  await timed.finish()
  assert.equal(child.finished, 1)
  await timed.close()
  assert.equal(child.closed, 1)
  assert.equal(closed, 1)
  // Without listeners, a timeout and the child's events go nowhere.
  const bare = fakeChild()
  const quiet = new TimedModernChild(bare.child, 10)
  await quiet.send(call(3) as never)
  await delay(25)
  bare.child.onmessage!({ jsonrpc: '2.0', id: 4, result: {} } as never)
  bare.child.onerror!(new Error('x'))
  bare.child.onclose!()
  // A cancellation the child can't take is let go.
  const failing = fakeChild()
  failing.child.send = async (message) => {
    if ((message as Message).method === 'notifications/cancelled')
      throw new Error('closed')
  }
  const timedFailing = new TimedModernChild(failing.child, 10)
  await timedFailing.send(call(5) as never)
  await delay(25)
})

test("a server's request under the id of a client's request in flight is passed on, and leaves that request's clock alone", (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const server = fakeStart()
  const client = ownerOf()
  const peer = timedPeer(server.start, 20)(client.owner)
  peer.write(call(1))
  const asks = { jsonrpc: '2.0', id: 1, method: 'sampling/createMessage' }
  server.say(asks)
  t.mock.timers.tick(20)
  // The client's request still timed out; the server asking again after it
  // is passed on as well.
  server.say(asks)
  assert.deepEqual(
    client.received.map((m) => m.method ?? m.error?.code),
    ['sampling/createMessage', TIMED_OUT, 'sampling/createMessage'],
  )
})

test('a 2026-07-28 request closed, by the server or the gateway, before its time is never timed out', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // Closed from the server's side.
  const ended = fakeChild()
  const byServer = new TimedModernChild(ended.child, 20)
  const fromServer: Message[] = []
  byServer.onmessage = (message) => fromServer.push(message)
  await byServer.send(call(1) as never)
  ended.child.onclose!()
  // Closed by the gateway, with a child that says nothing of it.
  const silent = fakeChild()
  silent.child.close = async () => {}
  const byGateway = new TimedModernChild(silent.child, 20)
  const fromGateway: Message[] = []
  byGateway.onmessage = (message) => fromGateway.push(message)
  await byGateway.send(call(2) as never)
  await byGateway.close()
  assert.equal(byGateway['clock']['timers'].size, 0)
  assert.equal(byServer['clock']['timers'].size, 0)
  t.mock.timers.tick(20)
  assert.deepEqual(fromServer, [])
  assert.deepEqual(fromGateway, [])
  assert.deepEqual(
    [...ended.sent, ...silent.sent].map((m) => m.method),
    ['tools/call', 'tools/call'],
  )
})

test("an answered request's clock is let go, so a long session keeps no timer per request", async (t) => {
  // Garbage collection on demand: what the clock still holds stays alive.
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc') as () => void
  const real = globalThis.setTimeout
  const timers: WeakRef<object>[] = []
  globalThis.setTimeout = ((...args: Parameters<typeof real>) => {
    const timer = real(...args)
    timers.push(new WeakRef(timer))
    return timer
  }) as typeof real
  t.after(() => (globalThis.setTimeout = real))
  const server = fakeStart()
  const peer = timedPeer(server.start, 60_000)(ownerOf().owner)
  for (let id = 1; id <= 20; id++) {
    peer.write(call(id))
    server.say({ jsonrpc: '2.0', id, result: {} })
  }
  globalThis.setTimeout = real
  assert.equal(timers.length, 20)
  // A weak reference holds its target until the current job ends.
  await new Promise((resolve) => setImmediate(resolve))
  gc()
  assert.equal(timers.filter((timer) => timer.deref()).length, 0)
  await peer.stop()
})
