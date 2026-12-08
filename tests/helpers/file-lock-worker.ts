// A process taking a lock the test also takes: node --import tsx
// file-lock-worker.ts <mode> <lock> [...]. It says what it does on stdout,
// one word a line, so the test can follow it.
//
//   count <lock> <counter> <rounds>  increments a counter under the lock
//   hold <lock> <ms> <lease>         holds the lock for <ms>
//   zombie <lock> <lease>            holds it, and once resumed after being
//                                    stopped says whether it still has it
//   exit <lock>                      exits while holding it
//   exit-lost <lock>                 exits after another took it over
//   exit-gone <lock>                 exits after it was removed
//   exit-releasing <lock>            exits while letting it go
import { readFile, writeFile, appendFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { withFileLock } from '../../src/lib/fileLock.js'

const [mode, lock, ...rest] = process.argv.slice(2)
const say = (word: string) => process.stdout.write(`${word}\n`)

if (mode === 'count') {
  const [counter, rounds] = rest
  for (let round = 0; round < Number(rounds); round++)
    await withFileLock(
      lock,
      async () => {
        await appendFile(`${counter}.log`, `in ${process.pid}\n`)
        const now = Number(await readFile(counter, 'utf8'))
        await delay(5)
        await writeFile(counter, String(now + 1))
        await appendFile(`${counter}.log`, `out ${process.pid}\n`)
      },
      { poll: 5 },
    )
} else if (mode === 'hold') {
  const [ms, lease] = rest.map(Number)
  await withFileLock(
    lock,
    async ({ signal }) => {
      say('in')
      await delay(ms)
      say(signal.aborted ? 'lost' : 'out')
    },
    { lease, poll: 10 },
  )
} else if (mode === 'zombie') {
  const [lease] = rest.map(Number)
  await withFileLock(
    lock,
    async (held) => {
      say('in')
      // Stopped here by the test, for longer than the lease. On waking,
      // what it would do before sending a refresh token: ask.
      const started = Date.now()
      while (Date.now() - started < lease * 2) await delay(10)
      await held.check().then(
        () => say('still mine'),
        (error: Error) => say(`${error.name} ${held.signal.aborted}`),
      )
    },
    { lease, poll: 10 },
  )
} else if (mode === 'exit') {
  await withFileLock(lock, async () => {
    say('in')
    process.exit(0)
  })
} else if (mode === 'exit-lost') {
  await withFileLock(lock, async () => {
    await writeFile(join(lock, 'owner'), '{"id":"other","beat":0}')
    say('in')
    process.exit(0)
  })
} else if (mode === 'exit-gone') {
  await withFileLock(lock, async () => {
    await rm(lock, { recursive: true })
    say('in')
    process.exit(0)
  })
} else if (mode === 'exit-releasing') {
  await withFileLock(lock, async () => {
    say('in')
    // Exits once letting go has begun: its first step waits on the disk,
    // and this runs before the disk answers.
    setImmediate(() => process.exit(0))
  })
}
