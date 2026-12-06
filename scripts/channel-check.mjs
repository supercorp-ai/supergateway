#!/usr/bin/env node
// Check one installed supergateway, however it was installed (npm, Docker,
// Homebrew, winget, Scoop), for the scheduled channel health workflow
// (.github/workflows/channels.yaml):
//
// 1. `<command> --version` prints the version expected (npm `latest`).
// 2. A real MCP session through it: the gateway starts a small stdio MCP
//    server, written to <work-dir>, and serves it over stateful Streamable
//    HTTP; a client initializes, and a tool call comes back with its answer.
//
// The server runs on `node`, which every channel's runner and image has.
// `{port}` in the command becomes the port the gateway is to listen on, so a
// Docker image can publish it; it sees <work-dir> by mounting it at the same
// path. The command is all that differs between channels:
//
//   node scripts/channel-check.mjs 4.4.0 "$dir" supergateway
//   node scripts/channel-check.mjs 4.4.0 "$dir" docker run --rm \
//     -p {port}:{port} -v "$dir:$dir" supercorp/supergateway:latest
//
// It also says which version a channel should serve, given the one it
// serves and when npm's `latest` was published (see expectedVersion).
//
// Usage: node scripts/channel-check.mjs <version> <work-dir> <command> [args...]
//        node scripts/channel-check.mjs --expected <served> <npm latest> \
//          <its publish time> <grace hours>
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// A stdio MCP server with one tool, on nothing but Node: what the gateway
// under test serves.
export const serverSource = `import { createInterface } from 'node:readline'
const reply = (id, result) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize')
    return reply(id, {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'channel-check', version: '1.0.0' },
    })
  if (method === 'tools/list')
    return reply(id, {
      tools: [
        {
          name: 'add',
          inputSchema: {
            type: 'object',
            properties: { a: { type: 'number' }, b: { type: 'number' } },
          },
        },
      ],
    })
  if (method === 'tools/call') {
    const { a, b } = params.arguments
    return reply(id, { content: [{ type: 'text', text: a + ' + ' + b + ' = ' + (a + b) }] })
  }
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: method } }) + '\\n',
  )
})
`

const protocolVersion = '2025-03-26'

export const freePort = () =>
  new Promise((done) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => done(port))
    })
  })

// Runs a command to its end: its exit code and what it printed.
export function run(command, args) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.once('error', fail)
    child.once('close', (code) => done({ code, stdout, stderr }))
  })
}

export async function checkVersion(expected, [command, ...args]) {
  const { code, stdout, stderr } = await run(command, [...args, '--version'])
  const served = stdout.trim()
  if (code !== 0 || served !== expected)
    throw new Error(
      `--version printed ${JSON.stringify(served)} (exit ${code}), expected ${expected}\n${stderr}`,
    )
  console.log(`ok: --version is ${expected}`)
}

async function post(port, body, headers) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  })
  const text = await response.text()
  if (!response.ok)
    throw new Error(`${body.method}: HTTP ${response.status} ${text}`)
  return { response, text }
}

// The exchange a client has with a gateway listening on `port`.
export async function session(port) {
  const { response, text } = await post(port, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'channel-check', version: '1.0.0' },
    },
  })
  if (!text.includes('"name":"channel-check"'))
    throw new Error(`initialize: no serverInfo from the server: ${text}`)
  const headers = {
    'mcp-session-id': response.headers.get('mcp-session-id'),
    'mcp-protocol-version': protocolVersion,
  }
  await post(
    port,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    headers,
  )
  const call = await post(
    port,
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'add', arguments: { a: 2, b: 3 } },
    },
    headers,
  )
  if (!call.text.includes('2 + 3 = 5'))
    throw new Error(`tools/call: not the tool's answer: ${call.text}`)
  console.log('ok: an MCP session initializes and calls a tool')
}

// Starts the gateway on `port`, waits until it listens, and runs the
// session. Fails at once if the gateway exits, and after `timeout` if it
// never listens.
export async function checkSession(
  [command, ...args],
  workDir,
  port,
  timeout = 60000,
) {
  mkdirSync(workDir, { recursive: true })
  const server = join(workDir, 'channel-check-server.mjs')
  writeFileSync(server, serverSource)
  const child = spawn(
    command,
    [
      ...args,
      '--stdio',
      `node "${server}"`,
      '--port',
      String(port),
      '--outputTransport',
      'streamableHttp',
      '--stateful',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const exited = new Promise((done) => child.once('close', done)).then(
    (code) => {
      throw new Error(`the gateway exited (${code}) before the session ended`)
    },
  )
  exited.catch(() => {})
  const deadline = Date.now() + timeout
  const listening = async () => {
    for (;;) {
      try {
        // Any answer at all: it is listening.
        await fetch(`http://127.0.0.1:${port}/`)
        return
      } catch (error) {
        if (Date.now() > deadline)
          throw new Error(`nothing listened on ${port}: ${error.message}`)
        await new Promise((done) => setTimeout(done, 250))
      }
    }
  }
  try {
    await Promise.race([exited, listening().then(() => session(port))])
  } catch (error) {
    error.message += `\n--- the gateway's stderr ---\n${stderr}`
    throw error
  } finally {
    child.kill()
  }
}

// The version a channel should serve. Every channel but npm follows npm's
// `latest` some time after it is published (an image build, a bot's pull
// request, a moderator's review), so for `graceHours` after that the version
// it serves is taken as it is, and checked like any other.
export function expectedVersion(
  [served, latest, publishedAt, graceHours],
  now = Date.now(),
) {
  if (served === latest) return latest
  const hours = (now - Date.parse(publishedAt)) / 3600000
  if (hours < Number(graceHours)) {
    console.error(
      `Serves ${served}; npm latest ${latest} was published ${Math.floor(hours)} hours ago, within the ${graceHours} hours this channel has to follow it.`,
    )
    return served
  }
  throw new Error(
    `Serves ${served}, but npm latest is ${latest}, published ${Math.floor(hours)} hours ago.`,
  )
}

const usage = `Usage: node scripts/channel-check.mjs <version> <work-dir> <command> [args...]
       node scripts/channel-check.mjs --expected <served> <npm latest> <its publish time> <grace hours>`

export async function main(argv) {
  if (argv[0] === '--expected' && argv.length === 5)
    return console.log(expectedVersion(argv.slice(1)))
  const [version, workDir, ...given] = argv
  if (!given.length || version.startsWith('-')) throw new Error(usage)
  const port = await freePort()
  const command = given.map((arg) => arg.replaceAll('{port}', String(port)))
  await checkVersion(version, command)
  await checkSession(command, workDir, port)
}

// Run directly (on Windows too, where argv[1] is a C:\ path).
if (
  process.argv
    .slice(1, 2)
    .some((path) => pathToFileURL(path).href === import.meta.url)
)
  await main(process.argv.slice(2)).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
