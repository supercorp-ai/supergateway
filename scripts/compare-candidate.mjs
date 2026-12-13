// Compare what npm will install. The soak is checked by scripts/soak-gate.mjs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

function contents(root) {
  const dist = resolve(root, 'dist')
  const files = {}
  for (const name of readdirSync(dist, { recursive: true }).sort()) {
    const path = resolve(dist, name)
    const stat = statSync(path)
    if (stat.isDirectory()) continue
    files[name] = {
      executable: Boolean(stat.mode & 0o111),
      digest: createHash('sha256').update(readFileSync(path)).digest('hex'),
    }
  }
  assert.ok(files['index.js'])
  const { version, ...metadata } = JSON.parse(
    readFileSync(resolve(root, 'package.json'), 'utf8'),
  )
  assert.equal(metadata.name, 'supergateway')
  return { version, metadata, files }
}

export function compareCandidate(rc, stable) {
  const before = contents(rc)
  const after = contents(stable)
  assert.match(after.version, /^\d+\.\d+\.\d+$/)
  assert.match(before.version, /^\d+\.\d+\.\d+-rc\.\d+$/)
  assert.equal(before.version.split('-')[0], after.version)
  assert.deepEqual(after.metadata, before.metadata)
  assert.deepEqual(after.files, before.files)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [candidate, release, directory] = process.argv.slice(2)
  const unpack = (file, label) => {
    const path = resolve(directory, label)
    mkdirSync(path)
    execFileSync('tar', ['-xzf', resolve(file), '-C', path])
    return resolve(path, 'package')
  }
  console.log(
    'RC SHA-256',
    createHash('sha256').update(readFileSync(candidate)).digest('hex'),
  )
  compareCandidate(unpack(candidate, 'candidate'), unpack(release, 'stable'))
  console.log(
    'Package metadata apart from version and every dist file match the RC.',
  )
}
