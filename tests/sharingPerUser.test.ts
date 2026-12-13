import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import express from 'express'
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import { JwtGuard, type InboundJwt } from '../src/lib/inboundAuth.js'
import { forClient, hookedMount, ownerOf } from '../src/lib/hooks.js'
import { OwnedChildProcesses } from '../src/lib/ownedChildProcesses.js'
import { supplyOf, type Admission } from '../src/lib/processSupply.js'
import { GIVEN_UP_MS, SharedProcess } from '../src/lib/sharedProcess.js'
import {
  SharedModernChild,
  SharedModernProcess,
} from '../src/lib/sharedModern.js'
import type { ServerProcess } from '../src/lib/serverProcess.js'
import type { ChildOwner } from '../src/lib/peer.js'
import type { ProcessOptions } from '../src/config/configTypes.js'
import type { ServerSource } from '../src/lib/serverSource.js'
import { ChildHandoff, type StartPeer } from '../src/lib/childHandoff.js'
import { ConnectionChild } from '../src/lib/connectionChild.js'
import { enableFakeTimers } from './helpers/fake-timers.js'

// What a server's processes keep is one client's, and stays with it: with
// `jwt`, a pool keeps each user's processes to that user; on a process
// every client shares, what the process asks or logs for a request its
// client gave up on reaches no other client; and each client of a shared
// process gets the protocol version it asked for.

type Message = { [key: string]: any }
const quiet = { info() {}, error() {} }
const [V1, V2] = SUPPORTED_PROTOCOL_VERSIONS
const peerScript = resolve('tests/helpers/supply-peer.mjs')

// ---------------------------------------------------------------------------
// A2: with `jwt`, each principal's processes are its own.

// Requests through a mount with `jwt` and the serverProcess hook, as the
// gateway makes them: the token names `user:<authorization>`; an `x-env`
// header makes the hook choose that env.
async function throughMount(t: TestContext, source: ServerSource) {
  const guard = new JwtGuard({} as InboundJwt, [], quiet, async () => ({
    verify: async (authorization) =>
      authorization
        ? {
            auth: {
              principal: {
                id: `user:${authorization}`,
                type: 'user' as const,
                issuer: 'https://as.example',
                subject: authorization,
                claims: {},
              },
              scopes: [],
            },
            expires: Date.now() + 3_600_000,
          }
        : { refusal: { status: 401, reason: 'no token' } },
  }))
  const seen: { own: ServerSource; owner: string }[] = []
  const inner = express()
  inner.use((req, res) => {
    seen.push({ own: forClient(source, req), owner: ownerOf(req) })
    res.end()
  })
  const mount = hookedMount(
    {
      app: inner,
      path: '/',
      listening() {},
      close: async () => {},
      status: () => ({}) as never,
      authenticate: (req) => guard.authenticate(req),
    },
    {
      serverProcess: ({ headers }) =>
        headers['x-env']
          ? { env: { WHO: String(headers['x-env']) } }
          : undefined,
    },
    [],
  )
  const server = mount.app.listen(0, '127.0.0.1')
  await new Promise((done) => server.once('listening', done))
  t.after(() => new Promise((done) => server.close(done)))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return async (user?: string, env?: string) => {
    await (
      await fetch(url, {
        method: 'POST',
        headers: {
          ...(user ? { authorization: user } : {}),
          ...(env ? { 'x-env': env } : {}),
        },
      })
    ).text()
    return seen.at(-1)!
  }
}

