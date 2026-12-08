#!/usr/bin/env node
// Runs every test file once, unmutated and under V8 coverage, and records
// which of them execute each line that has a mutant, and how long each took.
// This is also the baseline: a test file that fails here is left out of every
// mutant's tests, since a test that fails anyway would "kill" every mutant.
//
// Usage, from the repository root, after building with source maps
// (npx tsc -p tsconfig.build.json --sourceMap):
//   node scripts/mutation/map-tests.mjs mutants.json [--jobs 3] [test file ...] > map.json
// Test files default to tests/**/*.test.ts.
//
// map.json: { tests: { <test>: { passed, seconds } },
//             lines: { <src file>: { <line>: [<test>, ...] } } }
import { spawn } from 'node:child_process'
import {
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { linesRunIn } from './coverage.mjs'
import { testCommand } from './run-test.mjs'

const args = process.argv.slice(2)
const option = (name, fallback) => {
  const at = args.indexOf(name)
  return at < 0 ? fallback : args.splice(at, 2)[1]
}
const jobs = Number(option('--jobs', 3))
const limitMs = Number(option('--limit-ms', 600000))
const [mutantsFile, ...given] = args
const mutants = JSON.parse(readFileSync(mutantsFile, 'utf8'))
const root = process.cwd()
const wanted = new Map()
for (const { file, line } of mutants) {
  if (!wanted.has(file)) wanted.set(file, new Set())
  wanted.get(file).add(line)
}
const tests = given.length ? given : globSync('tests/**/*.test.ts').sort()

// Coverage URLs carry the real path: on macOS /tmp is a link to /private/tmp,
// and a map made under the link's name would come out empty.
const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'mutation-map-'))
const result = { tests: {}, lines: {} }

const runOne = (test) =>
  new Promise((done) => {
    const dir = join(scratch, test.replaceAll('/', '_'))
    const started = Date.now()
    const [command, ...rest] = testCommand(test)
    const child = spawn(command, rest, {
      stdio: 'ignore',
      detached: true,
      env: { ...process.env, NODE_V8_COVERAGE: dir },
    })
    const limit = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // Gone already.
      }
    }, limitMs)
    child.on('close', (status) => {
      clearTimeout(limit)
      const seconds = Math.round((Date.now() - started) / 100) / 10
      const passed = status === 0
      result.tests[test] = { passed, seconds }
      if (passed)
        for (const [file, lines] of linesRunIn(dir, root, wanted)) {
          const everyLine = lines.has(Infinity)
          for (const line of wanted.get(file))
            if (everyLine || lines.has(line))
              ((result.lines[file] ??= {})[line] ??= []).push(test)
        }
      else console.error(`baseline: ${test} failed (${status ?? 'killed'})`)
      rmSync(dir, { recursive: true, force: true })
      console.error(
        `${Object.keys(result.tests).length}/${tests.length} ${test} ${seconds}s`,
      )
      done()
    })
  })

const queue = [...tests]
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (queue.length) await runOne(queue.shift())
  }),
)
rmSync(scratch, { recursive: true, force: true })
// Test lists in a stable order, whichever finished first.
for (const lines of Object.values(result.lines))
  for (const list of Object.values(lines)) list.sort()
process.stdout.write(`${JSON.stringify(result)}\n`)
