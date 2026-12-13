// Nothing goes to npm `latest` without a 15-hour soak of the candidate being
// promoted (.github/workflows/npm-publish.yaml). This finds that soak: a
// successful run of .github/workflows/release-soak.yaml on main, dispatched
// with `duration=fifteen-hours` and the SHA-256 of the RC tarball, whose
// verdict and every phase that duration needs passed.
//
// The runs API doesn't return a run's inputs, so the soak writes them into
// its run name (`run-name` in release-soak.yaml), which the API returns as
// `display_title` for as long as the run exists. GitHub sets it from the
// dispatch inputs, the run can't change it later, and nothing has to be
// downloaded or kept: unlike an artifact, it doesn't expire, and unlike a
// log or a summary, it isn't free text the run itself prints.
//
// `soak_waiver`, a reason, skips the requirement for a hotfix (4.2.4 shipped
// to `latest` without a soak); the reason goes in the run's summary.
// Usage: CHANNEL=latest CANDIDATE=<RC tarball> SOAK_WAIVER=<reason or empty> \
//   GITHUB_REPOSITORY=<owner/repo> GH_TOKEN=<token> node scripts/soak-gate.mjs
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { expectedPhases } from './soak-verdict.mjs'

const DURATION = 'fifteen-hours'
const WORKFLOW = '.github/workflows/release-soak.yaml'
const PAGE = 100
/** Pages looked through: 1,000 soak runs, or jobs of one run. */
const PAGES = 10

/** The run name release-soak.yaml gives itself, and its two inputs. */
const TITLE = /^Published release soak, ([a-z-]+), sha256 ([a-f0-9]{64})$/

/** The `duration` and `sha256` a soak run was dispatched with, if it says. */
export function soakInputs(title) {
  const match = TITLE.exec(title)
  return match ? { duration: match[1], sha256: match[2] } : undefined
}

/** The SHA-256 of the file at `path`, as hex. */
export const sha256Of = (path) =>
  createHash('sha256').update(readFileSync(path)).digest('hex')

/**
 * Whether a run's jobs show a whole 15-hour campaign that passed: the
 * verdict, and at least one job of every phase it needs, every one of them.
 */
export function campaignPassed(jobs) {
  const passed = (list) =>
    list.length > 0 && list.every((job) => job.conclusion === 'success')
  return (
    passed(jobs.filter((job) => job.name === 'verdict')) &&
    expectedPhases(DURATION).every((phase) =>
      passed(jobs.filter((job) => job.name.startsWith(`${phase} / `))),
    )
  )
}

/**
 * The publish gate. On `latest`, returns the summary line naming the soak
 * run that covers `candidate`, or the waiver; throws when there's neither.
 * On `next` nothing is required, and a waiver is refused as a mistake.
 */
export async function soakGate({
  channel,
  waiver = '',
  candidate,
  repository,
  token,
  api = 'https://api.github.com',
  request = fetch,
}) {
  const reason = waiver.trim()
  if (channel !== 'latest') {
    if (reason)
      throw new Error(
        `soak_waiver applies only to latest; ${channel} needs no soak`,
      )
    return `${channel} needs no soak.`
  }
  if (reason) return `**The 15-hour soak was waived:** ${reason}`
  const sha256 = sha256Of(candidate)
  const get = async (path) => {
    const response = await request(`${api}/repos/${repository}/${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      },
      signal: AbortSignal.timeout(30000),
    })
    if (!response.ok)
      throw new Error(`GitHub answered ${response.status} for ${path}`)
    return response.json()
  }
  // Every item of a paged list, newest first, up to PAGES pages.
  async function* list(path, key) {
    for (let page = 1; page <= PAGES; page++) {
      const items = (await get(`${path}&per_page=${PAGE}&page=${page}`))[key]
      yield* items
      if (items.length < PAGE) return
    }
  }
  const runs = list(
    'actions/workflows/release-soak.yaml/runs?event=workflow_dispatch&branch=main&status=success',
    'workflow_runs',
  )
  for await (const run of runs) {
    const inputs = soakInputs(run.display_title)
    if (
      run.path !== WORKFLOW ||
      run.head_branch !== 'main' ||
      run.event !== 'workflow_dispatch' ||
      run.conclusion !== 'success' ||
      inputs?.duration !== DURATION ||
      inputs.sha256 !== sha256
    )
      continue
    const jobs = []
    for await (const job of list(
      `actions/runs/${run.id}/jobs?filter=latest`,
      'jobs',
    ))
      jobs.push(job)
    if (campaignPassed(jobs))
      return `**15-hour soak:** [run ${run.id}](${run.html_url}) passed on the candidate, SHA-256 \`${sha256}\`.`
  }
  throw new Error(
    `No successful ${DURATION} soak of the candidate (SHA-256 ${sha256}) on main. ` +
      `Run one first: gh workflow run release-soak.yaml -f sha256=${sha256} -f duration=${DURATION} -f macos=all. ` +
      'To publish without one, give soak_waiver a reason.',
  )
}

// Run directly (on Windows too, where argv[1] is a C:\ path).
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const line = await soakGate({
    channel: process.env.CHANNEL,
    waiver: process.env.SOAK_WAIVER,
    candidate: process.env.CANDIDATE,
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GH_TOKEN,
    api: process.env.GITHUB_API_URL,
  })
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + '\n\n')
  console.log(line)
}
