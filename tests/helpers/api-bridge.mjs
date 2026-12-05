// Runs one of the public bridges, imported by the package's own name as a
// dependent would, on this process's stdio: node api-bridge.mjs <sse|http>
// <url> [authorization]. With no authorization, the bridge gets its defaults.
import { sseToStdio, streamableHttpToStdio } from 'supergateway'

const [kind, url, authorization] = process.argv.slice(2)
const given = authorization
  ? {
      headers: { Authorization: authorization },
      logger: { info() {}, error: (...args) => console.error(...args) },
    }
  : {}
if (kind === 'sse') await sseToStdio({ sseUrl: url, ...given })
else await streamableHttpToStdio({ streamableHttpUrl: url, ...given })
