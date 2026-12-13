import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

// Supercov deals *all* mutants once. A later round may need e.g. only 7/40.
// Keep the original ownership map and denominator, even on a one-job retry.
export function matrix(
  { shardPlan, summary, remainingShards },
  width,
  original,
) {
  const { count, owners } = shardPlan
  assert(
    Number.isInteger(count) && count === width && count >= 1 && count <= 40,
  )
  const assigned = Object.values(owners)
  for (const k of assigned) assert(Number.isInteger(k) && k >= 1 && k <= count)
  if (!original) {
    assert.equal(assigned.length, summary.mutants)
    return [...new Set(assigned)].sort((a, b) => a - b)
  }
  assert.deepEqual(shardPlan, original)
  const pending = new Set()
  const shards = remainingShards.map(({ shard, mutants }) => {
    assert(mutants.length > 0)
    for (const id of mutants) {
      assert.equal(owners[id], shard)
      assert(!pending.has(id))
      pending.add(id)
    }
    return shard
  })
  assert.equal(pending.size, summary.mutants)
  assert.equal(shards.length, new Set(shards).size)
  return shards
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const plan = JSON.parse(readFileSync(process.argv[3], 'utf8'))
  const path = 'mutation-state/plan.json'
  const original =
    process.argv[2] === 'remaining'
      ? JSON.parse(readFileSync(path, 'utf8')).shardPlan
      : undefined
  const shards = matrix(plan, Number(process.env.WIDTH), original)
  if (!original)
    writeFileSync(path, JSON.stringify({ shardPlan: plan.shardPlan }))
  writeFileSync('mutation-state/shards.json', JSON.stringify(shards))
  console.log(JSON.stringify(plan.summary))
  console.log('Pending shards', shards)
}
