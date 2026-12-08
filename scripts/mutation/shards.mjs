// Splits mutants into shards of about equal expected time: the most expensive
// first, each to the shard with the least so far. Returns `count` arrays (fewer
// if there are fewer mutants), none empty. Mutants keep their relative order
// within a shard, so a shard works through one file at a time.
export function splitShards(mutants, count, cost) {
  const shards = Array.from(
    { length: Math.max(1, Math.min(count, mutants.length)) },
    () => ({ total: 0, items: [] }),
  )
  const order = mutants
    .map((mutant, index) => ({ mutant, index, cost: cost(mutant) }))
    .sort((a, b) => b.cost - a.cost || a.index - b.index)
  for (const entry of order) {
    let lightest = shards[0]
    for (const shard of shards)
      if (shard.total < lightest.total) lightest = shard
    lightest.total += entry.cost
    lightest.items.push(entry)
  }
  return shards
    .filter((shard) => shard.items.length)
    .map((shard) =>
      shard.items
        .sort((a, b) => a.index - b.index)
        .map((entry) => entry.mutant),
    )
}

// The order to run a mutant's tests in: the ones named after its file first
// (the likeliest to notice), then the quickest.
export function orderTests(file, tests, seconds) {
  const stem = file.split('/').pop().replace(/\.ts$/, '').toLowerCase()
  const named = (test) => test.split('/').pop().toLowerCase().includes(stem)
  return [...tests].sort(
    (a, b) =>
      Number(named(b)) - Number(named(a)) ||
      (seconds[a] ?? 0) - (seconds[b] ?? 0) ||
      a.localeCompare(b),
  )
}