test('with jwt, each principal gets processes of its own; without, as always', async (t) => {
  const source: ServerSource = {
    stdioCmd: 'server --stdio',
    processes: { processSharing: 'sequential' },
  }
  const request = await throughMount(t, source)
  // No token and no choice: the server itself, as without either.
  const nobody = await request()
  assert.equal(nobody.own, source)
  assert.equal(nobody.owner, JSON.stringify(['', '']))
  // The hook's choice alone: its env and partition, as before.
  const chosen = await request(undefined, 'h')
  assert.deepEqual(chosen.own.client, {
    partition: 'env:[["WHO","h"]]',
    env: { WHO: 'h' },
  })
  // A principal: its own partition, the same for each of its requests, and
  // no env of its own.
  const alice = await request('alice')
  assert.deepEqual(alice.own.client, {
    partition: JSON.stringify(['', 'user:alice']),
    env: {},
  })
  assert.equal(alice.own.base, source)
  assert.deepEqual((await request('alice')).own.client, alice.own.client)
  assert.notDeepEqual((await request('bob')).own.client, alice.own.client)
  // A principal and the hook's choice: both set it apart, and the hook's
  // env is the process's.
  const both = await request('alice', 'h')
  assert.deepEqual(both.own.client, {
    partition: JSON.stringify(['env:[["WHO","h"]]', 'user:alice']),
    env: { WHO: 'h' },
  })
  assert.equal(both.owner, both.own.client!.partition)
})

// A server's supply, with clients of the supply-peer.
function setup(t: TestContext, processes: ProcessOptions) {
  const children = new OwnedChildProcesses(quiet)
  t.after(() => children.close())
  const source = {
    stdioCmd: { command: process.execPath, args: [peerScript] },
    processes,
  }
  return { supply: supplyOf(source, children, quiet)!, source, children }
}

function client(
  supply: NonNullable<ReturnType<typeof supplyOf>>,
  admission?: Admission,
) {
  const received: Message[] = []
  const events: string[] = []
  const kinds: string[] = []
  const owner: ChildOwner = {
    message: (message) => received.push(message),
    nonJson() {},
    stderr() {},
    failure: (kind, err) => {
      kinds.push(kind)
      events.push(`failure ${err.message}`)
    },
    exit: () => events.push('exit'),
    output: () => undefined,
  }
  const peer = supply.peer(admission)(owner)
  const answer = async (id: unknown) => {
    for (let i = 0; i < 300; i++) {
      const found = received.find((m) => m.id === id && !('method' in m))
      if (found) return found
      await delay(10)
    }
    throw new Error(`no answer to ${id}`)
  }
  return { peer, received, events, kinds, answer }
}

const initialize = (id: number, protocolVersion: string = V1) => ({
  jsonrpc: '2.0' as const,
  id,
  method: 'initialize',
  params: {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'client', version: '1' },
  },
})
const pidOf = (answer: Message) => answer.result.serverInfo.version as string

for (const processSharing of ['sequential', 'all'] as const)
  test(`${processSharing}: one user's process is never another user's`, async (t) => {
    const { supply, children, source } = setup(t, { processSharing })
    const request = await throughMount(t, source as ServerSource)
    // Each user's view of the supply, as a gateway gets it for a request.
    const as = async (user: string) =>
      supplyOf(
        (await request(user)).own as Parameters<typeof supplyOf>[0],
        children,
        quiet,
      )!
    const served = async (user: string) => {
      const view = await as(user)
      const c = client(view, await view.admit('legacy'))
      c.peer.write(initialize(1))
      const pid = pidOf(await c.answer(1))
      // Done with it: kept for its user (sequential), or still shared.
      c.peer.end()
      return { pid, c }
    }
    const alice = await served('alice')
    const bob = await served('bob')
    assert.notEqual(bob.pid, alice.pid)
    assert.equal((await served('alice')).pid, alice.pid)
    assert.equal(supply.pool.size, 2)
  })

// ---------------------------------------------------------------------------
// A3: a request given up on keeps its session the one the process is
// talking to, until the process answers it or GIVEN_UP_MS passes.

class FakeProcess {
  written: Message[] = []
  owner!: ChildOwner
  async write(message: Message) {
    this.written.push(message)
  }
  hold() {}
  say(message: Message) {
    this.owner.message(message, JSON.stringify(message))
  }
  last(method: string) {
    return [...this.written].reverse().find((m) => m.method === method)!
  }
  refusal(id: unknown) {
    return this.written.find((m) => m.id === id && 'error' in m)
  }
}

