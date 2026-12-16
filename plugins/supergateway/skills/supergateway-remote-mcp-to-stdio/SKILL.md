---
name: supergateway-remote-mcp-to-stdio
description: Supergateway as an MCP bridge or proxy from stdio to a remote MCP server. Use when the user wants to use a remote MCP server URL (ending in /mcp or /sse) in Claude Desktop, Cursor or another client that only launches commands, asks for a stdio bridge or a command for a remote MCP server, needs an OAuth sign-in, a bearer token or custom headers for one, wants to connect Claude Desktop to n8n's MCP server or an MCP Server Trigger, gets transport, 401 or sign-in errors connecting to a remote MCP server, or wants to filter, prefix or rename its tools. Not for clients that accept a URL directly, or for serving a local stdio server over HTTP (use supergateway-mcp-stdio-to-http).
license: MIT
compatibility: Needs Node.js 20+ for npx (or the standalone supergateway executable) and network access to the remote server.
metadata:
  source: https://github.com/supercorp-ai/supergateway
  version: '4.5.0'
---

# Connect a command-only client to a remote MCP server

First check whether the client accepts a URL itself (many do: an entry with `"type": "http"` and `"url"`). If it does, configure the URL directly. Use Supergateway when the client only runs commands, or when you need what it adds: a fixed token or headers the client can't send, an OAuth sign-in the client can't do, or only some of the tools.

## The client entry

Most clients use this `mcpServers` shape (Claude Desktop, Cursor and others):

```json
{
  "mcpServers": {
    "notes": {
      "command": "npx",
      "args": [
        "-y",
        "supergateway@4.5.0",
        "--streamableHttp",
        "https://mcp.example.com/mcp"
      ]
    }
  }
}
```

- **Which flag:** a URL ending in `/mcp` is Streamable HTTP (`--streamableHttp`). One ending in `/sse` is legacy SSE (`--sse`). When unsure, try `--streamableHttp` first.
- **Version:** pin it as shown. `npx -y supergateway@latest --version` prints the current one.
- **Output:** stdout carries only MCP messages and logs go to stderr, so the client's protocol isn't corrupted.

## Authentication

- **A fixed token:** `"--oauth2Bearer", "<token>"` sends `Authorization: Bearer <token>`.
- **Other headers:** `"--header", "X-Api-Key: <value>"`, repeatable.
- **Keep the token out of the client file** with a Supergateway config file that reads it from the environment:

  ```jsonc
  // notes.json
  {
    "mcpServers": {
      "notes": {
        "url": "https://mcp.example.com/mcp",
        "type": "http",
        "oauth2Bearer": "${NOTES_TOKEN}",
      },
    },
  }
  ```

  The client entry becomes `"args": ["-y", "supergateway@4.5.0", "--config", "/abs/path/notes.json"]`, with `"env": { "NOTES_TOKEN": "…" }` or the variable set in the environment the client starts from. A single `url` server in a config file is served on stdio. An unset variable is an error, not an empty value.

  Writing `"--oauth2Bearer", "${NOTES_TOKEN}"` or `"--header", "Authorization: Bearer ${NOTES_TOKEN}"` in the client's `args` doesn't work: no shell runs there, and Supergateway expands `${VAR}` only in config files, so the text is sent as written.

- **OAuth:** add `"--oauth"` when the server asks for a sign-in (it answers 401). Ask the user to sign in once ahead of time, in their own terminal, so the first request doesn't wait for a browser:

  ```bash
  npx -y supergateway@latest oauth login https://mcp.example.com/mcp
  ```

  On a machine without a browser, add `--oauthLoginMethod device` (sign in with a code) or `--oauthLoginMethod paste` (paste back the address the browser ends at). The login is kept where the gateway finds it and refreshed automatically. A fixed `--oauth2Bearer` or Authorization header takes precedence over `--oauth`.

- **Never use `--apiKey` here.** It is for clients connecting to a gateway, and it is refused in this mode.

## n8n's MCP server

For n8n's instance MCP server (`https://<n8n host>/mcp-server/http`) or an MCP Server Trigger node's Production URL, use `--streamableHttp` with that URL and the token from n8n as `--oauth2Bearer`, or in a config file as above.

## Only some tools

`"--tools", "search", "--tools", "get_issue"` exposes only those tools, by the server's own names. Calls to the others are refused. `"--toolPrefix", "notes_"` renames every tool, for example when two servers both have `search`, and `"--toolName", "search=notes_search"` renames one.

## Check it before editing the client

```bash
(printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 5) \
  | npx -y supergateway@latest --streamableHttp https://mcp.example.com/mcp
```

Add the same auth flags you will put in the client. You should see a `tools/list` result with tool names. After editing the client's config, restart the client: most read it only at start.

## When it fails

| Symptom                                             | Fix                                                                                                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `401` / "unauthorized"                              | Wrong or missing token; check `--oauth2Bearer` or the header name the server expects, or use `--oauth` |
| Error `-31401` in the client                        | An OAuth sign-in is needed: run `oauth login` as above                                                 |
| Hangs, then a transport error                       | Wrong transport: switch between `--streamableHttp` and `--sse`, and check the URL path                 |
| Client shows no tools after the check worked        | The client wasn't restarted, or its config has a JSON error                                            |
| `npx` not found from the client (Windows, GUI apps) | Give the full path to `npx`, or use the standalone executable                                          |
