import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { SharedProcess } from '../src/lib/sharedProcess.js'
import type { ServerProcess } from '../src/lib/serverProcess.js'
import type { ChildOwner } from '../src/lib/peer.js'

// The routing rules of a process every session shares, with a stand-in
// process: what each session sends, how it reaches the process, and where
// what the process says goes.

type Message = { [key: string]: any }

class FakeProcess {
  written: Message[] = []
  owner!: ChildOwner
  async write(message: Message) {
    this.written.push(message)
  }
  hold() {}
  /** The process says `message`. */
  say(message: Message) {
    this.owner.message(message, JSON.stringify(message))
  }
  /** The last request it was sent with this method. */
  last(method: string) {
    return [...this.written].reverse().find((m) => m.method === method)!
  }
}

const quiet = { info() {}, error() {} }

function sessionOf(shared: SharedProcess) {
  const received: Message[] = []
  let exits = 0
  const owner: ChildOwner = {
    message: (message) => received.push(message),
    nonJson() {},
    stderr() {},
    failure() {},
    exit: () => exits++,
    output: () => undefined,
  }
  let left = 0
  const peer = shared.join(owner, () => left++)
  return {
    peer,
    received,
    get exited() {
      return exits > 0
    },
    get exits() {
      return exits
    },
    get left() {
      return left
    },
    send: (message: Message) => peer.write(message as never),
    answer: (id: unknown) => received.find((m) => m.id === id),
  }
}

const initialize = (id: number, version = '2025-06-18') => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: {
    protocolVersion: version,
    capabilities: { roots: {}, sampling: {} },
    clientInfo: { name: 'client', version: '1' },
  },
})

// A shared process that has made its handshake, and sessions on it.
async function ready(capabilities: object = { logging: {} }) {
  const process = new FakeProcess()
  const shared = new SharedProcess(process as unknown as ServerProcess, quiet)
  const a = sessionOf(shared)
  const b = sessionOf(shared)
  a.send(initialize(1))
  b.send(initialize(1, '2024-11-05'))
  const handshake = process.last('initialize')
  process.say({
    jsonrpc: '2.0',
    id: handshake.id,
    result: {
      protocolVersion: '2025-06-18',
      capabilities,
      serverInfo: { name: 'shared', version: '1' },
    },
  })
  await delay(1)
  return { process, shared, a, b }
}

test('one handshake, the gateway own, answers every session', async () => {
  const { process, a, b, shared } = await ready()
  assert.equal(shared['held'].length, 0)
  const handshakes = process.written.filter((m) => m.method === 'initialize')
  assert.equal(handshakes.length, 1)
  assert.match(handshakes[0].id, /^sg:init\d+$/)
  assert.deepEqual(
    process.written.map((m) => [m.jsonrpc, m.method]),
    [
      ['2.0', 'initialize'],
      ['2.0', 'notifications/initialized'],
    ],
  )
  // A repeated answer must not initialize the process twice.
  process.say({ jsonrpc: '2.0', id: handshakes[0].id, result: {} })
  assert.equal(process.written.length, 2)
  assert.deepEqual(handshakes[0].params.capabilities, {})
  assert.equal(handshakes[0].params.clientInfo.name, 'supergateway')
  assert.equal(handshakes[0].params.protocolVersion, '2025-06-18')
  // Each session gets the answer under its own id; initialized goes once.
  assert.equal(a.answer(1).result.serverInfo.name, 'shared')
  assert.equal(b.answer(1).result.serverInfo.name, 'shared')
  a.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  assert.equal(
    process.written.filter((m) => m.method === 'notifications/initialized')
      .length,
    1,
  )
})

test('messages before the handshake wait for it', async () => {
  const process = new FakeProcess()
  const shared = new SharedProcess(process as unknown as ServerProcess, quiet)
  const a = sessionOf(shared)
  a.send(initialize(1))
  a.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(
    process.written.filter((m) => m.method === 'tools/list').length,
    0,
  )
  process.say({
    jsonrpc: '2.0',
    id: process.last('initialize').id,
    result: { protocolVersion: '2025-06-18', capabilities: {} },
  })
  assert.equal(
    process.written.filter((m) => m.method === 'tools/list').length,
    1,
  )
})

test('requests are renumbered, and answered under their own ids', async () => {
  const { process, a, b } = await ready()
  a.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} })
  b.send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} })
  const [toA, toB] = process.written.filter((m) => m.method === 'tools/call')
  assert.notEqual(toA.id, toB.id)
  assert.match(String(toA.id), /^sg:/)
  process.say({ jsonrpc: '2.0', id: toB.id, result: { for: 'b' } })
  process.say({ jsonrpc: '2.0', id: toA.id, result: { for: 'a' } })
  assert.equal(a.answer(7).result.for, 'a')
  assert.equal(b.answer(7).result.for, 'b')
  // An answer to nothing goes nowhere.
  process.say({ jsonrpc: '2.0', id: 'sg:999', result: {} })
})

