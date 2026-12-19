import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { request, type IncomingMessage } from 'node:http'
import os from 'node:os'
import { WebSocket } from 'ws'
import {
  gatewayTimeout,
  initialize,
  launchGateway,
  peerCommand,
  requestTimeout,
  unusedPort,
} from './helpers/gateway-process.js'

/**
 * Real setups that put a browser in front of the gateway, each sending what
 * its browser sends, and what each gets without a key. browserGuardE2e.test.ts
 * checks the refusals themselves; this file asks the other question: which
 * setups people actually run are served, and which need a flag.
 *
 * Every case says what it gets from this build. Run against an older release
 * (SUPERGATEWAY_TEST_ENTRY=.baselines/4.4.0/...), the cases that fail are the
 * setups whose outcome changed since it. Mismatches are gathered and reported
 * together, so one run lists every one of them.
 *
 * `needs` names the flag a refused setup needs. A page on another origin
 * needs `--cors` to read any answer anyway, so a refusal there costs it
 * nothing it had.
 */

const options = { timeout: gatewayTimeout(120000) }

const lanAddress = Object.values(os.networkInterfaces())
  .flat()
  .find((net) => net && net.family === 'IPv4' && !net.internal)?.address

type Via = 'loopback' | 'lan'
type Case = {
  setup: string
  via?: Via
  headers: (port: number, lan: string) => Record<string, string>
  served: boolean
  /** Why a refusal is right, or the flag the setup needs. */
  needs?: string
}

// --- HTTP outputs (SSE, Streamable HTTP) ---

