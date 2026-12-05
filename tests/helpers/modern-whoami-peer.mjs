// An official-SDK stdio server speaking 2026-07-28, whose `whoami` tool says
// its ENV_PEER_VALUE: what the library's serverProcess hook gave it.
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

serveStdio(() => {
  const server = new McpServer({ name: 'modern-whoami', version: '1.0.0' })
  server.registerTool('whoami', {}, async () => ({
    content: [{ type: 'text', text: process.env.ENV_PEER_VALUE ?? 'none' }],
  }))
  return server
})
