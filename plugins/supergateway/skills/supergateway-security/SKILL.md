---
name: supergateway-security
description: Sets up who can reach a Supergateway MCP endpoint before anything other than this machine connects to it - listen on 127.0.0.1, require an API key or JWT access tokens from an identity provider, restrict browser origins, put it behind HTTPS with a reverse proxy, and run it in Docker, Compose, Kubernetes or as a service. Use when exposing an MCP server to a network, a tunnel, the internet, other containers or Claude and ChatGPT custom connectors; when Supergateway warns that no API key is set; or when the user asks how to add authentication to an MCP server that has none.
license: MIT
compatibility: Needs Node.js 20+ for npx, or the standalone supergateway executable or Docker image.
metadata:
  source: https://github.com/supercorp-ai/supergateway
  version: '4.5.0'
---

# Choose who can reach a Supergateway endpoint

Supergateway's defaults are open: it listens on every interface and serves anyone who reaches it. Decide who must reach it, then apply the matching row:

| Who connects                                            | Do this                                                    |
| ------------------------------------------------------- | ---------------------------------------------------------- |
| Only this machine                                       | `--host 127.0.0.1`                                         |
| Other machines, containers, a reverse proxy or a tunnel | A key: `--apiKey` (below), and HTTPS in front              |
| Many users with accounts at an identity provider        | `--jwtIssuer` (below), and HTTPS                           |
| A web page over WebSocket                               | `--cors <the page's origin>`, plus a key if it isn't local |

## API key

```bash
export MCP_API_KEY="$(openssl rand -hex 32)"   # keep it in a secret store, never in git
SUPERGATEWAY_API_KEY="$MCP_API_KEY" npx -y supergateway@latest \
  --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --port 8000 --healthEndpoint /healthz --healthCheck server
```

- **Prefer the environment** (`SUPERGATEWAY_API_KEY`) or a file (`--apiKeyFile /run/secrets/mcp_api_key` or `SUPERGATEWAY_API_KEY_FILE`, one key per line) over `--apiKey "<key>"`, which other users of the machine can read in the process list.
- **Clients send** `Authorization: Bearer <key>` or `X-API-Key: <key>`. Without it they get `401`. The health endpoints stay open.
- **Rotate** by adding the new key (all sources are accepted together), moving clients over, then removing the old one.
- **Failures stop startup.** An empty key or an unreadable key file stops the gateway rather than running it open.
- **Keys don't go in URLs.** Query strings end up in logs.

## JWT access tokens (users sign in with your identity provider)

```bash
npx -y supergateway@latest --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --host 127.0.0.1 --port 8000 --baseUrl https://mcp.example.com \
  --jwtIssuer https://login.example.com --jwtAudience https://mcp.example.com
```

- **What it does:** clients that support MCP authorization find the sign-in through `/.well-known/oauth-protected-resource`. The gateway checks each token's signature, issuer, audience and expiry, and it never issues tokens.
- **Requirements:** it needs `--baseUrl` (the public URL) and a listening output. For required scopes, user claims and per-user accounts, use a config file (`jwt` object). See the README section "Requiring a sign-in from clients".

## HTTPS behind a reverse proxy

Run the gateway with `--host 127.0.0.1 --port 8000` plus a key or JWT. In nginx:

- `proxy_pass http://127.0.0.1:8000/;`
- `proxy_http_version 1.1;`
- `proxy_buffering off;` (or streamed events wait in nginx)
- `proxy_read_timeout 1h;`
- for WebSocket output, `Upgrade`/`Connection` headers

Clients use `https://mcp.example.com/<path>/mcp`. The README recipe "Behind a reverse proxy" has the whole block.

## Tunnels (ngrok, Cloudflare Tunnel and the like)

A tunnel makes the endpoint public: always set a key or JWT first. Without a key, a web page served through the tunnel that calls the gateway needs `--cors https://<tunnel host>`, otherwise it gets `403 Forbidden: host not allowed`.

## Containers and services

- **Docker:** leave `--host` unset inside the container. Publish with `-p 127.0.0.1:8000:8000` for host-only access, and pass the key with `-e SUPERGATEWAY_API_KEY` or a mounted file with `SUPERGATEWAY_API_KEY_FILE`.
- **Pin image tags** (`supercorp/supergateway:4.5.0-uvx`), never `latest`, in anything persistent.
- **Health checks:** with `--healthEndpoint /healthz --healthCheck server` a container turns unhealthy when the server can't start. In Compose use `node -e "fetch('http://127.0.0.1:8000/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"`, because the images have no curl.
- **Recipes:** the README has recipes for Docker Compose, systemd, a Windows service, Kubernetes (and a Helm chart) and Render.

## Check

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8000/mcp \
  -H 'Content-Type: application/json' -d '{}'                     # expect 401
curl -sS http://127.0.0.1:8000/mcp -H "Authorization: Bearer $MCP_API_KEY" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'               # expect the tool list
```

The startup log must not show `WARNING: No API key is set`. If it does, the gateway is reachable from other machines without a key.
