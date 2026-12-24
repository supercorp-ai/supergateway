#!/usr/bin/env node
// Point every channel people follow without a version back at an earlier
// release: npm `latest`, the Docker names with no version in them, the
// Homebrew tap and GitHub's "Latest release". Nothing is built, published or
// deleted: each still has the earlier release, and only what a name points at
// changes, so the release rolled back from stays available by its version.
//
// Usage: node scripts/rollback.mjs plan|apply <version> [channel...]
//   plan   what each channel points at now and would after; changes nothing.
//   apply  moves the ones named (npm, docker, homebrew, github; default all),
//          then reads each back.
//
// Run by .github/workflows/rollback.yaml, which has the credentials.
// scripts/rollback-rehearsal.mjs runs `apply` against registries of its own.
//
// What this can't do: Helm takes the highest chart version, so an installed
// chart is only replaced by a newer one; and `npm install -g`, `brew upgrade`
// and an image already pulled keep what they have until they fetch again.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...options,
  }).trim()

/** Whether `a` is an earlier release than `b`; both are x.y.z. */
export const earlier = (a, b) => {
  const [left, right] = [a, b].map((each) => each.split('.').map(Number))
  const at = left.findIndex((part, i) => part !== right[i])
  return at >= 0 && left[at] < right[at]
}

/**
 * The names a stable release moves, and the one each would be pointed at,
 * from what `docker buildx bake --print` says docker-bake.hcl tags: in each
 * repository, a target has one name with the version in it, and others
 * without.
 */
export function dockerMoves(bake, version) {
  const moves = []
  for (const { tags } of Object.values(bake.target)) {
    if (!tags) continue
    const split = tags.map((tag) => {
      const at = tag.lastIndexOf(':')
      return { repository: tag.slice(0, at), name: tag.slice(at + 1) }
    })
    const fixed = split.filter(
      ({ name }) => name === version || name.startsWith(`${version}-`),
    )
    for (const { repository, name } of fixed)
      for (const other of split)
        if (other.repository === repository && !fixed.includes(other))
          moves.push({ repository, alias: other.name, to: name })
  }
  assert.ok(moves.length > 0, 'docker-bake.hcl tags nothing that moves')
  return moves
}

/**
 * The last commit with the tap's formula for `version`, from
 * `git log --format='%H %s'`, newest first: one may be corrected later, as
 * "supergateway 4.5.0: ..." did.
 */
export const tapCommit = (log, version) =>
  log
    .split('\n')
    .find((line) =>
      [`supergateway ${version}`, `supergateway ${version}:`].includes(
        line.slice(41).split(' ').slice(0, 2).join(' '),
      ),
    )
    ?.slice(0, 40)

const NPM = process.env.ROLLBACK_NPM_REGISTRY ?? 'https://registry.npmjs.org'

async function tags() {
  const response = await fetch(`${NPM}/-/package/supergateway/dist-tags`, {
    signal: AbortSignal.timeout(30000),
  })
  assert.ok(response.ok, `npm registry: ${response.status}`)
  return response.json()
}

// A registry of the rehearsal's own stands in for both, if it is named.
const repositoryOf = (repository) => {
  const own = process.env.ROLLBACK_DOCKER_REGISTRY
  return own
    ? `${own}/${repository.replace(/^ghcr\.io\//, 'ghcr/')}`
    : repository
}

/** An image's digest, or nothing where there is no such image. */
function digest(image) {
  try {
    return run('crane', ['digest', image])
  } catch (error) {
    if (/MANIFEST_UNKNOWN|NAME_UNKNOWN|404/.test(error.stderr)) return undefined
    throw error
  }
}

function images(version) {
  const bake = JSON.parse(
    run('docker', ['buildx', 'bake', '--print'], {
      env: { ...process.env, CHANNEL: 'latest', VERSION: version },
    }),
  )
  return dockerMoves(bake, version).map(({ repository, alias, to }) => {
    const name = repositoryOf(repository)
    return {
      name,
      alias,
      to,
      now: digest(`${name}:${alias}`),
      then: digest(`${name}:${to}`),
    }
  })
}

const TAP = () =>
  process.env.ROLLBACK_TAP ??
  `https://${process.env.TAP_TOKEN ? `x-access-token:${process.env.TAP_TOKEN}@` : ''}github.com/supercorp-ai/homebrew-tap.git`
const FORMULA = 'Formula/supergateway.rb'

function tap(version) {
  const directory = mkdtempSync(join(tmpdir(), 'tap-'))
  run('git', ['clone', '--quiet', TAP(), directory])
  const git = (...args) => run('git', ['-C', directory, ...args])
  return {
    git,
    formula: () => readFileSync(join(directory, FORMULA), 'utf8'),
    // The formula people had, not one generated again.
    commit: tapCommit(git('log', '--format=%H %s', '--', FORMULA), version),
  }
}

