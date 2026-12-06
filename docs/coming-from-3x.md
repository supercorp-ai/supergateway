# Coming from 3.x

This page is for anyone still on Supergateway 3.x (most often 3.4.3, or an unpinned `npx -y supergateway` installed before 4.0.0 came out in September 2026). It lists what you could notice when you upgrade, the workarounds you can drop, and how to move.

Features marked "(next release)" are on `main` but not yet in a published version. Everything else names the version it arrived in.

## The short version

For a typical setup, such as `--stdio "..." --port 8000` serving SSE, or `--outputTransport streamableHttp`, clients that aren't browsers keep working with the same command line. CI checks every change with 3.4.3 as the bridge in front of the new gateway, and as the gateway behind the new bridge ([Tests](../README.md#tests)).

What you are most likely to notice:

- Node.js 20 or newer is required (4.0.0).
- With SSE or WebSocket output, every connection gets its own server process, started when the client connects (4.1.0). Clients no longer share one server.
- With SSE or WebSocket output, a server that exits no longer takes the gateway down with it (4.1.0).
- A gateway that anyone on the network can reach without a key prints a `WARNING: No API key is set` line on stderr (4.2.2). It changes nothing else.
- A stateful Streamable HTTP session now ends after 30 minutes without use, unless you set `--sessionTimeout` (4.0.0).

The rest of this page has the details.

## What changed in behaviour

### Server processes (SSE and WebSocket output)

In 3.4.3, stdio→SSE and stdio→WS started one server when the gateway started, and every client shared it. Every reply went to every connected client. A second SSE client crashed the gateway with `Already connected to a transport` on the SDK versions a fresh install got.

Now:

