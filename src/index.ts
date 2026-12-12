#!/usr/bin/env node
/**
 * index.ts
 *
 * Run MCP stdio servers over SSE, convert between stdio, SSE, WS.
 *
 * Usage:
 *   # stdio→SSE
 *   npx -y supergateway --stdio "npx -y @modelcontextprotocol/server-filesystem /" \
 *                       --port 8000 --baseUrl http://localhost:8000 --ssePath /sse --messagePath /message
 *
 *   # SSE→stdio
 *   npx -y supergateway --sse "https://mcp-server-ab71a6b2-cd55-49d0-adba-562bc85956e3.supermachine.app"
 *
 *   # stdio→WS
 *   npx -y supergateway --stdio "npx -y @modelcontextprotocol/server-filesystem /" --outputTransport ws
 *
 *   # Streamable HTTP→stdio
 *   npx -y supergateway --streamableHttp "https://mcp-server.example.com/mcp"
 */

// First, so that every module after it finds `crypto` on Node 18 too.
import './lib/webCrypto.js'
import { readFileSync } from 'node:fs'
import { hideBin } from 'yargs/helpers'
import { parseCli, unknownArguments } from './cli.js'
import { getLogger } from './lib/getLogger.js'
import { invocation } from './invocation.js'
import { isOAuthCommand } from './loginArguments.js'
import { type Host, isOnStdio, launch, prepare } from './launch.js'
import { exitWithError } from './exits.js'
import { watchProcess } from './lib/exitWithProcess.js'
import { onSignals, requestShutdown } from './lib/onSignals.js'

/**
 * `supergateway oauth login …` and `supergateway oauth logout …`
 * (isOAuthCommand says when a command line is one; `args` are the words
 * after `oauth`). Its locks are let go on the way out, as the
 * gateway's are: the process exits through `process.exit`, after a signal
 * too. A first signal cancels a login under way; a second does not wait for
 * it.
 */
async function account(args: string[]) {
  const { runOAuthCommand } = await import('./loginCommand.js')
  const controller = new AbortController()
  ;(['SIGINT', 'SIGTERM', 'SIGHUP'] as const).forEach((signal) =>
    process.on(signal, () => {
      // Through process.exit, so the 'exit' handlers still let the locks go.
      if (controller.signal.aborted) process.exit(1)
      controller.abort(new Error(`Caught ${signal}`))
    }),
  )
  const code = await runOAuthCommand(args, {
    env: process.env,
    stdin: process.stdin,
    stderr: process.stderr,
    readFile: (path) => readFileSync(path, 'utf8'),
    signal: controller.signal,
  })
  // What it said is written out first: a pipe may still be taking it.
  await new Promise<void>((resolve) =>
    process.stderr.write('', () => resolve()),
  )
  process.exit(code)
}

async function main() {
  const args = hideBin(process.argv)
  if (isOAuthCommand(args)) return account(args.slice(1))
  const cli = parseCli(args)
  const cliLogger = getLogger({
    logLevel: cli.logLevel,
    logFormat: cli.logFormat,
    outputTransport: cli.outputTransport as string,
  })
  // Warned, never refused: a refusal would stop deployments that start today.
  for (const warning of unknownArguments(args, cli)) cliLogger.error(warning)
  const run = invocation(args, cli, cliLogger)
  // Let Node drain both pipes after --printConfig or --checkConfig.
  // An immediate process.exit can leave the reader with a partial report.
  if (!run) return
  // The gateway-wide settings, which every entry's command line carries alike.
  const argv = 'argv' in run ? run.argv : run.servers[0].argv
  // No log line goes to stdout while it carries an entry's MCP messages.
  const logsBesideStdio = 'servers' in run && run.servers.some(isOnStdio)
  const loggerFor = (server?: string, logLevel = argv.logLevel) =>
    getLogger({
      logLevel,
      logFormat: argv.logFormat,
      outputTransport: logsBesideStdio
        ? 'stdio'
        : (argv.outputTransport as string),
      server,
    })
  const logger = argv === cli ? cliLogger : loggerFor()
  const host: Host = {
    fail: exitWithError,
    registerShutdown: (cleanup, drainStdin) =>
      onSignals({ logger, cleanup, drainStdin }),
    // Alone, the bridge is the process: it exits at once. Beside other
    // servers it stops them too, as a signal does.
    bridgeExited: (code, server) =>
      server === undefined
        ? process.exit(code)
        : requestShutdown(`${server} on stdio stopped. Exiting...`, code),
  }
  const prepared = prepare(
    run,
    argv,
    { env: process.env, readFile: (path) => readFileSync(path, 'utf8') },
    { logger, loggerFor, warn: loggerFor(undefined, 'info').error },
    host,
  )
  try {
    await launch(prepared, host)
  } catch (err) {
    logger.error('Fatal error:', err)
    process.exit(1)
  }

  // Started only now: the gateway has registered its shutdown, so a launcher
  // that is already gone stops its children rather than skipping them.
  const { pid } = prepared.checked
  if (pid !== undefined)
    watchProcess(pid, {
      logger,
      onExit: () => requestShutdown(`Process ${pid} exited. Exiting...`),
    })
}

// `main` catches everything it can reach and exits non-zero, so this promise
// cannot reject: the handler that used to sit here could never run. `void`
// records that the floating promise is deliberate.
void main()