const http: Case[] = [
  {
    setup: 'a client that is not a browser, at localhost',
    headers: (port) => ({ host: `localhost:${port}` }),
    served: true,
  },
  {
    setup: 'a client that is not a browser, through a tunnel here',
    headers: () => ({ host: 'abc.trycloudflare.com' }),
    served: true,
  },
  {
    setup: 'MCP Inspector at localhost:6274',
    headers: (port) => ({
      host: `localhost:${port}`,
      origin: 'http://localhost:6274',
      'sec-fetch-site': 'same-site',
    }),
    served: true,
  },
  {
    setup: 'a dev server page at 127.0.0.1:5173',
    headers: (port) => ({
      host: `127.0.0.1:${port}`,
      origin: 'http://127.0.0.1:5173',
      'sec-fetch-site': 'cross-site',
    }),
    served: true,
  },
  {
    setup: 'a file:// page, gateway at localhost',
    headers: (port) => ({ host: `localhost:${port}`, origin: 'null' }),
    served: true,
  },
  {
    setup: 'a file:// page, gateway at 127.0.0.1',
    headers: (port) => ({ host: `127.0.0.1:${port}`, origin: 'null' }),
    served: true,
  },
  {
    setup: 'a sandboxed iframe on a public site, gateway at localhost',
    headers: (port) => ({
      host: `localhost:${port}`,
      origin: 'null',
      'sec-fetch-site': 'cross-site',
    }),
    served: true,
  },
  {
    setup: 'a browser extension',
    headers: (port) => ({
      host: `localhost:${port}`,
      origin: 'chrome-extension://abcdefghijklmnop',
      'sec-fetch-site': 'none',
    }),
    served: true,
  },
  {
    setup: 'an Electron app page (app://)',
    headers: (port) => ({ host: `localhost:${port}`, origin: 'app://.' }),
    served: true,
  },
  {
    setup: 'a Tauri app page',
    headers: (port) => ({
      host: `localhost:${port}`,
      origin: 'tauri://localhost',
    }),
    served: true,
  },
  {
    setup: 'a VS Code webview',
    headers: (port) => ({
      host: `localhost:${port}`,
      origin: 'vscode-webview://1a2b3c',
      'sec-fetch-site': 'cross-site',
    }),
    served: true,
  },
  {
    setup: 'a reverse proxy here that rewrites Host (nginx default)',
    headers: (port) => ({
      host: `127.0.0.1:${port}`,
      origin: 'https://app.example.com',
      'sec-fetch-site': 'same-origin',
      'x-forwarded-host': 'app.example.com',
    }),
    served: true,
  },
  {
    setup:
      'a reverse proxy here that keeps Host, page on the same name (Caddy), Chrome',
    headers: () => ({
      host: 'app.example.com',
      origin: 'https://app.example.com',
      'sec-fetch-site': 'same-origin',
    }),
    served: false,
    needs:
      '--cors https://app.example.com (or, for SSE, --baseUrl https://app.example.com)',
  },
  {
    setup:
      'a reverse proxy here that keeps Host, page on the same name (Caddy), Safari',
    headers: () => ({ host: 'app.example.com', origin: 'null' }),
    served: false,
    needs:
      '--cors https://app.example.com (or, for SSE, --baseUrl https://app.example.com)',
  },
  {
    setup: 'a reverse proxy here that keeps Host, page on another site',
    headers: () => ({
      host: 'mcp.example.com',
      origin: 'https://app.example.com',
      'sec-fetch-site': 'cross-site',
    }),
    served: true,
  },
  {
    setup:
      'a reverse proxy here on a port of its own that keeps Host and answers CORS itself, page on another site',
    headers: () => ({
      host: 'mcp.example.com:8443',
      origin: 'https://app.example.com',
      'sec-fetch-site': 'cross-site',
    }),
    served: true,
  },
  {
    // A page's browser that kept a CORS preflight answer from the page's own
    // server sends the request without asking again once the name points
    // here, straight to the gateway's port.
    setup:
      'a page on another site, at a name that now points here (a kept preflight)',
    headers: (port) => ({
      host: `mcp.example.com:${port}`,
      origin: 'https://app.example.com',
      'sec-fetch-site': 'cross-site',
    }),
    served: false,
    needs:
      '--cors https://app.example.com, which a page on another site talking straight to the gateway needs anyway',
  },
  {
    setup: 'a link from another site to a hosts-file name for 127.0.0.1',
    headers: (port) => ({
      host: `myapp.test:${port}`,
      'sec-fetch-site': 'cross-site',
    }),
    served: true,
  },
  {
    setup: 'the address bar, at a hosts-file name for 127.0.0.1',
    headers: (port) => ({
      host: `myapp.test:${port}`,
      'sec-fetch-site': 'none',
    }),
    served: true,
  },
  {
    setup: 'a tunnel here (ngrok), web client on another site',
    headers: () => ({
      host: 'abc.ngrok-free.app',
      origin: 'https://inspector.example',
      'sec-fetch-site': 'cross-site',
    }),
    served: true,
  },
  {
    setup: 'a Codespaces forwarded port, page on another forwarded port',
    headers: () => ({
      host: 'x-8000.app.github.dev',
      origin: 'https://x-6274.app.github.dev',
      'sec-fetch-site': 'same-site',
    }),
    served: true,
  },
  {
    setup: 'a hosts-file name for 127.0.0.1, page on another port of it',
    headers: (port) => ({
      host: `myapp.test:${port}`,
      origin: 'http://myapp.test:5173',
      'sec-fetch-site': 'same-site',
    }),
    served: false,
    needs:
      '--cors http://myapp.test:5173, which a page on another port needs anyway',
  },
  {
    setup: 'a hosts-file name for 127.0.0.1, file:// page',
    headers: (port) => ({ host: `myapp.test:${port}`, origin: 'null' }),
    served: false,
    needs: '--cors null or *, which a file:// page needs anyway',
  },
  // At this machine's own LAN address, as a browser on it reaches it there.
  {
    setup: 'a client that is not a browser, at the LAN address',
    via: 'lan',
    headers: (port, lan) => ({ host: `${lan}:${port}` }),
    served: true,
  },
  {
    setup: 'a dev server page at the LAN address',
    via: 'lan',
    headers: (port, lan) => ({
      host: `${lan}:${port}`,
      origin: `http://${lan}:5173`,
      'sec-fetch-site': 'same-site',
    }),
    served: true,
  },
  {
    setup: 'a file:// page, gateway at the LAN address',
    via: 'lan',
    headers: (port, lan) => ({ host: `${lan}:${port}`, origin: 'null' }),
    served: true,
  },
  {
    setup: 'a page on a public site, gateway at the LAN address',
    via: 'lan',
    headers: (port, lan) => ({
      host: `${lan}:${port}`,
      origin: 'https://app.example.com',
      'sec-fetch-site': 'cross-site',
    }),
    served: true,
  },
  {
    setup: 'a page on a public site, gateway at a MagicDNS name',
    via: 'lan',
    headers: (port) => ({
      host: `mymac:${port}`,
      origin: 'https://app.example.com',
      'sec-fetch-site': 'cross-site',
    }),
    served: false,
    needs:
      '--cors https://app.example.com, which a page on another site talking straight to the gateway needs anyway',
  },
  {
    setup: 'a dev server page at the mDNS name, gateway on another port of it',
    via: 'lan',
    headers: (port) => ({
      host: `mymac.local:${port}`,
      origin: 'http://mymac.local:5173',
      'sec-fetch-site': 'same-site',
    }),
    served: false,
    needs:
      '--cors http://mymac.local:5173, which a page on another port needs anyway',
  },
  {
    setup: 'a file:// page, gateway at the mDNS name',
    via: 'lan',
    headers: (port) => ({ host: `mymac.local:${port}`, origin: 'null' }),
    served: false,
    needs: '--cors null or *, which a file:// page needs anyway',
  },
  {
    setup: 'a reverse proxy here forwarding to the LAN address, keeping Host',
    via: 'lan',
    headers: () => ({
      host: 'app.example.com',
      origin: 'https://app.example.com',
      'sec-fetch-site': 'same-origin',
    }),
    served: true,
  },
]

