#!/usr/bin/env node
// Whether a share of the mutation workflow (.github/workflows/mutation.yaml)
// passes: it fails if any mutant ended as an error, except one Supercov
// could place no switch for, which is Supercov's own and known (5.0.1 cannot
// empty a function body that declares a function). That one is warned of.
//
// Usage: node scripts/mutation-gate.mjs <shard.json> [runs directory]
//
// The share's `--json` gives the run its verdicts went into and how many
// ended as errors; the run's strong-mutation.json gives each one's reason.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const UNPLACEABLE = 'no switch could be placed'

/** The lines to print and the exit code, for a share's errors. */
export function judge(errorCount, mutants) {
  const errors = Object.entries(mutants).filter(
    ([, mutant]) => mutant.status === 'error',
  )
  const known = errors.filter(([, mutant]) =>
    (mutant.reason ?? '').startsWith(UNPLACEABLE),
  )
  const lines = known.map(
    ([id, mutant]) => `::warning::${id}: ${mutant.reason} (Supercov's own)`,
  )
  // Errors the run does not list are unknown, so they fail too.
  const failing = Math.max(errorCount, errors.length) - known.length
  if (failing > 0) lines.push(`::error::${failing} mutant(s) ended as errors`)
  return { lines, code: failing > 0 ? 1 : 0 }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const share = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  const runs = process.argv[3] ?? '.supercov/runs'
  const { mutants } = JSON.parse(
    readFileSync(join(runs, share.run, 'strong-mutation.json'), 'utf8'),
  )
  const { lines, code } = judge(share.summary.error, mutants)
  for (const line of lines) console.log(line)
  process.exit(code)
}
