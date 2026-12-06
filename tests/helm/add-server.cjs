// A dependency-free MCP server over stdio with one tool, `add`, as
// tests/helpers/mock-mcp-server.js has. The chart test runs it in the image,
// which has Node but not this repository's tests or the packages they import,
// so scripts/helm-chart-proof.sh puts this file's text in the config as
// `node -e <text>`. No template literals: the gateway would read their
// dollar-brace as a variable to substitute.
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const answers = {
  initialize: (params) => ({
    protocolVersion: params.protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: 'chart-test', version: '1.0.0' },
  }),
  ping: () => ({}),
  'tools/list': () => ({
    tools: [
      {
        name: 'add',
        inputSchema: {
          type: 'object',
          properties: { a: { type: 'number' }, b: { type: 'number' } },
        },
      },
    ],
  }),
  'tools/call': ({ arguments: { a, b } }) => ({
    content: [
      {
        type: 'text',
        text: 'The sum of ' + a + ' and ' + b + ' is ' + (a + b) + '.',
      },
    ],
  }),
}
require('node:readline')
  .createInterface({ input: process.stdin })
  .on('line', (line) => {
    const { id, method, params } = JSON.parse(line)
    if (id === undefined) return
    const answer = answers[method]
    send(
      answer
        ? { id, result: answer(params) }
        : {
            id,
            error: { code: -32601, message: 'Method not found: ' + method },
          },
    )
  })
