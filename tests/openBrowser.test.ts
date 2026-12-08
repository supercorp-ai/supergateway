import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { openBrowser } from '../src/lib/openBrowser.js'

// Opening the sign-in page: the system's opener, with the URL as one
// argument and no shell, never failing for want of a browser.

const opener = (outcome: 'spawn' | 'error' | 'throw') => {
  const calls: Array<{
    command: string
    args: string[]
    options: SpawnOptions
    unrefs: number
  }> = []
  const spawn = (command: string, args: string[], options: SpawnOptions) => {
    if (outcome === 'throw') throw new Error('EACCES')
    const call = { command, args, options, unrefs: 0 }
    calls.push(call)
    const child = Object.assign(new EventEmitter(), {
      unref: () => call.unrefs++,
    })
    queueMicrotask(() =>
      outcome === 'spawn'
        ? child.emit('spawn')
        : child.emit('error', new Error('ENOENT')),
    )
    return child as unknown as ChildProcess
  }
  return { calls, spawn }
}

const URL_ = 'https://as.example/authorize?client_id=a&state=b c&x=1;rm -rf'

test('each system opens the URL with its own opener, as one argument, without a shell', async () => {
  const href = new URL(URL_).href
  for (const [platform, command, args] of [
    ['darwin', 'open', [href]],
    ['win32', 'rundll32', ['url.dll,FileProtocolHandler', href]],
    ['linux', 'xdg-open', [href]],
    ['freebsd', 'xdg-open', [href]],
  ] as const) {
    const { calls, spawn } = opener('spawn')
    assert.equal(
      await openBrowser(URL_, { platform: platform as NodeJS.Platform, spawn }),
      true,
    )
    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, command)
    assert.deepEqual(calls[0].args, args)
    assert.equal(calls[0].options.shell, undefined)
    assert.equal(calls[0].options.stdio, 'ignore')
    assert.equal(calls[0].options.windowsHide, true)
    assert.equal(calls[0].options.detached, platform !== 'win32')
    // The gateway does not wait for the browser to exit.
    assert.equal(calls[0].unrefs, 1)
  }
})

test('the opener gets the environment without the OAuth client secret', async () => {
  const { calls, spawn } = opener('spawn')
  await openBrowser(URL_, {
    spawn,
    env: {
      PATH: '/usr/bin',
      DISPLAY: ':0',
      SUPERGATEWAY_OAUTH_CLIENT_SECRET: 's3cret',
      SUPERGATEWAY_OAUTH_CLIENT_SECRET_FILE: '/run/secret',
    },
  })
  assert.deepEqual(calls[0].options.env, { PATH: '/usr/bin', DISPLAY: ':0' })
  // Without one given, the gateway's own.
  const own = opener('spawn')
  await openBrowser(URL_, { spawn: own.spawn })
  assert.equal(own.calls[0].options.env?.PATH, process.env.PATH)
})

test('without an opener, or one that cannot start, it says so instead of throwing', async () => {
  assert.equal(
    await openBrowser(URL_, {
      platform: 'linux',
      spawn: opener('error').spawn,
    }),
    false,
  )
  assert.equal(
    await openBrowser(URL_, {
      platform: 'linux',
      spawn: opener('throw').spawn,
    }),
    false,
  )
})

test('only http and https are opened', async () => {
  const { calls, spawn } = opener('spawn')
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'ms-settings:privacy',
  ])
    assert.throws(() => openBrowser(url, { spawn }), /Only http and https/)
  assert.throws(() => openBrowser('not a url', { spawn }), TypeError)
  assert.equal(calls.length, 0)
  assert.equal(
    await openBrowser('http://localhost:1234/x', { platform: 'darwin', spawn }),
    true,
  )
})

test('by default it uses the real spawn, and reports an opener that is missing', async (t) => {
  // Windows finds rundll32 in its system folder whatever PATH says.
  if (process.platform === 'win32') return t.skip('rundll32 is always found')
  // PATH emptied: no opener can be found.
  const path = process.env.PATH
  process.env.PATH = ''
  try {
    assert.equal(await openBrowser('https://example.com/'), false)
  } finally {
    process.env.PATH = path
  }
})
