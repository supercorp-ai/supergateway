import type { Config, EndpointOptions, InnerServer } from './configFile.js'
import { redactQuery } from '../lib/urlCredentials.js'
import { isSensitiveHeader } from '../lib/headers.js'
import { PROCESS_KEYS } from './configKeys.js'
import type { OAuthBlock } from './oauthSettings.js'

/**
 * The config as a file would write it, secrets redacted unless `redact` is
 * false (the library's `configOf`, whose caller gave the secrets).
 */
export function printableConfig(config: Config, redact = true): unknown {
  const hidden = (value: string) => (redact ? '<redacted>' : value)
  const redactMap = (map: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(map).map(([name, value]) => [
        name,
        isSensitiveHeader(name) ? hidden(value) : value,
      ]),
    )
  const options = (o: EndpointOptions) => {
    const out: Record<string, unknown> = { ...o }
    if (o.apiKey) out.apiKey = o.apiKey.map(hidden)
    if (o.oauth2Bearer) out.oauth2Bearer = hidden(o.oauth2Bearer)
    if (o.headers) out.headers = redactMap(o.headers)
    return out
  }
  // `oauth` as a file writes it, its secrets hidden: the top level's
  // defaults are in each entry's.
  const oauth = ({ settings }: OAuthBlock) => ({
    ...settings,
    ...(settings.clientSecret !== undefined && {
      clientSecret: hidden(settings.clientSecret),
    }),
    ...(settings.clientPrivateKey !== undefined && {
      clientPrivateKey: hidden(settings.clientPrivateKey),
    }),
  })
  const server = (s: Omit<InnerServer, 'name'>) => {
    const out = sourceFields(s.source, redact)
    // Every value: a secret goes by any name here (DATABASE_URL, PGPASS).
    if (s.env)
      out.env = Object.fromEntries(
        Object.entries(s.env).map(([name, value]) => [name, hidden(value)]),
      )
    if (s.cwd) out.cwd = s.cwd
    if (s.headers) out.headers = redactMap(s.headers)
    if (s.oauth2Bearer) out.oauth2Bearer = hidden(s.oauth2Bearer)
    if (s.toolPrefix) out.toolPrefix = s.toolPrefix
    if (s.tools) out.tools = s.tools
    if (s.toolNames) out.toolNames = s.toolNames
    if (s.oauth) out.oauth = oauth(s.oauth)
    // A combined server's own process settings.
    PROCESS_KEYS.forEach((key) => {
      if (s[key] !== undefined) out[key] = s[key]
    })
    return out
  }
  const entries = Object.fromEntries(
    config.entries.map(({ name, path, server: s, oauth: o, ...rest }) => [
      name,
      {
        ...('members' in s
          ? {
              mcpServers: Object.fromEntries(
                s.members.map(({ name: member, ...m }) => [member, server(m)]),
              ),
            }
          : server(s)),
        ...(path === `/${name}` ? {} : { path }),
        ...options(rest),
        ...(o && { oauth: oauth(o) }),
      },
    ]),
  )
  return { ...config.gateway, ...options(config.defaults), mcpServers: entries }
}

// What to run, or where to connect, as a file writes it.
function sourceFields(
  source: InnerServer['source'],
  redact: boolean,
): Record<string, unknown> {
  if (source.kind === 'command')
    return { command: source.command, args: source.args }
  if (source.kind === 'stdio') return { stdio: source.stdio }
  return {
    type: source.type,
    url: redact ? redactQuery(source.url) : source.url,
  }
}
