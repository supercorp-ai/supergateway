// Starts a gateway with the library, imported by the package's own name as a
// dependent would, on this process's stdio: node api-start.mjs '<flags>'.
// It never exits on its own account: the process ends only once the gateway
// has closed and left nothing running, which is what the tests check.
import { startSupergateway } from 'supergateway'

const logger = { info() {}, error: (...args) => console.error(...args) }
const gateway = await startSupergateway(JSON.parse(process.argv[2]), {
  logger,
})
console.error(`started ${JSON.stringify(gateway.servers)}`)
// STATUS_AFTER_MS: its status, that long after it started.
if (process.env.STATUS_AFTER_MS)
  setTimeout(
    () => console.error(`status ${JSON.stringify(gateway.status())}`),
    Number(process.env.STATUS_AFTER_MS),
  ).unref()
await gateway.closed
console.error('closed')