function sessionOf(shared: SharedProcess) {
  const received: Message[] = []
  const owner: ChildOwner = {
    message: (message) => received.push(message),
    nonJson() {},
    stderr() {},
    failure() {},
    exit() {},
    output: () => undefined,
  }
  const peer = shared.join(owner, () => {})
  return {
    peer,
    received,
    send: (message: Message) => peer.write(message as never),
    heard: (method: string) => received.filter((m) => m.method === method),
  }
}

async function sharedReady() {
  const process = new FakeProcess()
  const shared = new SharedProcess(process as unknown as ServerProcess, quiet)
  const a = sessionOf(shared)
  const b = sessionOf(shared)
  a.send(initialize(0))
  b.send(initialize(0))
  process.say({
    jsonrpc: '2.0',
    id: process.last('initialize').id,
    result: { protocolVersion: V1, capabilities: { logging: {} } },
  })
  await delay(1)
  return { process, shared, a, b }
}

const call = (id: number) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name: 'x', arguments: {} },
})
const cancel = (requestId: number) => ({
  jsonrpc: '2.0',
  method: 'notifications/cancelled',
  params: { requestId },
})
const log = { jsonrpc: '2.0', method: 'notifications/message', params: {} }

test('all: what the process asks or logs during a cancelled call reaches no other session', async () => {
  const { process, a, b } = await sharedReady()
  a.send(call(1))
  const sent = process.last('tools/call')
  a.send(cancel(1))
  // Cancelling twice changes nothing more.
  a.send(cancel(1))
  assert.equal(
    process.written.filter((m) => m.method === 'notifications/cancelled')
      .length,
    1,
  )
  // a alone is still busy with it: the process is asking a.
  process.say({ jsonrpc: '2.0', id: 70, method: 'elicitation/create' })
  assert.equal(a.heard('elicitation/create').length, 1)
  b.send(call(2))
  // b busy too: there is no one client to ask, and b is never asked in a's
  // place, nor told what the process logs.
  process.say({ jsonrpc: '2.0', id: 71, method: 'elicitation/create' })
  assert.match(process.refusal(71)!.error.message, /no single client to ask/)
  process.say(log)
  assert.equal(b.heard('elicitation/create').length, 0)
  assert.equal(b.heard('notifications/message').length, 0)
  // The process answers a's call after all: a is told nothing, and is busy
  // no longer, so b is the one asked.
  process.say({ jsonrpc: '2.0', id: sent.id, result: {} })
  assert.equal(
    a.received.find((m) => m.id === 1 && !('method' in m)),
    undefined,
  )
  process.say({ jsonrpc: '2.0', id: 72, method: 'elicitation/create' })
  assert.equal(b.heard('elicitation/create').length, 1)
})

test('all: a session that left with a call in flight keeps it from another session until the wait is over', async (t) => {
  const { process, shared, a, b } = await sharedReady()
  enableFakeTimers(t)
  a.send(call(1))
  await a.peer.stop()
  b.send(call(2))
  // The process asks for a's call: a has left, so no one is asked, and b
  // never in a's place; its log goes to no one either.
  process.say({ jsonrpc: '2.0', id: 80, method: 'sampling/createMessage' })
  assert.equal(process.refusal(80)!.error.code, -32603)
  assert.match(process.refusal(80)!.error.message, /no single client to ask/)
  process.say(log)
  assert.equal(b.received.length, 1, 'only its own initialize answer')
  t.mock.timers.tick(GIVEN_UP_MS - 1)
  process.say({ jsonrpc: '2.0', id: 81, method: 'sampling/createMessage' })
  assert.ok(process.refusal(81))
  // Past the wait, a's call stops counting: b is the one busy.
  t.mock.timers.tick(1)
  process.say({ jsonrpc: '2.0', id: 82, method: 'sampling/createMessage' })
  assert.equal(b.heard('sampling/createMessage').length, 1)
  assert.equal(GIVEN_UP_MS, 30_000)
  // A process that stops forgets what was given up: nothing is left over
  // for the one started in its place.
  a.send(call(3))
  const c = sessionOf(shared)
  c.send(call(4))
  await c.peer.stop()
  assert.equal((shared as any).givenUp.size, 1)
  process.owner.exit(1, null)
  assert.equal((shared as any).givenUp.size, 0)
})

