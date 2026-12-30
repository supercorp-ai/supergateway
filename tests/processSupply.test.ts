import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { OwnedChildProcesses } from '../src/lib/ownedChildProcesses.js'
import {
  admitOrRefuse,
  admitSession,
  admitRequest,
  localSupply,
  pooledHealth,
  prepareSupplies,
  refuseSession,
  supplyOf,
  suppliesOf,
  type Admission,
} from '../src/lib/processSupply.js'
import { PoolAborted, PoolBusy, RESTART_LIMIT } from '../src/lib/processPool.js'
import type { ChildOwner } from '../src/lib/peer.js'
import { DEFAULT_PROTOCOL_VERSION } from '../src/lib/childInitialization.js'
import type { ProcessOptions } from '../src/config/configTypes.js'

// A server's processes under its settings, driven directly: which process a
// client gets, what it is told, and when a process is kept or let go.

type Message = { [key: string]: any }
const quiet = { info() {}, error() {} }
const peerScript = resolve('tests/helpers/supply-peer.mjs')

function setup(
  t: TestContext,
  processes: ProcessOptions,
  // How long a request waits for room, shorter than the 30 s it waits.
  wait: { queueTimeoutMs?: number } = {},
  env?: Record<string, string>,
) {
  const children = new OwnedChildProcesses(quiet)
  t.after(() => children.close())
  const source = {
    stdioCmd: { command: process.execPath, args: [peerScript], env },
    processes,
  }
  const supply = supplyOf(source, children, quiet)!
  if (wait.queueTimeoutMs !== undefined)
    (supply.pool as any).options.queueTimeoutMs = wait.queueTimeoutMs
  return { supply, children, source }
}

// A client of the server: its peer, what it hears, and how it ended.
function client(
  supply: NonNullable<ReturnType<typeof supplyOf>>,
  admission?: Admission,
) {
  const received: Message[] = []
  const events: string[] = []
  let outputChecks = 0
  // What failed, for each failure: the process, its stdin, ...
  const kinds: string[] = []
  const owner: ChildOwner = {
    message: (message) => received.push(message),
    nonJson: (line) => events.push(`nonJson ${line}`),
    stderr: (text) => events.push(`stderr ${text}`),
    failure: (kind, err) => {
      kinds.push(kind)
      events.push(`failure ${err.message}`)
    },
    exit: () => events.push('exit'),
    output: () => {
      outputChecks++
      return undefined
    },
  }
  const peer = supply.peer(admission)(owner)
  const answer = async (id: unknown) => {
    for (let i = 0; i < 200; i++) {
      const found = received.find((m) => m.id === id && !('method' in m))
      if (found) return found
      await delay(10)
    }
    throw new Error(`no answer to ${id}`)
  }
  return {
    peer,
    received,
    events,
    kinds,
    answer,
    get outputChecks() {
      return outputChecks
    },
  }
}

const initialize = (id: number, name = 'client') => ({
  jsonrpc: '2.0' as const,
  id,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name, version: '1' },
  },
})
const call = (id: number, name: string) => ({
  jsonrpc: '2.0' as const,
  id,
  method: 'tools/call',
  params: { name, arguments: {} },
})
const pidOf = (answer: Message) => answer.result.serverInfo.version as string

test('without settings that need a pool, a server has none', (t) => {
  const children = new OwnedChildProcesses(quiet)
  t.after(() => children.close())
  const command = { command: 'x', args: [] }
  assert.equal(supplyOf({ stdioCmd: command }, children, quiet), undefined)
  assert.equal(
    supplyOf(
      { stdioCmd: command, processes: { processStartTimeout: 5 } },
      children,
      quiet,
    ),
    undefined,
  )
  // A cap needs one, and a server keeps the one it has.
  const source = { stdioCmd: command, processes: { maxProcesses: 2 } }
  const supply = supplyOf(source, children, quiet)
  assert.ok(supply)
  assert.equal(supplyOf(source, children, quiet), supply)
  // Another owner of processes, another supply; a remote server has none.
  const other = new OwnedChildProcesses(quiet)
  t.after(() => other.close())
  assert.notEqual(supplyOf(source, other, quiet), supply)
  assert.equal(localSupply({}, children, quiet), undefined)
  assert.equal(pooledHealth({}, children, quiet), undefined)
  // Nor with settings that would need one: it has no process to run.
  assert.equal(
    localSupply({ processes: { maxProcesses: 1 } }, children, quiet),
    undefined,
  )
  // Each server of an owner has its own.
  const another = { stdioCmd: command, processes: { maxProcesses: 1 } }
  assert.notEqual(supplyOf(another, children, quiet), supply)
  // Supplies are made for a server, or a combined entry's servers, as it
  // starts.
  const own = { stdioCmd: command, processes: { maxProcesses: 1 } }
  const made = suppliesOf(children).length
  prepareSupplies(own, children, quiet)
  assert.equal(suppliesOf(children).length, made + 1)
  assert.equal(suppliesOf(children).at(-1), localSupply(own, children, quiet))
  const member = { stdioCmd: command, processes: { maxProcesses: 1 } }
  const before = suppliesOf(children).length
  prepareSupplies({ combined: { members: [member] } }, children, quiet)
  assert.equal(suppliesOf(children).length, before + 1)
  assert.equal(
    suppliesOf(children).at(-1),
    localSupply(member, children, quiet),
  )
})

