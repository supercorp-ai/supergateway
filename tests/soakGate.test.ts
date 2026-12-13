import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  campaignPassed,
  sha256Of,
  soakGate,
  soakInputs,
} from '../scripts/soak-gate.mjs'

// Publishing to npm latest needs a successful 15-hour soak of the exact RC
// tarball being promoted (.github/workflows/npm-publish.yaml), found through
// the GitHub API, or a waiver with a reason.

const root = join(import.meta.dirname, '..')
// Windows checks the workflow out with CRLF line endings.
const soakWorkflow = readFileSync(
  join(root, '.github', 'workflows', 'release-soak.yaml'),
  'utf8',
).replace(/\r\n/g, '\n')

const directory = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'soak-gate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }))
  return dir
}

// An RC tarball, and its SHA-256.
const candidateFile = (t: TestContext, content = 'the rc tarball') => {
  const path = join(directory(t), 'supergateway-4.5.0-rc.4.tgz')
  writeFileSync(path, content)
  return {
    path,
    sha256: createHash('sha256').update(content).digest('hex'),
  }
}

// The run name release-soak.yaml gives itself for these inputs.
const titleOf = (duration: string, sha256: string) => {
  const [, template] = /^run-name: (.*)$/m.exec(soakWorkflow)!
  return template
    .replace('${{ inputs.duration }}', duration)
    .replace('${{ inputs.sha256 }}', sha256)
}

let ids = 1000
const soakRun = (sha256: string, changes: Record<string, unknown> = {}) => {
  const id = ids++
  return {
    id,
    html_url: `https://github.com/o/r/actions/runs/${id}`,
    display_title: titleOf('fifteen-hours', sha256),
    path: '.github/workflows/release-soak.yaml',
    head_branch: 'main',
    event: 'workflow_dispatch',
    conclusion: 'success',
    ...changes,
  }
}

// The jobs of a whole 15-hour campaign that passed, as the API names them,
// with the later phases skipped.
const campaignJobs = () => [
  ...['canary', 'first', 'second', 'third'].flatMap((phase) =>
    ['Node 20 / ubuntu-latest', 'scenarios / Node 24 / macos-latest'].map(
      (lane) => ({
        name: `${phase} / ${phase === 'canary' ? 'canary' : 'hours'} / ${lane}`,
        conclusion: 'success',
      }),
    ),
  ),
  ...['fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'].map(
    (phase) => ({ name: phase, conclusion: 'skipped' }),
  ),
  { name: 'verdict', conclusion: 'success' },
]

// A GitHub API that answers from `pages` (runs, by page) and `jobs` (by run
// id, by page), and records what it was asked.
function github(
  pages: object[][],
  jobs: Record<number, object[][]> = {},
  status = 200,
) {
  const asked: string[] = []
  const headers: Headers[] = []
  const request = async (url: string, init: RequestInit) => {
    asked.push(url)
    headers.push(new Headers(init.headers))
    const { pathname, searchParams } = new URL(url)
    const page = Number(searchParams.get('page')) - 1
    const runId = /\/actions\/runs\/(\d+)\/jobs$/.exec(pathname)?.[1]
    const body = runId
      ? { jobs: jobs[Number(runId)]?.[page] ?? [] }
      : { workflow_runs: pages[page] ?? [] }
    return new Response(JSON.stringify(body), { status })
  }
  return { request, asked, headers }
}

const latest = (candidate: string, request: unknown) => ({
  channel: 'latest',
  candidate,
  repository: 'o/r',
  token: 'the-token',
  request: request as typeof fetch,
})

test('the run name carries the inputs, and only a soak run name is read', () => {
  const sha256 = 'a'.repeat(64)
  assert.deepEqual(soakInputs(titleOf('fifteen-hours', sha256)), {
    duration: 'fifteen-hours',
    sha256,
  })
  assert.deepEqual(soakInputs(titleOf('five-hours', sha256)), {
    duration: 'five-hours',
    sha256,
  })
  // Runs from before the name carried them, and a digest that isn't one.
  assert.equal(soakInputs('Published release soak'), undefined)
  assert.equal(soakInputs(titleOf('fifteen-hours', 'A'.repeat(64))), undefined)
  assert.equal(soakInputs(titleOf('fifteen-hours', 'a'.repeat(63))), undefined)
})

