#!/usr/bin/env node
// Runs one shard of a plan (plan.mjs): each mutant against the tests that
// execute its line, one JSON line per mutant.
//
// Usage, from the repository root with a current build (npm run build):
//   node scripts/mutation/run-shard.mjs plan.json <shard> results.jsonl
// Settings, in the environment:
//   MUTATION_JOBS         test files run at once for one mutant (default 2)
//   MUTATION_BUDGET_S     most seconds one mutant may take (default 900)
//   MUTATION_DEADLINE_S   seconds after which the shard stops starting
//                         mutants, so its results are still uploaded (default 19800)
//
// A mutant is applied to src/ (tests that import the source, through tsx) and
// to its built file in dist/ (gateways the tests start), transpiled on its own
// (which produces what the build does, byte for byte). Its status:
//   killed    a test failed
//   timeout   a test ran far past its unmutated time (counts as noticed)
//   survived  every test that runs the line passed, or none runs it
//   error     not decided: the budget ran out, or the shard's time did
// A test that notices a mutant is first run unmutated on this runner; if that
// fails too, the test is left out of the rest of the shard and the mutant is
// run again without it, so a test broken here cannot "kill" anything.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { applyMutant } from './mutants.mjs'
import { runTest } from './run-test.mjs'

const [planFile, shardArg, out] = process.argv.slice(2)
if (!out) {
  console.error('Usage: run-shard.mjs plan.json <shard> results.jsonl')
  process.exit(2)
}
const shard = Number(shardArg)
const jobs = Number(process.env.MUTATION_JOBS ?? 2)
const budgetMs = Number(process.env.MUTATION_BUDGET_S ?? 900) * 1000
const deadline =
  Date.now() + Number(process.env.MUTATION_DEADLINE_S ?? 19800) * 1000
const plan = JSON.parse(readFileSync(planFile, 'utf8'))
const mutants = plan.mutants.filter((mutant) => mutant.shard === shard)

const ts = createRequire(`${process.cwd()}/`)('typescript')
const config = ts.getParsedCommandLineOfConfigFile(
  'tsconfig.build.json',
  {},
  { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} },
).options
// The build is NodeNext with "type": "module"; on its own a file cannot tell
// it is a module, so say so.
const compilerOptions = {
  ...config,
  module: ts.ModuleKind.ESNext,
  moduleResolution: undefined,
  declaration: false,
  sourceMap: false,
}
const builtPath = (file) =>
  file.replace(/^src\//, 'dist/').replace(/\.ts$/, '.js')
const build = (file, text) =>
  ts.transpileModule(text, { compilerOptions, fileName: file }).outputText

// The files as they are, to put back after every mutant (and on a signal).
const originals = new Map()
for (const { file } of mutants)
  if (!originals.has(file))
    originals.set(file, {
      source: readFileSync(file, 'utf8'),
      built: readFileSync(builtPath(file), 'utf8'),
    })
// A mutant's offsets are into the source the plan was made from.
for (const [file, { source, built }] of originals)
  if (build(file, source) !== built) {
    console.error(
      `${builtPath(file)} is not what ${file} builds to: run npm run build`,
    )
    process.exit(2)
  }
const restore = (file) => {
  writeFileSync(file, originals.get(file).source)
  writeFileSync(builtPath(file), originals.get(file).built)
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    for (const file of originals.keys()) restore(file)
    process.exit(130)
  })

const limitFor = (test) => (3 * (plan.tests[test]?.seconds ?? 60) + 60) * 1000
// Tests run unmutated on this runner: true if they passed.
const verified = new Map()
const broken = new Set()

// The mutant's tests, `jobs` at a time, until one notices it, the budget runs
// out, or all pass. Resolves { status, by }.
const runMutant = async (tests, until) => {
  const controller = new AbortController()
  const queue = [...tests]
  let verdict = null
  const lane = async () => {
    while (queue.length && !verdict) {
      const test = queue.shift()
      const left = until - Date.now()
      if (left <= 0) break
      const limit = Math.min(limitFor(test), left)
      const result = await runTest(test, limit, controller.signal)
      if (verdict) return
      if (result.outcome === 'failed')
        verdict = { status: 'killed', by: { test, failed: result.failed } }
      else if (result.outcome === 'timeout' && limit === limitFor(test))
        verdict = { status: 'timeout', by: { test, seconds: result.seconds } }
      else if (result.outcome === 'timeout') queue.unshift(test)
      if (verdict) controller.abort()
    }
  }
  await Promise.all(Array.from({ length: jobs }, lane))
  if (verdict) return verdict
  if (queue.length || Date.now() >= until)
    return {
      status: 'error',
      by: {
        reason: `budget: ${queue.length} of ${tests.length} tests not run`,
      },
    }
  return { status: 'survived', by: null }
}

writeFileSync(out, '')
const record = (mutant, fields) =>
  appendFileSync(
    out,
    `${JSON.stringify({
      id: mutant.id,
      file: mutant.file,
      line: mutant.line,
      mutation: `${mutant.kind}: ${mutant.text}`,
      replacement: mutant.replacement,
      tests: mutant.tests,
      ...fields,
    })}\n`,
  )

const started = Date.now()
for (const [index, mutant] of mutants.entries()) {
  if (Date.now() >= deadline) {
    record(mutant, {
      status: 'error',
      by: { reason: 'the shard ran out of time' },
      seconds: 0,
    })
    continue
  }
  const began = Date.now()
  const until = Math.min(began + budgetMs, deadline)
  let result
  for (;;) {
    const tests = mutant.tests.filter((test) => !broken.has(test))
    if (tests.length === 0) {
      result = { status: 'survived', by: null }
      break
    }
    const source = originals.get(mutant.file).source
    const mutated = applyMutant(source, mutant)
    writeFileSync(mutant.file, mutated)
    writeFileSync(builtPath(mutant.file), build(mutant.file, mutated))
    try {
      result = await runMutant(tests, until)
    } finally {
      restore(mutant.file)
    }
    const test = result.by?.test
    if (!test || verified.has(test)) break
    // First time this test noticed anything here: does it pass unmutated?
    const baseline = await runTest(test, limitFor(test))
    verified.set(test, baseline.outcome === 'passed')
    if (verified.get(test)) break
    console.error(
      `baseline: ${test} fails unmutated on this runner (${baseline.outcome}); left out`,
    )
    broken.add(test)
  }
  const seconds = Math.round((Date.now() - began) / 100) / 10
  record(mutant, { ...result, seconds })
  console.error(
    `${index + 1}/${mutants.length} ${mutant.file}:${mutant.line} ${mutant.kind}: ${result.status} (${seconds}s, ${Math.round((Date.now() - started) / 60000)} min in)`,
  )
}
if (broken.size)
  console.error(
    `tests broken on this runner, left out: ${[...broken].join(' ')}`,
  )
