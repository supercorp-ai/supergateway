// A public https URL for a local port, for the live tests.
//
// Tried in order, keeping the first that serves the port end to end:
// - the repository's named Cloudflare tunnel, when CLOUDFLARE_TUNNEL_TOKEN and
//   PUBLIC_URL are set (its hostname is configured in Cloudflare to reach
//   http://localhost:8000; one job may use it at a time);
// - srv.us, over ssh with a key made for the run (no account);
// - localtunnel (loca.lt, no account). It shows browsers a reminder page,
//   but not API clients such as Google's and Anthropic's.
// Cloudflare's quick tunnels aren't used: they don't carry SSE, and from
// GitHub's runners they are often refused (429) or never get their name.
// Measured from GitHub's runners on 2026-12-15, srv.us and localtunnel served
// 3 of 3 tries each, with SSE streamed and two-minute streams kept open.
//
// Each is checked before use: the port serves a one-time token, which must
// come back through the public URL. Call this before listening on the port.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const ssh = (dir) => [
  '-i',
  join(dir, 'key'),
  '-o',
  'StrictHostKeyChecking=accept-new',
  '-o',
  `UserKnownHostsFile=${join(dir, 'known_hosts')}`,
  '-o',
  'ServerAliveInterval=30',
  '-o',
  'ExitOnForwardFailure=yes',
]

const providers = {
  cloudflare: {
    usable: () =>
      Boolean(process.env.CLOUDFLARE_TUNNEL_TOKEN && process.env.PUBLIC_URL),
    start: () =>
      spawn(
        'cloudflared',
        [
          'tunnel',
          '--no-autoupdate',
          'run',
          '--token',
          process.env.CLOUDFLARE_TUNNEL_TOKEN,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      ),
    url: (out) =>
      /Registered tunnel connection/.test(out)
        ? process.env.PUBLIC_URL.replace(/\/$/, '')
        : undefined,
  },
  'srv.us': {
    usable: () => true,
    start: (port) => {
      const dir = mkdtempSync(join(tmpdir(), 'tunnel-'))
      spawnSync('ssh-keygen', [
        '-q',
        '-t',
        'ed25519',
        '-N',
        '',
        '-f',
        join(dir, 'key'),
      ])
      return spawn(
        'ssh',
        [...ssh(dir), 'srv.us', '-R', `1:localhost:${port}`],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      )
    },
    url: (out) => /https:\/\/[a-z0-9.-]+\.srv\.us/.exec(out)?.[0],
  },
  localtunnel: {
    usable: () => true,
    start: (port) =>
      spawn('npx', ['-y', 'localtunnel@2', '--port', String(port)], {
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    url: (out) => /https:\/\/[a-z0-9.-]+\.loca\.lt/.exec(out)?.[0],
  },
}

// The port answers a one-time token while a tunnel is checked.
const probe = async (port) => {
  const token = randomBytes(16).toString('hex')
  const server = createServer((_, res) => res.end(token))
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(port, '127.0.0.1', resolve),
  )
  return { token, close: () => new Promise((resolve) => server.close(resolve)) }
}

const serves = async (url, token) => {
  for (let i = 0; i < 30; i++) {
    try {
      const answer = await fetch(`${url}/tunnel-probe`, {
        headers: { 'user-agent': 'supergateway-live-test' },
        signal: AbortSignal.timeout(10000),
      })
      if ((await answer.text()) === token) return true
    } catch {}
    // The runner's resolver may remember a name from before it existed.
    if (i % 5 === 4) spawnSync('sudo', ['-n', 'resolvectl', 'flush-caches'])
    await delay(2000)
  }
  return false
}

export const openTunnel = async (port, children) => {
  const { token, close } = await probe(port)
  try {
    for (const [name, provider] of Object.entries(providers)) {
      if (!provider.usable()) continue
      const child = provider.start(port)
      let out = ''
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => (out += chunk))
      let url
      for (let i = 0; i < 60 && !url && child.exitCode === null; i++) {
        url = provider.url(out.replace(/\x1b\[[0-9;]*m/g, ''))
        if (!url) await delay(1000)
      }
      if (url && (await serves(url, token))) {
        children.push(child)
        console.log(`tunnel: ${name} ${url}`)
        return url
      }
      child.kill()
      console.log(
        `tunnel: ${name} failed (${url ? `${url} did not serve the port` : 'no URL'}): ${out.slice(-300).replace(/\s+/g, ' ')}`,
      )
    }
    throw new Error('no tunnel served the port')
  } finally {
    await close()
  }
}

// Waits until `check` passes through the tunnel, as the test's server starts.
export const waitThrough = async (check, seconds = 120) => {
  for (let i = 0; i < seconds / 2; i++) {
    try {
      if (await check()) return true
    } catch {}
    await delay(2000)
  }
  return false
}