test('progress tokens are renumbered, and progress reaches its own session', async () => {
  const { process, a, b } = await ready()
  a.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { _meta: { progressToken: 'p' } },
  })
  b.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { _meta: { progressToken: 'p' } },
  })
  const [toA, toB] = process.written.filter((m) => m.method === 'tools/call')
  assert.notEqual(
    toA.params._meta.progressToken,
    toB.params._meta.progressToken,
  )
  // Never spelled as one of the gateway's request ids.
  assert.match(toA.params._meta.progressToken, /^sg:p\d+$/)
  assert.match(toA.id, /^sg:\d+$/)
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: toB.params._meta.progressToken, progress: 1 },
  })
  const progressOf = (s: typeof a) =>
    s.received.filter((m) => m.method === 'notifications/progress')
  assert.equal(progressOf(a).length, 0)
  assert.equal(progressOf(b)[0].params.progressToken, 'p')
  // Done: later progress for it goes nowhere.
  process.say({ jsonrpc: '2.0', id: toB.id, result: {} })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: toB.params._meta.progressToken, progress: 2 },
  })
  assert.equal(progressOf(b).length, 1)
})

test('a session cancels only its own requests', async () => {
  const { process, a, b } = await ready()
  a.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  a.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {} })
  const sent = process.last('tools/call')
  b.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 3 },
  })
  assert.equal(
    process.written.filter((m) => m.method === 'notifications/cancelled')
      .length,
    0,
  )
  a.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 3, reason: 'no' },
  })
  const cancel = process.last('notifications/cancelled')
  assert.equal(cancel.params.requestId, sent.id)
  // Cancelled, it is over: a late answer goes nowhere, and once the other
  // is answered too, a is busy with nothing.
  process.say({ jsonrpc: '2.0', id: sent.id, result: {} })
  assert.equal(a.answer(3), undefined)
  process.say({ jsonrpc: '2.0', id: process.last('tools/list').id, result: {} })
  process.say({ jsonrpc: '2.0', id: 90, method: 'roots/list' })
  assert.match(
    process.written.find((m) => m.id === 90)!.error.message,
    /no single client to ask/,
  )
})

test('what the process asks goes to the one session with a request in flight', async () => {
  const { process, a, b } = await ready()
  // None in flight: the process is told there is no one to ask.
  process.say({ jsonrpc: '2.0', id: 50, method: 'sampling/createMessage' })
  const refused = process.written.find((m) => m.id === 50)!
  assert.equal(refused.jsonrpc, '2.0')
  assert.equal(refused.error.code, -32603)
  assert.match(refused.error.message, /no single client to ask/)
  // One in flight: it goes there, and its answer back to the process.
  a.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })
  process.say({
    jsonrpc: '2.0',
    id: 51,
    method: 'elicitation/create',
    params: { elicitationId: 'e1' },
  })
  assert.equal(a.answer(51).method, 'elicitation/create')
  assert.equal(b.answer(51), undefined)
  // Another session can't answer it for it.
  b.send({ jsonrpc: '2.0', id: 51, result: { action: 'accept' } })
  assert.equal(process.written.filter((m) => m.id === 51).length, 0)
  a.send({ jsonrpc: '2.0', id: 51, result: { action: 'accept' } })
  assert.equal(process.written.filter((m) => m.id === 51).length, 1)
  // Answered once: a second answer is not passed on.
  a.send({ jsonrpc: '2.0', id: 51, result: { action: 'accept' } })
  assert.equal(process.written.filter((m) => m.id === 51).length, 1)
  // Its completion goes to the same session.
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/elicitation/complete',
    params: { elicitationId: 'e1' },
  })
  assert.equal(
    a.received.filter((m) => m.method === 'notifications/elicitation/complete')
      .length,
    1,
  )
  // Two in flight: no one to ask.
  b.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} })
  process.say({ jsonrpc: '2.0', id: 52, method: 'roots/list' })
  assert.ok(process.written.find((m) => m.id === 52)!.error)
  // A ping is answered here.
  process.say({ jsonrpc: '2.0', id: 53, method: 'ping' })
  assert.deepEqual(
    process.written.find((m) => m.id === 53),
    { jsonrpc: '2.0', id: 53, result: {} },
  )
  // The process gives up on something it asked: the session hears.
  a.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: {} })
  process.say({ jsonrpc: '2.0', id: process.last('tools/call').id, result: {} })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 51 },
  })
})

