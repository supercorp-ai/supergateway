#!/usr/bin/env node
// Keeps the user-facing docs from drifting (run by the lint job):
//
// - README.md stays under 60,000 bytes. npm keeps only the first 65,536
//   characters of a package's README, so a longer one is cut off on npm and
//   for every tool that reads the registry's copy. Bytes are never fewer than
//   characters, so this is the stricter count.
// - Every relative link and every #anchor in README.md, docs/**/*.md,
//   llms.txt and the Helm chart's README points at a file and a heading that
//   exist. Links to this repository on github.com or raw.githubusercontent.com
//   (main branch) are checked against the checkout the same way.
//
// Node only, no dependencies: node scripts/check-docs.mjs

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const README_LIMIT = 60000
const REPO = 'supercorp-ai/supergateway'

const markdownIn = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return markdownIn(path)
    return name.endsWith('.md') ? [path] : []
  })

const files = [
  join(root, 'README.md'),
  join(root, 'llms.txt'),
  join(root, 'charts/supergateway/README.md'),
  ...markdownIn(join(root, 'docs')),
]

// GitHub's heading ids: lower case, punctuation dropped, spaces to dashes,
// and -1, -2, ... after a repeated one.
const slug = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-')

// The lines, with those of fenced code blocks blanked, so line numbers stay.
const prose = (text) => {
  let fence = null
  return text.split('\n').map((line) => {
    const open = line.match(/^\s*(`{3,}|~{3,})/)
    if (open) {
      if (fence === null) fence = open[1][0]
      else if (open[1][0] === fence) fence = null
      return ''
    }
    return fence === null ? line : ''
  })
}

const anchorCache = new Map()
const anchorsOf = (file) => {
  if (!anchorCache.has(file)) {
    const seen = new Map()
    const ids = new Set()
    for (const line of prose(readFileSync(file, 'utf8'))) {
      const heading = line.match(/^#{1,6}\s+(.*?)\s*#*\s*$/)
      if (!heading) continue
      const base = slug(heading[1].replace(/`/g, ''))
      const n = seen.get(base) ?? 0
      seen.set(base, n + 1)
      ids.add(n === 0 ? base : `${base}-${n}`)
    }
    for (const id of readFileSync(file, 'utf8').matchAll(
      /<a\s+(?:name|id)="([^"]+)"/g,
    ))
      ids.add(id[1])
    anchorCache.set(file, ids)
  }
  return anchorCache.get(file)
}

// [text](target) and <target>-style autolinks are not used for local files;
// inline code is skipped so `[x](y)` in an example is not read as a link.
const linksIn = (text) =>
  prose(text).flatMap((line, index) =>
    [...line.replace(/`[^`]*`/g, '').matchAll(/\]\(\s*<?([^)\s>]+)>?/g)].map(
      (match) => ({ target: match[1], line: index + 1 }),
    ),
  )

// A link into this repository, as the local path (and anchor) it means, or
// null for any other URL.
const OWN = [
  // The repository's front page is its README.
  [
    new RegExp(`^https://github\\.com/${REPO}/?(?:\\?[^#]*)?(?:#(.*))?$`),
    () => 'README.md',
  ],
  [
    new RegExp(
      `^https://github\\.com/${REPO}/(?:blob|tree)/main/([^?#]+)(?:\\?[^#]*)?(?:#(.*))?$`,
    ),
    (path) => path,
  ],
  [
    new RegExp(
      `^https://raw\\.githubusercontent\\.com/${REPO}/(?:refs/heads/)?main/([^?#]+)()$`,
    ),
    (path) => path,
  ],
]
const local = (target, from) => {
  for (const [pattern, pathOf] of OWN) {
    const match = target.match(pattern)
    if (!match) continue
    const [path, anchor] =
      match.length === 2 ? [pathOf(), match[1]] : [pathOf(match[1]), match[2]]
    return {
      path: join(root, decodeURIComponent(path)),
      anchor: anchor || undefined,
    }
  }
  // Any other URL (issues, releases, other sites) is not checked.
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null
  const [path, anchor] = target.split('#')
  return {
    path: path === '' ? from : resolve(dirname(from), decodeURIComponent(path)),
    anchor,
  }
}

const problems = []

const readme = readFileSync(join(root, 'README.md'))
if (readme.length >= README_LIMIT)
  problems.push(
    `README.md is ${readme.length} bytes; keep it under ${README_LIMIT} so npm shows all of it. Move a long section to docs/ and link it.`,
  )

for (const file of files) {
  if (!existsSync(file)) {
    problems.push(`${relative(root, file)}: missing`)
    continue
  }
  for (const { target, line } of linksIn(readFileSync(file, 'utf8'))) {
    const link = local(target, file)
    if (!link) continue
    const where = `${relative(root, file)}:${line}: ${target}`
    if (!existsSync(link.path)) {
      problems.push(`${where}: no such file`)
      continue
    }
    if (
      link.anchor &&
      link.path.endsWith('.md') &&
      !anchorsOf(link.path).has(decodeURIComponent(link.anchor))
    )
      problems.push(`${where}: no such heading in ${relative(root, link.path)}`)
  }
}

if (problems.length) {
  for (const problem of problems) console.error(problem)
  process.exit(1)
}
console.log(
  `README.md is ${readme.length} bytes (limit ${README_LIMIT}); links in ${files.length} files resolve.`,
)
