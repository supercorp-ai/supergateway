import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expectedPhases, PHASES, verdict } from '../scripts/soak-verdict.mjs'

// The soak campaign's verdict (.github/workflows/release-soak.yaml): every
// phase its duration implies must run and pass, so a five-hour run can't go
// green as a 15-hour one (run 49007191649, 2026-12-12).

// Windows checks the workflow out with CRLF line endings.
const workflow = readFileSync(
  join(import.meta.dirname, '..', '.github', 'workflows', 'release-soak.yaml'),
  'utf8',
).replace(/\r\n/g, '\n')

// The `needs` context of a campaign of `duration` where every phase it runs
// passed and the rest were skipped, with `changes` on top.
const needsOf = (duration: string, changes: Record<string, string> = {}) =>
  Object.fromEntries(
    PHASES.map((phase) => [
      phase,
      {
        result:
          changes[phase] ??
          (expectedPhases(duration).includes(phase) ? 'success' : 'skipped'),
      },
    ]),
  )

test('each duration needs the phases the workflow runs for it, in order', () => {
  assert.deepEqual(expectedPhases('canary'), ['canary'])
  assert.deepEqual(expectedPhases('five-hours'), ['canary', 'first'])
  assert.deepEqual(expectedPhases('fifteen-hours'), [
    'canary',
    'first',
    'second',
    'third',
  ])
  assert.deepEqual(expectedPhases('twenty-five-hours'), [
    'canary',
    'first',
    'second',
    'third',
    'fourth',
    'fifth',
  ])
  assert.deepEqual(expectedPhases('forty-eight-hours'), PHASES)
  assert.throws(() => expectedPhases('ten-hours'), /Unknown soak duration/)
  // The workflow's phases are these, in this order, and its verdict waits
  // for every one.
  const lanes = [
    ...workflow.matchAll(
      /^ {2}([a-z]+):\n(?: {4}.*\n)*? {4}uses: \.\/\.github\/workflows\/release-soak-lane\.yaml$/gm,
    ),
  ].map((match) => match[1])
  assert.deepEqual(lanes, PHASES)
  assert.match(workflow, new RegExp(`needs: \\[${PHASES.join(', ')}\\]`))
  // Its duration choices are the ones known here.
  const choices = /options: \[(canary, five-hours[^\]]*)\]/.exec(workflow)
  assert.ok(choices)
  for (const duration of choices[1].split(', ')) expectedPhases(duration)
})

test('a campaign passes when every phase its duration needs passed', () => {
  for (const duration of [
    'canary',
    'five-hours',
    'fifteen-hours',
    'twenty-five-hours',
    'forty-eight-hours',
  ]) {
    const { failed, summary } = verdict(needsOf(duration), duration)
    assert.deepEqual(failed, [])
    assert.match(
      summary,
      new RegExp(`Every phase a \`${duration}\` campaign needs ran and passed`),
    )
    assert.match(
      summary,
      new RegExp(
        `\\*\\*Duration:\\*\\* \`${duration}\`\\. \\*\\*Phases it needs:\\*\\* ${expectedPhases(duration).join(', ')}\\.`,
      ),
    )
  }
  const { summary } = verdict(needsOf('fifteen-hours'), 'fifteen-hours')
  assert.match(summary, /\| third \| yes \| success \|/)
  assert.match(summary, /\| fourth \| no \| skipped \|/)
})

test('a phase the duration needs that was skipped, missing or did not pass fails it', () => {
  // A five-hour run's results, taken for a 15-hour campaign.
  const short = verdict(needsOf('five-hours'), 'fifteen-hours')
  assert.deepEqual(short.failed, ['second', 'third'])
  assert.match(
    short.summary,
    /\*\*2 phase\(s\) did not pass:\*\* second, third/,
  )
  assert.match(short.summary, /skipped is not a pass/)
  assert.match(short.summary, /\| second \| yes \| skipped \|/)
  for (const result of ['failure', 'cancelled', 'skipped'])
    assert.deepEqual(
      verdict(needsOf('fifteen-hours', { first: result }), 'fifteen-hours')
        .failed,
      ['first'],
    )
  const { third: _, ...noThird } = needsOf('fifteen-hours')
  const missing = verdict(noThird, 'fifteen-hours')
  assert.deepEqual(missing.failed, ['third'])
  assert.match(missing.summary, /\| third \| yes \| missing \|/)
})

test('a phase the duration does not need fails it only if it failed or was cancelled', () => {
  for (const [result, failed] of [
    ['failure', ['fourth']],
    ['cancelled', ['fourth']],
    ['success', []],
    ['skipped', []],
  ] as const)
    assert.deepEqual(
      verdict(needsOf('fifteen-hours', { fourth: result }), 'fifteen-hours')
        .failed,
      failed,
    )
  // Not in the needs context at all: nothing ran.
  const { fourth: _, ...noFourth } = needsOf('fifteen-hours')
  assert.deepEqual(verdict(noFourth, 'fifteen-hours').failed, [])
})

const directory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'soak-verdict-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  return dir
}

const run = (duration: string, env: Record<string, string | undefined>) =>
  spawnSync(process.execPath, ['scripts/soak-verdict.mjs', duration], {
    encoding: 'utf8',
    env: {
      ...process.env,
      NEEDS: undefined,
      GITHUB_STEP_SUMMARY: undefined,
      ...env,
    },
  })

test('run as the workflow runs it: the summary, and its exit code', (t) => {
  const summaryFile = join(directory(t), 'summary.md')
  const pass = run('fifteen-hours', {
    NEEDS: JSON.stringify(needsOf('fifteen-hours')),
    GITHUB_STEP_SUMMARY: summaryFile,
  })
  assert.equal(pass.status, 0, pass.stderr)
  assert.match(pass.stdout, /Duration:\*\* `fifteen-hours`/)
  assert.equal(readFileSync(summaryFile, 'utf8'), pass.stdout)
  // Without a summary file, it only prints; a five-hour run fails as a
  // 15-hour campaign.
  const fail = run('fifteen-hours', {
    NEEDS: JSON.stringify(needsOf('five-hours')),
  })
  assert.equal(fail.status, 1)
  assert.match(fail.stdout, /did not pass:\*\* second, third/)
  // No needs at all: every phase the duration needs is missing.
  const none = run('canary', {})
  assert.equal(none.status, 1)
  assert.match(none.stdout, /\| canary \| yes \| missing \|/)
  // An unknown duration is refused.
  const unknown = run('ten-hours', { NEEDS: '{}' })
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /Unknown soak duration: ten-hours/)
  // Imported rather than run, it only exports.
  const imported = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "await import('./scripts/soak-verdict.mjs'); console.log('imported')",
    ],
    { encoding: 'utf8' },
  )
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(imported.stdout, 'imported\n')
})
