// A stdio MCP server that writes numbers JSON.parse would change, as text, and
// echoes each tools/call line exactly as it arrived (#482). It never parses
// and re-serializes what it sends, so what a client gets shows what the
// gateway did to the numbers on the way.
import { createInterface } from 'node:readline'

// Each kind of number, as a server might write it.
const SENT = `{
  "big": 9223372036854775807,
  "negativeBig": -9007199254740993,
  "spelled": 1.50,
  "upper": 1E-7,
  "long": 0.10000000000000000555,
  "small": 0.0000001,
  "whole": 1.0,
  "thousand": 1e3,
  "negativeZero": -0,
  "beyond": 1e400,
  "huge": 1000000000000000000000,
  "plain": 42,
  "list": [9007199254740993, 2.50]
}`

const write = (text) =>
  process.stdout.write(text.replace(/\s*\n\s*/g, '') + '\n')

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const message = JSON.parse(line)
  if (message.id === undefined || !message.method) return
  const id = JSON.stringify(message.id)
  if (message.method === 'initialize')
    return write(
      `{"jsonrpc":"2.0","id":${id},"result":{"protocolVersion":${JSON.stringify(message.params.protocolVersion)},"capabilities":{"tools":{}},"serverInfo":{"name":"exact-numbers","version":"1.0.0"}}}`,
    )
  if (message.method === 'tools/list')
    return write(
      `{"jsonrpc":"2.0","id":${id},"result":{"tools":[{"name":"echo","inputSchema":{"type":"object"}}]}}`,
    )
  if (message.method === 'tools/call')
    return write(
      `{"jsonrpc":"2.0","id":${id},"result":{"content":[{"type":"text","text":"ok"}],"sent":${SENT},"received":${line}}}`,
    )
  write(
    `{"jsonrpc":"2.0","id":${id},"error":{"code":-32601,"message":"Method not found"}}`,
  )
})
