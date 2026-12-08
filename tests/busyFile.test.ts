import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { busy, untilFree, untilFreeSync } from '../src/lib/busyFile.js'

// busy() and untilFree(): on Windows, a file another process holds open for
// a moment is waited out; elsewhere, and for anything else, a failure is
// final at once.

const failure = (code?: string) =>
  Object.assign(new Error(`refused: ${code}`), code ? { code } : {})

const on = (t: TestContext, platform: string) => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: platform })
  t.after(() => Object.defineProperty(process, 'platform', real))
}

test('only Windows’ held-open codes count as busy, and only on Windows', (t) => {
  on(t, 'linux')
  assert.equal(busy(failure('EBUSY')), false)
  on(t, 'win32')
  for (const code of ['EPERM', 'EACCES', 'EBUSY'])
    assert.equal(busy(failure(code)), true, code)
  assert.equal(busy(failure('ENOENT')), false)
  assert.equal(busy(failure()), false)
})

test('a busy file is tried again, a little longer each time, until it is free', async (t) => {
  on(t, 'win32')
  const at: number[] = []
  const started = Date.now()
  const result = await untilFree(async () => {
    at.push(Date.now() - started)
    if (at.length < 7) throw failure('EBUSY')
    return 'saved'
  }, 5000)
  assert.equal(result, 'saved')
  // 10, 20, 40, 80, 160, then capped at 250 ms apart.
  const gaps = at.slice(1).map((one, i) => one - at[i])
  assert.ok(gaps[5] >= 240 && gaps[5] < 400, `gaps ${gaps}`)
  assert.ok(gaps[4] >= 150 && gaps[4] < 250, `gaps ${gaps}`)
})

test('a file busy for longer than the budget fails with what it last said', async (t) => {
  on(t, 'win32')
  let tries = 0
  const started = Date.now()
  await assert.rejects(
    untilFree(async () => {
      tries++
      throw failure('EPERM')
    }, 100),
    { code: 'EPERM' },
  )
  assert.ok(tries > 1)
  assert.ok(Date.now() - started < 600)
})

test('anything but busy fails at once', async (t) => {
  on(t, 'win32')
  let tries = 0
  await assert.rejects(
    untilFree(async () => {
      tries++
      throw failure('ENOSPC')
    }, 5000),
    { code: 'ENOSPC' },
  )
  assert.equal(tries, 1)
})

test('on the way out, a busy file is waited out in place, within the budget, and anything else fails at once', (t) => {
  on(t, 'win32')
  let tries = 0
  const started = Date.now()
  assert.equal(
    untilFreeSync(() => {
      if (++tries < 4) throw failure('EBUSY')
      return 'moved'
    }, 5000),
    'moved',
  )
  // 10 + 20 + 40 ms waited, in place.
  assert.ok(Date.now() - started >= 65, `${Date.now() - started} ms`)
  tries = 0
  assert.throws(
    () =>
      untilFreeSync(() => {
        tries++
        throw failure('EPERM')
      }, 100),
    { code: 'EPERM' },
  )
  assert.ok(tries > 1)
  tries = 0
  assert.throws(
    () =>
      untilFreeSync(() => {
        tries++
        throw failure('ENOSPC')
      }, 5000),
    { code: 'ENOSPC' },
  )
  assert.equal(tries, 1)
})
