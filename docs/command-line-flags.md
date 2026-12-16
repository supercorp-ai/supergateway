# Supergateway command-line flags: every option and default

Every flag of the `supergateway` command, with its default. `supergateway --help` prints the same list in short. The [README](../README.md) shows them in use.

- **`--stdio "command"`**: Command that runs an MCP server over stdio
- **`--sse "https://mcp-server-ab71a6b2-cd55-49d0-adba-562bc85956e3.supermachine.app"`**: SSE URL to connect to (SSE→stdio mode)
- **`--streamableHttp "https://mcp-server.example.com/mcp"`**: Streamable HTTP URL to connect to (StreamableHttp→stdio mode)
- **`--outputTransport stdio | sse | ws | streamableHttp`**: Output MCP transport (default: `sse` with `--stdio`, `stdio` with `--sse` or `--streamableHttp`). A remote server given with `--sse` or `--streamableHttp` can be served over `sse`, `ws` or `streamableHttp` too; see [Remote server → SSE, WS or Streamable HTTP](../README.md#remote-server--sse-ws-or-streamable-http)
- **`--port 8000`**: Port to listen on (stdio→SSE, stdio→WS or stdio→Streamable HTTP mode, default: `8000`)
- **`--host 127.0.0.1`**: Address to listen on, e.g. `127.0.0.1` or `::1` (`[::1]` also works) (stdio→SSE, stdio→WS or stdio→Streamable HTTP mode, default: every interface). `--baseUrl` does not control binding: only `--host` limits which addresses accept connections. Refused in SSE→stdio and Streamable HTTP→stdio mode, which listen on nothing
- **`--baseUrl "http://localhost:8000"`**: Base URL for SSE clients (stdio→SSE mode; optional)
- **`--ssePath "/sse"`**: Path for SSE subscriptions (stdio→SSE mode, default: `/sse`)
- **`--messagePath "/message"`**: Path for messages (stdio→SSE or stdio→WS mode, default: `/message`)
- **`--streamableHttpPath "/mcp"`**: Path for Streamable HTTP (stdio→Streamable HTTP mode, default: `/mcp`)
- **`--stateful`**: Run stdio→Streamable HTTP in stateful mode
- **`--sessionTimeout 60000`**: Session timeout in milliseconds (stateful stdio→Streamable HTTP mode only)
- **`--protocolVersion "2025-06-18"`**: Protocol version the gateway uses when it initializes the server itself and the client's request doesn't name one (stateless stdio→Streamable HTTP mode, default: `2024-11-05`)
- **`--header "x-user-id: 123"`**: Add one or more headers (stdio→SSE, stdio→Streamable HTTP, SSE→stdio, or Streamable HTTP→stdio mode; can be used multiple times). With a local server they go on the gateway's responses; with a remote one (`--sse`, `--streamableHttp`) they are sent to the remote server
- **`--oauth2Bearer "some-access-token"`**: Adds an `Authorization` header with the provided Bearer token
- **`--logLevel debug | info | none`**: Controls logging level (default: `info`). Use `debug` for more verbose logs, `none` to suppress all logs except the [startup warnings](../README.md#security).
- **`--logFormat text | json`**: Log line format (default: `text`). `json` writes one JSON object per line with `time`, `level`, `msg` and, when a log call carries values, `data`, for ELK and similar log pipelines. Logs go to the same streams as `text`, so stdio output still carries only MCP messages. Once the port is open, the line with `"event": "listening"` gives the bound port and each server's URL, so a script started with `--port 0` can read where to connect instead of parsing text (4.5.0):

  ```text
  {"time":"…","level":"info","msg":"Listening on port 51234","event":"listening","data":{"port":51234,"servers":[{"name":"default","path":"/","outputTransport":"sse","url":"http://localhost:51234/sse"}]}}
  ```

  For example: `supergateway --stdio "…" --port 0 --logFormat json | jq -r --unbuffered 'select(.event == "listening") | .data.servers[0].url'`

- **`--cors`**: Enable CORS (stdio→SSE or stdio→WS mode). Use `--cors` with no values to allow all origins, or supply one or more allowed origins (e.g. `--cors "http://example.com"` or `--cors "/example\\.com$/"` for regex matching). With origins, a web page from any other origin can't open a WebSocket either (`403`); clients that aren't browsers send no origin and are unaffected. Without `--cors` or a key, a page on another site in this machine's browser can't open a WebSocket to the gateway at a loopback address, or at this machine's own address or local name (see [Security](../README.md#security)).
- **`--healthEndpoint /healthz`**: Register one or more endpoints (every mode but stdio output; can be used multiple times) that respond with `"ok"`
- **`--healthCheck gateway | server`**: What the health endpoints check (default: `gateway`). `gateway` answers `"ok"` while the gateway is up. `server` also checks the MCP server: it starts one (or, for `--sse`/`--streamableHttp`, opens a session with the remote server), initializes and pings it, and stops it. It answers `"ok"` if the server responded within 10 seconds, and `503` with the reason otherwise (e.g. `unhealthy: the server exited (code=1, signal=null)`). The answer is reused for 10 seconds, so polling every second starts at most one server per 10 seconds. The startup log says when health turns bad and when it recovers
- **`--toolPrefix "github_"`**: Put this before every tool name the server lists, so `search` becomes `github_search` (all modes). Clients call the tool by that name, and the server still gets its own. It is used as given, so include a separator. Tool names may be letters, digits, `_`, `-` and `.`, at most 128 characters; the gateway warns about a prefix or name outside that
- **`--tools search --tools get_issue`**: Expose only these tools, by the server's own names (all modes). The others are left out of `tools/list`, and a call to one is refused with `-32602 Unknown tool`, as a server refuses a tool it doesn't have, without reaching the server. A bare `--tools` exposes none
- **`--toolName search=github_search`**: Give one tool another name: its own name, `=`, and the name clients see (all modes; repeat for several tools). Clients see and call it by exactly that name (`--toolPrefix` goes on the other tools only), and a call by the old name is refused as for a tool the server doesn't have. `--tools` keeps using the server's own names. Two tools may swap names; two can't get the same one. In a config file it is [`toolNames`](combine-multiple-mcp-servers.md)
- **`--apiKey "some-key"`**: Require clients to present this key, as `Authorization: Bearer <key>` or `X-API-Key: <key>` (stdio→SSE, stdio→WS or stdio→Streamable HTTP mode; can be used multiple times). Also `SUPERGATEWAY_API_KEY=some-key`. See [API key authentication](../README.md#add-api-key-authentication-to-any-mcp-server)
- **`--apiKeyFile /run/secrets/keys`**: Accept the keys in this file, one per line (blank lines are skipped). Also `SUPERGATEWAY_API_KEY_FILE=/run/secrets/keys`
- **`--exitWithProcess <pid>`**: Shut down, stopping the MCP server, when process `<pid>` exits (all modes). Pass the launcher's PID (e.g. `$$`); it need not be the direct parent, so it works through `npx`. Checked about once a second. A launcher that spawns Supergateway with a stdin pipe doesn't need this: since 4.0 Supergateway exits when its stdin closes.
- **`--oauth`**, **`--oauthClientId`** and the other `--oauth*` flags: Sign in to the remote server with OAuth (SSE→stdio or Streamable HTTP→stdio mode). See [Signing in to remote servers](mcp-oauth.md) (4.5.0)
- **`--jwtIssuer https://id.example.com`**, **`--jwtAudience`**: Let in clients with access tokens from your identity provider (stdio→SSE, stdio→WS or stdio→Streamable HTTP mode). See [Requiring a sign-in from clients](mcp-oauth.md#requiring-a-sign-in-from-clients-jwt) (4.5.0)
- **`--config servers.json`**: Read servers and settings from a config file instead of the server flags. See [Several servers from a config file](combine-multiple-mcp-servers.md)
- **`--checkConfig`**: With `--config`, check the file, list each server's path and output, and exit
- **`--printConfig`**: Print the resolved config and exit. Keys, bearer tokens, every `env` value, the query of every URL and headers with sensitive names are replaced; so are client secrets, and in an `oauth` object every field supergateway doesn't know to be plain, so a misspelled secret's name still hides its value; command lines (`args`, `stdio`) are printed as written, so read it over before sharing it. Without `--config` it prints the file equivalent to the command line given
