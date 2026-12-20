![Supergateway: MCP streamable HTTP servers from stdio](https://raw.githubusercontent.com/supercorp-ai/supergateway/main/supergateway.png)

# Supergateway: run stdio MCP servers over HTTP, and remote MCP servers over stdio

**Turn any MCP command into a URL, or any MCP URL into a command.**

**Supergateway** runs any stdio MCP server (an `npx`, `uvx` or `docker run -i` command) over Streamable HTTP, SSE or WebSockets, and lets clients that only run commands, such as Claude Desktop, use remote MCP servers. It works as an MCP proxy, bridge and gateway: API keys or OAuth, several servers on one URL, and no changes to the server. It is open source (MIT) and comes on npm, Docker, Homebrew and as standalone executables.

[Quickstart](#quickstart) · [All flags](docs/command-line-flags.md) · [FAQ](docs/faq.md) · [Troubleshooting](#troubleshooting) · [Releases](https://github.com/supercorp-ai/supergateway/releases)

Questions, ideas or just want to chat? Join the community on [Discord](https://discord.gg/CudcAH53yF).

Supported by:

- [Supercov](https://supercov.com) — Coverage for coding agents and software factories 🌙
- [SuperCI](https://superci.dev) — Open-source CI router for GitHub Actions and GitLab CI
- [Supercorp](https://supercorp.ai)

## Which mode do you need: stdio to HTTP, HTTP to stdio, or several MCP servers

| You have                                        | Your client wants                                                                                   | Run                                                                                            | Clients connect to               |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------- |
| A command (`npx …`, `uvx …`, `docker run -i …`) | A URL: n8n, Open WebUI, Dify, Flowise, Langflow, Copilot Studio, claude.ai connectors, your own app | `supergateway --stdio "<command>" --outputTransport streamableHttp`                            | `http://localhost:8000/mcp`      |
| A command                                       | An SSE URL (older clients)                                                                          | `supergateway --stdio "<command>"`                                                             | `http://localhost:8000/sse`      |
| A command                                       | A WebSocket                                                                                         | `supergateway --stdio "<command>" --outputTransport ws`                                        | `ws://localhost:8000/message`    |
| A remote URL                                    | A command: Claude Desktop's config file, or any client that only starts commands                    | `supergateway --streamableHttp https://…/mcp` (or `--sse https://…/sse`)                       | stdin and stdout                 |
| A remote URL                                    | Another transport, or your own API key in front                                                     | `supergateway --streamableHttp https://…/mcp --outputTransport streamableHttp --apiKey "$KEY"` | `http://localhost:8000/mcp`      |
| Several servers                                 | One port                                                                                            | `supergateway --config servers.json`                                                           | `http://localhost:8000/<name>/…` |

Claude Code, Codex, VS Code and Cursor run commands and also take URLs, so they connect to either kind of server without Supergateway. Use it with them to reach a server on another machine, to share one server between clients, or to [filter and rename tools](docs/command-line-flags.md).

**claude.ai and ChatGPT connect from their own cloud,** so the server needs a public HTTPS URL, behind a [reverse proxy](docs/host-mcp-server.md#behind-a-reverse-proxy) or a tunnel. claude.ai custom connectors can send an API key ([claude.ai guide](docs/claude-ai-local-mcp-server.md)). ChatGPT takes only OAuth or no authentication, not a key ([ChatGPT guide](docs/chatgpt-local-mcp-server.md)).

Guides: [n8n](docs/n8n-stdio-mcp-server.md) · [Open WebUI](docs/open-webui-stdio-mcp-server.md) · [claude.ai](docs/claude-ai-local-mcp-server.md) · [ChatGPT](docs/chatgpt-local-mcp-server.md) · [Docker](docs/run-mcp-server-in-docker.md) · [Your own server](docs/wrap-your-own-mcp-server.md) · [Cloud Run, Railway, Fly](docs/deploy-cloud-run-railway-fly.md) · [Several servers](docs/combine-multiple-mcp-servers.md) · [OAuth](docs/mcp-oauth.md)

## Quickstart

Serve a local MCP server at a Streamable HTTP URL (Node 20 or newer):

```bash
npx -y supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem ." \
    --outputTransport streamableHttp --host 127.0.0.1 --port 8000
```

You should see, among the startup lines:

```text
[supergateway] Listening on port 8000
[supergateway] StreamableHttp endpoint: http://127.0.0.1:8000/mcp
```

Check it worked from another terminal. This asks the server for its tools:

```bash
curl -s http://127.0.0.1:8000/mcp \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The answer is a `data:` line with a JSON list of the server's tools. Then give your client `http://127.0.0.1:8000/mcp`.

- **Without `--outputTransport`, `--stdio` serves SSE** at `/sse`, as it always has, so existing setups keep working.
- **`--host 127.0.0.1`** keeps it on this machine. For other machines or containers, leave it out and add a key with `--apiKey` (see [Security](#security)).

## Use a remote MCP server in Claude Desktop, Cursor or any stdio client

Claude Desktop's config file only starts commands. Supergateway turns a remote Streamable HTTP or SSE URL into one:

```json
{
  "mcpServers": {
    "remote": {
      "command": "npx",
      "args": [
        "-y",
        "supergateway",
        "--streamableHttp",
        "https://mcp.example.com/mcp"
      ]
    }
  }
}
```

This works in Claude Desktop, Cursor, Windsurf and any client with an `mcpServers` file. For a server that needs a key, add `--oauth2Bearer "<token>"` or `--header "X-Key: …"`. To sign in, add [`--oauth`](docs/mcp-oauth.md). `${VAR}` isn't expanded in these flags; to keep a token in the client's `env`, see [the FAQ](docs/faq.md#how-do-i-send-a-token-to-a-remote-server-without-writing-it-in-the-clients-config).

## Install

| How            | Command                                                                                                                                                                                      |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| npx (Node 20+) | `npx -y supergateway …`                                                                                                                                                                      |
| Docker         | `docker run -it --rm -p 8000:8000 -e SUPERGATEWAY_API_KEY supercorp/supergateway --stdio "…" --outputTransport streamableHttp` ([images with uv, Deno or Debian](#images-with-dependencies)) |
| Homebrew       | `brew install supercorp-ai/tap/supergateway`                                                                                                                                                 |
| Executables    | [macOS, Linux and Windows](#without-node-standalone-executables)                                                                                                                             |
| Kubernetes     | [Helm chart](#run-mcp-servers-on-kubernetes-helm-chart)                                                                                                                                      |
| From code      | `import { startSupergateway } from 'supergateway'` ([library](docs/library.md))                                                                                                              |

Upgrading from 3.x? A typical 3.x command line works unchanged: see [Coming from 3.x](docs/coming-from-3x.md).

## Common flags

The flags used most. [All flags](docs/command-line-flags.md) lists every one with its default.

| Flag                                                                    | What it does                                                                                                             |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `--stdio "command"`                                                     | Run this MCP server over stdio and serve it                                                                              |
| `--sse URL`, `--streamableHttp URL`                                     | Connect to this remote server instead                                                                                    |
| `--outputTransport stdio \| sse \| ws \| streamableHttp`                | How to serve it. Default: `sse` with `--stdio`, `stdio` with `--sse` or `--streamableHttp`                               |
| `--port 8000`, `--host 127.0.0.1`                                       | Where to listen. Default: port `8000` on every interface                                                                 |
| `--stateful`, `--sessionTimeout 60000`                                  | Streamable HTTP with sessions. Idle sessions end after 30 minutes unless `--sessionTimeout` (ms) says otherwise          |
| `--ssePath /sse`, `--messagePath /message`, `--streamableHttpPath /mcp` | The paths served (these are the defaults)                                                                                |
| `--apiKey KEY`, `--apiKeyFile FILE`                                     | Require a key from clients ([API key authentication](#add-api-key-authentication-to-any-mcp-server))                     |
| `--cors [origins]`                                                      | Allow web pages from these origins                                                                                       |
| `--header "Name: value"`, `--oauth2Bearer TOKEN`                        | Headers for the remote server, or on the gateway's responses for a local one                                             |
| `--oauth`                                                               | Sign in to the remote server with OAuth ([Signing in](docs/mcp-oauth.md))                                                |
| `--jwtIssuer URL`, `--jwtAudience`                                      | Let in clients with tokens from your identity provider ([`jwt`](docs/mcp-oauth.md#requiring-a-sign-in-from-clients-jwt)) |
| `--tools NAME`, `--toolPrefix PREFIX`, `--toolName OLD=NEW`             | Show only some tools, or rename them                                                                                     |
| `--healthEndpoint /healthz`, `--healthCheck server`                     | Health endpoints, and whether they check the server too                                                                  |
| `--config FILE`, `--checkConfig`, `--printConfig`                       | Read [several servers from a config file](docs/combine-multiple-mcp-servers.md), check it, or print it                   |
| `--logLevel debug \| info \| none`, `--logFormat text \| json`          | Logging                                                                                                                  |
| `--exitWithProcess PID`                                                 | Stop when that process exits                                                                                             |

## Use with coding agents

[Skills](plugins/supergateway) that teach Claude Code, Codex, Cursor, Copilot and other agents to set up Supergateway with the right flags: Streamable HTTP, a health check, and `127.0.0.1` or an API key wherever it listens.

- Claude Code: `claude plugin install supergateway --marketplace supercorp-ai/supergateway`
- Other agents: `npx skills add supercorp-ai/supergateway`

## What's new since 3.x (upgrading from 3.4.3)

Still on 3.4.3? A typical 3.x command line works unchanged. [Coming from 3.x](docs/coming-from-3x.md) lists what you could notice when you upgrade, and which workarounds you can drop.

- **Several servers on one port** from a [config file](docs/combine-multiple-mcp-servers.md) in the `mcpServers` format clients use (4.2.0), or [combined into one MCP server](docs/combine-multiple-mcp-servers.md#combining-servers-on-one-url) (4.2.0).
- **[`--apiKey`](#add-api-key-authentication-to-any-mcp-server)** to require a key from clients (4.2.0), and **`--host`** to choose the address to listen on (4.2.0). See [Security](#security).
- **Health endpoints that check the server**: `--healthCheck server` answers `503` with the reason when the server can't start or answer (4.2.0). See [Docker and Kubernetes](docs/host-mcp-server.md#docker-and-kubernetes).
- **Tool names**: `--toolPrefix` and `--tools` (4.2.0), and `--toolName` or [`toolNames`](docs/combine-multiple-mcp-servers.md) to rename single tools (4.4.0).
- **A server process per client**: each SSE and WebSocket connection gets its own (4.1.0). [Sharing and pooling processes](docs/combine-multiple-mcp-servers.md#server-processes), with [which servers can be shared](docs/combine-multiple-mcp-servers.md#which-servers-can-be-shared) (4.5.0).
- **`--logFormat json`**: one JSON object per log line (4.2.0).
- **Remote servers over any transport**: `--sse` and `--streamableHttp` served over SSE, WebSocket or Streamable HTTP ([details](#remote-server--sse-ws-or-streamable-http), 4.2.0).
- **A library API**: [`startSupergateway`](docs/library.md), with [status](docs/library.md#status) and [hooks](docs/library.md#hooks) (4.5.0).
- **[Standalone executables](#without-node-standalone-executables)** with Node built in, and a Homebrew formula (4.2.0).
- **[Debian (glibc) images](#debian-glibc-images)**: `debian`, `uvx-debian` and `deno-debian` (4.5.0).
- **[Signed images](docs/verify.md)** with an SBOM (4.5.0).
- **[A Helm chart](#run-mcp-servers-on-kubernetes-helm-chart)** set up by a config file (4.5.0).
- **[Recipes](#recipes)** for a gateway per user, a reverse proxy, Docker and Kubernetes, Docker Compose, systemd, a Windows service, Render's free plan, and starting it from code.

## stdio to SSE (for older MCP clients)

Convert a stdio MCP server to SSE, for clients that only speak the older SSE transport. This is what `--stdio` serves when no `--outputTransport` is given. For new setups, use [Streamable HTTP](#stdio--streamable-http).

```bash
npx -y supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
    --port 8000 --host 127.0.0.1 --baseUrl http://localhost:8000 \
    --ssePath /sse --messagePath /message
```

- **Subscribe to events**: `GET http://localhost:8000/sse`
- **Send messages**: `POST http://localhost:8000/message`
- Each SSE connection gets its own server process.

## SSE to stdio: use a remote SSE MCP server from a stdio client

Use a remote SSE MCP server from a client that only runs commands:

```bash
npx -y supergateway --sse "https://mcp-server-ab71a6b2-cd55-49d0-adba-562bc85956e3.supermachine.app"
```

Useful for integrating remote SSE MCP servers into local command-line environments.

You can also pass headers when sending requests. This is useful for authentication:

```bash
npx -y supergateway \
    --sse "https://mcp-server-ab71a6b2-cd55-49d0-adba-562bc85956e3.supermachine.app" \
    --oauth2Bearer "some-access-token" \
    --header "X-My-Header: another-header-value"
```

## Streamable HTTP to stdio: use a remote MCP server from a stdio client

Use a remote Streamable HTTP MCP server from a client that only runs commands:

```bash
npx -y supergateway --streamableHttp "https://mcp-server.example.com/mcp"
```

This mode is useful for connecting to MCP servers that use the newer Streamable HTTP transport protocol. Like SSE mode, you can also pass headers for authentication:

```bash
npx -y supergateway \
    --streamableHttp "https://mcp-server.example.com/mcp" \
    --oauth2Bearer "some-access-token" \
    --header "X-My-Header: another-header-value"
```

To verify your setup immediately against a live, keyless public Streamable HTTP server ([Health Vietnam](https://github.com/healthvietnam/healthvietnam.com), 12 read-only tools covering WHO Asia-Pacific clinical/nutrition calculators and multilingual health knowledge), pass an explicit `User-Agent` header:

```bash
npx -y supergateway \
    --streamableHttp "https://healthvietnam.com/mcp" \
    --header "User-Agent: supergateway-mcp/1.0"
```

## stdio → Streamable HTTP

Expose an MCP stdio server as a Streamable HTTP server.

Supports legacy MCP and **2026-07-28** when the client and stdio server support a common protocol version. Clients that support automatic negotiation can fall back to legacy when the server requires it.

`--stateful` preserves legacy sessions. MCP 2026-07-28 uses independent requests and does not create a transport session.

Interactive MCP 2026-07-28 operations can continue across requests. Continuations and explicit retries are available for up to five minutes of inactivity, with at most 64 saved continuation states. Older states may expire sooner when this limit is reached.

### Stateless mode

```bash
npx -y supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
    --outputTransport streamableHttp \
    --port 8000 --apiKey "$MCP_API_KEY"
```

### Stateful mode

```bash
npx -y supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
    --outputTransport streamableHttp --stateful \
    --sessionTimeout 60000 --port 8000 --apiKey "$MCP_API_KEY"
```

The Streamable HTTP endpoint defaults to `http://localhost:8000/mcp` (configurable via `--streamableHttpPath`).

## stdio to WebSocket (serve an MCP server over WebSockets)

Serve a stdio MCP server over WebSockets, for web apps built for it. WebSocket is not one of the MCP specification's standard transports:

```bash
npx -y supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
    --port 8000 --host 127.0.0.1 --outputTransport ws --messagePath /message \
    --cors "http://localhost:3000"
```

- **WebSocket endpoint**: `ws://localhost:8000/message`
- Each WebSocket connection gets its own server process.
- Browsers apply no CORS to WebSockets, so without `--cors` or `--apiKey` any web page can use the server, even on `127.0.0.1`. With `--cors` and origins, only pages from those origins can (above: a web app on `localhost:3000`). Without either, the gateway prints a startup warning and logs each web page origin that connects.

## Remote server → SSE, WS or Streamable HTTP

Serve a remote MCP server to clients that need another transport, or behind your own API key:

```bash
npx -y supergateway \
    --streamableHttp "https://mcp.example.com/mcp" \
    --oauth2Bearer "$UPSTREAM_TOKEN" \
    --outputTransport streamableHttp --stateful --apiKey "$MCP_API_KEY"
```

- Each client session gets its own session with the remote server, ended when the client's ends, and at shutdown.
- `--header` and `--oauth2Bearer` go to the remote server. The client's own `Authorization` and API key never do.
- A redirect from the remote server is followed. The headers go with it on the same origin, or from `http` to `https` on the same host; a redirect to any other origin is followed without them, and logged once.
- Requests from the remote server to the client (sampling, roots, elicitation) are passed through.
- A remote server that is down, refuses the client or goes away fails that session only.
- The 2026-07-28 protocol's stateless requests are passed on to a remote Streamable HTTP server that speaks that version. The gateway asks it once a minute (`server/discover`). One that doesn't, and any remote SSE server, is served as before: its clients are told the version isn't supported, and those that negotiate fall back to an earlier one.

## Add API key authentication to any MCP server

By default anyone who can reach the port can use the server. With `--apiKey`, every request to stdio→SSE, stdio→WS or stdio→Streamable HTTP must carry a key:

```bash
npx -y supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
    --outputTransport streamableHttp --apiKey "$MCP_API_KEY"

curl -H "Authorization: Bearer $MCP_API_KEY" ...   # or: -H "X-API-Key: $MCP_API_KEY"
```

- A request without a valid key gets `401 Unauthorized`. The `--healthEndpoint` paths and, with `--cors`, browser preflight requests stay open.
- Keys from `--apiKey`, `--apiKeyFile`, `SUPERGATEWAY_API_KEY` and `SUPERGATEWAY_API_KEY_FILE` are all accepted together, so a key can be rotated by adding the new one before removing the old.
- An empty key, an unreadable key file or one with no keys stops the gateway at startup rather than running it without authentication.
- Without a key, a gateway that other machines can reach (no `--host`, `0.0.0.0`, `::` or a network address) prints a `WARNING: No API key is set` line on stderr after its startup listing, even with `--logLevel none`. It changes nothing else. With several servers in a `--config` file, it names the ones without a key. `--host 127.0.0.1`, `localhost` or `::1` keeps it local and quiet.
- Keys are never logged. Use HTTPS (e.g. behind a reverse proxy) so they are not sent in clear text.
- To send a key to a remote server from SSE→stdio or Streamable HTTP→stdio, use `--header` or `--oauth2Bearer`; `--apiKey` is refused there.

## Security

The defaults keep every existing setup working, so they are open: a gateway listens on every interface and serves anyone who reaches it. Lock it down to what you need:

- **Only this machine?** Add `--host 127.0.0.1`.
- **Anything else can reach it** (other machines, containers, a reverse proxy)? Add `--apiKey`. A key is also the one thing a web page can't supply, so it stops browsers too.
- **A web app uses it over WebSocket?** List the app's origins with `--cors`; pages from other origins are refused.

Two startup warnings on stderr say when one of these is missing, even with `--logLevel none`: `WARNING: No API key is set` (see [API key authentication](#add-api-key-authentication-to-any-mcp-server)), and, for stdio→WS without `--cors` or a key, `WARNING: Neither --cors nor an API key is set`. Neither changes what the gateway does. To report a vulnerability, see [SECURITY.md](SECURITY.md).

Without a key, the gateway also refuses two things a web page in its visitor's browser could try against a gateway on that visitor's own machine. Both apply only to a browser's requests from this machine: those that reach it on a loopback address (`127.0.0.1`, `::1`), and those sent to one of its own other addresses (its LAN address, say). Clients that aren't browsers send no `Origin`, and connections from other machines are not checked, so neither is ever affected:

- **DNS rebinding.** A page at a name of its own that now points at this machine, asking same-origin, gets `403` (`Forbidden: host not allowed`), logged once per name. Names of this machine (`localhost`, `*.localhost`, any address) are never refused. At this machine's other addresses, only a request whose `Host` carries the gateway's own port is refused: a tunnel or proxy on this machine sends its own port or none, so it is not affected there. If you serve a web page on a public name through a tunnel or proxy on this machine that forwards to loopback, and it uses the gateway on that same name, allow it with `--cors` and its origin (or `--baseUrl` with that name, for SSE).
- **A page on another site over WebSocket, without `--cors`.** Gets `403` (`Forbidden: origin not allowed`), logged with the `--cors` that would allow it. Pages on this machine or a network it is on (`localhost`, `*.localhost`, a private, `100.64.0.0/10`, link-local or unique local address, or one of this machine's own addresses) and browser extensions still connect. A page served from any other address is another site. At this machine's other addresses, this applies only when the page opened the gateway at an address or a local network name (`localhost`, `*.localhost`, `*.local`, `*.lan`, `*.home.arpa`, or a name without a dot); a public name served through a proxy is not affected.

Neither covers browsers on other machines. Nor does the rebinding check, at this machine's other addresses, cover a gateway listening on port 80, since a browser sends no port for it. When other machines can reach the gateway, or it listens on port 80, use `--apiKey` (or `jwt`).

## Several servers from a config file

Combine multiple MCP servers on one port, or into one server, from the `mcpServers` file your client already uses. `--config` reads the file that Claude Desktop and other MCP clients use, so a client's file works as-is. Each server is served at `/<name>`:

```jsonc
{
  "port": 8000,
  "outputTransport": "streamableHttp",
  "apiKey": "${MCP_API_KEY}",
  "mcpServers": {
    "git": { "command": "uvx", "args": ["mcp-server-git"] },
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "./my-folder"],
      "apiKey": "${FILES_KEY}",
    },
  },
}
```

```bash
npx -y supergateway --config servers.json
```

- `git` is served over Streamable HTTP at `http://localhost:8000/git/mcp`, `files` at `http://localhost:8000/files/mcp`. Without the top-level `outputTransport`, they are served over SSE (`/git/sse` and `/git/message`), as on the command line.
- `git` takes the top-level key; `files` takes only its own.
- **A server** is `command` + `args` (run without a shell, as clients run them), `stdio` (a shell command line, as `--stdio`), or `url` + `type` (`sse` or `http`). `env` and `cwd` set its environment and directory.
- **Any flag** can be set on a server by its name (`outputTransport`, `stateful`, `cors`, `apiKey`, `toolPrefix`, `tools`, ...), or at the top level as the default for every server. **`toolNames`** renames single tools: `"toolNames": { "doctor": "environment_check" }`.
- **`${VAR}`** is replaced from the environment. Comments and trailing commas are allowed (JSONC). Run `--checkConfig` after editing.

[The config file](docs/combine-multiple-mcp-servers.md) has every key: paths, health checks, keys per server, variables, remote servers, and what flags beside `--config` do.

### Combining servers on one URL

An entry with its own `mcpServers` serves them as one MCP server at the entry's URL, so a client sees the tools of all of them. See [Combining servers on one URL](docs/combine-multiple-mcp-servers.md#combining-servers-on-one-url).

### Server processes

By default every client gets a server process of its own. `processSharing`, `maxProcesses` and the other settings in a config file share, reuse or limit them. See [Server processes](docs/combine-multiple-mcp-servers.md#server-processes), and [which servers can be shared](docs/combine-multiple-mcp-servers.md#which-servers-can-be-shared).

## Signing in to remote servers (OAuth)

A remote server that asks for a login can be signed in to by the gateway, which then keeps the tokens fresh (4.5.0):

```bash
npx -y supergateway --streamableHttp https://mcp.example.com/mcp --oauth
```

In a config file, it is `"oauth": {}` on a `url` entry. `supergateway oauth login` signs in ahead of time. [Signing in](docs/mcp-oauth.md) has every setting, what clients see while a login is needed, and how each user can use their own account. Recipes for Google, Microsoft Entra, Auth0, Okta, GitHub, Slack and Cognito are in [docs/oauth/providers.md](docs/oauth/providers.md).

### Requiring a sign-in from clients (`jwt`)

`jwt` lets clients in with access tokens from your identity provider, beside or instead of `apiKey` (4.5.0):

```bash
npx -y supergateway --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
  --outputTransport streamableHttp --baseUrl https://mcp.example.com \
  --jwtIssuer https://login.example.com --jwtAudience https://mcp.example.com
```

See [Requiring a sign-in from clients](docs/mcp-oauth.md#requiring-a-sign-in-from-clients-jwt) for every key.

## From code

Start a gateway inside your own Node program instead of spawning the command (4.5.0). `startSupergateway` takes the command line's flags, by the same names:

```js
import { startSupergateway } from 'supergateway'

const gateway = await startSupergateway({
  stdio: 'uvx mcp-server-git',
  outputTransport: 'streamableHttp',
  port: 0, // the system picks a free port
  host: '127.0.0.1',
})

gateway.servers // [{ name: 'default', path: '/', outputTransport: 'streamableHttp', url: 'http://127.0.0.1:53124/mcp' }]

await gateway.close() // stops listening, every session and every server process
```

[From code](docs/library.md) has the options, [status](docs/library.md#status) and [hooks](docs/library.md#hooks).

### Status

`gateway.status()` says what the gateway is doing now. See [Status](docs/library.md#status).

### Hooks

`onRequest`, `onMessage`, `serverProcess` and the other hooks are called as the gateway serves. See [Hooks](docs/library.md#hooks).

## Without Node: standalone executables

Each release also ships Supergateway as a single executable with Node built in, so it runs where Node is not installed. It takes the same flags.

**Homebrew** (macOS and Linux):

```bash
brew install supercorp-ai/tap/supergateway
```

**[mise](https://mise.jdx.dev)** (macOS, Linux and Windows):

```bash
mise use -g github:supercorp-ai/supergateway
```

It picks the archive for the platform (the `linux-musl` one on Alpine), and checks its build attestation. Pin a version with `@4.4.0`; executables exist from 4.2.0. On an Intel Mac, `mise use -g npm:supergateway` installs the npm package instead, on mise's or your Node.

**macOS (Apple Silicon) and Linux**: download and unpack. Use `linux-x64`, `linux-arm64`, `linux-musl-x64` or `linux-musl-arm64` in place of `darwin-arm64` as needed.

```bash
curl -fsSL https://github.com/supercorp-ai/supergateway/releases/latest/download/supergateway-darwin-arm64.tar.gz | tar -xz
```

```bash
./supergateway --stdio "uvx mcp-server-time" --outputTransport streamableHttp --port 8000 --apiKey "$MCP_API_KEY"
```

**Windows** (PowerShell):

```powershell
Invoke-WebRequest https://github.com/supercorp-ai/supergateway/releases/latest/download/supergateway-win-x64.zip -OutFile supergateway.zip; Expand-Archive supergateway.zip .
```

```powershell
.\supergateway.exe --stdio "uvx mcp-server-time" --outputTransport streamableHttp --port 8000 --apiKey $env:MCP_API_KEY
```

Good to know:

- The MCP server you wrap still needs its own runtime: `--stdio "npx -y ..."` needs Node, `--stdio "uvx ..."` needs uv.
- Linux needs glibc 2.28 or later. On Alpine use the `linux-musl` build and run `apk add libstdc++` first.
- Intel Macs have no standalone build; `brew install` gives them the npm package on Homebrew's Node instead.
- The executables are not code-signed by a paid certificate. Downloaded from a browser, macOS Gatekeeper and Windows SmartScreen ask before the first run; `curl`, PowerShell and Homebrew installs are not affected.
- Every archive is listed in the release's `SHA256SUMS`, and you can check it was built by this repository's CI with `gh attestation verify supergateway-darwin-arm64.tar.gz -R supercorp-ai/supergateway`.

## Shutdown

Allow more than five seconds for graceful shutdown. Child servers should handle SIGTERM when you stop the gateway with Ctrl-C.

For network-output gateways, closing a pipe connected to stdin also stops the gateway. Starting with stdin ignored or redirected from `/dev/null` keeps it running.

## Test an MCP server with MCP Inspector

1. **Run Supergateway**:

```bash
npx -y supergateway --port 8000 --host 127.0.0.1 --outputTransport streamableHttp \
    --stdio "npx -y @modelcontextprotocol/server-filesystem /Users/MyName/Desktop"
```

2. **Use MCP Inspector**:

```bash
npx @modelcontextprotocol/inspector
```

Choose the Streamable HTTP transport and `http://127.0.0.1:8000/mcp`. You can now list tools and resources, and call them through Supergateway.

## Expose a local MCP server with a tunnel (ngrok)

Use [ngrok](https://ngrok.com/) to give your local MCP server a public HTTPS URL, for clients such as claude.ai connectors. Keep the key: anyone who finds the URL can reach the server.

```bash
npx -y supergateway --port 8000 --host 127.0.0.1 --outputTransport streamableHttp \
    --apiKey "$MCP_API_KEY" --stdio "npx -y @modelcontextprotocol/server-filesystem ."

# In another terminal:
ngrok http 8000
```

The server is then at a URL like `https://1234-567-890-12-456.ngrok-free.app/mcp`, with the key as `Authorization: Bearer <key>`.

## Run any MCP server in Docker over HTTP

The images run any stdio MCP server in a container, with no local Node.js: [supercorp/supergateway](https://hub.docker.com/r/supercorp/supergateway) on Docker Hub, and [ghcr.io/supercorp-ai/supergateway](https://github.com/supercorp-ai/supergateway/pkgs/container/supergateway) on GHCR. [Run an MCP server in Docker](docs/run-mcp-server-in-docker.md) covers environment variables, files and your own server's image.

### Official images

```bash
docker run -it --rm -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" supercorp/supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem /" \
    --outputTransport streamableHttp
```

Clients connect to `http://localhost:8000/mcp` with the key. The MCP server runs in the container’s root directory (`/`). You can mount host directories if needed.

#### Images with dependencies

Pull any of these pre-built Supergateway images for various dependencies you might need.

- **uvx**
  Supergateway + uv/uvx, so you can call `uvx` directly:

  ```bash
  docker run -it --rm -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" supercorp/supergateway:uvx \
    --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp
  ```

- **deno**
  Supergateway + Deno, ready to run Deno-based MCP servers:
  ```bash
  docker run -it --rm -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" supercorp/supergateway:deno \
    --stdio "deno run -A jsr:@omedia/mcp-server-drupal --drupal-url https://your-drupal-server.com" \
    --outputTransport streamableHttp
  ```

#### Debian (glibc) images

The images above are built on Alpine Linux, which uses musl. Some servers need glibc instead. Examples are Python packages that publish only `manylinux` wheels, and npm packages whose prebuilt native binaries are glibc-only. For those, each image has a Debian counterpart, built on `node:24-trixie-slim`:

| Alpine (default) | Debian (glibc) |
| ---------------- | -------------- |
| `latest`         | `debian`       |
| `uvx`            | `uvx-debian`   |
| `deno`           | `deno-debian`  |

```bash
docker run -it --rm -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" supercorp/supergateway:uvx-debian \
  --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp
```

Each version is also tagged on its own, as `<version>-debian`, `<version>-uvx-debian` and `<version>-deno-debian`, and release candidates get `next-debian`, `next-uvx-debian` and `next-deno-debian`. To add system packages to a Debian image, use `apt-get` rather than `apk`.

#### Keeping OAuth sign-ins

(4.5.0) A server [signed in to with OAuth](docs/mcp-oauth.md) keeps its tokens in `/var/lib/supergateway/oauth` in the images (`SUPERGATEWAY_OAUTH_DIR`, which only OAuth reads). Without a volume there, they go with the container. Mount one to keep them, and use the same one to sign in ahead of time:

```bash
docker run -it --rm -v supergateway-tokens:/var/lib/supergateway -v "$PWD/servers.json:/servers.json:ro" \
  supercorp/supergateway oauth login notes --config /servers.json --oauthLoginMethod paste

docker run -d -p 8000:8000 -v supergateway-tokens:/var/lib/supergateway -v "$PWD/servers.json:/servers.json:ro" \
  supercorp/supergateway --config /servers.json
```

- A named volume works whether the container runs as root (the default) or as `--user node`. Keep to one of them: the gateway uses only a token directory its own user owns.
- A host directory (`-v ./tokens:/var/lib/supergateway`) must be writable by the container's user: root, or 1000 for `--user node`. The gateway makes `oauth` in it, private to that user.
- A container run as an arbitrary user id (OpenShift) can't write `/var/lib/supergateway`: mount a volume it can write there, or set `SUPERGATEWAY_OAUTH_DIR` to a directory it can.
- Nothing is mounted unless you mount it: the images declare no `VOLUME`.

### Building the Image Yourself

Build from this checkout:

```bash
npm ci
npm run pack:release
docker build -f docker/base.Dockerfile -t supergateway \
  --build-arg VERSION="$(node -p "require('./.release/manifest.json').version")" \
  --build-arg PACKAGE_SHA256="$(node -p "require('./.release/manifest.json').sha256")" .

docker run -it --rm -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" supergateway \
  --stdio "npx -y @modelcontextprotocol/server-filesystem ." --outputTransport streamableHttp
```

### Run MCP servers on Kubernetes (Helm chart)

(4.5.0) A Helm chart runs the same images. Its values hold a [config file](docs/combine-multiple-mcp-servers.md), under `config`:

```yaml
# values.yaml
config:
  outputTransport: streamableHttp
  healthEndpoint: /healthz
  healthCheck: server
  mcpServers:
    fetch:
      command: uvx
      args: [mcp-server-fetch]
image:
  variant: uvx
apiKey:
  existingSecret: mcp-keys # a Secret with the keys under `api-keys`, one per line
```

```bash
helm install mcp oci://ghcr.io/supercorp-ai/charts/supergateway -f values.yaml
```

Clients in the cluster use `http://mcp-supergateway/fetch/mcp` with a key.

- The chart's version is the Supergateway version it runs. Release candidates are pre-release chart versions: Helm installs them only with `--version` or `--devel`.
- The config's top-level `healthEndpoint` is the readiness probe. The other values are only about Kubernetes: the image variant, API keys from a Secret, the Service, an Ingress, resources and scheduling. The pod runs as the images' non-root `node` user.
- OAuth sign-ins last as long as the pod unless `persistence.enabled` gives them a volume (a claim the chart makes, one of yours, or any writable volume). More than one replica needs `ReadWriteMany` storage. See [OAuth sign-ins](charts/supergateway/README.md#oauth-sign-ins).
- The chart is signed like the images. See its [README](charts/supergateway/README.md) for every value and how to verify it.

## Verifying what you downloaded

Everything we publish can be traced to the exact commit and GitHub workflow that built it: the npm package has provenance, the executables have build attestations, and images from 4.5.0 are signed and carry an SBOM. You don't have to check. [Verifying what you downloaded](docs/verify.md) has the commands.

## Recipes

Complete setups for what people build most often, in [docs/host-mcp-server.md](docs/host-mcp-server.md):

- [A gateway per user](docs/host-mcp-server.md#a-gateway-per-user): each user's own key and token
- [Behind a reverse proxy](docs/host-mcp-server.md#behind-a-reverse-proxy): HTTPS on a public name with nginx
- [Docker and Kubernetes](docs/host-mcp-server.md#docker-and-kubernetes): a pinned image, a readiness probe that checks the server
- [Docker Compose](docs/host-mcp-server.md#docker-compose): a health check and the key in a file
- [systemd](docs/host-mcp-server.md#systemd): a hardened Linux service
- [Windows service](docs/host-mcp-server.md#windows-service): with WinSW
- [Host an MCP server for free on Render](docs/host-mcp-server.md#host-an-mcp-server-for-free-on-render): one click, no payment method
- [Cloud Run, Railway and Fly.io](docs/deploy-cloud-run-railway-fly.md): the platform's port with `--port "$PORT"`
- [From your own program](docs/host-mcp-server.md#from-your-own-program): a test suite, a desktop app, an agent

### Behind a reverse proxy

Moved to [Behind a reverse proxy](docs/host-mcp-server.md#behind-a-reverse-proxy): nginx settings for streams, `--baseUrl` under a path, and web pages.

### Docker and Kubernetes

Moved to [Docker and Kubernetes](docs/host-mcp-server.md#docker-and-kubernetes): pinned tags, shutdown, readiness and liveness probes, replicas and OAuth volumes.

## Add a remote MCP server to Claude Desktop

Claude Desktop's config file starts commands, so Supergateway connects it to a remote Streamable HTTP or SSE server. For a server that only speaks SSE, use `--sse` and its SSE URL instead of `--streamableHttp`.

### NPX-based MCP Server Example

```json
{
  "mcpServers": {
    "remoteExampleNpx": {
      "command": "npx",
      "args": [
        "-y",
        "supergateway",
        "--streamableHttp",
        "https://mcp.example.com/mcp"
      ]
    }
  }
}
```

### Docker-based MCP Server Example

```json
{
  "mcpServers": {
    "remoteExampleDocker": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "supercorp/supergateway",
        "--streamableHttp",
        "https://mcp.example.com/mcp"
      ]
    }
  }
}
```

## Add a remote MCP server to Cursor

Cursor takes URLs itself; use Supergateway with it to [filter or rename tools](docs/command-line-flags.md), or for a server Cursor can't reach on its own. The `mcpServers` entries are the same as for Claude Desktop, in Cursor's `mcp.json`.

**Note:** Although the setup supports sending headers via the `--header` flag, if you need to pass an Authorization header (which typically includes a space, e.g. `"Bearer 123"`), you must use the `--oauth2Bearer` flag due to a known Cursor bug with spaces in command-line arguments.

## Troubleshooting

### `Streamable HTTP error: Error POSTing to endpoint (HTTP 404)`

The client wants Streamable HTTP at `/mcp`, but the gateway serves SSE, which `--stdio` serves unless told otherwise, at `/sse` and `/message`. Nothing answers at `/mcp`, so the gateway returns `404`. Add `--outputTransport streamableHttp`; the URL is then `http://<host>:8000/mcp`. Newer MCP SDK clients print `Error POSTing to endpoint:` followed by the gateway's answer (`Cannot POST /mcp`) instead of the status code.

### `SSE error: Non-200 status code (404)`

The reverse: the client uses SSE (a URL ending in `/sse`), but the gateway serves Streamable HTTP at `/mcp`. Give the client `http://<host>:8000/mcp` and its Streamable HTTP transport, or, for a client that only speaks SSE, leave out `--outputTransport streamableHttp`. The same error comes from a path that doesn't match `--ssePath`.

### `401 Unauthorized` from the gateway

The gateway has a key (`--apiKey`, `--apiKeyFile` or `SUPERGATEWAY_API_KEY`). Clients send it as `Authorization: Bearer <key>` or `X-API-Key: <key>`. See [API key authentication](#add-api-key-authentication-to-any-mcp-server).

### The remote server answers `401`

It needs a login or a token. Add `--oauth` to have the gateway sign in ([Signing in](docs/mcp-oauth.md)), or send a token with `--oauth2Bearer`.

### `403 Forbidden: origin not allowed` or `host not allowed`

A web page in a browser was refused. Only browsers are affected. List the page's origin with `--cors`, or set a key. See [Security](#security).

### The gateway stops as soon as the script that started it moves on

It stops when its stdin closes. Start it with stdin from `/dev/null` (`< /dev/null`), or keep the pipe open. See [Shutdown](#shutdown).

### An error about the Node version

Supergateway 4 needs Node 20 or newer. Check with `node --version`, or use the [Docker image](#run-any-mcp-server-in-docker-over-http) or a [standalone executable](#without-node-standalone-executables), which bring their own Node.

### A bearer token with a space in Cursor

Cursor has a known bug with spaces in command-line arguments. Use `--oauth2Bearer "<token>"` instead of `--header "Authorization: Bearer <token>"`.

### `--baseUrl` host is not used

In stdio→SSE mode only the path of `--baseUrl` reaches clients: `--baseUrl https://mcp.example.com/gateway` makes the message endpoint `/gateway/message`, and clients post to the host they connected through. Clients that need an absolute endpoint URL, such as Copilot Studio, should use `--outputTransport streamableHttp`.

## Additional resources

- [Superargs](https://github.com/supercorp-ai/superargs) - provide arguments to MCP servers during runtime.

## Contributors

- [@aristow1](https://github.com/aristow1)
- [@ujjwalD16](https://github.com/ujjwalD16)
- [@sableproof](https://github.com/sableproof)
- [@NarenAdithya14](https://github.com/NarenAdithya14)
- [@p0larb3ar](https://github.com/p0larb3ar)
- [@Wlain](https://github.com/Wlain)
- [@ivanlee1999](https://github.com/ivanlee1999)
- [@adiityaaa19](https://github.com/adiityaaa19)
- [@iyuzhang](https://github.com/iyuzhang)
- [@Jaketdaniels](https://github.com/Jaketdaniels)
- [@majokr](https://github.com/majokr)
- [@mangeshraut712](https://github.com/mangeshraut712)
- [@tannisroot](https://github.com/tannisroot)
- [@hugosmoreira](https://github.com/hugosmoreira)
- [@Priestess-OriginiumProject](https://github.com/Priestess-OriginiumProject)
- [@allthatjazzleo](https://github.com/allthatjazzleo)
- [@thaisingle](https://github.com/thaisingle)
- [@iamarica](https://github.com/iamarica)
- [@orshih6](https://github.com/orshih6)
- [@Teycir](https://github.com/Teycir)
- [@Pst-itsl1](https://github.com/Pst-itsl1)
- [@amanverma-wsu](https://github.com/amanverma-wsu)
- [@swarnpriya](https://github.com/swarnpriya)
- [@gaopeng32](https://github.com/gaopeng32)
- [@basavesh](https://github.com/basavesh)
- [@HexMystic](https://github.com/HexMystic)
- [@Liam-G](https://github.com/Liam-G)
- [@freyesperales](https://github.com/freyesperales)
- [@GGGCI](https://github.com/GGGCI)
- [@falhenaki](https://github.com/falhenaki)
- [@oralabteam](https://github.com/oralabteam)
- [@nfortea](https://github.com/nfortea)
- [@shivasymbl](https://github.com/shivasymbl)
- [@cesar-blog](https://github.com/cesar-blog)
- [@twinity1](https://github.com/twinity1)
- [@wandergis](https://github.com/wandergis)
- [@remidebette](https://github.com/remidebette)
- [@raja-anbazhagan](https://github.com/raja-anbazhagan)
- [@plutonji](https://github.com/plutonji)
- [@madrover](https://github.com/madrover)
- [@1235467](https://github.com/1235467)
- [@medram](https://github.com/medram)
- [@wunsir](https://github.com/wunsir)
- [@joshmouch](https://github.com/joshmouch)
- [@akularefiner](https://github.com/akularefiner)
- [@Cipppp](https://github.com/Cipppp)
- [@alibek-sumup](https://github.com/alibek-sumup)
- [@davibaldin](https://github.com/davibaldin)
- [@Sodawyx](https://github.com/Sodawyx)
- [@brrock](https://github.com/brrock)
- [@jwalitptl](https://github.com/jwalitptl)
- [@jakajancar](https://github.com/jakajancar)
- [@thedadams](https://github.com/thedadams)
- [@iutx](https://github.com/iutx)
- [@hxy91819](https://github.com/hxy91819)
- [@gamedevsam](https://github.com/gamedevsam)
- [@davidferlay](https://github.com/davidferlay)
- [@bossanyit](https://github.com/bossanyit)
- [@bbracha-evinced](https://github.com/bbracha-evinced)
- [@homer6](https://github.com/homer6)
- [@aleleba](https://github.com/aleleba)
- [@bimax](https://github.com/bimax)
- [@essentialols](https://github.com/essentialols)
- [@gcoinstash-cmd](https://github.com/gcoinstash-cmd)
- [@nullStack65](https://github.com/nullStack65)
- [@srijan](https://github.com/srijan)
- [@TheItschi](https://github.com/TheItschi)
- [@wowsofine](https://github.com/wowsofine)
- [@yanziwei](https://github.com/yanziwei)
- [@tttcoding666](https://github.com/tttcoding666)
- [@aneasystone](https://github.com/aneasystone)
- [@luyunfeng-bytedance](https://github.com/luyunfeng-bytedance)
- [@kvick-games](https://github.com/kvick-games)
- [@nowireless4u](https://github.com/nowireless4u)
- [@paul-maas](https://github.com/paul-maas)
- [@ArnaudBger](https://github.com/ArnaudBger)
- [@alvaroalon2](https://github.com/alvaroalon2)
- [@oshaban](https://github.com/oshaban)
- [@springbrookconsultingllc-byte](https://github.com/springbrookconsultingllc-byte)
- [@jstar0](https://github.com/jstar0)
- [@v8eta](https://github.com/v8eta)
- [@zaggash](https://github.com/zaggash)
- [@0xt3ch](https://github.com/0xt3ch)
- [@werebear73](https://github.com/werebear73)
- [@move-hoon](https://github.com/move-hoon)
- [@dustindoan](https://github.com/dustindoan)
- [@swarthyplacebo](https://github.com/swarthyplacebo)
- [@ildunari](https://github.com/ildunari)
- [@tamermina](https://github.com/tamermina)
- [@frankstupak](https://github.com/frankstupak)
- [@brainoir](https://github.com/brainoir)
- [@JuliaF1988](https://github.com/JuliaF1988)
- [@terjefl](https://github.com/terjefl)
- [@yangzinan](https://github.com/yangzinan)
- [@ckhsponge](https://github.com/ckhsponge)
- [@AxelFooley](https://github.com/AxelFooley)
- [@Growdy](https://github.com/Growdy)
- [@sulivanti](https://github.com/sulivanti)
- [@EvanSchalton](https://github.com/EvanSchalton)
- [@suneetagarwalre-boop](https://github.com/suneetagarwalre-boop)
- [@edmcman](https://github.com/edmcman)
- [@noyoa](https://github.com/noyoa)
- [@JamesSlocumIH](https://github.com/JamesSlocumIH)
- [@mike12806](https://github.com/mike12806)
- [@oscar-izval](https://github.com/oscar-izval)
- [@haissamtariqzaman](https://github.com/haissamtariqzaman)
- [@rubenmajor2](https://github.com/rubenmajor2)
- [@quigles1977](https://github.com/quigles1977)
- [@jmcgurk2](https://github.com/jmcgurk2)
- [@maxx3250](https://github.com/maxx3250)
- [@julioccorderoc](https://github.com/julioccorderoc)
- [@logan-crosby](https://github.com/logan-crosby)
- [@BishopMartin](https://github.com/BishopMartin)
- [@gkinter](https://github.com/gkinter)
- [@JoeLuker](https://github.com/JoeLuker)
- [@agerit-programator2](https://github.com/agerit-programator2)
- [@sfasching](https://github.com/sfasching)
- [@RussellZager](https://github.com/RussellZager)
- [@Farzy](https://github.com/Farzy)
- [@body-cmd](https://github.com/body-cmd)
- [@cosmic-fire-eng](https://github.com/cosmic-fire-eng)
- [@0xbrainkid](https://github.com/0xbrainkid)
- [@dangdinhquan](https://github.com/dangdinhquan)
- [@iandol](https://github.com/iandol)
- [@micci184](https://github.com/micci184)
- [@manmao](https://github.com/manmao)
- [@sibelius](https://github.com/sibelius)
- [@NathanNeves](https://github.com/NathanNeves)
- [@Avi-Robusta](https://github.com/Avi-Robusta)
- [@yakovyarmo](https://github.com/yakovyarmo)
- [@GhimBoon](https://github.com/GhimBoon)
- [@akirilyuk](https://github.com/akirilyuk)
- [@ongeluk](https://github.com/ongeluk)
- [@dparkmit24](https://github.com/dparkmit24)
- [@glani](https://github.com/glani)
- [@enxilium](https://github.com/enxilium)
- [@scalabreseGD](https://github.com/scalabreseGD)
- [@davidjitca](https://github.com/davidjitca)
- [@sbatista-uc](https://github.com/sbatista-uc)
- [@terafin](https://github.com/terafin)
- [@ecdesigns2007](https://github.com/ecdesigns2007)
- [@brendandebeasi](https://github.com/brendandebeasi)
- [@waldman](https://github.com/waldman)
- [@O7Furkan17](https://github.com/O7Furkan17)
- [@HalmSascha](https://github.com/HalmSascha)
- [@Paul-Kyle](https://github.com/Paul-Kyle)
- [@janosborst](https://github.com/janosborst)
- [@MartinZvelebil](https://github.com/MartinZvelebil)
- [@longfin](https://github.com/longfin)
- [@griffinqiu](https://github.com/griffinqiu)
- [@folkvir](https://github.com/folkvir)
- [@wizizm](https://github.com/wizizm)
- [@dtinth](https://github.com/dtinth)
- [@rajivml](https://github.com/rajivml)
- [@NicoBonaminio](https://github.com/NicoBonaminio)
- [@sibbl](https://github.com/sibbl)
- [@podarok](https://github.com/podarok)
- [@jmn8718](https://github.com/jmn8718)
- [@TraceIvan](https://github.com/TraceIvan)
- [@zhoufei0622](https://github.com/zhoufei0622)
- [@ezyang](https://github.com/ezyang)
- [@aleksadvaisly](https://github.com/aleksadvaisly)
- [@wuzhuoquan](https://github.com/wuzhuoquan)
- [@mantrakp04](https://github.com/mantrakp04)
- [@mheubi](https://github.com/mheubi)
- [@mjmendo](https://github.com/mjmendo)
- [@CyanMystery](https://github.com/CyanMystery)
- [@earonesty](https://github.com/earonesty)
- [@StefanBurscher](https://github.com/StefanBurscher)
- [@tarasyarema](https://github.com/tarasyarema)
- [@pcnfernando](https://github.com/pcnfernando)
- [@Areo-Joe](https://github.com/Areo-Joe)
- [@Joffref](https://github.com/Joffref)
- [@michaeljguarino](https://github.com/michaeljguarino)
- [@qdrddr](https://github.com/qdrddr)
- [@Shellishack](https://github.com/Shellishack)
- [@anyuan95](https://github.com/anyuan95)

## Contributing

Issues and PRs welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). For help, ask on [Discord](https://discord.gg/CudcAH53yF) ([SUPPORT.md](SUPPORT.md)); report security issues privately ([SECURITY.md](SECURITY.md)). Accessibility: [ACCESSIBILITY.md](ACCESSIBILITY.md).

## Tests

Supergateway is tested with the Node Test Runner.

To run the suite locally you need Node **24+**. Using [nvm](https://github.com/nvm-sh/nvm) you can install and activate it with:

```bash
nvm install 24
nvm use 24
npm install
npm run build
npm test
```

The `tests/helpers/mock-mcp-server.js` script provides a local MCP server so all
tests run without network access.

Two more checks compare this build with the last release, and need the network to fetch it. CI runs both on every pull request:

```bash
npm run test:versions   # the same client against the release and this build, side by side
npm run test:released   # the release's own end-to-end tests, run against this build
```

A difference that is meant is written down with its reason in `tests/crossVersion.intended.ts` or `tests/releasedTests.intended.json`; any other fails.

## License

[MIT License](LICENSE)
