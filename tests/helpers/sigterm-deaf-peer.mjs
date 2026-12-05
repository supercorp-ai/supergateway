// A server that ignores SIGTERM, so only SIGKILL ends it: how long a stop
// waits before that is processStopTimeout. Answers every request.
import { createInterface } from 'node:readline'

process.on('SIGTERM', () => {})
setInterval(() => {}, 1 << 30)
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line)
  if (!('id' in message) || !message.method) return
  process.stdout.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: message.id,
      result:
        message.method === 'initialize'
          ? {
              protocolVersion: message.params.protocolVersion,
              capabilities: {},
              serverInfo: {
                name: 'sigterm-deaf',
                version: String(process.pid),
              },
            }
          : {},
    }) + '\n',
  )
})
