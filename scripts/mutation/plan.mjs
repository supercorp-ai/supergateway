#!/usr/bin/env node
// Gives each mutant the tests that execute its line, in the order to run them,
// and splits the mutants into shards.
//
// Usage: node scripts/mutation/plan.mjs mutants.json map.json <shards> <budget seconds> > plan.json
// plan.json's `shards` lists the shard numbers, for a workflow matrix.
import { readFileSync } from 'node:fs'
import { orderTests, splitShards } from './shards.mjs'

const [mutantsFile, mapFile, count, budget] = process.argv.slice(2)
if (!budget) {
  console.error(
    'Usage: plan.mjs mutants.json map.json <shards> <budget seconds>',
  )
  process.exit(2)
}
const mutants = JSON.parse(readFileSync(mutantsFile, 'utf8'))
const map = JSON.parse(readFileSync(mapFile, 'utf8'))
const seconds = Object.fromEntries(
  Object.entries(map.tests).map(([test, { seconds }]) => [test, seconds]),
)
const planned = mutants.map((mutant) => ({
  ...mutant,
  tests: orderTests(
    mutant.file,
    map.lines[mutant.file]?.[mutant.line] ?? [],
    seconds,
  ),
}))
// Expected time: a mutant that survives runs all its tests, and the budget
// bounds that. Killed ones cost less, but which will be is not known yet.
const cost = (mutant) =>
  5 +
  Math.min(
    Number(budget),
    mutant.tests.reduce((sum, test) => sum + seconds[test], 0),
  )
// A workflow matrix holds at most 256 jobs.
const shards = splitShards(planned, Math.min(Number(count), 256), cost)
const plan = {
  tests: map.tests,
  shards: shards.map((_, index) => index + 1),
  mutants: shards.flatMap((items, index) =>
    items.map((mutant) => ({ ...mutant, shard: index + 1 })),
  ),
}
process.stdout.write(`${JSON.stringify(plan)}\n`)
const loads = shards.map((items) => items.reduce((sum, m) => sum + cost(m), 0))
console.error(
  `${planned.length} mutants in ${shards.length} shards; ` +
    `${planned.filter((m) => m.tests.length === 0).length} on lines no test runs; ` +
    `expected at most ${Math.round(Math.max(...loads) / 60)} min a shard`,
)
