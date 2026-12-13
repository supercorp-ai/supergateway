// Runs one of the bridges dependents import by path, by the package's own
// name as a dependent would, on this process's stdio: node api-bridge.mjs
// <sse|http> <url> [authorization]. The root exports neither.
import { sseToStdio } from 'supergateway/dist/gateways/sseToStdio.js'
import { streamableHttpToStdio } from 'supergateway/dist/gateways/streamableHttpToStdio.js'

const [kind, url, authorization] = process.argv.slice(2)
const given = {
  headers: authorization ? { Authorization: authorization } : {},
  logger: { info() {}, error: (...args) => console.error(...args) },
}
if (kind === 'sse') await sseToStdio({ sseUrl: url, ...given })
else await streamableHttpToStdio({ streamableHttpUrl: url, ...given })
