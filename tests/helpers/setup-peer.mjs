// The server behind the real setups and the badly behaved clients: it notes
// its process id in the file it is given, so a test can count the processes a
// gateway left running, and says what it was started with, so a command line
// that reaches it changed shows.
//
// Usage: node setup-peer.mjs <file> [anything else, repeated back]
import { appendFileSync } from 'node:fs'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'

const [file, ...rest] = process.argv.slice(2)
appendFileSync(file, `${process.pid}\n`)
process.stderr.write('setup-peer: ready\n')

const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')
const text = (value) => ({ content: [{ type: 'text', text: value }] })

createInterface({ input: process.stdin }).on('line', (line) => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (message?.id === undefined || !message.method) return
  const answer = (result) => send({ jsonrpc: '2.0', id: message.id, result })
  const refuse = (code, reason) =>
    send({ jsonrpc: '2.0', id: message.id, error: { code, message: reason } })
  if (message.method === 'initialize')
    return answer({
      protocolVersion: message.params?.protocolVersion ?? '2025-03-26',
      capabilities: { tools: {}, logging: {} },
      serverInfo: { name: 'setup-peer', version: '1.0.0' },
      instructions: 'Call echo.',
    })
  if (message.method === 'ping' || message.method === 'logging/setLevel')
    return answer({})
  if (message.method === 'tools/list')
    return answer({
      tools: [
        {
          name: 'echo',
          description: 'What the server was started with',
          inputSchema: { type: 'object' },
        },
        { name: 'fail', inputSchema: { type: 'object' } },
      ],
    })
  if (message.method === 'tools/call') {
    const { name, arguments: given = {} } = message.params ?? {}
    if (name === 'fail') return answer({ ...text('failed'), isError: true })
    if (name !== 'echo') return refuse(-32602, `Unknown tool: ${name}`)
    const said = JSON.stringify({
      args: rest,
      greeting: process.env.GREETING ?? null,
      cwd: basename(process.cwd()),
    })
    return setTimeout(() => answer(text(said)), given.ms ?? 0)
  }
  refuse(-32601, `Method not found: ${message.method}`)
})
