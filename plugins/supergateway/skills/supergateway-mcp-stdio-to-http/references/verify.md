# Verifying a Supergateway endpoint

## With a key

Add `-H "Authorization: Bearer $SUPERGATEWAY_API_KEY"` (or `-H "X-API-Key: $SUPERGATEWAY_API_KEY"`) to every request except the health endpoint, which stays open.

## Stateful Streamable HTTP (`--stateful`)

```bash
URL=http://127.0.0.1:8000/mcp
SID=$(curl -sS -D - -o /dev/null "$URL" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  | tr -d '\r' | awk -F': ' 'tolower($1)=="mcp-session-id"{print $2}')
curl -sS "$URL" -H "Mcp-Session-Id: $SID" -H 'MCP-Protocol-Version: 2025-06-18' \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
curl -sS "$URL" -H "Mcp-Session-Id: $SID" -H 'MCP-Protocol-Version: 2025-06-18' \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```

An empty `SID` means the initialize failed: print the response without `-o /dev/null`.

## SSE output

`curl -N http://127.0.0.1:8000/sse` prints `event: endpoint` with the URL to POST messages to. Stop it with Ctrl-C.

## A remote server through stdio (skill supergateway-remote-mcp-to-stdio)

```bash
(printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 5) \
  | npx -y supergateway@latest --streamableHttp https://mcp.example.com/mcp
```

The responses are on stdout and the logs on stderr. The `sleep` keeps stdin open long enough for the answers to arrive: the gateway exits when its stdin closes.
