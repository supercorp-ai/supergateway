// The soak campaign's result. Its phases don't depend on each other's
// success, so this fails if any phase failed or was cancelled, and says
// which. It also fails unless every phase the campaign's duration implies
// ran and passed: a skipped phase is not a pass, so a shorter campaign can't
// go green as a longer one.
// Usage: NEEDS='<the workflow's needs context as JSON>' \
//   node scripts/soak-verdict.mjs <duration>
import { appendFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** The phases of .github/workflows/release-soak.yaml, in the order they run. */
export const PHASES = [
  'canary',
  'first',
  'second',
  'third',
  'fourth',
  'fifth',
  'sixth',
  'seventh',
  'eighth',
  'ninth',
  'tenth',
]

/** How many of PHASES each `duration` input runs. */
const LENGTHS = {
  canary: 1,
  'five-hours': 2,
  'fifteen-hours': 4,
  'twenty-five-hours': 6,
  'forty-eight-hours': 11,
}

/** The phases a campaign of `duration` runs, in order. */
export function expectedPhases(duration) {
  if (!Object.hasOwn(LENGTHS, duration))
    throw new Error(`Unknown soak duration: ${duration}`)
  return PHASES.slice(0, LENGTHS[duration])
}

/**
 * The campaign's result from the workflow's `needs` context: the phases that
 * did not pass, and the summary to show.
 */
export function verdict(needs, duration) {
  const expected = expectedPhases(duration)
  const result = (phase) => needs[phase]?.result ?? 'missing'
  const failed = PHASES.filter((phase) =>
    expected.includes(phase)
      ? result(phase) !== 'success'
      : ['failure', 'cancelled'].includes(result(phase)),
  )
  const summary = [
    `**Duration:** \`${duration}\`. **Phases it needs:** ${expected.join(', ')}.`,
    '',
    '| Phase | Needed | Result |',
    '|---|---|---|',
    ...PHASES.map(
      (phase) =>
        `| ${phase} | ${expected.includes(phase) ? 'yes' : 'no'} | ${result(phase)} |`,
    ),
    '',
    failed.length
      ? `**${failed.length} phase(s) did not pass:** ${failed.join(', ')}. ` +
        'A phase the duration needs must run and pass; skipped is not a pass. ' +
        'To check failed lanes again, run a fresh `five-hours` campaign: ' +
        'rerunning the failed jobs of this one reruns every later phase in full.'
      : `Every phase a \`${duration}\` campaign needs ran and passed.`,
  ].join('\n')
  return { failed, summary }
}

// Run directly (on Windows too, where argv[1] is a C:\ path).
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { failed, summary } = verdict(
    JSON.parse(process.env.NEEDS ?? '{}'),
    process.argv[2],
  )
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n')
  console.log(summary)
  process.exitCode = failed.length ? 1 : 0
}
