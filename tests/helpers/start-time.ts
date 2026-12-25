import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { listening, unusedPort } from './gateway-process.js'
import {
  JSON_HEADERS,
  countedServer,
  initializeBody,
  openStream,
} from './side-by-side.js'

const RUNS = 7

/** From starting the gateway to its server's first answer, in ms. */
async function firstAnswer(entry: string, flags: string[]) {
  const server = countedServer()
  const port = await unusedPort()
  const began = performance.now()
  const child = spawn(
    process.execPath,
    [entry, '--stdio', server.command, '--port', String(port), ...flags],
    { stdio: ['pipe', 'ignore', 'ignore'] },
  )
  try {
    await listening(port, '127.0.0.1')
    const stream = flags.length === 0 ? await openStream(port) : undefined
    const response = await fetch(
      `http://127.0.0.1:${port}${stream?.endpoint ?? '/mcp'}`,
      { method: 'POST', headers: JSON_HEADERS, body: initializeBody() },
    )
    let text = await response.text()
    if (stream) {
      await stream.until(() => stream.messages().length > 0)
      text = JSON.stringify(stream.messages())
      stream.leave()
    }
    if (!text.includes('setup-peer')) throw Error(`No answer: ${text}`)
    return performance.now() - began
  } finally {
    child.kill('SIGTERM')
    if (child.exitCode === null && child.signalCode === null)
      await once(child, 'exit')
  }
}

/** The median of each entry's starts, taken in turn, so both meet the same machine. */
export async function medianStart(entries: string[], flags: string[]) {
  const took = entries.map((): number[] => [])
  for (let run = 0; run < RUNS; run++)
    for (const [i, entry] of entries.entries())
      took[i].push(await firstAnswer(entry, flags))
  return took.map((all) =>
    Math.round(all.sort((a, b) => a - b)[Math.floor(RUNS / 2)]),
  )
}
