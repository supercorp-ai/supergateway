import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { launchGateway, initialize, unusedPort } from './gateway-process.js'
import { scrubLog } from './config-matrix.js'

/**
 * What an operator sees of a config file's server processes, the same for a
 * release and this build: how many start before any client and for which
 * server, which files the gateway refuses, and the warnings it logs while
 * serving. No client sees any of it, so the session comparisons can't: it is
 * where a change to `minProcesses` (#505) and to the log (#504) would show.
 */

const counted = (file: string, name: string) => ({
  command: process.execPath,
  args: [resolve('tests/helpers/counted-peer.mjs'), file, name],
})

const slowStart = (ms: number) => ({
  command: process.execPath,
  args: [resolve('tests/helpers/slow-start-peer.mjs'), String(ms)],
})

// Numbers that differ from run to run.
const scrub = (line: string) =>
  line
    .replace(/\d+(\.\d+)? s\b/g, '<n> s')
    .replace(/\b\d{4,5}\b/g, '<n>')
    .replace(/^.*?(WARNING|Error|error)/, '$1')
    // Where the config file is, and the line and column in it.
    .replace(/\S*config\.json:\d+:\d+: /, '<config>: ')

// Every line the gateway logged, made comparable: the startup log, and what
// it said while serving. A new line, or a changed one, is a difference to
// explain, as a changed answer to a client is.
const logged = (text: string) =>
  text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) =>
      scrubLog(line, tmpdir()).replace(/process-upgrade-\w+/g, '<work>'),
    )

const startsOf = (file: string) =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .sort()
        .reduce<Record<string, number>>(
          (all, name) => ({ ...all, [name]: (all[name] ?? 0) + 1 }),
          {},
        )
    : {}

// A POST that waits as long as the gateway makes it: these clients wait for
// room on purpose.
const post = (url: string, message: object) =>
  fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(60_000),
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(message),
  })

const workspace = () => mkdtempSync(join(tmpdir(), 'process-upgrade-'))

// Runs a config file to the ready line, or until it exits refused.
async function run(
  t: TestContext,
  entry: string,
  config: (port: number) => object,
) {
  const dir = workspace()
  const port = await unusedPort()
  const file = join(dir, 'config.json')
  writeFileSync(file, JSON.stringify(config(port)))
  const gateway = launchGateway(t, ['--config', file], undefined, [], entry)
  const exited = await Promise.race([
    gateway.ready().then(
      () => undefined,
      () => gateway.exited,
    ),
    gateway.exited,
  ])
  t.after(() => gateway.dispose())
  return {
    gateway,
    port,
    exited,
    log: () => gateway.output() + gateway.errors(),
  }
}

// Where the gateway says it serves the server, as it says it: the line
// comes just after the ready line.
const ENDPOINT = /StreamableHttp endpoint: (\S+)/
const endpointOf = async (served: Awaited<ReturnType<typeof run>>) => {
  await served.gateway.waitFor(
    () => ENDPOINT.test(served.log()),
    'say where it serves',
  )
  return ENDPOINT.exec(served.log())![1]
}

const refusal = (log: string) =>
  log
    .split('\n')
    .filter((line) => /minProcesses|Applies to no server/.test(line))
    .map(scrub)