test('sequential: a kept process answers the same handshake again; another gets its own', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const first = client(supply, await supply.admit('legacy'))
  first.peer.write(initialize(1))
  const pid = pidOf(await first.answer(1))
  first.peer.write({ jsonrpc: '2.0', method: 'notifications/initialized' })
  first.peer.write(call(2, 'ping'))
  await first.answer(2)
  assert.equal(first.peer.gone, false)
  await first.peer.stop()
  // The same handshake: the same process, its answer given again.
  const second = client(supply, await supply.admit('legacy'))
  second.peer.write(initialize(7))
  assert.equal(pidOf(await second.answer(7)), pid)
  second.peer.write({ jsonrpc: '2.0', method: 'notifications/initialized' })
  second.peer.write(call(8, 'ping'))
  assert.equal((await second.answer(8)).result.content[0].text, pid)
  second.peer.end()
  // Another handshake: another process.
  const third = client(supply, await supply.admit('legacy'))
  third.peer.write(initialize(1, 'someone else'))
  assert.notEqual(pidOf(await third.answer(1)), pid)
  await third.peer.stop()
})

test('sequential: a process that owes anything, or failed, is not kept', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  // A request unanswered.
  const a = client(supply, await supply.admit('legacy'))
  a.peer.write(initialize(1))
  const pid = pidOf(await a.answer(1))
  a.peer.write(call(2, 'hang'))
  await a.peer.stop()
  const b = client(supply, await supply.admit('legacy'))
  b.peer.write(initialize(1))
  const second = pidOf(await b.answer(1))
  assert.notEqual(second, pid)
  // A question of the server's, answered: owes nothing.
  b.peer.write(call(2, 'ask'))
  for (
    let i = 0;
    i < 100 && !b.received.some((m) => m.method === 'roots/list');
    i++
  )
    await delay(10)
  b.peer.write({ jsonrpc: '2.0', id: 'server-ask', result: { roots: [] } })
  await b.answer(2)
  await b.peer.stop()
  const c = client(supply, await supply.admit('legacy'))
  c.peer.write(initialize(1))
  assert.equal(pidOf(await c.answer(1)), second)
  // A crash: what it says before it goes reaches the client.
  c.peer.write(call(2, 'crash'))
  for (let i = 0; i < 100 && !c.events.includes('exit'); i++) await delay(10)
  assert.equal(c.peer.gone, true)
  await c.peer.stop()
})

test('a handshake the server refuses is not kept for the next client', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const a = client(supply, await supply.admit('legacy'))
  // Not an initialize first: the process is bound to no handshake.
  a.peer.write(call(1, 'ping'))
  await a.answer(1)
  a.peer.write({ jsonrpc: '2.0', id: 2, method: 'initialize' } as never)
  await a.peer.stop()
})

test('a kept process that talks while idle is heard by no one, and one that asks is stopped', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const a = client(supply, await supply.admit('legacy'))
  a.peer.write(initialize(1))
  const pid = pidOf(await a.answer(1))
  a.peer.write(call(2, 'chat'))
  await a.answer(2)
  await a.peer.stop()
  await delay(300)
  // It asked while idle: stopped, so the next client gets a new one.
  const b = client(supply, await supply.admit('legacy'))
  b.peer.write(initialize(1))
  assert.notEqual(pidOf(await b.answer(1)), pid)
  assert.equal(
    a.received.some((m) => m.method === 'roots/list'),
    false,
  )
  await b.peer.stop()
})

test('a client let in by its server (a combined one) waits for room, or is told why not', async (t) => {
  const { supply } = setup(
    t,
    { processSharing: 'sequential', maxProcesses: 1 },
    { queueTimeoutMs: 200 },
  )
  const holder = client(supply)
  holder.peer.write(initialize(1))
  await holder.answer(1)
  // No room: its messages wait, then it is refused.
  const waiting = client(supply)
  assert.equal(waiting.peer.gone, false)
  waiting.peer.write(initialize(1))
  for (let i = 0; i < 50 && !waiting.events.includes('exit'); i++)
    await delay(20)
  assert.match(waiting.events[0], /no server process was free within 200 ms/)
  assert.deepEqual(waiting.events.slice(1), ['exit'])
  assert.deepEqual(waiting.kinds, ['process'])
  assert.equal(waiting.peer.gone, true)
  // Room freed while it waits: it gets the process, and what it sent.
  const next = client(supply)
  next.peer.write(initialize(5))
  await holder.peer.stop()
  await next.answer(5)
  // One that leaves before it is let in gives its room back.
  const leaving = client(supply)
  await leaving.peer.stop()
  await next.peer.stop()
  await delay(20)
  const last = client(supply)
  last.peer.write(initialize(9))
  await last.answer(9)
  await last.peer.stop()
})

test('what the server says beside its messages reaches the client', async (t) => {
  const children = new OwnedChildProcesses(quiet)
  t.after(() => children.close())
  const supply = supplyOf(
    {
      stdioCmd: {
        command: process.execPath,
        args: [
          '-e',
          'console.log("not json"); console.error("careful"); setTimeout(() => process.exit(1), 200)',
        ],
      },
      processes: { maxProcesses: 1 },
    },
    children,
    quiet,
  )!
  const a = client(supply, await supply.admit('legacy'))
  a.peer.write(initialize(1))
  for (let i = 0; i < 100 && !a.events.includes('exit'); i++) await delay(10)
  assert.ok(a.events.includes('exit'))
  assert.ok(a.outputChecks > 0)
  assert.ok(a.events.includes('nonJson not json'))
  assert.ok(a.events.some((e) => e.startsWith('stderr careful')))
  // Its process's failures too.
  const b = client(supply, await supply.admit('legacy'))
  b.peer.write(initialize(1))
  ;(supply.pool as any).held.forEach((slot: any) =>
    slot.process.child.emit('error', new Error('broken')),
  )
  assert.ok(b.events.includes('failure broken'))
  await b.peer.stop()
})

