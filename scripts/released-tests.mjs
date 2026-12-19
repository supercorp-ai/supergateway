#!/usr/bin/env node
// A released version's own end-to-end tests, run against this build.
//
// The tests of a release say what that release promised a client. They start
// the gateway through SUPERGATEWAY_TEST_ENTRY, so the same tests, unchanged,
// can be pointed at this build: every one that passed then must pass now.
// The ones meant to fail now, because this build changed that behaviour on
// purpose, are listed with their reason in tests/releasedTests.intended.json.
// A failure that is not listed fails this script, and so does a listed test
// that passes.
//
// With --source, a release's tests of how a config file is read run against
// this build's source instead (see checkSource): they import src/config/
// directly, so they never start a gateway, and no end-to-end test covers what
// they promise. #505 rewrote a row of one of them and broke existing config
// files; run unchanged, 4.5.0's would have failed.
//
// Usage: node scripts/released-tests.mjs [version] [part of a file name]
//        node scripts/released-tests.mjs --source <version>
// Without a version, every release in tests/crossVersion.baselines.json. With
// part of a file name, only the test files whose name has it.
// Needs the tag v<version> (it is fetched if absent) and the network, for the
// release's own dependencies. `npm run build` first; `npm run test:released`
// does both. SUPERGATEWAY_TEST_SHARD=i/N runs only the i-th of N parts of the
// files, as CI does.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

// 2.x and 3.x published no end-to-end tests to run; they are marked
// `"own tests": false` and checked only by crossVersion.test.ts.
const baselines = JSON.parse(
  readFileSync('tests/crossVersion.baselines.json', 'utf8'),
)
const source = process.argv[2] === '--source'
if (source) process.argv.splice(2, 1)
const versions = process.argv[2]
  ? [process.argv[2]]
  : Object.keys(baselines).filter(
      (version) => baselines[version]['own tests'] !== false,
    )
const only = process.argv[3] ?? ''
const entry = resolve(process.env.SUPERGATEWAY_TEST_ENTRY ?? 'dist/index.js')
assert.ok(existsSync(entry), `${entry} does not exist: npm run build`)
const everyIntended = JSON.parse(
  readFileSync('tests/releasedTests.intended.json', 'utf8'),
)
const reporter = resolve('scripts/released-tests-reporter.mjs')
const shard = process.env.SUPERGATEWAY_TEST_SHARD ?? '1/1'
const [part, parts] = shard.split('/').map(Number)
assert.ok(
  Number.isInteger(part) &&
    Number.isInteger(parts) &&
    part >= 1 &&
    part <= parts,
  `Not a shard: ${shard}`,
)

const git = (...args) => execFileSync('git', args, { stdio: 'pipe' })
function check(version) {
  assert.match(version, /^\d+\.\d+\.\d+$/, `Not a version: ${version}`)
  const root = resolve('.baselines', `tests-${version}`)
  const intended = everyIntended[version] ?? {}
  if (!existsSync(join(root, 'package.json'))) {
    mkdirSync(root, { recursive: true })
    try {
      git('rev-parse', '--verify', `v${version}^{commit}`)
    } catch {
      git('fetch', '--depth', '1', 'origin', 'tag', `v${version}`)
    }
    const archive = join(root, 'source.tar')
    git('archive', '--output', archive, `v${version}`)
    execFileSync('tar', ['-xf', archive, '-C', root])
    // The release is built too: a few of its tests start `dist/index.js` by
    // that name, as the server behind the gateway under test or as a library.
    for (const args of [
      ['ci', '--no-audit', '--no-fund', '--ignore-scripts'],
      ['run', 'build'],
    ])
      execFileSync('npm', args, {
        cwd: root,
        stdio: 'inherit',
        shell: process.platform === 'win32',
      })
  }

  // The files that start the gateway they test. The others test the release's
  // own source, which is not what is being asked here.
  const files = readdirSync(join(root, 'tests'))
    .filter((name) => name.endsWith('.test.ts'))
    .filter((name) => name.includes(only))
    .map((name) => `tests/${name}`)
    .filter((file) =>
      /gateway-process|SUPERGATEWAY_TEST_ENTRY/.test(
        readFileSync(join(root, file), 'utf8'),
      ),
    )
    .sort()
    .filter((_, index) => index % parts === part - 1)
  if (files.length === 0) {
    console.log(`${version}: no test files in shard ${shard}`)
    return 0
  }

  function run(selected) {
    const { stdout, status } = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--test',
        '--test-concurrency=1',
        '--test-timeout=120000',
        '--experimental-test-module-mocks',
        `--test-reporter=${reporter}`,
        '--test-reporter-destination=stdout',
        ...selected,
      ],
      {
        cwd: root,
        env: { ...process.env, SUPERGATEWAY_TEST_ENTRY: entry },
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    )
    const results = stdout
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line))
    assert.ok(results.length > 0, `No test ran (exit ${status})`)
    return results
  }

  const key = ({ file, name }) => `${file}: ${name}`
  console.log(
    `${version}: ${files.length} end-to-end test files against ${entry}`,
  )
  const first = run(files)
  const failed = new Set(first.filter((test) => !test.passed).map(key))

  // A released test's own timing can flip its result once under load, either
  // way: one that fails once and passes alone, or one meant to fail now that
  // passes once (it read output before this build's change reached it). Only
  // what happens twice counts.
  const unexpected = [...failed].filter((name) => !(name in intended))
  const ranTests = new Set(first.map(key))
  const unexpectedPass = Object.keys(intended).filter(
    (name) => ranTests.has(name) && !failed.has(name),
  )
  if (unexpected.length + unexpectedPass.length > 0) {
    const again = [
      ...new Set(
        first
          .filter((test) =>
            [...unexpected, ...unexpectedPass].includes(key(test)),
          )
          .map((test) => test.file),
      ),
    ]
    console.log(`Running again: ${again.join(', ')}`)
    const second = new Map(run(again).map((test) => [key(test), test.passed]))
    for (const name of unexpected)
      if (second.get(name)) {
        failed.delete(name)
        console.log(`Passed the second time: ${name}`)
      }
    for (const name of unexpectedPass)
      if (second.get(name) === false) {
        failed.add(name)
        console.log(`Failed as intended the second time: ${name}`)
      }
  }

  const problems = [
    ...[...failed]
      .filter((name) => !(name in intended))
      .map((name) => `FAILS, and is not an intended change: ${name}`),
    ...Object.keys(intended)
      .filter((name) => files.some((file) => name.startsWith(`${file}: `)))
      .filter((name) => !failed.has(name))
      .map(
        (name) =>
          `PASSES (or no longer runs), but is listed as an intended change: ${name}`,
      ),
  ]
  console.log(
    `${first.length} tests ran: ${first.length - failed.size} pass, ${failed.size} fail, ${Object.keys(intended).length} intended to fail.`,
  )
  for (const problem of problems) console.error(problem)
  return problems.length
}

