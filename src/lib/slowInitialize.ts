/**
 * How long a server may take to answer its initialize before the gateway says
 * so. Gemini's custom-app registration gives each initialize about 15 s and
 * then reports only that it "had trouble connecting" (#433); the server's
 * owner, who reads the gateway's log, is the one who can fix it.
 */
export const SLOW_INITIALIZE_MS = 10_000

/** The line logged when a server took `ms` to answer its initialize. */
export const slowInitializeWarning = (ms: number): string =>
  `WARNING: The MCP server took ${(ms / 1000).toFixed(1)} s to answer initialize. Some clients give up sooner: Gemini, for one, drops a custom app whose server takes more than about 15 s, and says only that it had trouble connecting. A server started with npx may have been downloading it: install it, or pin its version. See https://github.com/supercorp-ai/supergateway/blob/main/docs/faq.md#a-client-says-it-had-trouble-connecting-or-gives-up-on-initialize`
