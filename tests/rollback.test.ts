import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dockerMoves, earlier, tapCommit } from '../scripts/rollback.mjs'

// What a rollback would move (scripts/rollback.mjs). The moving itself is
// rehearsed whole by .github/workflows/rollback.yaml.

test('only an earlier release is one to go back to', () => {
  assert.equal(earlier('4.4.0', '4.5.0'), true)
  assert.equal(earlier('4.9.0', '4.10.0'), true)
  assert.equal(earlier('4.5.0', '4.5.0'), false)
  assert.equal(earlier('4.10.0', '4.9.9'), false)
  assert.equal(earlier('5.0.0', '4.9.9'), false)
})

test('every image name without a version moves, each to its own image', () => {
  const at = 'ghcr.io/supercorp-ai/supergateway'
  const bake = {
    target: {
      common: {},
      base: { tags: [`${at}:latest`, `${at}:4.4.0`, `${at}:base`] },
      uvx: { tags: ['supercorp/supergateway:uvx', `${at}:uvx`] },
      deno: { tags: [`${at}:deno`, `${at}:4.4.0-deno`, 'other:4.4.0-deno'] },
    },
  }
  assert.deepEqual(dockerMoves(bake, '4.4.0'), [
    { repository: at, alias: 'latest', to: '4.4.0' },
    { repository: at, alias: 'base', to: '4.4.0' },
    { repository: at, alias: 'deno', to: '4.4.0-deno' },
  ])
  assert.throws(() => dockerMoves(bake, '4.3.0'), /tags nothing that moves/)
})

test('the formula of a release is the last the tap had for it', () => {
  const log = [
    `${'a'.repeat(40)} supergateway 4.5.0: Intel Macs run on Node's own build`,
    `${'b'.repeat(40)} supergateway 4.5.0`,
    `${'c'.repeat(40)} supergateway 4.4.0`,
    `${'d'.repeat(40)} supergateway 4.4.01`,
  ].join('\n')
  assert.equal(tapCommit(log, '4.5.0'), 'a'.repeat(40))
  assert.equal(tapCommit(log, '4.4.0'), 'c'.repeat(40))
  assert.equal(tapCommit(log, '4.3.0'), undefined)
})

test('it refuses a version that is no stable release, and an unknown channel', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['scripts/rollback.mjs', ...args], {
      encoding: 'utf8',
    })
  for (const [args, reason] of [
    [['apply', '4.5.0-rc.1'], /a stable version/],
    [['apply'], /a stable version/],
    [['undo', '4.4.0'], /plan or apply/],
    [['plan', '4.4.0', 'winget'], /no channel winget/],
  ] as const) {
    const { status, stderr } = run(...args)
    assert.notEqual(status, 0)
    assert.match(stderr, reason)
  }
})

test('the workflow moves nothing unless told to, and only from main', () => {
  // Windows checks it out with CRLF line endings.
  const workflow = readFileSync(
    '.github/workflows/rollback.yaml',
    'utf8',
  ).replace(/\r\n/g, '\n')
  assert.match(workflow, /apply:\n(?: {8}.*\n)*? {8}default: false\n/)
  const jobs = workflow.slice(workflow.indexOf('\njobs:')).split(/\n {2}(?=\w)/)
  const applying = jobs.filter((job) => job.includes('rollback.mjs apply'))
  assert.equal(applying.length, 2)
  for (const job of applying)
    assert.match(
      job,
      /\n {4}if: inputs\.apply && github\.ref == 'refs\/heads\/main'\n/,
    )
})
