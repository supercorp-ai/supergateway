import { test } from 'node:test'
import assert from 'node:assert/strict'
import { summarize } from '../scripts/mutation-summary.mjs'

// The step summary of the mutation workflow (.github/workflows/mutation.yaml),
// from Supercov's mutants as JSON lines.

const mutant = (file: string, line: number, status: string | null) => ({
  file,
  span: { start: [line, 1], end: [line, 5] },
  mutator: 'EqualityOperator',
  original: 'a | b',
  replacement: 'a & b',
  strong: status === null ? null : { status },
})

test('the score by file, Supercov’s way, and every survivor', () => {
  const summary = summarize(
    [
      mutant('src/b.ts', 3, 'killed'),
      mutant('src/b.ts', 4, 'timeout'),
      mutant('src/b.ts', 5, 'survived'),
      mutant('src/b.ts', 6, 'no-coverage'),
      mutant('src/b.ts', 7, 'equivalent'),
      mutant('src/a.ts', 9, null),
    ],
    'v4.4.0',
  )
  assert.match(summary, /Score \*\*50\.0%\*\*/)
  assert.match(
    summary,
    /\| src\/a\.ts \| 1 \| 0 \| 0 \| 0 \| 0 \| 1 \| – \|\n\| src\/b\.ts \| 5 \| 1 \| 1 \| 1 \| 1 \| 1 \| 50\.0% \|/,
  )
  assert.match(summary, /### Survivors \(1\)/)
  assert.match(
    summary,
    /\| src\/b\.ts:5 \| EqualityOperator \| a \\\| b → a & b \|/,
  )
})

test('an accepted survivor is counted apart, out of the score and the survivors', () => {
  const accepted = {
    ...mutant('src/c.ts', 2, 'survived'),
    strong: { status: 'survived', accepted: 'no test can tell it apart' },
  }
  const summary = summarize(
    [mutant('src/c.ts', 1, 'killed'), accepted],
    'v4.4.0',
  )
  assert.match(
    summary,
    /2 mutants: 1 killed, 1 accepted\. Score \*\*100\.0%\*\*/,
  )
  assert.match(
    summary,
    /\| src\/c\.ts \| 2 \| 1 \| 0 \| 0 \| 0 \| 1 \| 100\.0% \|/,
  )
  assert.match(summary, /### Survivors \(0\)/)
})
