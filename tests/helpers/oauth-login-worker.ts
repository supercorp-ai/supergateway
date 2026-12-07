// A process signing in to a grant the test also signs in to: node --import
// tsx oauth-login-worker.ts <dir> <server json> <resource>. Prints each
// prompt as a line of JSON, then the result as one, and nobody opens its
// browser: the test signs in at the address it prints.
import { login } from '../../src/lib/oauthLogin.js'
import { FileOAuthStorage } from '../../src/lib/oauthStorage.js'

const [dir, server, resource] = process.argv.slice(2)
const described = JSON.parse(server)
for (const field of Object.keys(described))
  if (field.endsWith('Endpoint')) described[field] = new URL(described[field])
const result = await login({
  storage: new FileOAuthStorage(dir, { lock: { poll: 5 } }),
  record: {
    kind: 'grant',
    key: { principal: 'local', issuer: described.issuer, resource },
  },
  server: described,
  clientSettings: { clientId: 'gw' },
  method: 'browser',
  resource,
  scope: 'read',
  onPrompt: (prompt) =>
    void process.stdout.write(`${JSON.stringify(prompt)}\n`),
  openBrowser: async () => false,
})
process.stdout.write(`${JSON.stringify({ result })}\n`)
