#!/usr/bin/env node
// The mutation workflow's step summary (.github/workflows/mutation.yaml),
// from `supercov runs <run> mutants --format jsonl`: the score by file, then
// every survivor. Supercov's own markdown shows the first 25 survivors only.
//
// Usage: node scripts/mutation-summary.mjs <mutants.jsonl> <base> > summary.md
//
// The score is Supercov's: killed or timed out, of the mutants with a verdict
// that counts (killed, timeout, survived, no coverage). Equivalent and
// unviable mutants count for nothing, nor do accepted ones; a mutant left without a verdict (a
// shard's budget ran out) is counted apart.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const COUNTED = ['killed', 'timeout', 'survived', 'no-coverage']

export function summarize(mutants, base) {
  // An accepted survivor (supercov.accepted.json, its reason in
  // `strong.accepted`) is counted apart, as Supercov does, not as alive.
  const verdict = (mutant) =>
    mutant.strong?.accepted
      ? 'accepted'
      : (mutant.strong?.status ?? 'undecided')
  const tally = (rows) => {
    const count = {}
    for (const row of rows) count[verdict(row)] = (count[verdict(row)] ?? 0) + 1
    const counted = COUNTED.reduce((sum, s) => sum + (count[s] ?? 0), 0)
    const noticed = (count.killed ?? 0) + (count.timeout ?? 0)
    return {
      count,
      score: counted ? `${((100 * noticed) / counted).toFixed(1)}%` : '–',
    }
  }
  const n = (count, status) => count[status] ?? 0
  const other = (count) =>
    Object.entries(count)
      .filter(([status]) => !COUNTED.includes(status))
      .reduce((sum, [, k]) => sum + k, 0)
  const all = tally(mutants)
  const lines = [
    `## Mutation testing since \`${base}\``,
    '',
    `${mutants.length} mutants: ${Object.entries(all.count)
      .map(([status, k]) => `${k} ${status}`)
      .join(
        ', ',
      )}. Score **${all.score}** (killed or timed out, of killed, timed out, survived and no coverage).`,
    '',
    '| File | Mutants | Killed | Timeout | Survived | No coverage | Other | Score |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ]
  const files = [...new Set(mutants.map((m) => m.file))].sort()
  for (const file of files) {
    const rows = mutants.filter((m) => m.file === file)
    const { count, score } = tally(rows)
    lines.push(
      `| ${file} | ${rows.length} | ${n(count, 'killed')} | ${n(count, 'timeout')} | ${n(count, 'survived')} | ${n(count, 'no-coverage')} | ${other(count)} | ${score} |`,
    )
  }
  const cell = (text) =>
    String(text)
      .replace(/\s+/g, ' ')
      .slice(0, 100)
      .replaceAll('|', '\\|')
      .replaceAll('`', "'")
  const survivors = mutants.filter((m) => verdict(m) === 'survived')
  lines.push('', `### Survivors (${survivors.length})`, '')
  if (survivors.length) {
    lines.push('| Where | Mutator | Mutation |', '| --- | --- | --- |')
    for (const m of survivors)
      lines.push(
        `| ${m.file}:${m.span.start[0]} | ${m.mutator} | ${cell(m.original)} → ${cell(m.replacement)} |`,
      )
  }
  return `${lines.join('\n')}\n`
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, base] = process.argv.slice(2)
  const mutants = readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  process.stdout.write(summarize(mutants, base))
}
