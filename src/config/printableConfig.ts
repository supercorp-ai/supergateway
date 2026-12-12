import type { Config, EndpointOptions, InnerServer } from './configFile.js'
import { redactQuery } from '../lib/urlCredentials.js'
import { isSensitiveHeader } from '../lib/headers.js'
import { PROCESS_KEYS } from './configKeys.js'
import { plainOAuthValue } from './oauthSettings.js'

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
  // The file may also be used by a client with its own oauth format.
  const oauth = (written: unknown) => {
    if (!redact || written === null || typeof written === 'boolean')
      return written
    if (typeof written !== 'object' || Array.isArray(written))
      return '<redacted>'
    return Object.fromEntries(
      Object.entries(written).map(([key, value]) => [
        key,
        plainOAuthValue(key, value) ? value : '<redacted>',
      ]),
    )
  }
  const options = (o: EndpointOptions) => {
    const out: Record<string, unknown> = { ...o }
    if (o.apiKey) out.apiKey = o.apiKey.map(hidden)
    if (o.oauth2Bearer) out.oauth2Bearer = hidden(o.oauth2Bearer)
    if (o.headers) out.headers = redactMap(o.headers)
    const secret = o.jwt?.oidc?.clientSecret
    if (secret)
      out.jwt = {
        ...o.jwt,
        oidc: { ...o.jwt!.oidc, clientSecret: hidden(secret) },
      }
    return out
  }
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
    if (s.oauthAsWritten !== undefined) out.oauth = oauth(s.oauthAsWritten)
    if (s.toolPrefix) out.toolPrefix = s.toolPrefix
    if (s.tools) out.tools = s.tools
    if (s.toolNames) out.toolNames = s.toolNames
    // A combined server's own process settings.
    PROCESS_KEYS.forEach((key) => {
      if (s[key] !== undefined) out[key] = s[key]
    })
    return out
  }
  const entries = Object.fromEntries(
    config.entries.map(
      ({ name, path, server: s, oauth: _, oauthAsWritten, ...rest }) => [
        name,
        {
          ...('members' in s
            ? {
                mcpServers: Object.fromEntries(
                  s.members.map(({ name: member, ...m }) => [
                    member,
                    server(m),
                  ]),
                ),
              }
            : server(s)),
          ...(path === `/${name}` ? {} : { path }),
          ...options(rest),
          ...(oauthAsWritten !== undefined && { oauth: oauth(oauthAsWritten) }),
        },
      ],
    ),
  )
  return {
    ...config.gateway,
    ...options(config.defaults),
    ...(config.oauthAsWritten !== undefined && {
      oauth: oauth(config.oauthAsWritten),
    }),
    mcpServers: entries,
  }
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
