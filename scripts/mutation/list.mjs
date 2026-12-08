#!/usr/bin/env node
// Lists the mutants on the source lines changed since a git ref, as JSON.
//
// Usage, from the repository root:
//   node scripts/mutation/list.mjs <base ref> [file or glob ...] > mutants.json
// Files default to every source file under src/. Globs are git pathspec
// globs, so `src/lib/oauth*.ts` and `src/**/*.ts` both work; one argument may
// also hold several, separated by spaces or commas.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { changedLines, listMutants } from './mutants.mjs'

const [base, ...patterns] = process.argv.slice(2)
if (!base) {
  console.error('Usage: list.mjs <base ref> [file or glob ...]')
  process.exit(2)
}
const ts = createRequire(`${process.cwd()}/`)('typescript')
const specs = patterns
  .flatMap((pattern) => pattern.split(/[\s,]+/))
  .filter(Boolean)
  .map((pattern) => `:(glob)${pattern}`)
const diff = execFileSync(
  'git',
  [
    'diff',
    '-U0',
    '--no-color',
    '--no-renames',
    base,
    '--',
    ...(specs.length ? specs : ['src']),
  ],
  { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
)
const mutants = []
for (const [file, lines] of [...changedLines(diff)].sort(([a], [b]) =>
  a.localeCompare(b),
)) {
  // Only what the build compiles: declarations and other files have no code.
  if (!/^src\/.*\.ts$/.test(file) || file.endsWith('.d.ts')) continue
  listMutants(ts, file, readFileSync(file, 'utf8'))
    .filter((mutant) => lines.has(mutant.line))
    .forEach((mutant, index) =>
      mutants.push({ id: `${file}#${index + 1}`, file, ...mutant }),
    )
}
process.stdout.write(`${JSON.stringify(mutants, null, 1)}\n`)
console.error(
  `${mutants.length} mutants in ${new Set(mutants.map((m) => m.file)).size} files changed since ${base}`,
)