test('2026-07-28: a kept process serves the next request; one that owes or failed does not', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const request = async (name: string, admission?: Admission) => {
    const child = supply.modernChild(admission)
    const received: Message[] = []
    const errors: Error[] = []
    child.onmessage = (message) => received.push(message)
    child.onerror = (error) => errors.push(error)
    await child.start()
    await child.send(call(1, name) as never)
    for (let i = 0; i < 50 && !received.length && !errors.length; i++)
      await delay(10)
    return { child, received, errors }
  }
  const a = await request('ping', await supply.admit('modern'))
  const pid = a.received[0].result.content[0].text
  a.child.hold(undefined)
  await a.child.close()
  await a.child.close()
  // Let in as it starts, as a combined server's request is.
  const b = await request('ping')
  assert.equal(b.received[0].result.content[0].text, pid)
  await b.child.finish()
  const c = await request('hang')
  await c.child.close()
  const d = await request('ping')
  assert.notEqual(d.received[0].result.content[0].text, pid)
  await d.child.close()
  await assert.rejects(d.child.send(call(2, 'ping') as never), /closed/)
  // A crash ends the request with an error.
  const e = await request('crash')
  for (let i = 0; i < 50 && !e.errors.length; i++) await delay(10)
  assert.match(e.errors[0].message, /Child exited: code=3/)
  // Closed before it started: its room is given back.
  const never = supply.modernChild(await supply.admit('modern'))
  await never.close()
  // Without listeners it goes quietly.
  const silent = supply.modernChild()
  await silent.start()
  await silent.send(call(1, 'ping') as never)
  await delay(50)
  await silent.send(call(2, 'crash') as never)
  await delay(200)
  // A server that asks anyway (2026-07-28 servers must not): passed on.
  const asking = await request('chat')
  await delay(200)
  assert.ok(asking.received.some((m) => m.method === 'roots/list'))
  await asking.child.close()
})

test('all: sessions share a process; one let in by its server too', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const a = client(supply, await supply.admit('legacy'))
  const b = client(supply)
  a.peer.write(initialize(1))
  b.peer.write(initialize(1))
  assert.equal(pidOf(await a.answer(1)), pidOf(await b.answer(1)))
  const modern = supply.modernChild()
  const heard: Message[] = []
  modern.onmessage = (message) => heard.push(message)
  await modern.start()
  await modern.send(call(3, 'ping') as never)
  for (let i = 0; i < 50 && !heard.length; i++) await delay(10)
  assert.equal(heard[0].id, 3)
  await modern.close()
  supply.abandon(undefined)
})

test('all: a session let in now gets a place on the shared process, past maxProcesses', async (t) => {
  const { supply } = setup(t, { processSharing: 'all', maxProcesses: 1 })
  const first = supply.admitNow('legacy')
  const second = supply.admitNow('legacy')
  // Both on the one process: no room reserved, none to run out of.
  assert.equal(first.reservation, undefined)
  assert.equal(second.reservation, undefined)
  assert.equal(first.lease!.slot, second.lease!.slot)
  supply.abandon(first)
  supply.abandon(second)
})

test('all: a process that keeps stopping turns the server unhealthy, and new clients are refused', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  ;(supply.pool as any).options.backoff = [5]
  const pool = supply.pool as any
  for (let i = 0; i <= 5 && !pool.unhealthy; i++) {
    const before = pool.restarted
    const a = client(supply)
    a.peer.write(initialize(1))
    await a.answer(1).catch(() => {})
    a.peer.write(call(2, 'crash'))
    // Each crash is counted before the next client comes, however slow.
    for (
      let w = 0;
      w < 400 && pool.restarted === before && !pool.unhealthy;
      w++
    )
      await delay(10)
  }
  assert.equal(
    supply.pool.unhealthy,
    true,
    JSON.stringify({
      restarted: pool.restarted,
      restarts: pool.restarts,
      snap: pool.snapshot,
      unhealthy: pool.unhealthy,
    }),
  )
  assert.deepEqual(await supply.health(), {
    ok: false,
    reason: 'the server keeps stopping',
  })
  const refused = client(supply)
  for (let i = 0; i < 100 && !refused.events.includes('exit'); i++)
    await delay(5)
  assert.match(refused.events[0], /keeps stopping/)
  assert.deepEqual(refused.events.slice(1), ['exit'])
  assert.deepEqual(refused.kinds, ['process'])
  assert.equal(refused.peer.gone, true)
  refused.peer.write(initialize(1))
  refused.peer.end()
  await refused.peer.stop()
})

test('all: a key whose process keeps stopping is refused for a while; other keys are served', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const pool = supply.pool as any
  pool.options.backoff = [5]
  pool.options.restartWindowMs = 1500
  const mallory = supply.as({ partition: 'key:mallory', env: { WHO: 'm' } })
  const alice = supply.as({ partition: 'key:alice', env: { WHO: 'a' } })
  let refusal: string | undefined
  for (let i = 0; i <= 5 && !refusal; i++) {
    const before = pool.restarted
    const m = client(mallory)
    await delay(5)
    refusal = m.events.find((event) => /keeps stopping/.test(event))
    if (refusal) break
    m.peer.write(initialize(1))
    await m.answer(1).catch(() => {})
    m.peer.write(call(2, 'crash'))
    for (let w = 0; w < 400 && pool.restarted === before; w++) {
      // The sixth stop gives the key up rather than restarting it.
      if (m.events.includes('exit')) break
      await delay(10)
    }
  }
  const m = client(mallory)
  await delay(5)
  assert.match(m.events[0], /keeps stopping for this client/)
  // The server, and every other key, are fine.
  assert.equal(pool.unhealthy, false)
  assert.deepEqual(await supply.health(), { ok: true })
  const a = client(alice)
  a.peer.write(initialize(1))
  assert.ok((await a.answer(1)).result)
  await a.peer.stop()
  // Once the window has passed, the key is tried again.
  await delay(1600)
  const again = client(mallory)
  again.peer.write(initialize(1))
  assert.ok((await again.answer(1)).result)
  await again.peer.stop()
})

