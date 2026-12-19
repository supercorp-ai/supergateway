import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { IncomingMessage } from 'node:http'
import {
  crossSiteRefusal,
  rebindingLog,
  rebindingRefusal,
  refuseRebinding,
} from '../src/lib/browserGuard.js'
import { verifyWebSocket } from '../src/lib/websocketOrigin.js'

// The browser checks for connections that come from one of this machine's own
// addresses other than loopback: a page in this machine's browser at its LAN
// address or mDNS name, or a proxy or tunnel here that forwards to that
// address. The gateway listens on 192.168.1.5:8000 unless a test says
// otherwise.

const LAN = '192.168.1.5'
const PORT = 8000

// A socket: `remoteAddress: undefined` stays undefined, as on a closed one.
const request = (
  headers: Record<string, string>,
  socket: {
    localAddress?: string
    localPort?: number
    remoteAddress?: string | undefined
  } = {},
) =>
  ({
    headers,
    socket: {
      localAddress: LAN,
      localPort: PORT,
      remoteAddress: LAN,
      ...socket,
    },
  }) as unknown as IncomingMessage

/** This machine's addresses, counting how often they are read. */
const addresses = (list = ['127.0.0.1', '::1', LAN, 'fe80::1']) => {
  const own = () => {
    own.calls++
    return list
  }
  own.calls = 0
  return own
}

/** Addresses that must never be read. */
const unread = () => assert.fail("read this machine's addresses")

// What a browser sends for a same-origin request from a page at `host`.
const sameOrigin = (host: string, extra: Record<string, string> = {}) => ({
  host,
  'sec-fetch-site': 'same-origin',
  ...extra,
})

test('DNS rebinding from an own address: Host naming the port it arrived on is refused', () => {
  const own = addresses()
  assert.equal(
    rebindingRefusal(
      request(sameOrigin(`evil.example:${PORT}`)),
      { cors: false },
      own,
    ),
    'evil.example',
  )
  assert.equal(own.calls, 1)
  // Told by Origin alone, or `Origin: null`, as on loopback.
  for (const origin of [`http://evil.example:${PORT}`, 'null'])
    assert.equal(
      rebindingRefusal(
        request({ host: `evil.example:${PORT}`, origin }),
        { cors: false },
        own,
      ),
      'evil.example',
      origin,
    )
  // IPv4-mapped, and IPv6 with a zone, as the socket may give them.
  for (const remoteAddress of [`::ffff:${LAN}`, 'fe80::1%en0'])
    assert.equal(
      rebindingRefusal(
        request(sameOrigin(`evil.example:${PORT}`), { remoteAddress }),
        { cors: false },
        own,
      ),
      'evil.example',
      remoteAddress,
    )
  // Another port the gateway listens on.
  assert.equal(
    rebindingRefusal(
      request(sameOrigin('evil.example:3001'), { localPort: 3001 }),
      { cors: false },
      own,
    ),
    'evil.example',
  )
})

test('an own IPv6 address with ::ffff: inside it is that address: only a leading ::ffff: is IPv4-mapped', () => {
  const remoteAddress = '2001:db8::ffff:5'
  assert.equal(
    rebindingRefusal(
      request(sameOrigin(`evil.example:${PORT}`), { remoteAddress }),
      { cors: false },
      addresses([remoteAddress]),
    ),
    'evil.example',
  )
})

test('DNS rebinding from an own address: a proxy or tunnel here forwarding a Host with no port, or its own, is served', () => {
  // Never even reads the addresses.
  for (const host of [
    'mcp.example',
    'mcp.example:443',
    'mcp.example:8443',
    'mcp.example:80',
  ])
    assert.equal(
      rebindingRefusal(request(sameOrigin(host)), { cors: false }, unread),
      undefined,
      host,
    )
  // No Host at all.
  assert.equal(
    rebindingRefusal(
      request({ 'sec-fetch-site': 'same-origin' }),
      { cors: false },
      unread,
    ),
    undefined,
  )
})

test('DNS rebinding from an own address on port 80: a browser sends no port, so it is served (the documented limit)', () => {
  assert.equal(
    rebindingRefusal(
      request(sameOrigin('evil.example'), { localPort: 80 }),
      { cors: false },
      unread,
    ),
    undefined,
  )
})

test('DNS rebinding: Host naming the port from a peer that is not this machine is served', () => {
  for (const remoteAddress of ['192.168.1.20', '10.0.0.7', undefined]) {
    const own = addresses()
    assert.equal(
      rebindingRefusal(
        request(sameOrigin(`evil.example:${PORT}`), { remoteAddress }),
        { cors: false },
        own,
      ),
      undefined,
      String(remoteAddress),
    )
    assert.equal(own.calls, 1)
  }
})

