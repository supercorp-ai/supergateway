# Use a stdio MCP server in n8n (MCP Client Tool, npx, uvx, Docker)

n8n's MCP Client Tool connects to a URL, so a server that runs as a command (`npx …`, `uvx …`) needs something to serve it at one. Supergateway does that. Run it in the same Docker network as n8n:

```bash
docker network create mcp
docker run -d --name mcp-fetch --network mcp -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" \
  supercorp/supergateway:4.5.0-uvx \
  --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp
```

Start n8n with `--network mcp` too (or connect its container with `docker network connect mcp <n8n container>`). Then, in the MCP Client Tool node:

- **Endpoint:** `http://mcp-fetch:8000/mcp`
- **Transport:** Streamable HTTP
- **Authentication:** bearer, with the key from `MCP_API_KEY`

n8n's field names change between versions; these are the values to give whichever fields your version shows.

## With Docker Compose

Both in one file, so n8n reaches the gateway by its service name:

```yaml
services:
  n8n:
    image: docker.n8n.io/n8nio/n8n
    ports:
      - '5678:5678'
    volumes:
      - n8n_data:/home/node/.n8n

  mcp-fetch:
    image: supercorp/supergateway:4.5.0-uvx
    command:
      - --stdio
      - uvx mcp-server-fetch
      - --outputTransport
      - streamableHttp
      - --healthEndpoint
      - /healthz
    environment:
      SUPERGATEWAY_API_KEY: ${MCP_API_KEY}

volumes:
  n8n_data:
```

The endpoint is `http://mcp-fetch:8000/mcp`. Compose takes `MCP_API_KEY` from your shell or an `.env` file beside the Compose file. [Docker Compose](host-mcp-server.md#docker-compose) has a health check and the key in a file.

- **A Node server:** use the `supercorp/supergateway:4.5.0` image and `--stdio "npx -y <package>"`.
- **Several servers for n8n:** serve them from one gateway with a [config file](combine-multiple-mcp-servers.md), each at `http://<gateway service>:8000/<name>/mcp`.
- **The server needs a token:** add it to the gateway container's `environment`; the server inherits the gateway's environment.

## n8n on your machine, without Docker

```bash
npx -y supergateway --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --host 127.0.0.1 --port 8000
```

The endpoint is `http://127.0.0.1:8000/mcp`. If n8n runs in Docker and the gateway on the host, `127.0.0.1` inside n8n's container is the container itself: use `http://host.docker.internal:8000/mcp` (Docker Desktop), leave out `--host`, and add `--apiKey`.

## Use n8n's own MCP server from Claude Desktop

The other direction: n8n serves an MCP server (an MCP Server Trigger node, or n8n's instance-level MCP access), and a client that only starts commands, such as Claude Desktop, should use it. Give Supergateway the URL n8n shows and its token:

```json
{
  "mcpServers": {
    "n8n": {
      "command": "npx",
      "args": [
        "-y",
        "supergateway",
        "--streamableHttp",
        "https://<your n8n host>/<the MCP path n8n shows>",
        "--oauth2Bearer",
        "<token from n8n>"
      ]
    }
  }
}
```

To keep the token out of `args`, put the remote server in a config file with `"oauth2Bearer": "${N8N_MCP_TOKEN}"` and pass the variable in the client's `env`. See [How do I send a token to a remote server without writing it in the client's config?](faq.md#how-do-i-send-a-token-to-a-remote-server-without-writing-it-in-the-clients-config).
