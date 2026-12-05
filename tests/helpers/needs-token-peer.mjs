// The supply's test server, but one that needs credentials: without TOKEN
// in its env it exits at once, as a server given none would.
if (!process.env.TOKEN) {
  process.stderr.write('no TOKEN\n')
  process.exit(1)
}
await import('./supply-peer.mjs')