test('all: a restarted process makes its handshake again for its sessions', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  ;(supply.pool as any).options.backoff = [5]
  const a = client(supply)
  a.peer.write(initialize(1))
  const pid = pidOf(await a.answer(1))
  const modern = supply.modernChild()
  await modern.start()
  a.peer.write(call(2, 'crash'))
  await a.answer(2)
  await delay(100)
  a.peer.write(call(3, 'ping'))
  assert.notEqual((await a.answer(3)).result.content[0].text, pid)
  await modern.close()
})

test('health: a free process is probed; with every one busy it counts as answering', async (t) => {
  const { supply } = setup(t, {
    processSharing: 'sequential',
    maxProcesses: 1,
  })
  // A free process: started, asked, and kept.
  assert.deepEqual(await supply.health(), { ok: true })
  const busy = client(supply, await supply.admit('legacy'))
  busy.peer.write(initialize(1))
  await busy.answer(1)
  assert.deepEqual(await supply.health(), { ok: true })
  const health = pooledHealth(
    {
      stdioCmd: { command: process.execPath, args: [peerScript] },
      processes: { processSharing: 'all' },
    },
    new OwnedChildProcesses(quiet),
    quiet,
  )
  assert.ok(health)
  await busy.peer.stop()
})

test('health, all: with every process kept to a key and busy, it counts as answering', async (t) => {
  const { supply } = setup(t, { processSharing: 'all', maxProcesses: 1 })
  const alice = supply.as({ partition: 'key:alice', env: { WHO: 'alice' } })
  const served = client(alice, await alice.admit('legacy'))
  served.peer.write(initialize(1))
  assert.ok((await served.answer(1)).result)
  assert.deepEqual(await supply.health(), { ok: true })
  await served.peer.stop()
})

// A response stand-in for the HTTP helpers.
function response() {
  const handlers: Record<string, () => void> = {}
  const res: any = {
    headersSent: false,
    destroyed: false,
    status: 0,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    setHeader(name: string, value: string) {
      res.headers[name] = value
    },
    status_(code: number) {
      res.status = code
      return res
    },
    json(body: unknown) {
      res.body = body
      return res
    },
    once(event: string, handler: () => void) {
      handlers[event] = handler
    },
    off(event: string) {
      delete handlers[event]
    },
    close: () => handlers.close?.(),
    handlers,
  }
  res.status = (code: number) => {
    res.statusCode = code
    return res
  }
  return res
}

test('a client turned away is told why, if it is still there', async (t) => {
  const { supply } = setup(t, { maxProcesses: 1 }, { queueTimeoutMs: 50 })
  const held = await supply.admit('legacy')
  const busy = response()
  assert.equal(admitSession(supply, busy), undefined)
  assert.equal(busy.statusCode, 503)
  assert.equal(busy.headers['Retry-After'], '1')
  assert.deepEqual(busy.body, {
    jsonrpc: '2.0',
    error: {
      code: -32000,
      message: 'Server: every server process is busy (maxProcesses 1)',
    },
    id: null,
  })
  // Gone already: nobody to tell.
  const gone = response()
  gone.destroyed = true
  assert.equal(admitSession(supply, gone), undefined)
  assert.equal(gone.statusCode, undefined)
  const answered = response()
  answered.headersSent = true
  assert.equal(admitSession(supply, answered), undefined)
  // A request waits, and past the wait is refused, with when to retry.
  const late = response()
  assert.equal(await admitOrRefuse(supply, 'legacy', late), undefined)
  assert.equal(late.headers['Retry-After'], '1')
  // A client that leaves while it waits: refused without a Retry-After.
  const leaving = response()
  const waiting = admitRequest(supply, 'legacy', leaving)
  leaving.close()
  assert.equal(await waiting, undefined)
  assert.equal(leaving.statusCode, 503)
  assert.equal(leaving.headers['Retry-After'], undefined)
  supply.abandon(held)
  // Admitted, the listener is removed.
  const ok = response()
  const admitted = await admitRequest(supply, 'legacy', ok)
  assert.ok(admitted)
  assert.deepEqual(ok.handlers, {})
  supply.abandon(admitted)
  void PoolAborted
  void PoolBusy
})

// A supply whose log lines are kept.
function logged(t: TestContext, processes: ProcessOptions, env = {}) {
  const lines: string[] = []
  const logger = {
    info() {},
    error: (...args: unknown[]) => lines.push(args.map(String).join(' ')),
  }
  const children = new OwnedChildProcesses(quiet)
  t.after(() => children.close())
  const supply = supplyOf(
    {
      stdioCmd: { command: process.execPath, args: [peerScript], env },
      processes,
    },
    children,
    logger,
  )!
  return { supply, lines }
}

test('a kept process started up front that asks before any client is stopped', async (t) => {
  const { supply, lines } = logged(
    t,
    { processSharing: 'sequential', minProcesses: 1 },
    { ASK_AT_START: '1' },
  )
  await delay(300)
  // Asked, and stopped: replaced only after the restart backoff, so a
  // server that always asks at start is not started in a loop.
  assert.equal(supply.pool.size, 0)
  await delay(1200)
  assert.deepEqual(
    lines.filter((line) => /starting it again/.test(line)),
    [
      'Server: the server stopped; starting it again in 1000 ms',
      'Server: the server stopped; starting it again in 2000 ms',
    ],
  )
})