// The setups refused above, once given the flag each needs.
const allowedBy: { flags: string[]; setups: string[]; sseOnly?: true }[] = [
  {
    flags: ['--cors'],
    setups: http.filter((each) => !each.served).map((each) => each.setup),
  },
  {
    flags: [
      '--cors',
      'https://app.example.com',
      'http://myapp.test:5173',
      'http://mymac.local:5173',
      'null',
    ],
    setups: http.filter((each) => !each.served).map((each) => each.setup),
  },
  // --baseUrl names the page an SSE gateway is served for.
  {
    sseOnly: true,
    flags: ['--baseUrl', 'https://app.example.com'],
    setups: http
      .filter((each) => each.needs?.includes('--baseUrl'))
      .map((each) => each.setup),
  },
]

// --- WebSocket output ---

const ws: Case[] = [
  {
    setup: 'a client that is not a browser',
    headers: () => ({}),
    served: true,
  },
  {
    setup: 'MCP Inspector at localhost:6274',
    headers: () => ({ origin: 'http://localhost:6274' }),
    served: true,
  },
  {
    setup: 'a browser extension',
    headers: () => ({ origin: 'chrome-extension://abcdefghijklmnop' }),
    served: true,
  },
  {
    setup: 'a Tauri app page',
    headers: () => ({ origin: 'tauri://localhost' }),
    served: true,
  },
  {
    setup: 'a dev server page on the LAN',
    headers: () => ({ origin: 'http://192.168.1.20:5173' }),
    served: true,
  },
  {
    setup: 'an Electron app page (file://)',
    headers: () => ({ origin: 'file://' }),
    served: false,
    needs: '--cors file://',
  },
  {
    setup: 'an Electron app page (app://)',
    headers: () => ({ origin: 'app://.' }),
    served: false,
    needs: '--cors app://.',
  },
  {
    setup: 'a VS Code webview',
    headers: () => ({ origin: 'vscode-webview://1a2b3c' }),
    served: false,
    needs: '--cors vscode-webview://1a2b3c',
  },
  {
    setup: 'a file:// page or sandboxed iframe (Origin: null)',
    headers: () => ({ origin: 'null' }),
    served: false,
    needs: '--cors null',
  },
  {
    setup: 'a page on a public site, gateway at localhost',
    headers: () => ({ origin: 'https://app.example.com' }),
    served: false,
    needs: '--cors https://app.example.com',
  },
  {
    setup: 'a tunnel here (ngrok), web client on another site',
    headers: () => ({
      origin: 'https://inspector.example',
      host: 'abc.ngrok-free.app',
    }),
    served: false,
    needs: '--cors https://inspector.example',
  },
  {
    setup: 'a client that is not a browser, at the LAN address',
    via: 'lan',
    headers: () => ({}),
    served: true,
  },
  {
    setup: 'a dev server page at the LAN address',
    via: 'lan',
    headers: (_port, lan) => ({ origin: `http://${lan}:5173` }),
    served: true,
  },
  {
    setup: 'a browser extension, gateway at the LAN address',
    via: 'lan',
    headers: () => ({ origin: 'chrome-extension://abcdefghijklmnop' }),
    served: true,
  },
  {
    setup: 'a reverse proxy here forwarding a public name to the LAN address',
    via: 'lan',
    headers: () => ({
      origin: 'https://app.example.com',
      host: 'mcp.example.com',
    }),
    served: true,
  },
  {
    setup: 'a page on a public site, gateway at the LAN address',
    via: 'lan',
    headers: (port, lan) => ({
      origin: 'https://app.example.com',
      host: `${lan}:${port}`,
    }),
    served: false,
    needs: '--cors https://app.example.com',
  },
  {
    setup: 'a page on a public site, gateway at the mDNS name',
    via: 'lan',
    headers: (port) => ({
      origin: 'https://app.example.com',
      host: `mymac.local:${port}`,
    }),
    served: false,
    needs: '--cors https://app.example.com',
  },
  {
    setup: 'a page on a public site, gateway at a MagicDNS name',
    via: 'lan',
    headers: (port) => ({
      origin: 'https://app.example.com',
      host: `mymac:${port}`,
    }),
    served: false,
    needs: '--cors https://app.example.com',
  },
  {
    setup: 'an Electron app page (file://), gateway at the LAN address',
    via: 'lan',
    headers: (port, lan) => ({ origin: 'file://', host: `${lan}:${port}` }),
    served: false,
    needs: '--cors file://',
  },
]

// --- Running them ---

