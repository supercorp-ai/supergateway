# Connect ChatGPT to a local MCP server

ChatGPT connects to MCP servers from OpenAI's cloud, so the server needs a public HTTPS URL; `localhost` doesn't work. ChatGPT connectors also take only **OAuth** or **no authentication**. They can't send an API key or a fixed bearer token, so `--apiKey` alone doesn't work with ChatGPT. See OpenAI's [developer mode](https://developers.openai.com/api/docs/guides/developer-mode) and [authentication](https://developers.openai.com/plugins/build/auth) docs.

Supergateway can require OAuth access tokens from your own identity provider (such as Auth0, Okta, Microsoft Entra ID or Amazon Cognito). It checks the tokens; it doesn't issue them:

```bash
npx -y supergateway --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --host 127.0.0.1 --port 8000 --baseUrl https://mcp.example.com \
  --jwtIssuer https://login.example.com --jwtAudience https://mcp.example.com
```

- `https://mcp.example.com` is the public HTTPS name that reaches the gateway, through [a reverse proxy](host-mcp-server.md#behind-a-reverse-proxy) or a tunnel. ChatGPT's connector URL is `https://mcp.example.com/mcp`.
- The gateway serves its protected resource metadata at `/.well-known/oauth-protected-resource/mcp`, and answers a request without a valid token with `401` and a `WWW-Authenticate` header, so an MCP client can find where to sign in.
- In ChatGPT, choose OAuth. Your identity provider must meet ChatGPT's requirements for the sign-in, such as how ChatGPT's client gets registered there; OpenAI's authentication docs list them.
- **Not yet tested with ChatGPT.** `--jwtIssuer` follows the MCP authorization spec, but this setup hasn't been checked against ChatGPT's OAuth flow. Please report what you find.

Every `jwt` setting (scopes, a claim that names users, a proxy that changes the path) is in [Requiring a sign-in from clients](mcp-oauth.md#requiring-a-sign-in-from-clients-jwt), with provider examples in [OAuth provider recipes](oauth/providers.md).

## "No authentication"

ChatGPT also offers a connector with no authentication. With it, **anyone who has the URL can use the server and act with whatever access it has**: your files, your accounts, your tokens. Use it only for a server that exposes nothing private (a public documentation lookup, say), and even then prefer a URL that is not published and is taken down when you're done.

## claude.ai is different

claude.ai custom connectors can send an API key. See [Connect claude.ai to a local MCP server](claude-ai-local-mcp-server.md).