test('subscriptions are counted, and updates go only to subscribers', async () => {
  const { process, a, b } = await ready()
  const subscribe = (s: typeof a, id: number) =>
    s.send({
      jsonrpc: '2.0',
      id,
      method: 'resources/subscribe',
      params: { uri: 'file:///x' },
    })
  subscribe(a, 1)
  const first = process.last('resources/subscribe')
  process.say({ jsonrpc: '2.0', id: first.id, result: {} })
  subscribe(b, 2)
  await delay(1)
  // The process was subscribed once; b was answered here.
  assert.equal(
    process.written.filter((m) => m.method === 'resources/subscribe').length,
    1,
  )
  assert.deepEqual(b.answer(2).result, {})
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/resources/updated',
    params: { uri: 'file:///x' },
  })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/resources/updated',
    params: { uri: 'file:///y' },
  })
  const updates = (s: typeof a) =>
    s.received.filter((m) => m.method === 'notifications/resources/updated')
  assert.equal(updates(a).length, 1)
  assert.equal(updates(b).length, 1)
  // The process is unsubscribed only with the last one.
  a.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/unsubscribe',
    params: { uri: 'file:///x' },
  })
  await delay(1)
  assert.deepEqual(a.answer(3), { jsonrpc: '2.0', id: 3, result: {} })
  assert.equal(
    process.written.filter((m) => m.method === 'resources/unsubscribe').length,
    0,
  )
  b.peer.stop()
  const unsubscribes = process.written.filter(
    (m) => m.method === 'resources/unsubscribe',
  )
  assert.equal(unsubscribes.length, 1)
  assert.deepEqual(unsubscribes[0], {
    jsonrpc: '2.0',
    id: unsubscribes[0].id,
    method: 'resources/unsubscribe',
    params: { uri: 'file:///x' },
  })
  // The gateway's own request, told apart from the sessions'.
  assert.match(unsubscribes[0].id, /^sg:own\d+$/)
  // Subscribed again later: the process is subscribed again.
  subscribe(a, 5)
  assert.equal(
    process.written.filter((m) => m.method === 'resources/subscribe').length,
    2,
  )
  // A refused subscription counts nobody.
  subscribe(a, 4)
  process.say({
    jsonrpc: '2.0',
    id: process.last('resources/subscribe').id,
    error: { code: -32602, message: 'no' },
  })
})

test('each session has its own log level, and a log message goes where it can', async () => {
  const { process, a, b } = await ready()
  a.send({
    jsonrpc: '2.0',
    id: 11,
    method: 'logging/setLevel',
    params: { level: 'error' },
  })
  b.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'logging/setLevel',
    params: { level: 'debug' },
  })
  await delay(1)
  assert.deepEqual(a.answer(11), { jsonrpc: '2.0', id: 11, result: {} })
  // The process sends at the most verbose asked.
  assert.equal(process.last('logging/setLevel').params.level, 'debug')
  // Asked again at the same: nothing new for the process.
  const sets = () =>
    process.written.filter((m) => m.method === 'logging/setLevel').length
  const before = sets()
  b.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'logging/setLevel',
    params: { level: 'debug' },
  })
  assert.equal(sets(), before)
  const log = (level: string) =>
    process.say({
      jsonrpc: '2.0',
      method: 'notifications/message',
      params: { level, data: 'x' },
    })
  // Nobody in flight: nobody to give it to.
  log('error')
  const logs = (s: typeof a) =>
    s.received.filter((m) => m.method === 'notifications/message')
  assert.equal(logs(a).length + logs(b).length, 0)
  // a in flight: a gets what it asked for, and not below.
  a.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {} })
  log('info')
  log('error')
  log('critical')
  assert.deepEqual(
    logs(a).map((m) => m.params.level),
    ['error', 'critical'],
  )
  // Any other notification of the process's goes the same way.
  process.say({ jsonrpc: '2.0', method: 'notifications/custom' })
  assert.equal(
    a.received.filter((m) => m.method === 'notifications/custom').length,
    1,
  )
})

test('every level of the protocol can be set, and no other', async () => {
  const { process, a } = await ready()
  const levels = [
    'debug',
    'info',
    'notice',
    'warning',
    'error',
    'critical',
    'alert',
    'emergency',
  ]
  levels.forEach((level, i) =>
    a.send({
      jsonrpc: '2.0',
      id: 100 + i,
      method: 'logging/setLevel',
      params: { level },
    }),
  )
  a.send({
    jsonrpc: '2.0',
    id: 99,
    method: 'logging/setLevel',
    params: { level: 'verbose' },
  })
  await delay(1)
  levels.forEach((_level, i) =>
    assert.deepEqual(a.answer(100 + i), {
      jsonrpc: '2.0',
      id: 100 + i,
      result: {},
    }),
  )
  assert.deepEqual(a.answer(99), {
    jsonrpc: '2.0',
    id: 99,
    error: { code: -32602, message: 'Invalid log level: verbose' },
  })
  // The last level asked, the least verbose, is the one the process is at.
  assert.equal(process.last('logging/setLevel').params.level, 'emergency')
})

test('a process that takes no log level is sent none', async () => {
  const { process, a } = await ready({})
  a.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'logging/setLevel',
    params: { level: 'debug' },
  })
  assert.equal(
    process.written.filter((m) => m.method === 'logging/setLevel').length,
    0,
  )
})

test('a session that never sets a level hears every log message', async () => {
  const { process, a } = await ready()
  a.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {} })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/message',
    params: { level: 'debug', data: 'x' },
  })
  assert.equal(
    a.received.filter((m) => m.method === 'notifications/message').length,
    1,
  )
})

