# Supergateway reference for coding agents: MCP gateway modes, flags and config

A compact reference for setting Supergateway up for a user. It covers Supergateway 4.5.0. Every flag and default here is the command line's own (`supergateway --help`); [All flags](command-line-flags.md) has the long form. To develop Supergateway itself, see AGENTS.md instead: its Node 24 setup is for contributors, and users need Node 20 or newer.

## Pick the mode

| The user has                 | Their client wants                   | Command                                                                | Clients connect to             |
| ---------------------------- | ------------------------------------ | ---------------------------------------------------------------------- | ------------------------------ |
| A stdio server command       | A Streamable HTTP URL                | `supergateway --stdio "<cmd>" --outputTransport streamableHttp`        | `http://<host>:8000/mcp`       |
| A stdio server command       | An SSE URL                           | `supergateway --stdio "<cmd>"` (SSE is the default with `--stdio`)     | `http://<host>:8000/sse`       |
| A stdio server command       | A WebSocket                          | `supergateway --stdio "<cmd>" --outputTransport ws`                    | `ws://<host>:8000/message`     |
| A remote Streamable HTTP URL | A command (stdio)                    | `supergateway --streamableHttp https://…/mcp`                          | the process's stdin and stdout |
| A remote SSE URL             | A command (stdio)                    | `supergateway --sse https://…/sse`                                     | the process's stdin and stdout |
| A remote URL                 | Another transport, or a key in front | `supergateway --streamableHttp <url> --outputTransport streamableHttp` | `http://<host>:8000/mcp`       |
| Several servers              | One port                             | `supergateway --config servers.json`                                   | `http://<host>:8000/<name>/…`  |

Run it as `npx -y supergateway …`, `docker run … supercorp/supergateway …`, or the `supergateway` executable from Homebrew or the release archives. All take the same flags.

Clients that both run commands and take URLs (Claude Code, Codex, VS Code, Cursor) don't need Supergateway to connect to either kind. Clients that only take URLs (n8n, Open WebUI, Dify, LibreChat, Flowise, Langflow, Copilot Studio, claude.ai and ChatGPT connectors) need the first row for a stdio server. Cloud connectors need a public HTTPS URL in front. claude.ai custom connectors can send an API key ([guide](claude-ai-local-mcp-server.md)); ChatGPT connectors take only OAuth or no authentication, never a key, so use `--jwtIssuer` with the user's identity provider (untested with ChatGPT; [guide](chatgpt-local-mcp-server.md)).

## Safe defaults to set

The defaults are open, to keep old setups working: the gateway listens on every interface and needs no key. When setting it up for a user:

- Only this machine uses it: add `--host 127.0.0.1`.
- Anything else can reach it: add a key, `--apiKey "$KEY"`, or `SUPERGATEWAY_API_KEY` in the environment, or `--apiKeyFile FILE` with one key per line. Clients send `Authorization: Bearer <key>` or `X-API-Key: <key>`.
- A web app uses it over WebSocket: list the app's origin with `--cors <origin>`.
- A health endpoint for Docker, Kubernetes or a load balancer: `--healthEndpoint /healthz`, with `--healthCheck server` to have it start and ping the server. Health endpoints never need the key.

## Flags and defaults

