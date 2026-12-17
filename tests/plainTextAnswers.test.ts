import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  gatewayTimeout,
  launchGateway,
  peerCommand,
  requestTimeout,
  unusedPort,
} from './helpers/gateway-process.js'

/**
 * The gateway's own short answers in words (an unknown SSE session, a
 * missing session id, a health check) are plain text, with sniffing off:
 * the same status and the same words as always, never a page a browser
 * would render, whatever the request put in them.
 */

const plain = async (response: Response, status: number, body: string) => {
  assert.equal(response.status, status)
  assert.equal(
    response.headers.get('content-type'),
    'text/plain; charset=utf-8',
  )
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(await response.text(), body)
}

const timeout = () => AbortSignal.timeout(requestTimeout(5000))

test(
  'an SSE session id that looks like markup comes back as inert plain text',
  { timeout: gatewayTimeout(30000) },
  async (t) => {
    const port = await unusedPort()
    const gateway = launchGateway(t, [
      '--stdio',
      peerCommand,
      '--port',
      String(port),
      '--healthEndpoint',
      '/healthz',
    ])
    await gateway.ready()
    const base = `http://127.0.0.1:${port}`

    // What a form on another site can send: no preflight, any query string.
    const sessionId = '<script>fetch("/sse")</script><img src=x onerror=1>'
    const posted = await fetch(
      `${base}/message?sessionId=${encodeURIComponent(sessionId)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'a=1',
        signal: timeout(),
      },
    )
    await plain(
      posted,
      503,
      `No active SSE connection for session ${sessionId}`,
    )

    await plain(
      await fetch(`${base}/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        signal: timeout(),
      }),
      400,
      'Missing sessionId parameter',
    )
    await plain(
      await fetch(`${base}/healthz`, { signal: timeout() }),
      200,
      'ok',
    )
  },
)

test(
  'Streamable HTTP session errors and health are plain text',
  { timeout: gatewayTimeout(30000) },
  async (t) => {
    const port = await unusedPort()
    const gateway = launchGateway(t, [
      '--stdio',
      peerCommand,
      '--port',
      String(port),
      '--outputTransport',
      'streamableHttp',
      '--stateful',
      '--healthEndpoint',
      '/healthz',
    ])
    await gateway.ready()
    const base = `http://127.0.0.1:${port}`
    const get = (headers: Record<string, string>) =>
      fetch(`${base}/mcp`, {
        headers: { accept: 'text/event-stream', ...headers },
        signal: timeout(),
      })

    await plain(await get({}), 400, 'Invalid or missing session ID')
    await plain(
      await get({ 'mcp-session-id': '<b>unknown</b>' }),
      404,
      'Session not found',
    )
    await plain(
      await fetch(`${base}/healthz`, { signal: timeout() }),
      200,
      'ok',
    )
  },
)