test('what a kept or 2026-07-28 process says beside its messages is logged', async (t) => {
  const { supply, lines } = logged(t, { processSharing: 'sequential' })
  const a = client(supply, await supply.admit('legacy'))
  a.peer.write(initialize(1))
  await a.answer(1)
  a.peer.write(call(2, 'noisy'))
  await a.answer(2)
  // While leased, a session hears it; a bare JSON object and a
  // notification of the server's reach it too.
  for (let i = 0; i < 50 && !a.events.some((e) => e.startsWith('stderr')); i++)
    await delay(10)
  assert.ok(a.events.includes('nonJson not json'))
  await a.peer.stop()
  // While idle, it is logged.
  await delay(200)
  assert.ok(lines.some((line) => /Child non-JSON message: not json/.test(line)))
  assert.ok(lines.some((line) => /Child stderr: careful/.test(line)))
  ;(supply.pool as any).held.forEach((slot: any) =>
    slot.process.child.emit('error', new Error('idle failure')),
  )
  assert.ok(lines.some((line) => /MCP child failed/.test(line)))
  // A 2026-07-28 request's process logs it too.
  const child = supply.modernChild()
  const heard: Message[] = []
  child.onmessage = (message) => heard.push(message)
  let closed = 0
  child.onclose = () => closed++
  child.hold(undefined)
  await assert.rejects(child.send(call(1, 'ping') as never), /closed/)
  await child.start()
  const before = lines.length
  await child.send(call(3, 'noisy') as never)
  await child.send({ jsonrpc: '2.0', method: 'notifications/x' } as never)
  // As long as it takes under load: a fixed wait failed under a full run.
  for (let i = 0; i < 200; i++) {
    if (heard.some((m) => m.method === 'notifications/message')) break
    await delay(25)
  }
  assert.ok(heard.some((m) => m.method === 'notifications/message'))
  // Logged as this request's process says it, not only once it is idle.
  await until(
    () =>
      lines.slice(before).includes('Child non-JSON message: not json') &&
      lines.slice(before).some((line) => /^Child stderr: careful/.test(line)),
  )
  ;(supply.pool as any).held.forEach((slot: any) => {
    slot.process.child.emit('error', new Error('one'))
    slot.process.child.emit('error', new Error('two'))
  })
  assert.equal(closed, 1)
  // Closed before it started, with no admission: nothing to give back.
  const unstarted = supply.modernChild()
  await unstarted.close()
})

test('a refused handshake, an id used twice, and a write the process can no longer take', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const a = client(supply, await supply.admit('legacy'))
  a.peer.write(initialize(1, 'refuse'))
  assert.equal((await a.answer(1)).error.message, 'refused')
  await a.peer.stop()
  const b = client(supply, await supply.admit('legacy'))
  b.peer.write(initialize(1))
  await b.answer(1)
  // The same id again, for a call: the handshake is not taken from it.
  b.peer.write(call(1, 'ping'))
  await delay(50)
  ;(supply.pool as any).held.forEach((slot: any) =>
    slot.process.child.stdin.destroy(),
  )
  b.peer.write(call(2, 'ping'))
  await b.peer.stop()
})

test('admissions given up: a reservation, or a place on a shared process', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const admission = await supply.admit('legacy')
  supply.abandon(admission)
  const exclusive = setup(t, { maxProcesses: 1 }).supply
  exclusive.abandon(await exclusive.admit('legacy'))
  assert.ok(exclusive.admitNow('legacy'))
})

test('all: a 2026-07-28 request sent while the shared process is down fails at once, and the restarted process serves the next', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  // A long gap between the stop and the restart.
  ;(supply.pool as any).options.backoff = [1500]
  const first = supply.modernChild()
  const stopped: Error[] = []
  first.onerror = (error) => stopped.push(error)
  await first.start()
  await first.send(call(1, 'crash') as never)
  for (let i = 0; i < 100 && !stopped.length; i++) await delay(10)
  assert.equal(stopped.length, 1)
  // In the gap: the request is not left waiting for an answer.
  const during = supply.modernChild()
  const heard: Message[] = []
  during.onmessage = (message) => heard.push(message)
  await during.start()
  const started = Date.now()
  await assert.rejects(during.send(call(2, 'ping') as never))
  assert.ok(Date.now() - started < 1000, 'the send waited for the restart')
  assert.deepEqual(heard, [])
  await during.close()
  // Once it is started again, a new request is answered.
  const after = supply.modernChild()
  const answers: Message[] = []
  after.onmessage = (message) => answers.push(message)
  await delay(1700)
  await after.start()
  await after.send(call(3, 'ping') as never)
  for (let i = 0; i < 200 && !answers.length; i++) await delay(10)
  assert.equal(answers[0]?.id, 3)
  await after.close()
})

test('all: a shared process with only 2026-07-28 requests is restarted quietly', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  ;(supply.pool as any).options.backoff = [5]
  const child = supply.modernChild()
  const errors: Error[] = []
  child.onerror = (error) => errors.push(error)
  await child.start()
  await child.send(call(1, 'crash') as never)
  for (let i = 0; i < 50 && !errors.length; i++) await delay(10)
  await delay(50)
  assert.equal(errors.length, 1)
})

test('all: a shared process with only 2026-07-28 requests that keeps stopping is given up on quietly', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  ;(supply.pool as any).options.backoff = [5]
  // Each stop is restarted, until one too many: then it is given up on,
  // with no legacy session on it to tell.
  for (let i = 0; i <= RESTART_LIMIT && !supply.pool.unhealthy; i++) {
    const child = supply.modernChild()
    const errors: Error[] = []
    child.onerror = (error) => errors.push(error)
    await child.start()
    await child.send(call(1, 'crash') as never)
    for (let w = 0; w < 100 && !errors.length; w++) await delay(10)
    await delay(30)
    await child.close()
  }
  assert.equal(supply.pool.unhealthy, true)
  assert.equal(supply.pool.size, 0)
})

