import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertStable,
  checksumOf,
  gatherInputs,
  homebrewCoreFormula,
  main,
  manifestFiles,
  packageVersion,
  parseChecksums,
  scoopManifest,
  wingetManifests,
} from '../scripts/package-manifests.mjs'

// What the maintainer submits to winget-pkgs, Scoop Main and homebrew-core
// after a stable release (docs/packaging.md), generated from the release's
// own checksums. The fixtures are v4.4.0's real SHA256SUMS.

const sums440 = `4a30a98e9eb4e221909fe93de31791a3ab5cedf64572472766d4f91c4ccf6cc7  supergateway-darwin-arm64.tar.gz
78eeb8b6caae2a56fbcda33a15eed10ed4a34ade96cf43c40095bb1289215513  supergateway-linux-arm64.tar.gz
f8048a0db54d3dab0c60ed5b12c541a68c719e9a6be4103335f632226bb7e2b0  supergateway-linux-musl-arm64.tar.gz
55cd4f992e957c57f409c5f66ce876f44986b25466fccfe1c4b558df1db2349f  supergateway-linux-musl-x64.tar.gz
d0e5d0292e84c2ea3b4433a1f6a93e23455fd2bfc6ba1e6d872888a8a92ecca8  supergateway-linux-x64.tar.gz
06c68cd4519c55081a73d39b75994a3d4343984998d1bc598b4175ab278e978d  supergateway-win-x64.zip
`
const zip440 =
  '06c68cd4519c55081a73d39b75994a3d4343984998d1bc598b4175ab278e978d'
const tarball = Buffer.from('the npm tarball')
const tarballSha256 = createHash('sha256').update(tarball).digest('hex')
const inputs = {
  version: '4.4.0',
  windowsSha256: zip440,
  npmSha256: tarballSha256,
  releaseDate: '2026-12-01',
}
const folder = 'manifests/s/SupercorpAI/Supergateway/4.4.0'

// A registry and GitHub that answer only for the URLs a release has.
function fakeFetch(responses: Record<string, () => Response>) {
  const requested: string[] = []
  const fetch = async (url: string) => {
    requested.push(url)
    return (responses[url] ?? (() => new Response('', { status: 404 })))()
  }
  return { fetch, requested }
}

const release440 = {
  'https://github.com/supercorp-ai/supergateway/releases/download/v4.4.0/SHA256SUMS':
    () => new Response(sums440),
  'https://api.github.com/repos/supercorp-ai/supergateway/releases/tags/v4.4.0':
    () => Response.json({ published_at: '2026-12-01T21:30:12Z' }),
  'https://registry.npmjs.org/supergateway/-/supergateway-4.4.0.tgz': () =>
    new Response(tarball),
}

test('only stable versions: these package managers take no prereleases', () => {
  assertStable('4.4.0')
  assertStable('10.20.30')
  for (const version of ['4.5.0-rc.1', '4.4', 'v4.4.0', '4.4.0 '])
    assert.throws(() => assertStable(version), /is not a stable version/)
})

test('checksums are read as sha256sum writes them, text or binary mode', () => {
  const sums = parseChecksums(
    sums440 + `${'a'.repeat(64)} *binary.zip\nnot a checksum line\n`,
  )
  assert.equal(sums.size, 7)
  assert.equal(parseChecksums('').size, 0)
  assert.equal(checksumOf(sums, 'supergateway-win-x64.zip'), zip440)
  assert.equal(checksumOf(sums, 'binary.zip'), 'a'.repeat(64))
  assert.throws(
    () => checksumOf(sums, 'supergateway-win-arm64.zip'),
    /SHA256SUMS has no supergateway-win-arm64\.zip/,
  )
})

test('winget: a portable package from the win-x64 zip, in three files', () => {
  const files: Record<string, string> = wingetManifests(inputs)
  assert.deepEqual(Object.keys(files), [
    `${folder}/SupercorpAI.Supergateway.yaml`,
    `${folder}/SupercorpAI.Supergateway.installer.yaml`,
    `${folder}/SupercorpAI.Supergateway.locale.en-US.yaml`,
  ])
  const [version, installer, locale] = Object.values(files)
  for (const [content, kind] of [
    [version, 'version'],
    [installer, 'installer'],
    [locale, 'defaultLocale'],
  ]) {
    assert.match(
      content,
      new RegExp(
        `^# yaml-language-server: \\$schema=https://aka\\.ms/winget-manifest\\.${kind}\\.1\\.28\\.0\\.schema\\.json$`,
        'm',
      ),
    )
    assert.match(
      content,
      /^PackageIdentifier: SupercorpAI\.Supergateway\nPackageVersion: 4\.4\.0\n/m,
    )
    assert.ok(
      content.endsWith(`ManifestType: ${kind}\nManifestVersion: 1.28.0\n`),
      content,
    )
  }
  assert.match(version, /^DefaultLocale: en-US$/m)
  assert.ok(
    installer.includes(
      [
        'InstallerType: zip',
        'NestedInstallerType: portable',
        'NestedInstallerFiles:',
        '- RelativeFilePath: supergateway.exe',
        '  PortableCommandAlias: supergateway',
      ].join('\n'),
    ),
    installer,
  )
  assert.ok(
    installer.includes(
      [
        'ReleaseDate: 2026-12-01',
        'Installers:',
        '- Architecture: x64',
        '  InstallerUrl: https://github.com/supercorp-ai/supergateway/releases/download/v4.4.0/supergateway-win-x64.zip',
        `  InstallerSha256: ${zip440.toUpperCase()}`,
      ].join('\n'),
    ),
    installer,
  )
  assert.match(locale, /^PackageLocale: en-US$/m)
  assert.match(locale, /^License: MIT$/m)
  assert.match(
    locale,
    /^ReleaseNotesUrl: https:\/\/github\.com\/supercorp-ai\/supergateway\/releases\/tag\/v4\.4\.0$/m,
  )
  // winget's 256-character limit on ShortDescription, and no tab or tag
  // over its 40 characters.
  const short = locale.match(/^ShortDescription: (.*)$/m)![1]
  assert.ok(short.length > 0 && short.length <= 256)
  assert.doesNotMatch(Object.values(files).join(''), /\t/)
})

