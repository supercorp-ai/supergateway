// Claude Code signs in to a gateway with `jwt` by itself, the way a person
// would at a shell (`claude mcp login`): discovery from the gateway's
// metadata, registration, PKCE, the token. Then it uses a tool. Then, its
// token expired, it refreshes it and uses the tool again. The authorization server approves
// at once, so opening the sign-in link is a fetch here.
//
// Needs: ANTHROPIC_API_KEY, `claude` and `script` (util-linux) on PATH, a
// built dist/ (or SUPERGATEWAY_BIN). Run with tsx from the repository root:
//   npx tsx scripts/claude-code-oauth.mjs
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { startOAuthServer } from '../tests/helpers/oauth-server.ts'

const MODEL = process.env.CLAUDE_MODEL ?? 'claude-opus-5-5'
const PORT = 8000
const CALLBACK_PORT = 8765
const bin = process.env.SUPERGATEWAY_BIN ?? 'dist/index.js'
const connector = `http://localhost:${PORT}/mcp`
const failures = []
const children = []
const check = (what, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`)
  if (!ok) {
    console.log(
      typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2),
    )
    failures.push(what)
  }
}
const finish = async (as) => {
  for (const child of children) child.kill()
  console.log('\nThe authorization server saw:')
  for (const r of as.requests)
    console.log(
      `  ${r.method} ${r.path}${r.query ? `?${r.query}` : ''} ${r.body.slice(0, 300)}`,
    )
  await as.close()
  console.log(
    failures.length
      ? `\n${failures.length} FAILED: ${failures.join('; ')}`
      : '\nALL PASSED',
  )
  process.exit(failures.length ? 1 : 0)
}

// Short-lived tokens, checked with no clock skew: the second call needs a
// refreshed one.
const LIFETIME = 60
const as = await startOAuthServer({
  jwt: {},
  expiresIn: LIFETIME,
  scopes: ['read', 'offline_access'],
})
const config = `${process.env.RUNNER_TEMP ?? tmpdir()}/claude-code-gateway.json`
writeFileSync(
  config,
  JSON.stringify({
    port: PORT,
    baseUrl: `http://localhost:${PORT}`,
    outputTransport: 'streamableHttp',
    mcpServers: {
      files: {
        command: process.execPath,
        args: ['tests/helpers/mock-mcp-server.js', 'stdio'],
        path: '/',
        jwt: { issuer: as.issuer, clockSkew: 0 },
      },
    },
  }),
)
const lines = []
const gateway = spawn(process.execPath, [bin, '--config', config], {
  stdio: ['ignore', 'pipe', 'pipe'],
})
children.push(gateway)
for (const stream of [gateway.stdout, gateway.stderr])
  stream.on('data', (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      lines.push(line)
      console.log(`  [gateway] ${line}`)
    }
  })
await delay(3000)

// Not spawnSync: the authorization server runs in this process, and must
// answer the gateway while Claude Code runs.
const claude = (args) =>
  new Promise((resolve) => {
    const child = spawn('claude', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => (stdout += c))
    child.stderr.on('data', (c) => (stderr += c))
    const timer = setTimeout(() => child.kill(), 240000)
    child.on('exit', () => {
      clearTimeout(timer)
      console.log(`$ claude ${args.join(' ')}\n${stdout.slice(-4000)}${stderr}`)
      resolve({ stdout, stderr })
    })
  })
await claude([
  'mcp',
  'add-json',
  '-s',
  'user',
  'gw',
  JSON.stringify({
    type: 'http',
    url: connector,
    oauth: { callbackPort: CALLBACK_PORT },
  }),
])

// Sign in, under a pseudo-terminal (`script`), as at a shell.
const login = spawn(
  'script',
  ['-qfec', 'claude mcp login gw --no-browser', '/dev/null'],
  { stdio: ['pipe', 'pipe', 'pipe'] },
)
children.push(login)
let out = ''
let opened = false
const exited = new Promise((resolve) => login.on('exit', resolve))
const onData = async (chunk) => {
  out += String(chunk)
  const text = out
    .replace(/\x1b\][^\x07]*\x07/g, ' ')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
  const url = /(https?:\/\/\S+\/authorize\?\S+)/.exec(text)?.[1]
  if (!url || opened) return
  opened = true
  // The browser: the server approves at once and sends it to Claude Code's
  // callback; if nothing listens there, paste the URL as --no-browser asks.
  const location = (await fetch(url, { redirect: 'manual' })).headers.get(
    'location',
  )
  let delivered = false
  try {
    delivered = (await fetch(location)).ok
  } catch {}
  if (!delivered) login.stdin.write(`${location}\r`)
}
login.stdout.on('data', onData)
login.stderr.on('data', onData)
const code = await Promise.race([exited, delay(120000).then(() => 'timeout')])
const issuedAt = Date.now()
check(
  'claude mcp login signs in',
  code === 0 && /Authenticated/.test(out),
  out.slice(-2000),
)
if (code !== 0) await finish(as)

const authorize = new URLSearchParams(
  as.requests.find((r) => r.path.endsWith('/authorize'))?.query ?? '',
)
const tokenRequest = new URLSearchParams(
  as.requests.find((r) => r.path.endsWith('/token'))?.body ?? '',
)
check(
  'it found the issuer through the gateway and registered',
  as.requests.some((r) => r.path.endsWith('/register')),
  as.requests.map((r) => r.path),
)
check(
  'PKCE S256',
  authorize.get('code_challenge_method') === 'S256' &&
    !!authorize.get('code_challenge'),
  authorize.toString(),
)
check(
  'resource is the gateway URL, in the authorization and token requests',
  authorize.get('resource') === connector &&
    tokenRequest.get('resource') === connector,
  [authorize.get('resource'), tokenRequest.get('resource')],
)

// Claude Code uses the tool; its event stream shows the call and the result.
const ask = async () => {
  const r = await claude([
    '-p',
    'Use the add tool on the gw server to add 2 and 3. Reply with the number only.',
    '--model',
    MODEL,
    '--allowedTools',
    'mcp__gw__add',
    '--output-format',
    'stream-json',
    '--verbose',
  ])
  const events = (r.stdout ?? '')
    .split('\n')
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)]
      } catch {
        return []
      }
    })
  const blocks = events.flatMap((e) =>
    Array.isArray(e.message?.content) ? e.message.content : [],
  )
  const called = blocks.some(
    (b) => b.type === 'tool_use' && b.name === 'mcp__gw__add',
  )
  const answered = blocks.some(
    (b) =>
      b.type === 'tool_result' &&
      !b.is_error &&
      JSON.stringify(b.content).includes('The sum of 2 and 3 is 5'),
  )
  const result = events.find((e) => e.type === 'result')?.result ?? ''
  return { called, answered, result }
}
const first = await ask()
check('Claude Code called add through the gateway', first.called, first)
check('the gateway answered: The sum of 2 and 3 is 5', first.answered, first)
check('Claude Code replied 5', /^\s*5\s*$/.test(first.result), first.result)

// The token expires; Claude Code refreshes it and carries on.
await delay(Math.max(0, issuedAt + (LIFETIME + 10) * 1000 - Date.now()))
const refreshes = as.grants.refresh_token ?? 0
const second = await ask()
check(
  'Claude Code refreshed its expired token',
  (as.grants.refresh_token ?? 0) > refreshes,
  as.grants,
)
check(
  'and called add again: The sum of 2 and 3 is 5',
  second.called && second.answered,
  second,
)
await finish(as)
