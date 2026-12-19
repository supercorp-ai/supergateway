#!/usr/bin/env node
// Assertions a pull request takes away from tests that already existed.
//
// A test that was there before a change says what the gateway promised. When
// a change makes one fail, the test is presumed right: #505 rewrote a row of
// "a top-level setting must apply to some server" to match new behaviour, and
// existing config files started extra processes (#506). So a pull request
// that removes or rewrites code of an existing test must say why, in a
// section of its description headed "## Old tests changed".
//
// Every removed line counts, not only assertion calls: in a table-driven test
// the rows are the assertions (the row #505 removed was
// `[{ minProcesses: 1 }, 'minProcesses'],`). New tests, comments, blank
// lines, and lines that only moved or were reformatted don't count.
//
// Usage: node scripts/old-assertions.mjs <base> <head>
// The description is read from PR_BODY. Exits 1 when assertions were taken
// away and the description doesn't explain them.
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'

const [base, head] = process.argv.slice(2)
if (!base || !head) {
  console.error('Usage: node scripts/old-assertions.mjs <base> <head>')
  process.exit(2)
}
const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

// Lines that carry nothing a test checks.
const TRIVIA = /^\s*(\/\/.*|\/?\*.*|[{}()[\],;]*)\s*$/

// Files that existed before: modified, renamed or deleted, never added.
const files = git(
  'diff',
  '--name-status',
  '--find-renames',
  `${base}...${head}`,
  '--',
  'tests',
)
  .split('\n')
  .filter(Boolean)
  .map((line) => line.split('\t'))
  .filter(([status]) => !status.startsWith('A'))
  .map((parts) => parts[1])
  .filter((file) => /\.(test\.)?[cm]?[jt]s$/.test(file))

const normal = (line) => line.replace(/\s+/g, '').replace(/[,;]$/, '')
const taken = []
for (const file of files) {
  const diff = git('diff', '--unified=0', `${base}...${head}`, '--', file)
  const removed = []
  const added = new Map()
  let line = 0
  for (const text of diff.split('\n')) {
    const hunk = /^@@ -(\d+)/.exec(text)
    if (hunk) {
      line = Number(hunk[1])
      continue
    }
    if (text.startsWith('---') || text.startsWith('+++')) continue
    if (text.startsWith('-'))
      removed.push({ line: line++, text: text.slice(1) })
    else if (text.startsWith('+')) {
      const key = normal(text.slice(1))
      added.set(key, (added.get(key) ?? 0) + 1)
    }
  }
  for (const { line, text } of removed) {
    if (TRIVIA.test(text)) continue
    // Moved or reformatted: the same text is added back somewhere.
    const key = normal(text)
    const left = added.get(key) ?? 0
    if (left > 0) {
      added.set(key, left - 1)
      continue
    }
    taken.push(`${file}:${line}: ${text.trim()}`)
  }
}

const body = process.env.PR_BODY ?? ''
const explained = /^##\s*Old tests changed\s*\n+\s*\S/im.test(body)
const report = [
  taken.length === 0
    ? 'No line of an existing test was removed or rewritten.'
    : `${taken.length} line(s) of existing tests removed or rewritten:`,
  ...taken.slice(0, 200).map((entry) => `- ${entry}`),
  ...(taken.length > 200 ? [`- ... and ${taken.length - 200} more`] : []),
]
if (taken.length > 0)
  report.push(
    '',
    explained
      ? 'The description explains them under "## Old tests changed".'
      : 'Explain each under a "## Old tests changed" heading in the pull request description: what existing users would see differently, and why that is meant (list it as intended in tests/crossVersion.intended.ts if a release behaves the old way). Or keep the old behaviour.',
  )
console.log(report.join('\n'))
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.join('\n') + '\n')
process.exit(taken.length > 0 && !explained ? 1 : 0)
