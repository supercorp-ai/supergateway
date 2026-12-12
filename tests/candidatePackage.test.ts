import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareCandidate } from '../scripts/compare-candidate.mjs'

test('stable can change version but preserves the RC runtime and install contract', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'candidate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rc = join(dir, 'rc')
  const stable = join(dir, 'stable')
  const write = (root: string, version: string, changes = {}) => {
    mkdirSync(join(root, 'dist'), { recursive: true })
    writeFileSync(join(root, 'dist', 'index.js'), 'entry')
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'supergateway',
        version,
        bin: { supergateway: 'dist/index.js' },
        engines: { node: '>=20' },
        dependencies: { example: '^1' },
        ...changes,
      }),
    )
  }
  write(rc, '4.5.0-rc.3')
  for (const changes of [
    { version: '4.6.0' },
    { bin: {} },
    { engines: { node: '>=22' } },
    { dependencies: { example: '^2' } },
  ]) {
    write(stable, '4.5.0', changes)
    assert.throws(() => compareCandidate(rc, stable))
  }
  write(stable, '4.5.0')
  compareCandidate(rc, stable)
  writeFileSync(join(stable, 'dist', 'index.js'), 'changed')
  assert.throws(() => compareCandidate(rc, stable))
  write(stable, '4.5.0')
  writeFileSync(join(rc, 'dist', 'extra.js'), 'required')
  assert.throws(() => compareCandidate(rc, stable))
})