test('a 2026-07-28 request closed while it waits for room gives the room back', async (t) => {
  const { supply } = setup(t, { maxProcesses: 1 }, { queueTimeoutMs: 2000 })
  const first = supply.modernChild()
  await first.start()
  const second = supply.modernChild()
  const starting = second.start()
  await delay(20)
  // Its client left while it waited; then the room is freed.
  await second.close()
  await first.close()
  await starting
  await assert.rejects(second.send(call(1, 'ping') as never), /closed/)
  // The process is free for the next.
  const third = supply.modernChild()
  const heard: Message[] = []
  third.onmessage = (message) => heard.push(message)
  await third.start()
  await third.send(call(2, 'ping') as never)
  for (let i = 0; i < 100 && !heard.length; i++) await delay(10)
  assert.equal(heard[0]?.id, 2)
  await third.close()
})

test('a client that leaves while it waits for room gives up its place in the queue', async (t) => {
  const { supply } = setup(t, { maxProcesses: 1 }, { queueTimeoutMs: 5000 })
  const busy = client(supply)
  busy.peer.write(initialize(1))
  await busy.answer(1)
  // Legacy: queued, then gone; the next one may queue in its place.
  const left = client(supply)
  await until(() => supply.pool.queued === 1)
  await left.peer.stop()
  assert.equal(supply.pool.queued, 0)
  const queued = supply.modernChild()
  const starting = queued.start()
  await delay(10)
  // 2026-07-28: queued, then closed; its start ends quietly.
  await queued.close()
  await starting
  const next = client(supply)
  await delay(10)
  assert.deepEqual(next.events, [])
  assert.deepEqual(left.events, [])
  await busy.peer.stop()
  next.peer.write(initialize(1))
  assert.ok((await next.answer(1)).result)
  await next.peer.stop()
})

test('a 2026-07-28 request closed in the moment room comes gives it back', async (t) => {
  const { supply } = setup(t, { maxProcesses: 1 }, { queueTimeoutMs: 2000 })
  const first = supply.modernChild()
  await first.start()
  const second = supply.modernChild()
  const starting = second.start()
  await delay(10)
  // Room comes and the second closes before its start goes on.
  void first.close()
  void second.close()
  await starting
  const third = supply.modernChild()
  await third.start()
  await third.close()
})

test('a legacy client that leaves in the moment room comes gives it back', async (t) => {
  const { supply } = setup(t, { maxProcesses: 1 }, { queueTimeoutMs: 2000 })
  const busy = client(supply)
  busy.peer.write(initialize(1))
  await busy.answer(1)
  const left = client(supply)
  await delay(10)
  // Room comes and the waiting client leaves before it hears of it.
  void busy.peer.stop()
  void left.peer.stop()
  await delay(10)
  const next = client(supply)
  next.peer.write(initialize(1))
  assert.ok((await next.answer(1)).result)
  await next.peer.stop()
})

test('a 2026-07-28 request that waits too long for room fails to start', async (t) => {
  const { supply } = setup(t, { maxProcesses: 1 }, { queueTimeoutMs: 50 })
  const first = supply.modernChild()
  await first.start()
  const second = supply.modernChild()
  await assert.rejects(
    second.start(),
    /no server process was free within 50 ms/,
  )
  await first.close()
})

test("all: a process with the server's own env that keeps stopping refuses only clients with no key or env", async (t) => {
  const children = new OwnedChildProcesses(quiet)
  t.after(() => children.close())
  const supply = supplyOf(
    {
      stdioCmd: {
        command: process.execPath,
        args: [resolve('tests/helpers/needs-token-peer.mjs')],
      },
      processes: { processSharing: 'all' },
    },
    children,
    quiet,
  )!
  const pool = supply.pool as any
  pool.options.backoff = [5]
  // The health probe starts one with the server's env, which has no token.
  assert.equal((await supply.health()).ok, false)
  for (let i = 0; i < 400 && !pool.unhealthy; i++) await delay(10)
  assert.equal(pool.unhealthy, true)
  const plain = client(supply)
  await delay(5)
  assert.match(plain.events[0], /the server keeps stopping; not taking/)
  // A client given its own token is served.
  const alice = supply.as({ partition: 'key:alice', env: { TOKEN: 'a' } })
  const a = client(alice)
  a.peer.write(initialize(1))
  assert.ok((await a.answer(1)).result)
  await a.peer.stop()
})

test('restart counts are kept only within the window', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const pool = supply.pool as any
  pool.options.backoff = [5]
  pool.options.restartWindowMs = 100
  const crash = async (as: typeof supply) => {
    const before = pool.restarted
    const c = client(as)
    c.peer.write(initialize(1))
    await c.answer(1)
    c.peer.write(call(2, 'crash'))
    for (let i = 0; i < 400 && pool.restarted === before; i++) await delay(10)
    await c.peer.stop()
  }
  await crash(supply.as({ partition: 'key:a', env: { WHO: 'a' } }))
  assert.equal(pool.restarts.size, 1)
  // A key given up on, and its time up.
  pool.givenUp.set('key:gone', Date.now() - 1)
  // And one whose time is not up.
  pool.givenUp.set('key:still', Date.now() + 60_000)
  await delay(150)
  await crash(supply.as({ partition: 'key:b', env: { WHO: 'b' } }))
  assert.deepEqual([...pool.restarts.keys()], ['key:b'])
  assert.deepEqual([...pool.givenUp.keys()], ['key:still'])
})

// Polls for what a client should hear before it goes on.
async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await delay(10)
  assert.ok(condition(), 'waited too long')
}

const initialized = {
  jsonrpc: '2.0' as const,
  method: 'notifications/initialized',
}

