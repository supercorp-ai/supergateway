// A server for the process-supply tests: it answers initialize with its own
// process id (as serverInfo.version) and the client name it was given, and
// tools/call by name:
//   ping  answered at once
//   hang  never answered
//   ask   asks the client roots/list, then answers once the client does
//   chat  answers, then 100 ms later says a notification and asks a request,
//         as a server talking while its process is kept idle
//   crash exits without answering
//   noisy answers, then at once and 100 ms later says what is not a message
//         (a line that is not JSON, stderr, a bare JSON object) and a
//         notification
//   handshakes  answers how many initialize requests and
//         notifications/initialized it has had, as "<initialize> <initialized>"
// A ping is answered with its process id in the result's _meta, so a test
// can tell the server's answer from the gateway's.
// A client named "refuse" has its initialize refused. With ASK_AT_START set,
// it asks the client roots/list as soon as it starts. With ONE_INITIALIZE
// set, a second initialize is refused, as many real servers do.
// A 2026-07-28 request is answered the same way.
import { createInterface } from 'node:readline'

const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
let asked
let initializes = 0
let initialized = 0
if (process.env.ASK_AT_START) send({ id: 'early', method: 'roots/list' })
const noise = () => {
  process.stdout.write('not json\n{"jsonrpc":"2.0"}\n')
  process.stderr.write('careful\n')
  send({ method: 'notifications/message', params: { level: 'info' } })
}
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params = {}, result } = JSON.parse(line)
  if (id !== undefined && method === undefined) {
    if (id === 'server-ask' && asked !== undefined) {
      send({
        id: asked,
        result: { content: [{ type: 'text', text: 'roots' }], roots: result },
      })
      asked = undefined
    }
    return
  }
  if (method === 'notifications/initialized') initialized++
  if (id === undefined) return
  if (method === 'initialize') initializes++
  if (method === 'initialize' && process.env.ONE_INITIALIZE && initializes > 1)
    return send({ id, error: { code: -32600, message: 'already initialized' } })
  if (method === 'initialize' && params.clientInfo?.name === 'refuse')
    return send({ id, error: { code: -32602, message: 'refused' } })
  if (method === 'initialize')
    return send({
      id,
      result: {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: {
          name: params.clientInfo?.name ?? 'nobody',
          version: String(process.pid),
        },
      },
    })
  if (method === 'ping')
    return send({ id, result: { _meta: { pid: process.pid } } })
  if (method === 'tools/call') {
    const { name } = params
    if (name === 'hang') return
    if (name === 'handshakes')
      return send({
        id,
        result: {
          content: [{ type: 'text', text: `${initializes} ${initialized}` }],
        },
      })
    if (name === 'crash') process.exit(3)
    if (name === 'ask') {
      asked = id
      return send({ id: 'server-ask', method: 'roots/list' })
    }
    send({
      id,
      result: { content: [{ type: 'text', text: String(process.pid) }] },
    })
    if (name === 'noisy') {
      noise()
      setTimeout(noise, 100)
    }
    if (name === 'chat')
      setTimeout(() => {
        send({
          method: 'notifications/message',
          params: { level: 'info', data: 'idle' },
        })
        send({ id: 'idle-ask', method: 'roots/list' })
      }, 100)
    return
  }
  send({ id, result: {} })
})
