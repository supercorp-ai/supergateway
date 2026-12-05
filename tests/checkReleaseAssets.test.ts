import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assetChanges } from '../scripts/check-release-assets.mjs'

// The guard the release runs before uploading binaries: people's scripts
// fetch assets by name, so none may vanish and only the SBOM may appear.

const v440 = [
  'SHA256SUMS',
  'supergateway-darwin-arm64.tar.gz',
  'supergateway-linux-arm64.tar.gz',
  'supergateway-linux-musl-arm64.tar.gz',
  'supergateway-linux-musl-x64.tar.gz',
  'supergateway-linux-x64.tar.gz',
  'supergateway-win-x64.zip',
]

test('the same names, with or without the SBOM, pass', () => {
  assert.deepEqual(assetChanges(v440, v440), { missing: [], added: [] })
  assert.deepEqual(assetChanges(v440, [...v440, 'sbom.spdx.json']), {
    missing: [],
    added: [],
  })
})

test('a dropped or renamed asset, or a new one, fails', () => {
  const renamed = v440.map((name) =>
    name === 'supergateway-win-x64.zip' ? 'supergateway-windows-x64.zip' : name,
  )
  assert.deepEqual(assetChanges(v440, renamed), {
    missing: ['supergateway-win-x64.zip'],
    added: ['supergateway-windows-x64.zip'],
  })
})

test('the script exits 1 on a change and 0 on none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'assets-'))
  const assets = join(dir, 'assets')
  const list = join(dir, 'before.txt')
  writeFileSync(list, v440.join('\n') + '\n')
  const run = () =>
    spawnSync(
      process.execPath,
      ['scripts/check-release-assets.mjs', list, assets],
      {
        encoding: 'utf8',
      },
    )
  spawnSync('mkdir', [assets])
  for (const name of [...v440, 'sbom.spdx.json'])
    writeFileSync(join(assets, name), '')
  assert.equal(run().status, 0)
  writeFileSync(join(assets, 'supergateway-extra.tar.gz'), '')
  const failed = run()
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /New asset names: supergateway-extra\.tar\.gz/)
})
