import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SharedModernChild,
  SharedModernProcess,
} from '../src/lib/sharedModern.js'
import type { ServerProcess } from '../src/lib/serverProcess.js'
import type { ChildOwner } from '../src/lib/peer.js'

// The routing rules of a process every 2026-07-28 request shares, with a
// stand-in process.

type Message = { [key: string]: any }

class FakeProcess {
  written: Message[] = []
  held: unknown[] = []
  owner!: ChildOwner
  async write(message: Message) {
    this.written.push(message)
  }
  hold(drained: unknown) {
    this.held.push(drained)
  }
  say(message: Message) {
    this.owner.message(message, JSON.stringify(message))
  }
  last(method: string) {
    return [...this.written].reverse().find((m) => m.method === method)!
  }
}

const quiet = { info() {}, error() {} }

function setup() {
  const process = new FakeProcess()
  const shared = new SharedModernProcess(
    process as unknown as ServerProcess,
    quiet,
  )
  const request = () => {
    let released = 0
    const child = new SharedModernChild(
      () => shared,
      () => released++,
    )
    const received: Message[] = []
    const errors: Error[] = []
    let closed = 0
    child.onmessage = (message) => received.push(message)
    child.onerror = (error) => errors.push(error)
    child.onclose = () => closed++
    return {
      child,
      received,
      errors,
      released: () => released,
      closed: () => closed,
      answer: (id: unknown) => received.find((m) => m.id === id),
    }
  }
  return { process, shared, request }
}

const call = (id: number | string, meta: object = {}) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'x', _meta: meta },
})

test('requests are renumbered and answered under their own ids', async () => {
  const { process, request } = setup()
  const a = request()
  const b = request()
  await a.child.start()
  await b.child.start()
  await a.child.send(call(9) as never)
  await b.child.send(call(9) as never)
  const [toA, toB] = process.written
  assert.notEqual(toA.id, toB.id)
  process.say({ jsonrpc: '2.0', id: toB.id, result: { for: 'b' } })
  process.say({ jsonrpc: '2.0', id: toA.id, result: { for: 'a' } })
  assert.equal(a.answer(9).result.for, 'a')
  assert.equal(b.answer(9).result.for, 'b')
  // Answered: nothing to route any more.
  process.say({ jsonrpc: '2.0', id: toA.id, result: {} })
  assert.equal(a.received.length, 1)
})

test('progress and subscriptions reach their own request, under its own tokens', async () => {
  const { process, request } = setup()
  const a = request()
  const b = request()
  await a.child.start()
  await b.child.start()
  await a.child.send(call(1, { progressToken: 'p' }) as never)
  await b.child.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'subscriptions/listen',
    params: {},
  } as never)
  const toA = process.written[0]
  const listen = process.last('subscriptions/listen')
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: toA.params._meta.progressToken, progress: 1 },
  })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/tools/list_changed',
    params: {
      _meta: { 'io.modelcontextprotocol/subscriptionId': listen.id },
    },
  })
  // For no request any more: nowhere.
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: 'sg:gone' },
  })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/x',
    params: { _meta: { 'io.modelcontextprotocol/subscriptionId': 'sg:gone' } },
  })
  assert.equal(a.received[0].params.progressToken, 'p')
  assert.equal(
    b.received[0].params._meta['io.modelcontextprotocol/subscriptionId'],
    2,
  )
  assert.equal(a.received.length + b.received.length, 2)
})

test('a request cancels only its own', async () => {
  const { process, request } = setup()
  const a = request()
  const b = request()
  await a.child.start()
  await b.child.start()
  await a.child.send(call(1, { progressToken: 'p' }) as never)
  const sent = process.written[0]
  await b.child.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 1 },
  } as never)
  assert.equal(process.written.length, 1)
  await a.child.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 1 },
  } as never)
  assert.equal(
    process.last('notifications/cancelled').params.requestId,
    sent.id,
  )
  // Other notifications pass as they are.
  await a.child.send({ jsonrpc: '2.0', method: 'notifications/x' } as never)
  assert.equal(process.last('notifications/x').method, 'notifications/x')
})

test('a message for no one goes to the one request in flight, or none', async () => {
  const { process, request } = setup()
  const a = request()
  const b = request()
  await a.child.start()
  await b.child.start()
  const log = () =>
    process.say({ jsonrpc: '2.0', method: 'notifications/message', params: {} })
  log()
  await a.child.send(call(1) as never)
  log()
  await b.child.send(call(1) as never)
  log()
  assert.equal(a.received.length, 1)
  assert.equal(b.received.length, 0)
})

