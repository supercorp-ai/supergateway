#!/usr/bin/env node
// A rollback, done for real on stand-ins: scripts/rollback.mjs, unchanged,
// against a Docker registry, an npm registry and a Homebrew tap of the
// rehearsal's own, filled as they are after a release. Nothing published is
// touched. A way back that was never taken is a guess.
//
// Usage: node scripts/rollback-rehearsal.mjs <released> <back to>
// Needs docker, crane, git and an empty registry on localhost:5000
// (.github/workflows/rollback.yaml sets them up).
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dockerMoves, tapCommit } from './rollback.mjs'

const [released, back] = process.argv.slice(2)
assert.ok(released && back, 'the release, and the one to go back to')
const REGISTRY = 'localhost:5000'
const directory = mkdtempSync(join(tmpdir(), 'rollback-'))
const run = (command, ...args) =>
  execFileSync(command, args, {
    encoding: 'utf8',
    env: { ...process.env, CHANNEL: 'latest', VERSION: back },
  }).trim()
const digest = (image) => run('crane', 'digest', image)
const step = (text) => console.log(`\n== ${text}`)

step('A registry as it is after the release')
const own = (repository) =>
  `${REGISTRY}/${repository.replace(/^ghcr\.io\//, 'ghcr/')}`
const moves = dockerMoves(
  JSON.parse(run('docker', 'buildx', 'bake', '--print')),
  back,
)
const published = run('crane', 'ls', 'ghcr.io/supercorp-ai/supergateway').split(
  '\n',
)
const layer = join(directory, 'layer.tar')
for (const { repository, alias, to } of moves) {
  const suffix = to.slice(back.length)
  for (const version of [back, released]) {
    const name = `${version}${suffix}`
    if (!published.includes(name)) {
      console.log(`${name} was never published, so not here either`)
      continue
    }
    const image = `${own(repository)}:${name}`
    if (suffix === '')
      // The real image, both platforms.
      run('crane', 'copy', `ghcr.io/supercorp-ai/supergateway:${name}`, image)
    else {
      // One of its own for each other, so a mix-up shows by its digest.
      writeFileSync(join(directory, 'name'), `${repository} ${name}`)
      run('tar', '-cf', layer, '-C', directory, 'name')
      run('crane', 'append', '--oci-empty-base', '-f', layer, '-t', image)
    }
  }
  run('crane', 'tag', `${own(repository)}:${released}${suffix}`, alias)
}

step('An npm registry, and a copy of the tap')
const tags = { latest: released, next: `${released}-rc.1` }
const server = createServer((req, res) => {
  const answer = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const path = decodeURIComponent(req.url)
  if (req.method === 'GET' && path === '/-/package/supergateway/dist-tags')
    return answer(200, tags)
  if (req.method === 'GET' && [back, released].includes(path.slice(14)))
    return answer(200, { name: 'supergateway', version: path.slice(14) })
  const [, tag] =
    /^\/-\/package\/supergateway\/dist-tags\/(.+)$/.exec(path) ?? []
  if (req.method !== 'PUT' || !tag) return answer(404, {})
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    tags[tag] = JSON.parse(body)
    answer(201, { ok: true })
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const npm = `127.0.0.1:${server.address().port}`
const npmrc = join(directory, 'npmrc')
writeFileSync(npmrc, `//${npm}/:_authToken=rehearsal\n`)
const tap = join(directory, 'tap.git')
run(
  'git',
  'clone',
  '--quiet',
  '--bare',
  'https://github.com/supercorp-ai/homebrew-tap.git',
  tap,
)
const inTap = (...args) => run('git', '-C', tap, ...args)
const formula = (at = 'HEAD') => inTap('show', `${at}:Formula/supergateway.rb`)
const commits = () => Number(inTap('rev-list', '--count', 'HEAD'))

// Not execFileSync: the npm registry above answers from this process.
const rollback = (...args) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/rollback.mjs', ...args], {
      env: {
        ...process.env,
        ROLLBACK_NPM_REGISTRY: `http://${npm}`,
        ROLLBACK_DOCKER_REGISTRY: REGISTRY,
        ROLLBACK_TAP: tap,
        NPM_CONFIG_USERCONFIG: npmrc,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => (output += chunk))
    child.on('close', (code) => {
      console.log(output.trim())
      resolve({ code, output })
    })
  })
const CHANNELS = ['npm', 'docker', 'homebrew']

const digests = () =>
  Object.fromEntries(
    [...new Set(moves.map(({ repository }) => own(repository)))].flatMap(
      (name) =>
        run('crane', 'ls', name)
          .split('\n')
          .map((tag) => [`${name}:${tag}`, digest(`${name}:${tag}`)]),
    ),
  )
const before = { digests: digests(), formula: formula(), commits: commits() }

step('A plan moves nothing')
assert.equal((await rollback('plan', back, ...CHANNELS)).code, 0)
assert.deepEqual(digests(), before.digests)
assert.equal(tags.latest, released)
assert.equal(commits(), before.commits)

step('What must be refused is')
const never = await rollback('apply', '0.0.1', ...CHANNELS)
assert.notEqual(never.code, 0)
assert.match(never.output, /supergateway@0\.0\.1 is not on npm/)
assert.deepEqual(digests(), before.digests)

step(`Back to ${back}`)
assert.equal((await rollback('apply', back, ...CHANNELS)).code, 0)
assert.deepEqual(tags, { latest: back, next: `${released}-rc.1` })
const after = digests()
for (const { repository, alias, to } of moves) {
  const name = own(repository)
  const image = `${name}:${alias}`
  // Where the earlier release has no such image, the name stays.
  const wanted = before.digests[`${name}:${to}`] ?? before.digests[image]
  assert.equal(after[image], wanted, image)
}
const moved = new Set(
  moves.map(({ repository, alias }) => `${own(repository)}:${alias}`),
)
for (const [image, was] of Object.entries(before.digests))
  if (!moved.has(image)) assert.equal(after[image], was, `${image} moved`)
assert.equal(Object.keys(after).length, Object.keys(before.digests).length)
for (const repository of new Set(moves.map((move) => own(move.repository))))
  assert.equal(
    run('docker', 'run', '--rm', `${repository}:latest`, '--version'),
    back,
  )
const commit = tapCommit(
  inTap('log', '--format=%H %s', '--', 'Formula/supergateway.rb'),
  back,
)
assert.equal(formula(), formula(commit))
assert.notEqual(formula(), before.formula)
assert.equal(commits(), before.commits + 1)

step('Again, as after one channel failed: nothing more moves')
assert.equal((await rollback('apply', back, ...CHANNELS)).code, 0)
assert.deepEqual(digests(), after)
assert.equal(commits(), before.commits + 1)

step('Forward is not a rollback')
const forward = await rollback('apply', released, ...CHANNELS)
assert.notEqual(forward.code, 0)
assert.match(forward.output, /is newer than npm latest/)
assert.deepEqual(digests(), after)

server.close()
console.log(
  `\nRolled back from ${released} to ${back}: ${moved.size} image names, npm latest and the tap.`,
)
