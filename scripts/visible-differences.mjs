#!/usr/bin/env node
// What a pull request adds to what users of a release would notice, and
// whether a maintainer approved exactly that.
//
// The side-by-side checks fail on any difference that isn't written down.
// Writing one down is how a pull request says it is meant, so by itself
// that stops nothing: whoever makes a change can also list it. #505 did,
// and it broke existing config files. So a new entry, or one whose sides
// changed, also needs a comment on the pull request by an admin of the
// repository, on a line of its own:
//
//   approved 1a2b3c4d
//
// The code is made from the entries, and this prints it. Entries added or
// changed later give another code, and need another approval. Only a person
// may write that comment: an agent working on a pull request never does.
//
// Counted: tests/crossVersion.intended.ts (differences, and clients known to
// stop the gateway) and tests/releasedTests.intended.json (a release's own
// tests that no longer hold). An entry taken out needs nothing.
//
// Usage: node scripts/visible-differences.mjs <base> <head>
// with PR and GITHUB_REPOSITORY, and GH_TOKEN for `gh`. Needs Node 24, which
// reads TypeScript.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Every entry by name. A new reason for one is no new difference. */
export function entries({ intended = {}, stopsTheGateway = [] }, tests = {}) {
  const all = {}
  for (const [release, groups] of Object.entries(intended))
    for (const [group, listed] of Object.entries(groups))
      for (const [name, { was, now }] of Object.entries(listed))
        all[`${release}, ${group}, ${name}`] = { was, now }
  for (const [release, listed] of Object.entries(tests))
    for (const name of Object.keys(listed))
      all[`${release}'s own test, ${name}`] = { was: 'passed', now: 'fails' }
  for (const name of stopsTheGateway)
    all[name] = { was: 'known to nobody', now: 'stops the gateway' }
  return all
}

/** The entries of `head` that `base` doesn't have as they are, by name. */
export const added = (base, head) =>
  Object.entries(head)
    .filter(
      ([name, entry]) => JSON.stringify(base[name]) !== JSON.stringify(entry),
    )
    .sort(([a], [b]) => (a < b ? -1 : 1))

export const codeOf = (list) =>
  createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 8)

/** Who approved `code`, among the comments of people `isAdmin` says are. */
export const approver = (comments, code, isAdmin) =>
  comments.find(
    ({ body, user }) =>
      body
        .split('\n')
        .some((line) => line.trim().toLowerCase() === `approved ${code}`) &&
      isAdmin(user.login),
  )?.user.login

const run = (command, ...args) =>
  execFileSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

async function at(commit) {
  const show = (file) => {
    // Not there at all, not a git failure: that must not read as "nothing".
    if (!run('git', 'ls-tree', '--name-only', commit, '--', file)) return
    return run('git', 'show', `${commit}:${file}`)
  }
  const listed = show('tests/crossVersion.intended.ts')
  const tests = show('tests/releasedTests.intended.json')
  const file = join(mkdtempSync(join(tmpdir(), 'intended-')), 'intended.ts')
  writeFileSync(file, listed ?? 'export {}')
  return entries(
    await import(pathToFileURL(file).href),
    tests && JSON.parse(tests),
  )
}

async function main([base, head]) {
  const { PR, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY } = process.env
  if (!base || !head || !PR || !GITHUB_REPOSITORY)
    throw new Error(
      'Usage: PR=<n> GITHUB_REPOSITORY=<owner/repo> node scripts/visible-differences.mjs <base> <head>',
    )
  // What the pull request adds, not what its base lacks: from where it left.
  const from = run('git', 'merge-base', base, head).trim()
  const list = added(await at(from), await at(head))
  const say = (text) => {
    console.log(text)
    if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, `${text}\n`)
  }
  if (list.length === 0) return say('Nothing new that users would notice.')
  say(`${list.length} new thing(s) users of a release would notice:\n`)
  for (const [name, { was, now }] of list)
    say(
      `- ${name}\n  - was: \`${JSON.stringify(was)}\`\n  - now: \`${JSON.stringify(now)}\``,
    )
  const code = codeOf(list)
  const comments = JSON.parse(
    run(
      'gh',
      'api',
      '--paginate',
      '--slurp',
      `repos/${GITHUB_REPOSITORY}/issues/${PR}/comments?per_page=100`,
    ),
  ).flat()
  const isAdmin = (login) =>
    run(
      'gh',
      'api',
      `repos/${GITHUB_REPOSITORY}/collaborators/${login}/permission`,
      '--jq',
      '.permission',
    ).trim() === 'admin'
  const who = approver(comments, code, isAdmin)
  if (who) return say(`\nApproved by ${who}, as ${code}.`)
  say(
    `\nNot approved. If all of it is meant, a maintainer comments on the pull request, on a line of its own:\n\n    approved ${code}\n\nThis check then runs again by itself.`,
  )
  process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.slice(2))
