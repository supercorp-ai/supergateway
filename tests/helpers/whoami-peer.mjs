// A peer that tells who it is: its PID and ENV_PEER_VALUE, in its
// initialize result's `instructions` and as the text of its `whoami` tool.
// Answers any request, of any protocol version, the same way; with --slow,
// its initialize answer takes a second, as a server slow to start; with
// --notify, it says something of its own before listing its tools.
import { createInterface } from 'node:readline'

const me = () =>
  JSON.stringify({
    pid: process.pid,
    value: process.env.ENV_PEER_VALUE ?? null,
  })

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (!('id' in message) || !message.method) return
  const result =
    message.method === 'initialize'
      ? {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'whoami-peer', version: '1.0.0' },
          instructions: me(),
        }
      : message.method === 'tools/list'
        ? { tools: [{ name: 'whoami', inputSchema: { type: 'object' } }] }
        : { content: [{ type: 'text', text: me() }] }
  const answer = () =>
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n',
    )
  // With --notify, a tools/list is preceded by a log message of its own.
  if (message.method === 'tools/list' && process.argv.includes('--notify'))
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/message',
        params: { level: 'info', data: 'listing' },
      }) + '\n',
    )
  if (message.method === 'initialize' && process.argv.includes('--slow'))
    setTimeout(answer, 1000)
  else answer()
})
