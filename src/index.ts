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
import type { AddressInfo } from 'node:net'
import { hideBin } from 'yargs/helpers'
import { readFileSync } from 'node:fs'
import { parseCli, unknownArguments } from './cli.js'
import { getLogger } from './lib/getLogger.js'
import {
  invocation,
  checkRun,
  keyedServers,
  announceStart,
} from './invocation.js'
import { isOnStdio, serveSeveral } from './startSeveral.js'
import { exitWithError } from './exits.js'
import { watchProcess } from './lib/exitWithProcess.js'
import { start } from './startOne.js'
import { requestShutdown } from './lib/onSignals.js'
import {
  browserWarning,
  unauthenticatedWarning,
} from './lib/unauthenticatedWarning.js'
import { corsOrigin } from './lib/corsOrigin.js'

async function main() {
  const args = hideBin(process.argv)
  const cli = parseCli(args)
  const cliLogger = getLogger({
    logLevel: cli.logLevel,
    logFormat: cli.logFormat,
    outputTransport: cli.outputTransport as string,
  })
  // Warned, never refused: a refusal would stop deployments that start today.
  for (const warning of unknownArguments(args, cli)) cliLogger.error(warning)
  const run = invocation(args, cli, cliLogger)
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
  for (const note of run.notes) logger.info(note)
  const checked = checkRun(run, argv, {
    env: process.env,
    readFile: (path) => readFileSync(path, 'utf8'),
  })
  if ('error' in checked)
    exitWithError(
      checked.server === undefined ? logger : loggerFor(checked.server),
      checked.error,
    )
  const { input, host, pid } = checked
  const servers = keyedServers(run, argv, logger, loggerFor, checked.apiKeys)
  announceStart(logger, run, argv, host, pid)

  // The listening servers without a key. Their warning goes to stderr even
  // when regular logs are off: it is the one line nobody should miss.
  const open = servers.filter(
    (server) => !isOnStdio(server) && server.apiKeys.length === 0,
  )
  const warn = loggerFor(undefined, 'info').error
  const warnUnauthenticated =
    open.length === 0
      ? undefined
      : (bound: AddressInfo) =>
          warn(
            unauthenticatedWarning(
              bound,
              'servers' in run ? open.map((server) => server.name) : undefined,
            ),
          )
  // The WebSocket servers any web page can use: no key, and no --cors.
  const browsable = open.filter(
    (server) =>
      server.argv.outputTransport === 'ws' &&
      !corsOrigin({ argv: server.argv }),
  )
  const warnBrowsers =
    browsable.length === 0
      ? undefined
      : () =>
          warn(
            browserWarning(
              'servers' in run
                ? browsable.map((server) => server.name)
                : undefined,
            ),
          )
  try {
    if ('servers' in run)
      await serveSeveral(
        servers,
        run.healthEndpoints,
        { port: argv.port, host, warnUnauthenticated, warnBrowsers },
        logger,
      )
    else
      await start(input, argv, logger, {
        host,
        apiKeys: servers[0].apiKeys,
        warnUnauthenticated,
        warnBrowsers,
      })
  } catch (err) {
    logger.error('Fatal error:', err)
    process.exit(1)
  }

  // Started only now: the gateway has registered its shutdown, so a launcher
  // that is already gone stops its children rather than skipping them.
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
