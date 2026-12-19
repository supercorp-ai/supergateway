import type { Cli, InputTransport } from './cli.js'
import type { Logger } from './types.js'
import { toolNamesOf, serverOf, writtenOf } from './serverOptions.js'
import type { BridgeLifecycle } from './lib/stdioBridge.js'
import { sseToStdio } from './gateways/sseToStdio.js'
import { headers } from './lib/headers.js'
import { streamableHttpToStdio } from './gateways/streamableHttpToStdio.js'
import { combinedToStdio } from './gateways/combinedToStdio.js'
import type { EntryOAuth } from './config/cliForEntry.js'
import { remotesOf } from './lib/redirects.js'
import { loginsOf } from './lib/serverStatus.js'

// A remote server bridged to stdio output.
const bridge = {
  sse: (argv: Cli, logger: Logger, lifecycle?: BridgeLifecycle) =>
    sseToStdio({
      sseUrl: argv.sse!,
      logger,
      headers: headers({ argv, logger }),
      toolNames: toolNamesOf(argv, logger),
      oauth: argv.signIn as EntryOAuth | undefined,
      written: writtenOf(argv),
      lifecycle,
    }),
  streamableHttp: (argv: Cli, logger: Logger, lifecycle?: BridgeLifecycle) =>
    streamableHttpToStdio({
      streamableHttpUrl: argv.streamableHttp!,
      logger,
      headers: headers({ argv, logger }),
      toolNames: toolNamesOf(argv, logger),
      oauth: argv.signIn as EntryOAuth | undefined,
      written: writtenOf(argv),
      lifecycle,
    }),
}

// A server on stdio output: servers combined as one, or a remote one bridged.
// The loader and the check above allow no other.
export const onStdio = async (
  input: InputTransport,
  argv: Cli,
  logger: Logger,
  lifecycle: BridgeLifecycle,
) => {
  if (argv.combined) {
    const source = serverOf(argv, logger)
    for (const remote of remotesOf(source)) remote.onLogin = lifecycle.login
    if (remotesOf(source).some((remote) => remote.oauth))
      lifecycle.signsIn!(() => loginsOf(source))
    combinedToStdio({
      ...source,
      // The library's message hook, on the combined server's peer.
      hooks: { message: lifecycle.message },
      logger,
      lifecycle,
    })
  } else await bridge[input as keyof typeof bridge](argv, logger, lifecycle)
}
