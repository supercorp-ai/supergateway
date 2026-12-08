#!/usr/bin/env node
// Builds the GitHub Pages site that publishes supergateway's OAuth client
// metadata documents (.github/workflows/client-metadata.yaml): every
// version, docs/oauth/v<n>/client.json, at oauth/v<n>/client.json, and
// nothing else. Every version stays published, since releases that use it
// sign in as it for good (docs/oauth/README.md). Each document's client_id
// must be the URL it is published at, or no authorization server takes it.
// Prints each URL, one a line, for the workflow to check once deployed.
// Usage: node scripts/client-metadata-site.mjs <docs/oauth> <site dir>
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const SITE = 'https://supercorp-ai.github.io/supergateway/'

/** Servers read 5 KB of a document at most (CIMD -03 §10.11). */
const LIMIT = 5000

/**
 * Copies every version's document from `source` into `site`, checked, and
 * returns the URLs they are published at, in version order.
 */
export function buildSite(source, site) {
  const versions = readdirSync(source, { withFileTypes: true })
    .filter((one) => one.isDirectory() && /^v[1-9][0-9]*$/.test(one.name))
    .map((one) => one.name)
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
  if (!versions.length) throw new Error(`No v<n>/client.json in ${source}`)
  return versions.map((version) => {
    const path = join(source, version, 'client.json')
    const text = readFileSync(path, 'utf8')
    const url = `${SITE}oauth/${version}/client.json`
    const { client_id } = JSON.parse(text)
    if (client_id !== url)
      throw new Error(`${path}: client_id is ${client_id}, not ${url}`)
    if (Buffer.byteLength(text) > LIMIT)
      throw new Error(`${path}: over ${LIMIT} bytes`)
    mkdirSync(join(site, 'oauth', version), { recursive: true })
    copyFileSync(path, join(site, 'oauth', version, 'client.json'))
    return url
  })
}

// Run directly (on Windows too, where argv[1] is a C:\ path).
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [source, site] = process.argv.slice(2)
  for (const url of buildSite(source, site)) console.log(url)
}
