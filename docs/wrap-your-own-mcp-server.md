# Serve your own stdio MCP server over HTTP (Dockerfile)

You wrote an MCP server that speaks stdio, and want it at a Streamable HTTP URL without changing its code. Add Supergateway to the project and start the server through it:

```bash
npm i supergateway
npx supergateway --stdio "node dist/index.js" --outputTransport streamableHttp --port 8000
```

Clients connect to `http://localhost:8000/mcp`. Supergateway starts `node dist/index.js` for each client and passes MCP messages between it and HTTP.

## In your Dockerfile (Node server)

```dockerfile
FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY dist ./dist
EXPOSE 8000
CMD ["npx", "supergateway", "--stdio", "node dist/index.js", "--outputTransport", "streamableHttp", "--port", "8000", "--healthEndpoint", "/healthz"]
```

- `supergateway` is in your `package.json` dependencies (from `npm i supergateway`), so `npx` runs the installed copy and downloads nothing at start.
- Supergateway needs Node 20 or newer.
- Pass the key at run time: `docker run -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" my-server`. Clients send it as `Authorization: Bearer <key>`.

## On the Supergateway image

The [Supergateway images](run-mcp-server-in-docker.md) have Node, and their entrypoint is `supergateway`, so `CMD` holds only its flags:

```dockerfile
FROM supercorp/supergateway:4.5.0
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY dist ./dist
CMD ["--stdio", "node /app/dist/index.js", "--outputTransport", "streamableHttp", "--healthEndpoint", "/healthz", "--healthCheck", "server"]
```

A Python server on the `uvx` image, which has uv:

```dockerfile
FROM supercorp/supergateway:4.5.0-uvx
COPY . /app
CMD ["--stdio", "uv run --directory /app server.py", "--outputTransport", "streamableHttp"]
```

## Good to know

- **stdout is for MCP messages only.** A server that prints logs to stdout breaks the stream; log to stderr. Supergateway shows the server's stderr in its own log.
- **Each client gets its own server process** by default: one per stateful session, one per request when stateless. To share or reuse processes, see [Server processes](combine-multiple-mcp-servers.md#server-processes).
- **`--healthCheck server`** makes `/healthz` start the server, initialize and ping it, and answer `503` with the reason when it can't. Use it as a readiness check.
- **Starting it from your own Node code** instead of a command: [`startSupergateway`](library.md).
