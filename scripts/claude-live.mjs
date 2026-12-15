// The real Claude against a gateway with `jwt`: Anthropic's servers connect
// to it through the Messages API MCP connector, over a public https tunnel,
// with a token the gateway checks, and call a tool. Then once with a token
// for another resource, which must get nowhere.
//
// The connector takes a ready token: scripts/claude-code-oauth.mjs has
// Claude Code sign in by itself, and tests/claudeConnectorFlow.test.ts
// replays claude.ai's documented sign-in, offline.
//
// Needs: ANTHROPIC_API_KEY, `cloudflared` on PATH, @anthropic-ai/sdk
// installed, a built dist/ (or SUPERGATEWAY_BIN). Run with tsx, from the
// repository root (it imports the test helpers):
//   npx tsx scripts/claude-live.mjs
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import Anthropic from '@anthropic-ai/sdk'
import { startOAuthServer } from '../tests/helpers/oauth-server.ts'

const MODEL = process.env.CLAUDE_MODEL ?? 'claude-opus-5-5'
const PORT = 8000
const bin = process.env.SUPERGATEWAY_BIN ?? 'dist/index.js'
const children = []
const failures = []
const check = (what, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`)
  if (!ok) {
    console.log(JSON.stringify(detail, null, 2))
    failures.push(what)
  }
}
const finish = async (as) => {
  for (const child of children) child.kill()
  await as?.close()
  console.log(
    failures.length
      ? `\n${failures.length} FAILED: ${failures.join('; ')}`
      : '\nALL PASSED',
  )
  process.exit(failures.length ? 1 : 0)
}

// A public https URL for the gateway's port.
const tunnel = () =>
  new Promise((resolve, reject) => {
    const child = spawn(
      'cloudflared',
      ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${PORT}`],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    )
    children.push(child)
    let seen = ''
    child.stderr.on('data', (chunk) => {
      seen += chunk
      const url = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(seen)?.[0]
      if (url) resolve(url)
    })
    child.on('exit', (code) =>
      reject(new Error(`cloudflared exited ${code}: ${seen}`)),
    )
    setTimeout(() => reject(new Error(`no tunnel URL in 60 s: ${seen}`)), 60000)
  })

const as = await startOAuthServer({ jwt: {} })
const base = await tunnel()
const connector = `${base}/mcp`
console.log('connector:', connector)

const lines = []
const gateway = spawn(
  process.execPath,
  [
    bin,
    '--stdio',
    `${process.execPath} tests/helpers/mock-mcp-server.js stdio`,
    '--outputTransport',
    'streamableHttp',
    '--host',
    '127.0.0.1',
    '--port',
    String(PORT),
    '--baseUrl',
    base,
    '--jwtIssuer',
    as.issuer,
    '--logLevel',
    'debug',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'] },
)
children.push(gateway)
for (const stream of [gateway.stdout, gateway.stderr])
  stream.on('data', (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      lines.push(line)
      console.log(`  [gateway] ${line}`)
    }
  })

// The tunnel answers once its DNS name resolves and the gateway is up.
let ready = false
for (let i = 0; i < 60 && !ready; i++) {
  try {
    const probe = await fetch(
      `${base}/.well-known/oauth-protected-resource/mcp`,
    )
    ready = probe.ok && (await probe.json()).resource === connector
  } catch {}
  if (!ready) await delay(2000)
}
check('the gateway is reachable through the tunnel', ready, lines.slice(-20))
if (!ready) await finish(as)

const client = new Anthropic()
const ask = async (token) => {
  try {
    return await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ['mcp-client-2025-11-20', 'server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      mcp_servers: [
        {
          type: 'url',
          url: connector,
          name: 'gateway',
          authorization_token: token,
        },
      ],
      tools: [{ type: 'mcp_toolset', mcp_server_name: 'gateway' }],
      messages: [
        {
          role: 'user',
          content:
            'Use the add tool to add 2 and 3, then reply with the number only.',
        },
      ],
    })
  } catch (error) {
    return { error }
  }
}
const blocks = (response, type) =>
  (response.content ?? []).filter((b) => b.type === type)
const resultText = (block) =>
  (Array.isArray(block.content) ? block.content : [])
    .map((part) => part.text ?? '')
    .join('')

// Signed in: Claude calls the tool through the gateway.
const token = await as.mint({ aud: connector, scope: 'read' })
const signedIn = await ask(token)
if (signedIn.error) check('the request succeeds', false, String(signedIn.error))
else {
  console.log('stop_reason:', signedIn.stop_reason)
  const uses = blocks(signedIn, 'mcp_tool_use')
  const results = blocks(signedIn, 'mcp_tool_result')
  check(
    'Claude called add on the gateway',
    uses.some((b) => b.name === 'add'),
    signedIn.content,
  )
  check(
    'the tool result is 5',
    results.some(
      (b) => !b.is_error && resultText(b).includes('The sum of 2 and 3 is 5'),
    ),
    results,
  )
  const said = blocks(signedIn, 'text')
    .map((b) => b.text)
    .join('')
  check('Claude answered 5', /\b5\b/.test(said), said)
}
const seen = lines.join('\n')
for (const method of ['initialize', 'tools/list', 'tools/call'])
  check(`the gateway saw ${method}`, seen.includes(method), lines.slice(-40))

// A token for another resource: the gateway turns it away.
const before = lines.length
const elsewhere = await as.mint({
  aud: 'https://elsewhere.example/mcp',
  scope: 'read',
})
const refused = await ask(elsewhere)
const added =
  !refused.error &&
  blocks(refused, 'mcp_tool_result').some(
    (b) => !b.is_error && resultText(b).includes('The sum of 2 and 3 is 5'),
  )
check(
  'a token for another resource gets no tool call through',
  !added,
  refused.error ? String(refused.error) : refused.content,
)
check(
  'the gateway refused the token',
  lines
    .slice(before)
    .some((line) =>
      /Rejected a request without a valid access token.*not for this server/.test(
        line,
      ),
    ),
  lines.slice(before),
)
check(
  'the gateway ran no tool for it',
  !lines.slice(before).some((line) => line.includes('tools/call')),
  lines.slice(before),
)

await finish(as)
