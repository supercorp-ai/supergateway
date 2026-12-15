// A public https URL for a local port, for the live tests.
//
// With CLOUDFLARE_TUNNEL_TOKEN and PUBLIC_URL set: the repository's named
// Cloudflare tunnel, whose hostname is configured in Cloudflare to reach
// http://localhost:8000. Its name always resolves, and it isn't refused or
// throttled. One job at a time may use it (the workflow's concurrency group).
//
// Otherwise a quick tunnel (trycloudflare.com), as anyone can run without an
// account. Cloudflare sometimes refuses to create one (429) or takes minutes
// to publish its name, so it is retried, and waited for at Cloudflare's own
// resolver rather than the runner's, which remembers a name that wasn't there.
import { spawn, spawnSync } from 'node:child_process'
import { Resolver } from 'node:dns/promises'
import { setTimeout as delay } from 'node:timers/promises'

const NAMED_PORT = 8000

const published = async (host) => {
  const resolver = new Resolver({ timeout: 3000, tries: 1 })
  resolver.setServers(['1.1.1.1', '8.8.8.8'])
  try {
    return (await resolver.resolve4(host)).length > 0
  } catch {
    return false
  }
}

const named = async (port, children) => {
  if (port !== NAMED_PORT)
    throw new Error(`the named tunnel reaches port ${NAMED_PORT}, not ${port}`)
  const child = spawn(
    'cloudflared',
    [
      'tunnel',
      '--no-autoupdate',
      'run',
      '--token',
      process.env.CLOUDFLARE_TUNNEL_TOKEN,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  children.push(child)
  let seen = ''
  child.stderr.on('data', (chunk) => (seen += chunk))
  for (let i = 0; i < 60; i++) {
    if (/Registered tunnel connection/.test(seen))
      return process.env.PUBLIC_URL.replace(/\/$/, '')
    if (child.exitCode !== null) break
    await delay(1000)
  }
  throw new Error(`the named tunnel did not connect: ${seen.slice(-2000)}`)
}

const quick = async (port, children) => {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const child = spawn(
      'cloudflared',
      ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    children.push(child)
    let seen = ''
    child.stderr.on('data', (chunk) => (seen += chunk))
    let url
    for (let i = 0; i < 150 && !url; i++) {
      const offered = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(seen)?.[0]
      if (offered && (await published(new URL(offered).host))) url = offered
      else if (
        /status 429|failed to request quick Tunnel/i.test(seen) ||
        child.exitCode !== null
      )
        break
      else await delay(2000)
    }
    if (url) {
      // The runner's resolver may have cached the name's absence.
      spawnSync('sudo', ['-n', 'resolvectl', 'flush-caches'])
      return url
    }
    child.kill()
    console.log(
      `quick tunnel ${attempt} failed: ${/status \d+/.exec(seen)?.[0] ?? 'its name was never published'}`,
    )
    await delay(attempt * 20000)
  }
  throw new Error('no quick tunnel after 5 tries')
}

export const openTunnel = (port, children) =>
  process.env.CLOUDFLARE_TUNNEL_TOKEN && process.env.PUBLIC_URL
    ? named(port, children)
    : quick(port, children)

// Waits until `check` (given the public base URL) passes through the tunnel.
export const waitThrough = async (check, seconds = 180) => {
  for (let i = 0; i < seconds / 2; i++) {
    try {
      if (await check()) return true
    } catch {}
    if (i % 15 === 14) spawnSync('sudo', ['-n', 'resolvectl', 'flush-caches'])
    await delay(2000)
  }
  return false
}
