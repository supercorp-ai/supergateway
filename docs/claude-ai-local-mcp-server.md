# Connect claude.ai to a local MCP server (custom connector)

claude.ai connects to custom connectors from Anthropic's cloud, so `localhost` and addresses on your own network don't work: the server needs a public HTTPS URL. Serve the local server over Streamable HTTP with an API key, and put HTTPS in front with a tunnel or a reverse proxy:

```bash
npx -y supergateway --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --host 127.0.0.1 --port 8000 --apiKey "$MCP_API_KEY"

# In another terminal: a public HTTPS URL that forwards to it
ngrok http 8000
```

Then add a custom connector in claude.ai:

- **URL:** `https://<the tunnel's host>/mcp`
- **Authentication:** the API key option, with the key from `MCP_API_KEY`, sent as `Authorization: Bearer`. Where the dialog offers request headers instead, send `Authorization` with the value `Bearer <key>`.

Any `npx` or `uvx` server works in place of `uvx mcp-server-fetch`.

- **Keep the key.** A tunnel URL reaches your machine from anywhere; without a key, anyone who finds it can use the server.
- **`--host 127.0.0.1`** keeps the port itself closed to your network; only the tunnel reaches it.
- **A server that stays up:** run the gateway on a machine with a public name, behind [a reverse proxy with HTTPS](host-mcp-server.md#behind-a-reverse-proxy), or [deploy it](deploy-cloud-run-railway-fly.md). [Host an MCP server for free on Render](host-mcp-server.md#host-an-mcp-server-for-free-on-render) gives an HTTPS URL with a key.
- **Users signing in instead of a shared key:** [`--jwtIssuer`](mcp-oauth.md#requiring-a-sign-in-from-clients-jwt) accepts access tokens from your identity provider.

For ChatGPT, which can't send an API key, see [Connect ChatGPT to a local MCP server](chatgpt-local-mcp-server.md).
