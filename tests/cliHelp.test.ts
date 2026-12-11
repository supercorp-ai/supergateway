import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cli } from '../src/cliOptions.js'

// --help is part of the contract: every flag, what it says, its type, its
// choices and its default, exactly. A changed default would change what
// existing command lines do, so a change here must be on purpose.
const help = [
  'Options:',
  '  --version                Show version number  [boolean]',
  '  --stdio                  Command to run an MCP server over Stdio  [string]',
  '  --sse                    SSE URL to connect to  [string]',
  '  --streamableHttp         Streamable HTTP URL to connect to  [string]',
  '  --outputTransport        Transport for output. Default is "sse" when using --stdio and "stdio" when using --sse or --streamableHttp.  [string] [choices: "stdio", "sse", "ws", "streamableHttp"]',
  '  --port                   (stdio→SSE, stdio→WS) Port for output MCP server  [number] [default: 8000]',
  '  --host                   (stdio→SSE, stdio→WS, stdio→Streamable HTTP) Address to listen on, e.g. 127.0.0.1 or ::1. Defaults to every interface.  [string]',
  '  --baseUrl                (stdio→SSE) Base URL for output MCP server  [string] [default: ""]',
  '  --ssePath                (stdio→SSE) Path for SSE subscriptions  [string] [default: "/sse"]',
  '  --messagePath            (stdio→SSE, stdio→WS) Path for messages  [string] [default: "/message"]',
  '  --streamableHttpPath     (stdio→StreamableHttp) Path for StreamableHttp  [string] [default: "/mcp"]',
  '  --logLevel               Logging level  [choices: "debug", "info", "none"] [default: "info"]',
  '  --logFormat              Log line format: text (default) or json, one JSON object per line  [choices: "text", "json"] [default: "text"]',
  '  --cors                   Enable CORS. Use --cors with no values to allow all origins, or supply one or more allowed origins (e.g. --cors "http://example.com" or --cors "/example\\.com$/" for regex matching).  [array]',
  '  --healthEndpoint         One or more endpoints returning "ok", e.g. --healthEndpoint /healthz --healthEndpoint /readyz  [array] [default: []]',
  '  --toolPrefix             Put this before every tool name the server lists, e.g. --toolPrefix github_ turns "search" into "github_search". Clients call the tool by that name; the server still gets its own. Used as given: add your own separator  [string]',
  "  --tools                  Expose only these tools, by the server's own names, e.g. --tools search --tools get_issue. Other tools are left out of the list, and a call to one gets the error a server gives for a tool it doesn't have  [array]",
  '  --toolName               Give one tool another name: its own name, "=", and the name clients see, e.g. --toolName search=github_search. Repeat for several tools. The new name is used exactly as given (--toolPrefix applies to the other tools); a call by the old name gets the error a server gives for a tool it doesn\'t have  [array]',
  '  --healthCheck            What the health endpoints check: "gateway" (default) answers "ok" while the gateway is up; "server" also starts the MCP server, initializes and pings it, and answers 503 when it does not respond. The result is reused for 10s.  [choices: "gateway", "server"] [default: "gateway"]',
  '  --header                 Headers to be added to the request headers, e.g. --header "x-user-id: 123"  [array] [default: []]',
  '  --oauth2Bearer           Authorization header to be added, e.g. --oauth2Bearer "some-access-token" adds "Authorization: Bearer some-access-token"  [string]',
  '  --apiKey                 (stdio→SSE, stdio→WS, stdio→Streamable HTTP) Require clients to present this key, as `Authorization: Bearer <key>` or `X-API-Key: <key>`. Repeat for several keys. Also SUPERGATEWAY_API_KEY.  [array]',
  '  --apiKeyFile             (stdio→SSE, stdio→WS, stdio→Streamable HTTP) Read keys for --apiKey from this file, one per line. Also SUPERGATEWAY_API_KEY_FILE.  [string]',
  '  --stateful               Whether the server is stateful. Only supported for stdio→StreamableHttp.  [boolean] [default: false]',
  '  --sessionTimeout         Session timeout in milliseconds. Only supported for stateful stdio→StreamableHttp. Defaults to 30 minutes of idleness; a client that disconnects without terminating its session used to keep its child process alive forever.  [number]',
  '  --protocolVersion        MCP protocol version to use for auto-initialization when the request has no MCP-Protocol-Version header. Defaults to "2024-11-05" if not specified.  [string] [default: "2024-11-05"]',
  '  --config                 Read servers and settings from a JSON or JSONC file. It uses "mcpServers" like Claude Desktop, so one of those files works as-is. Gateway-wide flags (--port, --host, --logLevel, --logFormat, --exitWithProcess, --healthEndpoint, --apiKey, --apiKeyFile, --oauthDir) override it.  [string]',
  '  --printConfig            Print the config this command is equivalent to, secrets redacted, and exit  [boolean]',
  '  --checkConfig            Check the --config file and exit  [boolean]',
  "  --exitWithProcess        Shut down, stopping the MCP server, when process <pid> exits. Pass the launcher's PID (e.g. $$); it need not be the direct parent, so it works through npx. Checked about once a second.  [number]",
  '  --oauth                  (SSE→stdio, Streamable HTTP→stdio) Sign in to the remote server with OAuth when it answers 401, and keep the login in --oauthDir. Any --oauth<Field> flag turns it on. Not --oauth2Bearer, which sends a fixed token  [boolean]',
  '  --oauthClientId          OAuth: the client you registered with the server; without it, one is had by a client metadata document or registered  [string]',
  "  --oauthClientSecret      OAuth: the client's secret. Visible in the process list: prefer SUPERGATEWAY_OAUTH_CLIENT_SECRET or --oauthClientSecretFile  [string]",
  '  --oauthClientSecretFile  OAuth: a file holding the client secret, read when used. Also SUPERGATEWAY_OAUTH_CLIENT_SECRET_FILE  [string]',
  '  --oauthLoginMethod       OAuth: how the user signs in: auto (default), browser, print (open nothing; print the address) or device. supergateway oauth login also takes paste  [string]',
  '  --oauthScopes            OAuth: the scopes to ask for, separated by spaces  [string]',
  "  --oauthResource          OAuth: the resource to ask tokens for, if not the server's own; false to name none (Microsoft Entra)  [string]",
  '  --oauthCallbackPort      OAuth: the port of the default redirect URI; any free one unless set  [number]',
  '  --oauthDir               Where OAuth logins are kept: SUPERGATEWAY_OAUTH_DIR unless set, else a directory in your user config. Also beside --config  [string]',
  '  --jwtIssuer              (stdio→SSE, stdio→WS, stdio→Streamable HTTP) Let in clients with an access token (a JWT) from this issuer, beside or instead of --apiKey. Repeat for several  [string]',
  "  --jwtAudience            JWT: who tokens must be for (aud); the server's resource unless set. Repeat for several  [string]",
  '  --help                   Show help  [boolean]',
]