test('sequential: a kept process is not sent a second handshake, which many servers refuse', async (t) => {
  const { supply } = setup(
    t,
    { processSharing: 'sequential' },
    {},
    { ONE_INITIALIZE: '1' },
  )
  const first = client(supply, await supply.admit('legacy'))
  first.peer.write(initialize(1))
  const pid = pidOf(await first.answer(1))
  first.peer.write(initialized)
  await first.peer.stop()
  const second = client(supply, await supply.admit('legacy'))
  second.peer.write(initialize(7))
  const again = await second.answer(7)
  assert.ok(again.result, JSON.stringify(again))
  assert.equal(pidOf(again), pid)
  second.peer.write(initialized)
  second.peer.write(call(8, 'handshakes'))
  // One initialize, one notifications/initialized: the first client's.
  assert.equal((await second.answer(8)).result.content[0].text, '1 1')
  await second.peer.stop()
})

test('sequential: a refused handshake is asked of the server again, not answered from memory', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  let pid: string | undefined
  for (const id of [1, 2]) {
    const c = client(supply, await supply.admit('legacy'))
    c.peer.write(initialize(id, 'refuse'))
    assert.equal((await c.answer(id)).error?.message, 'refused')
    c.peer.write(call(3, 'ping'))
    const text = (await c.answer(3)).result.content[0].text
    // The same process, kept: it owed nothing.
    if (pid) assert.equal(text, pid)
    pid = text
    await c.peer.stop()
  }
})

test('sequential: a process is not kept while a request of its own is unanswered, or after a failure', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  // It asked the client something the client never answered.
  const a = client(supply, await supply.admit('legacy'))
  a.peer.write(initialize(1))
  const asked = pidOf(await a.answer(1))
  a.peer.write(call(2, 'chat'))
  await a.answer(2)
  await until(() => a.received.some((m) => m.method === 'roots/list'))
  await a.peer.stop()
  const b = client(supply, await supply.admit('legacy'))
  b.peer.write(initialize(1))
  const failing = pidOf(await b.answer(1))
  assert.notEqual(failing, asked)
  // Its process failed, though it is still running.
  ;(supply.pool as any).held.forEach((slot: any) =>
    slot.process.child.emit('error', new Error('broken')),
  )
  assert.ok(b.events.includes('failure broken'))
  await b.peer.stop()
  const c = client(supply, await supply.admit('legacy'))
  c.peer.write(initialize(1))
  assert.notEqual(pidOf(await c.answer(1)), failing)
  await c.peer.stop()
})

test('sequential: a client that ends its input gives back a process that owes nothing', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const a = client(supply, await supply.admit('legacy'))
  a.peer.write(initialize(1))
  const pid = pidOf(await a.answer(1))
  a.peer.end()
  const b = client(supply, await supply.admit('legacy'))
  b.peer.write(initialize(2))
  assert.equal(pidOf(await b.answer(2)), pid)
  await b.peer.stop()
})

test('the sharing of a process is logged as the server starts; without sharing, nothing is', async (t) => {
  for (const [processes, said] of [
    [{ processSharing: 'sequential' }, 'sequential'],
    [{ processSharing: 'all' }, 'all'],
    [{ maxProcesses: 1 }, undefined],
  ] as const) {
    const info: string[] = []
    const children = new OwnedChildProcesses(quiet)
    t.after(() => children.close())
    supplyOf(
      {
        stdioCmd: { command: process.execPath, args: [peerScript] },
        processes,
      },
      children,
      { info: (line: string) => info.push(line), error() {} },
    )
    assert.deepEqual(
      info,
      said
        ? [
            `processSharing "${said}": one server process serves several clients, which share whatever it keeps`,
          ]
        : [],
    )
  }
})

test('all: a place given up lets go of the shared process', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const holders = () =>
    [...(supply.pool as any).held].map((slot: any) => slot.holders)
  supply.abandon(await supply.admit('legacy'))
  // Given up: no client holds the process, which stays for the next.
  assert.deepEqual(holders(), [0])
  // One let in by its server lets go of it as it leaves.
  const joined = client(supply)
  joined.peer.write(initialize(1))
  await joined.answer(1)
  assert.deepEqual(holders(), [1])
  await joined.peer.stop()
  assert.deepEqual(holders(), [0])
})

test('2026-07-28: an admitted request uses its own room, and gives it back if closed unstarted', async (t) => {
  const { supply } = setup(t, { maxProcesses: 1 }, { queueTimeoutMs: 50 })
  const started = supply.modernChild(await supply.admit('modern'))
  await started.start()
  await started.close()
  const unstarted = supply.modernChild(await supply.admit('modern'))
  await unstarted.close()
  // The room is free again: let in at once.
  supply.abandon(await supply.admit('modern'))
})

test('2026-07-28: a kept process serves the next request once one is finished; not once it failed, or still owes', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const request = async (call_: Message) => {
    const child = supply.modernChild()
    const received: Message[] = []
    child.onmessage = (message) => received.push(message)
    child.onerror = () => {}
    await child.start()
    await child.send(call_ as never)
    await until(() => received.length > 0)
    return { child, received, pid: received[0].result?.content[0].text }
  }
  const a = await request(call(1, 'ping'))
  let closed = 0
  a.child.onclose = () => closed++
  await a.child.finish()
  // Over as planned, which is not the process closing on it.
  assert.equal(closed, 0)
  const b = await request(call(1, 'ping'))
  assert.equal(b.pid, a.pid)
  // Failed, though still running.
  ;(supply.pool as any).held.forEach((slot: any) =>
    slot.process.child.emit('error', new Error('broken')),
  )
  const c = await request(call(1, 'ping'))
  assert.notEqual(c.pid, b.pid)
  // The server asks under the id of the request it has not answered: that
  // request is still owed, so the process is not kept.
  await c.child.send({ ...call(2, 'ask'), id: 'server-ask' } as never)
  await until(() => c.received.some((m) => m.method === 'roots/list'))
  await c.child.close()
  const d = await request(call(1, 'ping'))
  assert.notEqual(d.pid, c.pid)
  await d.child.close()
})