test('list changes go to every session', async () => {
  const { process, a, b } = await ready()
  for (const kind of ['tools', 'prompts', 'resources']) {
    const method = `notifications/${kind}/list_changed`
    process.say({ jsonrpc: '2.0', method })
    for (const s of [a, b])
      assert.equal(s.received.filter((m) => m.method === method).length, 1)
  }
})

test('an ordinary result with a tasks field is delivered intact', async () => {
  const { process, a, shared } = await ready()
  a.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} })
  const result = { tasks: [{ taskId: 'data' }] }
  process.say({ jsonrpc: '2.0', id: process.last('tools/call').id, result })
  assert.deepEqual(a.answer(2).result, result)
  assert.equal(shared['tasks'].size, 0)
  assert.equal(shared['subscribers'].size, 0)
})

test('tasks belong to the session that started them', async () => {
  const { process, a, b } = await ready()
  a.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { task: {} } })
  process.say({
    jsonrpc: '2.0',
    id: process.last('tools/call').id,
    result: { task: { taskId: 't1' } },
  })
  b.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tasks/get',
    params: { taskId: 't1' },
  })
  await delay(1)
  assert.deepEqual(b.answer(2), {
    jsonrpc: '2.0',
    id: 2,
    error: { code: -32602, message: 'No such task' },
  })
  a.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tasks/get',
    params: { taskId: 't1' },
  })
  assert.equal(process.last('tasks/get').params.taskId, 't1')
  // The list each session gets is of its own tasks.
  b.send({ jsonrpc: '2.0', id: 4, method: 'tasks/list' })
  process.say({
    jsonrpc: '2.0',
    id: process.last('tasks/list').id,
    result: { tasks: [{ taskId: 't1' }, { taskId: 't2' }] },
  })
  assert.deepEqual(b.answer(4).result.tasks, [])
  a.send({ jsonrpc: '2.0', id: 6, method: 'tasks/list' })
  process.say({
    jsonrpc: '2.0',
    id: process.last('tasks/list').id,
    result: { tasks: [{ taskId: 't1' }, { taskId: 't2' }] },
  })
  assert.deepEqual(a.answer(6).result.tasks, [{ taskId: 't1' }])
  // A task's status goes to its owner, even while another session is the
  // only one busy; one for a task nobody started goes nowhere.
  b.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {} })
  const status = (taskId: string) => ({
    jsonrpc: '2.0',
    method: 'notifications/tasks/status',
    params: { taskId, status: 'completed' },
  })
  process.say(status('t1'))
  process.say(status('t9'))
  const statuses = (s: typeof a) =>
    s.received
      .filter((m) => m.method === 'notifications/tasks/status')
      .map((m) => m.params.taskId)
  assert.deepEqual(statuses(a), ['t1'])
  assert.deepEqual(statuses(b), [])
})

test("a task id from a stopped process is no one's on the next", async () => {
  const { process, shared, a, b } = await ready()
  a.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { task: {} } })
  process.say({
    jsonrpc: '2.0',
    id: process.last('tools/call').id,
    result: { task: { taskId: '1' } },
  })
  process.owner.exit(1, null)
  const next = new FakeProcess()
  shared.replaced(next as unknown as ServerProcess)
  next.say({
    jsonrpc: '2.0',
    id: next.last('initialize').id,
    result: { protocolVersion: '2025-06-18', capabilities: {} },
  })
  // The next process numbers its tasks from 1 again, for b.
  b.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { task: {} } })
  // a asks for "its" task before b's is answered.
  a.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'tasks/get',
    params: { taskId: '1' },
  })
  await delay(1)
  assert.equal(a.answer(3).error.message, 'No such task')
})

test('roots changes and other notifications from a session', async () => {
  const { process, a } = await ready()
  a.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' })
  a.send({ jsonrpc: '2.0', method: 'notifications/custom' })
  assert.equal(
    process.written.filter(
      (m) => m.method === 'notifications/roots/list_changed',
    ).length,
    0,
  )
  assert.equal(
    process.last('notifications/custom').method,
    'notifications/custom',
  )
})

test('a session that leaves cancels what it had in flight', async () => {
  const { process, a, b } = await ready()
  a.send({
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: { _meta: { progressToken: 'p' } },
  })
  const sent = process.last('tools/call')
  // The process asks a a question, then a leaves.
  process.say({ jsonrpc: '2.0', id: 60, method: 'roots/list' })
  await a.peer.stop()
  await a.peer.stop()
  assert.equal(a.left, 1)
  assert.deepEqual(process.last('notifications/cancelled'), {
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: sent.id, reason: 'The client left' },
  })
  // What it was owed goes nowhere.
  process.say({ jsonrpc: '2.0', id: sent.id, result: {} })
  a.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(a.answer(21), undefined)
  // b is unaffected, and ending b by end() leaves it too.
  b.peer.end()
  assert.equal(b.left, 1)
  assert.equal(b.peer.gone, false)
})

