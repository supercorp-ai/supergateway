import { before, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { requestTimeout, unusedPort } from './helpers/gateway-process.js'
import {
  ENABLED,
  TAG,
  VARIANTS,
  buildImages,
  docker,
} from './helpers/images.js'
import { comparable, compareCases } from './helpers/side-by-side.js'
import { intended } from './crossVersion.intended.js'

/**
 * The published images of the latest release beside the ones this checkout
 * builds: what an image holds, and what a container does in each way people
 * run one. An image's process 1, its user, what it can write and how it
 * stops are all things a deployment relies on, and none of them shows in a
 * test of the package.
 *
 * Runs with the image tests: RUN_DOCKER_TESTS=1, after `npm run pack:release`.
 */
const baselines: Record<string, { 'works with'?: boolean }> = JSON.parse(
  readFileSync('tests/crossVersion.baselines.json', 'utf8'),
)
const release = Object.keys(baselines)
  .filter((version) => !baselines[version]['works with'])
  .at(-1)!
const images = {
  // From GitHub's registry: Docker Hub limits how often anyone may pull.
  release: (variant: string) =>
    `ghcr.io/supercorp-ai/supergateway:${release}${variant === 'base' ? '' : `-${variant}`}`,
  build: (variant: string) => `${TAG}:${variant}`,
}
type Side = keyof typeof images
const options = { skip: !ENABLED, timeout: 900000 }

before(
  () => {
    if (!ENABLED) return
    buildImages()
    for (const variant of VARIANTS) docker(['pull', images.release(variant)])
  },
  { timeout: 1800000 },
)

const run = promisify(execFile)
/** `docker`, without holding up the other containers. */
const cli = async (...args: string[]) => {
  const { stdout, stderr } = await run('docker', args, {
    timeout: requestTimeout(60000),
  })
  return { stdout, stderr }
}

// --- What an image holds. ---

// Numbers a base image moves by itself (Node 24.x, npm) are cut to the part
// a server could depend on.
const CONTENTS = `
. /etc/os-release
echo "system: $ID $(echo $VERSION_ID | cut -d. -f1,2)"
echo "node: $(node -p 'process.versions.node.split(".")[0]')"
echo "npm: $(npm --version | cut -d. -f1)"
echo "python: $(python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || echo none)"
echo "uv: $(uv --version 2>/dev/null | cut -d' ' -f2 || echo none)"
echo "python uv picks: $(uv python find --offline 2>/dev/null || echo none)"
echo "deno: $(deno --version 2>/dev/null | head -1 | cut -d' ' -f2 || echo none)"
echo "user: $(id)"
echo "home: $HOME"
echo "directory: $(pwd)"
echo "umask: $(umask)"
echo "global packages: $(npm root -g)"
echo "sign-ins: $SUPERGATEWAY_OAUTH_DIR $(stat -c %U:%G:%a /var/lib/supergateway)"
echo "certificates: $(test -s /etc/ssl/certs/ca-certificates.crt && echo yes || echo no)"
`
const COMMANDS = 'for d in $(echo $PATH | tr : " "); do ls "$d"; done | sort -u'

const inside = async (image: string, script: string) =>
  (await cli('run', '--rm', '--entrypoint', 'sh', image, '-c', script)).stdout
    .trim()
    .split('\n')

async function contents(variant: string, side: Side) {
  const image = images[side](variant)
  const config = JSON.parse(
    (await cli('image', 'inspect', '--format', '{{json .Config}}', image))
      .stdout,
  )
  const has = new Set(await inside(image, COMMANDS))
  const before =
    side === 'release'
      ? has
      : new Set(await inside(images.release(variant), COMMANDS))
  return {
    ...Object.fromEntries(
      [
        'Entrypoint',
        'Cmd',
        'User',
        'WorkingDir',
        'ExposedPorts',
        'Volumes',
        'StopSignal',
        'Healthcheck',
      ].map((key) => [key, config[key] ?? null]),
    ),
    // Node's and Yarn's own numbers move with their base image.
    Env: config.Env.filter((each: string) => !/_VERSION=/.test(each)).sort(),
    contents: await inside(image, CONTENTS),
    // One more command breaks nobody; one less may.
    'commands gone': [...before].filter((name) => !has.has(name)),
  }
}

// --- What a container does. ---

interface Way {
  name: string
  /** Options for `docker run`. */
  docker?: string[]
  /** The whole command, when the image's entrypoint is not used. */
  command?: (gateway: string[]) => string[]
  server?: string
  stop?: 'SIGINT'
  sessions?: number
}

const SERVER = 'node tests/helpers/setup-peer.mjs /dev/null'
const quoted = (args: string[]) =>
  args.map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(' ')

const WAYS: Way[] = [
  { name: 'as documented' },
  { name: 'stopped with SIGINT, as Ctrl+C does', stop: 'SIGINT' },
  { name: 'with --init', docker: ['--init'] },
  { name: 'as the node user', docker: ['--user', 'node'] },
  {
    name: 'as a user the image does not have, as Kubernetes and OpenShift do',
    docker: ['--user', '12345:12345'],
  },
  {
    name: 'read-only and with no privileges',
    docker: [
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
    ],
  },
  {
    name: 'through a shell entrypoint',
    docker: ['--entrypoint', 'sh'],
    command: (gateway) => ['-c', `supergateway ${quoted(gateway)}`],
  },
  {
    name: 'through a shell entrypoint that waits',
    docker: ['--entrypoint', 'sh'],
    command: (gateway) => [
      '-c',
      `supergateway ${quoted(gateway)}; echo "ended with $?"`,
    ],
  },
  {
    name: 'through node and the installed file',
    docker: ['--entrypoint', 'node'],
    command: (gateway) => [
      '/usr/local/lib/node_modules/supergateway/dist/index.js',
      ...gateway,
    ],
  },
  {
    name: 'with a server that leaves a helper behind',
    server: `sleep 1 & exec ${SERVER}`,
    sessions: 3,
  },
  {
    name: 'with a server that is not there',
    server: 'no-such-server',
    sessions: 0,
  },
]

// Each process by what it is, whose child, and whether it has ended without
// anyone noticing: `ps` is not in every image.
const PROCESSES = `for each in /proc/[0-9]*; do
  read -r line < "$each/stat" 2>/dev/null || continue
  name=\${line#*(}; name=\${name%)*}; rest=\${line##*) }
  set -- $rest
  echo "\${each#/proc/} $2 $1 $name"
done`

const lines = ({ stdout, stderr }: { stdout: string; stderr: string }) => ({
  stdout: [...new Set(stdout.split('\n'))].sort(),
  stderr: [...new Set(stderr.split('\n'))].sort(),
})

async function container(
  way: Way,
  variant: string,
  side: Side,
  t: TestContext,
) {
  const port = await unusedPort()
  const gateway = [
    '--stdio',
    way.server ?? SERVER,
    '--healthEndpoint',
    '/healthz',
  ]
  const id = (
    await cli(
      'run',
      '-d',
      '-e',
      'GREETING=hello',
      '-v',
      `${process.cwd()}:/app:ro`,
      '-w',
      '/app',
      '-p',
      `127.0.0.1:${port}:8000`,
      ...(way.docker ?? []),
      images[side](variant),
      ...(way.command?.(gateway) ?? gateway),
    )
  ).stdout.trim()
  const remove = () => cli('rm', '-f', id).catch(() => {})
  t.after(remove)
  try {
    const logs = async () => {
      const { stdout, stderr } = await cli('logs', id)
      return { stdout, stderr }
    }
    const state = async () =>
      JSON.parse(
        (await cli('inspect', '--format', '{{json .State}}', id)).stdout,
      )
    const deadline = Date.now() + requestTimeout(30000)
    const ready = async () => {
      const { stdout, stderr } = await logs()
      return /Listening on port/.test(stdout + stderr)
    }
    while (!(await ready()) && (await state()).Running) {
      assert.ok(Date.now() < deadline, 'the container did not become ready')
      await delay(100)
    }
    const startup = await logs()
    const base = `http://127.0.0.1:${port}`
    const sessions: unknown[] = []
    for (let i = 0; i < (way.sessions ?? 1); i++) {
      const client = new Client({ name: 'image', version: '1' })
      const transport = new SSEClientTransport(new URL(`${base}/sse`))
      try {
        await client.connect(transport)
        const { content } = await client.callTool({
          name: 'echo',
          arguments: {},
        })
        sessions.push([client.getServerVersion(), content])
      } finally {
        // One that was refused tries again until it is closed, and the
        // process would never end.
        await transport.close()
      }
    }
    const health = await fetch(`${base}/healthz`).then(
      async (answer) => `${answer.status} ${await answer.text()}`,
      (error) => String(error.message),
    )
    // Past the helper's second, and its server's end.
    await delay(requestTimeout(way.server ? 2500 : 1000))
    const processes = (await cli('exec', id, 'sh', '-c', PROCESSES)).stdout
      .trim()
      .split('\n')
      .map((line) => {
        const [pid, parent, how, ...name] = line.split(' ')
        return { pid, parent, ended: how === 'Z', name: name.join(' ') }
      })
      // The one that lists them.
      .filter(({ parent, pid }) => parent !== '0' || pid === '1')
    const stopping = Date.now()
    if (way.stop) await cli('kill', '--signal', way.stop, id)
    // It has ten seconds, after which Docker kills it: 137.
    else await cli('stop', '--time', '10', id)
    while ((await state()).Running) {
      assert.ok(Date.now() - stopping < 20000, `${way.stop} did not stop it`)
      await delay(50)
    }
    const { ExitCode, OOMKilled } = await state()
    return comparable(
      {
        sessions,
        health,
        'process 1': processes.find(({ pid }) => pid === '1')?.name,
        'its children, once the clients are gone': processes
          .filter(({ parent, ended }) => parent === '1' && !ended)
          .map(({ name }) => name)
          .sort(),
        'ended and never collected': processes.filter(({ ended }) => ended)
          .length,
        startup,
        'exit code': ExitCode,
        'out of memory': OOMKilled,
        'stopped by itself': ExitCode !== 137,
        // As a set: one session's end and the next one's start come in
        // either order.
        logs: lines(await logs()),
      },
      { [String(port)]: '<port>' },
    )
  } finally {
    await remove()
  }
}

test(`images hold what those of ${release} do`, options, (t) =>
  compareCases(
    t,
    release,
    VARIANTS.map((variant) => ({ name: variant, variant })),
    ({ variant }, side) => contents(variant, side),
    intended[release]?.images,
  ),
)

test(`containers do what those of ${release} do`, options, (t) =>
  compareCases(
    t,
    release,
    VARIANTS.flatMap((variant) =>
      WAYS.map((way) => ({ name: `${variant}, ${way.name}`, way, variant })),
    ),
    ({ way, variant }, side) => container(way, variant, side, t),
    intended[release]?.containers,
  ),
)
