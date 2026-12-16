![Supergateway: Run stdio MCP servers over SSE and WS](https://raw.githubusercontent.com/supercorp-ai/supergateway/main/supergateway.png)

**Supergateway** runs **MCP stdio-based servers** over **SSE (Server-Sent Events)** or **WebSockets (WS)** with one command. This is useful for remote access, debugging, or connecting to clients when your MCP server only supports stdio.

Questions, ideas or just want to chat? Join the community on [Discord](https://discord.gg/CudcAH53yF).

Supported by:

- [Supercov](https://supercov.com) — Coverage for coding agents and software factories 🌙
- [Superinterface](https://superinterface.ai)
- [Supercorp](https://supercorp.ai)

## Installation & Usage

Run Supergateway via `npx`:

```bash
npx -y supergateway --stdio "uvx mcp-server-git"
```

- **`--stdio "command"`**: Command that runs an MCP server over stdio
- **`--sse "https://mcp-server-ab71a6b2-cd55-49d0-adba-562bc85956e3.supermachine.app"`**: SSE URL to connect to (SSE→stdio mode)
- **`--streamableHttp "https://mcp-server.example.com/mcp"`**: Streamable HTTP URL to connect to (StreamableHttp→stdio mode)
- **`--outputTransport stdio | sse | ws | streamableHttp`**: Output MCP transport (default: `sse` with `--stdio`, `stdio` with `--sse` or `--streamableHttp`). A remote server given with `--sse` or `--streamableHttp` can be served over `sse`, `ws` or `streamableHttp` too; see [Remote server → SSE, WS or Streamable HTTP](#remote-server--sse-ws-or-streamable-http)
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
- **`--logLevel debug | info | none`**: Controls logging level (default: `info`). Use `debug` for more verbose logs, `none` to suppress all logs except the [startup warnings](#security).
- **`--logFormat text | json`**: Log line format (default: `text`). `json` writes one JSON object per line with `time`, `level`, `msg` and, when a log call carries values, `data`, for ELK and similar log pipelines. Logs go to the same streams as `text`, so stdio output still carries only MCP messages. Once the port is open, the line with `"event": "listening"` gives the bound port and each server's URL, so a script started with `--port 0` can read where to connect instead of parsing text (4.5.0):

  ```text
  {"time":"…","level":"info","msg":"Listening on port 51234","event":"listening","data":{"port":51234,"servers":[{"name":"default","path":"/","outputTransport":"sse","url":"http://localhost:51234/sse"}]}}
  ```

  For example: `supergateway --stdio "…" --port 0 --logFormat json | jq -r --unbuffered 'select(.event == "listening") | .data.servers[0].url'`

- **`--cors`**: Enable CORS (stdio→SSE or stdio→WS mode). Use `--cors` with no values to allow all origins, or supply one or more allowed origins (e.g. `--cors "http://example.com"` or `--cors "/example\\.com$/"` for regex matching). With origins, a web page from any other origin can't open a WebSocket either (`403`); clients that aren't browsers send no origin and are unaffected. Without `--cors` or a key, a page on another site in this machine's browser can't open a WebSocket to the gateway at a loopback address, or at this machine's own address or local name (see [Security](#security)).
- **`--healthEndpoint /healthz`**: Register one or more endpoints (every mode but stdio output; can be used multiple times) that respond with `"ok"`
- **`--healthCheck gateway | server`**: What the health endpoints check (default: `gateway`). `gateway` answers `"ok"` while the gateway is up. `server` also checks the MCP server: it starts one (or, for `--sse`/`--streamableHttp`, opens a session with the remote server), initializes and pings it, and stops it. It answers `"ok"` if the server responded within 10 seconds, and `503` with the reason otherwise (e.g. `unhealthy: the server exited (code=1, signal=null)`). The answer is reused for 10 seconds, so polling every second starts at most one server per 10 seconds. The startup log says when health turns bad and when it recovers
- **`--toolPrefix "github_"`**: Put this before every tool name the server lists, so `search` becomes `github_search` (all modes). Clients call the tool by that name, and the server still gets its own. It is used as given, so include a separator. Tool names may be letters, digits, `_`, `-` and `.`, at most 128 characters; the gateway warns about a prefix or name outside that
- **`--tools search --tools get_issue`**: Expose only these tools, by the server's own names (all modes). The others are left out of `tools/list`, and a call to one is refused with `-32602 Unknown tool`, as a server refuses a tool it doesn't have, without reaching the server. A bare `--tools` exposes none
- **`--toolName search=github_search`**: Give one tool another name: its own name, `=`, and the name clients see (all modes; repeat for several tools). Clients see and call it by exactly that name (`--toolPrefix` goes on the other tools only), and a call by the old name is refused as for a tool the server doesn't have. `--tools` keeps using the server's own names. Two tools may swap names; two can't get the same one. In a config file it is [`toolNames`](#several-servers-from-a-config-file)
- **`--apiKey "some-key"`**: Require clients to present this key, as `Authorization: Bearer <key>` or `X-API-Key: <key>` (stdio→SSE, stdio→WS or stdio→Streamable HTTP mode; can be used multiple times). Also `SUPERGATEWAY_API_KEY=some-key`. See [Requiring an API key](#requiring-an-api-key)
- **`--apiKeyFile /run/secrets/keys`**: Accept the keys in this file, one per line (blank lines are skipped). Also `SUPERGATEWAY_API_KEY_FILE=/run/secrets/keys`
- **`--exitWithProcess <pid>`**: Shut down, stopping the MCP server, when process `<pid>` exits (all modes). Pass the launcher's PID (e.g. `$$`); it need not be the direct parent, so it works through `npx`. Checked about once a second. A launcher that spawns Supergateway with a stdin pipe doesn't need this: since 4.0 Supergateway exits when its stdin closes.
- **`--oauth`**, **`--oauthClientId`** and the other `--oauth*` flags: Sign in to the remote server with OAuth (SSE→stdio or Streamable HTTP→stdio mode). See [Signing in to remote servers](#signing-in-to-remote-servers-oauth) (4.5.0)
- **`--jwtIssuer https://id.example.com`**, **`--jwtAudience`**: Let in clients with access tokens from your identity provider (stdio→SSE, stdio→WS or stdio→Streamable HTTP mode). See [Requiring a sign-in from clients](#requiring-a-sign-in-from-clients-jwt) (4.5.0)
- **`--config servers.json`**: Read servers and settings from a config file instead of the server flags. See [Several servers from a config file](#several-servers-from-a-config-file)
- **`--checkConfig`**: With `--config`, check the file, list each server's path and output, and exit
- **`--printConfig`**: Print the resolved config and exit. Keys, bearer tokens, every `env` value, the query of every URL and headers with sensitive names are replaced; so are client secrets, and in an `oauth` object every field supergateway doesn't know to be plain, so a misspelled secret's name still hides its value; command lines (`args`, `stdio`) are printed as written, so read it over before sharing it. Without `--config` it prints the file equivalent to the command line given

## Use with coding agents

[Skills](plugins/supergateway) that teach Claude Code, Codex, Cursor, Copilot and other agents to set up Supergateway with the right flags: Streamable HTTP, a health check, and `127.0.0.1` or an API key wherever it listens.

- Claude Code: `claude plugin install supergateway --marketplace supercorp-ai/supergateway`
- Other agents: `npx skills add supercorp-ai/supergateway`

## What's new since 3.x

Still on 3.4.3? A typical 3.x command line works unchanged. [Coming from 3.x](docs/coming-from-3x.md) lists what you could notice when you upgrade, and which workarounds you can drop.

- **Several servers on one port** from a [config file](#several-servers-from-a-config-file) in the `mcpServers` format clients use (4.2.0), or [combined into one MCP server](#combining-servers-on-one-url) (4.2.0).
- **[`--apiKey`](#requiring-an-api-key)** to require a key from clients (4.2.0), and **`--host`** to choose the address to listen on (4.2.0). See [Security](#security).
- **Health endpoints that check the server**: `--healthCheck server` answers `503` with the reason when the server can't start or answer (4.2.0). See [Docker and Kubernetes](#docker-and-kubernetes).
- **Tool names**: `--toolPrefix` and `--tools` (4.2.0), and `--toolName` or [`toolNames`](#several-servers-from-a-config-file) to rename single tools (4.4.0).
- **A server process per client**: each SSE and WebSocket connection gets its own (4.1.0). [Sharing and pooling processes](#server-processes), with [which servers can be shared](#which-servers-can-be-shared) (4.5.0).
- **`--logFormat json`**: one JSON object per log line (4.2.0).
- **Remote servers over any transport**: `--sse` and `--streamableHttp` served over SSE, WebSocket or Streamable HTTP ([details](#remote-server--sse-ws-or-streamable-http), 4.2.0).
- **A library API**: [`startSupergateway`](#from-code), with [status](#status) and [hooks](#hooks) (4.5.0).
- **[Standalone executables](#without-node-standalone-executables)** with Node built in, and a Homebrew formula (4.2.0).
- **[Debian (glibc) images](#debian-glibc-images)**: `debian`, `uvx-debian` and `deno-debian` (4.5.0).
- **[Signed images](#verifying-what-you-downloaded)** with an SBOM (4.5.0).
- **[A Helm chart](#kubernetes-helm)** set up by a config file (4.5.0).
- **[Recipes](#recipes)** for a gateway per user, a reverse proxy, Docker and Kubernetes, Docker Compose, systemd, a Windows service, Render's free plan, and starting it from code.

## stdio → SSE

Expose an MCP stdio server as an SSE server:

```bash
npx -y supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
    --port 8000 --baseUrl http://localhost:8000 \
    --ssePath /sse --messagePath /message
```

- **Subscribe to events**: `GET http://localhost:8000/sse`
- **Send messages**: `POST http://localhost:8000/message`
- Each SSE connection gets its own server process.

## SSE → stdio

Connect to a remote SSE server and expose locally via stdio:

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

## Streamable HTTP → stdio

Connect to a remote Streamable HTTP server and expose locally via stdio:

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
    --port 8000
```

### Stateful mode

```bash
npx -y supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
    --outputTransport streamableHttp --stateful \
    --sessionTimeout 60000 --port 8000
```

The Streamable HTTP endpoint defaults to `http://localhost:8000/mcp` (configurable via `--streamableHttpPath`).

## stdio → WS

Expose an MCP stdio server as a WebSocket server:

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

## Requiring an API key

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

Two startup warnings on stderr say when one of these is missing, even with `--logLevel none`: `WARNING: No API key is set` (see [Requiring an API key](#requiring-an-api-key)), and, for stdio→WS without `--cors` or a key, `WARNING: Neither --cors nor an API key is set`. Neither changes what the gateway does. To report a vulnerability, see [SECURITY.md](SECURITY.md).

Without a key, the gateway also refuses two things a web page in its visitor's browser could try against a gateway on that visitor's own machine. Both apply only to a browser's requests from this machine: those that reach it on a loopback address (`127.0.0.1`, `::1`), and those sent to one of its own other addresses (its LAN address, say). Clients that aren't browsers send no `Origin`, and connections from other machines are not checked, so neither is ever affected:

- **DNS rebinding.** A page at a name of its own that now points at this machine, asking same-origin, gets `403` (`Forbidden: host not allowed`), logged once per name. Names of this machine (`localhost`, `*.localhost`, any address) are never refused. At this machine's other addresses, only a request whose `Host` carries the gateway's own port is refused: a tunnel or proxy on this machine sends its own port or none, so it is not affected there. If you serve a web page on a public name through a tunnel or proxy on this machine that forwards to loopback, and it uses the gateway on that same name, allow it with `--cors` and its origin (or `--baseUrl` with that name, for SSE).
- **A page on another site over WebSocket, without `--cors`.** Gets `403` (`Forbidden: origin not allowed`), logged with the `--cors` that would allow it. Pages on this machine or a network it is on (`localhost`, `*.localhost`, a private, `100.64.0.0/10`, link-local or unique local address, or one of this machine's own addresses) and browser extensions still connect. A page served from any other address is another site. At this machine's other addresses, this applies only when the page opened the gateway at an address or a local network name (`localhost`, `*.localhost`, `*.local`, `*.lan`, `*.home.arpa`, or a name without a dot); a public name served through a proxy is not affected.

Neither covers browsers on other machines. Nor does the rebinding check, at this machine's other addresses, cover a gateway listening on port 80, since a browser sends no port for it. When other machines can reach the gateway, or it listens on port 80, use `--apiKey` (or `jwt`).

## Several servers from a config file

`--config` reads the `mcpServers` file that Claude Desktop and other MCP clients use, so a client's file works as-is. Each server is served at `/<name>` on one port:

```jsonc
{
  "port": 8000,
  "mcpServers": {
    "git": { "command": "uvx", "args": ["mcp-server-git"] },
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "./my-folder"],
      "outputTransport": "streamableHttp",
      "apiKey": "${FILES_KEY}",
    },
  },
}
```

```bash
npx -y supergateway --config servers.json
```

- `git` is served over SSE at `http://localhost:8000/git/sse` and `/git/message`; `files` over Streamable HTTP at `http://localhost:8000/files/mcp`.
- **A server** is `command` + `args` (run without a shell, as clients run them), `stdio` (a shell command line, as `--stdio`), or `url` + `type` (`sse` or `http`). `env` and `cwd` set its environment and directory.
- **Any option** from the list above can be set on a server, by its flag name (`outputTransport`, `stateful`, `cors`, `headers`, `apiKey`, `healthEndpoint`, `toolPrefix`, `tools`, ...). Set at the top level, it is the default for every server. Defaults are the command line's: a local server is served over SSE, a `url` one on stdio. A top-level `headers` or `oauth2Bearer` in a file that also has a remote server is that server's: a local or combined server that only inherits it doesn't put its credentials (the bearer token and headers named like `Authorization`, `*-Token` or `*-Key`) on its responses. Set them on the server itself to do that.
- **`toolNames`** gives some of a server's tools other names, by the server's own name: `"toolNames": { "doctor": "environment_check" }`. On the command line, it is `--toolName doctor=environment_check`, once per tool.
  - Clients see and call each renamed tool by exactly its new name: `toolPrefix` goes on the other tools only. A call by the old name is refused, as for a tool the server doesn't have.
  - A new name is 1 to 128 letters, digits, `_`, `-` and `.`, and two tools can't get the same one. Two tools may swap names.
  - `tools` keeps using the server's own names. A tool whose name is another's new name is left out, with a line in the log, and that name calls the renamed one.
  - A rename of a tool the server doesn't have is logged once.
- **`path`** serves a server somewhere other than `/<name>`. A name that can't be part of a URL needs one. The gateway refuses to start if a server's URL would be answered by another server or by the gateway's own `healthEndpoint`.
- **`port`, `host`, `logLevel`, `logFormat`, `exitWithProcess`** and the top-level `healthEndpoint` are the gateway's own. A top-level `healthEndpoint` answers for the whole gateway; one on a server is under that server's path. With `"healthCheck": "server"`, a server's own health endpoints check that server; with two or more servers, the gateway's stay `"ok"` while the gateway is up, so one failing server doesn't fail the whole gateway. A file with one server runs as that server alone, as its command line would, so there the top-level endpoints check it too.
- **`apiKey`** on a server locks that server only, and replaces a top-level `apiKey`. An empty list is refused; to leave one server without a key, set `apiKey` on the servers that need one instead of at the top level. Keys from `--apiKey`, `--apiKeyFile` or `SUPERGATEWAY_API_KEY` lock every server.
- **`"disabled": true`** skips a server. Keys only clients use (`autoApprove`, `timeout`, `disabledTools`, ...) are warned about and ignored. Any other unknown key is an error that suggests the closest known one.
- **`${VAR}`**, `${VAR:-default}` and `${env:VAR}` are replaced from the environment in every value except a `stdio` command line, which the shell expands itself. A variable that isn't set is an error. `$$` is a literal `$`.
- **Flags beside `--config`** may be the gateway's own (`--port`, `--host`, `--logLevel`, `--logFormat`, `--exitWithProcess`, `--healthEndpoint`, `--apiKey`, `--apiKeyFile`). They override the file, and the startup log says so. A server flag such as `--stateful` is refused, because it would be unclear which server it means; an `--oauth*` or `--jwt*` flag is ignored with a warning saying where it goes in the file.
- With more than one server, each log line about a server starts with its name (`[git]`), and JSON logs give it a `server` field.
- On Windows, `"command": "npx"` works as it does in other clients: a command that is a script, such as `npx.cmd`, runs through `cmd.exe`, and each argument still reaches the server as written. `stdio` runs through the shell.
- Comments and trailing commas are allowed (JSONC). Run `--checkConfig` after editing.

A `url` server is served like a local one when it has an output other than stdio (see [Remote server → SSE, WS or Streamable HTTP](#remote-server--sse-ws-or-streamable-http)): `"outputTransport": "streamableHttp"`, for example.

One `url` server may use stdio output beside servers on the port. This is for a client that launches Supergateway with a config file, such as Claude Desktop: it talks to that server over stdin and stdout, and other clients reach the rest over HTTP. All logs then go to stderr. The process belongs to the client that started it. When stdin closes, a signal arrives, or the stdio server stops (its remote server refused the first connection, for example), every server stops, and the exit code is the stdio server's.

### Combining servers on one URL

An entry with its own `mcpServers` serves them as one MCP server, at the entry's URL:

```jsonc
{
  "port": 8000,
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "dev": {
      "mcpServers": {
        "git": { "command": "uvx", "args": ["mcp-server-git"] },
        "files": {
          "command": "npx",
          "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
        },
        "docs": {
          "url": "https://docs.example.com/mcp",
          "type": "http",
          "toolPrefix": "docs_",
        },
      },
    },
  },
}
```

A client of `http://localhost:8000/dev/mcp` sees the tools, prompts and resources of all three.

- **Names are kept unless you rename them.** A request goes to the server that has the tool, prompt or resource it names. When two servers offer the same name, the first one listed wins and the other's is hidden; the log says so once. Set `toolNames` on a server to rename the tools that clash, or `toolPrefix` to rename all of its tools, and `tools` to choose which of a server's tools are shown. Prompts and resources are not renamed. Many tools behind one URL make a model's choice harder, so combine what belongs together.
- **Each session has its own servers,** started when the client initializes. A server that can't start is left out, with a line in the log; the session fails only if none starts. A server that stops later fails the calls it had, the client is told the lists changed, and the rest go on.
- **Requests from a server to the client** (sampling, roots, elicitation) work as they do for one server, on outputs that carry them (SSE, WebSocket, stateful Streamable HTTP).
- **The protocol version** is the lowest any of the servers answers; the capabilities are everything any of them has; their `instructions` are joined, each under its server's name.
- **Lists come as one page,** every server's in the order listed.
- **Settings for the URL** (`outputTransport`, `apiKey`, `cors`, `healthEndpoint`, ...) go on the entry. A combined server has `command`/`args`/`env`/`cwd`, `stdio`, or `url`/`type`/`headers`/`oauth2Bearer`, and `toolPrefix`/`tools`/`toolNames`. Combining goes one level deep.
- **On stdio** (`"outputTransport": "stdio"`), a combined entry is what a desktop client launches to reach several servers through one entry of its own config. It can run beside servers on the port, as a single remote server can.
- **2026-07-28** is answered when every combined server speaks it (the gateway asks them once a minute). Each request then starts only the server it is for; `server/discover` and the lists go to every server. If one server doesn't speak it, the entry answers the earlier versions, and clients that negotiate fall back.
- **Not yet:** tasks. Combined servers share one model context, so combine only servers you trust with each other's results.

### Server processes

By default every client gets a server process of its own: one per SSE or WebSocket connection, one per stateful Streamable HTTP session, and one per request in stateless mode and for 2026-07-28 requests. When the client is done, its process stops. That keeps clients apart, but each process costs memory, and a server that is slow to start is slow for every request.

These settings change that. They go in a [config file](#several-servers-from-a-config-file): on a server, on a combined server, or at the top level as a default. There are no flags for them yet.

```jsonc
{
  "mcpServers": {
    "fetch": {
      "command": "uvx",
      "args": ["mcp-server-fetch"],
      "outputTransport": "streamableHttp",
      "processSharing": "sequential", // reuse warm processes, one client at a time
      "maxProcesses": 4, // at most 4; further requests wait
      "processIdleTimeout": 300000, // an idle one is stopped after 5 minutes
    },
    "backlog": {
      "command": "backlog",
      "args": ["mcp", "start"],
      "outputTransport": "streamableHttp",
      "stateful": true,
      "processSharing": "all", // one process for every client
    },
  },
}
```

- **`"processSharing"`**: who may use a server process.
  - `"none"` (the default): every client gets its own, as described above.
  - `"sequential"`: a process serves one client at a time and is then kept for the next. A client gets a kept process only if that process was started with the same handshake (protocol version and client details), and only if it was left owing nothing: every request answered both ways. A kept process answers the next client's `initialize` with what it answered the first time. This removes the start-up cost of each request.
  - `"all"`: every client of the server shares its processes at once. The process sees one client, the gateway: it is initialized once, with no client capabilities, and each client's `initialize` is answered from that.
    - Each client still sees a server of its own: its request ids, progress, cancellations, subscriptions, log level and tasks stay its own.
    - What the server asks a client during a call (sampling, elicitation, roots) goes to the one client with a call in flight; with none or several, the server is told no client can answer.
    - A client's cancellation, and the calls of a client that leaves, are passed on to the server as cancellations. For up to 5 s after, unless the server answers first, such a call still counts as in flight: what the server asks then, while another client also has a call in flight, is refused rather than sent to either, and so is a question once its client has left.
    - Clients asking for different protocol versions in `initialize` get a process for each version while `maxProcesses` leaves room; those count toward it, and stop once idle. Without room, a client shares one of the others, one at its version if there is one, as before; when it is served at another version, the log says so.
    - A process that stops fails the requests it had, and is started again; its clients stay connected. The wait before a restart doubles from 1 s up to 30 s. After 5 restarts within a minute it gives up: the health check (`"healthCheck": "server"`) fails, and new clients get `503`. A process started for a `serverProcess` key or env counts its restarts on its own: when it gives up, only the clients of that key or env get `503`, for a minute.
    - Legacy clients and 2026-07-28 requests use separate shared processes.
  - With `jwt`, `"sequential"` and `"all"` share and reuse processes only among one user's clients, never between users: with `"all"`, each user has their own shared processes. `maxProcesses` then counts every user's processes together, as for [`serverProcess` keys](#hooks).
- **`"maxProcesses"`**: the most processes the server runs at once. For `"all"`, how many shared processes (1 by default), with clients spread across them; legacy and 2026-07-28 clients each have up to this many.
  - A stateless or 2026-07-28 request past it waits up to 30 s for a process, then gets `503` with `Retry-After`.
  - A new session past it (SSE, stateful HTTP) gets `503` with `Retry-After` at once; a WebSocket is closed with code 1013 (try again later).
- **`"minProcesses"`**: processes started up front and kept running (`"sequential"` or `"all"`). It also shows at startup whether the server starts at all. One that stops is started again, with the same waits as above.
- **`"processIdleTimeout"`**: ms an idle kept process waits before it is stopped (`"sequential"`). Never below `minProcesses`.
- **`"processStartTimeout"`**: ms from a process's first request until it says anything. Past it, the request fails and the process is stopped.
- **`"maxSessions"`**: the most live sessions (SSE, WebSocket, stateful Streamable HTTP) a server's URL takes. Past it, `503` with `Retry-After`, or WebSocket close code 1013.
- **`"requestTimeout"`**: ms a client's request may take. Past it, the request is cancelled at the server and answered with error `-32001`. Any server, local or remote; `initialize` is left to `processStartTimeout`. With `"all"`, only that client's request is cancelled, and it counts as in flight for up to 5 s more, as above.

Restarting a process that fails, the 30 s wait for room past `maxProcesses`, and the 5 s a stopped process has between SIGTERM and SIGKILL are fixed: they have no setting.

A setting that can't do anything where it is set is an error: `processIdleTimeout` without `"sequential"`, `maxSessions` on stateless HTTP, any process setting on a remote server. A top-level setting is a default, so it applies to the servers it can.

With `"healthCheck": "server"`, a server whose processes are pooled is checked through a process its clients use (the shared one with `"all"`); with every process busy, it counts as answering, and the check never makes a client wait.

#### Which servers can be shared

`"sequential"` and `"all"` let a server's processes serve more than one client, so whatever a process keeps between requests is shared too: an open browser page, a logged-in account, files it wrote, the "current" project or cluster. Every client also acts with the process's one set of credentials. Before you set either, check the server:

| Kind of server                | Examples                                                                                                                                 | Sharing                                                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Stateless lookups             | fetch, time, context7, aws-documentation, duckduckgo                                                                                     | Safe                                                                                                                  |
| API wrappers with one token   | GitHub or GitLab (with a personal access token), Notion, Atlassian, Slack (bot token), Supabase, Firecrawl, Brave, Exa, Tavily, Postgres | Safe if every client may act as that one identity, and share its quota                                                |
| Browser automation            | Playwright, Chrome DevTools, Puppeteer                                                                                                   | Not safe: clients share tabs, cookies and logins, and drive the same page                                             |
| Memory, notes and history     | server-memory, sequential-thinking                                                                                                       | Not safe unless every client should see the same memory                                                               |
| Shells, projects and contexts | Desktop Commander, Serena, Kubernetes, MongoDB `connect`                                                                                 | Not safe: one client changes what the others act on                                                                   |
| Servers that log in by OAuth  | GitHub or GitLab in OAuth mode                                                                                                           | Not safe: the first client to log in is who everyone acts as                                                          |
| Servers that ask the client   | filesystem with roots from the client, servers that need elicitation or sampling                                                         | Not with `"all"`: the process asks no client for roots, and a question with several clients in flight can't be routed |

`"sequential"` shares less than `"all"`: one client at a time, never two at once. It still carries state from one client to the next, so the same table applies.

## Signing in to remote servers (OAuth)

A remote server that asks for a login can be signed in to by the gateway, which then keeps the tokens fresh. Turn it on with `oauth` on a `url` entry of a [config file](#several-servers-from-a-config-file):

```jsonc
{
  "mcpServers": {
    "notes": {
      "url": "https://mcp.example.com/mcp",
      "type": "http",
      "oauth": {},
    },
  },
}
```

Without a config file, the flags say the same for the one remote server (4.5.0):

```bash
npx -y supergateway --streamableHttp https://mcp.example.com/mcp --oauth
npx -y supergateway --streamableHttp https://mcp.example.com/mcp --oauthClientId my-client --oauthScopes "read write" --oauthLoginMethod print
```

- **`--oauth`** turns it on, as `"oauth": {}`. These [settings](#oauth-settings) have a flag, `--oauth` and its name: `--oauthClientId`, `--oauthClientSecret`, `--oauthClientSecretFile`, `--oauthScopes` (separated by spaces), `--oauthCallbackPort` and `--oauthLoginMethod`. Any of them turns it on; `--oauth=false` turns it off, and the others are then ignored, with a warning. The other settings have no flag: put them in a [config file](#several-servers-from-a-config-file), as above. So does a gateway that is its own account (`grant`).
- **The client secret** is better kept out of the process list: `SUPERGATEWAY_OAUTH_CLIENT_SECRET` or `SUPERGATEWAY_OAUTH_CLIENT_SECRET_FILE` in the environment, or `--oauthClientSecretFile`. `--oauthClientSecret` works, with a warning that everyone on the machine can read it. With a secret, the first sign-in is at the authorization server the remote server names. If the remote server later names another one than this login was made at, the secret is not sent there: the sign-in fails, naming both. If the new one is right, set `"issuer"` in a config file, or run `supergateway oauth logout` (which also removes the earlier login) and sign in again.
- **`--oauthLoginMethod print`** opens no browser: the address is logged and the callback listens. `--oauthLoginMethod device` signs in with a code. (`supergateway oauth login --oauthLoginMethod paste` also reads the address back, below.)
- **Beside `--config`** the `--oauth*` flags are ignored, with a warning saying where the setting goes in the file.
- `--printConfig` prints the `oauth` they stand for, with the secret replaced.

- **`"oauth": {}`** (or `true`) signs in with what the server's metadata says. Top-level OAuth settings apply to every remote server by default. A combined server can have its own settings. In a shared file, an object containing only unfamiliar client fields (such as `client_id`) does not enable sign-in. An empty object or a recognized gateway setting does. Use `"oauth": false` on an entry to disable inherited sign-in.
- **Sign-in starts on a challenge.** A server that never asks is sent no OAuth token. A fixed Authorization header or `--oauth2Bearer` takes precedence. For a request that can be retried, either a `401` or a `403` with `insufficient_scope` can trigger sign-in. The gateway finds the authorization server, gets a client ([`registration`](docs/oauth/README.md)), and starts a login: it opens a browser (at most 3 times without a login completing) and logs `<server>: sign in to <issuer>: open <url>`. The request waits for the login up to `loginWait` (45 s), and is then answered with where to sign in; the login goes on.
- **Tokens are kept** in `oauthDir` (a top-level key of the file), else `SUPERGATEWAY_OAUTH_DIR`, else `~/.config/supergateway/oauth` (`$XDG_CONFIG_HOME/supergateway/oauth`; `%APPDATA%\supergateway\oauth` on Windows). The Docker images set `SUPERGATEWAY_OAUTH_DIR=/var/lib/supergateway/oauth`: see [Keeping OAuth sign-ins](#keeping-oauth-sign-ins). The directory must be yours and writable by no one else. On Windows the default directory is in your profile (`%APPDATA%`), which by default only you can write to; a custom `oauthDir` should also be one only you can write to, since the gateway does not check its access list on Windows. Gateways sharing it share logins, and only one of them signs in at a time.
- **A health check** (`"healthCheck": "server"`) never starts a login. It reports one as needed.
- A fixed `Authorization` header or `oauth2Bearer` takes precedence over `oauth` when forwarding requests. The gateway passes through refusals as it did before OAuth support. Remove the fixed credential to let the gateway sign in. An explicit `oauth login` reports the conflict.
- An invalid `oauth` setting leaves the gateway running. If a login is needed, it fails and explains why. An unknown key is warned about, with the name meant where another client's is recognised. Signing in needs Node 20 or later.

Recipes for Google, Microsoft Entra, Auth0, Okta, GitHub, Slack, Cognito, containers and proxies are in [docs/oauth/providers.md](docs/oauth/providers.md).

### Signing in ahead of time

```bash
npx -y supergateway oauth login notes --config servers.json   # or: oauth login https://mcp.example.com/mcp
npx -y supergateway oauth logout notes --config servers.json
```

- `oauth login` signs in as the gateway would, and keeps the login where the gateway finds it. `--oauthLoginMethod` picks how: `browser` (the default, unless the file sets `loginMethod`), `paste` prints the address and reads back the one the browser ends at, for a machine without a browser (it needs a terminal, and without one exits `3` at once), `print` prints the address and waits for the redirect, and `device` signs in with a code entered on the server's own page, where it offers one. Logins are kept where the gateway keeps them: the file's `oauthDir`, else `SUPERGATEWAY_OAUTH_DIR`, else the default.
- A server in a combined entry is `entry/server`. A URL no entry names is signed in to with the top-level `oauth`.
- `oauth logout` revokes the tokens where the server offers it, and removes them. `oauth logout --prune --config servers.json` removes the logins of every server the file no longer names; it needs an `oauthDir` of the file's own.
- Exit codes: `0` done, `3` the login needs a terminal and there is none, `4` the authorization server refused, `75` a server could not be reached or answer (try again later), `1` anything else.

### What clients see

A request that needs a login is answered with a JSON-RPC error, code `-31401`, whose `data.supergateway` says why:

```jsonc
{
  "code": -31401,
  "message": "…",
  "data": {
    "supergateway": {
      "reason": "loginRequired", // or loginFailed, tokenRejected, userRequired
      "code": "notLoggedIn", // exactly why: noRefreshToken, refreshTokenRefused, scopeRequired, ...
      "url": "https://auth.example.com/authorize?…", // where to sign in
      "userCode": "WDJB-MJHT", // a device login's code
      "expiresAt": "2026-12-08T10:05:00.000Z",
      "server": "notes",
      "issuer": "https://auth.example.com",
    },
  },
}
```

A client that declared it can send its user to an address (`elicitation.url`) gets MCP's own `-32042` error instead, with the same address and the same `data.supergateway`. The `reason` and `code` values are kept from version to version; the `message` is not. Handle a `reason` you don't know as `loginRequired`.

From code, [`status()`](#status) gives each server's logins in `logins`, by name (`entry/member` when combined): `state` (`none`, `authorized`, `refreshing`, `paused`, `loginRequired`), `code`, `url`, `expiresAt`, `registration`, and more. The `onLogin` option is told each login that needs someone: `{ type: 'prompt', server, issuer, url, userCode?, expiresAt }`, to show it in your own UI. Ignore a `type` you don't know.

### `oauth` settings

Every one is optional.

| Key                                        | What it does                                                                                                                                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `clientId`                                 | A client you registered with the authorization server yourself. Without it, see [`registration`](docs/oauth/README.md)                                                                                       |
| `clientSecret`, `clientSecretFile`         | Its secret, or a file holding it. Needs `issuer` or `tokenUrl`, so the secret goes only to that server                                                                                                       |
| `clientPrivateKey`, `clientPrivateKeyFile` | Its private key (PEM or JWK), for `private_key_jwt`; needs `clientId`, and `issuer` or `tokenUrl`                                                                                                            |
| `tokenEndpointAuthMethod`                  | `none`, `client_secret_basic`, `client_secret_post` or `private_key_jwt`                                                                                                                                     |
| `clientMetadataUrl`                        | Your own client metadata document (an https URL); its URL is the client id                                                                                                                                   |
| `registration`                             | How a client is had without `clientId`: `auto` (default), `cimd` or `dcr`. See [docs/oauth](docs/oauth/README.md)                                                                                            |
| `grant`                                    | `authorization_code` (default: a user signs in) or `client_credentials` (the client is its own account; needs `issuer` or `tokenUrl`, `clientId`, and a secret or key)                                       |
| `loginMethod`                              | `browser` (default: a browser where one opens, the address printed either way), `print` (open nothing), `paste` (only with `supergateway oauth login`) or `device`. Leave it out with `tokenSharing: "user"` |
| `scopes`                                   | The scopes to ask for, a string or a list. Unset: those the server asks for, with `offline_access` where the authorization server lists it                                                                   |
| `issuer`                                   | The authorization server to use, or a list of those allowed. Where the server's metadata lists some, it must be one of them                                                                                  |
| `authServerMetadataUrl`                    | The authorization server's metadata, instead of looking for it                                                                                                                                               |
| `tokenUrl`, `authorizationUrl`             | For an authorization server without metadata: its token endpoint, and its login page                                                                                                                         |
| `resource`                                 | The resource to name in requests, or `false` to name none                                                                                                                                                    |
| `authorizationParams`                      | More parameters for the login page, such as `{ "prompt": "consent" }`. Those supergateway sets itself (`scope`, `state`, `redirect_uri`, `resource`, ...) are refused                                        |
| `callbackPort`                             | The port of the redirect, `http://localhost:<port>/callback`. Unset: one used before with this server, else any free one                                                                                     |
| `callbackHost`                             | The host in that redirect instead of `localhost`, such as `127.0.0.1`                                                                                                                                        |
| `callbackListen`                           | The address to listen on for it, if not the redirect's host, such as `0.0.0.0` in a container                                                                                                                |
| `redirectUrl`                              | A whole redirect URL instead. One not on this machine needs `supergateway oauth login --oauthLoginMethod paste`                                                                                              |
| `loginTimeout`                             | ms a login waits for the user (300000)                                                                                                                                                                       |
| `loginWait`                                | ms a request waits for a login before it is answered without one (45000)                                                                                                                                     |
| `tokenSharing`                             | `shared`: one account for every client. `user`: each user's own (below). Must be set when the entry has `jwt`                                                                                                |

`clientId`, the secret and key, `callbackPort` and `redirectUrl` belong to one server, so they can't be top-level defaults. `audience` is refused: for an Auth0 audience, use `authorizationParams`.

### Requiring a sign-in from clients (`jwt`)

`jwt` lets clients in with access tokens from your identity provider, beside or instead of `apiKey`. A request passes if either does. The gateway serves its resource metadata at `/.well-known/oauth-protected-resource<path>`, so MCP clients find where to sign in, and answers a request without a valid token with `401` and a `WWW-Authenticate` challenge. It checks each token's signature against the issuer's published keys, its issuer, audience, lifetime and scopes; it never issues tokens and never passes one on.

```jsonc
{
  "port": 8000,
  "baseUrl": "https://mcp.example.com",
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "./my-folder"],
      "jwt": {
        "issuer": "https://login.example.com",
        "requiredScopes": "mcp:use",
      },
    },
  },
}
```

| Key                     | What it does                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `issuer`                | Required: the issuer (`iss`) tokens come from, or a list                                                                   |
| `audience`              | Who tokens must be for (`aud`), one or a list. Default: `resource`                                                         |
| `resource`              | The URL clients reach the server at. Default: `baseUrl` and the server's path; set it behind a proxy that changes the path |
| `requiredScopes`        | Scopes every token must carry (else `403 insufficient_scope`)                                                              |
| `jwksUrl`               | The issuer's keys, if not where its metadata says (one issuer only)                                                        |
| `authorizationServers`  | Where clients are sent to sign in. Default: the issuers                                                                    |
| `resourceName`          | A name for people                                                                                                          |
| `resourceDocumentation` | A page for people about using it                                                                                           |
| `algorithms`            | The signing algorithms accepted. Default: every asymmetric one; `none` and `HS*` are refused                               |
| `clockSkew`             | ms tokens' times may be off by (60000, at most 300000)                                                                     |
| `principalClaim`        | The claim that names a user instead of `sub`, or `{ "accessToken": …, "idToken": … }`. Set it before users sign in         |
| `oidc`                  | `{ clientId, clientSecret? or clientSecretFile? }`: the gateway's own client at the issuer, for the connect page (below)   |

Pick a `principalClaim` users can't change. `sub` (the default), Microsoft Entra's `oid` and Okta's `uid` are stable. A claim users can edit themselves, such as Entra's `email`, lets one user become another by setting it to the other's value.

`jwt` is an endpoint setting like `apiKey`: top-level for every server, or on one. Unlike `oauth`, a `jwt` that is wrong stops the gateway at startup. It needs `baseUrl` or `resource`, a listening output (not stdio), and Node 20 or later.

Without a config file, two keys have a flag (4.5.0): `--jwtIssuer` and `--jwtAudience`, each of which can be repeated. The other keys have no flag: put them in a [config file](#several-servers-from-a-config-file). A mistake names the flag: `Error: --jwtIssuer[1]: …`. `--jwtIssuer` with `--oauth` is refused: whose account the remote server sees ([`tokenSharing`](#each-users-own-account-tokensharing-user)) is set in a config file.

```bash
npx -y supergateway --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
  --outputTransport streamableHttp --baseUrl https://mcp.example.com \
  --jwtIssuer https://login.example.com --jwtAudience https://mcp.example.com
```

### Each user's own account (`tokenSharing: "user"`)

With `jwt`, many users reach one gateway. A remote server's `oauth` must then say whose account it uses: `"tokenSharing": "shared"` for one account for all of them, or `"user"` for each user's own.

```jsonc
{
  "port": 8000,
  "baseUrl": "https://mcp.example.com",
  "outputTransport": "streamableHttp",
  "jwt": { "issuer": "https://login.example.com" },
  "mcpServers": {
    "notes": {
      "url": "https://mcp.example.com/mcp",
      "type": "http",
      "oauth": { "tokenSharing": "user" },
    },
  },
}
```

- A user who hasn't signed in to the server gets the error above, with `url` a link to the gateway's connect page, under `<baseUrl>/.supergateway/`. There they sign in twice in one browser: at your issuer, to prove the link is theirs, then at the server. Their grant is used for their requests only.
- A request from no user (an API key, a health check) gets `reason: "userRequired"`.
- `baseUrl` is required, and must be https (http only on this machine). Callback settings (`callbackPort`, `callbackHost`, `callbackListen`, `redirectUrl`), `grant: "client_credentials"`, and any `loginMethod` are refused: each user signs in through the connect page.
- A client you register with the server takes the redirect `<baseUrl>/.supergateway/oauth/callback`. Without one, at an https `baseUrl` the gateway serves its own client metadata document at `<baseUrl>/.supergateway/client.json`.
- At your issuer, the gateway uses `jwt.oidc` (redirect `<baseUrl>/.supergateway/oidc/callback`), or registers itself where the issuer lets it.
- `onLogin` is told once per link made, with the user's `principal` id, so you can send it to them some other way too. `status()` counts users' logins in `users`.
- To remove one user's logins and links: `supergateway oauth logout notes --config servers.json --user <issuer> <subject>`, or `--all` instead of the server for every one.

## From code

Start a gateway inside your own Node program instead of spawning the command. `startSupergateway` takes the command line's flags, by the same names and with the values they take, and resolves once it listens:

```js
import { startSupergateway } from 'supergateway'

// supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp --port 0 --host 127.0.0.1
const gateway = await startSupergateway({
  stdio: 'uvx mcp-server-git',
  outputTransport: 'streamableHttp',
  port: 0, // the system picks a free port
  host: '127.0.0.1',
})

gateway.port // the port it listens on
gateway.servers // [{ name: 'default', path: '/', outputTransport: 'streamableHttp', url: 'http://127.0.0.1:53124/mcp' }]

await gateway.close() // stops listening, every session and every server process
```

- **Flags as on the command line.** A flag you can repeat (`header`, `apiKey`, `cors`, `tools`, `toolName`, `healthEndpoint`) takes a string or an array of strings. A flag given without a value takes `true`: `stateful: true`, and `cors: true` for any origin. Unset flags have their usual defaults, so `port` is 8000 unless you give one.
- **`config` takes a file's path, or the config itself** as the [config file](#several-servers-from-a-config-file) holds it. Beside it go the flags the command line allows there, such as `port`:

  ```js
  await startSupergateway({
    port: 0,
    config: {
      mcpServers: { git: { command: 'uvx', args: ['mcp-server-git'] } },
    },
  })
  ```

- **It refuses what the command line refuses,** with the same messages, and also a flag it doesn't know or a value of the wrong type. A port in use rejects with `EADDRINUSE`. Nothing is left running after a rejection.
- **It leaves your process alone.** It installs no signal handlers, never exits, and logs nothing unless you give a `logger`. `exitWithProcess` closes the gateway instead of exiting. `printConfig` and `checkConfig` belong to the command line: `configOf(flags)` returns the config the flags stand for, secrets included, and rejects as the gateway would.
- **A remote server on stdio** (`{ streamableHttp: url }` or `{ sse: url }`) is served on your process's stdin and stdout, as the command does. The end of stdin closes the gateway, and `gateway.closed` resolves however it stops.
- **Options**, both optional, as a second argument:
  - `logger`: `{ info, error }`, which receives the lines the command line would log, warnings included, as `logLevel` and `logFormat` have them.
  - `env`: where `${VAR}` in a config and `SUPERGATEWAY_API_KEY` / `SUPERGATEWAY_API_KEY_FILE` are read from. Defaults to `process.env`.
- **Types:** `SupergatewayFlags`, `SupergatewayConfig`, `SupergatewayOptions` and `Supergateway` are exported.

### Status

`gateway.status()` says what the gateway is doing now, as plain JSON. It starts and probes nothing, and holds no env, arguments, headers or keys:

```js
gateway.status()
// {
//   state: 'running', // then 'closing', 'closed'
//   port: 53124, host: '127.0.0.1',
//   servers: [{
//     name: 'default', path: '/', outputTransport: 'streamableHttp', url: 'http://127.0.0.1:53124/mcp',
//     connections: 2, // open SSE and WebSocket connections, stateful sessions
//     health: { state: 'healthy', checkedAt: '2026-12-05T10:00:00.000Z' }, // or 'unknown', 'unhealthy' with error
//     processes: { running: 2, idle: 1, queued: 0, restarts: 0, lastExit: { code: 0, signal: null, at: '…' } },
//   }],
// }
```

`health` is the last health check's result (`healthCheck: 'server'`), or `unhealthy` once a server's processes keep stopping; `unknown` until something has told. `idle`, `queued` and `restarts` count the processes [kept or shared](#server-processes).

### Hooks

Functions given with the options, called as the gateway serves. None is a command-line flag. Each is told which server it is about.

```js
await startSupergateway(flags, {
  // Every HTTP request and WebSocket upgrade, before it is served.
  onRequest: ({ server, method, path, headers, remoteAddress }) => {
    if (!isAllowed(headers))
      return { refuse: { status: 401, message: 'Sign in first' } }
  },
  // Every JSON-RPC message, both ways. A request to the server can be refused:
  // the client gets an error under its id.
  onMessage: async ({ server, direction, message }) => {
    if (
      direction === 'toServer' &&
      message.method === 'tools/call' &&
      !(await hasCredit())
    )
      return { refuse: { code: -32000, message: 'Out of credit' } }
  },
  // A process for this request's client: env added to its environment, and the
  // key of the processes it may share or reuse.
  serverProcess: ({ headers }) => ({
    env: { GITHUB_TOKEN: tokenFor(headers.authorization) },
  }),
  onProcessExit: ({ server, pid, code, signal }) => {},
  onHealthChange: ({ server, healthy, error }) => {},
})
```

- **Refusing:** `onRequest` and `onMessage` return `{ refuse: { message, status?, code? } }` to refuse. A refused request gets that HTTP status (403 by default) and a JSON-RPC error body; a refused message to the server is answered with that JSON-RPC error code (-32000 by default) if it is a request, and dropped if it is a notification. A client's answer to the server is never refused. A refusal is `message`: a string, `status`: 400 to 599, `code`: an integer; anything else refuses with the fixed message below, and is logged.
- **Order:** messages to the server wait for `onMessage`, one after another, so none overtakes another. Messages to the client are only shown to it and are never held. A hook gets a copy of each message and of the request's headers: what it does with them changes nothing.
- **Errors:** a refusing hook that throws refuses with a fixed message (500 for a request, -32603 for a message), never its own error's, which goes to your `logger`. What `onProcessExit` and `onHealthChange` throw is logged.
- **Processes per user:** clients whose `serverProcess` returns different keys never share or reuse a process. Without a key, the env is the key, so different credentials never meet in one process.
  - Each process starts with the env of the client it was started for. Kept or shared processes ([Server processes](#server-processes)) serve only clients of their key. Those started up front (`minProcesses`) serve only clients with no key.
  - `maxProcesses` counts every key's processes together. A new key's process takes the place of an idle one of another key, or, with every one busy, the client gets 503 with `Retry-After`. A key's process with no client left stops after `processIdleTimeout`, or a minute.
  - A session (SSE, stateful Streamable HTTP) and a 2026-07-28 continuation belong to the key that opened them: a client of another key is told they don't exist. Without a key the env is the key, so if the env varies per request (a short-lived token), give a `key` that doesn't, or a session opened under one env is refused under the next.
  - A client that leaves while its server is still starting doesn't hand it on to the next client, as it does without the hooks.
  - `serverProcess` is synchronous and asked for every request; fetch what it needs in `onRequest`. It returns `{ env?: { [name]: string }, key?: string }`; anything else refuses the request. A remote server has no process to give the env to.
  - The env reaches the server as its environment, for the server to read there. Start the server with `command` and `args`, and don't name the variable in a `stdio` command line (`"stdio": "server --token $TOKEN"`): a shell command line is no place for a value that came from a client. `${VAR}` in a config file is read when the config loads, from the gateway's environment (the `env` option), never from the hook's.

    ```js
    await startSupergateway(
      {
        config: {
          mcpServers: {
            github: {
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-github'],
              outputTransport: 'streamableHttp',
            },
          },
        },
      },
      {
        // The server reads GITHUB_PERSONAL_ACCESS_TOKEN from its environment.
        serverProcess: ({ headers }) => ({
          env: {
            GITHUB_PERSONAL_ACCESS_TOKEN: tokenFor(headers.authorization),
          },
        }),
      },
    )
    ```
- **Health endpoints** are never shown to `onRequest` or `serverProcess`: probes aren't clients, and an auth hook mustn't fail them.
- **A server on stdio output** (a remote one bridged, or servers combined) gets `onMessage` too; it has no HTTP requests, so `onRequest` and `serverProcess` don't apply. A health check's process is started without `serverProcess`: it serves no client.

`streamableHttpToStdio` and `sseToStdio` stay importable from `supergateway/dist/gateways/streamableHttpToStdio.js` and `supergateway/dist/gateways/sseToStdio.js`, for programs that already use them. They take the process over and exit when the client goes away. New code uses `startSupergateway({ streamableHttp: url })` or `startSupergateway({ sse: url })`.

What `supergateway` exports follows semver, as the command line does. Files under `supergateway/dist/` keep importing as they do today, and the ones dependents use are tested to stay where they are, but the rest of `dist/` is the gateway's own and can change.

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
./supergateway --stdio "uvx mcp-server-time" --port 8000
```

**Windows** (PowerShell):

```powershell
Invoke-WebRequest https://github.com/supercorp-ai/supergateway/releases/latest/download/supergateway-win-x64.zip -OutFile supergateway.zip; Expand-Archive supergateway.zip .
```

```powershell
.\supergateway.exe --stdio "uvx mcp-server-time" --port 8000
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

## Example with MCP Inspector (stdio → SSE mode)

1. **Run Supergateway**:

```bash
npx -y supergateway --port 8000 \
    --stdio "npx -y @modelcontextprotocol/server-filesystem /Users/MyName/Desktop"
```

2. **Use MCP Inspector**:

```bash
npx @modelcontextprotocol/inspector
```

You can now list tools, resources, or perform MCP actions via Supergateway.

## Using with ngrok

Use [ngrok](https://ngrok.com/) to share your local MCP server publicly:

```bash
npx -y supergateway --port 8000 --stdio "npx -y @modelcontextprotocol/server-filesystem ."

# In another terminal:
ngrok http 8000
```

ngrok provides a public URL for remote access.

MCP server will be available at URL similar to: https://1234-567-890-12-456.ngrok-free.app/sse

## Running with Docker

A Docker-based workflow avoids local Node.js setup. A ready-to-run Docker image is available here:
[supercorp/supergateway](https://hub.docker.com/r/supercorp/supergateway). Also on GHCR: [ghcr.io/supercorp-ai/supergateway](https://github.com/supercorp-ai/supergateway/pkgs/container/supergateway)

### Using the Official Image

```bash
docker run -it --rm -p 8000:8000 supercorp/supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem /" \
    --port 8000
```

Docker pulls the image automatically. The MCP server runs in the container’s root directory (`/`). You can mount host directories if needed.

#### Images with dependencies

Pull any of these pre-built Supergateway images for various dependencies you might need.

- **uvx**
  Supergateway + uv/uvx, so you can call `uvx` directly:

  ```bash
  docker run -it --rm -p 8000:8000 supercorp/supergateway:uvx \
    --stdio "uvx mcp-server-fetch"
  ```

- **deno**
  Supergateway + Deno, ready to run Deno-based MCP servers:
  ```bash
  docker run -it --rm -p 8000:8000 supercorp/supergateway:deno \
    --stdio "deno run -A jsr:@omedia/mcp-server-drupal --drupal-url https://your-drupal-server.com"
  ```

#### Debian (glibc) images

The images above are built on Alpine Linux, which uses musl. Some servers need glibc instead. Examples are Python packages that publish only `manylinux` wheels, and npm packages whose prebuilt native binaries are glibc-only. For those, each image has a Debian counterpart, built on `node:24-trixie-slim`:

| Alpine (default) | Debian (glibc) |
| ---------------- | -------------- |
| `latest`         | `debian`       |
| `uvx`            | `uvx-debian`   |
| `deno`           | `deno-debian`  |

```bash
docker run -it --rm -p 8000:8000 supercorp/supergateway:uvx-debian \
  --stdio "uvx mcp-server-fetch"
```

Each version is also tagged on its own, as `<version>-debian`, `<version>-uvx-debian` and `<version>-deno-debian`, and release candidates get `next-debian`, `next-uvx-debian` and `next-deno-debian`. To add system packages to a Debian image, use `apt-get` rather than `apk`.

#### Keeping OAuth sign-ins

(4.5.0) A server [signed in to with OAuth](#signing-in-to-remote-servers-oauth) keeps its tokens in `/var/lib/supergateway/oauth` in the images (`SUPERGATEWAY_OAUTH_DIR`, which only OAuth reads). Without a volume there, they go with the container. Mount one to keep them, and use the same one to sign in ahead of time:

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

docker run -it --rm -p 8000:8000 supergateway --stdio "npx -y @modelcontextprotocol/server-filesystem ."
```

### Kubernetes (Helm)

(4.5.0) A Helm chart runs the same images. Its values hold a [config file](#several-servers-from-a-config-file), under `config`:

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

Everything we publish can be traced to the exact commit and GitHub workflow that built it. You don't have to check, and nothing changes if you don't. These steps are for anyone who wants to, or whose company requires it.

**npm package.** It is published from CI with npm provenance:

```bash
npm audit signatures
```

**Standalone executables.** Each archive is listed in the release's `SHA256SUMS` and has a build attestation. For releases after 4.4.0, each archive also has an attested SBOM, the list of npm packages the executables bundle:

```bash
gh attestation verify supergateway-linux-x64.tar.gz -R supercorp-ai/supergateway

# The SBOM attested to it
gh attestation verify supergateway-linux-x64.tar.gz -R supercorp-ai/supergateway \
  --predicate-type https://spdx.dev/Document/v2.3 --format json \
  --jq '.[0].verificationResult.statement.predicate'
```

**Docker images.** These steps apply to images released after 4.4.0. Older images carry build provenance but no signature or SBOM.

- Each image is signed with cosign, keyless, by the publishing workflow.
- Each signature is stored beside its image, as a `sha256-<digest>.sig` tag in the same repository. If a script picks the newest tag by sorting every tag, filter those out.
- Each image carries full build provenance and, from then on, an SBOM of every package inside.

```bash
# The signature: made by one of this repository's workflows
cosign verify supercorp/supergateway:uvx \
  --certificate-identity-regexp '^https://github.com/supercorp-ai/supergateway/\.github/workflows/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

# The build attestation: which commit and workflow run built it
gh attestation verify oci://supercorp/supergateway:uvx -R supercorp-ai/supergateway

# The SBOM: every package inside, for vulnerability scanners
docker buildx imagetools inspect supercorp/supergateway:uvx --format '{{ json .SBOM }}'
```

The same commands work for `ghcr.io/supercorp-ai/supergateway`. It is the same image, with the same digest. In Kubernetes, a Sigstore policy (Kyverno or policy-controller) with the identity above admits only images we signed.

## Recipes

Complete setups for what people build most often. Each links to the sections with the details.

### A gateway per user

When each user must reach the server with their own credentials, such as their own API token. Give each user an entry of their own in a [config file](#several-servers-from-a-config-file), with their own key and token:

```jsonc
{
  "port": 8000,
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "alice": {
      "command": "npx",
      "args": ["-y", "@notionhq/notion-mcp-server"],
      "env": { "NOTION_TOKEN": "ntn_alices_token" },
      "apiKey": "alices-gateway-key",
    },
    "bob": {
      "command": "npx",
      "args": ["-y", "@notionhq/notion-mcp-server"],
      "env": { "NOTION_TOKEN": "ntn_bobs_token" },
      "apiKey": "bobs-gateway-key",
    },
  },
}
```

```bash
chmod 600 users.json
npx -y supergateway --config users.json
```

- Alice's client uses `http://localhost:8000/alice/mcp` with her key. Only her key is accepted there, and only Bob's at `/bob/mcp`.
- Each user's server process gets that user's `env` on top of the gateway's own environment. So the tokens are written in the file, not passed as `${VAR}`: a variable in the gateway's environment would reach every user's server.
- Adding a user means editing the file and restarting. For users who come and go, run a gateway per user instead (a process or container each, with `--stdio`, `--apiKey` and only that user's token in its environment) and route to it.
- No flag or config key takes credentials from a client's request yet. From code, the [`serverProcess` hook](#hooks) can (4.5.0).

### Behind a reverse proxy

When clients reach the gateway over HTTPS on a public name. Here nginx serves it at `https://mcp.example.com/files/`:

```bash
npx -y supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
    --outputTransport streamableHttp --host 127.0.0.1 --port 8000 --apiKey "$MCP_API_KEY"
```

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      '';
}

server {
  listen 443 ssl;
  server_name mcp.example.com;
  # ssl_certificate and ssl_certificate_key as usual

  location /files/ {
    proxy_pass http://127.0.0.1:8000/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;          # for WebSocket output
    proxy_set_header Connection $connection_upgrade;
    proxy_buffering off;                             # send each SSE event at once
    proxy_cache off;
    proxy_read_timeout 1h;                           # keep streams and long calls open
    proxy_send_timeout 1h;
  }
}
```

Clients use `https://mcp.example.com/files/mcp`.

- **Buffering off** matters for SSE output and for Streamable HTTP's event streams: with it on, events wait in nginx. nginx's default timeout of 60 seconds would end idle streams and long calls.
- **SSE output under a path** needs `--baseUrl` with that path: `--baseUrl https://mcp.example.com/files` makes the message endpoint `/files/message`. Only its path is used (see [Troubleshooting](#--baseurl-host-is-not-used)).
- **`--host 127.0.0.1`** keeps the gateway reachable only through the proxy.
- **Web pages.** Clients that aren't browsers are never affected by the gateway's browser checks. Without a key, connections from the proxy arrive on loopback, so a web page served at `mcp.example.com` that calls the gateway there is refused (`403`, `Forbidden: host not allowed`) until `--cors` lists its origin: `--cors https://mcp.example.com`. See [Security](#security).

### Docker and Kubernetes

When the gateway runs in a container. Pin a version tag (see [Running with Docker](#running-with-docker)):

```bash
docker run -d --name mcp-fetch -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" \
  supercorp/supergateway:4.4.0-uvx \
  --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --healthEndpoint /healthz
```

- The tags are `<version>`, `<version>-uvx` and `<version>-deno`, and from 4.5.0 `<version>-debian`, `<version>-uvx-debian` and `<version>-deno-debian` for servers that need glibc.
- The gateway listens on every interface unless `--host` says otherwise, which a container needs. `--host 127.0.0.1` inside a container would accept connections from that container only.
- `docker stop` sends SIGTERM. The gateway stops each server process (SIGTERM, then SIGKILL after 5 seconds) and exits with code 0, within Docker's default 10 seconds.
- Started without `-i`, the container has no stdin to close, so the gateway keeps running (see [Shutdown](#shutdown)).

In Kubernetes, the same image with a readiness probe that checks the server (from 4.5.0, the [Helm chart](#kubernetes-helm) sets this up from a config file):

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: mcp-fetch
stringData:
  api-key: change-me
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: mcp-fetch
spec:
  replicas: 1
  selector:
    matchLabels:
      app: mcp-fetch
  template:
    metadata:
      labels:
        app: mcp-fetch
    spec:
      containers:
        - name: supergateway
          image: supercorp/supergateway:4.4.0-uvx
          args:
            - --stdio
            - uvx mcp-server-fetch
            - --outputTransport
            - streamableHttp
            - --host
            - 0.0.0.0
            - --port
            - '8000'
            - --healthEndpoint
            - /ready
            - --healthCheck
            - server
          env:
            - name: SUPERGATEWAY_API_KEY
              valueFrom:
                secretKeyRef:
                  name: mcp-fetch
                  key: api-key
          ports:
            - containerPort: 8000
          readinessProbe:
            httpGet:
              path: /ready
              port: 8000
            periodSeconds: 10
            timeoutSeconds: 15
          livenessProbe:
            tcpSocket:
              port: 8000
            periodSeconds: 10
---
apiVersion: v1
kind: Service
metadata:
  name: mcp-fetch
spec:
  selector:
    app: mcp-fetch
  ports:
    - port: 80
      targetPort: 8000
```

Clients in the cluster use `http://mcp-fetch/mcp` with the key.

- **Readiness:** with `--healthCheck server`, `/ready` starts the server, initializes and pings it, and answers `503` with the reason while it can't. A check can take up to 10 seconds, hence `timeoutSeconds: 15`. The answer is reused for 10 seconds, so the probe starts at most one server per 10 seconds. Health endpoints never need the key.
- **Liveness** is a TCP check: with one server, every health endpoint checks the server, and a failing server shouldn't restart the pod. With several servers in a [config file](#several-servers-from-a-config-file), a top-level `healthEndpoint` answers for the gateway alone and can be the liveness probe.
- **Shutdown:** Kubernetes sends SIGTERM and waits 30 seconds by default; the gateway needs at most about 5.
- **Replicas:** SSE connections, stateful sessions and 2026-07-28 continuations live in one pod's memory. With more than one replica, each client must keep reaching the same pod.
- **OAuth sign-ins** are kept in `SUPERGATEWAY_OAUTH_DIR` (`/var/lib/supergateway/oauth` in the images), so mount a PersistentVolumeClaim at `/var/lib/supergateway` to keep them past the pod. With the pod running as user 1000, set `fsGroup: 1000` so it can write there; the gateway makes `oauth` itself. Replicas share sign-ins only on a `ReadWriteMany` volume. A Secret or read-only volume can't hold tokens: they are rewritten as they refresh.

### Docker Compose

The same container with Compose, a health check, and the key in a file rather than the environment:

```yaml
services:
  mcp-fetch:
    image: supercorp/supergateway:4.4.0-uvx
    command:
      - --stdio
      - uvx mcp-server-fetch
      - --outputTransport
      - streamableHttp
      - --healthEndpoint
      - /healthz
      - --healthCheck
      - server
    environment:
      SUPERGATEWAY_API_KEY_FILE: /run/secrets/mcp_api_key
    secrets:
      - mcp_api_key
    ports:
      - '8000:8000'
    restart: unless-stopped
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - "fetch('http://127.0.0.1:8000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
      interval: 30s
      timeout: 15s
      start_period: 10s
      retries: 3

secrets:
  mcp_api_key:
    file: ./mcp_api_key.txt
```

```bash
(umask 077; openssl rand -hex 32 > mcp_api_key.txt)
docker compose up -d
docker compose ps   # STATUS turns to "healthy"
```

- **The check uses `node`**, which every image has; they have no `curl`, and the Debian ones no `wget`. The double quotes around the script matter: unquoted, YAML reads `r.ok ? 0 : 1` as a mapping.
- **`--healthCheck server`** makes "healthy" mean the server starts and answers; while it can't, the endpoint answers `503` with the reason and the container turns `unhealthy`. Docker doesn't restart an unhealthy container. It shows in `docker compose ps`, and another service can wait for it with `depends_on: { mcp-fetch: { condition: service_healthy } }`. `restart: unless-stopped` restarts the gateway if it exits.
- **The key** is read from the file at startup. To rotate it, add the new key on a line of its own, restart, move clients over, then remove the old one.
- **OAuth sign-ins**, for a remote server with `oauth` in a [config file](#signing-in-to-remote-servers-oauth), survive `docker compose down` and new images with a named volume, `volumes: [supergateway-tokens:/var/lib/supergateway]` on the service and `supergateway-tokens: {}` under a top-level `volumes`. Sign in ahead of time with `docker compose run --rm mcp-fetch oauth login <server> --config <file> --oauthLoginMethod paste`.

### systemd

On a Linux server, run the [standalone executable](#without-node-standalone-executables) as a service. The key stays in a root-only file, handed to the service with `LoadCredential`:

```bash
curl -fsSL https://github.com/supercorp-ai/supergateway/releases/latest/download/supergateway-linux-x64.tar.gz \
  | sudo tar -xz -C /usr/local/bin supergateway
sudo install -d -m 700 /etc/supergateway
sudo sh -c 'umask 077; openssl rand -hex 32 > /etc/supergateway/api-key'
```

`/etc/systemd/system/supergateway.service`:

```ini
[Unit]
Description=Supergateway: mcp-server-fetch over Streamable HTTP
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=/usr/local/bin/supergateway --stdio "uvx mcp-server-fetch" \
    --outputTransport streamableHttp --port 8000 --healthEndpoint /healthz
LoadCredential=api-key:/etc/supergateway/api-key
Environment=SUPERGATEWAY_API_KEY_FILE=%d/api-key
Restart=on-failure
RestartSec=5
TimeoutStopSec=15

# A user of its own, created while the service runs; uv's cache in /var/cache.
DynamicUser=yes
CacheDirectory=supergateway
Environment=HOME=/var/cache/supergateway

NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now supergateway
journalctl -u supergateway -f
```

- **The server's runtime** must be installed system-wide, here `uvx` in `/usr/local/bin` or `/usr/bin`; `ProtectHome` hides anything under `/home`. `HOME` points at the cache directory, the one place the service can write, so `uv` and `npx` keep their downloads there between restarts. Give servers more places to write with `ReadWritePaths=`.
- **The hardening leaves out** `MemoryDenyWriteExecute`, which stops Node's and Python's JIT, and `PrivateNetwork`, `IPAddressDeny` and `RestrictAddressFamilies=none`, which would cut off servers that call the internet. `systemd-analyze security supergateway` rates the unit above at 3.0 ("OK").
- **`LoadCredential`** and `%d` need systemd 248 or newer (Debian 12, Ubuntu 22.04, RHEL 9). Credentials are readable by the service alone, and never appear in `systemctl show`.
- **Stopping** sends SIGTERM; the gateway stops each server process and exits with code 0. `Restart=on-failure` restarts it if it exits with an error, such as the port being in use. A server that exits doesn't stop the gateway: the next client gets a new one (see [Coming from 3.x](docs/coming-from-3x.md#when-the-server-exits)).
- **Started by systemd**, stdin is `/dev/null`, so the gateway keeps running (see [Shutdown](#shutdown)).

### Windows service

A Windows service must answer the Service Control Manager, and `supergateway.exe` is a console program that doesn't, so `sc.exe create` with it alone fails to start (error 1053). [WinSW](https://github.com/winsw/winsw) (free, MIT) is a small wrapper that does: it runs the program as a service, restarts it when it fails, stops it with Ctrl+C and writes its logs.

In `C:\supergateway`, put `supergateway.exe` from the `win-x64` archive, `WinSW-x64.exe` from [WinSW's releases](https://github.com/winsw/winsw/releases) renamed to `supergateway-service.exe`, and beside it `supergateway-service.xml`:

```xml
<service>
  <id>supergateway</id>
  <name>Supergateway</name>
  <description>MCP servers over HTTP</description>
  <executable>cmd.exe</executable>
  <arguments>/c C:\supergateway\supergateway.exe --config C:\supergateway\servers.json &lt; NUL</arguments>
  <env name="SUPERGATEWAY_API_KEY_FILE" value="C:\supergateway\api-key.txt" />
  <onfailure action="restart" delay="10 sec" />
  <stopparentprocessfirst>true</stopparentprocessfirst>
  <stoptimeout>15 sec</stoptimeout>
  <log mode="roll-by-size" />
</service>
```

`C:\supergateway\servers.json`:

```jsonc
{
  "port": 8000,
  "healthEndpoint": "/healthz",
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "fetch": {
      "command": "C:\\Users\\me\\.local\\bin\\uvx.exe",
      "args": ["mcp-server-fetch"],
    },
  },
}
```

In an Administrator PowerShell:

```powershell
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
-join ($bytes | ForEach-Object { '{0:x2}' -f $_ }) | Set-Content C:\supergateway\api-key.txt
New-NetFirewallRule -DisplayName Supergateway -Direction Inbound -Protocol TCP -LocalPort 8000 -Action Allow
C:\supergateway\supergateway-service.exe install
C:\supergateway\supergateway-service.exe start
```

- **`< NUL`:** a service has no stdin, and the gateway stops when its stdin ends. `cmd.exe` gives it `NUL` instead, as `< /dev/null` does on Linux and macOS (see [Shutdown](#shutdown)).
- **The config file** keeps the command line free of quotes, which `cmd.exe /c` would otherwise need care with. Clients use `http://<host>:8000/fetch/mcp`.
- **The service runs as LocalSystem,** which doesn't have your user's `PATH`: give `command` as a full path, or install the server's runtime for all users. Its downloads go under `C:\Windows\System32\config\systemprofile`.
- **Stopping** sends Ctrl+C. `stopparentprocessfirst` lets the gateway end its servers' process trees itself and exit with code 0 before WinSW ends anything left.
- **Logs** are `supergateway-service.out.log` and `supergateway-service.err.log` beside the XML.
- **The firewall rule** lets other machines reach the port; leave it out if only this machine's clients use the gateway.

### Render (free)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/supercorp-ai/supergateway)

The button creates the service in [render.yaml](render.yaml) on [Render](https://render.com)'s free plan: the published `4.4.0-uvx` image, serving `mcp-server-fetch` over Streamable HTTP, with a generated key. No payment method is needed.

- **Clients** use `https://<service>.onrender.com/mcp` with the key, which is `SUPERGATEWAY_API_KEY` on the service's Environment page.
- **Another server:** change the service's Docker Command in the dashboard, or copy `render.yaml` into a repository of your own and change `dockerCommand`. It starts with `supergateway` because Render runs it in place of the image's entrypoint.
- **Port:** Render sends traffic to port 10000, its `PORT`. The gateway doesn't read `PORT`, so the command passes `--port 10000`.
- **Free web services** stop after 15 minutes without traffic and take about a minute to start on the next request. They have 512 MB and a tenth of a CPU, which is enough for a light server or two. Sessions don't survive a stop: clients get `404` for their session and start a new one. A workspace has 750 free hours a month.
- **Health:** Render checks `/healthz` before sending traffic and while the service runs.

### From your own program

When a program starts the gateway: a test suite, a desktop app, an agent. With the library (4.5.0), there is no free-port helper or log to read:

```js
import { startSupergateway } from 'supergateway'

const gateway = await startSupergateway({
  port: 0, // any free port
  host: '127.0.0.1',
  config: {
    outputTransport: 'streamableHttp',
    mcpServers: {
      fetch: { command: 'uvx', args: ['mcp-server-fetch'] },
      git: { command: 'uvx', args: ['mcp-server-git'] },
    },
  },
})

for (const { name, url } of gateway.servers) console.log(name, url)
// fetch http://127.0.0.1:53124/fetch/mcp
// git http://127.0.0.1:53124/git/mcp

process.on('SIGTERM', async () => {
  await gateway.close() // stops every server process
  process.exit(0)
})
```

See [From code](#from-code) for the options, [status](#status) and [hooks](#hooks).

With 4.4.0, start the command instead, and pass your program's PID so the gateway stops if your program dies first:

```bash
npx -y supergateway@4.4.0 --config servers.json --host 127.0.0.1 --port 8000 \
    --healthEndpoint /healthz --exitWithProcess "$$" < /dev/null
```

Wait until `/healthz` answers `ok` before connecting. From 4.5.0, `--port 0` also works here: the `Listening on port N` line gives the port, and with `--logFormat json` the line with `"event": "listening"` gives each server's URL as data (see `--logFormat`).

## Using with Claude Desktop (SSE → stdio mode)

Claude Desktop can use Supergateway’s SSE→stdio mode.

### NPX-based MCP Server Example

```json
{
  "mcpServers": {
    "supermachineExampleNpx": {
      "command": "npx",
      "args": [
        "-y",
        "supergateway",
        "--sse",
        "https://mcp-server-ab71a6b2-cd55-49d0-adba-562bc85956e3.supermachine.app"
      ]
    }
  }
}
```

### Docker-based MCP Server Example

```json
{
  "mcpServers": {
    "supermachineExampleDocker": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "supercorp/supergateway",
        "--sse",
        "https://mcp-server-ab71a6b2-cd55-49d0-adba-562bc85956e3.supermachine.app"
      ]
    }
  }
}
```

## Using with Cursor (SSE → stdio mode)

Cursor can also integrate with Supergateway in SSE→stdio mode. The configuration is similar to Claude Desktop.

### NPX-based MCP Server Example for Cursor

```json
{
  "mcpServers": {
    "cursorExampleNpx": {
      "command": "npx",
      "args": [
        "-y",
        "supergateway",
        "--sse",
        "https://mcp-server-ab71a6b2-cd55-49d0-adba-562bc85956e3.supermachine.app"
      ]
    }
  }
}
```

### Docker-based MCP Server Example for Cursor

```json
{
  "mcpServers": {
    "cursorExampleDocker": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "supercorp/supergateway",
        "--sse",
        "https://mcp-server-ab71a6b2-cd55-49d0-adba-562bc85956e3.supermachine.app"
      ]
    }
  }
}
```

**Note:** Although the setup supports sending headers via the `--header` flag, if you need to pass an Authorization header (which typically includes a space, e.g. `"Bearer 123"`), you must use the `--oauth2Bearer` flag due to a known Cursor bug with spaces in command-line arguments.

## Troubleshooting

### `--baseUrl` host is not used

In stdio→SSE mode only the path of `--baseUrl` reaches clients: `--baseUrl https://mcp.example.com/gateway` makes the message endpoint `/gateway/message`, and clients post to the host they connected through. Clients that need an absolute endpoint URL, such as Copilot Studio, should use `--outputTransport streamableHttp`.

## Why MCP?

[Model Context Protocol](https://spec.modelcontextprotocol.io/) standardizes AI tool interactions. Supergateway converts MCP stdio servers into SSE or WS services, simplifying integration and debugging with web-based or remote clients.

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

[MIT License](./LICENSE)
