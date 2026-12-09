import childProcess from 'node:child_process'

/**
 * How much memory a server uses, in MB: the resident memory of every process
 * it consists of. A server is often a wrapper (`npx`, `uvx`, a shell) with the
 * real server below it, so its own process alone would say little.
 *
 * On POSIX each server is started as the leader of its own process group, so
 * the group is the server. Windows has no groups: the server's descendants
 * are found by their parents. Undefined when it can't be told.
 */
export function memoryOf(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<number | undefined> {
  return platform === 'win32' ? windowsMemory(pid) : posixMemory(pid)
}

// A list of processes, or undefined if the command failed.
const run = (command: string, args: string[]) =>
  new Promise<string | undefined>((resolve) => {
    childProcess.execFile(
      command,
      args,
      { windowsHide: true, timeout: 10_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resolve(error ? undefined : String(stdout)),
    )
  })

const posixMemory = async (pid: number) => {
  const listing = await run('ps', ['-A', '-o', 'pid=,pgid=,rss='])
  return listing === undefined ? undefined : groupMemory(listing, pid)
}

/** The MB of the processes in group `pgid`, from `ps -o pid=,pgid=,rss=` (KB). */
export function groupMemory(listing: string, pgid: number) {
  let kb = 0
  let found = false
  // Never empty (a split string has a part): forEach, no zero-iteration case.
  listing.split('\n').forEach((line) => {
    const [, group, rss] = line.trim().split(/\s+/).map(Number)
    if (group !== pgid) return
    found = true
    kb += rss
  })
  return found ? Math.round(kb / 1024) : undefined
}

const windowsMemory = async (pid: number) => {
  const listing = await run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.WorkingSetSize)" }',
  ])
  return listing === undefined ? undefined : treeMemory(listing, pid)
}

/**
 * The MB of process `root` and its descendants, from lines of
 * `pid parentPid workingSetBytes`. A parent id Windows has reused for an
 * unrelated process is not followed: a child must have started after its
 * parent, which this listing can't tell, so it follows only what is below
 * `root` now, as taskkill /T does.
 */
export function treeMemory(listing: string, root: number) {
  const children = new Map<number, number[]>()
  const bytes = new Map<number, number>()
  listing.split('\n').forEach((line) => {
    const [pid, parent, size] = line.trim().split(/\s+/).map(Number)
    if (!Number.isFinite(pid) || !Number.isFinite(size)) return
    bytes.set(pid, size)
    // A process listed as its own parent (the System Idle Process) is its
    // own child here: visited once, as any loop is.
    children.set(parent, [...(children.get(parent) ?? []), pid])
  })
  if (!bytes.has(root)) return undefined
  let total = 0
  const seen = new Set<number>()
  const visit = [root]
  while (visit.length) {
    const pid = visit.pop()!
    if (seen.has(pid)) continue
    seen.add(pid)
    // Every process visited was listed: the root, then children of listed ones.
    total += bytes.get(pid)!
    visit.push(...(children.get(pid) ?? []))
  }
  return Math.round(total / (1024 * 1024))
}