| Flag                           | Default                                                       | Notes                                                                                                                                                                           |
| ------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--stdio`                      |                                                               | The server's command line, quoted as one argument. Runs through a shell                                                                                                         |
| `--sse`                        |                                                               | A remote SSE server's URL                                                                                                                                                       |
| `--streamableHttp`             |                                                               | A remote Streamable HTTP server's URL                                                                                                                                           |
| `--outputTransport`            | `sse` with `--stdio`; `stdio` with `--sse`/`--streamableHttp` | `stdio`, `sse`, `ws` or `streamableHttp`                                                                                                                                        |
| `--port`                       | `8000`                                                        | `0` picks a free port; the log says which                                                                                                                                       |
| `--host`                       | every interface                                               | e.g. `127.0.0.1` or `::1`                                                                                                                                                       |
| `--baseUrl`                    | `""`                                                          | SSE output: only its path reaches clients                                                                                                                                       |
| `--ssePath`                    | `/sse`                                                        |                                                                                                                                                                                 |
| `--messagePath`                | `/message`                                                    | SSE and WebSocket output                                                                                                                                                        |
| `--streamableHttpPath`         | `/mcp`                                                        |                                                                                                                                                                                 |
| `--stateful`                   | `false`                                                       | Streamable HTTP with sessions                                                                                                                                                   |
| `--sessionTimeout`             | 30 minutes idle                                               | ms; stateful Streamable HTTP only                                                                                                                                               |
| `--protocolVersion`            | `2024-11-05`                                                  | Stateless Streamable HTTP: the version used when the gateway initializes the server itself                                                                                      |
| `--apiKey`                     |                                                               | Repeatable. Also `SUPERGATEWAY_API_KEY`                                                                                                                                         |
| `--apiKeyFile`                 |                                                               | Also `SUPERGATEWAY_API_KEY_FILE`                                                                                                                                                |
| `--jwtIssuer`, `--jwtAudience` |                                                               | Accept access tokens from this issuer. Needs `--baseUrl`                                                                                                                        |
| `--cors`                       |                                                               | No value: any origin. Or one or more origins, or `/regex/`                                                                                                                      |
| `--header`                     | `[]`                                                          | `"Name: value"`, repeatable. Sent to a remote server; on responses for a local one                                                                                              |
| `--oauth2Bearer`               |                                                               | Sends `Authorization: Bearer <token>` to the remote server                                                                                                                      |
| `--oauth`                      |                                                               | Sign in to the remote server with OAuth. Also `--oauthClientId`, `--oauthClientSecretFile`, `--oauthScopes`, `--oauthLoginMethod`, `--oauthCallbackPort`, `--oauthClientSecret` |
| `--healthEndpoint`             | `[]`                                                          | Repeatable                                                                                                                                                                      |
| `--healthCheck`                | `gateway`                                                     | `server` also starts and pings the server                                                                                                                                       |
| `--tools`                      |                                                               | Repeatable: show only these tools                                                                                                                                               |
| `--toolPrefix`                 |                                                               | Put before every tool name, used as given                                                                                                                                       |
| `--toolName`                   |                                                               | `old=new`, repeatable                                                                                                                                                           |
| `--logLevel`                   | `info`                                                        | `debug`, `info` or `none`                                                                                                                                                       |
| `--logFormat`                  | `text`                                                        | `json`: one object per line; the `listening` event gives each server's URL                                                                                                      |
| `--config`                     |                                                               | A JSON or JSONC file in the `mcpServers` format                                                                                                                                 |
| `--checkConfig`                |                                                               | Check the `--config` file and exit                                                                                                                                              |
| `--printConfig`                |                                                               | Print the config the command stands for, secrets replaced, and exit                                                                                                             |
| `--exitWithProcess`            |                                                               | Stop when this PID exits                                                                                                                                                        |

There are no other flags. Flags are camelCase as written here; an unknown flag is warned about and ignored, so a wrong name silently runs the default.

## Config file

```jsonc
{
  "port": 8000,
  "outputTransport": "streamableHttp", // a top-level setting is every server's default
  "apiKey": "${GATEWAY_KEY}", // ${VAR} is read from the environment
  "mcpServers": {
    "git": { "command": "uvx", "args": ["mcp-server-git"] },
    "remote": { "url": "https://mcp.example.com/mcp", "type": "http" },
  },
}
```

- A server is `command` + `args` (+ `env`, `cwd`), `stdio` (a shell command line), or `url` + `type` (`sse` or `http`).
- Each is served at `/<name>` (or `path`), e.g. `http://localhost:8000/git/mcp`.
- Any flag can be set on a server by its name. `toolNames` renames tools: `{ "old": "new" }`.
- An entry with its own `mcpServers` combines them into one server.
- `processSharing` (`none`, `sequential`, `all`), `maxProcesses`, `minProcesses` and the other process settings exist only in the file.
- `oauth` on a `url` server signs in; `jwt` requires clients' tokens.
- Check a file with `supergateway --config servers.json --checkConfig`.
- `${VAR}` is expanded only in a config file, never in `--header`, `--oauth2Bearer` or other flags. A client's JSON config runs the command without a shell, so to keep a token in its `env`, put the remote server in a config file with `"oauth2Bearer": "${TOKEN}"`.

Details: [Config file](combine-multiple-mcp-servers.md), [Signing in](mcp-oauth.md).

## From code

```js
import { startSupergateway } from 'supergateway'

const gateway = await startSupergateway({
  stdio: 'uvx mcp-server-git',
  outputTransport: 'streamableHttp',
  port: 0,
  host: '127.0.0.1',
})
console.log(gateway.servers[0].url)
await gateway.close()
```

It takes the flags by name, or `config` (a path or the object). It rejects instead of exiting, and installs no signal handlers. `gateway.status()` reports state; hooks (`onRequest`, `onMessage`, `serverProcess`, `onProcessExit`, `onHealthChange`) go in a second argument. Details: [From code](library.md).

## Docker images

`supercorp/supergateway` (also `ghcr.io/supercorp-ai/supergateway`):

- `latest` or `<version>`: Node, for `npx` servers.
- `uvx` or `<version>-uvx`: adds uv, for Python servers.
- `deno` or `<version>-deno`: adds Deno.
- `debian`, `uvx-debian`, `deno-debian` (and `<version>-…`): glibc instead of musl.

The image's entrypoint is `supergateway`, so arguments are flags: `docker run -p 8000:8000 -e SUPERGATEWAY_API_KEY supercorp/supergateway:uvx --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp`. Keep `--host` unset inside a container, and set a key. A platform that gives the port in `PORT` (Cloud Run, Railway): Supergateway doesn't read it, so pass `--port "$PORT"` from a shell ([deploy guide](deploy-cloud-run-railway-fly.md)).

## Checking it works

With `--outputTransport streamableHttp` (stateless, the default without `--stateful`), one request lists the tools:

```bash
curl -s http://127.0.0.1:8000/mcp -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The startup log says `Listening on port <port>` and the endpoint URL. A `404` at `/mcp` means the gateway serves SSE: add `--outputTransport streamableHttp`.
