# Supergateway skills

Skills that teach coding agents to use [Supergateway](https://github.com/supercorp-ai/supergateway), the open-source (MIT) MCP gateway and MCP proxy:

- **supergateway-mcp-stdio-to-http**: run a stdio MCP server (a command such as `npx …` or `uvx …`, or your own server) at an HTTP URL over Streamable HTTP, SSE or WebSocket, locally, in Docker or on a hosting platform, and check that it answers.
- **supergateway-remote-mcp-to-stdio**: connect a client that can only launch a command to a remote MCP server URL, with a token, headers or OAuth.
- **supergateway-mcp-gateway-config**: serve several MCP servers from one config file, at separate paths or combined behind one URL.
- **supergateway-secure-mcp-endpoint**: keep it on 127.0.0.1, require an API key or JWT, connect claude.ai and ChatGPT connectors, and run it behind HTTPS, in Docker, Kubernetes, systemd or a Windows service.

## What the skills make the agent do

The skills contain instructions only: no scripts, hooks or MCP servers, and they collect nothing. Following them, the agent runs `npx -y supergateway@<version>`, which downloads the `supergateway` package from the npm registry (or uses the standalone executable or the `supercorp/supergateway` Docker image) and starts a local process that listens on a TCP port you choose, on 127.0.0.1 in the skills' examples. It starts the MCP server command you give it, and, for the remote skill, connects to the MCP server URL you give it, sending only the headers or tokens you configure. Checks use `curl` against that local port.

## Install

- Claude Code: `claude plugin install supergateway --marketplace supercorp-ai/supergateway`
- Other agents (Codex, Cursor, Copilot, Gemini, Cline, …): `npx skills add supercorp-ai/supergateway`

Requires Node.js 20+ for `npx`, or the [standalone executable](https://github.com/supercorp-ai/supergateway#without-node-standalone-executables). Issues: https://github.com/supercorp-ai/supergateway/issues
