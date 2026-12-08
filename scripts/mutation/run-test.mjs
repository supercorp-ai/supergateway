// One test file's run, the way the mutation pass runs it. tsx rather than
// ts-node: it loads src/ afresh on every run, needs no type check, and runs
// the whole suite (the Windows suite job uses it too).
import { spawn } from 'node:child_process'

export const testCommand = (test) => [
  process.execPath,
  '--import',
  'tsx',
  '--test',
  '--test-reporter=tap',
  '--test-concurrency=1',
  '--test-timeout=120000',
  '--experimental-test-module-mocks',
  test,
]

// A failed test in TAP, at any depth. A failing `todo` test fails nothing.
const FAILED = /^\s*not ok \d+ - (.*?)(?<!# TODO.*)$/

// Runs one test file, stopping it at its first failed test (a mutant that
// hangs a session would otherwise wait out every later test's own timeout),
// after `limitMs`, or when `signal` aborts. Resolves { outcome: 'passed' |
// 'failed' | 'timeout' | 'stopped', failed: the first failed test's name,
// seconds }.
export const runTest = (test, limitMs, signal) =>
  new Promise((done) => {
    const started = Date.now()
    const [command, ...args] = testCommand(test)
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group, so stopping it stops the gateways it started.
      detached: true,
    })
    let partial = ''
    let failed = null
    let timedOut = false
    const stop = () => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // Gone already.
      }
    }
    const limit = setTimeout(() => {
      timedOut = true
      stop()
    }, limitMs)
    signal?.addEventListener('abort', stop)
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      const lines = (partial + chunk).split('\n')
      partial = lines.pop()
      for (const line of lines) {
        const match = failed === null && FAILED.exec(line)
        if (match) {
          failed = match[1]
          stop()
        }
      }
    })
    child.stderr.resume()
    child.on('error', () => {})
    child.on('close', (status) => {
      clearTimeout(limit)
      signal?.removeEventListener('abort', stop)
      const seconds = Math.round((Date.now() - started) / 100) / 10
      if (signal?.aborted && failed === null && !timedOut)
        done({ outcome: 'stopped', failed: null, seconds })
      else if (failed !== null) done({ outcome: 'failed', failed, seconds })
      else if (timedOut) done({ outcome: 'timeout', failed: null, seconds })
      else if (status !== 0)
        done({ outcome: 'failed', failed: `exit ${status}`, seconds })
      else done({ outcome: 'passed', failed: null, seconds })
    })
  })
