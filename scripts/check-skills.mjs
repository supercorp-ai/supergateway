#!/usr/bin/env node
// The agent plugin in plugins/ tells coding agents which commands to run.
// Third-party Supergateway skills teach flags that don't exist (`--transport`,
// `--oauth2`), and the gateway only warns about an unknown flag, so a wrong one
// fails quietly. This holds the plugin to the CLI itself:
//
// - every `--flag` in the plugin's markdown is one the CLI declares (or, after
//   `supergateway oauth login|logout`, one that command takes);
// - every `jsonc` block is a config file the gateway loads without an error or
//   a warning, and every `json` block parses;
// - each SKILL.md has the Agent Skills frontmatter (name = folder, description
//   within limits) and only the keys every agent accepts;
// - every plugin manifest carries package.json's version, and the versions the
//   skills pin (`supergateway@X.Y.Z`, `supercorp/supergateway:X.Y.Z-…`,
//   `metadata.version`) are the release's, or the last stable one while
//   package.json is a release candidate.
//
// The declarations are read from the build, so run `npm run build` first.
//
//   node scripts/check-skills.mjs           check
//   node scripts/check-skills.mjs --write   move the plugin to package.json's
//                                           version; .husky/pre-commit runs it
//                                           when package.json is committed
//
// SUPERGATEWAY_CHECK_SOURCES=1 node --import tsx scripts/check-skills.mjs reads
// the declarations from src/ instead, without a build.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const plugin = join(root, 'plugins', 'supergateway')
const writing = process.argv.includes('--write')

const fromSource = process.env.SUPERGATEWAY_CHECK_SOURCES === '1'
const load = (module) =>
  import(
    pathToFileURL(
      join(
        root,
        fromSource ? 'src' : 'dist',
        `${module}.${fromSource ? 'ts' : 'js'}`,
      ),
    ).href
  )

const failures = []
const fail = (where, message) => failures.push(`${where}: ${message}`)
const at = (file, line) => `${relative(root, file)}${line ? `:${line}` : ''}`

