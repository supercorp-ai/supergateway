// An MCP server that wants a token, for the tests of signing in to one:
// Streamable HTTP at /mcp (stateless), SSE at /sse, and a 2026-07-28 server
// at /modern (discovery and the tools only), in this process. Every
// request without a token `valid` takes is answered 401, with the challenge
// `challenge` gives. One tool, `echo`; and `whoami`, which says who the
// request's token is for, as `whoami` says (for tests of each user's own).

import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod/v3'

export interface GuardedMcpServer {
  origin: string
  /** Requests turned away for want of a token. */
  refused: number
  /** Initialize requests let through, over Streamable HTTP. */
  initializes: number
  /** The upstream accepted the first initialized notification over HTTP. */
  initialized: Promise<void>
  /** Who each `server/discover` let through at /modern was from. */
  discovers: string[]
  close(): Promise<void>
}

const tools = (who: string) => {
  const server = new McpServer({ name: 'guarded', version: '1.0.0' })
  server.tool('echo', { text: z.string() }, async ({ text }) => ({
    content: [{ type: 'text', text }],
  }))
  server.tool('whoami', {}, async () => ({
    content: [{ type: 'text', text: who }],
  }))
  return server
}

const bodyOf = async (req: IncomingMessage) => {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString()
  return text ? (JSON.parse(text) as unknown) : undefined
}

export async function startGuardedMcp(
  valid: (token: string | undefined) => boolean,
  challenge: () => string,
  whoami: (token: string | undefined) => string | undefined = () => undefined,
): Promise<GuardedMcpServer> {
  const sse = new Map<string, SSEServerTransport>()
  let initialized!: () => void
  const state: GuardedMcpServer = {
    initialized: new Promise<void>((ready) => {
      initialized = ready
    }),
    origin: '',
    refused: 0,
    initializes: 0,
    discovers: [],
    close: async () => {},
  }
  const server = createServer((req, res) => {
    void (async () => {
      const token = req.headers.authorization?.replace(/^Bearer /, '')
      if (!valid(token)) {
        state.refused++
        await bodyOf(req)
        res.writeHead(401, { 'www-authenticate': challenge() })
        return res.end()
      }
      const url = new URL(req.url!, state.origin)
      if (url.pathname === '/mcp') {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        })
        res.on('close', () => void transport.close())
        await tools(whoami(token) ?? 'nobody').connect(transport)
        const body = await bodyOf(req)
        const method = (body as { method?: string } | undefined)?.method
        if (method === 'initialize') state.initializes++
        if (method === 'notifications/initialized') initialized()
        return transport.handleRequest(req, res, body)
      }
      if (url.pathname === '/modern') {
        const { id, method, params } = (await bodyOf(req)) as {
          id: number
          method: string
          params: { name?: string; arguments?: { text?: string } }
        }
        if (method === 'server/discover')
          state.discovers.push(whoami(token) ?? 'nobody')
        const answer =
          method === 'server/discover'
            ? { result: { supportedVersions: ['2026-07-28'] } }
            : method === 'tools/list'
              ? {
                  result: {
                    tools: [
                      {
                        name: 'echo',
                        inputSchema: {
                          type: 'object',
                          properties: { text: { type: 'string' } },
                        },
                      },
                      { name: 'whoami', inputSchema: { type: 'object' } },
                    ],
                  },
                }
              : method === 'tools/call'
                ? {
                    result: {
                      content: [
                        {
                          type: 'text',
                          text:
                            params.name === 'whoami'
                              ? (whoami(token) ?? 'nobody')
                              : params.arguments?.text,
                        },
                      ],
                    },
                  }
                : { error: { code: -32601, message: 'Method not found' } }
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ jsonrpc: '2.0', id, ...answer }))
      }
      if (url.pathname === '/sse') {
        const transport = new SSEServerTransport('/messages', res)
        sse.set(transport.sessionId, transport)
        res.on('close', () => sse.delete(transport.sessionId))
        return tools(whoami(token) ?? 'nobody').connect(transport)
      }
      if (url.pathname === '/messages') {
        const transport = sse.get(url.searchParams.get('sessionId') ?? '')
        if (!transport) {
          res.writeHead(404)
          return res.end()
        }
        return transport.handlePostMessage(req, res, await bodyOf(req))
      }
      res.writeHead(404)
      res.end()
    })().catch((error) => {
      res.writeHead(500)
      res.end(String(error))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  state.close = () =>
    new Promise((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  return state
}
