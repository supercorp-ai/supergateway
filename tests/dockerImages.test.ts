import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { request } from 'node:http'
import { WebSocket } from 'ws'
import { readFileSync } from 'node:fs'
import { unusedPort, requestTimeout } from './helpers/gateway-process.js'

// Opt-in: verify the packed tarball in every shipping container variant.
const ENABLED = process.env.RUN_DOCKER_TESTS === '1'
const PLATFORM =
  process.env.DOCKER_TEST_PLATFORM ??
  `linux/${process.arch === 'arm64' ? 'arm64' : 'amd64'}`
const TAG = `supergateway-test-${PLATFORM.replace('/', '-')}`
const manifest = () =>
  JSON.parse(readFileSync('.release/manifest.json', 'utf8'))

const docker = (args: string[], input?: string) =>
  execFileSync(
    'docker',
    args[0] === 'run'
      ? ['run', '--platform', PLATFORM, ...args.slice(1)]
      : args,
    {
      encoding: 'utf8',
      input,
      timeout: 600000,
      maxBuffer: 32 * 1024 * 1024,
    },
  )

// Each published image, and the base its Dockerfile is built on: Alpine
// (musl) by default, and the same three on Debian (glibc).
const BASES = { base: 'base', debian: 'debian' } as const
const DERIVED = {
  uvx: 'base',
  deno: 'base',
  'uvx-debian': 'debian',
  'deno-debian': 'debian',
} as const
const VARIANTS = [...Object.keys(BASES), ...Object.keys(DERIVED)]

const shell = (image: string, script: string) =>
  docker(['run', '--rm', '--entrypoint', 'sh', image, '-c', script])

before(
  () => {
    if (!ENABLED) return
    // Each base is a build context for its two variants, exactly as
    // docker-bake.hcl wires them, so an image built here is the image the
    // registry would get.
    for (const base of Object.keys(BASES))
      docker([
        'build',
        '--progress=plain',
        '--platform',
        PLATFORM,
        '--build-arg',
        `VERSION=${manifest().version}`,
        '--build-arg',
        `PACKAGE_SHA256=${manifest().sha256}`,
        '-f',
        `docker/${base}.Dockerfile`,
        '-t',
        `${TAG}:${base}`,
        '.',
      ])
    for (const [variant, base] of Object.entries(DERIVED))
      docker([
        'build',
        '--progress=plain',
        '--platform',
        PLATFORM,
        '-f',
        `docker/${variant}.Dockerfile`,
        '--build-context',
        `base=docker-image://${TAG}:${base}`,
        '-t',
        `${TAG}:${variant}`,
        '.',
      ])
  },
  { timeout: 1800000 },
)

for (const variant of VARIANTS)
  test(
    `docker: ${variant} runs the exact packed package as its entrypoint`,
    { skip: !ENABLED, timeout: 120000 },
    () => {
      const help = docker(['run', '--rm', `${TAG}:${variant}`])
      assert.match(
        shell(`${TAG}:${variant}`, 'node --version').trim(),
        /^v24\./,
      )
      assert.equal(
        docker(['run', '--rm', `${TAG}:${variant}`, '--version']).trim(),
        manifest().version,
      )
      assert.equal(
        docker([
          'run',
          '--rm',
          '--user',
          'node',
          `${TAG}:${variant}`,
          '--version',
        ]).trim(),
        manifest().version,
      )
      assert.equal(
        shell(
          `${TAG}:${variant}`,
          'test ! -d /usr/local/lib/node_modules/supergateway/node_modules/typescript && test ! -d /usr/local/lib/node_modules/supergateway/node_modules/prev-modelcontextprotocol-sdk && echo production-only',
        ).trim(),
        'production-only',
      )
      assert.match(help, /--stdio/)
      assert.match(help, /--outputTransport/)
    },
  )