// --- The plugin's files -----------------------------------------------------

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  )
const markdown = walk(plugin).filter((file) => file.endsWith('.md'))
const skillsDir = join(plugin, 'skills')
const skills = readdirSync(skillsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

// --- Manifests --------------------------------------------------------------

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const { version } = readJson(join(root, 'package.json'))
// While package.json is a release candidate, the skills keep pinning the last
// stable release; a release commit moves them to its own version.
const stable = /^\d+\.\d+\.\d+$/.test(version) ? version : null

const manifests = [
  join(plugin, '.claude-plugin', 'plugin.json'),
  join(plugin, '.codex-plugin', 'plugin.json'),
  join(plugin, 'plugin.json'),
]
// The files --write changed, for the pre-commit hook to stage.
const written = []
for (const file of manifests) {
  const manifest = readJson(file)
  if (manifest.name !== 'supergateway')
    fail(at(file), `name must be "supergateway"`)
  if (manifest.version === version) continue
  if (writing) {
    const text = readFileSync(file, 'utf8')
    writeFileSync(
      file,
      text.replace(/("version": )"[^"]*"/, `$1${JSON.stringify(version)}`),
    )
    written.push(file)
  } else
    fail(
      at(file),
      `version ${manifest.version} must equal package.json's ${version} (run node scripts/check-skills.mjs --write)`,
    )
}

// Pinned versions in the skills.
// A release is X.Y.Z, a candidate X.Y.Z-rc.N; an image tag's variant
// (`-uvx`, `-debian`) follows and is kept.
const RELEASE = String.raw`\d+\.\d+\.\d+(?:-rc\.\d+)?`
const PINS = [
  new RegExp(`(supergateway@)(${RELEASE})`, 'g'),
  new RegExp(`(supergateway:)(${RELEASE})`, 'g'),
  /^( {2}version: ['"])([^'"]*)(?=['"])/gm,
]
const pinned = new Set()
for (const file of markdown) {
  let text = readFileSync(file, 'utf8')
  for (const pattern of PINS)
    for (const match of text.matchAll(pattern)) pinned.add(match[2])
  if (writing && stable) {
    const moved = PINS.reduce(
      (current, pattern) => current.replace(pattern, `$1${stable}`),
      text,
    )
    if (moved !== text) {
      writeFileSync(file, (text = moved))
      written.push(file)
    }
  }
}
if (!writing) {
  if (stable && [...pinned].some((pin) => pin !== stable))
    fail(
      'plugins/supergateway',
      `the skills pin ${[...pinned].join(', ')}; they must pin ${stable} (run node scripts/check-skills.mjs --write)`,
    )
  if (
    !stable &&
    (pinned.size > 1 || [...pinned].some((pin) => !/^\d+\.\d+\.\d+$/.test(pin)))
  )
    fail(
      'plugins/supergateway',
      `while ${version} is a prerelease, the skills pin one stable version; they pin ${[...pinned].join(', ')}`,
    )
}

// --write only moves versions: it needs no build, so the pre-commit hook
// runs it whenever package.json is staged. It prints the files it changed.
if (writing) {
  for (const file of written) console.log(relative(root, file))
  process.exit(0)
}

// --- What the CLI declares --------------------------------------------------

const missing = ['cliOptions', 'loginArguments', 'config/configFile'].find(
  (module) =>
    !existsSync(
      join(
        root,
        fromSource ? 'src' : 'dist',
        `${module}.${fromSource ? 'ts' : 'js'}`,
      ),
    ),
)
if (missing) {
  console.error(
    `[check-skills] dist/${missing}.js is missing; run npm run build first`,
  )
  process.exit(1)
}
const { cli } = await load('cliOptions')
const { LOGIN_OPTIONS } = await load('loginArguments')
const { loadConfig } = await load('config/configFile')

// yargs' own --help and --version are among the keys.
const declared = new Set(Object.keys(cli([]).getOptions().key))
const loginFlags = new Set([
  ...LOGIN_OPTIONS.string,
  ...LOGIN_OPTIONS.number,
  ...LOGIN_OPTIONS.boolean,
])

// --- Flags ------------------------------------------------------------------

// Words of a command as a shell would split them, near enough: a quoted string
// is one word, and one with spaces in it is a value (an --stdio command, a
// header), never a flag. JSON punctuation around a word is dropped, so
// `"--tools",` in an `args` array is the word `--tools`.
function words(text) {
  const out = []
  let index = 0
  while (index < text.length) {
    const char = text[index]
    const end =
      char === '"' || char === "'" ? text.indexOf(char, index + 1) : -1
    // An apostrophe with no partner (`the page's origin`) is just a letter.
    if (end > 0) {
      const value = text.slice(index + 1, end)
      out.push(/\s/.test(value) ? { value, spaced: true } : { value })
      index = end + 1
    } else if (char === '"' || char === "'") index += 1
    else if (/[\s[\]{},:()]/.test(char)) index += 1
    else {
      const match = /^[^\s"'[\]{},()]+/.exec(text.slice(index))
      out.push({ value: match[0].replace(/:$/, '') })
      index += match[0].length
    }
  }
  return out
}

// Programs whose own flags the plugin uses; a command run by one of these
// that doesn't run supergateway is not checked.
const OTHER_PROGRAMS = new Set([
  'awk',
  'brew',
  'claude',
  'curl',
  'docker',
  'export',
  'kubectl',
  'ngrok',
  'node',
  'npx',
  'openssl',
  'printf',
  'sleep',
  'tr',
  'uvx',
])
// Programs that can run supergateway, so their command is looked through.
const LAUNCHERS = new Set(['docker', 'kubectl', 'npx'])
// `supergateway`, `supergateway@4.5.0`, `./supergateway`,
// `supercorp/supergateway:4.5.0-uvx`.
const SUPERGATEWAY = /^(?:\.\/|[\w.-]+\/)*supergateway(?:@[\w.-]+|:[\w.-]+)?$/

// A line may name a wrong flag to say it is wrong: "There is no `--transport`".
let disowned = new Set()

function checkFlag(token, allowed, where, what) {
  const match = /^--([A-Za-z][\w-]*)/.exec(token)
  if (!match || disowned.has(match[1])) return
  if (!allowed.has(match[1]))
    fail(where, `--${match[1]} is not a flag ${what} declares (see --help)`)
}

// One command: the flags after the word that runs supergateway are its own.
function checkCommand(text, where) {
  const list = words(text)
  const first = list.find((word) => !word.spaced)?.value
  // `claude plugin install supergateway --marketplace …` names the plugin.
  if (first && OTHER_PROGRAMS.has(first) && !LAUNCHERS.has(first)) return
  const start = list.findIndex(
    (word) => !word.spaced && SUPERGATEWAY.test(word.value),
  )
  if (start >= 0) {
    const rest = list.slice(start + 1)
    const login = rest[0]?.value === 'oauth'
    for (const word of rest)
      if (!word.spaced)
        checkFlag(
          word.value,
          login ? loginFlags : declared,
          where,
          login ? 'supergateway oauth login/logout' : 'supergateway',
        )
    return
  }
  if (first && OTHER_PROGRAMS.has(first)) return
  // A fragment of a command, a flag named in a table or a JSON args line.
  for (const word of list)
    if (!word.spaced) checkFlag(word.value, declared, where, 'supergateway')
}

const commands = (text) => text.split(/&&|\|\||[|;]/)

// --- Code blocks ------------------------------------------------------------

/** Fenced blocks, with their language and first line, and the other lines. */
function parse(file) {
  const lines = readFileSync(file, 'utf8').split('\n')
  const blocks = []
  const prose = []
  let fence = null
  lines.forEach((line, index) => {
    const opening = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line)
    if (fence === null && opening) {
      fence = {
        marker: opening[1],
        language: opening[2],
        start: index + 2,
        lines: [],
      }
      return
    }
    if (fence !== null) {
      if (line.trim().startsWith(fence.marker)) {
        blocks.push(fence)
        fence = null
      } else fence.lines.push(line)
      return
    }
    prose.push({ text: line, line: index + 1 })
  })
  if (fence !== null) fail(at(file, fence.start - 1), 'unclosed code block')
  return { blocks, prose }
}

const SKIP_FRONTMATTER = (prose) => {
  if (prose[0]?.text !== '---') return prose
  const end = prose.findIndex(
    (entry, index) => index > 0 && entry.text === '---',
  )
  return prose.slice(end + 1)
}

for (const file of markdown) {
  const { blocks, prose } = parse(file)
  for (const block of blocks) {
    // Shell lines continued with a backslash are one command.
    const logical = []
    block.lines.forEach((text, offset) => {
      const previous = logical[logical.length - 1]
      if (previous?.continues) {
        previous.text += ` ${text}`
        previous.continues = /\\\s*$/.test(text)
      } else
        logical.push({
          text,
          line: block.start + offset,
          continues: /\\\s*$/.test(text),
        })
    })
    disowned = new Set()
    for (const { text, line } of logical)
      for (const command of commands(text.replace(/\\\s*$/gm, ' ')))
        checkCommand(command.replace(/\s#\s.*$/, ''), at(file, line))

    const body = block.lines.join('\n')
    const where = at(file, block.start)
    if (block.language === 'json') {
      try {
        JSON.parse(body)
      } catch (error) {
        fail(where, `json block does not parse: ${error.message}`)
      }
    }
    if (block.language === 'jsonc') {
      // Every variable the file reads is set, so only the file is judged.
      const env = Object.fromEntries(
        [...body.matchAll(/\$\{(?:env:)?(\w+)/g)].map(([, name]) => [
          name,
          'x',
        ]),
      )
      const loaded = loadConfig('example.jsonc', body, env)
      if (loaded.error) fail(where, `config block: ${loaded.error}`)
      for (const warning of loaded.warnings)
        fail(where, `config block warns: ${warning}`)
    }
  }
  for (const { text, line } of SKIP_FRONTMATTER(prose)) {
    const where = at(file, line)
    disowned = new Set(
      [...text.matchAll(/There is no `--([\w-]+)`/g)].map(([, name]) => name),
    )
    // Code spans are commands or parts of one; the rest is prose, where any
    // --flag is a supergateway flag.
    const spans = [...text.matchAll(/`([^`]+)`/g)].map(([, span]) => span)
    for (const span of spans)
      for (const command of commands(span)) checkCommand(command, where)
    const rest = text.replace(/`[^`]+`/g, ' ')
    for (const [token] of rest.matchAll(/(?<![\w-])--[A-Za-z][\w-]*/g))
      checkFlag(token, declared, where, 'supergateway')
  }
}

// --- SKILL.md frontmatter ---------------------------------------------------

// The keys the Agent Skills spec defines that every agent accepts; claude.ai
// and the Skills API refuse any other key. `allowed-tools` is left out: it is
// experimental, and the skills need none.
const KEYS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
])

// A plain YAML scalar that a YAML parser reads as this one string: no `: ` or
// ` #` inside, and no indicator character first. Anything else must be quoted.
function scalar(raw, where, key) {
  const value = raw.trim()
  if (/^"[^"\\]*"$|^'[^']*'$/.test(value)) return value.slice(1, -1)
  if (
    value === '' ||
    /: |\s#|:$/.test(value) ||
    /^[-?:,[\]{}#&*!|>'"%@`]/.test(value)
  )
    fail(
      where,
      `${key}: write it as a plain YAML string (no ": " or " #", no leading indicator) or quote it`,
    )
  return value
}

function frontmatter(file) {
  const lines = readFileSync(file, 'utf8').split('\n')
  const where = at(file, 1)
  if (lines[0] !== '---') {
    fail(where, 'SKILL.md must start with YAML frontmatter (---)')
    return {}
  }
  const end = lines.indexOf('---', 1)
  if (end < 0) {
    fail(where, 'frontmatter is not closed with ---')
    return {}
  }
  const fields = {}
  let map = null
  lines.slice(1, end).forEach((line, offset) => {
    const here = at(file, offset + 2)
    const nested = /^ {2}([\w-]+): (.*)$/.exec(line)
    if (nested && map) {
      map[nested[1]] = scalar(nested[2], here, nested[1])
      return
    }
    const top = /^([\w-]+):(?: (.*))?$/.exec(line)
    if (!top) {
      fail(here, `frontmatter line is not "key: value": ${line}`)
      return
    }
    if (top[2] === undefined || top[2] === '') {
      map = fields[top[1]] = {}
      return
    }
    map = null
    fields[top[1]] = scalar(top[2], here, top[1])
  })
  return { fields, lines: lines.length - end - 1 }
}

for (const skill of skills) {
  const file = join(skillsDir, skill, 'SKILL.md')
  if (!existsSync(file)) {
    fail(at(join(skillsDir, skill)), 'skill folder has no SKILL.md')
    continue
  }
  const { fields = {}, lines = 0 } = frontmatter(file)
  const where = at(file, 1)
  for (const key of Object.keys(fields))
    if (!KEYS.has(key))
      fail(
        where,
        `frontmatter key "${key}" is not one of ${[...KEYS].join(', ')}`,
      )
  const { name, description, compatibility, metadata } = fields
  if (
    typeof name !== 'string' ||
    !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) ||
    name.length > 64
  )
    fail(
      where,
      'name must be 1-64 lowercase letters, digits and single hyphens',
    )
  else if (name !== skill)
    fail(where, `name "${name}" must equal the folder name "${skill}"`)
  if (
    typeof description !== 'string' ||
    description.length < 1 ||
    description.length > 1024
  )
    fail(
      where,
      `description must be 1-1024 characters (is ${description?.length ?? 0})`,
    )
  if (
    compatibility !== undefined &&
    (typeof compatibility !== 'string' || compatibility.length > 500)
  )
    fail(where, 'compatibility must be at most 500 characters')
  if (metadata !== undefined && typeof metadata !== 'object')
    fail(where, 'metadata must be a map of strings')
  if (lines > 500)
    fail(
      where,
      `SKILL.md has ${lines} lines after its frontmatter; keep it under 500`,
    )
}

// Codex's listing limits, and the images the manifests name.
const codex = readJson(join(plugin, '.codex-plugin', 'plugin.json')).interface
const codexFile = at(join(plugin, '.codex-plugin', 'plugin.json'))
if (codex.displayName.length > 30)
  fail(codexFile, 'interface.displayName is over 30 characters')
if (codex.shortDescription.length > 30)
  fail(codexFile, 'interface.shortDescription is over 30 characters')
if (
  codex.defaultPrompt.length > 3 ||
  codex.defaultPrompt.some((prompt) => prompt.length > 128)
)
  fail(
    codexFile,
    'interface.defaultPrompt takes at most 3 prompts of at most 128 characters',
  )
const images = [
  [codexFile, codex.logo],
  [codexFile, codex.composerIcon],
  [at(manifests[0]), readJson(manifests[0]).icon],
  ...readJson(join(root, '.cursor-plugin', 'marketplace.json')).plugins.map(
    (entry) => ['.cursor-plugin/marketplace.json', entry.logo],
  ),
]
for (const [where, image] of images)
  if (image && !existsSync(join(plugin, image)))
    fail(where, `${image} is not in ${relative(root, plugin)}`)

// The three marketplaces list this plugin, by its folder.
for (const [file, source] of [
  ['.claude-plugin/marketplace.json', (entry) => entry.source],
  ['.agents/plugins/marketplace.json', (entry) => entry.source.path],
  ['.cursor-plugin/marketplace.json', (entry) => entry.source],
]) {
  const entry = readJson(join(root, file)).plugins.find(
    (one) => one.name === 'supergateway',
  )
  if (!entry) fail(file, 'lists no "supergateway" plugin')
  else if (resolve(root, source(entry)) !== plugin)
    fail(file, `source ${source(entry)} is not ${relative(root, plugin)}`)
}

if (failures.length) {
  console.error(`[check-skills] ${failures.length} problem(s):`)
  for (const failure of failures) console.error(`  ${failure}`)
  process.exit(1)
}
console.log(
  `[check-skills] ${markdown.length} markdown files, ${skills.length} skills, ${manifests.length} manifests at ${version}: ok`,
)
