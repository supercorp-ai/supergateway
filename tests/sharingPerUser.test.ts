import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import express from 'express'
import {
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js'
import { JwtGuard, type InboundJwt } from '../src/lib/inboundAuth.js'
import { forClient, hookedMount, ownerOf } from '../src/lib/hooks.js'
import { OwnedChildProcesses } from '../src/lib/ownedChildProcesses.js'
import { supplyOf, type Admission } from '../src/lib/processSupply.js'
import { GIVEN_UP_MS, SharedProcess } from '../src/lib/sharedProcess.js'
import {
  ProcessPool,
  type PoolProcess,
  type PoolSettings,
} from '../src/lib/processPool.js'
import { DEFAULT_PROTOCOL_VERSION } from '../src/lib/childInitialization.js'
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
// process gets the protocol version it asked for, within the cap.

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
function setup(
  t: TestContext,
  processes: ProcessOptions,
  logger: typeof quiet = quiet,
) {
  const children = new OwnedChildProcesses(quiet)
  t.after(() => children.close())
  const source = {
    stdioCmd: { command: process.execPath, args: [peerScript] },
    processes,
  }
  return { supply: supplyOf(source, children, logger)!, source, children }
}

// What a supply logs, line by line.
const logged = () => {
  const lines: string[] = []
  const line = (...args: unknown[]) => lines.push(args.join(' '))
  return { lines, logger: { info: line, error: line } }
}
const ANOTHER_VERSION = /a client asking for it shares one at another version/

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

test('all: a server that never answers a call given up on has another session asked only once the wait is over', async (t) => {
  const { process, shared, a, b } = await sharedReady()
  enableFakeTimers(t)
  a.send(call(1))
  const aCall = process.last('tools/call')
  await a.peer.stop()
  b.send(call(2))
  // The process is told a left, as always, and never answers a's call.
  assert.deepEqual(process.last('notifications/cancelled').params, {
    requestId: aCall.id,
    reason: 'The client left',
  })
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
  assert.equal(GIVEN_UP_MS, 5_000)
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

test('all: with maxProcesses 1, a client alone gets its version in the one place; beside another, it is served where it is', async (t) => {
  for (const user of [undefined, { partition: 'user:alice', env: {} }]) {
    const { lines, logger } = logged()
    const { supply: whole } = setup(
      t,
      { processSharing: 'all', maxProcesses: 1 },
      logger,
    )
    // Without jwt, the supply itself; with it, a user's view, whose
    // processes are hers (and the pool partitioned).
    const supply = user ? whole.as(user) : whole
    const a = client(supply, supply.admitNow('legacy'))
    a.peer.write(initialize(1, V2))
    const ra = await a.answer(1)
    await a.peer.stop()
    // b is let in on a's process, which made its handshake at V2, and asks
    // for V1: alone on it, it gets a process of V1 in its place.
    const b = client(supply, supply.admitNow('legacy'))
    b.peer.write(initialize(1, V1))
    const rb = await b.answer(1)
    assert.equal(rb.result.protocolVersion, V1)
    assert.notEqual(pidOf(rb), pidOf(ra))
    assert.equal(supply.pool.size, 1)
    assert.equal(
      lines.some((line) => ANOTHER_VERSION.test(line)),
      false,
      'a client given its own version is not logged',
    )
    // c is let in beside b, on its process (the only one there may be),
    // and asks for V2: no room for another, so it is served there, at V1,
    // as with no versions kept apart; never refused.
    const c = client(supply, supply.admitNow('legacy'))
    c.peer.write(initialize(1, V2))
    const rc = await c.answer(1)
    assert.equal(rc.result.protocolVersion, V1)
    assert.equal(pidOf(rc), pidOf(rb))
    assert.deepEqual(c.events, [])
    assert.equal(c.peer.gone, false)
    assert.equal(supply.pool.size, 1)
    // That it is served at another version is logged, once.
    assert.deepEqual(
      lines.filter((line) => ANOTHER_VERSION.test(line)),
      [
        `Server: no server process at protocol version ${V2} could be started (maxProcesses); a client asking for it shares one at another version`,
      ],
    )
    // A call of c's is answered by it.
    c.peer.write({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ping', arguments: {} },
    })
    assert.equal((await c.answer(2)).result.content[0].text, pidOf(rb))
    await b.peer.stop()
    await c.peer.stop()
  }
})

test('all: a client is served where it is when the pool has no process to give it', async (t) => {
  const { lines, logger } = logged()
  const { supply } = setup(t, { processSharing: 'all' }, logger)
  const lease = supply.admitNow('legacy').lease!
  void (supply as any).sharedOf(lease.slot).handshakeFor(V1)
  await supply.pool.close()
  assert.equal((supply as any).versionedLease(lease, V2), lease)
  assert.equal(lines.filter((line) => ANOTHER_VERSION.test(line)).length, 1)
})

test('all: at the cap, a client shares a process that speaks its version before a less busy one that does not', async (t) => {
  const { lines, logger } = logged()
  const { supply } = setup(
    t,
    { processSharing: 'all', maxProcesses: 2 },
    logger,
  )
  const join = async (version: string) => {
    const each = client(supply, supply.admitNow('legacy'))
    each.peer.write(initialize(1, version))
    return { each, pid: pidOf(await each.answer(1)) }
  }
  // Two processes, one at each version; the one at V1 is the busier.
  const c1 = await join(V1)
  const c2 = await join(V2)
  assert.notEqual(c1.pid, c2.pid)
  const c3 = await join(V1)
  const c4 = await join(V2)
  const c5 = await join(V1)
  assert.deepEqual([c3.pid, c4.pid, c5.pid], [c1.pid, c2.pid, c1.pid])
  await c4.each.peer.stop()
  // The next client is let in on the less busy one, at V2, and asks for V1:
  // no room for a process of its own, so it moves to the one at V1.
  const c6 = await join(V1)
  assert.equal(c6.pid, c1.pid)
  const held = [...(supply.pool as any).held] as { holders: number }[]
  assert.deepEqual(
    held.map((slot) => slot.holders),
    [4, 1],
  )
  assert.equal(supply.pool.size, 2)
  assert.equal(
    lines.some((line) => ANOTHER_VERSION.test(line)),
    false,
  )
  for (const { each } of [c1, c2, c3, c5, c6]) await each.peer.stop()
})

test('all: a version no one knows is answered at the latest, by its processes: asking for others starts none', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const base = client(supply, supply.admitNow('legacy'))
  base.peer.write(initialize(1, DEFAULT_PROTOCOL_VERSION))
  const first = await base.answer(1)
  const asked: string[] = []
  for (const version of ['x1', 'x2', '9999-01-01', LATEST_PROTOCOL_VERSION]) {
    const each = client(supply, supply.admitNow('legacy'))
    each.peer.write(initialize(1, version))
    const answer = await each.answer(1)
    assert.equal(answer.result.protocolVersion, LATEST_PROTOCOL_VERSION)
    asked.push(pidOf(answer))
  }
  // One process at the latest for all four, beside the first's.
  assert.equal(new Set(asked).size, 1)
  assert.notEqual(asked[0], pidOf(first))
  assert.equal(supply.pool.size, 2)
})

test('all: a probe before any client makes the handshake at the latest version', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  assert.deepEqual(await supply.health(), { ok: true })
  assert.equal(supply.pool.size, 1)
  const probed = [...(supply.pool as any).held][0].process
  // A client asking for the latest joins the probe's process.
  assert.equal(V1, LATEST_PROTOCOL_VERSION)
  const a = client(supply, supply.admitNow('legacy'))
  a.peer.write(initialize(1, V1))
  const ra = await a.answer(1)
  assert.equal(ra.result.protocolVersion, V1)
  assert.equal(pidOf(ra), String(probed.child.pid))
  assert.equal(supply.pool.size, 1)
  await a.peer.stop()
})

test('all: a ping before the initialize is answered, wherever the initialize moves the client', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const first = client(supply, supply.admitNow('legacy'))
  first.peer.write(initialize(1, V1))
  await first.answer(1)
  const other = client(supply, supply.admitNow('legacy'))
  // A request other than a ping is not answered here: the process it is on
  // answers it.
  other.peer.write(call(77) as never)
  const called = await other.answer(77)
  assert.equal(called.result.content[0].text, pidOf(await first.answer(1)))
  // A notification before it, and a ping-named notification, pass on.
  other.peer.write({ jsonrpc: '2.0', method: 'notifications/x' } as never)
  other.peer.write({ jsonrpc: '2.0', method: 'ping' } as never)
  other.peer.write({ jsonrpc: '2.0', id: 'p1', method: 'ping' } as never)
  // Moved by its initialize to a process of its version.
  other.peer.write(initialize(1, V2))
  assert.deepEqual(await other.answer('p1'), {
    jsonrpc: '2.0',
    id: 'p1',
    result: {},
  })
  assert.equal((await other.answer(1)).result.protocolVersion, V2)
  // After it, a ping goes to the process, which answers.
  other.peer.write({ jsonrpc: '2.0', id: 'p2', method: 'ping' } as never)
  const moved = pidOf(await other.answer(1))
  assert.deepEqual((await other.answer('p2')).result, {
    _meta: { pid: Number(moved) },
  })
  assert.equal(
    other.received.filter((m) => m.id === 'p1').length,
    1,
    'answered once',
  )
  await first.peer.stop()
  await other.peer.stop()
})

