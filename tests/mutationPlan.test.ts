import { test } from 'node:test'
import assert from 'node:assert/strict'
import { matrix } from '../scripts/mutation-plan.mjs'

const shardPlan = {
  count: 40,
  mutantSet: 'example',
  owners: { a: 40, b: 7, twin: 7 },
}
const plan = {
  shardPlan,
  summary: { mutants: 2, toRun: 1 },
  remainingShards: [{ shard: 7, mutants: ['b', 'twin'] }],
}

test('schedule populated shares, then only the original share with work left', () => {
  assert.deepEqual(matrix({ shardPlan, summary: { mutants: 3 } }, 40), [7, 40])
  assert.deepEqual(matrix(plan, 40, shardPlan), [7])
  assert.deepEqual(
    matrix(
      { ...plan, summary: { mutants: 0 }, remainingShards: [] },
      40,
      shardPlan,
    ),
    [],
  )
})

test('refuse mismatched ownership, missing or repeated work and oversized matrices', () => {
  assert.throws(() => matrix(plan, 1, shardPlan))
  assert.throws(() =>
    matrix({ ...plan, shardPlan: { ...shardPlan, count: 41 } }, 41),
  )
  assert.throws(() =>
    matrix(plan, 40, { ...shardPlan, owners: { ...shardPlan.owners, a: 7 } }),
  )
  for (const mutants of [[], ['b'], ['a', 'b'], ['b', 'b']]) {
    assert.throws(() =>
      matrix(
        { ...plan, remainingShards: [{ shard: 7, mutants }] },
        40,
        shardPlan,
      ),
    )
  }
})
