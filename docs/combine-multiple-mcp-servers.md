# Combine multiple MCP servers behind one URL (config file)

`--config` reads the `mcpServers` file that Claude Desktop and other MCP clients use, so a client's file works as-is. Each server is served at `/<name>` on one port:

```jsonc
{
  "port": 8000,
  "mcpServers": {
    "git": { "command": "uvx", "args": ["mcp-server-git"] },
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "./my-folder"],
      "outputTransport": "streamableHttp",
      "apiKey": "${FILES_KEY}",
    },
  },
}
```

```bash
npx -y supergateway --config servers.json
```

- `git` is served over SSE at `http://localhost:8000/git/sse` and `/git/message`; `files` over Streamable HTTP at `http://localhost:8000/files/mcp`.
- **A server** is `command` + `args` (run without a shell, as clients run them), `stdio` (a shell command line, as `--stdio`), or `url` + `type` (`sse` or `http`). `env` and `cwd` set its environment and directory.
- **Any option** from [the flags](command-line-flags.md) can be set on a server, by its flag name (`outputTransport`, `stateful`, `cors`, `headers`, `apiKey`, `healthEndpoint`, `toolPrefix`, `tools`, ...). Set at the top level, it is the default for every server. Defaults are the command line's: a local server is served over SSE, a `url` one on stdio. A top-level `headers` or `oauth2Bearer` in a file that also has a remote server is that server's: a local or combined server that only inherits it doesn't put its credentials (the bearer token and headers named like `Authorization`, `*-Token` or `*-Key`) on its responses. Set them on the server itself to do that.
- **`toolNames`** gives some of a server's tools other names, by the server's own name: `"toolNames": { "doctor": "environment_check" }`. On the command line, it is `--toolName doctor=environment_check`, once per tool.
  - Clients see and call each renamed tool by exactly its new name: `toolPrefix` goes on the other tools only. A call by the old name is refused, as for a tool the server doesn't have.
  - A new name is 1 to 128 letters, digits, `_`, `-` and `.`, and two tools can't get the same one. Two tools may swap names.
  - `tools` keeps using the server's own names. A tool whose name is another's new name is left out, with a line in the log, and that name calls the renamed one.
  - A rename of a tool the server doesn't have is logged once.
- **`path`** serves a server somewhere other than `/<name>`. A name that can't be part of a URL needs one. The gateway refuses to start if a server's URL would be answered by another server or by the gateway's own `healthEndpoint`.
- **`port`, `host`, `logLevel`, `logFormat`, `exitWithProcess`** and the top-level `healthEndpoint` are the gateway's own. A top-level `healthEndpoint` answers for the whole gateway; one on a server is under that server's path. With `"healthCheck": "server"`, a server's own health endpoints check that server; with two or more servers, the gateway's stay `"ok"` while the gateway is up, so one failing server doesn't fail the whole gateway. A file with one server runs as that server alone, as its command line would, so there the top-level endpoints check it too.
- **`apiKey`** on a server locks that server only, and replaces a top-level `apiKey`. An empty list is refused; to leave one server without a key, set `apiKey` on the servers that need one instead of at the top level. Keys from `--apiKey`, `--apiKeyFile` or `SUPERGATEWAY_API_KEY` lock every server.
- **`"disabled": true`** skips a server. Keys only clients use (`autoApprove`, `timeout`, `disabledTools`, ...) are warned about and ignored. Any other unknown key is an error that suggests the closest known one.
- **`${VAR}`**, `${VAR:-default}` and `${env:VAR}` are replaced from the environment in every value except a `stdio` command line, which the shell expands itself. A variable that isn't set is an error. `$$` is a literal `$`. `--printConfig` shows such a value as the file wrote it, and so does the startup log for a command, URL or header; the server gets it expanded.
- **Flags beside `--config`** may be the gateway's own (`--port`, `--host`, `--logLevel`, `--logFormat`, `--exitWithProcess`, `--healthEndpoint`, `--apiKey`, `--apiKeyFile`). They override the file, and the startup log says so. A server flag such as `--stateful` is refused, because it would be unclear which server it means; an `--oauth*` or `--jwt*` flag is ignored with a warning saying where it goes in the file.
- With more than one server, each log line about a server starts with its name (`[git]`), and JSON logs give it a `server` field.
- On Windows, `"command": "npx"` works as it does in other clients: a command that is a script, such as `npx.cmd`, runs through `cmd.exe`, and each argument still reaches the server as written. `stdio` runs through the shell.
- Comments and trailing commas are allowed (JSONC). Run `--checkConfig` after editing.