test('a process that stops fails what was in flight, and is set up again once replaced', async () => {
  const { process, shared, a } = await ready()
  a.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'resources/subscribe',
    params: { uri: 'file:///x' },
  })
  process.say({
    jsonrpc: '2.0',
    id: process.last('resources/subscribe').id,
    result: {},
  })
  a.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'logging/setLevel',
    params: { level: 'info' },
  })
  a.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {} })
  process.owner.exit(1, null)
  assert.match(a.answer(3).error.message, /shared server process stopped/)
  assert.equal(shared['outbound'].size, 0)
  assert.equal(shared['own'].size, 0)
  assert.equal(shared['handshake'], undefined)
  assert.equal(shared['busySession'](), undefined)
  // Until it is replaced, what a session sends waits.
  a.send({ jsonrpc: '2.0', id: 4, method: 'tools/list' })
  const replacement = new FakeProcess()
  shared.replaced(replacement as unknown as ServerProcess)
  const handshake = replacement.last('initialize')
  assert.equal(handshake.params.protocolVersion, '2025-06-18')
  replacement.say({
    jsonrpc: '2.0',
    id: handshake.id,
    result: { protocolVersion: '2025-06-18', capabilities: { logging: {} } },
  })
  const methods = replacement.written.map((m) => m.method)
  assert.deepEqual(methods.slice(1), [
    'notifications/initialized',
    'resources/subscribe',
    'logging/setLevel',
    'tools/list',
  ])
  const again = replacement.last('resources/subscribe')
  assert.deepEqual(again, {
    jsonrpc: '2.0',
    id: again.id,
    method: 'resources/subscribe',
    params: { uri: 'file:///x' },
  })
})

test('a stopped process leaves no session routing behind', async () => {
  const { process, a, shared } = await ready()
  a.send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { _meta: { progressToken: 'mine' } },
  })
  process.say({
    jsonrpc: '2.0',
    method: 'elicitation/create',
    id: 31,
    params: { elicitationId: 'old' },
  })
  const cancel = {
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 31 },
  }
  process.say(cancel)
  process.say(cancel)
  assert.equal(a.received.filter((m) => m.method === cancel.method).length, 1)
  process.say({ jsonrpc: '2.0', method: 'sampling/createMessage', id: 32 })
  assert.equal(shared['asked'].size, 1)
  assert.equal(shared['progress'].size, 1)
  assert.equal(shared['elicitations'].size, 1)
  process.owner.exit(1, null)
  assert.equal(shared['asked'].size, 0)
  assert.equal(shared['progress'].size, 0)
  assert.equal(shared['elicitations'].size, 0)
})

test('a process stopped before its handshake waits for a session to make it', async () => {
  const process = new FakeProcess()
  const shared = new SharedProcess(process as unknown as ServerProcess, quiet)
  process.owner.exit(null, 'SIGKILL')
  const replacement = new FakeProcess()
  shared.replaced(replacement as unknown as ServerProcess)
  assert.equal(replacement.written.length, 0)
})

test('a session that initializes while the process is down is answered once it is replaced', async () => {
  const { process, shared } = await ready()
  process.owner.exit(1, null)
  // Between the stop and the restart: nothing goes to the stopped process.
  const c = sessionOf(shared)
  c.send(initialize(7))
  assert.equal(
    process.written.filter((m) => m.method === 'initialize').length,
    1,
  )
  const replacement = new FakeProcess()
  shared.replaced(replacement as unknown as ServerProcess)
  const handshake = replacement.last('initialize')
  replacement.say({
    jsonrpc: '2.0',
    id: handshake.id,
    result: { protocolVersion: '2025-06-18', capabilities: {} },
  })
  await delay(0)
  assert.equal(c.answer(7).result.protocolVersion, '2025-06-18')
  // Its requests reach the new process.
  c.send({ jsonrpc: '2.0', id: 8, method: 'tools/list' })
  assert.ok(replacement.last('tools/list'))
})

test('a handshake cut off by a stop is made again on the replacement', async () => {
  const process = new FakeProcess()
  const shared = new SharedProcess(process as unknown as ServerProcess, quiet)
  const a = sessionOf(shared)
  a.send(initialize(1))
  assert.equal(shared['own'].size, 1)
  process.owner.exit(1, null)
  assert.equal(shared['own'].size, 0)
  const replacement = new FakeProcess()
  shared.replaced(replacement as unknown as ServerProcess)
  const handshake = replacement.last('initialize')
  assert.ok(handshake)
  replacement.say({
    jsonrpc: '2.0',
    id: handshake.id,
    result: { protocolVersion: '2025-06-18', capabilities: {} },
  })
  await delay(0)
  assert.equal(a.answer(1).result.protocolVersion, '2025-06-18')
})

test('a request failed when its process stops is not run on a later one', async () => {
  const { process, shared, a } = await ready()
  process.owner.exit(1, null)
  // Held while the process is down.
  a.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} })
  a.send({ jsonrpc: '2.0', method: 'notifications/custom' })
  const second = new FakeProcess()
  shared.replaced(second as unknown as ServerProcess)
  // It stops again before answering its handshake: the call fails.
  second.owner.exit(1, null)
  assert.match(a.answer(2).error.message, /shared server process stopped/)
  const third = new FakeProcess()
  shared.replaced(third as unknown as ServerProcess)
  third.say({
    jsonrpc: '2.0',
    id: third.last('initialize').id,
    result: { protocolVersion: '2025-06-18', capabilities: {} },
  })
  assert.deepEqual(
    third.written.map((m) => m.method),
    ['initialize', 'notifications/initialized'],
  )
})

