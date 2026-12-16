---
name: supergateway
description: Runs a local stdio MCP server (one started by a command such as npx, uvx, docker run or a script) at an HTTP URL with Supergateway, so clients that only accept a URL can use it, and checks that it answers. Use when the user wants to convert or expose a stdio MCP server as Streamable HTTP (an /mcp endpoint), SSE or WebSocket; connect it to n8n, Open WebUI, Dify, Flowise, LibreChat, an agent framework, a web app or a remote client; run an MCP server in Docker or on another machine; or share one MCP server between several clients.
license: MIT
compatibility: Needs Node.js 20+ for npx (or the standalone supergateway executable or the supercorp/supergateway Docker image), plus whatever runtime the wrapped server needs (Node for npx servers, uv for uvx servers).
metadata:
  source: https://github.com/supercorp-ai/supergateway
  version: '4.5.0'
---

# Run a stdio MCP server at a URL

Supergateway starts the server command and serves it over HTTP. Its defaults are open (every interface, no key), so always set `--host`, and set a key when anything other than this machine connects (skill `supergateway-security`).

## Start it

```bash
npx -y supergateway@latest \
  --stdio "npx -y @modelcontextprotocol/server-filesystem ./data" \
  --outputTransport streamableHttp \
  --host 127.0.0.1 --port 8000 \
  --healthEndpoint /healthz --healthCheck server \
  < /dev/null > supergateway.log 2>&1 &
```

The URL is `http://127.0.0.1:8000/mcp`.

- **Quote the whole server command** as the one value of `--stdio`. Unquoted, only its first word runs, and the log warns `Ignored unexpected argument … (an --stdio command with spaces must be quoted)` or `Ignored unknown option -y (see --help)`.
- **Always pass `--outputTransport`.** Without it the output is SSE at `/sse` and `/message`, not `/mcp`. Use `sse` only for a client that asks for an SSE URL, and `ws` for a WebSocket client (`ws://127.0.0.1:8000/message`).
- **Add `--stateful`** when the server keeps state between calls (a browser, memory, a login, a "current" project) or starts slowly. Without it every request starts a fresh server process.
- **It runs until stopped.** Start it in the background with stdin from `/dev/null`: a gateway whose stdin pipe closes exits. Stop only the process you started.
- **Port in use?** Pick another, or use `--port 0 --logFormat json` and read `.data.servers[0].url` from the log line with `"event":"listening"`.
- **For anything that must survive a restart** (a service, Compose, a client config), pin the version: `npx -y supergateway@latest --version`, then use `supergateway@<that version>`.
- **Run `npx -y supergateway@latest --help`** for every flag. Don't guess flags: an unknown flag is ignored with only a warning.

## Check it

```bash
curl -fsS http://127.0.0.1:8000/healthz
```

This prints `ok` once the server started and answered a ping. A `503` gives the reason, for example `unhealthy: the server exited (code=1, signal=null)`.

Then list the tools:

```bash
curl -sS http://127.0.0.1:8000/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

This works without `--stateful`, because the gateway initializes each request's server itself. With `--stateful`, or with a key, follow [references/verify.md](references/verify.md). Report the tool names to the user before configuring the client.

## Give the client the URL

Use `http://127.0.0.1:8000/mcp` with the transport the client calls "Streamable HTTP" or "HTTP". A client in a container can't reach the host's `127.0.0.1`. Run Supergateway in the same network instead (below), or listen on another address with a key (skill `supergateway-security`).

## In Docker

```bash
docker run -d --name mcp-fetch -p 127.0.0.1:8000:8000 supercorp/supergateway:4.5.0-uvx \
  --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --healthEndpoint /healthz --healthCheck server
```

- **Image tags:** `<version>` (Node), `<version>-uvx` (Python servers through uvx) and `<version>-deno`. Add `-debian` (`<version>-debian`, `<version>-uvx-debian`, `<version>-deno-debian`) for servers that need glibc.
- **Leave `--host` unset inside a container:** `--host 127.0.0.1` there would accept connections from that container only. `-p 127.0.0.1:8000:8000` keeps it local to the host. When other containers or machines connect, add a key (skill `supergateway-security`).

## When it fails

| Symptom                              | Cause and fix                                                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `404` on `/mcp`                      | No `--outputTransport streamableHttp`; it is serving SSE at `/sse`                                                  |
| `Ignored unknown option --transport` | There is no `--transport`; it is `--outputTransport`                                                                |
| `405` on `GET /mcp`                  | Stateless mode answers only POST. Most clients handle that; one that needs a session or a stream needs `--stateful` |
| Health `503 unhealthy`               | The server command fails on its own: run it directly and read its error (missing runtime, package or env var)       |
| `401 Unauthorized`                   | A key is set; send `Authorization: Bearer <key>` or `X-API-Key: <key>`                                              |
| `403 Forbidden: host not allowed`    | A web page reached it through a tunnel or proxy without a key; add `--cors <that page's origin>` or a key           |
| Gateway exits right after start      | Its stdin closed: start it with `< /dev/null`                                                                       |

Older advice that no longer applies (from 3.x): "one SSE client per gateway" and "Already connected to a transport". Since 4.1 each SSE or WebSocket connection gets its own server process.
