/**
 * What this build means to do differently from a released version, as
 * `crossVersion.test.ts` observes it: both sides, and why.
 *
 * By version, then by the group the test compares, then by what was
 * observed. An entry that no longer differs fails the test, so this stays
 * the list of what a client of that version would notice.
 */
export interface Intended {
  /** What the released version answered. */
  was: unknown
  /** What this build answers. */
  now: unknown
  /** The pull request, and the reason in a sentence. */
  why: string
}

// A server's own error code reached a bridge's client rewritten as an HTTP
// failure from 4.0.0 on. It arrives as the server sent it again.
const applicationError: Record<string, Intended> = {
  'tools/list': {
    was: {
      error: {
        code: -32000,
        message: 'MCP error -32000: HTTP 42: MCP error 42: quota exceeded',
        data: { retryAfter: 5 },
      },
    },
    now: {
      error: {
        code: 42,
        message: 'MCP error 42: quota exceeded',
        data: { retryAfter: 5 },
      },
    },
    why: '#273 (GW-036): a bridge passes an application error through with its own code, as 3.4.3 did.',
  },
}

const listenerWarnings: Record<string, Intended> = {
  'unauthenticated listener warnings': {
    was: { sse: 0, ws: 0, stateless: 0, stateful: 0 },
    now: { sse: 1, ws: 1, stateless: 1, stateful: 1 },
    why: '#360: a non-loopback listener serving MCP without an API key now warns once on stderr.',
  },
}

const browserWarnings: Record<string, Intended> = {
  'WebSocket warnings for web pages': {
    was: { sse: 0, ws: 0, stateless: 0, stateful: 0 },
    now: { sse: 0, ws: 1, stateless: 0, stateful: 0 },
    why: 'A WebSocket server with neither --cors nor an API key, which any web page can use, now warns once on stderr.',
  },
}

// A fresh install gives the MCP SDK @hono/node-server 2.x since 4.2.3, which
// sends an empty answer without a Content-Type. 4.2.3 as published already
// does; until then the lockfile kept 1.19, which sent text/plain.
const plain = 'text/plain; charset=UTF-8'
const stateful = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'Mcp-Session-Id',
  'x-team': 'core',
}
const emptyAnswer = (status: number, headers: Record<string, string>) => ({
  was: {
    status,
    headers: { 'content-type': plain, ...headers },
    sessionHeader: 'absent',
    body: '',
  },
  now: { status, headers, sessionHeader: 'absent', body: '' },
  why: '@hono/node-server 2.x, which a fresh install of 4.2.3 already has: an answer with no body has no Content-Type.',
})
const emptyAnswers: Record<string, Intended> = {
  'stateless: a notification': emptyAnswer(202, {
    'access-control-allow-origin': '*',
    'x-team': 'core',
  }),
  'stateful: initialized': emptyAnswer(202, stateful),
  'stateful: DELETE the session': emptyAnswer(200, stateful),
}

const anonymousWarning = {
  warnings: {
    was: 0,
    now: 1,
    why: '#434 suggests how to sign in once for a server requesting a token; #465 names --oauth first.',
  },
}

export const intended: Record<
  string,
  Record<string, Record<string, Intended>>
> = {
  '4.5.0': {
    'server processes': {
      "an unshared server's own minProcesses": {
        was: {
          refused: true,
          said: [
            'Error: <config>: mcpServers.unshared.minProcesses: Does not apply here: with "processSharing": "none" every client starts its own process, so none can be kept ready. Use "sequential" or "all"',
          ],
          'started before any client': {},
        },
        now: {
          refused: false,
          said: [],
          'started before any client': { unshared: 1 },
        },
        why: '#505: minProcesses set on an unshared server keeps spare processes ready, each for one client. It was refused, so no working file changes.',
      },
      'a server that takes 10.5 s to answer initialize: its warning': {
        was: [],
        now: [
          '[supergateway] WARNING: The MCP server took <n> s to answer initialize. Some clients give up sooner: Gemini, for one, drops a custom app whose server takes more than about <n> s, and says only that it had trouble connecting. A server started with npx may have been downloading it: install it, or pin its version. See https://github.com/supercorp-ai/supergateway/blob/main/docs/faq.md#a-client-says-it-had-trouble-connecting-or-gives-up-on-initialize',
        ],
        why: '#504: a server process that takes over 10 s to answer initialize is named in the log, with the usual fix. Logs only.',
      },
    },
  },
  '4.4.0': {
    mixed: {
      unlistedProxy: {
        was: 200,
        now: 403,
        why: '#408 checks opaque origins on loopback. A proxy listed in cors continues to work.',
      },
      port: {
        was: 'zero',
        now: 'bound',
        why: '#410 reports the port the OS assigned for --port 0.',
      },
      event: {
        was: undefined,
        now: 'listening',
        why: '#421 exposes the listener address and routes in JSON logs.',
      },
    },
    denials: anonymousWarning,
    clientRoot: anonymousWarning,
    clientEntry: anonymousWarning,
    'new flags': {
      oauth: {
        was: undefined,
        now: { clientId: 'wrapper', loginMethod: 'device' },
        why: '#441 recognizes OAuth flags for a remote server.',
      },
      warning: {
        was: '[supergateway] Ignored unknown option --oauth-client-id (see --help)\n[supergateway] Ignored unknown option --oauth-login-method (see --help)\n',
        now: '',
        why: '#441 recognizes the previously unknown flags.',
      },
    },
    'shared OAuth settings': {
      oauth: {
        was: undefined,
        now: { clientId: 'client', clientSecret: '<redacted>' },
        why: '#434 reads the shared oauth block and prints it with secrets hidden.',
      },
      clientValue: {
        was: undefined,
        now: '<redacted>',
        why: '#434 recognizes oauth. A client-owned value of unknown shape stays private.',
      },
      warning: {
        was:
          '[supergateway] Warning: Ignored oauth: it is a setting for the client app, not the gateway\n' +
          '[supergateway] Warning: Ignored mcpServers.remote.oauth: it is a setting for the client app, not the gateway\n',
        now: '',
        why: '#434 uses the settings for upstream sign-in, so the warning no longer applies.',
      },
    },
  },
  '4.1.0': {
    'command line': {
      ...listenerWarnings,
      ...browserWarnings,
      'sse: an option that does not exist, in the log': {
        was: [],
        now: ['[supergateway] Ignored unknown option --keepAlive (see --help)'],
        why: '#284: an option the gateway does not have is said to be ignored instead of dropped in silence. The gateway starts as before.',
      },
    },
    'application error through --sse': applicationError,
    'application error through --streamableHttp': applicationError,
    'HTTP answers': emptyAnswers,
  },
  '4.2.0': {
    'command line': { ...listenerWarnings, ...browserWarnings },
    'HTTP answers': emptyAnswers,
  },
  '4.2.1': {
    'command line': { ...listenerWarnings, ...browserWarnings },
    'HTTP answers': emptyAnswers,
  },
  '4.2.2': { 'command line': browserWarnings, 'HTTP answers': emptyAnswers },
}

/**
 * Clients that stop the whole gateway (tests/helpers/rude-clients.ts), here
 * as on the latest release: no difference, and not right either. One that
 * isn't here and stops it fails the test. Empty is how it should be.
 */
export const stopsTheGateway: string[] = []