test('a process given up on ends every session, once', async () => {
  const { shared, a, b } = await ready()
  shared.lost()
  shared.lost()
  assert.equal(a.exits, 1)
  assert.equal(b.exits, 1)
  assert.equal(a.peer.gone, true)
  // A session that left hears nothing more.
  a.peer.stop()
  a.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
})

test('the process output that is not a message is logged', async () => {
  const lines: string[] = []
  const process = new FakeProcess()
  new SharedProcess(process as unknown as ServerProcess, {
    info() {},
    error: (...args: unknown[]) => lines.push(args.join(' ')),
  })
  process.owner.nonJson('garbage')
  process.owner.stderr('warning')
  process.owner.failure('stdin', new Error('broken pipe'))
  assert.equal(process.owner.output(), undefined)
  assert.deepEqual(lines, [
    'Child non-JSON: garbage',
    'Child stderr: warning',
    'Shared server process failure: Error: broken pipe',
  ])
})

test('an initialize answered after a newer one is not delivered twice', async () => {
  const process = new FakeProcess()
  const shared = new SharedProcess(process as unknown as ServerProcess, quiet)
  const a = sessionOf(shared)
  a.send(initialize(1))
  a.send(initialize(2))
  process.say({
    jsonrpc: '2.0',
    id: process.last('initialize').id,
    result: { protocolVersion: '2025-06-18', capabilities: {} },
  })
  await delay(1)
  assert.equal(a.answer(1), undefined)
  assert.ok(a.answer(2))
})

test('a handshake the process refuses is the answer every session gets', async () => {
  const process = new FakeProcess()
  const shared = new SharedProcess(process as unknown as ServerProcess, quiet)
  const a = sessionOf(shared)
  a.send(initialize(1))
  process.say({
    jsonrpc: '2.0',
    id: process.last('initialize').id,
    error: { code: -32602, message: 'unsupported' },
  })
  await delay(1)
  assert.equal(a.answer(1).error.message, 'unsupported')
  // It advertised nothing, so it takes no log level.
  a.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'logging/setLevel',
    params: { level: 'debug' },
  })
  assert.equal(
    process.written.filter((m) => m.method === 'logging/setLevel').length,
    0,
  )
})

test('a write the process can no longer take is let go', async () => {
  const process = new FakeProcess()
  process.write = async () => {
    throw new Error('EPIPE')
  }
  const shared = new SharedProcess(process as unknown as ServerProcess, quiet)
  const a = sessionOf(shared)
  a.send(initialize(1))
  process.say({ jsonrpc: '2.0', id: 'sg:init1', result: { capabilities: {} } })
  a.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  await delay(1)
})

test('levels: the least verbose stays out, and one set before the handshake waits for it', async () => {
  const process = new FakeProcess()
  const shared = new SharedProcess(process as unknown as ServerProcess, quiet)
  const a = sessionOf(shared)
  const b = sessionOf(shared)
  a.send(initialize(1))
  a.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'logging/setLevel',
    params: { level: 'debug' },
  })
  b.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'logging/setLevel',
    params: { level: 'error' },
  })
  assert.equal(
    process.written.filter((m) => m.method === 'logging/setLevel').length,
    0,
  )
  process.say({
    jsonrpc: '2.0',
    id: process.last('initialize').id,
    result: { capabilities: { logging: {} } },
  })
  assert.equal(process.last('logging/setLevel').params.level, 'debug')
})

test('one session leaving keeps what is another session’s', async () => {
  const { process, a, b } = await ready()
  b.send({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { _meta: { progressToken: 'p' } },
  })
  const bCall = process.last('tools/call')
  b.send({
    jsonrpc: '2.0',
    id: 12,
    method: 'resources/subscribe',
    params: { uri: 'u' },
  })
  process.say({
    jsonrpc: '2.0',
    id: process.last('resources/subscribe').id,
    result: {},
  })
  // b is the only one in flight: the process asks it.
  process.say({ jsonrpc: '2.0', id: 70, method: 'roots/list' })
  await a.peer.stop()
  assert.equal(
    process.written.filter((m) => m.method === 'notifications/cancelled')
      .length,
    0,
  )
  assert.equal(
    process.written.filter((m) => m.method === 'resources/unsubscribe').length,
    0,
  )
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/progress',
    params: { progressToken: bCall.params._meta.progressToken },
  })
  assert.equal(
    b.received.filter((m) => m.method === 'notifications/progress').length,
    1,
  )
  // The process takes back what it asked: b hears.
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 70 },
  })
  assert.equal(
    b.received.filter((m) => m.method === 'notifications/cancelled').length,
    1,
  )
  // A left session sends nothing more.
  a.send({ jsonrpc: '2.0', id: 13, method: 'tools/list' })
  assert.equal(
    process.written.filter((m) => m.method === 'tools/list').length,
    0,
  )
})