test("2026-07-28: a request's hold stops its process's output until it settles", async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const child = supply.modernChild()
  const received: Message[] = []
  child.onmessage = (message) => received.push(message)
  await child.start()
  const [slot] = (supply.pool as any).held
  let caughtUp!: () => void
  child.hold(new Promise<void>((resolve) => (caughtUp = resolve)))
  assert.equal(slot.process.child.stdout.isPaused(), true)
  await child.send(call(1, 'ping') as never)
  caughtUp()
  await until(() => received.length > 0)
  assert.equal(slot.process.child.stdout.isPaused(), false)
  await child.close()
})

test('2026-07-28: a request closed while it waits leaves the queue at once', async (t) => {
  const { supply } = setup(t, { maxProcesses: 1 }, { queueTimeoutMs: 5000 })
  const first = supply.modernChild()
  await first.start()
  const second = supply.modernChild()
  const starting = second.start()
  await until(() => supply.pool.queued === 1)
  await second.close()
  assert.equal(supply.pool.queued, 0)
  await first.close()
  await starting
})

test('all: a session and a client let in by its server share one process; health asks it too', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const session = client(supply, admitSession(supply, response()))
  session.peer.write(initialize(1))
  const pid = pidOf(await session.answer(1))
  const joined = client(supply)
  joined.peer.write(initialize(1))
  assert.equal(pidOf(await joined.answer(1)), pid)
  assert.deepEqual(await supply.health(), { ok: true })
  assert.equal(supply.pool.size, 1)
  await joined.peer.stop()
  await session.peer.stop()
})

test('sequential: a process whose first message was no handshake is not kept as if it made one', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const a = client(supply, await supply.admit('legacy'))
  a.peer.write(call(1, 'ping'))
  await a.answer(1)
  await a.peer.stop()
  // The next client's handshake is the server's own answer, not the call's.
  const b = client(supply, await supply.admit('legacy'))
  b.peer.write(initialize(1))
  assert.ok(pidOf(await b.answer(1)))
  await b.peer.stop()
})

test('sequential: a client that stops after it ended leaves the next client its process', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const a = client(supply, await supply.admit('legacy'))
  a.peer.write(initialize(1))
  const pid = pidOf(await a.answer(1))
  a.peer.end()
  const b = client(supply, await supply.admit('legacy'))
  b.peer.write(initialize(1))
  assert.equal(pidOf(await b.answer(1)), pid)
  // a, done already, is stopped too: b still hears its process.
  await a.peer.stop()
  b.peer.write(call(2, 'ping'))
  assert.equal((await b.answer(2)).result.content[0].text, pid)
  await b.peer.stop()
})

test('2026-07-28: a notification owes nothing, and a second close changes nothing', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  const start = async () => {
    const child = supply.modernChild()
    const received: Message[] = []
    child.onmessage = (message) => received.push(message)
    let closed = 0
    child.onclose = () => closed++
    await child.start()
    return { child, received, closes: () => closed }
  }
  const pidOfCall = async (request: Awaited<ReturnType<typeof start>>) => {
    await request.child.send(call(1, 'ping') as never)
    await until(() => request.received.length > 0)
    return request.received[0].result.content[0].text as string
  }
  const a = await start()
  const pid = await pidOfCall(a)
  await a.child.close()
  // Only a notification: it is kept for the next.
  const b = await start()
  await b.child.send({ jsonrpc: '2.0', method: 'notifications/x' } as never)
  await b.child.close()
  const c = await start()
  assert.equal(await pidOfCall(c), pid)
  // b, closed already, is closed again: c still hears its process.
  await b.child.close()
  assert.equal(b.closes(), 1)
  c.received.length = 0
  assert.equal(await pidOfCall(c), pid)
  await c.child.close()
})

test('a session past maxSessions is refused, and told when to retry', () => {
  const res = response()
  refuseSession(res, 3)
  assert.equal(res.statusCode, 503)
  assert.equal(res.headers['Retry-After'], '1')
  assert.deepEqual(res.body, {
    jsonrpc: '2.0',
    error: {
      code: -32000,
      message: 'The gateway already serves 3 sessions (maxSessions)',
    },
    id: null,
  })
})

test('all: a client that ends its input gives back its place on the shared process', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const a = client(supply, supply.admitNow('legacy'))
  a.peer.write(initialize(1))
  await a.answer(1)
  const [slot] = [...(supply.pool as any).held] as { holders: number }[]
  assert.equal(slot.holders, 1)
  a.peer.end()
  assert.equal(slot.holders, 0)
  await a.peer.stop()
})

test('all: a 2026-07-28 request let in by its server shares the process of those admitted', async (t) => {
  const { supply } = setup(t, { processSharing: 'all' })
  const admitted = supply.modernChild(await supply.admit('modern'))
  // Let in as it starts, as a combined server's request is.
  const joined = supply.modernChild()
  await admitted.start()
  await joined.start()
  assert.equal(supply.pool.size, 1)
  const [slot] = [...(supply.pool as any).held] as { holders: number }[]
  assert.equal(slot.holders, 2)
  // Each gives back its place as it closes.
  await joined.close()
  assert.equal(slot.holders, 1)
  await admitted.close()
  assert.equal(slot.holders, 0)
})

test('health without sharing: the probe makes its handshake at the default version', async (t) => {
  const { supply } = setup(t, { processSharing: 'sequential' })
  assert.deepEqual(await supply.health(), { ok: true })
  // The probe's process is kept, under the handshake it made.
  const [slot] = [...(supply.pool as any).held] as { key: string }[]
  assert.equal(JSON.parse(slot.key).protocolVersion, DEFAULT_PROTOCOL_VERSION)
})
