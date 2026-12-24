import type { TestContext } from 'node:test'
import { networkInterfaces } from 'node:os'
import { launchGateway, listening, unusedPort } from './gateway-process.js'
import { JSON_HEADERS, pooled, request, send } from './side-by-side.js'

/**
 * Whether each kind of page, extension and app a browser runs is served, at
 * each name a gateway is used by: every combination, not the ones thought
 * of. Why: a change to the browser checks (browserGuard.ts) refused
 * extensions and desktop apps that use a gateway at another name of this
 * machine, which the release serves, and the hand-written table of setups
 * (browserSetups.test.ts) had no row for them.
 */
const ORIGINS: Record<string, string | undefined> = {
  'no Origin': undefined,
  'a page on another site': 'https://app.example.com',
  'a page on another site over http': 'http://app.example.com',
  'a page at localhost': 'http://localhost:6274',
  'a page at 127.0.0.1': 'http://127.0.0.1:5173',
  'a page at a private address': 'http://192.168.1.20:3000',
  'a page at an mDNS name': 'http://devbox.local:3000',
  'a page at a tailnet name': 'https://mybox.tail1234.ts.net',
  'a page at a hosts-file name': 'http://myapp.test:3000',
  'an opaque origin': 'null',
  'a Chrome extension': 'chrome-extension://abcdefghijklmnop',
  'a Firefox extension': 'moz-extension://11111111-2222-4333-8444-555555555555',
  'a Safari extension': 'safari-web-extension://ABCDEF',
  'an Electron app': 'app://.',
  Obsidian: 'app://obsidian.md',
  'a Tauri app': 'tauri://localhost',
  'a VS Code webview': 'vscode-webview://abcdef',
}

const HOSTS: Record<string, (port: number) => string> = {
  localhost: (port) => `localhost:${port}`,
  '127.0.0.1': (port) => `127.0.0.1:${port}`,
  'a *.localhost name': (port) => `mcp.localhost:${port}`,
  'a tailnet name': (port) => `mybox.tail1234.ts.net:${port}`,
  'an mDNS name': (port) => `devbox.local:${port}`,
  'a hosts-file name': (port) => `myapp.test:${port}`,
  'host.docker.internal': (port) => `host.docker.internal:${port}`,
  'a public name on its own port': (port) => `mcp.example.com:${port}`,
  'a public name through a proxy': () => 'mcp.example.com',
  'a public name through a proxy on a port': () => 'mcp.example.com:8443',
}

const SITES = [undefined, 'same-origin', 'same-site', 'cross-site', 'none']

const FLAGS = {
  sse: [],
  ws: ['--outputTransport', 'ws'],
  stateless: ['--outputTransport', 'streamableHttp'],
  stateful: ['--outputTransport', 'streamableHttp', '--stateful'],
}

// With nothing set, and with each setting that opens or closes the checks.
const SETTINGS = {
  'nothing set': [],
  '--cors': ['--cors'],
  '--cors with a list': ['--cors', 'https://app.example.com'],
  '--apiKey': ['--apiKey', 'example-key'],
  // Names a host for the SSE gateway alone.
  '--baseUrl': ['--baseUrl', 'https://mcp.example.com'],
}

export interface Pages {
  name: string
  transport: keyof typeof FLAGS
  setting: keyof typeof SETTINGS
  host: string
  /** Reached at this machine's own address, not loopback. */
  ownAddress: boolean
}

export const browserPages = (): Pages[] =>
  (Object.keys(FLAGS) as Pages['transport'][]).flatMap((transport) =>
    (Object.keys(SETTINGS) as Pages['setting'][])
      .filter((setting) => setting !== '--baseUrl' || transport === 'sse')
      .flatMap((setting) =>
        Object.keys(HOSTS).flatMap((host) =>
          [false, true].map((ownAddress) => ({
            name: `${transport}, ${setting}, at ${host}${ownAddress ? ", from this machine's own address" : ''}`,
            transport,
            setting,
            host,
            ownAddress,
          })),
        ),
      ),
  )

const lanAddress = () =>
  Object.values(networkInterfaces())
    .flatMap((each) => each ?? [])
    .find((each) => each.family === 'IPv4' && !each.internal)?.address

/** One gateway for each way of running it, used by every page. */
export function pagesServer(t: TestContext, entry: string) {
  const started = new Map<string, Promise<number>>()
  const gateways: ReturnType<typeof launchGateway>[] = []
  const portOf = (transport: Pages['transport'], setting: Pages['setting']) => {
    const key = `${transport} ${setting}`
    if (!started.has(key))
      started.set(
        key,
        (async () => {
          const port = await unusedPort()
          gateways.push(
            launchGateway(
              t,
              [
                '--stdio',
                // An accepted WebSocket starts one each time: the cheapest there
                // is, as nothing is asked of it.
                'cat',
                '--port',
                String(port),
                '--logLevel',
                'none',
                ...FLAGS[transport],
                ...SETTINGS[setting],
              ],
              undefined,
              [],
              entry,
            ),
          )
          await listening(port, '127.0.0.1')
          return port
        })(),
      )
    return started.get(key)!
  }
  return {
    async observe({ transport, setting, host, ownAddress }: Pages) {
      const address = ownAddress ? lanAddress() : '127.0.0.1'
      if (!address) return 'this machine has no other address'
      const port = await portOf(transport, setting)
      const seen: Record<string, string> = {}
      const pages = Object.entries(ORIGINS).flatMap(([page, origin]) =>
        SITES.map((site) => ({ page, origin, site })),
      )
      await pooled(pages, 8, async ({ page, origin, site }) => {
        const headers = {
          ...(origin !== undefined && { Origin: origin }),
          ...(site && { 'Sec-Fetch-Site': site }),
          ...(setting === '--apiKey' && {
            Authorization: 'Bearer example-key',
          }),
        }
        const answer =
          transport === 'ws'
            ? await send(
                port,
                [
                  request('GET', '/message', {
                    port,
                    host: HOSTS[host](port),
                    headers: {
                      ...headers,
                      Upgrade: 'websocket',
                      'Sec-WebSocket-Version': '13',
                      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                      'Sec-WebSocket-Protocol': 'mcp',
                    },
                  }).replace('Connection: close', 'Connection: Upgrade'),
                ],
                { address },
              )
            : await send(
                port,
                [
                  // Answered with an error once a page is let in: refused or not
                  // is all there is to see, and no server starts for it.
                  request(
                    transport === 'sse' ? 'POST' : 'GET',
                    transport === 'sse' ? '/message' : '/mcp',
                    {
                      port,
                      host: HOSTS[host](port),
                      headers: { ...JSON_HEADERS, ...headers },
                      ...(transport === 'sse' && { body: '{}' }),
                    },
                  ),
                ],
                { address },
              )
        const { status = answer, headers: got = {} } = answer as {
          status?: string
          headers?: Record<string, string>
        }
        const allowed = (got as Record<string, string>)[
          'access-control-allow-origin'
        ]
        seen[`${page}, Sec-Fetch-Site ${site ?? 'not sent'}`] =
          `${status}${allowed ? `, allowed for ${allowed}` : ''}`
      })
      return Object.fromEntries(Object.entries(seen).sort())
    },
    close: () => Promise.all(gateways.map((gateway) => gateway.dispose())),
  }
}
