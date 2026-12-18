// A server that writes its name to a file as it starts, so a test can count
// the processes a gateway started and for which server, and that answers at
// once: `initialize`, `tools/list` with one tool, and `tools/call`, which
// takes the `ms` it is given.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [file, name] = process.argv.slice(2)
appendFileSync(file, `${name}\n`)
const reply = (message) => process.stdout.write(JSON.stringify(message) + '\n')

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (!('id' in message) || !message.method) return
  const answer = (result) => reply({ jsonrpc: '2.0', id: message.id, result })
  if (message.method === 'initialize')
    return answer({
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'counted-peer', version: '1.0.0' },
    })
  if (message.method === 'tools/list')
    return answer({
      tools: [{ name: 'hold', inputSchema: { type: 'object' } }],
    })
  if (message.method === 'tools/call')
    return setTimeout(
      () => answer({ content: [{ type: 'text', text: 'held' }] }),
      message.params?.arguments?.ms ?? 0,
    )
  answer({})
})
