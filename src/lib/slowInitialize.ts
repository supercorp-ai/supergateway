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

/**
 * Times one server process's first initialize, from when it is written to the
 * process until its answer, and calls `slow` if that took too long. Only the
 * process's own time counts: a client waiting for room under maxProcesses, a
 * hook, or the network to a remote server is not the server starting. Without
 * `slow`, it does nothing.
 */
export function initializeWatch(
  slow?: (ms: number) => void,
  now: () => number = () => Date.now(),
) {
  let id: unknown
  let sent = 0
  let done = slow === undefined
  return {
    /** A message written to the process. */
    asked(message: object) {
      if (done || id !== undefined) return
      if ((message as { method?: unknown }).method !== 'initialize') return
      id = (message as { id?: unknown }).id
      sent = now()
    },
    /** A message the process wrote, as parsed: any JSON value. */
    answered(message: unknown) {
      if (done || id === undefined) return
      // Object() lets a line that is a bare number or string be read too.
      const said = Object(message) as { id?: unknown }
      if ('method' in said || said.id !== id) return
      done = true
      const took = now() - sent
      if (took > SLOW_INITIALIZE_MS) slow!(took)
    },
  }
}