// 2026-07-28: the same, per request.
function modern() {
  const process = new FakeProcess()
  const shared = new SharedModernProcess(
    process as unknown as ServerProcess,
    quiet,
  )
  const request = async () => {
    const child = new SharedModernChild(
      () => shared,
      () => {},
    )
    const received: Message[] = []
    child.onmessage = (message) => received.push(message)
    child.onerror = () => {}
    await child.start()
    return { child, received }
  }
  return { process, shared, request }
}

test('2026-07-28 all: what the process says during a call given up on reaches no other request', async (t) => {
  const { process, shared, request } = modern()
  const a = await request()
  const b = await request()
  await a.child.send(call(1) as never)
  const sent = process.written.at(-1)!
  await a.child.send(cancel(1) as never)
  // a alone still counts: its log reaches it.
  process.say(log)
  assert.equal(a.received.length, 1)
  await b.child.send(call(2) as never)
  process.say(log)
  assert.equal(b.received.length, 0)
  // Answered after all: for no one, and b is the one in flight.
  process.say({ jsonrpc: '2.0', id: sent.id, result: {} })
  assert.equal(a.received.length, 1)
  process.say(log)
  assert.equal(b.received.length, 1)
  // A request that closes with a call in flight: what the process says
  // reaches neither it nor another, until the wait is over.
  enableFakeTimers(t)
  const c = await request()
  await c.child.send(call(3) as never)
  await c.child.close()
  process.say({ jsonrpc: '2.0', id: sent.id, result: {} })
  process.say(log)
  assert.equal(b.received.length, 1)
  t.mock.timers.tick(GIVEN_UP_MS)
  // c's call no longer counts: b alone is in flight.
  process.say(log)
  assert.equal(b.received.length, 2)
  // A process that stops forgets what was given up.
  const d = await request()
  await d.child.send(call(4) as never)
  await d.child.close()
  assert.equal((shared as any).givenUp.size, 1)
  process.owner.exit(1, null)
  assert.equal((shared as any).givenUp.size, 0)
})

// ---------------------------------------------------------------------------
// A4: on a shared process, each client gets the version it asked for.

test('all: each protocol version asked for is answered at it, by processes of its own', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const a = client(supply, supply.admitNow('legacy'))
  const b = client(supply, supply.admitNow('legacy'))
  // Let in by its server (a combined one): the same.
  const c = client(supply)
  a.peer.write(initialize(1, V1))
  b.peer.write(initialize(1, V2))
  c.peer.write(initialize(1, V2))
  const [ra, rb, rc] = await Promise.all([
    a.answer(1),
    b.answer(1),
    c.answer(1),
  ])
  assert.equal(ra.result.protocolVersion, V1)
  assert.equal(rb.result.protocolVersion, V2)
  assert.equal(rc.result.protocolVersion, V2)
  assert.notEqual(pidOf(ra), pidOf(rb))
  assert.equal(pidOf(rb), pidOf(rc))
  // Those that moved gave their places back.
  const held = [...(supply.pool as any).held] as { holders: number }[]
  assert.deepEqual(
    held.map((slot) => slot.holders),
    [1, 2],
  )
  // Calls go to the process of their version; another initialize at it
  // stays there.
  b.peer.write({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'ping', arguments: {} },
  })
  assert.equal((await b.answer(2)).result.content[0].text, pidOf(rb))
  b.peer.write(initialize(3, V2))
  assert.equal(pidOf(await b.answer(3)), pidOf(rb))
  // A health probe is answered by a process there is, at its version: it
  // starts none of its own.
  assert.deepEqual(await supply.health(), { ok: true })
  assert.equal(supply.pool.size, 2)
  for (const each of [a, b, c]) await each.peer.stop()
})

