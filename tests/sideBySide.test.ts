import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { gatewayTimeout } from './helpers/gateway-process.js'
import { intended, stopsTheGateway } from './crossVersion.intended.js'
import {
  NO_ANSWER,
  SERVING,
  compareCases,
  differing,
  onlyFixes,
  parsed,
  verdict,
} from './helpers/side-by-side.js'
import {
  observeSetup,
  said,
  setups,
  type Setup,
} from './helpers/real-setups.js'
import {
  observeLines,
  observeRude,
  rudeClients,
  rudeLines,
} from './helpers/rude-clients.js'
import { browserPages, pagesServer } from './helpers/browser-pages.js'
import { randomClients } from './helpers/random-clients.js'
import { medianStart } from './helpers/start-time.js'

/**
 * The latest release beside this build, in the setups people really run and
 * with the clients they really meet. `crossVersion.test.ts` compares a
 * client that behaves, over command lines written for the test; what broke
 * existing users since got past it another way:
 * - a command line it doesn't run: tests/realSetups.json holds every
 *   combination of options found in public projects;
 * - a client that doesn't behave: rude-clients.ts breaks off anywhere, and
 *   sends what it shouldn't (#491 stopped the SSE gateway that way);
 * - a page, extension or app at a name nobody thought of: browser-pages.ts
 *   asks from every kind at every kind of name (#508 refused some);
 * - a request nobody wrote a case for: random-clients.ts makes them from a
 *   seed, the same one on every pull request and a new one before a release.
 *
 * With SUPERGATEWAY_SAME_VERSION, `SUPERGATEWAY_TEST_ENTRY` is that release
 * too, installed with the dependencies npm gives it today: nothing may
 * differ, listed or not (.github/workflows/channels.yaml, every day).
 *
 * Only the latest release: most projects follow no version, so that is what
 * they run when the next one comes. A difference is a failure unless it is
 * in `crossVersion.intended.ts`, under the release and the group.
 *
 * `npm run test:setups`, and the "Real setups" jobs in CI.
 */
const baselineDir = process.env.SUPERGATEWAY_BASELINES
const baselines: Record<string, { 'works with'?: boolean }> = JSON.parse(
  readFileSync('tests/crossVersion.baselines.json', 'utf8'),
)
const release = Object.keys(baselines)
  .filter((version) => !baselines[version]['works with'])
  .at(-1)!
const entries = {
  release: resolve(
    baselineDir ?? '.baselines',
    release,
    'node_modules/supergateway/dist/index.js',
  ),
  build: resolve(process.env.SUPERGATEWAY_TEST_ENTRY ?? 'dist/index.js'),
}
const listed = (group: string) =>
  process.env.SUPERGATEWAY_SAME_VERSION ? undefined : intended[release]?.[group]
const options = {
  timeout: gatewayTimeout(480000),
  skip: baselineDir ? false : 'set SUPERGATEWAY_BASELINES: npm run test:setups',
}

test('the release is installed', { ...options }, () => {
  assert.ok(existsSync(entries.release), entries.release)
  assert.ok(existsSync(entries.build), entries.build)
})

test(`real setups do what they do with ${release}`, options, async (t) => {
  await compareCases<Setup>(
    t,
    release,
    setups(),
    (setup, side) => observeSetup(t, entries[side], entries.release, setup),
    listed('real setups'),
  )
})

// One after the other, as both take the same port.
test(`with no --port, the port is ${release}'s`, options, async (t) => {
  const setup = setups().find((each) => each.name.startsWith('--stdio ('))!
  const seen = (side: 'release' | 'build') =>
    observeSetup(t, entries[side], entries.release, setup, 8000)
  const { problem } = verdict(
    'no --port',
    release,
    await seen('release'),
    await seen('build'),
    listed('real setups')?.['no --port'],
  )
  assert.equal(problem, undefined)
})

for (const transport of ['sse', 'ws', 'stateless', 'stateful'])
  test(
    `badly behaved ${transport} clients get what they get from ${release}`,
    options,
    async (t) => {
      const stopped = new Set<string>()
      const ours = (name: string) => name.startsWith(`${transport}: `)
      try {
        await compareCases(
          t,
          release,
          rudeClients().filter(({ name }) => ours(name)),
          async (client, side) => {
            const seen = await observeRude(t, entries[side], client)
            if (side === 'build') {
              stopped.delete(client.name)
              if (seen.gateway !== SERVING) stopped.add(client.name)
            }
            return seen
          },
          listed(`badly behaved ${transport} clients`),
        )
      } finally {
        for (const name of stopped) t.diagnostic(`stops the gateway: ${name}`)
      }
      assert.deepEqual([...stopped].sort(), stopsTheGateway.filter(ours).sort())
    },
  )

test(
  `badly behaved clients of a bridge get what they get from ${release}`,
  options,
  (t) =>
    compareCases(
      t,
      release,
      rudeLines(),
      (lines, side) => observeLines(t, entries[side], entries.release, lines),
      listed('badly behaved clients of a bridge'),
    ),
)

test(
  `random requests get what they get from ${release}`,
  options,
  async (t) => {
    const seed = process.env.SUPERGATEWAY_SEED || '1'
    t.diagnostic(`seed ${seed}`)
    await compareCases(
      t,
      release,
      randomClients(seed, 20),
      (client, side) => observeRude(t, entries[side], client),
      listed('random requests'),
    )
  },
)

