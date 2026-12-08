import { test } from 'node:test'
import assert from 'node:assert/strict'
import ts from 'typescript'
import {
  applyMutant,
  changedLines,
  listMutants,
} from '../scripts/mutation/mutants.mjs'
import { orderTests, splitShards } from '../scripts/mutation/shards.mjs'
import { decodeMappings, linesRun } from '../scripts/mutation/coverage.mjs'
import { mergeResults, summarize } from '../scripts/mutation/report.mjs'

// The tools the mutation workflow (.github/workflows/mutation.yaml) runs.

const source = [
  "const top = 'module level: not mutated'",
  'export function f(a: number, b: boolean) {',
  '  const x = a + 1',
  '  if (a === 1 && b) return x',
  "  if (a < 0) throw new TypeError('negative')",
  '  console.log(a)',
  '  return a >= 2',
  '}',
  '',
].join('\n')

test('every kind of mutant, inside functions only', () => {
  const mutants = listMutants(ts, 'src/f.ts', source)
  assert.deepEqual(
    mutants.map(({ line, kind, replacement }) => [line, kind, replacement]),
    [
      [3, 'value is undefined', '(undefined as any)'],
      [4, 'condition inverted', '!(a === 1 && b)'],
      [4, '&& becomes ||', '||'],
      [4, '=== becomes !==', '!=='],
      [4, 'returns undefined', '(undefined as any)'],
      [5, 'condition inverted', '!(a < 0)'],
      [5, '< becomes >=', '>='],
      [5, 'throws a bare Error', 'new Error()'],
      [6, 'not run', 'void 0'],
      [7, 'returns undefined', '(undefined as any)'],
      [7, '>= becomes <', '<'],
    ],
  )
  const inverted = mutants.find((m) => m.kind === '< becomes >=')
  assert.match(applyMutant(source, inverted), /if \(a >= 0\) throw/)
  assert.equal(
    applyMutant(
      source,
      mutants.find((m) => m.kind === 'not run'),
    ).split('\n')[5],
    '  void 0',
  )
})

test('in a JavaScript file, undefined is not cast', () => {
  const [mutant] = listMutants(ts, 'a.mjs', 'function g() { return 1 }')
  assert.equal(mutant.replacement, '(undefined)')
})

test('the lines a -U0 diff adds or changes, per file', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -3 +3 @@ x',
    '@@ -10,2 +11,3 @@',
    '@@ -20,4 +22,0 @@',
    'diff --git a/src/gone.ts b/src/gone.ts',
    '--- a/src/gone.ts',
    '+++ /dev/null',
    '@@ -1,5 +0,0 @@',
    'diff --git a/src/new.ts b/src/new.ts',
    '--- /dev/null',
    '+++ b/src/new.ts',
    '@@ -0,0 +1,2 @@',
  ].join('\n')
  const changed = changedLines(diff)
  assert.deepEqual([...changed.keys()], ['src/a.ts', 'src/new.ts'])
  assert.deepEqual([...changed.get('src/a.ts')!], [3, 11, 12, 13])
  assert.deepEqual([...changed.get('src/new.ts')!], [1, 2])
})

test('shards balance expected time and keep the plan order inside', () => {
  const mutants = [10, 1, 1, 1, 7, 2].map((cost, index) => ({ index, cost }))
  const shards = splitShards(mutants, 3, (m: { cost: number }) => m.cost)
  assert.deepEqual(
    shards.map((shard: { index: number }[]) => shard.map((m) => m.index)),
    [[0], [4], [1, 2, 3, 5]],
  )
  // Never more shards than mutants, and never an empty one.
  assert.equal(splitShards(mutants.slice(0, 2), 90, () => 1).length, 2)
  assert.deepEqual(
    splitShards([], 5, () => 1),
    [],
  )
})

test('tests named after the file go first, then the quickest', () => {
  assert.deepEqual(
    orderTests(
      'src/lib/oauthGrant.ts',
      [
        'tests/slow.test.ts',
        'tests/quick.test.ts',
        'tests/oauthGrantE2e.test.ts',
      ],
      {
        'tests/slow.test.ts': 30,
        'tests/quick.test.ts': 1,
        'tests/oauthGrantE2e.test.ts': 60,
      },
    ),
    [
      'tests/oauthGrantE2e.test.ts',
      'tests/quick.test.ts',
      'tests/slow.test.ts',
    ],
  )
})

test('coverage offsets map back to the source lines that ran', () => {
  const ts2 =
    'export function h(n: number) {\n  if (n) {\n    return 1\n  }\n  return 2\n}\n'
  const { outputText, sourceMapText } = ts.transpileModule(ts2, {
    compilerOptions: { sourceMap: true, module: ts.ModuleKind.ESNext },
  })
  const segments = decodeMappings(JSON.parse(sourceMapText!).mappings)
  const js = outputText.split('\n')
  const at = (text: string, from = 0) => outputText.indexOf(text, from)
  // h ran once with n = 0: the first return's block never did.
  const functions = [
    {
      functionName: '',
      ranges: [{ startOffset: 0, endOffset: outputText.length, count: 1 }],
    },
    {
      functionName: 'h',
      ranges: [
        {
          startOffset: at('function h'),
          endOffset: at('return 2') + 10,
          count: 1,
        },
        // V8's block range for the `if` body.
        {
          startOffset: at('{', at('if (n)')),
          endOffset: at('}', at('return 1')) + 1,
          count: 0,
        },
      ],
    },
  ]
  const lines = linesRun(
    functions,
    segments,
    js.map((line) => line.length),
  )
  // Line 4's `}` also maps to the code just after the block, which ran.
  assert.deepEqual([...lines].sort(), [1, 2, 4, 5, 6])
})

test('the report: a missing shard shows as undecided, survivors listed', () => {
  const planned = [
    {
      id: 'src/b.ts#1',
      file: 'src/b.ts',
      line: 4,
      kind: 'not run',
      text: 'g()',
      replacement: 'void 0',
      tests: [],
      shard: 2,
    },
  ]
  const results = [
    {
      id: 'src/a.ts#2',
      file: 'src/a.ts',
      line: 9,
      mutation: 'condition inverted: if (a | b)',
      tests: ['t'],
      status: 'survived',
    },
    {
      id: 'src/a.ts#1',
      file: 'src/a.ts',
      line: 3,
      mutation: 'not run: f()',
      tests: ['t'],
      status: 'killed',
    },
  ]
  const rows = mergeResults(results, planned)
  assert.deepEqual(
    rows.map((row: { id: string; status: string }) => [row.id, row.status]),
    [
      ['src/a.ts#1', 'killed'],
      ['src/a.ts#2', 'survived'],
      ['src/b.ts#1', 'error'],
    ],
  )
  const summary = summarize(rows)
  assert.match(summary, /\| src\/a\.ts \| 2 \| 1 \| 0 \| 1 \| 0 \| 50\.0% \|/)
  assert.match(
    summary,
    /\| src\/a\.ts:9 \| condition inverted: if \(a \\\| b\) \| 1 \|/,
  )
  assert.match(summary, /shard 2 reported nothing/)
})
