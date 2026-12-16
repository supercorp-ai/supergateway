---
name: supergateway-mcp-gateway-config
description: Supergateway as one MCP gateway or proxy for many servers. Use when the user wants to combine, aggregate or merge several MCP servers behind one URL or port, serve a Claude Desktop or Cursor mcpServers JSON file over Streamable HTTP, mix local commands with remote MCP URLs, run several MCP servers in one container or service, keep secrets in environment variables with ${VAR} in a config file, or set per-server transports, API keys, environment variables, tool filters, tool prefixes and health checks. Not for a single server (use supergateway-mcp-stdio-to-http) or for securing the endpoint (use supergateway-secure-mcp-endpoint).
license: MIT
compatibility: Needs Node.js 20+ for npx (or the standalone supergateway executable or Docker image) and the runtimes of the wrapped servers.
metadata:
  source: https://github.com/supercorp-ai/supergateway
  version: '4.5.0'
---

# Several MCP servers on one port

## Write the file

```jsonc
// servers.json (comments and trailing commas allowed)
{
  "host": "127.0.0.1",
  "port": 8000,
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "git": { "command": "uvx", "args": ["mcp-server-git"] },
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "./data"],
    },
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}" },
    },
    "docs": { "url": "https://docs.example.com/mcp", "type": "http" },
  },
}
```

- **Defaults:** top-level settings apply to every server, and any setting can be overridden on one server by its flag name (`outputTransport`, `stateful`, `apiKey`, `tools`, `toolPrefix`, `toolNames`, `healthEndpoint`, `cors`, `headers`, …).
- **URLs:** each server is served at `/<name>`. Here those are `http://127.0.0.1:8000/git/mcp`, `/files/mcp`, `/github/mcp` and `/docs/mcp`. `"path": "/x"` changes it.
- **Kinds of server:** a server is `command` + `args` (run without a shell), `stdio` (one shell command line), or `url` + `type` (`http` or `sse`). Set `env` and `cwd` per server.
- **Variables:** `${VAR}` and `${VAR:-default}` read the environment, and an unset variable is an error. Put secrets there, never in the file. Supergateway expands them only in config files: a `${VAR}` that reaches `--header` or `--oauth2Bearer` unexpanded, as in a client's `args` (no shell runs there), is sent as written.
- **Environment for a server:** its `env` adds to the gateway's own environment, which every server inherits.
- **Existing client files:** a Claude Desktop or Cursor `mcpServers` file works as-is. Client-only keys (`autoApprove`, `disabledTools`, …) are warned about and ignored. Without `outputTransport`, a local server is served over SSE and a `url` server on stdio, as on the command line.

## Check, then run

```bash
npx -y supergateway@latest --config servers.json --checkConfig
npx -y supergateway@latest --config servers.json < /dev/null > supergateway.log 2>&1 &
```

- **`--checkConfig`** lists each server's path and output and exits. `--printConfig` prints the resolved file with secrets redacted.
- **Flags allowed beside `--config`** are only the gateway-wide ones (`--port`, `--host`, `--logLevel`, `--logFormat`, `--healthEndpoint`, `--apiKey`, `--apiKeyFile`, `--exitWithProcess`). A server flag such as `--stateful` is refused, and OAuth or JWT flags (`--oauth`, `--jwtIssuer`, …) are ignored with a warning; put them in the file.
- **Health checks:** add `"healthEndpoint": ["/healthz"], "healthCheck": "server"` on a server to check it at `/<name>/healthz`.
- **It runs until stopped.** Start it with stdin from `/dev/null`, as above: a gateway whose stdin pipe closes exits.

## One URL for all of them

An entry with its own `mcpServers` combines them into one MCP server:

```jsonc
{
  "host": "127.0.0.1",
  "port": 8000,
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "dev": {
      "mcpServers": {
        "git": { "command": "uvx", "args": ["mcp-server-git"] },
        "docs": {
          "url": "https://docs.example.com/mcp",
          "type": "http",
          "toolPrefix": "docs_",
        },
      },
    },
  },
}
```

- **One URL:** `http://127.0.0.1:8000/dev/mcp` lists the tools, prompts and resources of all of them.
- **Name clashes:** when two servers have the same tool name, the first listed wins and the log says so. Rename with `toolPrefix`, or rename single tools with `"toolNames": { "search": "git_search" }`, and choose which tools to show with `tools`.
- **Settings for the URL** (`outputTransport`, `apiKey`, `cors`, `healthEndpoint`, …) go on the entry, not on the combined servers.
- **Keep it focused:** combine only servers that belong together and that you trust with each other's results. Many tools behind one URL make the model's choice harder.

## Fewer processes (only for servers that are safe to share)

By default every client gets its own server process. `"processSharing": "sequential"` reuses warm processes one client at a time; `"all"` shares them at once, and `"maxProcesses"` caps them. Use these only for stateless lookups (fetch, time, docs search) or API wrappers where every client may act as the same account. Never use them for browsers, memory, shells or OAuth-logged-in servers. Read the README section "Which servers can be shared" first.

## Anything other than this machine connecting

Set `SUPERGATEWAY_API_KEY` in the gateway's environment, which locks every server, or `"apiKey": "${MCP_API_KEY}"` at the top level or on one server. Then see skill `supergateway-secure-mcp-endpoint`.