test('DNS rebinding from an own address: every other condition still applies, before the addresses are read', () => {
  const passes = (
    req: IncomingMessage,
    options: Parameters<typeof rebindingRefusal>[1] = { cors: false },
  ) => assert.equal(rebindingRefusal(req, options, unread), undefined)
  // A name of this machine, or an address, as Host.
  passes(request(sameOrigin(`localhost:${PORT}`)))
  passes(request(sameOrigin(`mymac.localhost:${PORT}`)))
  passes(request(sameOrigin(`${LAN}:${PORT}`)))
  passes(request(sameOrigin(`[fe80::1]:${PORT}`)))
  // Not a page: a client that is not a browser, or a browser with no
  // Origin (a link from another site, the address bar).
  passes(request({ host: `evil.example:${PORT}` }))
  passes(
    request({ host: `evil.example:${PORT}`, 'sec-fetch-site': 'cross-site' }),
  )
  // A page on another site through a proxy here: its own port, or none.
  const page = {
    origin: 'http://other.example',
    'sec-fetch-site': 'cross-site',
  }
  passes(request({ host: 'evil.example:8443', ...page }))
  passes(request({ host: 'evil.example', ...page }))
  // --baseUrl's name, or allowed by --cors.
  passes(request(sameOrigin(`mcp.example:${PORT}`)), {
    cors: false,
    baseUrl: 'https://mcp.example',
  })
  passes(request(sameOrigin(`mcp.example:${PORT}`)), {
    cors: [`http://mcp.example:${PORT}`],
  })
  passes(request(sameOrigin(`mcp.example:${PORT}`)), { cors: '*' })
})

test('DNS rebinding from an own address: a page on another site straight at the port is refused from this machine, served from another', () => {
  // A kept preflight: the page's browser posts straight to the gateway.
  const headers = {
    host: `evil.example:${PORT}`,
    'sec-fetch-site': 'cross-site',
    origin: 'http://other.example',
  }
  const own = addresses()
  assert.equal(
    rebindingRefusal(request(headers), { cors: false }, own),
    'evil.example',
  )
  assert.equal(own.calls, 1)
  assert.equal(
    rebindingRefusal(
      request(headers, { remoteAddress: '192.168.1.20' }),
      { cors: false },
      addresses(),
    ),
    undefined,
  )
  // Allowed by --cors for its origin, before the addresses are read.
  assert.equal(
    rebindingRefusal(
      request(headers),
      { cors: ['http://other.example'] },
      unread,
    ),
    undefined,
  )
})

