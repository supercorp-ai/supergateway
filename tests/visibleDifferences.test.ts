import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  added,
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
