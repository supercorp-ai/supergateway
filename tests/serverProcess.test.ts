import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { ServerProcess } from '../src/lib/serverProcess.js'
import { OwnedChildProcesses } from '../src/lib/ownedChildProcesses.js'
import { startWatch } from '../src/lib/peer.js'
import type { ChildOwner } from '../src/lib/peer.js'

// A server process that outlives one client: what it says reaches its owner,
// whoever that is now.

const quiet = { info() {}, error() {} }

function recorder() {
  const events: string[] = []
  const owner: ChildOwner = {
    message: (message) => events.push(`message ${JSON.stringify(message)}`),
    nonJson: (line) => events.push(`nonJson ${line}`),
    stderr: (text) => events.push(`stderr ${text.trim()}`),
    failure: (kind, err) => events.push(`failure ${kind} ${err.message}`),
    exit: (code) => events.push(`exit ${code}`),
    output: () => undefined,
  }
  return { owner, events }
}

const script = (source: string) => ({
  command: process.execPath,
  args: ['-e', source],
})

test('what a server says reaches its owner: messages, other lines, stderr, its exit', async () => {
  const children = new OwnedChildProcesses(quiet)
  const { owner, events } = recorder()
  const server = new ServerProcess(
    // Blank lines, even of spaces, are no messages: skipped, not reported.
    script(
      'process.stdout.write("\\n \\t\\n" + JSON.stringify({ jsonrpc: "2.0", method: "x" }) + "\\nnot json\\n"); console.error("careful"); setTimeout(() => process.exit(4), 100)',
    ),
    children,
    {},
    owner,
  )
  assert.ok(server.pid! > 0)
  assert.equal(server.gone, false)
  let exited = false
  server.onExit(() => (exited = true))
  while (!exited) await delay(20)
  assert.equal(server.gone, true)
  assert.deepEqual(events, [
    'message {"jsonrpc":"2.0","method":"x"}',
    'nonJson not json',
    'stderr careful',
    'exit 4',
  ])
  await children.close()
})

test('a server that does not answer in processStartTimeout fails and is stopped', async () => {
  const children = new OwnedChildProcesses(quiet)
  const { owner, events } = recorder()
  const server = new ServerProcess(
    script('setInterval(() => {}, 1000)'),
    children,
    { processStartTimeout: 100, processStopTimeout: 100 },
    owner,
  )
  await server.write({ jsonrpc: '2.0', id: 1, method: 'ping' })
  while (!server.gone) await delay(20)
  assert.match(
    events[0],
    /failure process The server did not answer within 100 ms of its first request \(processStartTimeout\)/,
  )
  await children.close()
})

test('a broken pipe or process is a failure; a write to it rejects', async () => {
  const children = new OwnedChildProcesses(quiet)
  const { owner, events } = recorder()
  const server = new ServerProcess(
    script('setInterval(() => {}, 1000)'),
    children,
    {},
    owner,
  )
  server.child.emit('error', new Error('spawn failed'))
  server.child.stdin.emit('error', new Error('EPIPE'))
  assert.deepEqual(events, [
    'failure process spawn failed',
    'failure stdin EPIPE',
  ])
  server.child.stdin.destroy()
  await assert.rejects(server.write({ jsonrpc: '2.0', id: 1, method: 'ping' }))
  // Its output can be held, as a peer's is.
  server.hold(undefined)
  await server.stop()
  await children.close()
})

test('an answer, not a request, starts no clock', async () => {
  let late = 0
  const watch = startWatch(10, () => late++)
  watch.asked({ jsonrpc: '2.0', id: 1, result: {} } as never)
  await delay(25)
  assert.equal(late, 0)
})

test('a server that answers, or exits, in processStartTimeout is not failed for it later', async (t) => {
  const children = new OwnedChildProcesses(quiet)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  // One that answers its first request and keeps running.
  const answering = recorder()
  const heard = new Promise<void>((resolve) => {
    const { message } = answering.owner
    answering.owner.message = (...args) => {
      message(...args)
      resolve()
    }
  })
  const server = new ServerProcess(
    script(
      'process.stdin.once("data", () => console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }))); setInterval(() => {}, 1000)',
    ),
    children,
    { processStartTimeout: 100 },
    answering.owner,
  )
  // One that exits on its first request without a word.
  const exiting = recorder()
  const quitter = new ServerProcess(
    script('process.stdin.once("data", () => process.exit(0))'),
    children,
    { processStartTimeout: 100 },
    exiting.owner,
  )
  const exited = new Promise<void>((resolve) => quitter.onExit(resolve))
  await server.write({ jsonrpc: '2.0', id: 1, method: 'ping' })
  await quitter.write({ jsonrpc: '2.0', id: 1, method: 'ping' })
  await heard
  await exited
  t.mock.timers.tick(100)
  assert.deepEqual(answering.events, [
    'message {"jsonrpc":"2.0","id":1,"result":{}}',
  ])
  assert.deepEqual(exiting.events, ['exit 0'])
  assert.equal(server.gone, false)
  t.mock.timers.reset()
  await children.close()
})

test('its output is not read while its owner, or a hold, waits for a client to catch up', async () => {
  const children = new OwnedChildProcesses(quiet)
  const { owner, events } = recorder()
  let caughtUp!: () => void
  const behind = new Promise<void>((resolve) => (caughtUp = resolve))
  let output: Promise<void> | undefined = behind
  owner.output = () => output
  const server = new ServerProcess(
    script(
      'console.log(JSON.stringify({ jsonrpc: "2.0", method: "one" })); setTimeout(() => console.log(JSON.stringify({ jsonrpc: "2.0", method: "two" })), 50); setInterval(() => {}, 1000)',
    ),
    children,
    {},
    owner,
  )
  for (let i = 0; i < 200 && !events.length; i++) await delay(10)
  assert.equal(events.length, 1)
  // Its owner is behind: nothing more is read until it has caught up.
  assert.equal(server.child.stdout.isPaused(), true)
  output = undefined
  caughtUp()
  for (let i = 0; i < 200 && events.length < 2; i++) await delay(10)
  assert.equal(events[1], 'message {"jsonrpc":"2.0","method":"two"}')
  assert.equal(server.child.stdout.isPaused(), false)
  // A hold, as a client's own stream asks for, does the same.
  let released!: () => void
  server.hold(new Promise<void>((resolve) => (released = resolve)))
  assert.equal(server.child.stdout.isPaused(), true)
  released()
  for (let i = 0; i < 200 && server.child.stdout.isPaused(); i++)
    await delay(10)
  assert.equal(server.child.stdout.isPaused(), false)
  await children.close()
})
