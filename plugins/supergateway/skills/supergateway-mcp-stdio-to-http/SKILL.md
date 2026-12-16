---
name: supergateway-mcp-stdio-to-http
description: Supergateway, an MCP gateway and MCP proxy, turns a stdio MCP server (an npx, uvx, docker or script command, or your own server) into a URL, and checks that it answers. Use when the user asks to convert or expose a stdio MCP server as Streamable HTTP, SSE or WebSocket, host a local MCP server over HTTP, get an MCP server URL for n8n, Open WebUI, Dify, Flowise, LibreChat, an agent framework or a web app, connect claude.ai or ChatGPT to a local MCP server, run an MCP server in Docker or write a Dockerfile for one, deploy one to Cloud Run, Railway or Fly, pass environment variables or tokens to the wrapped server, or share one MCP server between several clients. Not for building a new MCP server, for servers that already serve HTTP, or for a client that only launches commands and needs a remote URL (use supergateway-remote-mcp-to-stdio).
license: MIT
compatibility: Needs Node.js 20+ for npx (or the standalone supergateway executable or the supercorp/supergateway Docker image), plus whatever runtime the wrapped server needs (Node for npx servers, uv for uvx servers).
metadata:
  source: https://github.com/supercorp-ai/supergateway
  version: '4.5.0'
---

# Run a stdio MCP server at a URL

Supergateway starts the server command and serves it over HTTP. Its defaults are open (every interface, no key), so always set `--host`, and set a key when anything other than this machine connects (skill `supergateway-secure-mcp-endpoint`).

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
- **The server needs a token or other variable?** It inherits the gateway's environment: `GITHUB_PERSONAL_ACCESS_TOKEN=… npx -y supergateway@latest --stdio "npx -y @modelcontextprotocol/server-github" …`, or `docker run -e GITHUB_PERSONAL_ACCESS_TOKEN …`. In a config file, use the server's `env` (skill `supergateway-mcp-gateway-config`). Credentials can't come from the client's request.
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

Use `http://127.0.0.1:8000/mcp` with the transport the client calls "Streamable HTTP" or "HTTP". A client in a container can't reach the host's `127.0.0.1`. Run Supergateway in the same network instead (below), or listen on another address with a key (skill `supergateway-secure-mcp-endpoint`).

**claude.ai and ChatGPT connectors** connect from their own cloud, so `localhost` and LAN addresses don't work: they need a public HTTPS URL (a tunnel or a reverse proxy). claude.ai custom connectors accept an API key. ChatGPT accepts only OAuth or no authentication, so it can't send a key. Follow skill `supergateway-secure-mcp-endpoint` before making anything public.

## In Docker

```bash
export SUPERGATEWAY_API_KEY="$(openssl rand -hex 32)"
docker run -d --name mcp-fetch -p 127.0.0.1:8000:8000 -e SUPERGATEWAY_API_KEY \
  supercorp/supergateway:4.5.0-uvx \
  --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --healthEndpoint /healthz --healthCheck server
```

- **Image tags:** `<version>` (Node), `<version>-uvx` (Python servers through uvx) and `<version>-deno`. Add `-debian` (`<version>-debian`, `<version>-uvx-debian`, `<version>-deno-debian`) for servers that need glibc.
- **Leave `--host` unset inside a container:** `--host 127.0.0.1` there would accept connections from that container only. `-p 127.0.0.1:8000:8000` keeps it local to the host, and the key covers other containers on the same network. Clients send `Authorization: Bearer <key>`.
- **Variables for the server:** add `-e NAME` for each one it needs.

### Your own server in an image

Build on the Supergateway image. Its entrypoint is `supergateway`, so `CMD` holds only the flags:

```dockerfile
FROM supercorp/supergateway:4.5.0
WORKDIR /app
COPY package*.json ./
ENV NODE_ENV=production
RUN npm ci
COPY dist ./dist
CMD ["--stdio", "node /app/dist/index.js", "--outputTransport", "streamableHttp", "--healthEndpoint", "/healthz", "--healthCheck", "server"]
```

- **Run it** with `docker run -p 127.0.0.1:8000:8000 -e SUPERGATEWAY_API_KEY <image>`, so the key is set at run time, not baked into the image.
- **A Python server:** start from `supercorp/supergateway:4.5.0-uvx`, copy the project to `/app`, keep `WORKDIR /app`, and use its start command, such as `uv run server.py`, as the `--stdio` value.
- **In your own Node image instead:** add the package with `npm install supergateway@4.5.0`, and start it with `CMD ["npx", "supergateway", "--stdio", "node dist/index.js", "--outputTransport", "streamableHttp"]`.

### Platforms that set PORT (Cloud Run, Railway, Fly, Render)

The gateway doesn't read `PORT`; it listens on `--port`, 8000 by default.

- **Simplest:** tell the platform the container listens on 8000: `gcloud run deploy … --port 8000` on Cloud Run, the target port on Railway, `internal_port = 8000` in fly.toml.
- **Or pass `PORT` on** through a shell, so it expands the variable. The image's entrypoint is `supergateway`, so replace it: `ENTRYPOINT ["sh", "-c", "exec supergateway --stdio 'node /app/dist/index.js' --outputTransport streamableHttp --port \"$PORT\""]` with no `CMD`. An exec-form `CMD [..., "--port", "$PORT"]` passes the text `$PORT` unexpanded.
- **Set `SUPERGATEWAY_API_KEY`** as a secret in the platform: the service is public.
- **Keep the stateless default** where the platform runs several instances: a `--stateful` session belongs to one instance.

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
| Platform reports no open port        | It expects `PORT`; see "Platforms that set PORT" above                                                              |

Older advice that no longer applies (from 3.x): "one SSE client per gateway" and "Already connected to a transport". Since 4.1 each SSE or WebSocket connection gets its own server process.
