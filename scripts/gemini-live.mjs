// The real Gemini against a gateway: Google's servers connect to it through
// the Gemini API's remote MCP tool (Interactions API, `mcp_server`), over a
// public https tunnel, with the gateway's API key, and call a tool. Then once
// with a wrong key, which must get nowhere.
//
// The checks rest on what Google's client did at the gateway (each request is
// logged on its way in), not on the model's wording. The free tier is busy
// and rate limited, so busy, limited and timed-out answers are retried, with
// the wait Google asks for.
//
// Needs: GEMINI_API_KEY, a built dist/ (or
// SUPERGATEWAY_BIN); the tunnel is scripts/lib/tunnel.mjs (no account needed). Run from the repository root:
//   node scripts/gemini-live.mjs
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer, request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { openTunnel, waitThrough } from './lib/tunnel.mjs'

const MODELS = process.env.GEMINI_MODEL
  ? [process.env.GEMINI_MODEL]
  : ['gemini-3.5-flash', 'gemini-flash-latest', 'gemini-3-flash-preview']
const PORT = 8000
const bin = process.env.SUPERGATEWAY_BIN ?? 'dist/index.js'
const KEY = randomBytes(24).toString('hex')
const children = []
const failures = []
const check = (what, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`)
  if (!ok) {
    console.log(
      typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2),
    )
    failures.push(what)
  }
}
const finish = () => {
  for (const child of children) child.kill()
  console.log(
    failures.length
      ? `\n${failures.length} FAILED: ${failures.join('; ')}`
      : '\nALL PASSED',
  )
  process.exit(failures.length ? 1 : 0)
}

// The public URL first: the tunnel is checked on the free port.
const base = await openTunnel(PORT, children)

// The gateway, behind a logger that records each request from outside.
const lines = []
const gateway = spawn(
  process.execPath,
  [
    bin,
    '--stdio',
    `${process.execPath} tests/helpers/mock-mcp-server.js stdio`,
    '--outputTransport',
    'streamableHttp',
    '--stateful',
    '--host',
    '127.0.0.1',
    '--port',
    String(PORT + 1),
    '--apiKey',
    KEY,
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

const seen = []
const logger = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    let method = req.method === 'POST' ? 'response' : req.method
    try {
      method = JSON.parse(body).method ?? method
    } catch {}
    const keyed = req.headers.authorization === `Bearer ${KEY}`
    const upstream = request(
      {
        host: '127.0.0.1',
        port: PORT + 1,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (answer) => {
        const entry = {
          method,
          keyed,
          status: answer.statusCode,
          agent: req.headers['user-agent'] ?? '',
        }
        seen.push(entry)
        console.log(
          `  [in] ${method} key=${keyed ? 'right' : 'wrong/none'} -> ${answer.statusCode} (${entry.agent})`,
        )
        res.writeHead(answer.statusCode, answer.headers)
        answer.pipe(res)
      },
    )
    upstream.on('error', (error) => {
      res.writeHead(502)
      res.end(String(error))
    })
    upstream.end(body)
  })
})
logger.listen(PORT, '127.0.0.1')

const url = `${base}/mcp`
console.log('MCP URL:', url)
const reachable = await waitThrough(async () => {
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${KEY}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'reachability', version: '1' },
      },
    }),
  })
  return r.status === 200
})
check(
  'the gateway is reachable through the tunnel',
  reachable,
  lines.slice(-20),
)
if (!reachable) finish()
seen.length = 0

// One question, retried while the free tier is busy, limited or times out.
let lastCall = 0
let quotaGone = false
const ask = async (key) => {
  let status, text
  // The free tier allows about 20 requests a day: a run needs 2, and retries
  // are capped so a busy day can't use up the rest.
  for (let attempt = 0; attempt < 4; attempt++) {
    const model = MODELS[attempt % MODELS.length]
    await delay(Math.max(0, lastCall + 13000 - Date.now())) // 5 requests a minute
    lastCall = Date.now()
    const r = await fetch(
      'https://generativelanguage.googleapis.com/v1beta/interactions',
      {
        method: 'POST',
        headers: {
          'x-goog-api-key': process.env.GEMINI_API_KEY,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model,
          input:
            'Use the add tool of the gateway server to add 2 and 3, then reply with the number only.',
          tools: [
            {
              type: 'mcp_server',
              name: 'gateway',
              url,
              headers: { Authorization: `Bearer ${key}` },
            },
          ],
        }),
      },
    )
    status = r.status
    text = await r.text()
    console.log(
      `  [gemini] ${model} try ${attempt + 1}: HTTP ${status} ${text.slice(0, 300)}`,
    )
    if (status === 200 || key !== KEY) break
    if (status === 400 || status === 401 || status === 403) break
    if (status === 429 && /per day/i.test(text)) {
      quotaGone = true
      break
    }
    const asked = Number(/retry in (\d+(?:\.\d+)?)s/i.exec(text)?.[1])
    await delay(asked ? asked * 1000 + 2000 : 15000)
  }
  return { status, text }
}

const answer = await ask(KEY)
const google = seen.filter((e) => e.keyed)
const step = (method, ok = (s) => s < 300) =>
  google.some((e) => e.method === method && ok(e.status))
if (quotaGone)
  check(
    "Gemini's free daily quota isn't used up (it resets daily; rerun then)",
    false,
    answer.text.slice(0, 500),
  )
check('Gemini answered', answer.status === 200, answer.text.slice(0, 2000))
check(
  'Google initialized a session with the key',
  step('initialize') && step('notifications/initialized'),
  seen,
)
check('Google listed the tools', step('tools/list'), seen)
check('Google called add through the gateway', step('tools/call'), seen)
const texts = []
const collect = (value) => {
  if (Array.isArray(value)) value.forEach(collect)
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value))
      k === 'text' && typeof v === 'string' ? texts.push(v) : collect(v)
}
try {
  collect(JSON.parse(answer.text))
} catch {}
check(
  'the answer is 5',
  texts.some((t) => t.trim() === '5' || t.includes('The sum of 2 and 3 is 5')),
  texts,
)

// A wrong key gets refused, and no tool runs.
seen.length = 0
quotaGone = false
const refused = await ask(`not-${KEY}`)
if (quotaGone)
  check(
    "Gemini's free daily quota isn't used up, for the wrong-key case (it resets daily; rerun then)",
    false,
    refused.text.slice(0, 500),
  )
check(
  'with a wrong key, Gemini got no answer from the gateway',
  refused.status !== 200 || !seen.some((e) => e.method === 'tools/call'),
  refused.text.slice(0, 1000),
)
check(
  'the gateway refused the wrong key',
  seen.some((e) => !e.keyed && e.status === 401),
  seen,
)
check(
  'and ran no tool for it',
  !seen.some((e) => e.method === 'tools/call' && e.status < 300),
  seen,
)
finish()
