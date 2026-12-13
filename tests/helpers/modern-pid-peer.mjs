// An official-SDK stdio server speaking 2026-07-28, whose `pid` tool says
// which process answered it.
import { McpServer } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

serveStdio(() => {
  const server = new McpServer({ name: 'modern-pid', version: '1.0.0' })
  server.registerTool('pid', {}, async () => ({
    content: [{ type: 'text', text: String(process.pid) }],
  }))
  return server
})