test('a campaign passed only with its verdict and every 15-hour phase passed', () => {
  assert.equal(campaignPassed(campaignJobs()), true)
  const without = (name: string) =>
    campaignJobs().filter((job) => !job.name.startsWith(name))
  const changed = (name: string, conclusion: string) =>
    campaignJobs().map((job) =>
      job.name.startsWith(name) ? { ...job, conclusion } : job,
    )
  // A five-hour run: second and third skipped.
  assert.equal(
    campaignPassed([
      ...without('second').filter((job) => !job.name.startsWith('third')),
      { name: 'second', conclusion: 'skipped' },
      { name: 'third', conclusion: 'skipped' },
    ]),
    false,
  )
  assert.equal(campaignPassed(without('third')), false)
  assert.equal(campaignPassed(changed('third / ', 'failure')), false)
  assert.equal(campaignPassed(without('verdict')), false)
  assert.equal(campaignPassed(changed('verdict', 'failure')), false)
  assert.equal(campaignPassed([]), false)
})

test('latest is published after a 15-hour soak of the exact candidate', async (t) => {
  const candidate = candidateFile(t)
  assert.equal(sha256Of(candidate.path), candidate.sha256)
  const good = soakRun(candidate.sha256)
  const api = github([[good]], { [good.id]: [campaignJobs()] })
  const line = await soakGate(latest(candidate.path, api.request))
  assert.equal(
    line,
    `**15-hour soak:** [run ${good.id}](${good.html_url}) passed on the candidate, SHA-256 \`${candidate.sha256}\`.`,
  )
  assert.deepEqual(api.asked, [
    'https://api.github.com/repos/o/r/actions/workflows/release-soak.yaml/runs?event=workflow_dispatch&branch=main&status=success&per_page=100&page=1',
    `https://api.github.com/repos/o/r/actions/runs/${good.id}/jobs?filter=latest&per_page=100&page=1`,
  ])
  assert.equal(api.headers[0].get('authorization'), 'Bearer the-token')
  assert.equal(api.headers[0].get('accept'), 'application/vnd.github+json')
})

test('runs that are not that soak are passed over', async (t) => {
  const candidate = candidateFile(t)
  const other = candidateFile(t, 'another rc').sha256
  // Each differs from a matching run in one thing only.
  const notIt = [
    // 2026-12-12: a green five-hour run of the candidate.
    soakRun(candidate.sha256, {
      display_title: titleOf('five-hours', candidate.sha256),
    }),
    soakRun(other),
    soakRun(candidate.sha256, { display_title: 'Published release soak' }),
    soakRun(candidate.sha256, { path: '.github/workflows/tests.yaml' }),
    soakRun(candidate.sha256, { head_branch: 'soak-trial' }),
    soakRun(candidate.sha256, { event: 'push' }),
    soakRun(candidate.sha256, { conclusion: 'failure' }),
  ]
  const api = github([notIt])
  await assert.rejects(
    soakGate(latest(candidate.path, api.request)),
    new RegExp(
      `No successful fifteen-hours soak of the candidate \\(SHA-256 ${candidate.sha256}\\) on main\\. ` +
        `Run one first: gh workflow run release-soak\\.yaml -f sha256=${candidate.sha256} -f duration=fifteen-hours -f macos=all\\. ` +
        'To publish without one, give soak_waiver a reason\\.',
    ),
  )
  // None of them was looked into.
  assert.equal(api.asked.length, 1)
})

test('a matching run whose jobs are not a whole passed campaign is passed over for the next', async (t) => {
  const candidate = candidateFile(t)
  const partial = soakRun(candidate.sha256)
  const good = soakRun(candidate.sha256)
  // The partial run's jobs come in two pages, the third phase missing.
  const jobs = campaignJobs().filter((job) => !job.name.startsWith('third'))
  const filler = Array.from({ length: 100 - 3 }, (_, i) => ({
    name: `canary / canary / filler ${i}`,
    conclusion: 'success',
  }))
  const api = github([[partial, good]], {
    [partial.id]: [[...jobs.slice(0, 3), ...filler], jobs.slice(3)],
    [good.id]: [campaignJobs()],
  })
  const line = await soakGate(latest(candidate.path, api.request))
  assert.match(line, new RegExp(`\\[run ${good.id}\\]`))
  assert.equal(
    api.asked.filter((url) => url.includes(`/runs/${partial.id}/jobs`)).length,
    2,
  )
})