for (const variant of VARIANTS)
  test(
    `docker: ${variant} serves a real MCP session`,
    { skip: !ENABLED, timeout: 180000 },
    async (t) => {
      const port = await unusedPort()
      // The repository is mounted only so the container has a peer to spawn; the
      // gateway under test is the globally installed one baked into the image.
      const id = docker([
        'run',
        '-d',
        '-v',
        `${process.cwd()}:/app:ro`,
        '-w',
        '/app',
        '-p',
        `127.0.0.1:${port}:8000`,
        `${TAG}:${variant}`,
        '--stdio',
        'node tests/helpers/mock-mcp-server.js stdio',
        '--port',
        '8000',
        '--outputTransport',
        'streamableHttp',
        '--stateful',
      ]).trim()
      t.after(() => {
        spawnSync('docker', ['rm', '-f', id], { stdio: 'ignore' })
      })

      const url = `http://127.0.0.1:${port}/mcp`
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      }
      const call = (body: unknown) =>
        fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(requestTimeout(10000)),
        })

      const deadline = Date.now() + 60000
      let initialized
      for (;;) {
        try {
          initialized = await call({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'docker', version: '1.0.0' },
            },
          })
          if (initialized.ok) break
        } catch {
          // The published port is open before the gateway inside binds to it.
        }
        if (Date.now() > deadline)
          assert.fail(`container never served:\n${docker(['logs', id])}`)
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      const session = initialized.headers.get('mcp-session-id')
      assert.ok(session, 'the image did not issue a session id')
      await initialized.text()
      headers['mcp-session-id'] = session

      const notified = await call({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      })
      assert.equal(notified.status, 202)
      await notified.text()
      const listed = await call({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      })
      const body = await listed.text()
      assert.equal(listed.status, 200, body.slice(0, 300))
      assert.match(
        body,
        /"add"/,
        `tools/list from the image: ${body.slice(0, 300)}`,
      )
      const result = await call({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'add', arguments: { a: 17, b: 25 } },
      })
      assert.equal(result.status, 200)
      assert.match(await result.text(), /42/)
      const removed = await fetch(url, {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(requestTimeout(10000)),
      })
      assert.equal(removed.status, 200)
      await removed.text()
    },
  )

for (const base of Object.keys(BASES))
  test(
    `docker: ${base} runs a locally installed command through npx`,
    { skip: !ENABLED, timeout: 120000 },
    () => {
      const image = `${TAG}:${base}`
      assert.match(shell(image, 'npx --version').trim(), /^11\./)
      assert.equal(
        shell(image, 'npx --offline -y supergateway --version').trim(),
        manifest().version,
      )
    },
  )

for (const uvx of ['uvx', 'uvx-debian'])
  test(
    `docker: the ${uvx} image executes uv, uvx and Python`,
    { skip: !ENABLED, timeout: 120000 },
    () => {
      assert.match(shell(`${TAG}:${uvx}`, 'uv --version'), /uv 0\.12\.15/)
      assert.match(shell(`${TAG}:${uvx}`, 'uvx --version'), /uvx 0\.12\.15/)
      assert.equal(
        shell(
          `${TAG}:${uvx}`,
          `uv run --offline --no-project --no-managed-python python3 -c 'print(17 + 25)'`,
        ).trim(),
        '42',
      )
    },
  )

for (const deno of ['deno', 'deno-debian'])
  test(
    `GW-024: docker ${deno} executes JavaScript`,
    { skip: !ENABLED, timeout: 120000 },
    () => {
      assert.match(shell(`${TAG}:${deno}`, 'deno --version'), /deno 2\.9\.6/)
      assert.equal(
        shell(`${TAG}:${deno}`, "deno eval 'console.log(17 + 25)'").trim(),
        '42',
      )
    },
  )

// OAuth sign-ins: one directory in every image, which root and the `node`
// user can both make the token directory in, so one volume mounted there
// serves either.
for (const variant of VARIANTS)
  test(
    `docker: ${variant} keeps OAuth sign-ins under /var/lib/supergateway`,
    { skip: !ENABLED, timeout: 120000 },
    () => {
      const image = `${TAG}:${variant}`
      assert.equal(
        shell(
          image,
          'echo "$SUPERGATEWAY_OAUTH_DIR"; stat -c %U:%a /var/lib/supergateway',
        ),
        '/var/lib/supergateway/oauth\nnode:700\n',
      )
      assert.equal(
        shell(image, 'mkdir "$SUPERGATEWAY_OAUTH_DIR" && echo ok'),
        'ok\n',
      )
      assert.equal(
        docker([
          'run',
          '--rm',
          '--user',
          'node',
          '--entrypoint',
          'sh',
          image,
          '-c',
          'mkdir "$SUPERGATEWAY_OAUTH_DIR" && echo ok',
        ]),
        'ok\n',
      )
    },
  )