// ---------------------------------------------------------------------------
// The pool: protocol versions within the cap, idle ones stopped, and the
// processes started up front used by partitions that need no env.

class Fake implements PoolProcess {
  static next = 1
  readonly pid = Fake.next++
  stopped = false
  private readonly listeners: (() => void)[] = []
  onExit(listener: () => void) {
    this.listeners.push(listener)
  }
  async stop() {
    if (this.stopped) return
    this.stopped = true
    this.listeners.forEach((listener) => listener())
  }
}

function poolOf(settings: Partial<PoolSettings>, shared = true) {
  const spawned: { fake: Fake; env?: Record<string, string> }[] = []
  const pool = new ProcessPool<Fake>({
    spawn: (env) => {
      const fake = new Fake()
      spawned.push({ fake, env })
      return fake
    },
    shared,
    reuse: !shared,
    settings: { min: 0, ...settings },
    logger: quiet,
    label: 'test',
    replaced: () => {},
    lost: () => {},
  })
  return { pool, spawned }
}

test("maxProcesses counts every version's processes with their era's; past it a client shares one", async () => {
  const { pool, spawned } = poolOf({ max: 2 })
  // An idle 2026-07-28 process: another era, never counted or stopped.
  pool.share('modern').release(true)
  const base = pool.share('legacy')
  const a = pool.share('legacy:A')
  assert.equal(a.fresh, true)
  // The era is full: a version with none of its own shares the least busy
  // of the era (nothing started, nothing re-keyed)...
  const b = pool.share('legacy:B')
  assert.equal(b.fresh, false)
  assert.equal(b.slot, base.slot)
  assert.equal(base.slot.key, 'legacy')
  assert.equal(spawned.length, 3)
  // The least busy is the one: A, now the base has two.
  const d = pool.share('legacy:D')
  assert.equal(d.slot, a.slot)
  // ...and one with its own shares it.
  const again = pool.share('legacy:A')
  assert.equal(again.slot, a.slot)
  // Once A's are idle, B takes the place of A's process.
  a.release(true)
  again.release(true)
  d.release(true)
  const b2 = pool.share('legacy:B')
  assert.equal(b2.fresh, true)
  assert.equal(spawned[2].fake.stopped, true)
  assert.equal(spawned[0].fake.stopped, false)
  // A process held only by the client leaving it makes way for that one.
  const c = pool.share('legacy:C', undefined, b2.slot)
  assert.equal(c.fresh, true)
  assert.equal(spawned[3].fake.stopped, true)
  assert.equal(spawned[1].fake.stopped, false)
  // Another era is not this one's: 2026-07-28 still has its own room.
  assert.equal(pool.share('modern').fresh, true)
  await pool.close()
})

