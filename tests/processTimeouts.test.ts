import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { startWatch } from '../src/lib/peer.js'
import { OwnedChildProcesses } from '../src/lib/ownedChildProcesses.js'
import { OwnedStdioTransport } from '../src/lib/ownedStdioTransport.js'
import { processPeer } from '../src/lib/peer.js'
import { spawnCommand } from '../src/lib/childCommand.js'

const quiet = { info() {}, error() {} }
const request = { jsonrpc: '2.0' as const, id: 1, method: 'ping' }
const notification = { jsonrpc: '2.0' as const, method: 'notifications/x' }

test('the start clock runs from the first request until the server says anything', async () => {
  let late = 0
  // No timeout: nothing is watched.
  const off = startWatch(undefined, () => late++)
  off.asked(request)
  await delay(20)
  assert.equal(late, 0)
  // A notification starts nothing; a request does; an answer stops it.
  const answered = startWatch(10, () => late++)
  answered.asked(notification)
  await delay(20)
  assert.equal(late, 0)
  answered.asked(request)
  answered.answered()
  await delay(20)
  assert.equal(late, 0)
  // Unanswered, it fires once, however many requests follow.
  const unanswered = startWatch(10, () => late++)
  unanswered.asked(request)
  unanswered.asked({ ...request, id: 2 })
  await delay(30)
  unanswered.asked({ ...request, id: 3 })
  await delay(30)
  assert.equal(late, 1)
})

test(
  'processStopTimeout is how long a stop waits before SIGKILL',
  { skip: process.platform === 'win32' && 'Windows ends the tree at once' },
  async () => {
    const children = new OwnedChildProcesses(quiet)
    const child = spawnCommand(
      spawn,
      {
        command: process.execPath,
        args: ['tests/helpers/sigterm-deaf-peer.mjs'],
      },
      children.spawnOptions,
    )
    const stop = children.own(child, 200)
    const exited = new Promise((resolve) => child.once('exit', resolve))
    await delay(300)
    const started = Date.now()
    await stop()
    await exited
    // SIGKILL once the 200 ms have passed, not after the default 5 s.
    const took = Date.now() - started
    assert.ok(took >= 150 && took < 2000, `stopped in ${took} ms`)
    assert.equal(child.signalCode, 'SIGKILL')
  },
)

test('a legacy server that does not answer in processStartTimeout fails and is stopped', async () => {
  const children = new OwnedChildProcesses(quiet)
  const child = spawnCommand(
    spawn,
    {
      command: process.execPath,
      args: ['tests/helpers/slow-start-peer.mjs', '5000'],
    },
    children.spawnOptions,
  )
  const failures: string[] = []
  const exited = new Promise<void>((resolve) => {
    const peer = processPeer(
      child,
      children.own(child, 100),
      200,
    )({
      message() {},
      nonJson() {},
      stderr() {},
      failure: (_kind, err) => failures.push(err.message),
      exit: () => resolve(),
      output: () => undefined,
    })
    peer.write(request)
  })
  await exited
  assert.deepEqual(failures, [
    'The server did not answer within 200 ms of its first request (processStartTimeout)',
  ])
  await children.close()
})

test('a modern server that does not answer in processStartTimeout fails', async () => {
  const children = new OwnedChildProcesses(quiet)
  const transport = new OwnedStdioTransport(
    {
      command: process.execPath,
      args: ['tests/helpers/slow-start-peer.mjs', '5000'],
    },
    children,
    quiet,
    { processStartTimeout: 200, processStopTimeout: 100 },
  )
  const failed = new Promise<string>((resolve) => {
    transport.onerror = (error) => resolve(error.message)
  })
  await transport.start()
  await transport.send(request)
  assert.equal(
    await failed,
    'The server did not answer within 200 ms of its first request (processStartTimeout)',
  )
  await children.close()
})

test('a server that answers in time is not stopped', async () => {
  const children = new OwnedChildProcesses(quiet)
  const transport = new OwnedStdioTransport(
    {
      command: process.execPath,
      args: ['tests/helpers/slow-start-peer.mjs', '50'],
    },
    children,
    quiet,
    { processStartTimeout: 3000 },
  )
  const errors: string[] = []
  transport.onerror = (error) => errors.push(error.message)
  const answered = new Promise<void>((resolve) => {
    transport.onmessage = () => resolve()
  })
  await transport.start()
  await transport.send(request)
  await answered
  await delay(100)
  assert.deepEqual(errors, [])
  await transport.close()
  await children.close()
})

test('a config file sets the start timeout of the servers it starts', async (t) => {
  const { launchGateway, unusedPort, initialize, rpc } =
    await import('./helpers/gateway-process.js')
  const { writeFileSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const port = await unusedPort()
  const file = join(mkdtempSync(join(tmpdir(), 'sg-start-')), 'servers.json')
  writeFileSync(
    file,
    JSON.stringify({
      port,
      host: '127.0.0.1',
      mcpServers: {
        slow: {
          command: process.execPath,
          args: ['tests/helpers/slow-start-peer.mjs', '5000'],
          outputTransport: 'streamableHttp',
          stateful: true,
          processStartTimeout: 300,
          processStopTimeout: 100,
        },
      },
    }),
  )
  const gateway = launchGateway(t, ['--config', file])
  await gateway.ready()
  const started = Date.now()
  const { messages } = await rpc(
    `http://127.0.0.1:${port}/slow/mcp`,
    initialize(),
  )
  // Answered, with an error, long before the server's 5 s start.
  assert.ok(
    Date.now() - started < 4000,
    `answered after ${Date.now() - started} ms`,
  )
  assert.ok(
    (messages as { error?: unknown }[])[0]?.error,
    JSON.stringify(messages),
  )
  await gateway.waitFor(
    () => /processStartTimeout/.test(gateway.output() + gateway.errors()),
    'log the start timeout',
  )
})
