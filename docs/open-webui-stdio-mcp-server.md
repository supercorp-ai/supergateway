# Use a stdio MCP server in Open WebUI (native MCP over Streamable HTTP)

Open WebUI's native MCP support connects to Streamable HTTP URLs. A server that runs as a command (`npx …`, `uvx …`) can be served at one with Supergateway, with no OpenAPI conversion:

```bash
npx -y supergateway --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --port 8000 --apiKey "$MCP_API_KEY"
```

In Open WebUI's admin settings, add a tool server connection of the type **MCP (Streamable HTTP)**:

- **URL:** `http://<host>:8000/mcp`
- **Auth:** bearer, with the key from `MCP_API_KEY`

Open WebUI's menus move between versions; its own MCP documentation has the current path.

## Open WebUI in Docker

`localhost` inside Open WebUI's container is the container itself, not your machine:

- **Gateway on the host:** use `http://host.docker.internal:8000/mcp` (Docker Desktop). The gateway must listen beyond `127.0.0.1`, so keep the key.
- **Both in Docker Compose:** run the gateway as a service beside Open WebUI and use its service name:

```yaml
services:
  open-webui:
    image: ghcr.io/open-webui/open-webui:main
    ports:
      - '3000:8080'
    volumes:
      - open-webui:/app/backend/data

  mcp-fetch:
    image: supercorp/supergateway:4.5.0-uvx
    command:
      - --stdio
      - uvx mcp-server-fetch
      - --outputTransport
      - streamableHttp
    environment:
      SUPERGATEWAY_API_KEY: ${MCP_API_KEY}

volumes:
  open-webui:
```

The URL is then `http://mcp-fetch:8000/mcp`.

- **Several servers:** one gateway with a [config file](combine-multiple-mcp-servers.md) serves each at `/<name>/mcp`, or [combines them](combine-multiple-mcp-servers.md#combining-servers-on-one-url) into one connection.
- **Too many tools:** `--tools` shows only the tools you name, and `--toolPrefix` keeps names from two servers apart ([flags](command-line-flags.md)).