test('the soak is looked for page by page, up to ten pages of runs', async (t) => {
  const candidate = candidateFile(t)
  const other = candidateFile(t, 'another rc').sha256
  const full = () => Array.from({ length: 100 }, () => soakRun(other))
  const good = soakRun(candidate.sha256)
  const onPageTwo = github([full(), [good]], { [good.id]: [campaignJobs()] })
  await soakGate(latest(candidate.path, onPageTwo.request))
  assert.equal(onPageTwo.asked.length, 3)
  assert.match(onPageTwo.asked[1], /&page=2$/)
  // Past ten full pages it stops, the soak unfound.
  const pages = Array.from({ length: 11 }, full)
  pages[10] = [good]
  const tooFar = github(pages, { [good.id]: [campaignJobs()] })
  await assert.rejects(
    soakGate(latest(candidate.path, tooFar.request)),
    /No successful fifteen-hours soak/,
  )
  assert.equal(tooFar.asked.length, 10)
})

test('an API error stops the gate', async (t) => {
  const candidate = candidateFile(t)
  await assert.rejects(
    soakGate(latest(candidate.path, github([], {}, 403).request)),
    /GitHub answered 403 for actions\/workflows\/release-soak\.yaml\/runs\?/,
  )
})

test('a waiver with a reason skips the soak on latest, and is refused on next', async (t) => {
  const api = github([])
  const line = await soakGate({
    ...latest(join(directory(t), 'no-such.tgz'), api.request),
    waiver: '  Hotfix: Node 18 broken on latest  ',
  })
  assert.equal(
    line,
    '**The 15-hour soak was waived:** Hotfix: Node 18 broken on latest',
  )
  assert.equal(api.asked.length, 0)
  // Blank is no reason: the soak is required.
  await assert.rejects(
    soakGate({ ...latest(candidateFile(t).path, api.request), waiver: '   ' }),
    /No successful fifteen-hours soak/,
  )
  // next needs no soak, so a waiver there is a mistake.
  assert.equal(
    await soakGate({ channel: 'next', request: api.request }),
    'next needs no soak.',
  )
  await assert.rejects(
    soakGate({ channel: 'next', waiver: 'why', request: api.request }),
    /soak_waiver applies only to latest; next needs no soak/,
  )
  assert.equal(api.asked.length, 1)
})

// The gate run as npm-publish.yaml runs it, against a local API.
async function runGate(t: TestContext, env: Record<string, string>) {
  const candidate = candidateFile(t)
  const good = soakRun(candidate.sha256)
  const asked: string[] = []
  const server = createServer((req, res) => {
    asked.push(`${req.headers.authorization} ${req.url}`)
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify(
        req.url!.includes('/jobs?')
          ? { jobs: campaignJobs() }
          : { workflow_runs: [good] },
      ),
    )
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const child = spawn(process.execPath, ['scripts/soak-gate.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      GITHUB_STEP_SUMMARY: undefined,
      SOAK_WAIVER: undefined,
      CHANNEL: 'latest',
      CANDIDATE: candidate.path,
      GITHUB_REPOSITORY: 'o/r',
      GH_TOKEN: 'the-token',
      GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ...env,
    },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const status = await new Promise((resolve) => child.on('close', resolve))
  return { status, stdout, stderr, asked, good }
}

test('run as the workflow runs it: the soak goes in the summary', async (t) => {
  const summary = join(directory(t), 'summary.md')
  const found = await runGate(t, { GITHUB_STEP_SUMMARY: summary })
  assert.equal(found.status, 0, found.stderr)
  assert.match(found.stdout, new RegExp(`\\[run ${found.good.id}\\]`))
  assert.equal(readFileSync(summary, 'utf8'), found.stdout.trimEnd() + '\n\n')
  assert.equal(found.asked.length, 2)
  assert.match(found.asked[0], /^Bearer the-token \/repos\/o\/r\/actions\//)
  // A waiver, without a summary file: printed only, nothing asked.
  const waived = await runGate(t, { SOAK_WAIVER: 'hotfix' })
  assert.equal(waived.status, 0, waived.stderr)
  assert.equal(waived.stdout, '**The 15-hour soak was waived:** hotfix\n')
  assert.equal(waived.asked.length, 0)
  // No soak: the run fails, saying how to run one.
  const missing = await runGate(t, { CANDIDATE: join(root, 'package.json') })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /gh workflow run release-soak\.yaml/)
  // Imported rather than run, it only exports.
  const imported = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "await import('./scripts/soak-gate.mjs'); console.log('imported')",
    ],
    { cwd: root, encoding: 'utf8' },
  )
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(imported.stdout, 'imported\n')
})