test('DNS rebinding on loopback is as before: the port and the addresses play no part', () => {
  const loopback = { localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' }
  for (const host of [
    'evil.example',
    'evil.example:443',
    `evil.example:${PORT}`,
  ])
    assert.equal(
      rebindingRefusal(
        request(sameOrigin(host), loopback),
        { cors: false },
        unread,
      ),
      'evil.example',
      host,
    )
  assert.equal(
    rebindingRefusal(
      request(sameOrigin('evil.example'), { localAddress: '::1' }),
      { cors: false },
      unread,
    ),
    'evil.example',
  )
})

const logger = () => {
  const lines: string[] = []
  return {
    lines,
    logger: {
      info: (line: string) => lines.push(line),
      error() {},
      debug() {},
      warn() {},
    },
  }
}

test('the refusal from an own address is logged with its own wording and the same remedy', () => {
  assert.equal(
    rebindingLog('evil.example'),
    "Refused a web page's request for evil.example, which reached this machine on a loopback address (DNS rebinding). If a page served at evil.example uses this gateway, add --cors with its origin.",
  )
  assert.equal(
    rebindingLog('evil.example', true, false),
    "Refused a web page's request for evil.example, which reached this machine from one of its own addresses (DNS rebinding). If a page served at evil.example uses this gateway, add --baseUrl https://evil.example or --cors with its origin.",
  )
  // The middleware reads the real interfaces: loopback is always among them,
  // so a peer at 127.0.0.1 reaching a LAN address is this machine.
  const { lines, logger: log } = logger()
  let status: number | undefined
  const res = {
    status(code: number) {
      status = code
      return res
    },
    type: () => res,
    send() {},
  }
  refuseRebinding({ cors: false, apiKeys: [], logger: log as any })(
    request(sameOrigin(`evil.example:${PORT}`), {
      remoteAddress: '127.0.0.1',
    }) as any,
    res as any,
    () => assert.fail('served'),
  )
  assert.equal(status, 403)
  assert.deepEqual(lines, [rebindingLog('evil.example', false, false)])
})

test('WebSocket from another site, from an own address: refused when Host is an address or a local network name', () => {
  for (const host of [
    `${LAN}:${PORT}`,
    `[fe80::1]:${PORT}`,
    `localhost:${PORT}`,
    `mymac.localhost:${PORT}`,
    `mymac.local:${PORT}`,
    `mymac.local.:${PORT}`,
    `nas.lan:${PORT}`,
    `pi.home.arpa:${PORT}`,
    `mymac:${PORT}`,
    'mymac',
  ]) {
    const own = addresses()
    assert.equal(
      crossSiteRefusal(request({ host, origin: 'https://evil.example' }), own),
      true,
      host,
    )
    assert.equal(own.calls, 1, host)
  }
  // An origin that is no URL at all, as on loopback.
  assert.equal(
    crossSiteRefusal(
      request({ host: `${LAN}:${PORT}`, origin: 'http://exa mple' }),
      addresses(),
    ),
    true,
  )
  // A page at a public address that is not this machine's: the addresses
  // are read once, for both questions.
  const own = addresses()
  assert.equal(
    crossSiteRefusal(
      request({ host: `${LAN}:${PORT}`, origin: 'http://203.0.113.5' }),
      own,
    ),
    true,
  )
  assert.equal(own.calls, 1)
})

test('WebSocket from another site, from an own address: a public Host through a proxy here is served, without reading the addresses', () => {
  for (const host of [
    'mcp.example',
    'mcp.example:443',
    `mcp.example:${PORT}`,
    'mymac.local.example',
    'evil.lan.example',
  ])
    assert.equal(
      crossSiteRefusal(
        request({ host, origin: 'https://app.example' }),
        unread,
      ),
      false,
      host,
    )
  assert.equal(
    crossSiteRefusal(request({ origin: 'https://app.example' }), unread),
    false,
  )
})

test("WebSocket from an own address at a local name: nearby pages, the gateway's own name, extensions and peers elsewhere are served", () => {
  const host = `mymac.local:${PORT}`
  for (const origin of [
    'http://localhost:3000',
    'http://192.168.1.20:3000',
    'http://mymac.local:3000',
    'chrome-extension://abc',
  ])
    assert.equal(
      crossSiteRefusal(request({ host, origin }), unread),
      false,
      origin,
    )
  assert.equal(crossSiteRefusal(request({ host }), unread), false)
  // A page at this machine's own public address is this machine's too.
  assert.equal(
    crossSiteRefusal(
      request({ host, origin: 'http://203.0.113.5' }),
      addresses(['203.0.113.5', LAN]),
    ),
    false,
  )
  // Not from this machine: another machine reaching it, as before.
  for (const remoteAddress of ['192.168.1.20', undefined])
    assert.equal(
      crossSiteRefusal(
        request({ host, origin: 'https://evil.example' }, { remoteAddress }),
        addresses(),
      ),
      false,
      String(remoteAddress),
    )
})

test('WebSocket on loopback is as before: a public Host plays no part', () => {
  assert.equal(
    crossSiteRefusal(
      request(
        { host: 'mcp.example', origin: 'https://evil.example' },
        { localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' },
      ),
      unread,
    ),
    true,
  )
})

test('the WebSocket upgrade from an own address is refused and logged with its own wording', async () => {
  const lines: string[] = []
  const verify = verifyWebSocket(false, [], {
    info: (line: string) => lines.push(line),
    error: (line: string) => lines.push(`error: ${line}`),
  })
  const upgrade = (headers: Record<string, string>) =>
    new Promise<{ accepted: boolean; status?: number }>((resolve) =>
      verify(
        {
          origin: headers.origin,
          secure: false,
          // The real interfaces: loopback is always among them.
          req: request(headers, { remoteAddress: '127.0.0.1' }),
        },
        (accepted, status) => resolve({ accepted, status }),
      ),
    )
  assert.deepEqual(
    await upgrade({ host: `${LAN}:${PORT}`, origin: 'https://evil.example' }),
    { accepted: false, status: 403 },
  )
  assert.deepEqual(
    await upgrade({
      host: `evil.example:${PORT}`,
      origin: `http://evil.example:${PORT}`,
    }),
    { accepted: false, status: 403 },
  )
  // Through a proxy here: a public Host, with no port or its own.
  assert.deepEqual(
    await upgrade({ host: 'mcp.example', origin: 'https://app.example' }),
    { accepted: true, status: undefined },
  )
  assert.deepEqual(lines, [
    "Refused a WebSocket connection from https://evil.example: a web page on another site, from one of this machine's own addresses, and no --cors. Add --cors https://evil.example to allow it.",
    rebindingLog('evil.example', false, false),
    'A web page at https://app.example connected over WebSocket. --cors limits which origins can.',
  ])
})
