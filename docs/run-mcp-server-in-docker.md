# Run an MCP server in Docker over HTTP (Streamable HTTP)

The Supergateway images run any stdio MCP server (an `npx` or `uvx` package, a Deno module) in a container and serve it at a Streamable HTTP URL:

```bash
docker run -d --name mcp-fetch -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" \
  supercorp/supergateway:4.5.0-uvx \
  --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp --healthEndpoint /healthz
```

Clients connect to `http://localhost:8000/mcp` and send the key as `Authorization: Bearer <key>` or `X-API-Key: <key>`. `/healthz` answers without the key.

- **The image's entrypoint is `supergateway`,** so everything after the image name is Supergateway's flags.
- **Without `--outputTransport`,** `--stdio` serves SSE at `/sse`, as it always has.
- **Inside a container the gateway must listen on every interface** (the default). `--host 127.0.0.1` there would accept connections from inside the container only. That is why the key matters: a published port is reachable from your network.
- **Images are also on GHCR:** `ghcr.io/supercorp-ai/supergateway`.

## Which image

| Your server runs with                                                | Image                                                     |
| -------------------------------------------------------------------- | --------------------------------------------------------- |
| `npx` (Node)                                                         | `supercorp/supergateway:4.5.0`                            |
| `uvx` (Python)                                                       | `supercorp/supergateway:4.5.0-uvx`                        |
| `deno`                                                               | `supercorp/supergateway:4.5.0-deno`                       |
| A package that needs glibc (`manylinux` wheels, glibc-only binaries) | `4.5.0-debian`, `4.5.0-uvx-debian` or `4.5.0-deno-debian` |

Pin a version for anything that should not change on its own. The tags without a version (`latest`, `uvx`, `deno`, ...) follow each release. See [Images with dependencies](../README.md#images-with-dependencies) and [Debian (glibc) images](../README.md#debian-glibc-images).

## Environment variables and files for the server

The server inherits the gateway's environment, so pass its variables to the container:

```bash
docker run -d -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" -e GITHUB_PERSONAL_ACCESS_TOKEN \
  supercorp/supergateway:4.5.0 \
  --stdio "npx -y @modelcontextprotocol/server-github" --outputTransport streamableHttp
```

A server that reads files needs them mounted: `-v "$PWD/data:/data"` and `--stdio "npx -y @modelcontextprotocol/server-filesystem /data"`.

## More

- **Docker Compose** with a health check and the key in a file: [Docker Compose](host-mcp-server.md#docker-compose).
- **Kubernetes** with a readiness probe that checks the server: [Docker and Kubernetes](host-mcp-server.md#docker-and-kubernetes), or the [Helm chart](../README.md#run-mcp-servers-on-kubernetes-helm-chart).
- **Your own server** in your own image: [Wrap your own MCP server](wrap-your-own-mcp-server.md).
- **Cloud Run, Railway or Fly:** [Deploy an MCP server](deploy-cloud-run-railway-fly.md).
- **Several servers in one container:** a [config file](combine-multiple-mcp-servers.md) mounted with `-v "$PWD/servers.json:/servers.json:ro"` and `--config /servers.json`.
- **OAuth sign-ins** that outlive the container: [Keeping OAuth sign-ins](../README.md#keeping-oauth-sign-ins).