test('past the cap, a version with no process of its own shares one of its era that fits it, before the least busy', async () => {
  for (const user of [undefined, { partition: 'user:alice', env: {} }]) {
    const { pool } = poolOf({ max: 2 })
    const base = pool.share('legacy', user)
    const a = pool.share('legacy:A', user)
    pool.share('legacy', user)
    // The base is the busier (two to one), but it fits B.
    const fitsB = (slot: unknown) => slot === base.slot
    assert.equal(pool.share('legacy:B', user, undefined, fitsB).slot, base.slot)
    // None fits C: the least busy it is.
    assert.equal(
      pool.share('legacy:C', user, undefined, () => false).slot,
      a.slot,
    )
    await pool.close()
  }
})

test("a version's process stops once idle; the era's own, and those minProcesses keeps, stay", async (t) => {
  enableFakeTimers(t)
  const { pool, spawned } = poolOf({ min: 1, idleTimeout: 10 })
  pool.prestart()
  // The process started up front, claimed by a version: stopped once idle,
  // and another started up front in its place.
  pool.share('legacy:A').release(true)
  t.mock.timers.tick(9)
  assert.equal(spawned[0].fake.stopped, false)
  t.mock.timers.tick(1)
  assert.equal(spawned[0].fake.stopped, true)
  assert.equal(spawned.length, 2)
  // The era's own process, idle, is kept as always.
  pool.share('legacy').release(true)
  t.mock.timers.tick(60_000)
  assert.equal(spawned[1].fake.stopped, false)
  // A version's process taken again before then stays.
  const b = pool.share('legacy:B')
  b.release(true)
  t.mock.timers.tick(5)
  const again = pool.share('legacy:B')
  t.mock.timers.tick(10)
  assert.equal(again.slot, b.slot)
  assert.equal(spawned[2].fake.stopped, false)
  await pool.close()
})

