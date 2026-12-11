// Starts a gateway with the library, imported by the package's own name as a
// dependent would, on this process's stdio: node api-start.mjs '<flags>'.
// It never exits on its own account: the process ends only once the gateway
// has closed and left nothing running, which is what the tests check.
import { startSupergateway } from 'supergateway'

const logger = { info() {}, error: (...args) => console.error(...args) }
// HOOKS=1: an onMessage that says what it sees, on stderr, and refuses a
// call to the tool named "denied".
const hooks = process.env.HOOKS
  ? {
      onMessage: ({ server, direction, message }) => {
        console.error(
          `hook ${server} ${direction} ${message.method ?? `answer ${message.id}`}`,
        )
        if (message.params?.name === 'denied')
          return { refuse: { code: -32010, message: 'Not on your plan' } }
      },
    }
  : {}
// LOGINS=1: an onLogin that says each login, on stderr.
const logins = process.env.LOGINS
  ? { onLogin: (login) => console.error(`login ${JSON.stringify(login)}`) }
  : {}
// CLOSE_AT_ONCE=1: closed by close() as soon as it starts, saying how many
// 'end' listeners stdin had before it started and has after it closed.
const endListeners = () => process.stdin.listenerCount('end')
const before = endListeners()
// READER=1: the caller reads stdin too, and says each line it reads.
if (process.env.READER)
  process.stdin.on('data', (chunk) =>
    console.error(`read ${String(chunk).trimEnd()}`),
  )
const gateway = await startSupergateway(JSON.parse(process.argv[2]), {
  logger,
  ...hooks,
  ...logins,
})
console.error(`started ${JSON.stringify(gateway.servers)}`)
if (process.env.CLOSE_AT_ONCE) {
  await gateway.close()
  console.error(`end listeners ${before} ${endListeners()}`)
}
// STATUS_AFTER_MS: its status, that long after it started.
if (process.env.STATUS_AFTER_MS)
  setTimeout(
    () => console.error(`status ${JSON.stringify(gateway.status())}`),
    Number(process.env.STATUS_AFTER_MS),
  ).unref()
// CLOSE=1: the caller closes it at once, with stdin still open.
if (process.env.CLOSE) await gateway.close()
await gateway.closed
console.error('closed')