test('all: a client whose version has no process to be had is told why', async (t) => {
  const { supply } = setup(t, { processSharing: 'all', maxProcesses: 1 })
  const alice = supply.as({ partition: 'key:alice', env: { WHO: 'a' } })
  const first = client(alice)
  first.peer.write(initialize(1, V1))
  await first.answer(1)
  const other = client(alice)
  assert.equal(other.peer.gone, false)
  other.peer.write(initialize(1, V2))
  for (let i = 0; i < 100 && !other.events.includes('exit'); i++) await delay(5)
  assert.match(other.events[0], /every server process is busy/)
  assert.deepEqual(other.events.slice(1), ['exit'])
  assert.deepEqual(other.kinds, ['process'])
  // It is off the process it was let in to, which still serves the first:
  // a call it sends after goes nowhere, and the first's, sent after it to
  // the same process, is answered.
  other.peer.write({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'ping', arguments: {} },
  })
  first.peer.write({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'ping', arguments: {} },
  })
  assert.equal(
    (await first.answer(2)).result.content[0].text,
    pidOf(await first.answer(1)),
  )
  await delay(50)
  assert.equal(other.received.length, 0)
  other.peer.end()
  await first.peer.stop()
})

// ---------------------------------------------------------------------------
// The handoff (GW-035): a child its client left during initialize goes only
// to a client of the same owner.

// Connections of a gateway's SSE or WebSocket server, each with a child
// that records what it was sent, and one handoff between them.
function connections() {
  const lines: string[] = []
  const logger = {
    info: (line: string) => lines.push(line),
    error: (line: string) => lines.push(line),
  }
  const handoff = new ChildHandoff(logger, 1000)
  const children: { sent: Message[]; owner: ChildOwner; stops: number }[] = []
  const start: StartPeer = (owner) => {
    const child = { sent: [] as Message[], owner, stops: 0 }
    children.push(child)
    return {
      write: (message) => child.sent.push(message),
      end() {},
      stop: async () => {
        child.stops++
      },
      gone: false,
    }
  }
  const open = (ownerKey: string) => {
    const heard: Message[] = []
    const connection = new ConnectionChild(
      start,
      {
        message: (message) => heard.push(message),
        nonJson() {},
        stderr() {},
        failure() {},
        exit() {},
        output: () => undefined,
      },
      handoff,
      logger,
      `Session ${children.length}`,
      ownerKey,
    )
    return { connection, heard, child: children.at(-1)! }
  }
  return { open, lines, children }
}

test("a child left during initialize is never another owner's", async () => {
  const { open, lines } = connections()
  const alice = JSON.stringify(['', 'user:alice'])
  const bob = JSON.stringify(['', 'user:bob'])
  // Alice gives up while her server starts.
  const left = open(alice)
  left.connection.fromClient(initialize(1) as never)
  left.connection.end(true)
  assert.equal(left.child.stops, 0, 'kept for a retry')
  // Bob sends the very same initialize: his own child gets it, and Alice's
  // is still waiting.
  const other = open(bob)
  other.connection.fromClient(initialize(7) as never)
  assert.deepEqual(other.child.sent, [initialize(7)])
  assert.equal(other.child.stops, 0)
  assert.doesNotMatch(lines.join('\n'), /took over/)
  // Alice's retry takes hers over, with her new request id on its answer.
  const retry = open(alice)
  retry.connection.fromClient(initialize(2) as never)
  assert.match(lines.join('\n'), /took over a server/)
  assert.equal(retry.child.stops, 1, "the retry's own child is not needed")
  left.child.owner.message(
    { jsonrpc: '2.0', id: 1, result: {} },
    '{"jsonrpc":"2.0","id":1,"result":{}}',
  )
  assert.deepEqual(retry.heard, [{ jsonrpc: '2.0', id: 2, result: {} }])
  assert.deepEqual(other.heard, [])
})