const repository = process.env.GITHUB_REPOSITORY ?? 'supercorp-ai/supergateway'

const channels = {
  npm: {
    async plan(version) {
      const { latest } = await tags()
      return [`npm latest: ${latest} -> ${version}`]
    },
    async apply(version) {
      try {
        run('npm', [
          'dist-tag',
          'add',
          `supergateway@${version}`,
          'latest',
          '--registry',
          NPM,
        ])
      } catch (error) {
        throw new Error(
          `npm did not move the tag. This workflow needs a trusted publisher of its own on npmjs.com, with "Allow npm dist-tag" on. A maintainer can run it instead: npm dist-tag add supergateway@${version} latest\n${error.stderr}`,
        )
      }
      // The registry can serve the tags it had for a minute or two.
      for (let i = 0; (await tags()).latest !== version; i++) {
        assert.ok(i < 30, `npm latest is still ${(await tags()).latest}`)
        await new Promise((resolve) => setTimeout(resolve, 10000))
      }
    },
  },
  docker: {
    plan: (version) =>
      images(version).map(({ name, alias, to, now, then }) =>
        then === undefined
          ? `${name}:${alias}: stays, as there is no ${to}`
          : now === then
            ? `${name}:${alias}: already ${to}`
            : `${name}:${alias}: ${now?.slice(7, 19)} -> ${to} (${then.slice(7, 19)})`,
      ),
    apply(version) {
      const moved = images(version).filter(({ then }) => then !== undefined)
      assert.ok(moved.length > 0, `no image of ${version}`)
      // The same bytes under another name: every platform and the signature.
      for (const { name, alias, to } of moved)
        run('crane', ['tag', `${name}:${to}`, alias])
      for (const { name, alias, then } of moved)
        assert.equal(digest(`${name}:${alias}`), then, `${name}:${alias}`)
    },
  },
  homebrew: {
    plan(version) {
      const { commit, formula } = tap(version)
      const [now] = /\d+\.\d+\.\d+/.exec(formula())
      return [
        commit
          ? `Homebrew formula: ${now} -> ${version}, as commit ${commit.slice(0, 7)} had it`
          : `Homebrew formula: ${now}; stays, as the tap never had ${version}`,
      ]
    },
    apply(version) {
      const { git, commit } = tap(version)
      assert.ok(commit, `the tap never had ${version}`)
      git('checkout', commit, '--', FORMULA)
      if (!git('status', '--porcelain')) return
      git('config', 'user.name', 'github-actions[bot]')
      git(
        'config',
        'user.email',
        '41898282+github-actions[bot]@users.noreply.github.com',
      )
      git('commit', '--quiet', '-m', `supergateway ${version}`, '--', FORMULA)
      git('push', '--quiet')
      assert.equal(
        tap(version).formula(),
        git('show', `${commit}:${FORMULA}`) + '\n',
      )
    },
  },
  github: {
    plan(version) {
      const latest = run('gh', [
        'api',
        `repos/${repository}/releases/latest`,
        '--jq',
        '.tag_name',
      ])
      return [`GitHub's latest release: ${latest} -> v${version}`]
    },
    apply(version) {
      run('gh', [
        'release',
        'edit',
        `v${version}`,
        '--latest',
        '--repo',
        repository,
      ])
      assert.match(this.plan(version)[0], new RegExp(`: v${version} ->`))
    },
  },
}

async function main([action, version, ...named]) {
  assert.ok(['plan', 'apply'].includes(action), 'plan or apply')
  assert.match(version ?? '', /^\d+\.\d+\.\d+$/, 'a stable version, x.y.z')
  const chosen = named.length > 0 ? named : Object.keys(channels)
  for (const name of chosen) assert.ok(channels[name], `no channel ${name}`)
  const manifest = await fetch(`${NPM}/supergateway/${version}`, {
    signal: AbortSignal.timeout(30000),
  })
  assert.ok(manifest.ok, `supergateway@${version} is not on npm`)
  const { latest } = await tags()
  // Equal once npm is back and another channel is still to go.
  assert.ok(
    latest === version || earlier(version, latest),
    `${version} is newer than npm latest, ${latest}: publish it instead`,
  )

  const report = (line) => {
    console.log(line)
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`)
  }
  const failed = []
  for (const name of chosen)
    // One channel that fails doesn't keep the others on a broken release.
    try {
      for (const line of await channels[name].plan(version)) report(line)
      if (action === 'apply') {
        await channels[name].apply(version)
        report(`${name}: moved to ${version}, and read back`)
      }
    } catch (error) {
      failed.push(name)
      report(`${name}: FAILED: ${error.message} ${error.stderr ?? ''}`.trim())
    }
  assert.deepEqual(failed, [], 'some channels were not moved')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv.slice(2))