export async function serverProcesses(t: TestContext, entry: string) {
  const seen: Record<string, unknown> = {}

  // 1. A top-level minProcesses with one shared and one unshared server.
  {
    const dir = workspace()
    const starts = join(dir, 'starts')
    const { exited } = await run(t, entry, (port) => ({
      port,
      host: '127.0.0.1',
      outputTransport: 'streamableHttp',
      minProcesses: 1,
      mcpServers: {
        shared: { ...counted(starts, 'shared'), processSharing: 'sequential' },
        unshared: counted(starts, 'unshared'),
      },
    }))
    // Whatever starts up front has started by a second after the ready line.
    await delay(1500)
    seen['top-level minProcesses, one shared server and one not'] = {
      refused: exited !== undefined,
      'started before any client': startsOf(starts),
    }
  }

  // 2. The same with no shared server: it applies to no server.
  {
    const dir = workspace()
    const { exited, log } = await run(t, entry, (port) => ({
      port,
      host: '127.0.0.1',
      outputTransport: 'streamableHttp',
      minProcesses: 1,
      mcpServers: { unshared: counted(join(dir, 'starts'), 'unshared') },
    }))
    seen['top-level minProcesses, no shared server'] = {
      refused: exited !== undefined,
      said: refusal(log()),
    }
  }

  // 3. minProcesses on an unshared server's own entry.
  {
    const dir = workspace()
    const starts = join(dir, 'starts')
    const { exited, log } = await run(t, entry, (port) => ({
      port,
      host: '127.0.0.1',
      outputTransport: 'streamableHttp',
      mcpServers: {
        unshared: { ...counted(starts, 'unshared'), minProcesses: 1 },
      },
    }))
    await delay(exited ? 0 : 1500)
    seen["an unshared server's own minProcesses"] = {
      refused: exited !== undefined,
      said: refusal(log()),
      'started before any client': startsOf(starts),
    }
  }

  // 4. A combined server's member under maxProcesses: one client's session
  // holds its only process until it is closed 11.5 s later, and a second
  // client's initialize waits for it. The member answers at once once it has
  // room: nothing is slow about it. (A server of its own admits its client
  // before any message reaches it, so only a member waits after its
  // initialize.)
  {
    const dir = workspace()
    const starts = join(dir, 'starts')
    const served = await run(t, entry, (port) => ({
      port,
      host: '127.0.0.1',
      outputTransport: 'streamableHttp',
      stateful: true,
      mcpServers: {
        both: {
          mcpServers: {
            one: { ...counted(starts, 'one'), maxProcesses: 1 },
            two: { ...counted(starts, 'two'), toolPrefix: 'two_' },
          },
        },
      },
    }))
    const { log } = served
    const url = await endpointOf(served)
    const first = await post(url, initialize(1))
    await first.text()
    const session = first.headers.get('mcp-session-id')
    assert.ok(session, log())
    const asked = Date.now()
    let waited = 0
    const waiting = post(url, initialize(2)).then(async (response) => {
      await response.text()
      waited = Date.now() - asked
      return response.status
    })
    await delay(11_500)
    const closed = await fetch(url, {
      method: 'DELETE',
      headers: { 'mcp-session-id': session },
    })
    const statuses = [first.status, closed.status, await waiting]
    await delay(300)
    // Not a comparison: what makes the case what it says it is.
    assert.deepEqual(statuses, [200, 200, 200], log())
    assert.ok(waited > 10_000, `the second client waited ${waited} ms`)
    seen["a combined server's client waiting for its member's room"] = {
      statuses,
      log: logged(log()),
    }
  }

  // 6. A remote server that takes 10.5 s to answer initialize: it is the
  // gateway's url server, not a process the gateway started, so nothing it
  // can install or pin. The far side is the same version, and only the near
  // side's log is compared.
  {
    const far = await run(t, entry, (port) => ({
      port,
      host: '127.0.0.1',
      outputTransport: 'streamableHttp',
      stateful: true,
      mcpServers: { slow: slowStart(10_500) },
    }))
    const remote = await endpointOf(far)
    const near = await run(t, entry, (port) => ({
      port,
      host: '127.0.0.1',
      outputTransport: 'streamableHttp',
      stateful: true,
      mcpServers: { remote: { url: remote, type: 'streamableHttp' } },
    }))
    const url = await endpointOf(near)
    const asked = Date.now()
    const response = await post(url, initialize())
    await response.text()
    await delay(300)
    assert.equal(response.status, 200, near.log())
    assert.ok(Date.now() - asked > 10_000, 'the far server took its 10.5 s')
    seen['a remote server that takes 10.5 s to answer initialize'] = {
      status: response.status,
      log: logged(near.log()),
    }
  }

  // 5. A server that takes 10.5 s to answer initialize.
  {
    const served = await run(t, entry, (port) => ({
      port,
      host: '127.0.0.1',
      outputTransport: 'streamableHttp',
      stateful: true,
      mcpServers: { slow: slowStart(10_500) },
    }))
    const { log } = served
    const url = await endpointOf(served)
    const asked = Date.now()
    const response = await post(url, initialize())
    await response.text()
    await delay(300)
    assert.equal(response.status, 200, log())
    assert.ok(Date.now() - asked > 10_000, 'the server took its 10.5 s')
    // The slow-start warning (#504) has a key of its own, so the rest of the
    // log is compared as it is.
    const lines = logged(log())
    const slow = (line: string) => /to answer initialize/.test(line)
    seen['a server that takes 10.5 s to answer initialize'] = {
      status: response.status,
      log: lines.filter((line) => !slow(line)),
    }
    seen['a server that takes 10.5 s to answer initialize: its warning'] =
      lines.filter(slow)
  }
  return seen
}
