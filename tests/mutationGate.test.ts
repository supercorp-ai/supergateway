import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { judge } from '../scripts/mutation-gate.mjs'

// Whether a share of the mutation workflow (.github/workflows/mutation.yaml)
// passes, from its errors' reasons.

const UNPLACEABLE = 'no switch could be placed (no-placeable-ancestor)'

test('a share with no errors passes, saying nothing', () => {
  assert.deepEqual(judge(0, { a: { status: 'killed' } }), {
    lines: [],
    code: 0,
  })
})

test('an error Supercov could place no switch for is warned of, not failed on', () => {
  assert.deepEqual(
    judge(1, {
      a: { status: 'killed' },
      'src/api.ts:1:1-9:2:BlockStatement:{}': {
        status: 'error',
        reason: UNPLACEABLE,
      },
    }),
    {
      lines: [
        `::warning::src/api.ts:1:1-9:2:BlockStatement:{}: ${UNPLACEABLE} (Supercov's own)`,
      ],
      code: 0,
    },
  )
})

test('any other error fails the share, beside a known one', () => {
  const { lines, code } = judge(2, {
    a: { status: 'error', reason: UNPLACEABLE },
    b: {
      status: 'error',
      reason: 'tests/x.test.ts does not finish without a mutant',
    },
    c: { status: 'error' },
  })
  assert.equal(code, 1)
  assert.equal(lines.length, 2)
  assert.equal(lines[1], '::error::2 mutant(s) ended as errors')
})

test('errors the run does not list fail the share', () => {
  assert.deepEqual(judge(2, { a: { status: 'error', reason: UNPLACEABLE } }), {
    lines: [
      `::warning::a: ${UNPLACEABLE} (Supercov's own)`,
      '::error::1 mutant(s) ended as errors',
    ],
    code: 1,
  })
})

test('the command reads the share and its run, and exits as judged', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mutation-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'runs', 'run_1'), { recursive: true })
  const share = join(dir, 'shard-1.json')
  const write = (error: number, mutants: object) => {
    writeFileSync(share, JSON.stringify({ run: 'run_1', summary: { error } }))
    writeFileSync(
      join(dir, 'runs', 'run_1', 'strong-mutation.json'),
      JSON.stringify({ mutants }),
    )
  }
  const gate = () =>
    execFileSync(
      process.execPath,
      ['scripts/mutation-gate.mjs', share, join(dir, 'runs')],
      { encoding: 'utf8' },
    )
  write(1, { a: { status: 'error', reason: UNPLACEABLE } })
  assert.equal(gate(), `::warning::a: ${UNPLACEABLE} (Supercov's own)\n`)
  write(1, { a: { status: 'error', reason: 'other' } })
  assert.throws(gate, (error: { status: number; stdout: string }) => {
    assert.equal(error.status, 1)
    assert.equal(error.stdout, '::error::1 mutant(s) ended as errors\n')
    return true
  })
})
