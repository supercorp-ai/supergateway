# Supergateway FAQ: stdio MCP servers over HTTP, in Docker, n8n, Open WebUI, claude.ai and ChatGPT

Each answer is a command that works with Supergateway 4.5.0. `npx -y supergateway` needs Node 20 or newer; the [Docker images](run-mcp-server-in-docker.md) and the [standalone executables](../README.md#without-node-standalone-executables) bring their own. [Command-line flags](command-line-flags.md) lists every flag with its default. Error messages are under [Troubleshooting](../README.md#troubleshooting).

## How do I convert a stdio MCP server to HTTP (Streamable HTTP)?

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp --port 8000
```

Clients connect to `http://localhost:8000/mcp`. The server needs no changes. Add `--stateful` for clients that need sessions. Without `--outputTransport`, `--stdio` serves SSE at `/sse`.

## How do I expose a local MCP server to remote clients?

Serve it over Streamable HTTP with an API key, on an address other machines can reach:

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp \
  --port 8000 --apiKey "$MCP_API_KEY"
```

Clients use `http://<this machine>:8000/mcp` with `Authorization: Bearer <key>`. Without `--host`, the gateway listens on every interface. For clients on the internet, put HTTPS in front: [a reverse proxy](host-mcp-server.md#behind-a-reverse-proxy), or a tunnel such as [ngrok](../README.md#expose-a-local-mcp-server-with-a-tunnel-ngrok) with `--host 127.0.0.1`.

## How do I run an MCP server on another machine and use it locally?

On the other machine, serve it as above, with a key. Locally, clients that take a URL (VS Code, Cursor, Claude Code) use `http://<other machine>:8000/mcp` with the key as a bearer token. A client that only starts commands, such as Claude Desktop's config file, runs Supergateway the other way:

```bash
npx -y supergateway --streamableHttp "http://<other machine>:8000/mcp" --oauth2Bearer "<key>"
```

## How do I use a stdio (npx or uvx) MCP server in n8n?

n8n's MCP Client Tool takes a URL. Run the server behind Supergateway in n8n's Docker network and give the node `http://<gateway container>:8000/mcp`, the Streamable HTTP transport, and the key as a bearer token:

```bash
docker run -d --name mcp-fetch --network <n8n's network> -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" \
  supercorp/supergateway:4.5.0-uvx --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp
```

[Use a stdio MCP server in n8n](n8n-stdio-mcp-server.md) has Docker Compose and n8n's own MCP server from Claude Desktop.

## How do I use a stdio MCP server in Open WebUI?

Open WebUI's native MCP support takes a Streamable HTTP URL. Serve the server with `--outputTransport streamableHttp` and a key, and add `http://<host>:8000/mcp` as an **MCP (Streamable HTTP)** connection with bearer auth:

```bash
npx -y supergateway --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp --apiKey "$MCP_API_KEY"
```

When Open WebUI runs in Docker, `localhost` there is its own container. See [Use a stdio MCP server in Open WebUI](open-webui-stdio-mcp-server.md).

## How do I add a stdio MCP server to Dify?

Dify connects to MCP servers by URL. Serve the server over Streamable HTTP and add `http://<host>:8000/mcp` as an MCP server in Dify:

```bash
npx -y supergateway --stdio "npx -y @modelcontextprotocol/server-memory" --outputTransport streamableHttp --apiKey "$MCP_API_KEY"
```

Send the key as an `Authorization: Bearer` header where the client lets you set headers; where it doesn't, leave out `--apiKey` only on a private network nothing else can reach, such as a Docker network the gateway shares with the client.

## How do I add a stdio MCP server to LibreChat?

LibreChat connects to MCP servers by URL as well as by command. To share one server between users or run it elsewhere, serve it as in the Dify answer and give LibreChat `http://<host>:8000/mcp` as a Streamable HTTP server, with the key in an `Authorization: Bearer` header.

## How do I add a stdio MCP server to Flowise?

Flowise's MCP tools can connect to a server URL. Serve the server as in the Dify answer and give Flowise `http://<host>:8000/mcp`. Send the key as an `Authorization: Bearer` header where the client lets you set headers; where it doesn't, leave out `--apiKey` only on a private network nothing else can reach, such as a Docker network the gateway shares with the client.

## How do I add a stdio MCP server to Langflow?

Langflow's MCP tools can connect to a server URL. Serve the server as in the Dify answer and give Langflow `http://<host>:8000/mcp`. Send the key as an `Authorization: Bearer` header where the client lets you set headers; where it doesn't, leave out `--apiKey` only on a private network nothing else can reach, such as a Docker network the gateway shares with the client.

## How do I connect claude.ai to a local MCP server?

claude.ai connects from Anthropic's cloud, so `localhost` can't work: the server needs a public HTTPS URL. Serve it over Streamable HTTP with a key, put a tunnel or reverse proxy in front, and add `https://<host>/mcp` as a custom connector with the key:

```bash
npx -y supergateway --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --host 127.0.0.1 --port 8000 --apiKey "$MCP_API_KEY"
```

[Connect claude.ai to a local MCP server](claude-ai-local-mcp-server.md) has the tunnel and the connector settings.

## How do I connect ChatGPT to a local MCP server?

ChatGPT needs a public HTTPS URL, and its connectors take only OAuth or no authentication: they can't send an API key. Supergateway can require OAuth access tokens from your own identity provider with `--jwtIssuer` and `--jwtAudience`. This hasn't been tested with ChatGPT yet, and ChatGPT's OAuth requirements apply. See [Connect ChatGPT to a local MCP server](chatgpt-local-mcp-server.md), including why "no authentication" on a public URL lets anyone use the server.

## How do I add a remote MCP server to Claude Desktop?

Claude Desktop's config file starts commands. Supergateway turns a remote Streamable HTTP or SSE URL into one:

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

Use `--sse` for a server that only speaks SSE. Add `--oauth2Bearer "<token>"` for a server that needs a token, or `--oauth` to [sign in](mcp-oauth.md).

## How do I add a remote MCP server to Cursor through Supergateway?

Cursor takes URLs itself. Use Supergateway when the server needs something Cursor can't send, or to [filter its tools](#how-do-i-filter-or-rename-mcp-tools-too-many-tools-invalid-tool-names). The `mcpServers` entry is the same as for Claude Desktop. For a bearer token, use `--oauth2Bearer "<token>"` rather than `--header "Authorization: Bearer <token>"`: Cursor has a known bug with spaces in command-line arguments.

## How do I connect a stdio-only client to a remote MCP server URL?

```bash
npx -y supergateway --streamableHttp "https://mcp.example.com/mcp"
```

Use `--sse` for a server that only speaks SSE. Add `--oauth2Bearer "<token>"` for a server that needs a token, or `--oauth` to [sign in](mcp-oauth.md).

## How do I send a token to a remote server without writing it in the client's config?

`${VAR}` is replaced only inside a Supergateway [config file](combine-multiple-mcp-servers.md), not in `--header` or `--oauth2Bearer` on the command line. A shell expands `$VAR` when there is one, but a client's JSON config starts the command without a shell. So put the remote server in a config file:

```jsonc
// remote.json
{
  "mcpServers": {
    "remote": {
      "url": "https://mcp.example.com/mcp",
      "type": "http",
      "oauth2Bearer": "${REMOTE_TOKEN}",
    },
  },
}
```

and pass the variable in the client's `env`:

```json
{
  "mcpServers": {
    "remote": {
      "command": "npx",
      "args": ["-y", "supergateway", "--config", "/absolute/path/remote.json"],
      "env": { "REMOTE_TOKEN": "<token>" }
    }
  }
}
```

## How do I run an MCP server in Docker over HTTP?

```bash
docker run -d -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" supercorp/supergateway:4.5.0-uvx \
  --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp
```

Clients connect to `http://localhost:8000/mcp` with the key. The `uvx` image has uv for Python servers, `deno` has Deno, and the `debian` variants have glibc. See [Run an MCP server in Docker](run-mcp-server-in-docker.md).

## How do I serve my own MCP server over HTTP in a Dockerfile?

Add Supergateway to the project (`npm i supergateway`) and start the server through it:

```dockerfile
CMD ["npx", "supergateway", "--stdio", "node dist/index.js", "--outputTransport", "streamableHttp", "--port", "8000"]
```

Or build on the Supergateway image. See [Serve your own stdio MCP server over HTTP](wrap-your-own-mcp-server.md), with a Python example.

## How do I deploy an MCP server to Cloud Run, Railway or Fly.io?

Use the Supergateway image, and pass the platform's port with `--port "$PORT"` in a start command a shell runs: Supergateway doesn't read `PORT` itself. See [Deploy an MCP server to Cloud Run, Railway or Fly.io](deploy-cloud-run-railway-fly.md).

## How do I host an MCP server for free?

[Host an MCP server for free on Render](host-mcp-server.md#host-an-mcp-server-for-free-on-render): one click deploys a server on Render's free plan, at an HTTPS URL with a generated key and no payment method. Free services stop when idle and take about a minute to start again.

## How do I combine multiple MCP servers into one endpoint?

Your client's `mcpServers` file, plus one line:

```jsonc
// servers.json
{
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "git": { "command": "uvx", "args": ["mcp-server-git"] },
    "memory": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-memory"],
    },
  },
}
```

```bash
npx -y supergateway --config servers.json --apiKey "$MCP_API_KEY"
```

Clients use `http://localhost:8000/git/mcp` and `http://localhost:8000/memory/mcp`. Without the `outputTransport` line they are served over SSE, at `/git/sse` and `/memory/sse`. To put all the tools behind one URL, an entry with its own `mcpServers` [combines them into one server](combine-multiple-mcp-servers.md#combining-servers-on-one-url).

## How do I let several clients share one stdio MCP server process?

By default each client gets its own server process. In a config file, `"processSharing": "all"` gives every client of a server one shared process, and `"sequential"` reuses warm processes one client at a time:

```jsonc
{
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "fetch": {
      "command": "uvx",
      "args": ["mcp-server-fetch"],
      "processSharing": "all",
    },
  },
}
```

Not every server is safe to share: see [Server processes](combine-multiple-mcp-servers.md#server-processes) and [which servers can be shared](combine-multiple-mcp-servers.md#which-servers-can-be-shared).

## How do I share one MCP server with my team?

Serve it over Streamable HTTP with a key, on a machine they can reach:

```bash
npx -y supergateway --config servers.json --apiKey "$TEAM_KEY" --healthEndpoint /healthz
```

Put HTTPS in front ([Behind a reverse proxy](host-mcp-server.md#behind-a-reverse-proxy)), and run it as a service ([Docker Compose](host-mcp-server.md#docker-compose), [systemd](host-mcp-server.md#systemd)). For each person's own credentials, see [A gateway per user](host-mcp-server.md#a-gateway-per-user).

## How do I add API key authentication to an MCP server?

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp --apiKey "$MCP_API_KEY"
```

Clients send `Authorization: Bearer <key>` or `X-API-Key: <key>`; without it they get `401`. The key can also come from `SUPERGATEWAY_API_KEY`. To accept access tokens from your identity provider instead, use `--jwtIssuer` and `--jwtAudience` ([Requiring a sign-in from clients](mcp-oauth.md#requiring-a-sign-in-from-clients-jwt)).

## How do I pass environment variables (API keys) to the MCP server?

The server inherits the gateway's environment:

```bash
GITHUB_PERSONAL_ACCESS_TOKEN=… npx -y supergateway \
  --stdio "npx -y @modelcontextprotocol/server-github" --outputTransport streamableHttp
```

In Docker, pass it to the container with `-e GITHUB_PERSONAL_ACCESS_TOKEN`. In a [config file](combine-multiple-mcp-servers.md), use the server's `env`, as in a client's `mcpServers` file. For each user's own credentials, see [A gateway per user](host-mcp-server.md#a-gateway-per-user). Credentials can't come from the client's request yet.

## How do I filter or rename MCP tools (too many tools, invalid tool names)?

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp \
  --tools git_status --tools git_log --toolPrefix repo_
```

`--tools` shows only the tools named, by the server's own names; a call to any other is refused. `--toolPrefix` puts a prefix before every tool name, and `--toolName old=new` renames one tool. Use them for clients that limit how many tools they load, or that reject some names.

## SSE is deprecated: how do I move an SSE MCP server to Streamable HTTP without changing it?

```bash
npx -y supergateway --sse "https://old.example.com/sse" --outputTransport streamableHttp
```

Clients connect to `http://localhost:8000/mcp`. See [Remote server → SSE, WS or Streamable HTTP](../README.md#remote-server--sse-ws-or-streamable-http). For a stdio server that you served over SSE with Supergateway, add `--outputTransport streamableHttp` to its command line.

## How do I serve a stdio MCP server over WebSockets?

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport ws --cors "http://localhost:3000"
```

Clients connect to `ws://localhost:8000/message`. `--cors` lists the web apps allowed to connect. WebSocket is not one of the MCP specification's standard transports, so only clients built for it use it.

## My MCP server is slow, or forgets state between calls

Stateless Streamable HTTP (its default mode) starts a server process for each request. Add `--stateful` to keep one process per client session, or share warm processes with [`processSharing`](combine-multiple-mcp-servers.md#server-processes).

## A client says it had trouble connecting, or gives up on initialize

Some clients wait only a few seconds for a server to answer `initialize`. Gemini's custom apps drop a server that takes more than about 15 s, and say only that they "had trouble connecting". The gateway logs a warning when a server takes more than 10 s.

Each client session (and, in stateless mode, each request) starts its own server process, so a server that is slow to start is slow for every client. The usual cause is `npx -y` downloading the server: on a first run, after the npm cache was cleared, or when a new release of an unpinned package is out. To fix it:

- Install the server and start it directly, for example `npm install -g @scope/server` and then `--stdio "node /path/to/server/dist/index.js"`, or its own command.
- Or pin its version, `npx -y @scope/server@1.2.3`, so npx downloads it once.

## Can I use Supergateway without Node?

Yes. The [standalone executables](../README.md#without-node-standalone-executables) and Homebrew have Node built in, and the [Docker images](run-mcp-server-in-docker.md) include it. The server you wrap still needs its own runtime: `uvx` needs uv (the `uvx` image has it).

## Does Supergateway support Streamable HTTP and the 2026-07-28 protocol?

Yes. stdio → Streamable HTTP runs stateless, or with sessions with `--stateful`, and answers the 2026-07-28 protocol when the stdio server supports it:

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp
```

Clients that negotiate fall back to an earlier version when the server needs one. See [stdio → Streamable HTTP](../README.md#stdio--streamable-http).