test('a request naming a resource, other than a subscription, subscribes no one', async () => {
  const { process, a } = await ready()
  a.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'resources/read',
    params: { uri: 'file:///x' },
  })
  process.say({
    jsonrpc: '2.0',
    id: process.last('resources/read').id,
    result: { contents: [] },
  })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/resources/updated',
    params: { uri: 'file:///x' },
  })
  assert.deepEqual(a.answer(2).result, { contents: [] })
  assert.equal(
    a.received.filter((m) => m.method === 'notifications/resources/updated')
      .length,
    0,
  )
})

test('two sessions subscribing at once are both counted', async () => {
  const { process, a, b } = await ready()
  a.send({
    jsonrpc: '2.0',
    id: 11,
    method: 'resources/subscribe',
    params: { uri: 'u' },
  })
  b.send({
    jsonrpc: '2.0',
    id: 11,
    method: 'resources/subscribe',
    params: { uri: 'u' },
  })
  const [first, second] = process.written.filter(
    (m) => m.method === 'resources/subscribe',
  )
  process.say({ jsonrpc: '2.0', id: first.id, result: {} })
  process.say({ jsonrpc: '2.0', id: second.id, result: {} })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/resources/updated',
    params: { uri: 'u' },
  })
  for (const s of [a, b])
    assert.equal(
      s.received.filter((m) => m.method === 'notifications/resources/updated')
        .length,
      1,
    )
})

test('every task method checks whose task it is, and a list with no tasks passes', async () => {
  const { process, a, b } = await ready()
  for (const [id, method] of [
    [21, 'tasks/result'],
    [23, 'tasks/cancel'],
  ] as const) {
    b.send({ jsonrpc: '2.0', id, method, params: { taskId: 'nope' } })
    await delay(1)
    assert.equal(b.answer(id).error.message, 'No such task')
    // Refused here: the process never hears of it.
    assert.equal(process.written.filter((m) => m.method === method).length, 0)
  }
  a.send({ jsonrpc: '2.0', id: 22, method: 'tasks/list' })
  process.say({ jsonrpc: '2.0', id: process.last('tasks/list').id, result: {} })
  assert.deepEqual(a.answer(22).result, {})
})

test('messages without params, from either side', async () => {
  const { process, a } = await ready()
  // From a session: a request without params or _meta, a cancel and a
  // subscription without params, a task check without params.
  a.send({ jsonrpc: '2.0', id: 31, method: 'ping' })
  a.send({
    jsonrpc: '2.0',
    id: 32,
    method: 'tools/call',
    params: { name: 'x' },
  })
  a.send({ jsonrpc: '2.0', method: 'notifications/cancelled' })
  a.send({ jsonrpc: '2.0', id: 33, method: 'resources/subscribe' })
  a.send({ jsonrpc: '2.0', id: 34, method: 'resources/unsubscribe' })
  a.send({ jsonrpc: '2.0', id: 35, method: 'tasks/get' })
  a.send({ jsonrpc: '2.0', id: 36, method: 'logging/setLevel' })
  a.send({ jsonrpc: '2.0', id: 37, method: 'initialize' })
  assert.equal(process.last('ping').params, undefined)
  // From the process: notifications without params go nowhere harmful.
  for (const method of [
    'notifications/progress',
    'notifications/resources/updated',
    'notifications/elicitation/complete',
    'notifications/cancelled',
    'notifications/message',
  ])
    process.say({ jsonrpc: '2.0', method })
  // An elicitation for no one, and a request without params.
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/elicitation/complete',
    params: { elicitationId: 'nobody' },
  })
  process.say({ jsonrpc: '2.0', id: 80, method: 'sampling/createMessage' })
})

test('answers to the gateway own requests, a refused task list, and a server with no capabilities', async () => {
  const { process, a } = await ready()
  a.send({
    jsonrpc: '2.0',
    id: 41,
    method: 'logging/setLevel',
    params: { level: 'info' },
  })
  process.say({
    jsonrpc: '2.0',
    id: process.last('logging/setLevel').id,
    result: {},
  })
  a.send({ jsonrpc: '2.0', id: 42, method: 'tasks/list' })
  process.say({
    jsonrpc: '2.0',
    id: process.last('tasks/list').id,
    error: { code: -32601, message: 'no tasks' },
  })
  assert.equal(a.answer(42).error.message, 'no tasks')
  // A handshake answer without capabilities: no logging.
  const bare = new FakeProcess()
  const shared = new SharedProcess(bare as unknown as ServerProcess, quiet)
  const s = sessionOf(shared)
  s.send(initialize(1))
  bare.say({ jsonrpc: '2.0', id: bare.last('initialize').id, result: {} })
  s.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'logging/setLevel',
    params: { level: 'info' },
  })
  assert.equal(
    bare.written.filter((m) => m.method === 'logging/setLevel').length,
    0,
  )
})

