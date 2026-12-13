/**
 * The gateway's own logger. The library exports only `info` and `error`
 * (api.ts): `event` is the gateway's, never a caller's.
 */
export interface Logger {
  info: (...args: any[]) => void
  error: (...args: any[]) => void
  /**
   * A line a program reads, such as `listening`: `msg` is the line a person
   * reads, and `data` what a program needs. Only the JSON format has it; any
   * other logger gets `msg` through `info`, exactly as before.
   */
  event?: (name: string, msg: string, data: Record<string, unknown>) => void
}
