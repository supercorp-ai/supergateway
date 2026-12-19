#!/usr/bin/env node
// Breaks planted in this build, each of which the side-by-side checks with
// the latest release must catch.
//
// A comparison that can't fail looks exactly like one that passes: the first
// version of the process comparison sent both sides to a URL that answered
// 404, so they matched (#506). Each plant below is a small change an operator
// would notice, the kind #504 and #505 made. This script applies one at a
// time, builds, runs the comparisons named, and expects them to fail with a
// difference from the release. A plant whose text is no longer in the source
// fails too: the plant has to follow the code.
//
// Usage: node scripts/compat-plants.mjs [part of a plant's name]
// Needs `npm run pretest:versions` once (a build and the releases).
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const release = '4.5.0'

const plants = [
  {
    name: 'a top-level minProcesses starts spares on unshared servers',
    file: 'src/config/configProcesses.ts',
    find: "if (!own && sharing === 'none')",
    replace: "if (false && !own && sharing === 'none')",
    caught:
      /config file's server processes|config files of every process-setting combination/,
  },
  {
    name: 'every initialize is logged as slow',
    file: 'src/lib/slowInitialize.ts',
    find: 'if (took > SLOW_INITIALIZE_MS)',
    replace: 'if (took >= 0)',
    caught: /config file's server processes/,
  },
  {
    name: 'one spare more than minProcesses asks for',
    file: 'src/lib/processPool.ts',
    find: 'spares < this.settings.min &&',
    replace: 'spares <= this.settings.min &&',
    caught:
      /config files of every process-setting combination|config file's server processes/,
  },
  {
    name: 'a refusal worded differently',
    file: 'src/config/configProcesses.ts',
    find: "'Applies to no server in this file.",
    replace: "'Applies to no server here.",
    caught:
      /config files of every process-setting combination|config file's server processes/,
  },
  {
    name: 'a new line in the startup log of a server with process settings',
    file: 'src/lib/processSupply.ts',
    find: '    this.pool.prestart()',
    replace:
      "    logger.info('planted: a new startup line')\n    this.pool.prestart()",
    caught: /config files of every process-setting combination/,
  },
]

const only = process.argv[2] ?? ''
const chosen = plants.filter((plant) => plant.name.includes(only))
assert.ok(chosen.length > 0, `No plant matches ${only}`)
// The comparison each plant is judged by, run on this build as it is.
function comparison(pattern) {
  return spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--test',
      '--test-concurrency=1',
      `--test-name-pattern=${pattern}`,
      'tests/crossVersion.test.ts',
    ],
    {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      env: {
        ...process.env,
        SUPERGATEWAY_BASELINES: '.baselines',
        SUPERGATEWAY_RELEASE: release,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  )
}

// First, unplanted, every comparison the plants use must pass: one that
// fails anyway would count every plant as caught.
const patterns = [...new Set(chosen.map((plant) => plant.caught.source))]
const control = comparison(patterns.join('|'))
if (control.status !== 0) {
  console.log(control.stdout.slice(-6000))
  console.error(
    'NOT JUDGED: the comparisons fail without any plant, so no plant can be judged',
  )
  process.exit(1)
}
console.log('Control: the comparisons pass on this build as it is.')

const problems = []
for (const plant of chosen) {
  const original = readFileSync(plant.file, 'utf8')
  const count = original.split(plant.find).length - 1
  if (count !== 1) {
    problems.push(
      `${plant.name}: "${plant.find}" is in ${plant.file} ${count} times, not once: move the plant to the code`,
    )
    continue
  }
  console.log(`\n=== Planted: ${plant.name}`)
  writeFileSync(plant.file, original.replace(plant.find, plant.replace))
  try {
    execFileSync('npm', ['run', 'build'], { stdio: 'inherit' })
    const { status, stdout } = comparison(plant.caught.source)
    const differs = stdout.includes(`differs from ${release}`)
    const ran = /# tests [1-9]/.test(stdout) || /ℹ tests [1-9]/.test(stdout)
    if (status !== 0 && differs)
      console.log(
        `Caught: the comparison failed with a difference from ${release}.`,
      )
    else
      problems.push(
        `${plant.name}: not caught (exit ${status}, ${ran ? 'tests ran' : 'no test ran'}, ${differs ? 'a difference was reported' : 'no difference reported'})`,
      )
    if (status !== 0 && !differs) console.log(stdout.slice(-4000))
  } finally {
    writeFileSync(plant.file, original)
  }
}
execFileSync('npm', ['run', 'build'], { stdio: 'inherit' })
console.log('')
for (const problem of problems) console.error(`NOT CAUGHT: ${problem}`)
console.log(
  `${chosen.length - problems.length} of ${chosen.length} planted breaks caught.`,
)
process.exit(problems.length ? 1 : 0)
