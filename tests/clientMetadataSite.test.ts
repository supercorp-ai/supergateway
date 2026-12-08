import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { DEFAULT_CLIENT } from '../src/lib/oauthClient.js'
import { buildSite, SITE } from '../scripts/client-metadata-site.mjs'

// The Pages site that publishes supergateway's client metadata documents:
// every version, each at the URL that is its client id, and nothing else.

const directory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'client-site-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
    } catch {
      // Left for the system to clear.
    }
  })
  return dir
}

// Every file under `dir`, as paths relative to it with forward slashes.
const files = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((one) => one.isFile())
    .map((one) =>
      relative(dir, join(one.parentPath, one.name)).split('\\').join('/'),
    )
    .sort()

const docs = join(import.meta.dirname, '..', 'docs', 'oauth')

const version = (source: string, name: string, document: object) => {
  mkdirSync(join(source, name), { recursive: true })
  writeFileSync(join(source, name, 'client.json'), JSON.stringify(document))
}

test('the site holds every published version, as it is, and the one the code signs in as', (t) => {
  const site = directory(t)
  const urls = buildSite(docs, site)
  assert.ok(urls.includes(DEFAULT_CLIENT.clientId))
  const published = readdirSync(docs).filter((name) => /^v\d+$/.test(name))
  assert.deepEqual(
    files(site),
    published.map((name) => `oauth/${name}/client.json`).sort(),
  )
  for (const name of published)
    assert.equal(
      readFileSync(join(site, 'oauth', name, 'client.json'), 'utf8'),
      readFileSync(join(docs, name, 'client.json'), 'utf8'),
    )
})

test('every version is deployed, in order, never only the latest; nothing else is', (t) => {
  const source = directory(t)
  for (const name of ['v1', 'v2', 'v10'])
    version(source, name, {
      client_id: `${SITE}oauth/${name}/client.json`,
    })
  // Not versions: left out.
  version(source, 'drafts', { client_id: 'x' })
  version(source, 'v0', { client_id: 'x' })
  writeFileSync(join(source, 'README.md'), '')
  const site = directory(t)
  assert.deepEqual(buildSite(source, site), [
    `${SITE}oauth/v1/client.json`,
    `${SITE}oauth/v2/client.json`,
    `${SITE}oauth/v10/client.json`,
  ])
  assert.deepEqual(files(site), [
    'oauth/v1/client.json',
    'oauth/v10/client.json',
    'oauth/v2/client.json',
  ])
  // Run as the workflow runs it: the URLs it is to check, a line each.
  const out = directory(t)
  const run = spawnSync(
    process.execPath,
    ['scripts/client-metadata-site.mjs', source, out],
    { encoding: 'utf8' },
  )
  assert.equal(run.status, 0, run.stderr)
  assert.deepEqual(run.stdout.trim().split(/\r?\n/), [
    `${SITE}oauth/v1/client.json`,
    `${SITE}oauth/v2/client.json`,
    `${SITE}oauth/v10/client.json`,
  ])
})

test('a document no server would take is never published', (t) => {
  const wrongId = directory(t)
  version(wrongId, 'v1', { client_id: `${SITE}oauth/client.json` })
  assert.throws(
    () => buildSite(wrongId, directory(t)),
    new RegExp(
      `client_id is ${SITE}oauth/client.json, not ${SITE}oauth/v1/client.json`,
    ),
  )
  const large = directory(t)
  version(large, 'v1', {
    client_id: `${SITE}oauth/v1/client.json`,
    client_name: 'x'.repeat(5000),
  })
  assert.throws(() => buildSite(large, directory(t)), /over 5000 bytes/)
  assert.throws(() => buildSite(directory(t), directory(t)), /No v<n>/)
})
