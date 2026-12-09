import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess, { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { groupMemory, memoryOf, treeMemory } from '../src/lib/processMemory.js'

test("a POSIX server's memory is its process group's", () => {
  const listing = [
    '  100   100  10240',
    '  101   100  20480',
    '  200   200  99999',
    '',
  ].join('\n')
  assert.equal(groupMemory(listing, 100), 30)
  assert.equal(groupMemory(listing, 300), undefined)
})

test("a Windows server's memory is its tree's", () => {
  const mb = 1024 * 1024
  const listing = [
    '0 0 0',
    `10 1 ${5 * mb}`,
    `11 10 ${10 * mb}`,
    `12 11 ${20 * mb}`,
    `13 99 ${40 * mb}`,
    // Padded columns and a Windows line end read as any other line.
    `  14   10  ${2 * mb}\r`,
    'ProcessId ParentProcessId WorkingSetSize',
    '',
  ].join('\n')
  assert.equal(treeMemory(listing, 10), 37)
  assert.equal(treeMemory(listing, 12), 20)
  assert.equal(treeMemory(listing, 77), undefined)
  // A parent id reused into a loop is followed once.
  assert.equal(treeMemory(`1 2 ${mb}\n2 1 ${mb}`, 1), 2)
  // So is a process listed as its own parent, as the System Idle Process is.
  assert.equal(treeMemory(`0 0 ${mb}\n4 0 ${2 * mb}`, 0), 3)
  // A process listed without its size (PowerShell prints none for one it
  // may not read) adds nothing, rather than making the total unknown.
  assert.equal(treeMemory(`10 1 ${5 * mb}\n11 10`, 10), 5)
})

test('the memory of a real server, measured here', async (t) => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      'const keep = Buffer.alloc(64 * 1024 * 1024, 1); setInterval(() => keep, 1000)',
    ],
    { detached: process.platform !== 'win32', stdio: 'ignore' },
  )
  t.after(() => {
    try {
      child.kill('SIGKILL')
    } catch {}
  })
  // It fills 64 MB as it starts, which can take a while on a busy machine:
  // measured until it shows, rather than once after a fixed wait.
  let mb: number | undefined
  for (let i = 0; i < 100; i++) {
    mb = await memoryOf(child.pid!)
    if (mb !== undefined && mb >= 40) break
    await delay(100)
  }
  assert.ok(mb !== undefined && mb >= 40, `measured ${mb} MB`)
})

test('memory that cannot be told is undefined, on either platform', async (t) => {
  t.mock.method(childProcess, 'execFile', ((
    _command: string,
    _args: string[],
    _options: unknown,
    done: (error: Error | null, stdout: string) => void,
  ) => done(new Error('no such command'), '')) as never)
  assert.equal(await memoryOf(123, 'linux'), undefined)
  assert.equal(await memoryOf(123, 'win32'), undefined)
})

// Each listing runs with no console window, and is given up on rather than
// waited for when the host stalls.
const listingOptions = {
  windowsHide: true,
  timeout: 10_000,
  maxBuffer: 16 * 1024 * 1024,
}

test('on Windows the tree is listed with PowerShell', async (t) => {
  const calls: unknown[] = []
  t.mock.method(childProcess, 'execFile', ((
    command: string,
    args: string[],
    options: unknown,
    done: (error: Error | null, stdout: string) => void,
  ) => {
    calls.push([command, args, options])
    done(null, `5 1 ${3 * 1024 * 1024}\n6 5 ${1024 * 1024}\n`)
  }) as never)
  assert.equal(await memoryOf(5, 'win32'), 4)
  assert.deepEqual(calls, [
    [
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize)" }',
      ],
      listingOptions,
    ],
  ])
})

test('on POSIX the groups are listed with ps', async (t) => {
  const calls: unknown[] = []
  t.mock.method(childProcess, 'execFile', ((
    command: string,
    args: string[],
    options: unknown,
    done: (error: Error | null, stdout: string) => void,
  ) => {
    calls.push([command, args, options])
    done(null, '5 5 2048\n')
  }) as never)
  assert.equal(await memoryOf(5, 'darwin'), 2)
  assert.deepEqual(calls, [
    ['ps', ['-A', '-o', 'pid=,pgid=,rss='], listingOptions],
  ])
})
