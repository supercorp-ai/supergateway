import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { startSupergateway } from 'supergateway'
import { initialize } from './helpers/gateway-process.js'

// #433: with "minProcesses" and no sharing, a client of a server that takes
// a while to start gets a process already started, and no other client's.

const local = { port: 0, host: '127.0.0.1' }
const startup = 3000

const until = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !check(); i++) await delay(25)
  assert.ok(check(), what)
}

const pidOf = async (url: string) => {
  const started = Date.now()
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(initialize()),
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  const pid = /"version":"(\d+)"/.exec(text)?.[1]
  assert.ok(pid, text)
  return { pid, took: Date.now() - started }
}

test(
  'stateful clients each get a spare that has started, and each another process',
  { timeout: 60000 },
  async (t) => {
    const gateway = await startSupergateway({
      ...local,
      config: {
        mcpServers: {
          slow: {
            command: process.execPath,
            args: ['tests/helpers/slow-start-peer.mjs', String(startup)],
            outputTransport: 'streamableHttp',
            stateful: true,
            minProcesses: 2,
          },
        },
      },
    })
    t.after(() => gateway.close())
    await until(
      () => gateway.status().servers[0].processes.running === 2,
      'two spares run',
    )
    // Past their startup, the spares answer at once.
    await delay(startup + 500)
    const url = gateway.servers[0].url!
    const first = await pidOf(url)
    const second = await pidOf(url)
    assert.notEqual(first.pid, second.pid)
    assert.ok(first.took < startup, `took ${first.took} ms`)
    assert.ok(second.took < startup, `took ${second.took} ms`)
    // Two busy, and two new spares.
    await until(
      () => gateway.status().servers[0].processes.running === 4,
      'spares replaced',
    )
  },
)