A `url` server is served like a local one when it has an output other than stdio (see [Remote server → SSE, WS or Streamable HTTP](../README.md#remote-server--sse-ws-or-streamable-http)): `"outputTransport": "streamableHttp"`, for example.

One `url` server may use stdio output beside servers on the port. This is for a client that launches Supergateway with a config file, such as Claude Desktop: it talks to that server over stdin and stdout, and other clients reach the rest over HTTP. All logs then go to stderr. The process belongs to the client that started it. When stdin closes, a signal arrives, or the stdio server stops (its remote server refused the first connection, for example), every server stops, and the exit code is the stdio server's.

## Combining servers on one URL

An entry with its own `mcpServers` serves them as one MCP server, at the entry's URL:

```jsonc
{
  "port": 8000,
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "dev": {
      "mcpServers": {
        "git": { "command": "uvx", "args": ["mcp-server-git"] },
        "files": {
          "command": "npx",
          "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
        },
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

A client of `http://localhost:8000/dev/mcp` sees the tools, prompts and resources of all three.

- **Names are kept unless you rename them.** A request goes to the server that has the tool, prompt or resource it names. When two servers offer the same name, the first one listed wins and the other's is hidden; the log says so once. Set `toolNames` on a server to rename the tools that clash, or `toolPrefix` to rename all of its tools, and `tools` to choose which of a server's tools are shown. Prompts and resources are not renamed. Many tools behind one URL make a model's choice harder, so combine what belongs together.
- **Each session has its own servers,** started when the client initializes. A server that can't start is left out, with a line in the log; the session fails only if none starts. A server that stops later fails the calls it had, the client is told the lists changed, and the rest go on.
- **Requests from a server to the client** (sampling, roots, elicitation) work as they do for one server, on outputs that carry them (SSE, WebSocket, stateful Streamable HTTP).
- **The protocol version** is the lowest any of the servers answers; the capabilities are everything any of them has; their `instructions` are joined, each under its server's name.
- **Lists come as one page,** every server's in the order listed.
- **Settings for the URL** (`outputTransport`, `apiKey`, `cors`, `healthEndpoint`, ...) go on the entry. A combined server has `command`/`args`/`env`/`cwd`, `stdio`, or `url`/`type`/`headers`/`oauth2Bearer`, and `toolPrefix`/`tools`/`toolNames`. Combining goes one level deep.
- **On stdio** (`"outputTransport": "stdio"`), a combined entry is what a desktop client launches to reach several servers through one entry of its own config. It can run beside servers on the port, as a single remote server can.
- **2026-07-28** is answered when every combined server speaks it (the gateway asks them once a minute). Each request then starts only the server it is for; `server/discover` and the lists go to every server. If one server doesn't speak it, the entry answers the earlier versions, and clients that negotiate fall back.
- **Not yet:** tasks. Combined servers share one model context, so combine only servers you trust with each other's results.

## Server processes

By default every client gets a server process of its own: one per SSE or WebSocket connection, one per stateful Streamable HTTP session, and one per request in stateless mode and for 2026-07-28 requests. When the client is done, its process stops. That keeps clients apart, but each process costs memory, and a server that is slow to start is slow for every request.

These settings change that. They go in a [config file](#combine-multiple-mcp-servers-behind-one-url-config-file): on a server, on a combined server, or at the top level as a default. There are no flags for them yet.

```jsonc
{
  "mcpServers": {
    "fetch": {
      "command": "uvx",
      "args": ["mcp-server-fetch"],
      "outputTransport": "streamableHttp",
      "processSharing": "sequential", // reuse warm processes, one client at a time
      "maxProcesses": 4, // at most 4; further requests wait
      "processIdleTimeout": 300000, // an idle one is stopped after 5 minutes
    },
    "backlog": {
      "command": "backlog",
      "args": ["mcp", "start"],
      "outputTransport": "streamableHttp",
      "stateful": true,
      "processSharing": "all", // one process for every client
    },
  },
}
```

- **`"processSharing"`**: who may use a server process.
  - `"none"` (the default): every client gets its own, as described above.
  - `"sequential"`: a process serves one client at a time and is then kept for the next. A client gets a kept process only if that process was started with the same handshake (protocol version and client details), and only if it was left owing nothing: every request answered both ways. A kept process answers the next client's `initialize` with what it answered the first time. This removes the start-up cost of each request.
  - `"all"`: every client of the server shares its processes at once. The process sees one client, the gateway: it is initialized once, with no client capabilities, and each client's `initialize` is answered from that.
    - Each client still sees a server of its own: its request ids, progress, cancellations, subscriptions, log level and tasks stay its own.
    - What the server asks a client during a call (sampling, elicitation, roots) goes to the one client with a call in flight; with none or several, the server is told no client can answer.
    - A client's cancellation, and the calls of a client that leaves, are passed on to the server as cancellations. For up to 5 s after, unless the server answers first, such a call still counts as in flight: what the server asks then, while another client also has a call in flight, is refused rather than sent to either, and so is a question once its client has left.
    - Clients asking for different protocol versions in `initialize` get a process for each version while `maxProcesses` leaves room; those count toward it, and stop once idle. Without room, a client shares one of the others, one at its version if there is one, as before; when it is served at another version, the log says so.
    - A process that stops fails the requests it had, and is started again; its clients stay connected. The wait before a restart doubles from 1 s up to 30 s. After 5 restarts within a minute it gives up: the health check (`"healthCheck": "server"`) fails, and new clients get `503`. A process started for a `serverProcess` key or env counts its restarts on its own: when it gives up, only the clients of that key or env get `503`, for a minute.
    - Legacy clients and 2026-07-28 requests use separate shared processes.
  - With `jwt`, `"sequential"` and `"all"` share and reuse processes only among one user's clients, never between users: with `"all"`, each user has their own shared processes. `maxProcesses` then counts every user's processes together, as for [`serverProcess` keys](library.md#hooks).
- **`"maxProcesses"`**: the most processes the server runs at once. For `"all"`, how many shared processes (1 by default), with clients spread across them; legacy and 2026-07-28 clients each have up to this many.
  - A stateless or 2026-07-28 request past it waits up to 30 s for a process, then gets `503` with `Retry-After`.
  - A new session past it (SSE, stateful HTTP) gets `503` with `Retry-After` at once; a WebSocket is closed with code 1013 (try again later).
- **`"minProcesses"`**: processes started up front and kept running. It also shows at startup whether the server starts at all. One that stops is started again, with the same waits as above. Set on a server with `"none"` (the default), they are spares: each goes unused to one client, which then has it alone, and another is started in its place, within `maxProcesses`. That helps a server that is slow to start, as a client gets one that has started. Spares serve only clients with no key of their own (`serverProcess`). A top-level or combined entry's `minProcesses` keeps only shared processes ready: it starts no spares.
- **`"processIdleTimeout"`**: ms an idle kept process waits before it is stopped (`"sequential"`). Never below `minProcesses`.
- **`"processStartTimeout"`**: ms from a process's first request until it says anything. Past it, the request fails and the process is stopped.
- **`"maxSessions"`**: the most live sessions (SSE, WebSocket, stateful Streamable HTTP) a server's URL takes. Past it, `503` with `Retry-After`, or WebSocket close code 1013.
- **`"requestTimeout"`**: ms a client's request may take. Past it, the request is cancelled at the server and answered with error `-32001`. Any server, local or remote; `initialize` is left to `processStartTimeout`. With `"all"`, only that client's request is cancelled, and it counts as in flight for up to 5 s more, as above.

Restarting a process that fails, the 30 s wait for room past `maxProcesses`, and the 5 s a stopped process has between SIGTERM and SIGKILL are fixed: they have no setting.

A setting that can't do anything where it is set is an error: `processIdleTimeout` without `"sequential"`, `maxSessions` on stateless HTTP, any process setting on a remote server. A top-level setting is a default, so it applies to the servers it can.

With `"healthCheck": "server"`, a server whose processes are pooled is checked through a process its clients use (the shared one with `"all"`); with every process busy, it counts as answering, and the check never makes a client wait.

### Which servers can be shared

`"sequential"` and `"all"` let a server's processes serve more than one client, so whatever a process keeps between requests is shared too: an open browser page, a logged-in account, files it wrote, the "current" project or cluster. Every client also acts with the process's one set of credentials. Before you set either, check the server:

| Kind of server                | Examples                                                                                                                                 | Sharing                                                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Stateless lookups             | fetch, time, context7, aws-documentation, duckduckgo                                                                                     | Safe                                                                                                                  |
| API wrappers with one token   | GitHub or GitLab (with a personal access token), Notion, Atlassian, Slack (bot token), Supabase, Firecrawl, Brave, Exa, Tavily, Postgres | Safe if every client may act as that one identity, and share its quota                                                |
| Browser automation            | Playwright, Chrome DevTools, Puppeteer                                                                                                   | Not safe: clients share tabs, cookies and logins, and drive the same page                                             |
| Memory, notes and history     | server-memory, sequential-thinking                                                                                                       | Not safe unless every client should see the same memory                                                               |
| Shells, projects and contexts | Desktop Commander, Serena, Kubernetes, MongoDB `connect`                                                                                 | Not safe: one client changes what the others act on                                                                   |
| Servers that log in by OAuth  | GitHub or GitLab in OAuth mode                                                                                                           | Not safe: the first client to log in is who everyone acts as                                                          |
| Servers that ask the client   | filesystem with roots from the client, servers that need elicitation or sampling                                                         | Not with `"all"`: the process asks no client for roots, and a question with several clients in flight can't be routed |

`"sequential"` shares less than `"all"`: one client at a time, never two at once. It still carries state from one client to the next, so the same table applies.
