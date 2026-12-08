import {
  spawn as spawnChild,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process'

// The environment the opener gets: the gateway's, less the client secret.
const openerEnv = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        name !== 'SUPERGATEWAY_OAUTH_CLIENT_SECRET' &&
        name !== 'SUPERGATEWAY_OAUTH_CLIENT_SECRET_FILE',
    ),
  )

export interface OpenBrowserOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  spawn?: (
    command: string,
    args: string[],
    options: SpawnOptions,
  ) => ChildProcess
}

/**
 * Asks the system to open `url` in the user's browser, and says whether it
 * could start the opener. It never throws for want of a browser (a server,
 * a container): whoever calls it shows the URL as well, always.
 *
 * - No shell: the URL is one argument, never parsed by one.
 * - http and https only: an authorization server could name another
 *   scheme, and an opener runs whatever handles it.
 * - The opener's output is ignored, so a terminal browser cannot take over
 *   the terminal (or the stdio of the MCP protocol).
 * - The OAuth client secret given in the environment is not passed on: the
 *   browser has no use for it.
 */
export function openBrowser(
  url: string,
  options: OpenBrowserOptions = {},
): Promise<boolean> {
  const target = new URL(url)
  if (target.protocol !== 'https:' && target.protocol !== 'http:')
    throw new Error(`Only http and https URLs are opened: ${target.protocol}`)
  const platform = options.platform ?? process.platform
  const [command, args] =
    platform === 'darwin'
      ? ['open', [target.href]]
      : platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', target.href]]
        : ['xdg-open', [target.href]]
  const spawn = options.spawn ?? spawnChild
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(command, args, {
        stdio: 'ignore',
        // Not ended with the gateway, nor tied to its console.
        detached: platform !== 'win32',
        windowsHide: true,
        env: openerEnv(options.env ?? process.env),
      })
    } catch {
      return resolve(false)
    }
    child.once('error', () => resolve(false))
    child.once('spawn', () => {
      child.unref()
      resolve(true)
    })
  })
}
