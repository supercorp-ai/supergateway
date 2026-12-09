import type { TestContext } from 'node:test'

/**
 * The timers a source file sets (`from` matches its path in a stack), still
 * pending: neither run nor cleared. A timer left pending after what set it
 * is done holds the process up, and whatever it closes over, until it runs.
 */
export function pendingTimers(t: TestContext, from: RegExp) {
  const pending = new Set<unknown>()
  const set = globalThis.setTimeout
  const clear = globalThis.clearTimeout
  t.mock.method(globalThis, 'setTimeout', ((
    callback: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    const { stackTraceLimit } = Error
    Error.stackTraceLimit = 30
    const own = from.test(new Error().stack ?? '')
    Error.stackTraceLimit = stackTraceLimit
    const timer = set(() => {
      pending.delete(timer)
      callback(...args)
    }, ms)
    if (own) pending.add(timer)
    return timer
  }) as typeof setTimeout)
  t.mock.method(globalThis, 'clearTimeout', ((
    timer?: Parameters<typeof clearTimeout>[0],
  ) => {
    pending.delete(timer)
    clear(timer)
  }) as typeof clearTimeout)
  return pending
}