// What #413 asked for: Python in the Debian images runs on glibc, so uv and
// pip pick manylinux wheels; the Alpine images stay on musl, as before.
for (const [variant, glibc] of [
  ['base', false],
  ['uvx', false],
  ['deno', false],
  ['debian', true],
  ['uvx-debian', true],
  ['deno-debian', true],
] as const)
  test(
    `docker: ${variant} is built on ${glibc ? 'glibc' : 'musl'}`,
    { skip: !ENABLED, timeout: 120000 },
    () => {
      const ldd = shell(`${TAG}:${variant}`, 'ldd --version 2>&1 || true')
      assert.match(ldd, glibc ? /GLIBC|GNU libc/ : /musl/)
      if (variant.startsWith('uvx'))
        assert.equal(
          shell(
            `${TAG}:${variant}`,
            `python3 -c 'import platform; print(platform.libc_ver()[0] or "musl")'`,
          ).trim(),
          glibc ? 'glibc' : 'musl',
        )
    },
  )

for (const variant of VARIANTS) {
  test(
    `docker: ${variant} relays modern SDK discovery and tool calls`,
    { skip: !ENABLED, timeout: 120000 },
    async (t) => {
      const port = await unusedPort()
      const id = docker([
        'run',
        '-d',
        '-v',
        `${process.cwd()}:/app:ro`,
        '-w',
        '/app',
        '-p',
        `127.0.0.1:${port}:8000`,
        `${TAG}:${variant}`,
        '--stdio',
        'node tests/helpers/modern-sdk-peer.mjs',
        '--outputTransport',
        'streamableHttp',
      ]).trim()
      t.after(() => {
        spawnSync('docker', ['rm', '-f', id], { stdio: 'ignore' })
      })
      const url = `http://127.0.0.1:${port}/mcp`
      const deadline = Date.now() + 30000
      while (!docker(['logs', id]).includes('Listening on port')) {
        assert.ok(Date.now() < deadline, 'container did not become ready')
        await new Promise((ok) => setTimeout(ok, 100))
      }
      let sequence = 0
      for (const method of ['server/discover', 'tools/list', 'tools/call']) {
        const response = await fetch(url, {
          method: 'POST',
          signal: AbortSignal.timeout(requestTimeout(10000)),
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': method,
            ...(method === 'tools/call' ? { 'mcp-name': 'probe' } : {}),
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: ++sequence,
            method,
            params: {
              ...(method === 'tools/call'
                ? { name: 'probe', arguments: {} }
                : {}),
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientInfo': {
                  name: 'container-client',
                  version: '1',
                },
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
        })
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('mcp-session-id'), null)
        const reply = await response.json()
        assert.equal(reply.id, sequence)
        if (method === 'server/discover')
          assert.ok(reply.result.supportedVersions.includes('2026-07-28'))
        if (method === 'tools/list')
          assert.equal(reply.result.tools[0].name, 'probe')
        if (method === 'tools/call')
          assert.deepEqual(reply.result.content, [
            { type: 'text', text: 'official SDK stdio result' },
          ])
      }
    },
  )
}

// Switching an Alpine image for its Debian counterpart keeps what servers
// rely on: a system trust store, and the deno image's Deno settings.
for (const variant of VARIANTS)
  test(
    `docker: ${variant} has the system CA store`,
    { skip: !ENABLED, timeout: 120000 },
    () => {
      assert.equal(
        shell(
          `${TAG}:${variant}`,
          'test -s /etc/ssl/certs/ca-certificates.crt && echo trusted',
        ).trim(),
        'trusted',
      )
    },
  )

test(
  'docker: deno-debian has the Deno settings and cache directory of deno',
  { skip: !ENABLED, timeout: 120000 },
  () => {
    const deno = (image: string) =>
      (
        JSON.parse(
          docker([
            'image',
            'inspect',
            '--format',
            '{{json .Config.Env}}',
            image,
          ]),
        ) as string[]
      )
        .filter((entry) => entry.startsWith('DENO_'))
        .sort()
    assert.equal(deno(`${TAG}:deno`).length, 4)
    assert.deepEqual(deno(`${TAG}:deno-debian`), deno(`${TAG}:deno`))
    const owner = 'stat -c %u:%g /deno-dir'
    assert.equal(
      shell(`${TAG}:deno-debian`, owner),
      shell(`${TAG}:deno`, owner),
    )
    assert.equal(
      docker([
        'run',
        '--rm',
        '--user',
        'node',
        '--entrypoint',
        'sh',
        `${TAG}:deno-debian`,
        '-c',
        'deno eval \'console.log(Deno.env.get("DENO_DIR"))\' && test -w /deno-dir && echo writable',
      ]).trim(),
      '/deno-dir/\nwritable',
    )
  },
)