/**
 * The release's config tests, unchanged, against this build's source. The
 * release's tests/ directory is laid out at `.released-<version>/` in this
 * checkout, so their `../src/...` imports reach this build's src/ and their
 * `./helpers/...` imports the release's own helpers. Only files whose every
 * import of src/ is under src/config/: other modules' internals change from
 * release to release without anyone seeing it. Failures are judged as
 * above, against tests/releasedTests.intended.json.
 */
function checkSource(version) {
  assert.match(version, /^\d+\.\d+\.\d+$/, `Not a version: ${version}`)
  const intended = everyIntended[version] ?? {}
  const root = resolve(`.released-${version}`)
  if (!existsSync(root)) {
    mkdirSync(root, { recursive: true })
    try {
      git('rev-parse', '--verify', `v${version}^{commit}`)
    } catch {
      git('fetch', '--depth', '1', 'origin', 'tag', `v${version}`)
    }
    const archive = join(root, 'tests.tar')
    git('archive', '--output', archive, `v${version}`, 'tests')
    execFileSync('tar', ['-xf', archive, '-C', root, '--strip-components=1'])
  }
  const files = readdirSync(root)
    .filter((name) => name.endsWith('.test.ts'))
    .filter((name) => {
      const text = readFileSync(join(root, name), 'utf8')
      const imports = [...text.matchAll(/from '(\.\.\/src\/[^']+)'/g)].map(
        (match) => match[1],
      )
      return (
        imports.length > 0 &&
        imports.every((path) => path.startsWith('../src/config/'))
      )
    })
    .sort()
  assert.ok(files.length > 0, `${version}: no config tests found`)
  console.log(
    `${version}: ${files.length} config test files against this build's source: ${files.join(', ')}`,
  )
  const { stdout, status } = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--test',
      '--test-concurrency=1',
      '--experimental-test-module-mocks',
      `--test-reporter=${reporter}`,
      '--test-reporter-destination=stdout',
      ...files.map((name) => join(root, name)),
    ],
    {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )
  const results = stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
  assert.ok(results.length > 0, `No test ran (exit ${status})`)
  // Named as the release names them, by its own path.
  const key = ({ file, name }) =>
    `${file.replace(/^.*\.released-[^/\\]+[/\\]/, 'tests/')}: ${name}`
  const failed = new Set(results.filter((test) => !test.passed).map(key))
  const ran = new Set(results.map(key))
  const problems = [
    ...[...failed]
      .filter((name) => !(name in intended))
      .map((name) => `FAILS, and is not an intended change: ${name}`),
    ...Object.keys(intended)
      .filter((name) => ran.has(name) && !failed.has(name))
      .map((name) => `PASSES, but is listed as an intended change: ${name}`),
  ]
  console.log(
    `${results.length} tests ran: ${results.length - failed.size} pass, ${failed.size} fail.`,
  )
  for (const problem of problems) console.error(problem)
  return problems.length
}

let failures = 0
for (const version of versions)
  failures += source ? checkSource(version) : check(version)
process.exit(failures ? 1 : 0)