test('a partition that needs no env of its own uses a process started up front; one that does, never', async (t) => {
  enableFakeTimers(t)
  const user = { partition: 'user:alice', env: {} }
  const hooked = { partition: 'env:x', env: { WHO: 'x' } }
  // Shared: a client of the hook's env gets a process started with it...
  const shared = poolOf({ min: 1, max: 2 })
  shared.pool.prestart()
  const theirs = shared.pool.share('legacy', hooked)
  assert.equal(theirs.fresh, true)
  assert.deepEqual(shared.spawned[1].env, { WHO: 'x' })
  // ...and the user the warm one, kept to her from then on.
  const hers = shared.pool.share('legacy', user)
  assert.equal(hers.fresh, false)
  assert.equal(hers.slot.process, shared.spawned[0].fake)
  const twice = shared.pool.share('legacy', user)
  assert.equal(twice.slot, hers.slot)
  // Hers now: once idle, it stops as a partition's does, and once fewer
  // than minProcesses run, a new one is started up front.
  theirs.release(true)
  hers.release(true)
  twice.release(true)
  t.mock.timers.tick(60_000)
  assert.equal(shared.spawned[0].fake.stopped, true)
  assert.equal(shared.spawned[1].fake.stopped, true)
  assert.equal(shared.spawned.length, 3)
  assert.equal(shared.spawned[2].env, undefined)
  // Leased (sequential): the same.
  const leased = poolOf({ min: 1, max: 2 }, false)
  leased.pool.prestart()
  const hooks = (await leased.pool.reserve()).bind('h', hooked)
  assert.equal(hooks.fresh, true)
  assert.deepEqual(leased.spawned[1].env, { WHO: 'x' })
  const mine = (await leased.pool.reserve()).bind('h', user)
  assert.equal(mine.fresh, false)
  assert.equal(mine.slot.process, leased.spawned[0].fake)
  mine.release(true)
  // Kept for her handshake, and hers alone.
  const back = (await leased.pool.reserve()).bind('h', user)
  assert.equal(back.slot, mine.slot)
  await shared.pool.close()
  await leased.pool.close()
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