// Clients give a server only so long: one drops it if its first answer takes
// 10 to 20 seconds. Far more than a start takes, so what is refused here is a
// start that got much slower, not a machine that was busy.
test(`starts and answers about as fast as ${release}`, options, async (t) => {
  for (const flags of [[], ['--outputTransport', 'streamableHttp']]) {
    const [was, now] = await medianStart(
      [entries.release, entries.build],
      flags,
    )
    const told = `${flags.at(-1) ?? 'sse'}: ${was} ms on ${release}, ${now} ms here`
    t.diagnostic(told)
    assert.ok(
      now <= was * 1.5 + 300,
      `much slower to its first answer, ${told}`,
    )
  }
})

test(
  `web pages, extensions and apps are served where ${release} serves them`,
  options,
  async (t) => {
    const servers = {
      release: pagesServer(t, entries.release),
      build: pagesServer(t, entries.build),
    }
    try {
      await compareCases(
        t,
        release,
        browserPages(),
        (pages, side) => servers[side].observe(pages),
        listed('browser pages'),
      )
    } finally {
      await Promise.all([servers.release.close(), servers.build.close()])
    }
  },
)

test(`--version and a bare start say what ${release} says`, options, (t) =>
  compareCases(
    t,
    release,
    [
      { name: '--version', args: ['--version'] },
      { name: 'no arguments', args: [] },
    ],
    // `--help` grows with every flag; crossVersion.test.ts compares its list.
    async ({ args, name }, side) => {
      const seen = (await said(entries[side], args)) as Record<string, string>
      return name === '--version'
        ? seen
        : { code: seen.code, last: seen.stderr.trim().split('\n').at(-1) }
    },
    listed('bare command line'),
  ),
)

// --- The comparison itself: one that can't fail looks like one that passes.

test('a difference fails, unless it is listed as it is', () => {
  const entry = { was: 1, now: 2, why: 'for the test' }
  assert.deepEqual(verdict('a', '1.0.0', 1, 1, undefined), {})
  assert.match(
    verdict('a', '1.0.0', 1, 2, undefined).problem!,
    /differs from 1\.0\.0, and is not an intended difference/,
  )
  assert.deepEqual(verdict('a', '1.0.0', 1, 2, entry), {})
  assert.match(
    verdict('a', '1.0.0', 1, 3, entry).problem!,
    /not as crossVersion\.intended\.ts says/,
  )
  assert.match(
    verdict('a', '1.0.0', 1, 1, entry).problem!,
    /now agree\. Remove it/,
  )
})

test('a difference is told by where it is', () => {
  assert.deepEqual(
    differing(
      { same: 1, log: ['a', 'b'], deep: { code: 0 }, gone: true },
      { same: 1, log: ['a', 'c'], deep: { code: 1 } },
    ),
    [
      '/log: - "b"',
      '/log: + "c"',
      '/deep/code: 0 -> 1',
      '/gone: true -> undefined',
    ],
  )
  // The same lines in another order.
  assert.deepEqual(differing(['a', 'b'], ['b', 'a']), [
    ': ["a","b"] -> ["b","a"]',
  ])
})

test('only a gateway that was down, or never answered, may change unlisted', () => {
  const up = { gateway: SERVING, answered: 'a' }
  const down = { gateway: 'exited (1)', answered: 'closed' }
  assert.equal(onlyFixes(down, up), true)
  assert.equal(onlyFixes(up, down), false)
  // Down on both, in another way.
  assert.equal(onlyFixes(down, { ...down, answered: 'a' }), false)
  assert.equal(onlyFixes(up, { ...up, answered: 'b' }), false)
  assert.equal(onlyFixes({ a: NO_ANSWER }, { a: 'an answer' }), true)
  assert.equal(onlyFixes({ a: 'an answer' }, { a: NO_ANSWER }), false)
  assert.equal(onlyFixes([1, NO_ANSWER], [1, 2]), true)
  assert.equal(onlyFixes([1, NO_ANSWER], [1]), false)
  assert.equal(onlyFixes({ a: 1 }, { a: 1, b: 2 }), false)
  assert.match(
    verdict('a', '1.0.0', down, up, undefined).fixed!,
    /failed on 1\.0\.0, works now/,
  )
})

test('an answer is read once it is whole', () => {
  const head = 'HTTP/1.1 200 OK\r\nDate: now\r\nX-Team: core\r\n'
  assert.equal(parsed('HTTP/1.1 200 OK\r\n', true), undefined)
  assert.equal(parsed(`${head}Content-Length: 4\r\n\r\nab`, false), undefined)
  assert.deepEqual(parsed(`${head}Content-Length: 4\r\n\r\nabcd`, false), {
    status: '200 OK',
    headers: { 'content-length': '<length>', 'x-team': 'core' },
    body: 'abcd',
  })
  const chunked = `${head}Transfer-Encoding: chunked\r\n\r\n2\r\nab\r\n2\r\ncd\r\n`
  assert.equal(parsed(chunked, false), undefined)
  assert.equal(
    (parsed(`${chunked}0\r\n\r\n`, false) as { body: string }).body,
    'abcd',
  )
  assert.equal((parsed(chunked, true) as { body: string }).body, 'abcd')
})
