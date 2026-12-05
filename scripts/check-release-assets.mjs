#!/usr/bin/env node
// Scripts download release assets by name, so a release must keep every
// asset name the previous one had, and add none but those listed here.
// Usage: node scripts/check-release-assets.mjs <previous-names.txt> <assets dir>
import { readdirSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const ADDED_ALLOWED = ['sbom.spdx.json']

export function assetChanges(before, after) {
  const missing = before.filter((name) => !after.includes(name))
  const added = after.filter(
    (name) => !before.includes(name) && !ADDED_ALLOWED.includes(name),
  )
  return { missing, added }
}

// Run directly (on Windows too, where argv[1] is a C:\ path).
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [list, dir] = process.argv.slice(2)
  const before = readFileSync(list, 'utf8').split('\n').filter(Boolean)
  const { missing, added } = assetChanges(before, readdirSync(dir))
  if (missing.length)
    console.error(`Missing from this release: ${missing.join(', ')}`)
  if (added.length) console.error(`New asset names: ${added.join(', ')}`)
  if (missing.length || added.length) process.exit(1)
  console.log(
    'Same asset names as the previous release, plus only what is allowed.',
  )
}
