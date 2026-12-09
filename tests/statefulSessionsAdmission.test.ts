import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import type express from 'express'
import type { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { StatefulSessions } from '../src/gateways/statefulSessions.js'
import { OwnedChildProcesses } from '../src/lib/ownedChildProcesses.js'

// `maxSessions` counts a session from the moment it is let in, before the
// SDK has given it an id: two initializes that arrive together are not both
// let in.

const quiet = { info: () => {}, error: () => {} }

const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  },
}

// Just what admission reads of a response, and what a refusal writes.
const response = () => {
  const said: { status?: number; body?: any; headers: Record<string, string> } =
    { headers: {} }
  const res = {
    setHeader: (name: string, value: string) => (said.headers[name] = value),
    status: (code: number) => {
      said.status = code
      return res
    },
    json: (body: unknown) => {
      said.body = body
      return res
    },
    on: () => res,
    once: () => res,
    destroy: () => {},
  }
  return { res: res as unknown as express.Response, said }
}

test('a session being opened counts against maxSessions before it has an id', async (t) => {
  const children = new OwnedChildProcesses(quiet)
  t.after(() => children.close())
  const sessions = new StatefulSessions(
    {
      stdioCmd: {
        command: process.execPath,
        args: [resolve('tests/helpers/mock-mcp-server.js'), 'stdio'],
      },
    },
    children,
    quiet,
    null,
    { maxSessions: 1 },
  )
  const admit = (
    sessions as unknown as {
      admit: (
        req: express.Request,
        res: express.Response,
      ) => Promise<StreamableHTTPServerTransport | undefined>
    }
  ).admit.bind(sessions)
  const request = () =>
    ({ headers: {}, body: initialize }) as unknown as express.Request
  const first = response()
  const second = response()
  // Both before either is open: the second finds the first being opened.
  const opening = admit(request(), first.res)
  // The second as the gateway takes it: refused, and nothing more done.
  await sessions.post(request(), second.res)
  const opened = await opening
  t.after(() => opened?.close())
  assert.ok(opened)
  assert.equal(first.said.status, undefined)
  assert.equal(second.said.status, 503)
  assert.match(second.said.body.error.message, /maxSessions/)
})