test('an answer the gateway gives a session that has just left goes nowhere', async () => {
  const { a } = await ready()
  const before = a.received.length
  a.send({
    jsonrpc: '2.0',
    id: 43,
    method: 'logging/setLevel',
    params: { level: 'info' },
  })
  await a.peer.stop()
  await delay(1)
  assert.equal(a.received.length, before)
})

test('a level set while the process is down is sent once, after its handshake', async () => {
  const { process, shared, a } = await ready()
  process.owner.exit(1, null)
  a.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'logging/setLevel',
    params: { level: 'debug' },
  })
  const replacement = new FakeProcess()
  shared.replaced(replacement as unknown as ServerProcess)
  replacement.say({
    jsonrpc: '2.0',
    id: replacement.last('initialize').id,
    result: { protocolVersion: '2025-06-18', capabilities: { logging: {} } },
  })
  const levels = replacement.written.filter(
    (m) => m.method === 'logging/setLevel',
  )
  assert.deepEqual(
    levels.map((m) => m.params.level),
    ['debug'],
  )
})

test('a session that left is no one to ask, and what it asked for is not counted', async () => {
  const { process, a, b } = await ready()
  // a leaves with a call and a subscription in flight.
  a.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })
  a.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'resources/subscribe',
    params: { uri: 'u' },
  })
  const subscribing = process.last('resources/subscribe')
  await a.peer.stop()
  // The process asks: b is not busy, and a is gone.
  process.say({ jsonrpc: '2.0', id: 80, method: 'roots/list' })
  assert.match(
    process.written.find((m) => m.id === 80)!.error.message,
    /no single client to ask/,
  )
  // Its subscription is answered after it left: nobody holds it, so b's
  // subscription goes to the process.
  process.say({ jsonrpc: '2.0', id: subscribing.id, result: {} })
  b.send({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/subscribe',
    params: { uri: 'u' },
  })
  assert.equal(
    process.written.filter((m) => m.method === 'resources/subscribe').length,
    2,
  )
})

test('a session that leaves leaves nothing of its own behind', async () => {
  const { process, shared, a } = await ready()
  const kept = shared as unknown as Record<
    'progress' | 'asked' | 'elicitations' | 'tasks',
    Map<string, unknown>
  >
  // A task of its own, a call with progress in flight, and a question of
  // the process's, with an elicitation, waiting for its answer.
  a.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { task: {} } })
  process.say({
    jsonrpc: '2.0',
    id: process.last('tools/call').id,
    result: { task: { taskId: 't1' } },
  })
  a.send({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { _meta: { progressToken: 'p' } },
  })
  process.say({
    jsonrpc: '2.0',
    id: 60,
    method: 'elicitation/create',
    params: { elicitationId: 'e1' },
  })
  for (const map of ['progress', 'asked', 'elicitations', 'tasks'] as const)
    assert.equal(kept[map].size, 1, map)
  await a.peer.stop()
  for (const map of ['progress', 'asked', 'elicitations', 'tasks'] as const)
    assert.equal(kept[map].size, 0, map)
})

test("what the process says about a session's question reaches it, busy or not", async () => {
  const { process, a, b } = await ready()
  a.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })
  process.say({
    jsonrpc: '2.0',
    id: 61,
    method: 'elicitation/create',
    params: { elicitationId: 'e2' },
  })
  process.say({ jsonrpc: '2.0', id: 62, method: 'roots/list' })
  // a's call is answered, and b is the busy one now.
  process.say({ jsonrpc: '2.0', id: process.last('tools/call').id, result: {} })
  b.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/elicitation/complete',
    params: { elicitationId: 'e2' },
  })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 62 },
  })
  const heard = (s: typeof a) =>
    s.received
      .filter((m) => m.method?.startsWith('notifications/'))
      .map((m) => m.method)
  assert.deepEqual(heard(a), [
    'notifications/elicitation/complete',
    'notifications/cancelled',
  ])
  assert.deepEqual(heard(b), [])
})

test('a question without an elicitation id ties no completion to its session', async () => {
  const { process, a } = await ready()
  a.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })
  process.say({ jsonrpc: '2.0', id: 63, method: 'roots/list' })
  process.say({ jsonrpc: '2.0', id: process.last('tools/call').id, result: {} })
  process.say({
    jsonrpc: '2.0',
    method: 'notifications/elicitation/complete',
    params: {},
  })
  assert.equal(
    a.received.filter((m) => m.method === 'notifications/elicitation/complete')
      .length,
    0,
  )
})

test('a message from the process with neither id nor method goes to the busy session', async () => {
  const { process, a } = await ready()
  a.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} })
  process.say({ jsonrpc: '2.0', result: {} })
  assert.deepEqual(a.received.at(-1), { jsonrpc: '2.0', result: {} })
})

test('a request given up on keeps no timer that holds the gateway open', async () => {
  const timers = () =>
    globalThis.process
      .getActiveResourcesInfo()
      .filter((kind) => kind === 'Timeout').length
  const { a } = await ready()
  a.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} })
  const before = timers()
  a.send({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 2 },
  })
  assert.equal(timers(), before)
})