test('Scoop: the zip with its hash, checkver on GitHub, autoupdate from SHA256SUMS', () => {
  const text = scoopManifest(inputs)
  assert.ok(text.endsWith('}\n'))
  assert.match(text, /^ {4}"version": "4\.4\.0",$/m)
  assert.deepEqual(JSON.parse(text), {
    version: '4.4.0',
    description:
      'Run MCP stdio servers over SSE, WebSockets or Streamable HTTP, and back',
    homepage: 'https://github.com/supercorp-ai/supergateway',
    license: 'MIT',
    architecture: {
      '64bit': {
        url: 'https://github.com/supercorp-ai/supergateway/releases/download/v4.4.0/supergateway-win-x64.zip',
        hash: zip440,
      },
    },
    bin: 'supergateway.exe',
    checkver: { github: 'https://github.com/supercorp-ai/supergateway' },
    autoupdate: {
      architecture: {
        '64bit': {
          url: 'https://github.com/supercorp-ai/supergateway/releases/download/v$version/supergateway-win-x64.zip',
        },
      },
      hash: { url: '$baseurl/SHA256SUMS' },
    },
  })
})

test("homebrew-core: the npm tarball on Homebrew's Node, tested with a real MCP exchange", () => {
  const formula = homebrewCoreFormula(inputs)
  assert.ok(
    formula.startsWith(
      [
        'class Supergateway < Formula',
        '  desc "Run MCP stdio servers over SSE, WebSockets or Streamable HTTP, and back"',
        '  homepage "https://github.com/supercorp-ai/supergateway"',
        '  url "https://registry.npmjs.org/supergateway/-/supergateway-4.4.0.tgz"',
        `  sha256 "${tarballSha256}"`,
        '  license "MIT"',
        '',
        '  depends_on "node"',
        '',
        '  def install',
        '    system "npm", "install", *std_npm_args',
        '    bin.install_symlink libexec.glob("bin/*")',
        '  end',
      ].join('\n'),
    ),
    formula,
  )
  assert.match(
    formula,
    /assert_equal version\.to_s, shell_output\("#\{bin\}\/supergateway --version"\)\.strip/,
  )
  assert.match(formula, /"--stdio", server, "--port", port\.to_s/)
  assert.match(formula, /assert_match '"name":"brew-test"', output/)
  // homebrew-core generates no comment line: the formula is theirs once
  // merged, and their bot bumps it.
  assert.doesNotMatch(formula, /Generated by/)
  // A Ruby line continuation needs its backslash to reach the file.
  assert.match(formula, /--retry-delay 1 " \\$/m)
})

test('every file, under one directory per package manager', () => {
  assert.deepEqual(Object.keys(manifestFiles(inputs)), [
    `winget/${folder}/SupercorpAI.Supergateway.yaml`,
    `winget/${folder}/SupercorpAI.Supergateway.installer.yaml`,
    `winget/${folder}/SupercorpAI.Supergateway.locale.en-US.yaml`,
    'scoop/supergateway.json',
    'homebrew-core/supergateway.rb',
  ])
})

test('the inputs come from the release, its SHA256SUMS and the npm tarball', async () => {
  const { fetch, requested } = fakeFetch(release440)
  assert.deepEqual(await gatherInputs('4.4.0', fetch), inputs)
  assert.deepEqual(requested, Object.keys(release440))
})

test('a prerelease is refused before anything is fetched', async () => {
  const { fetch, requested } = fakeFetch(release440)
  await assert.rejects(gatherInputs('4.5.0-rc.1', fetch), /not a stable/)
  assert.deepEqual(requested, [])
})

test('a release or package that is not published yet fails with its URL', async () => {
  for (const missing of Object.keys(release440)) {
    const responses = { ...release440 }
    delete responses[missing as keyof typeof release440]
    const { fetch } = fakeFetch(responses)
    await assert.rejects(
      gatherInputs('4.4.0', fetch),
      (error: Error) => error.message === `${missing}: 404`,
    )
  }
})

test('main writes every file under the output directory', async () => {
  const out = mkdtempSync(join(tmpdir(), 'package-manifests-'))
  const { fetch } = fakeFetch(release440)
  await main(['4.4.0', out], fetch)
  const expected = manifestFiles(inputs)
  for (const [path, content] of Object.entries(expected))
    assert.equal(readFileSync(join(out, path), 'utf8'), content)
  assert.deepEqual(readdirSync(join(out, 'winget', folder)).length, 3)
})

test("main defaults to package.json's version", async () => {
  // Nothing answers, so it stops at the first request; or, while
  // package.json carries a prerelease, before it. Either way it names the
  // version it was given by package.json.
  const { fetch } = fakeFetch({})
  const version = packageVersion()
  assert.match(version, /^\d+\.\d+\.\d+/)
  await assert.rejects(main([], fetch), (error: Error) =>
    error.message.includes(version),
  )
})

test('run as a script it exits 1 with the reason', () => {
  const run = spawnSync(
    process.execPath,
    ['scripts/package-manifests.mjs', '4.5.0-rc.1', 'unused'],
    { encoding: 'utf8' },
  )
  assert.equal(run.status, 1)
  assert.match(run.stderr, /4\.5\.0-rc\.1 is not a stable version/)
})