for (const mismatch of ['version', 'digest']) {
  test(
    `docker refuses a candidate with the wrong ${mismatch}`,
    { skip: !ENABLED, timeout: 120000 },
    () => {
      const result = spawnSync(
        'docker',
        [
          'build',
          '--platform',
          PLATFORM,
          '-f',
          'docker/base.Dockerfile',
          '--build-arg',
          `VERSION=${mismatch === 'version' ? '0.0.0-wrong' : manifest().version}`,
          '--build-arg',
          `PACKAGE_SHA256=${mismatch === 'digest' ? '0'.repeat(64) : manifest().sha256}`,
          '.',
        ],
        { encoding: 'utf8', timeout: 110000 },
      )
      assert.notEqual(result.status, 0)
      assert.match(
        result.stderr + result.stdout,
        /did not complete successfully|exit code: 1/,
      )
    },
  )
}

// A browser reaching a container through a published port (`-p`), as with
// docker run, Compose, or a proxy container in front. Inside the container
// the connection arrives on its own network address from Docker's gateway:
// neither loopback nor one of its own addresses. So none of the browser
// checks refuses it, even the shapes refused on a bare machine. The
// container's port is not published on the machine itself, so a page there
// can't reach it under its own port.
const browserShapes = (port: number): Record<string, string>[] => [
  { host: `evil.test:${port}`, 'sec-fetch-site': 'same-origin' },
  { host: 'evil.test:8000', 'sec-fetch-site': 'same-origin' },
  { host: 'evil.test:8000', origin: 'null' },
  { host: 'app.example.com', origin: 'https://app.example.com' },
  { host: 'mymac.local:8000', origin: 'null' },
  { host: `localhost:${port}`, origin: 'http://localhost:6274' },
]

const status = (
  port: number,
  path: string,
  method: string,
  headers: Record<string, string>,
) =>
  new Promise<number>((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
        timeout: requestTimeout(10000),
      },
      (res) => {
        res.destroy()
        resolve(res.statusCode!)
      },
    )
    req.on('timeout', () => req.destroy(Error('no answer')))
    req.on('error', reject)
    req.end(
      method === 'POST'
        ? JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'docker', version: '1.0.0' },
            },
          })
        : undefined,
    )
  })

const upgraded = (port: number, headers: Record<string, string>) =>
  new Promise<number>((resolve, reject) => {
    const { origin, ...rest } = headers
    const socket = new WebSocket(`ws://127.0.0.1:${port}/message`, {
      ...(origin ? { origin } : {}),
      headers: rest,
    })
    socket.once('open', () => {
      socket.close()
      resolve(101)
    })
    socket.once('unexpected-response', (_req, res) => {
      res.resume()
      resolve(res.statusCode!)
    })
    socket.once('error', reject)
  })

for (const [output, path, method] of [
  ['sse', '/sse', 'GET'],
  ['streamableHttp', '/mcp', 'POST'],
  ['ws', '/message', 'GET'],
] as const)
  test(
    `docker: browsers reach a ${output} gateway through a published port`,
    { skip: !ENABLED, timeout: 180000 },
    async (t) => {
      const port = await unusedPort()
      const id = docker([
        'run',
        '-d',
        '-v',
        `${process.cwd()}:/app:ro`,
        '-w',
        '/app',
        '-p',
        `127.0.0.1:${port}:8000`,
        `${TAG}:base`,
        '--stdio',
        'node tests/helpers/mock-mcp-server.js stdio',
        '--port',
        '8000',
        '--outputTransport',
        output,
        '--healthEndpoint',
        '/healthz',
      ]).trim()
      t.after(() => {
        spawnSync('docker', ['rm', '-f', id], { stdio: 'ignore' })
      })
      const deadline = Date.now() + 60000
      for (;;) {
        // The published port is open before the gateway inside binds to it.
        const up = await status(port, '/healthz', 'GET', {}).catch(() => 0)
        if (up === 200) break
        if (Date.now() > deadline)
          assert.fail(`container never served:\n${docker(['logs', id])}`)
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
      const got = []
      for (const headers of browserShapes(port))
        got.push(
          output === 'ws'
            ? await upgraded(port, headers)
            : await status(port, path, method, headers),
        )
      if (output === 'ws')
        got.push(
          await upgraded(port, {
            origin: 'https://app.example.com',
            host: `127.0.0.1:${port}`,
          }),
        )
      const served = output === 'ws' ? 101 : 200
      assert.deepEqual(
        got,
        got.map(() => served),
        docker(['logs', id]),
      )
    },
  )
