// A process refreshing a grant the test also holds: node --import tsx
// oauth-grant-worker.ts <dir> <server json> <client json> <refused token>.
// Prints the access token it ends up with.
import { accessToken } from '../../src/lib/oauthGrant.js'
import { FileOAuthStorage } from '../../src/lib/oauthStorage.js'

const [dir, server, client, refused] = process.argv.slice(2)
const described = JSON.parse(server)
for (const field of Object.keys(described))
  if (field.endsWith('Endpoint')) described[field] = new URL(described[field])
const token = await accessToken(
  {
    storage: new FileOAuthStorage(dir, { lock: { poll: 5 } }),
    record: {
      kind: 'grant',
      key: { principal: 'local', issuer: described.issuer, resource: 'r' },
    },
    server: described,
    client: JSON.parse(client),
  },
  refused,
)
process.stdout.write(token)