test('a request that ends cancels what it has in flight, and lets go of its place', async () => {
  const { process, request } = setup()
  const a = request()
  await a.child.start()
  await a.child.send(call(1) as never)
  await a.child.send(call(2, { progressToken: 'q' }) as never)
  await a.child.close()
  await a.child.close()
  assert.equal(
    process.written.filter((m) => m.method === 'notifications/cancelled')
      .length,
    2,
  )
  assert.equal(a.released(), 1)
  assert.equal(a.closed(), 1)
  await assert.rejects(a.child.send(call(3) as never), /closed/)
  // Closing one that never started lets go of its place too.
  const idle = request()
  await idle.child.close()
  assert.equal(idle.released(), 1)
  await assert.rejects(idle.child.send(call(4) as never), /closed/)
  // A notification-only request is over once sent.
  const one = request()
  await one.child.start()
  await one.child.finish()
  assert.equal(one.released(), 1)
  // Over as planned, which is not the process closing on it.
  assert.equal(one.closed(), 0)
  // A cancellation that can't be written is let go.
  process.write = async () => {
    throw new Error('closed')
  }
  const two = request()
  await two.child.start()
  await two.child.send(call(5) as never).catch(() => {})
  await two.child.close()
})

test('a process that stops fails every request on it; a replacement takes new ones', async () => {
  const { process, shared, request } = setup()
  const a = request()
  await a.child.start()
  await a.child.send(call(1) as never)
  process.owner.exit(1, null)
  assert.match(a.errors[0].message, /Child exited: code=1/)
  assert.equal(a.released(), 1)
  assert.equal(a.closed(), 1)
  const replacement = new FakeProcess()
  shared.replaced(replacement as unknown as ServerProcess)
  const b = request()
  await b.child.start()
  await b.child.send(call(2) as never)
  assert.equal(replacement.written.length, 1)
  b.child.hold(undefined)
  assert.equal(replacement.held.length, 1)
  // A failure after closing changes nothing.
  await b.child.close()
  b.child.failed(new Error('late'))
  b.child.deliver({ jsonrpc: '2.0', id: 2, result: {} })
  assert.equal(b.errors.length, 0)
  assert.equal(b.received.length, 0)
})

test('the process output that is not a message is logged', () => {
  const lines: unknown[] = []
  const process = new FakeProcess()
  new SharedModernProcess(process as unknown as ServerProcess, {
    info() {},
    error: (...args: unknown[]) => lines.push(args),
  })
  process.owner.nonJson('garbage')
  process.owner.stderr('warning')
  const pipe = new Error('pipe')
  process.owner.failure('stdin', pipe)
  assert.equal(process.owner.output(), undefined)
  assert.deepEqual(lines, [
    ['Child non-JSON: garbage'],
    ['Child stderr: warning'],
    ['Shared server process failure:', pipe],
  ])
})

test("the process sees the gateway's own ids and progress tokens, counted up from one", async () => {
  const { process, request } = setup()
  const a = request()
  const b = request()
  await a.child.start()
  await b.child.start()
  await a.child.send(call(1, { progressToken: 'p' }) as never)
  await b.child.send(call(1, { progressToken: 'p' }) as never)
  assert.deepEqual(
    process.written.map((m) => [m.id, m.params._meta.progressToken]),
    [
      ['sg:1', 'sg:p2'],
      ['sg:3', 'sg:p4'],
    ],
  )
  // Both in flight at once, each answered and told its own progress.
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: 'sg:p4', progress: 1 },
  })
  process.say({ jsonrpc: '2.0', id: 'sg:3', result: { for: 'b' } })
  process.say({ jsonrpc: '2.0', id: 'sg:1', result: { for: 'a' } })
  assert.deepEqual(
    a.received.map((m) => m.result?.for),
    ['a'],
  )
  assert.deepEqual(
    b.received.map((m) => m.result?.for ?? m.method),
    ['notifications/progress', 'b'],
  )
})

test('what the process says with neither an id nor a method is for the one request in flight', async () => {
  const { process, request } = setup()
  const a = request()
  await a.child.start()
  await a.child.send(call(1) as never)
  process.say({ jsonrpc: '2.0', result: {} })
  assert.deepEqual(a.received, [{ jsonrpc: '2.0', result: {} }])
})

test('a request closed before it started never reaches the shared process', async () => {
  let reached = 0
  let released = 0
  const child = new SharedModernChild(
    () => {
      reached++
      throw new Error('not to be reached')
    },
    () => released++,
  )
  await child.close()
  assert.equal(reached, 0)
  assert.equal(released, 1)
})

test('a child with no listeners takes what reaches it quietly', async () => {
  const { process, shared } = setup()
  const child = new SharedModernChild(
    () => shared,
    () => {},
  )
  await child.start()
  await child.send(call(1) as never)
  process.say({ jsonrpc: '2.0', id: process.written[0].id, result: {} })
  child.failed(new Error('x'))
})

