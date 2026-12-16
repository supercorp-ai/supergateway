# Deploy an MCP server to Cloud Run, Railway or Fly.io

Any stdio MCP server can run on a container platform with the Supergateway image, served over Streamable HTTP with an API key. The one thing to get right is the port: these platforms send traffic to a port they choose, often given in the `PORT` variable, and **Supergateway doesn't read `PORT`**. Pass it with `--port`, from a shell that expands it:

```dockerfile
FROM supercorp/supergateway:4.5.0-uvx
ENTRYPOINT exec supergateway --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp --port "${PORT:-8000}" --healthEndpoint /healthz
```

- The shell form of `ENTRYPOINT` runs through `/bin/sh`, which replaces `${PORT:-8000}` with the platform's port, or `8000` where `PORT` isn't set. `exec` lets the gateway receive the platform's stop signal itself.
- In a platform's own start-command field, the same works only if the platform runs that command through a shell. If it doesn't, wrap it: `/bin/sh -c 'exec supergateway … --port "$PORT"'`.
- Set `SUPERGATEWAY_API_KEY` as a secret in the platform's settings. Clients send it as `Authorization: Bearer <key>` to `https://<your service's host>/mcp`.
- `/healthz` answers without the key; point the platform's health check at it.

Change `uvx mcp-server-fetch` to your server's command (and the image to `4.5.0` for `npx` servers). These steps follow each platform's documented port handling; they aren't run in Supergateway's CI.

## Google Cloud Run

Cloud Run can deploy the published image directly and tells the container which port to listen on:

```bash
gcloud run deploy mcp-fetch --image docker.io/supercorp/supergateway:4.5.0-uvx --port 8000 \
  --args="--stdio,uvx mcp-server-fetch,--outputTransport,streamableHttp,--healthEndpoint,/healthz" \
  --set-secrets SUPERGATEWAY_API_KEY=mcp-api-key:latest
```

- `--port 8000` matches Supergateway's default port, so no `PORT` handling is needed. `--args` is split at commas, so a server command can't contain one; use the Dockerfile above for that.
- `--set-secrets` reads the key from Secret Manager (a secret named `mcp-api-key`, created beforehand).
- Cloud Run needs a billing account.
- Keep the stateless default. Cloud Run starts more instances under load, and a `--stateful` session lives in one instance's memory.

## Railway

Deploy a repository with the Dockerfile above. Railway sets `PORT` and routes the service's public domain to it. Add `SUPERGATEWAY_API_KEY` as a service variable, and give the service a public domain in its settings.

## Fly.io

Use the Dockerfile above with `fly launch`, and tell Fly the port the app listens on in `fly.toml`:

```toml
[http_service]
  internal_port = 8000
```

Fly doesn't set `PORT` unless you do, so the `8000` fallback is used. Set the key with `fly secrets set SUPERGATEWAY_API_KEY=…`.

## Free hosting

[Host an MCP server for free on Render](host-mcp-server.md#host-an-mcp-server-for-free-on-render): one click, no payment method, an HTTPS URL with a generated key.

## Several instances

Stateless Streamable HTTP (its default mode) works behind any number of instances. SSE connections, `--stateful` sessions and 2026-07-28 continuations live in one instance's memory, so with more than one instance each client must keep reaching the same one. See [Docker and Kubernetes](host-mcp-server.md#docker-and-kubernetes).