const outputs = {
  SSE: { args: ['--outputTransport', 'sse'], path: '/sse', method: 'GET' },
  // GET, which a stateless gateway answers 405 without starting a process:
  // the browser checks come before every route.
  'Streamable HTTP': {
    args: ['--outputTransport', 'streamableHttp'],
    path: '/mcp',
    method: 'GET',
  },
} as const

const start = async (t: TestContext, args: string[]) => {
  const port = await unusedPort()
  const gateway = launchGateway(t, [
    '--stdio',
    peerCommand,
    '--port',
    String(port),
    ...args,
  ])
  await gateway.ready()
  return port
}

const addressOf = (via: Via | undefined) =>
  via === 'lan' ? lanAddress! : '127.0.0.1'

// The status of one HTTP request with exactly these headers. An SSE stream
// is closed once its headers arrive.
const ask = (
  port: number,
  { path, method }: { path: string; method: string },
  headers: Record<string, string>,
  address: string,
) =>
  new Promise<number>((resolve, reject) => {
    const req = request(
      {
        host: address,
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
      (res: IncomingMessage) => {
        res.destroy()
        resolve(res.statusCode!)
      },
    )
    req.on('timeout', () => req.destroy(Error('no answer')))
    req.on('error', reject)
    req.end(method === 'POST' ? JSON.stringify(initialize(1)) : undefined)
  })

// The first answer to a WebSocket upgrade: 101, or the refusal's status.
const upgrade = (
  port: number,
  headers: Record<string, string>,
  address: string,
) =>
  new Promise<number>((resolve, reject) => {
    const { origin, ...rest } = headers
    const socket = new WebSocket(`ws://${address}:${port}/message`, {
      ...(origin ? { origin } : {}),
      headers: rest,
    })
    const timer = setTimeout(
      () => reject(Error('no answer')),
      requestTimeout(10000),
    )
    socket.once('open', () => {
      clearTimeout(timer)
      socket.close()
      resolve(101)
    })
    socket.once('unexpected-response', (_req, res) => {
      clearTimeout(timer)
      res.resume()
      resolve(res.statusCode!)
    })
    socket.once('error', reject)
  })

// Served: anything but the browser checks' 403 (an SSE stream, or the 405 a
// stateless gateway answers a GET). A WebSocket: opened.
const notRefused = (status: number) => status !== 403
const opened = (status: number) => status === 101

// Each case that got other than it should, said in one line.
const mismatches = async (
  cases: Case[],
  outcome: (each: Case) => Promise<number>,
  ok: (status: number) => boolean,
  expected: (each: Case) => boolean = (each) => each.served,
) => {
  const wrong: string[] = []
  for (const each of cases) {
    if (each.via === 'lan' && !lanAddress) continue
    const status = await outcome(each)
    const served = ok(status)
    if (served !== expected(each))
      wrong.push(
        `${each.setup}: ${status}, expected ${expected(each) ? 'served' : `refused (${each.needs})`}`,
      )
  }
  return wrong
}

for (const [name, output] of Object.entries(outputs)) {
  test(`${name}: what each setup gets without a key`, options, async (t) => {
    const port = await start(t, [...output.args])
    const wrong = await mismatches(
      http,
      (each) =>
        ask(
          port,
          output,
          each.headers(port, lanAddress ?? ''),
          addressOf(each.via),
        ),
      notRefused,
    )
    assert.deepEqual(wrong, [])
  })

  for (const { flags, setups, sseOnly } of allowedBy)
    test(
      `${name}: ${flags.join(' ')} serves the setups that need it`,
      { ...options, skip: sseOnly && name !== 'SSE' && 'SSE only' },
      async (t) => {
        const port = await start(t, [...output.args, ...flags])
        const wrong = await mismatches(
          http.filter((each) => setups.includes(each.setup)),
          (each) =>
            ask(
              port,
              output,
              each.headers(port, lanAddress ?? ''),
              addressOf(each.via),
            ),
          notRefused,
          () => true,
        )
        assert.deepEqual(wrong, [])
      },
    )
}

test('WS: what each setup gets without a key', options, async (t) => {
  const port = await start(t, ['--outputTransport', 'ws'])
  const wrong = await mismatches(
    ws,
    (each) =>
      upgrade(port, each.headers(port, lanAddress ?? ''), addressOf(each.via)),
    opened,
  )
  assert.deepEqual(wrong, [])
})

test(
  'WS: --cors with each origin serves the setups that need it',
  options,
  async (t) => {
    const refused = ws.filter((each) => !each.served)
    const origins = [
      ...new Set(refused.map((each) => each.headers(0, '').origin)),
    ]
    const port = await start(t, [
      '--outputTransport',
      'ws',
      '--cors',
      ...origins,
    ])
    const wrong = await mismatches(
      refused,
      (each) =>
        upgrade(
          port,
          each.headers(port, lanAddress ?? ''),
          addressOf(each.via),
        ),
      opened,
      () => true,
    )
    assert.deepEqual(wrong, [])
  },
)
