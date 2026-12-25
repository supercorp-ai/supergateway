## Setup

Install Node.js v24 using nvm. After checking out the repository, run:

```bash
nvm install 24
nvm use 24
npm install

# Build

Compile the TypeScript sources before running tests:

npm run build
```

## Running tests

Run the test suite with Node's test runner and ts-node to enable mocks:

```bash
npm run test
```

The `tests/helpers/mock-mcp-server.js` script provides a lightweight local MCP
server used during tests so everything runs offline. All tests should pass
without external downloads.

If network-dependent commands (like `npx -y @modelcontextprotocol/server-*`) fail, check network access.

## Changes existing users would notice

Most projects run `npx supergateway` or a Docker name with no version, so a
release reaches them at their next start. The side-by-side checks compare this
build with the latest release and fail on any difference:

```bash
npm run test:versions   # a client that behaves, against every release
npm run test:setups     # the setups people run, and clients that misbehave
```

- When one fails, keep the old behaviour. A test that was there before the
  change is right until the maintainer says otherwise.
- A difference goes in `tests/crossVersion.intended.ts` only if the maintainer
  wants it. It also needs the maintainer's `approved <code>` comment on the
  pull request. An agent never writes that comment, whoever's login it has.