test('messages without params, a send before start, and a server that asks anyway', async () => {
  const { process, request } = setup()
  const a = request()
  const b = request()
  await assert.rejects(a.child.send(call(1) as never), /closed/)
  await a.child.start()
  await b.child.start()
  await a.child.send({ jsonrpc: '2.0', id: 1, method: 'ping' } as never)
  await b.child.send({ jsonrpc: '2.0', id: 1, method: 'ping' } as never)
  await a.child.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
  } as never)
  // A request of the server's, which this revision doesn't allow: like any
  // message for no one, it reaches nobody while two are in flight.
  process.say({ jsonrpc: '2.0', id: 'q', method: 'roots/list' })
  process.say({ jsonrpc: '2.0', method: 'notifications/x' })
  process.say({ jsonrpc: '2.0', method: 'notifications/progress' })
  assert.equal(a.received.length + b.received.length, 0)
  // One leaving cancels its own calls, not the other's.
  await a.child.close()
  const cancels = process.written.filter(
    (m) => m.method === 'notifications/cancelled',
  )
  assert.equal(cancels.length, 1)
  assert.equal(cancels[0].params.requestId, process.written[0].id)
})

test('a request cancelled, or answered, is owed nothing more: a late answer or progress reaches no one', async () => {
  const { process, shared, request } = setup()
  const a = request()
  await a.child.start()
  await a.child.send(call(1, { progressToken: 'p' }) as never)
  const sent = process.written[0]
  await a.child.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 1 },
  } as never)
  assert.equal((shared as any).outbound.size, 0)
  // The server answers anyway, and reports progress: nobody hears it.
  process.say({ jsonrpc: '2.0', id: sent.id, result: {} })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: sent.params._meta.progressToken, progress: 1 },
  })
  assert.deepEqual(a.received, [])
  // Leaving later cancels nothing twice.
  await a.child.close()
  assert.equal(
    process.written.filter((m) => m.method === 'notifications/cancelled')
      .length,
    1,
  )
  // Answered: its progress token is let go with it.
  const b = request()
  await b.child.start()
  await b.child.send(call(2, { progressToken: 'q' }) as never)
  const toB = process.written.at(-1)!
  process.say({ jsonrpc: '2.0', id: toB.id, result: {} })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: toB.params._meta.progressToken, progress: 1 },
  })
  assert.deepEqual(
    b.received.map((m) => m.id),
    [2],
  )
})

test('a request that leaves is owed nothing and kept by nothing', async () => {
  const { shared, request } = setup()
  const a = request()
  await a.child.start()
  await a.child.send(call(1, { progressToken: 'p' }) as never)
  await a.child.close()
  assert.equal((shared as any).outbound.size, 0)
  // Nothing of it is kept: requests come and go for the process's life.
  const kept = shared as unknown as {
    children: Set<unknown>
    outbound: Map<unknown, unknown>
    progress: Map<unknown, unknown>
  }
  assert.equal(kept.children.size, 0)
  assert.equal(kept.outbound.size, 0)
  assert.equal(kept.progress.size, 0)
})

test('a request of the server, against the revision, reaches the one request in flight', async () => {
  const { process, request } = setup()
  const a = request()
  await a.child.start()
  await a.child.send(call(1) as never)
  process.say({ jsonrpc: '2.0', id: 'q', method: 'roots/list' })
  assert.deepEqual(a.received, [
    { jsonrpc: '2.0', id: 'q', method: 'roots/list' },
  ])
})

test('a process that stops is sent nothing for the requests that failed with it', async () => {
  const { process, shared, request } = setup()
  const a = request()
  await a.child.start()
  await a.child.send(call(1, { progressToken: 'p' }) as never)
  process.owner.exit(1, null)
  assert.equal(a.errors.length, 1)
  assert.deepEqual(
    process.written.map((m) => m.method),
    ['tools/call'],
  )
  // Nor is anything of them kept for the process that replaces it.
  const kept = shared as unknown as {
    outbound: Map<unknown, unknown>
    progress: Map<unknown, unknown>
  }
  assert.equal(kept.outbound.size, 0)
  assert.equal(kept.progress.size, 0)
})

test('a cancellation reaches only the call it names, of the calls its request has in flight', async () => {
  const { process, request } = setup()
  const a = request()
  await a.child.start()
  await a.child.send(call(1) as never)
  await a.child.send(call(2) as never)
  const [first, second] = process.written
  await a.child.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 2 },
  } as never)
  assert.equal(
    process.last('notifications/cancelled').params.requestId,
    second.id,
  )
  // The other is still owed its answer.
  process.say({ jsonrpc: '2.0', id: first.id, result: {} })
  assert.deepEqual(
    a.received.map((m) => m.id),
    [1],
  )
})

test('a call given up on keeps no timer that holds the gateway open', async () => {
  const timers = () =>
    globalThis.process
      .getActiveResourcesInfo()
      .filter((kind) => kind === 'Timeout').length
  const { request } = setup()
  const a = request()
  await a.child.start()
  await a.child.send(call(1) as never)
  const before = timers()
  await a.child.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 1 },
  } as never)
  assert.equal(timers(), before)
  await a.child.close()
})
