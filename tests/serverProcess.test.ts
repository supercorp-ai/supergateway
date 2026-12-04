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
    script(
      'process.stdout.write("\\n" + JSON.stringify({ jsonrpc: "2.0", method: "x" }) + "\\nnot json\\n"); console.error("careful"); setTimeout(() => process.exit(4), 100)',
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