test('--help lists every flag with its description, type, choices and default', async () => {
  const printed = await cli([]).wrap(null).getHelp()
  assert.deepEqual(printed.split('\n'), help)
})

// The OAuth and JWT flags that take text keep it as text: a client id or a
// scope that looks like a number stays a string, and --oauthResource false
// is the word the login reads, not a boolean.
test('the OAuth and JWT text flags keep numbers and booleans as text', () => {
  const argv = cli([
    ...['--config', '1'],
    ...['--oauthClientId', '123'],
    ...['--oauthClientSecret', '456'],
    ...['--oauthClientSecretFile', '7'],
    ...['--oauthLoginMethod', '8'],
    ...['--oauthScopes', '9'],
    ...['--oauthResource', 'false'],
    ...['--oauthDir', '10'],
    ...['--jwtIssuer', '11'],
    ...['--jwtAudience', 'true'],
    ...['--oauthCallbackPort', '8080'],
    '--oauth',
  ]).parseSync()
  assert.deepEqual(
    {
      config: argv.config,
      oauthClientId: argv.oauthClientId,
      oauthClientSecret: argv.oauthClientSecret,
      oauthClientSecretFile: argv.oauthClientSecretFile,
      oauthLoginMethod: argv.oauthLoginMethod,
      oauthScopes: argv.oauthScopes,
      oauthResource: argv.oauthResource,
      oauthDir: argv.oauthDir,
      jwtIssuer: argv.jwtIssuer,
      jwtAudience: argv.jwtAudience,
      oauthCallbackPort: argv.oauthCallbackPort,
      oauth: argv.oauth,
    },
    {
      config: '1',
      oauthClientId: '123',
      oauthClientSecret: '456',
      oauthClientSecretFile: '7',
      oauthLoginMethod: '8',
      oauthScopes: '9',
      oauthResource: 'false',
      oauthDir: '10',
      jwtIssuer: '11',
      jwtAudience: 'true',
      oauthCallbackPort: 8080,
      oauth: true,
    },
  )
})
