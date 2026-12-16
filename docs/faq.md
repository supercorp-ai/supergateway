# Questions and exact commands

Each answer is one command that works with Supergateway 4.5.0. `npx -y supergateway` needs Node 20 or newer; the [Docker image](../README.md#run-any-mcp-server-in-docker-over-http) and the [standalone executables](../README.md#without-node-standalone-executables) bring their own. [All flags](command-line-flags.md) lists every flag with its default.

## How do I expose a stdio MCP server over Streamable HTTP?

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp --port 8000
```

Clients connect to `http://localhost:8000/mcp`. Add `--stateful` for clients that need sessions. Without `--outputTransport`, `--stdio` serves SSE at `/sse`.

## How do I use a stdio (npx or uvx) MCP server in n8n?

n8n's MCP Client Tool takes a URL. Run the server behind Supergateway where n8n can reach it, for example in the same Docker network:

```bash
docker run -d --name supergateway --network <network> -e SUPERGATEWAY_API_KEY=change-me \
  supercorp/supergateway \
  --stdio "npx -y @modelcontextprotocol/server-filesystem /data" --outputTransport streamableHttp
```

In n8n, set the endpoint to `http://supergateway:8000/mcp`, choose the Streamable HTTP transport, and send the key as a bearer token.

## How do I use a stdio MCP server in Open WebUI?

Open WebUI connects to MCP servers over Streamable HTTP. Serve the server with `--outputTransport streamableHttp`, and add `http://<host>:8000/mcp` as an MCP server in Open WebUI's settings:

```bash
npx -y supergateway --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp --apiKey "$MCP_API_KEY"
```

Give Open WebUI the key as a bearer token. When Open WebUI runs in Docker, `localhost` there is its own container: use the gateway's container name or the host's address.

## How do I add a stdio MCP server to Dify, LibreChat, Flowise or Langflow?

The same way: they all take a Streamable HTTP URL. Run one gateway per server, or [several servers on one port](combine-multiple-mcp-servers.md), and give the client `http://<host>:8000/mcp` (or `/<name>/mcp` with a config file):

```bash
npx -y supergateway --stdio "npx -y @modelcontextprotocol/server-memory" --outputTransport streamableHttp
```

## How do I connect a local MCP server to a claude.ai or ChatGPT connector?

Both connect from the vendor's cloud, so the server needs a public HTTPS URL. Serve it over Streamable HTTP with a key or a sign-in, and put it behind HTTPS ([a reverse proxy](host-mcp-server.md#behind-a-reverse-proxy) or a tunnel):

```bash
npx -y supergateway --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --host 127.0.0.1 --port 8000 --apiKey "$MCP_API_KEY"
```

Then add `https://<your host>/mcp` as the connector URL. To let users sign in with your identity provider instead of a shared key, use [`--jwtIssuer`](mcp-oauth.md#requiring-a-sign-in-from-clients-jwt).

## How do I run an MCP server in Docker over HTTP?

```bash
docker run -it --rm -p 8000:8000 supercorp/supergateway:uvx \
  --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp
```

Clients connect to `http://localhost:8000/mcp`. The `uvx` image has uv for Python servers, `deno` has Deno, and the `debian` variants have glibc; see [Images with dependencies](../README.md#images-with-dependencies). Pin a version, such as `supercorp/supergateway:4.5.0-uvx`, for anything that should not change on its own.

## How do I combine several MCP servers on one endpoint?

```bash
npx -y supergateway --config servers.json
```

Your client's `mcpServers` file works as-is. Each server gets its own URL, `/<name>/mcp` with `"outputTransport": "streamableHttp"`, or an entry with its own `mcpServers` [combines them into one server](combine-multiple-mcp-servers.md#combining-servers-on-one-url) at one URL.

## How do I add an API key or OAuth sign-in to an MCP server?

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp --apiKey "$MCP_API_KEY"
```

Clients send `Authorization: Bearer <key>` or `X-API-Key: <key>`; without it they get `401`. To accept access tokens from your identity provider instead, use `--jwtIssuer` and `--jwtAudience` ([Requiring a sign-in from clients](mcp-oauth.md#requiring-a-sign-in-from-clients-jwt)).

## How do I connect a stdio-only client to a remote MCP server URL?

```bash
npx -y supergateway --streamableHttp "https://mcp.example.com/mcp"
```

Use `--sse` for a server that only speaks SSE. Add `--oauth2Bearer "<token>"` for a server that needs a token, or `--oauth` to [sign in](mcp-oauth.md).

## How do I hide or rename some of a server's tools?

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp \
  --tools git_status --tools git_log --toolPrefix repo_
```

`--tools` shows only the tools named, by the server's own names; a call to any other is refused. `--toolPrefix` puts a prefix before every tool name, and `--toolName old=new` renames one tool.

## How do I convert an SSE MCP server to Streamable HTTP without changing it?

```bash
npx -y supergateway --sse "https://old.example.com/sse" --outputTransport streamableHttp
```

Clients connect to `http://localhost:8000/mcp`. See [Remote server → SSE, WS or Streamable HTTP](../README.md#remote-server--sse-ws-or-streamable-http).

## How do I serve a stdio MCP server over WebSockets?

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport ws --cors "http://localhost:3000"
```

Clients connect to `ws://localhost:8000/message`. `--cors` lists the web apps allowed to connect.

## How do I share one MCP server with my team?

Serve it over Streamable HTTP with a key, on a machine they can reach:

```bash
npx -y supergateway --config servers.json --apiKey "$TEAM_KEY" --healthEndpoint /healthz
```

Put HTTPS in front ([Behind a reverse proxy](host-mcp-server.md#behind-a-reverse-proxy)), and run it as a service ([Docker Compose](host-mcp-server.md#docker-compose), [systemd](host-mcp-server.md#systemd)). For each person's own credentials, see [A gateway per user](host-mcp-server.md#a-gateway-per-user).

## Does Supergateway support Streamable HTTP and the 2026-07-28 protocol?

Yes. stdio → Streamable HTTP runs stateless, or with sessions with `--stateful`, and answers the 2026-07-28 protocol when the stdio server supports it:

```bash
npx -y supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp
```

Clients that negotiate fall back to an earlier version when the server needs one. See [stdio → Streamable HTTP](../README.md#stdio--streamable-http).
