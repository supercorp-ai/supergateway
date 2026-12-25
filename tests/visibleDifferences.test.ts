import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  added,
  against,
  approver,
  codeOf,
  entries,
} from '../scripts/visible-differences.mjs'
import { intended, stopsTheGateway } from './crossVersion.intended.js'

// What users would notice needs an admin's `approved <code>` comment
// (scripts/visible-differences.mjs): what counts as new, and whose comment.

const listed = (now: unknown, why = 'a reason') => ({
  intended: { '1.0.0': { group: { name: { was: 1, now, why } } } },
})

test('a new entry counts, and one whose sides changed; a new reason or one taken out does not', () => {
  const base = entries(listed(2))
  assert.deepEqual(added(base, base), [])
  assert.deepEqual(added(base, entries(listed(2, 'a better reason'))), [])
  assert.deepEqual(added(base, {}), [])
  assert.deepEqual(added({}, base), [
    ['1.0.0, group, name', { was: 1, now: 2 }],
  ])
  assert.deepEqual(added(base, entries(listed(3))), [
    ['1.0.0, group, name', { was: 1, now: 3 }],
  ])
})

test("a release's own test given up counts, and so does a client that stops the gateway", () => {
  const tests = { '1.0.0': { 'a.test.ts: works': 'why' } }
  const head = entries({ stopsTheGateway: ['sse: a client'] }, tests)
  assert.deepEqual(
    added({}, head).map(([name]) => name),
    ["1.0.0's own test, a.test.ts: works", 'sse: a client'],
  )
})

test("the repository's own lists are read whole", () => {
  const names = Object.keys(entries({ intended, stopsTheGateway }))
  const count = Object.values(intended)
    .flatMap((groups) => Object.values(groups))
    .flatMap((group) => Object.keys(group)).length
  assert.equal(names.length, count + stopsTheGateway.length)
  assert.ok(count > 0)
})

test('an approval is for exactly the entries it was given for', () => {
  const one = added({}, entries(listed(2)))
  const other = added({}, entries(listed(3)))
  assert.match(codeOf(one), /^[0-9a-f]{8}$/)
  assert.notEqual(codeOf(one), codeOf(other))
  assert.equal(codeOf(one), codeOf(added({}, entries(listed(2, 'reworded')))))
})

test("only an admin's comment with the code, on a line of its own, approves", () => {
  const admins = (login: string) => login === 'maintainer'
  const by = (login: string, body: string) =>
    approver([{ user: { login }, body }], '1a2b3c4d', admins)
  assert.equal(by('maintainer', 'approved 1a2b3c4d'), 'maintainer')
  assert.equal(
    by('maintainer', 'Looks right.\r\nApproved 1a2b3c4d\r\n'),
    'maintainer',
  )
  assert.equal(by('contributor', 'approved 1a2b3c4d'), undefined)
  assert.equal(by('maintainer', 'approved ffffffff'), undefined)
  assert.equal(by('maintainer', 'approved'), undefined)
  // Asking about it, or quoting the check, is not approving.
  assert.equal(by('maintainer', 'why approved 1a2b3c4d?'), undefined)
  assert.equal(by('maintainer', '> approved 1a2b3c4d'), undefined)
  // Found among others' comments.
  assert.equal(
    approver(
      [
        { user: { login: 'contributor' }, body: 'approved 1a2b3c4d' },
        { user: { login: 'maintainer' }, body: 'approved 1a2b3c4d' },
      ],
      '1a2b3c4d',
      admins,
    ),
    'maintainer',
  )
})

test('before a release: all that is listed against latest, and nothing else', () => {
  const lists = {
    intended: {
      '1.0.0': { group: { old: { was: 1, now: 2, why: '' } } },
      '1.1.0': { group: { new: { was: 1, now: 2, why: '' } } },
    },
    stopsTheGateway: ['sse: a client'],
  }
  const tests = { '1.0.0': { 'a: old': '' }, '1.1.0': { 'a: new': '' } }
  assert.deepEqual(Object.keys(against('1.1.0', lists, tests)), [
    '1.1.0, group, new',
    "1.1.0's own test, a: new",
    'sse: a client',
  ])
  assert.deepEqual(Object.keys(against('1.2.0', lists, tests)), [
    'sse: a client',
  ])
})

// The script reads TypeScript, as Node 24, which publishes, can.
const readsTypeScript = {
  skip:
    !(process.features as { typescript?: unknown }).typescript &&
    'needs a Node that reads TypeScript',
}

test(
  'publishing stops at a list whose code was not given, and goes on with it',
  readsTypeScript,
  () => {
    const run = (latest: string, noticed = '') =>
      spawnSync(
        process.execPath,
        ['scripts/visible-differences.mjs', 'release', latest],
        {
          encoding: 'utf8',
          env: { ...process.env, NOTICED: noticed, GITHUB_STEP_SUMMARY: '' },
        },
      )
    // 4.2.2 has differences listed for good: it is behind every later release.
    const refused = run('4.2.2')
    assert.equal(refused.status, 1, refused.stderr)
    const code = /set to `([0-9a-f]{8})`/.exec(refused.stdout)?.[1]
    assert.ok(code, refused.stdout)
    const agreed = run('4.2.2', code)
    assert.equal(agreed.status, 0, agreed.stdout + agreed.stderr)
    assert.equal(run('4.2.2', 'ffffffff').status, 1)
    // Not compared with, so nothing can be said of it.
    assert.match(run('0.0.1').stderr, /not in tests\/crossVersion\.baselines/)
    assert.match(run('4.6.0-rc.1').stderr, /Not a stable version/)
  },
)
