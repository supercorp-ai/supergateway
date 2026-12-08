#!/usr/bin/env node
// Merges the shards' results into one JSONL file and writes a Markdown summary:
// the kill rate by file, then every survivor.
//
// Usage: node scripts/mutation/report.mjs <merged.jsonl> <results.jsonl ...> > summary.md
// A plan.json among the arguments adds the mutants no shard reported (a shard
// that failed or was cancelled) as errors, so nothing goes missing silently.
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// Results, sorted by file then line, with missing planned mutants as errors.
export function mergeResults(results, planned = []) {
  const byId = new Map(results.map((result) => [result.id, result]))
  for (const mutant of planned)
    if (!byId.has(mutant.id))
      byId.set(mutant.id, {
        id: mutant.id,
        file: mutant.file,
        line: mutant.line,
        mutation: `${mutant.kind}: ${mutant.text}`,
        replacement: mutant.replacement,
        tests: mutant.tests,
        status: 'error',
        by: { reason: `shard ${mutant.shard} reported nothing` },
      })
  return [...byId.values()].sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.id.localeCompare(b.id, undefined, { numeric: true }),
  )
}

const percent = (part, whole) =>
  whole ? `${((100 * part) / whole).toFixed(1)}%` : '–'
// Noticed = killed or timed out; the rate is over the mutants decided.
const tally = (rows) => {
  const count = (status) => rows.filter((row) => row.status === status).length
  const killed = count('killed')
  const timeout = count('timeout')
  const survived = count('survived')
  const error = count('error')
  return {
    killed,
    timeout,
    survived,
    error,
    rate: percent(killed + timeout, killed + timeout + survived),
  }
}
const cell = (text) => String(text).replaceAll('|', '\\|').replaceAll('`', "'")

export function summarize(rows) {
  const all = tally(rows)
  const lines = [
    '## Mutation testing',
    '',
    `${rows.length} mutants: ${all.killed} killed, ${all.timeout} timed out, ${all.survived} survived, ${all.error} not decided. Kill rate ${all.rate} (killed or timed out, of those decided).`,
    '',
    '| File | Mutants | Killed | Timed out | Survived | Not decided | Kill rate |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ]
  const files = [...new Set(rows.map((row) => row.file))]
  for (const file of files) {
    const t = tally(rows.filter((row) => row.file === file))
    lines.push(
      `| ${file} | ${t.killed + t.timeout + t.survived + t.error} | ${t.killed} | ${t.timeout} | ${t.survived} | ${t.error} | ${t.rate} |`,
    )
  }
  const survivors = rows.filter((row) => row.status === 'survived')
  lines.push('', `### Survivors (${survivors.length})`, '')
  if (survivors.length) {
    lines.push(
      '| Where | Mutation | Tests that run it |',
      '| --- | --- | ---: |',
    )
    for (const row of survivors)
      lines.push(
        `| ${row.file}:${row.line} | ${cell(row.mutation)} | ${row.tests.length || 'none'} |`,
      )
  }
  const errors = rows.filter((row) => row.status === 'error')
  if (errors.length) {
    lines.push('', `### Not decided (${errors.length})`, '')
    lines.push('| Where | Mutation | Why |', '| --- | --- | --- |')
    for (const row of errors)
      lines.push(
        `| ${row.file}:${row.line} | ${cell(row.mutation)} | ${cell(row.by?.reason ?? '')} |`,
      )
  }
  return `${lines.join('\n')}\n`
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [merged, ...inputs] = process.argv.slice(2)
  const planFile = inputs.find((input) => input.endsWith('.json'))
  const planned = planFile
    ? JSON.parse(readFileSync(planFile, 'utf8')).mutants
    : []
  const results = inputs
    .filter((input) => input.endsWith('.jsonl'))
    .flatMap((input) =>
      readFileSync(input, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    )
  const rows = mergeResults(results, planned)
  writeFileSync(
    merged,
    rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
  )
  process.stdout.write(summarize(rows))
}
