import { setTimeout as delay } from 'node:timers/promises'

/**
 * Whether a file operation failed only because, on Windows, another process
 * (a virus scanner, an indexer, a reader of the same tokens) had the file
 * open for a moment. Elsewhere these codes mean what they say: permanent.
 */
export const busy = (error: unknown) =>
  process.platform === 'win32' &&
  ['EPERM', 'EACCES', 'EBUSY'].includes(
    (error as NodeJS.ErrnoException).code ?? '',
  )

/**
 * Runs `operation`, again while it fails only for being busy, for up to
 * `budget` ms in all, waiting a little longer each time. Scanners can hold a
 * new file for seconds; graceful-fs waits up to a minute for the same reason.
 */
export async function untilFree<T>(
  operation: () => Promise<T>,
  budget: number,
): Promise<T> {
  const started = Date.now()
  for (let pause = 10; ; pause = Math.min(pause * 2, 250)) {
    try {
      return await operation()
    } catch (error) {
      if (!busy(error) || Date.now() - started >= budget) throw error
      await delay(pause)
    }
  }
}

/**
 * `untilFree` for code that cannot wait for the event loop, such as what a
 * process does on its way out: the same retries, waited out in place.
 */
export function untilFreeSync<T>(operation: () => T, budget: number): T {
  const started = Date.now()
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  for (let pause = 10; ; pause = Math.min(pause * 2, 250)) {
    try {
      return operation()
    } catch (error) {
      if (!busy(error) || Date.now() - started >= budget) throw error
      Atomics.wait(sleeper, 0, 0, pause)
    }
  }
}
