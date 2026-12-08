import { isIP } from 'node:net'

/**
 * Whether a host name is this machine: 127/8, ::1 or localhost. Where OAuth
 * may use plain http. Apart from oauthHttp.ts, which is loaded only with
 * OAuth, so that a config is checked by the very rule its requests meet.
 */
export function isLoopback(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (host.toLowerCase() === 'localhost') return true
  if (isIP(host) === 4) return host.startsWith('127.')
  return isIP(host) === 6 && host === '::1'
}