- The crash is fixed (4.0.0).
- Each SSE or WebSocket connection gets its own server process, and only that client sees its replies (4.1.0). When the client disconnects, its process stops. A client that reconnects gets a fresh server, so in-memory server state does not survive a reconnect.
- The server starts when a client connects, not when the gateway starts. Its startup errors and stderr show up in the log at the first connection.
- A `GET /sse` used as a readiness probe now starts and stops a server process each time. Use a [health endpoint](#workarounds-you-can-drop) instead.

If you relied on every client sharing one server, see [Server processes](../README.md#server-processes): `"processSharing": "all"` shares one process between clients again (next release).

Stdio→Streamable HTTP already ran a process per request (stateless) or per session (stateful) in 3.4.3, and still does.

### When the server exits

In 3.4.3, if the server of an SSE or WebSocket gateway exited, the gateway exited with the server's exit code, so a process supervisor (systemd, a Docker restart policy, Kubernetes) could restart both.

Now the gateway keeps running (4.1.0). The client whose server exited has its calls failed, and the next client gets a new process. If you used the gateway's exit to detect a broken server, use `--healthCheck server` (4.2.0) with a health endpoint instead: it answers `503` with the reason while the server can't start or answer. See [Docker and Kubernetes](../README.md#docker-and-kubernetes).

### Shutdown and stdin

- **Closing stdin stops a network-output gateway too** (4.0.0). In 3.4.3 only the stdio-output modes noticed; an SSE, WebSocket or Streamable HTTP gateway kept running. If your launcher spawns the gateway with a stdin pipe and closes it, the gateway now exits. Start it with stdin ignored or from `/dev/null` (`< /dev/null`) to keep the old behaviour. `docker run` without `-i` and systemd's default already do that.
- **SIGTERM, SIGINT and SIGHUP** stop every server process, then exit with code 0. On Linux and macOS each server is stopped with its whole process group: SIGTERM, then SIGKILL after 5 seconds (4.0.0). On Windows the whole process tree is ended (4.2.1). Allow more than five seconds for a graceful stop.
- **`--exitWithProcess <pid>`** stops the gateway when that process exits (4.2.0).

### Stateful Streamable HTTP

- A session that isn't used for 30 minutes is ended, and its server process stopped (4.0.0). Before, a session never expired unless `--sessionTimeout` was set, so a client that left without ending its session kept its process forever. Pass a larger `--sessionTimeout` (up to 30 days) if you need longer.
- A request with a session id the gateway doesn't hold gets `404` instead of `400` (4.0.0), as the MCP spec asks, so a client starts a new session instead of failing every call.
- `--sessionTimeout` that isn't a number is refused at startup (4.1.0).

### The `--sse` and `--streamableHttp` bridges

- Long calls are no longer cut off after 60 seconds (4.1.0).
- A client's notifications and replies go to the server; 3.4.3 sent some of them back to the client (4.0.0).
- Requests from the server to the client (sampling, roots, elicitation) are passed through (4.1.0).
- A URL with a user name or password (`https://user:pass@host/...`) is refused at startup, with a message that says to use `--header` instead (4.1.0). Node's `fetch` can't send such a URL, so it didn't work in 3.4.3 either.
- An error from the remote server reaches the client with its own code, as in 3.4.3.

### Startup output and logs

- `WARNING: No API key is set` on stderr when the gateway listens where other machines can reach it and has no key (4.2.2), and `WARNING: Neither --cors nor an API key is set` for stdio→WS (4.2.3). Both print even with `--logLevel none`, and change nothing else. `--apiKey` turns both off; `--host 127.0.0.1` turns off the first.
- A flag the gateway doesn't know is warned about (`Ignored unknown option --keepAlive (see --help)`), and the gateway starts as before (4.2.0). 3.4.3 ignored it without a word. Flags that didn't exist in 3.4.3 now take effect: a leftover `--host 127.0.0.1` in a container's command line now limits the gateway to the container's own loopback.
- The `Listening on port N` line is unchanged. With `--port 0` it now gives the port the system picked, instead of `0` (next release). With `--logFormat json`, that line also has `"event": "listening"` and the port and each server's URL as `data` (next release).
- `--logLevel debug` honours `NO_COLOR` (4.2.2).

### HTTP details

- Idle HTTP connections are kept open for 65 seconds, past the 60 seconds of common load balancers (4.1.0).
- Streamable HTTP accepts request bodies up to 4 MB, and answers one it rejects with a JSON-RPC error (4.1.0).
- A JSON-RPC batch of more than 100 messages to Streamable HTTP is refused with `400` (4.2.3), as on every server built on the MCP SDK since 1.30.1.
- An answer with no body (the `202` to a notification, the `200` to a session `DELETE`) has no `Content-Type` header (4.2.3). It was `text/plain`.
- U+2028 and U+2029 in SSE JSON are escaped, so clients that split lines on them no longer cut messages in two (4.1.0).

### Web pages (browsers only)

These apply only to requests a browser makes: clients that aren't browsers send no `Origin` and are never affected. The last two apply only without an API key.

- With `--cors` and a list of origins, a page from another origin can't open a WebSocket either (4.2.3).
- Without a key, a gateway reached on a loopback address refuses a browser's same-origin request for a name that isn't this machine's (DNS rebinding), with `403` (4.3.0; one more case is covered in the next release). A page served through a tunnel or reverse proxy on this machine, under that same name, is allowed with `--cors` and its origin. See [Behind a reverse proxy](../README.md#behind-a-reverse-proxy).
- Without `--cors` or a key, a page on another site can't open a WebSocket to the gateway on loopback (4.3.0, tightened in 4.4.0).

See [Security](../README.md#security) for what is refused and what isn't.

### Docker images

- The images run Node 24 (4.4.0). The 3.4.3 images ran Node 20. The official `@modelcontextprotocol/server-*` packages now need Node 24, so on Node 20 `npx -y` picked up their old releases.
- Each image installs the exact published package, checked by its checksum, and `supergateway --version` in it is that version.
- The tags are the same as before (`latest`, `base`, `uvx`, `deno`, and `<version>`, `<version>-uvx`, `<version>-deno`), plus Debian (glibc) variants (next release). There are no `4` or `4.4` tags: pin an exact version.

## Workarounds you can drop

| On 3.x you may have                                                                      | Now                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A patch for the crash when a second SSE client connects                                  | Fixed (4.0.0). Each connection has its own server (4.1.0)                                                                                                                                                       |
| A patch for the unhandled rejection that killed the gateway when a client disconnected   | Fixed (4.0.0)                                                                                                                                                                                                   |
| One gateway per server, started by a script, or a container or sidecar per server        | [`--config`](../README.md#several-servers-from-a-config-file): several servers on one port, each at `/<name>` (4.2.0). Or [combined](../README.md#combining-servers-on-one-url) into one MCP server (4.2.0)     |
| An auth proxy in front of the gateway                                                    | [`--apiKey`, `--apiKeyFile` or `SUPERGATEWAY_API_KEY`](../README.md#requiring-an-api-key) (4.2.0)                                                                                                               |
| A firewall rule or `-p 127.0.0.1:8000:8000` because there was no way to bind one address | `--host 127.0.0.1` (4.2.0)                                                                                                                                                                                      |
| Sleeps, scraping the log, TCP probes, or probing `/sse` or `/message` to see it's up     | `--healthEndpoint /healthz` (every network mode), and `--healthCheck server` to check that the server itself starts and answers (4.2.0). From code, `startSupergateway` resolves once it listens (next release) |
| Shell quoting in `--stdio`, or `env K=V` in front of the command                         | A [config file](../README.md#several-servers-from-a-config-file) with `command`, `args`, `env` and `cwd`, run without a shell (4.2.0)                                                                           |
| A free-port helper                                                                       | `--port 0`, and read `Listening on port N`, or with `--logFormat json` the `"event": "listening"` line, which lists each server's URL (next release). From code, `gateway.port` (next release)                  |
| Killing the server's process group yourself, or a watchdog for orphaned servers          | The gateway stops each server's whole process group or tree (4.0.0, Windows 4.2.1), and `--exitWithProcess <pid>` (4.2.0)                                                                                       |
| Parsing text logs                                                                        | `--logFormat json`: one JSON object per line (4.2.0)                                                                                                                                                            |
| A proxy that renames or hides tools                                                      | `--toolPrefix` and `--tools` (4.2.0), `--toolName` or [`toolNames`](../README.md#several-servers-from-a-config-file) (4.4.0)                                                                                    |
| A wrapper that serves a remote server over SSE or WebSocket                              | `--sse` or `--streamableHttp` with any `--outputTransport` (4.2.0). See [Remote server → SSE, WS or Streamable HTTP](../README.md#remote-server--sse-ws-or-streamable-http)                                     |
| Raised client timeouts for long calls through a bridge                                   | No 60-second cut-off any more (4.1.0)                                                                                                                                                                           |
| Importing files from `supergateway/dist/`, or a copy of the source                       | `import { startSupergateway } from 'supergateway'`, with [status](../README.md#status) and [hooks](../README.md#hooks) (next release). The `dist/` files dependents import keep working                         |
| A custom image for servers that need glibc                                               | The `debian`, `uvx-debian` and `deno-debian` images (next release)                                                                                                                                              |
| Installing Node only to run the gateway                                                  | [Standalone executables and Homebrew](../README.md#without-node-standalone-executables) (4.2.0)                                                                                                                 |

## How to upgrade

Check the Node version first: `node --version` must be 20 or newer.

**npm or npx.** Pin the version you tested:

```bash
npx -y supergateway@4.4.0 --stdio "uvx mcp-server-git" --port 8000
```

```bash
npm install supergateway@4.4.0
```

**Docker.** Replace `3.4.3` (or `latest`) with the version, on Docker Hub or GHCR:

| Image                           | Pinned tag                                     |
| ------------------------------- | ---------------------------------------------- |
| Node only                       | `supercorp/supergateway:4.4.0`                 |
| With uv/uvx                     | `supercorp/supergateway:4.4.0-uvx`             |
| With Deno                       | `supercorp/supergateway:4.4.0-deno`            |
| Debian, glibc (next release)    | `supercorp/supergateway:<version>-debian`      |
| Debian with uv (next release)   | `supercorp/supergateway:<version>-uvx-debian`  |
| Debian with Deno (next release) | `supercorp/supergateway:<version>-deno-debian` |

`ghcr.io/supercorp-ai/supergateway` has the same tags. `latest`, `uvx`, `deno` and, from the next release, `debian`, `uvx-debian` and `deno-debian` move to each new release. The Debian images are for servers that need glibc, such as Python packages with only `manylinux` wheels; see [Debian (glibc) images](../README.md#debian-glibc-images). From the next release, images are signed; see [Verifying what you downloaded](../README.md#verifying-what-you-downloaded).

**After upgrading,** check:

1. The startup log shows the settings you expect. With a config file, `--checkConfig` lists each server's path and output.
2. If the gateway can be reached from other machines, set `--apiKey` (or `--host 127.0.0.1` if it shouldn't be). The startup warning says when neither is set.
3. If you relied on SSE or WebSocket clients sharing one server, or on the gateway exiting with its server, read [Server processes](#server-processes-sse-and-websocket-output) and [When the server exits](#when-the-server-exits) above.
4. If something launches the gateway with a stdin pipe, check that it keeps the pipe open, or starts it with stdin from `/dev/null`.

The release notes of every version are on [GitHub Releases](https://github.com/supercorp-ai/supergateway/releases).
