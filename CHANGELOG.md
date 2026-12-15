# Changelog

## 4.5.0

Upgrading from 4.4.0. Command lines and config files that work on 4.4.0 keep working, and no defaults change. The same code as 4.5.0-rc.4, which passed a 15-hour soak.

- **Signing in to remote servers.** With `"oauth": {}` on a `url` entry, or `--oauth`, the gateway signs in when the server answers `401`. It keeps and refreshes the tokens. `supergateway oauth login` and `oauth logout` sign in ahead of time or remove logins. Client credentials and `private_key_jwt` work too. Needs Node 20+ (#431, #434, #435, #437, @Wlain).
- **Signing in clients.** `jwt` lets clients in with your identity provider's access tokens, beside `--apiKey` or instead of it. With `"tokenSharing": "user"`, each user signs in to the remote server on a connect page (#436, #439, @ivanlee1999, @nullStack65, @adiityaaa19, @cesar-blog, @qdrddr, @twinity1, @wandergis).
- **New flags:** `--oauth`, `--oauthClientId`, `--oauthClientSecret(File)`, `--oauthScopes`, `--oauthCallbackPort`, `--oauthLoginMethod`, `--jwtIssuer`, `--jwtAudience`.
- **A library API.** `import { startSupergateway } from 'supergateway'`, with `close()`, `status()` and hooks. Deep imports of `supergateway/dist/...` keep working (#411, #414, #415).
- **Sharing server processes.** `"processSharing": "sequential"` or `"all"` in a config file, with `maxProcesses`, `minProcesses` and `processIdleTimeout`. With `jwt`, each user's processes stay that user's. The default is still one process per client (#415, #464, #468; @p0larb3ar).
- **Images and chart.** Debian (glibc) variants `debian`, `uvx-debian` and `deno-debian`. Signed images with an SBOM and provenance. A Helm chart at `oci://ghcr.io/supercorp-ai/charts/supergateway`. The images set `SUPERGATEWAY_OAUTH_DIR`: to keep sign-ins, mount a volume on `/var/lib/supergateway` (#417, #418, #419, #422; asked for by @tannisroot).
- **Smaller changes.**
  - `--port 0` logs the port it bound, and JSON logs have a `listening` event (#410, #421).
  - A port the gateway can't listen on is refused at startup (#407 by @iyuzhang; #409).
  - Windows `.cmd` and `.bat` server arguments stay quoted (#424).
  - `close()` waits for the processes it ended (#426).

**What clients can notice**

- **Browsers.** Without a key, more pages are refused:
  - A page that sends `Origin: null` to a loopback gateway under another name is refused, as a same-origin page there already was (#408; reported by @Jaketdaniels).
  - A browser on this machine using the gateway at its own LAN address gets the checks it gets at loopback (#461; reported by @sableproof, @NarenAdithya14).
  - `--cors` with the page's origin allows it.
- **Config files.** An `oauth` block was ignored with a warning before. On a remote server's entry it now signs in. A block of only unknown fields is still left alone.
- **One stderr line** when a remote server answers `401` to a gateway that sends no `Authorization` header. It names the fix.
- **`supergateway oauth ...`** as the first argument runs the login commands.

## 4.5.0-rc.4

Upgrading from rc.3. Some names new in the 4.5.0 release candidates are removed. Command lines and config files that work on 4.4.0 are unaffected. No defaults change.

- **Removed since rc.3.** `--oauthResource` (a config file's `"resource": false` stays). `--oauthDir`: the `oauthDir` key and `SUPERGATEWAY_OAUTH_DIR` stay, and `oauth logout --prune` needs the file's `oauthDir`. Removed flags are ignored with a warning. `oauth logout --principal`: use `--user <issuer> <subject>`. `loginMethod` `auto` and `hosted`: unset is the default; `"tokenSharing": "user"` takes no `loginMethod`. The process keys `processMaxMemory`, `processRestart`, `processMaxRequests`, `processMaxAge`, `maxQueuedRequests`, `queueTimeout` and `processStopTimeout`, now refused as unknown keys. The chart's `tokenStorage.*` is `persistence.*`, with `storageClass` for `storageClassName`. The library root exports only `startSupergateway` and `configOf`: the bridges stay at `supergateway/dist/gateways/*ToStdio.js` and `Logger` is `{ info, error }` (#465, #467, #468).
- **Fixed process behaviour.** A kept process restarts on failure with backoff. A request past `maxProcesses` waits up to 30 s, then gets `503` with `Retry-After`. A stop waits 5 s before killing the process (#468).
- **Process sharing per user and per version.** With `jwt`, `sequential` and `all` keep each user's processes to that user. In `all`, each client gets the protocol version it asked for, on a process of its own while `maxProcesses` has room; otherwise it shares one, preferring one that speaks its version. For up to 5 s after a client cancels or leaves, a server's question is not sent to another client. A server whose client left during initialize goes only to a client of the same user (#464, #468).
- **Inbound `jwt` and the connect page.** At an https `baseUrl` the connect page's cookies get `__Host-` names, so a sign-in under way must be started again. ID tokens are checked with a configured `jwt.jwksUrl`. A refusal that fails to send no longer ends the process. `principalClaim` must be printable ASCII without spaces or dots. `--printConfig` with `jwt` runs the startup check and exits 1 on a problem (#463, #467).
- **Signing in to remote servers.** In a config file, a client secret or private key needs `issuer` or `tokenUrl`. A command-line secret goes only to the authorization server this user signed in to before; `oauth logout` also removes the resource's logins at other issuers. Sign-in lines hide the URL's query, and text from the authorization server is printed without control characters (#466, #467).
- **Browser checks** without a key or `jwt` also cover a browser on this machine reaching the gateway at one of its own other addresses, such as its LAN address. A proxy or tunnel on this machine is served as before (#461).
- **The `401` hint** names `--oauth` first, then a config file's `"oauth"` (#465).
- Release CI, docs and tests (#462, #469, #470).

## 4.5.0-rc.3

Upgrading from rc.2. Existing CLI defaults stay the same.

- **Shared config files.** An `oauth` value containing only unfamiliar client fields no longer starts a login when an optional tool requires a token. Public calls can continue. An empty object, `true` or gateway settings still enable sign-in. A fixed Authorization header or `oauth2Bearer` keeps the server's original response on a denial. Unrecognized credential shapes stay hidden in `--printConfig` (#452, #453).
- **Wrappers and pipes.** Option names after `--` stay positional. Piped `--printConfig` and `--checkConfig` reports finish writing before the CLI exits (#452, #453).

## 4.5.0-rc.2

Upgrading from 4.5.0-rc.1: signing in to remote servers with OAuth, and requiring a sign-in from clients. Nothing changes unless a config file has `oauth` or `jwt`, or a new flag is given, except one stderr line when a remote server answers `401`. No defaults change.

- **Signing in to remote servers.** `"oauth": {}` on a `url` entry of a config file has the gateway sign in when the server answers `401`, keep the tokens and refresh them. A browser opens where it can; waiting clients are told where to sign in. `status()` and the `onLogin` hook report each login; a health check never starts one. Needs Node 20+ (#431, #432, #434, #435, @Wlain).
- **`supergateway oauth login` and `oauth logout`** sign in ahead of time (`--oauthLoginMethod`) or revoke and remove saved logins. `oauth logout --prune` removes logins a file no longer names. The OAuth subcommands require `oauth` as the first argument. Existing gateway invocations continue through the usual parser (#437, #441).
- **Client registration.** Supergateway uses your `clientId` if you provide one. Otherwise, when the server supports it, it uses the [versioned client metadata document](https://supercorp-ai.github.io/supergateway/oauth/v1/client.json). If neither applies, supergateway uses dynamic registration and reuses the saved registration. The document URL is a permanent OAuth client ID. The GitHub organization, repository name and Pages domain must stay in place (#437, #438).
- **Client credentials and `private_key_jwt`**, for a gateway signing in as its own account (#437).
- **`jwt`** lets clients in with access tokens from your identity provider, beside or instead of `apiKey`, checked against the issuer's keys, audience, lifetime and scopes. Long-lived connections recheck the token's expiry before closing, with the configured clock tolerance applied (#436, #437, @ivanlee1999, @nullStack65).
- **Each user's own account.** With `jwt` and `"tokenSharing": "user"`, each user signs in to the remote server on the gateway's connect page, and their grant serves only their requests. The page handles normalized base URL paths, accepts a single audience as a string or a one-element array and tells users when another tab has already finished signing in (#439, #442, @adiityaaa19, @cesar-blog, @qdrddr, @twinity1, @wandergis).
- **Command-line flags:** `--oauth`, `--oauthClientId`, `--oauthClientSecret(File)`, `--oauthScopes`, `--oauthCallbackPort`, `--oauthResource` (removed in rc.4), `--oauthLoginMethod`, `--oauthDir` (removed in rc.4), `--jwtIssuer`, `--jwtAudience`; the new `"loginMethod": "print"` opens no browser. The client secret can come from `SUPERGATEWAY_OAUTH_CLIENT_SECRET(_FILE)`.
- **Token storage.** The store lives in `oauthDir`, `SUPERGATEWAY_OAUTH_DIR` or the user's configuration directory, in that order. Gateways sharing the store honour the lock holder's lease. Shutdown can finish releasing a lock even if release was already in progress, and a waiting refresh can use a token another process just saved (#437, #438, #446).
- **Refresh isolation.** Gateways in the same process handle concurrent token requests independently when they use separate OAuth stores (#449).
- **Docker and Helm.** The images set `SUPERGATEWAY_OAUTH_DIR=/var/lib/supergateway/oauth`, read only for OAuth: mount a volume on `/var/lib/supergateway` to keep sign-ins. The chart's `tokenStorage` (renamed `persistence` in rc.4; off by default) mounts a claim it makes, yours, or another writable volume.
- **The `401` warning.** A remote server answering `401` to a gateway that sends no `Authorization` header gets one stderr line per URL, naming the fix: `"oauth": {}` in a config file, or `--oauth2Bearer`.
- **Command-line diagnostics.** A rejected command line writes the complete error and help to piped stderr before exiting. Hosted sign-in errors name the `--oauth` flag when the setting came from the command line (#440, #446).
- **Library and WebSocket shutdown.** `close()` releases stdin when a combined stdio gateway was its last reader. A shared WebSocket gateway shuts down on `SIGTERM` with clients still connected, using the existing process-exit close code (#446).
- **From rc.1**, unchanged: the library API, port checks, `--port 0` and `Origin: null` (#407, #409, #410, #408).

## 4.5.0-rc.1

Upgrading from 4.4.0. A library API, shared and pooled server processes, Debian images, signed images and a Helm chart. Command lines and config files that work on 4.4.0 work the same, except a port the gateway can't listen on, and a browser request with `Origin: null` to a loopback gateway under a name that isn't this machine's. No defaults change.

- **A library API.** `import { startSupergateway } from 'supergateway'` takes the CLI's flags or a config file and returns the gateway, with `close()`, `status()` (state, port, and each server's connections, health and processes), hooks to see or refuse requests and messages, and `serverProcess` to give each client's process its own env (#411, #414, #415). Deep imports of `supergateway/dist/...` keep working.
- **Sharing and pooling server processes.** In a config file, `"processSharing": "sequential"` reuses warm processes one client at a time, and `"all"` shares them between clients, with `maxProcesses`, `minProcesses`, `processIdleTimeout`, `maxQueuedRequests` and `queueTimeout` (the last two removed in rc.4). The default stays a process per client (#415).
- **`--port 0`** logs the port the gateway bound instead of `0`, and with `--logFormat json` the listening line has `"event": "listening"`, the port and each server's URL (#410, #421).
- **Ports out of range.** A `--port` or config-file port the gateway can't listen on is refused at startup with a message, instead of crashing when it listens. Bridges, which don't listen, are unchanged (#407 by @iyuzhang; #409).
- **`Origin: null`.** Without a key, a gateway reached on a loopback address now applies its rebinding check to a same-origin request whose browser sends `Origin: null`, as it already did for other origins. `--cors` with the page's origin, `null` or `*` still allows it (#408; reported by @Jaketdaniels).
- **Windows launcher scripts.** cross-spawn 7.1.2: arguments given to a `.cmd` or `.bat` server command in a config file can no longer break out of their quotes (#424).
- **`close()`** returns after the processes it ended have reported their exit, up to two seconds (#426).
- **Docker images.** Debian (glibc) variants `debian`, `uvx-debian` and `deno-debian`, for servers that need glibc (#417; asked for by @tannisroot). Images are signed with cosign and carry an SBOM and full provenance (#418, #419).
- **A Helm chart** at `oci://ghcr.io/supercorp-ai/charts/supergateway`, set up by a config file in its values, and signed (#422).
- **Docs.** Coming from 3.x, and recipes for Docker Compose, systemd, a Windows service, Render's free plan and mise (#420, #423).

## 4.4.0

Upgrading from 4.3.1. Tools can be renamed one by one; two narrower defaults for web pages and config files; Docker images on Node 24. Nothing changes for clients unless they use a renamed tool, a page on a public address, or a config file with a remote server. No defaults change otherwise.

- **Rename individual tools.** `--toolName own=new` on the command line, or `"toolNames": { "own": "new" }` in a config file (on an entry, a combined server, or at the top level). Clients see and call a renamed tool by exactly its new name; `toolPrefix` applies to the other tools only, and the old name is refused like an unknown tool. `tools` keeps the server's own names. A tool whose name is another's new name is left out, logged once. An invalid new name, or two tools given the same one, stops startup (and `--checkConfig`). Prompts and resources are not renamed (#389 by @majokr; #400; @mangeshraut712).
- **WebSocket page check.** Without a key, a page served from an IP address no longer counts as this machine just because its origin is an address. Pages on loopback, a private network, `100.64.0.0/10`, link-local, unique local, or one of this machine's own addresses still connect without `--cors`, as do `localhost`, `*.localhost` and browser extensions. A page on any other address gets `403`, with the `--cors` that allows it in the log (#399; reported by @hugosmoreira).
- **Inherited credentials in a config file.** In a file that also has a remote server, a top-level `oauth2Bearer` or credential-named header (`Authorization`, `*-Token`, `*-Key`, ...) belongs to that remote server: a local or combined entry that only inherits it no longer puts it on its responses. An entry's own credentials, other headers, and files without a remote server are unchanged (#399; reported by @Priestess-OriginiumProject).
- **Docker images on Node 24** (`node:24-alpine3.23`), with npm 10.9.11. Official `@modelcontextprotocol/server-*` packages now need Node 24, so on Node 20 images `npx -y` picked up their old releases (#394 by @tannisroot; #398 by @mangeshraut712).

## 4.4.0-rc.1

Upgrading from 4.3.1. Tools can be renamed one by one; two narrower defaults for web pages and config files; Docker images on Node 24. Nothing changes for clients unless they use a renamed tool, a page on a public address, or a config file with a remote server. No defaults change otherwise.

- **Rename individual tools.** `--toolName own=new` on the command line, or `"toolNames": { "own": "new" }` in a config file (on an entry, a combined server, or at the top level). Clients see and call a renamed tool by exactly its new name; `toolPrefix` applies to the other tools only, and the old name is refused like an unknown tool. `tools` keeps the server's own names. A tool whose name is another's new name is left out, logged once. An invalid new name, or two tools given the same one, stops startup (and `--checkConfig`). Prompts and resources are not renamed (#389 by @majokr; #400; @mangeshraut712).
- **WebSocket page check.** Without a key, a page served from an IP address no longer counts as this machine just because its origin is an address. Pages on loopback, a private network, `100.64.0.0/10`, link-local, unique local, or one of this machine's own addresses still connect without `--cors`, as do `localhost`, `*.localhost` and browser extensions. A page on any other address gets `403`, with the `--cors` that allows it in the log (#399; reported by @hugosmoreira).
- **Inherited credentials in a config file.** In a file that also has a remote server, a top-level `oauth2Bearer` or credential-named header (`Authorization`, `*-Token`, `*-Key`, ...) belongs to that remote server: a local or combined entry that only inherits it no longer puts it on its responses. An entry's own credentials, other headers, and files without a remote server are unchanged (#399; reported by @Priestess-OriginiumProject).
- **Docker images on Node 24** (`node:24-alpine3.23`), with npm 10.9.11. Official `@modelcontextprotocol/server-*` packages now need Node 24, so on Node 20 images `npx -y` picked up their old releases (#394 by @tannisroot; #398 by @mangeshraut712).

## 4.3.1

Upgrading from 4.3.0. Dependency updates; nothing changes for clients. No new options, and no defaults change.

- **Docker images.** npm in the images moves from 10.8.2 to 10.9.11, which bundles a fixed `tar` for `npx -y <server>` to unpack packages with. The images stay on Node 20 (reported by @allthatjazzleo).
- **zod 4.** Supergateway and the MCP SDK it uses now run on zod 4.6.7 instead of zod 3 (reported by @nfortea).
- **SECURITY.md** states that without `--apiKey` the gateway is open to anyone who can reach its port, by design, and when to set a key or `--host 127.0.0.1`.

## 4.3.1-rc.1

Upgrading from 4.3.0. Dependency updates; nothing changes for clients. No new options, and no defaults change.

- **Docker images.** npm in the images moves from 10.8.2 to 10.9.11, which bundles a fixed `tar` for `npx -y <server>` to unpack packages with. The images stay on Node 20 (reported by @allthatjazzleo).
- **zod 4.** Supergateway and the MCP SDK it uses now run on zod 4.6.7 instead of zod 3 (reported by @nfortea).
- **SECURITY.md** states that without `--apiKey` the gateway is open to anyone who can reach its port, by design, and when to set a key or `--host 127.0.0.1`.

## 4.3.0

Upgrading from 4.2.4. Two refusals for web pages, without an API key; nothing changes for clients that aren't browsers, nor for connections from other machines. No new options.

- **DNS rebinding.** Without a key, a browser's same-origin request that reaches this machine on a loopback address for a name that isn't this machine's (`localhost`, `*.localhost` and addresses are) gets `403` (`Forbidden: host not allowed`), logged once per name. A page served on such a name through a tunnel or proxy on this machine, using the gateway on that same name, is allowed with `--cors` and its origin, or `--baseUrl` for SSE (#387; reported by @freyesperales, @GGGCI).
- **WebSocket without `--cors`.** Without a key, a web page on another site can no longer open a WebSocket to this machine's loopback address (`403`, logged with the `--cors` that allows it). Clients that send no origin, pages on this machine (`localhost`, `*.localhost`, an address), browser extensions and connections from other machines connect as before (#378 by @Teycir; #387; reported by @HexMystic, @amanverma-wsu, @swarnpriya, @gaopeng32, @basavesh).

## 4.3.0-rc.1

Upgrading from 4.2.4. Two refusals for web pages, without an API key; nothing changes for clients that aren't browsers, nor for connections from other machines. No new options.

- **DNS rebinding.** Without a key, a browser's same-origin request that reaches this machine on a loopback address for a name that isn't this machine's (`localhost`, `*.localhost` and addresses are) gets `403` (`Forbidden: host not allowed`), logged once per name. A page served on such a name through a tunnel or proxy on this machine, using the gateway on that same name, is allowed with `--cors` and its origin, or `--baseUrl` for SSE (#387; reported by @freyesperales, @GGGCI).
- **WebSocket without `--cors`.** Without a key, a web page on another site can no longer open a WebSocket to this machine's loopback address (`403`, logged with the `--cors` that allows it). Clients that send no origin, pages on this machine (`localhost`, `*.localhost`, an address), browser extensions and connections from other machines connect as before (#378 by @Teycir; #387; reported by @HexMystic, @amanverma-wsu, @swarnpriya, @gaopeng32, @basavesh).

## 4.2.4

Upgrading from 4.2.3. A fix for Node 18; nothing else changes.

- **Streamable HTTP on Node 18 again.** With 4.2.3, a fresh install picks up a dependency that needs Node 20, so on Node 18 every Streamable HTTP request, stateless or stateful, failed with `400 Parse error` (`crypto is not defined`). SSE and WebSocket output, Node 20 and later, the Docker images and the executables were not affected. Supergateway still requires Node 20; on Node 18 it works again as 4.2.2 did.
- **Noted late for 4.2.3:** an answer with no body (the `202` to a notification, the `200` to a session `DELETE`) has had no `Content-Type` header since 4.2.3. It was `text/plain` before.

## 4.2.3

Upgrading from 4.2.2. Security fixes and dependency updates; upgrading is recommended. No new options, and no defaults change.

- **SSE sessions.** A `sessionId` that isn't a session this gateway created is always an unknown session (`503`), whatever its value (#378 by @Teycir; reported by @orshih6).
- **`--cors` applies to WebSocket.** With origins listed, a web page from another origin can no longer open a WebSocket (`403`, logged). Clients that aren't browsers send no origin and are unaffected; bare `--cors` and a gateway without `--cors` accept what they always have (#378 by @Teycir; reported by @Pst-itsl1, @thaisingle, @iamarica, @amanverma-wsu, @swarnpriya, @gaopeng32, @basavesh, @HexMystic, @Liam-G).
- **A warning when any web page can use a WebSocket server.** A stdio→WS gateway with neither `--cors` nor an API key prints one `WARNING: Neither --cors nor an API key is set` line on stderr at startup, even with `--logLevel none`, and logs each web page origin that connects. It changes nothing else.
- **Remote servers that redirect.** A redirect is still followed. `--header` and `--oauth2Bearer` go with it on the same origin, or from `http` to `https` on the same host; to any other origin it is followed without them, and logged once (reported by @amanverma-wsu, @swarnpriya, @gaopeng32, @basavesh, @oralabteam).
- **Several servers in one.** A server's capabilities are merged as plain data, whatever keys they contain (reported by @falhenaki).
- **README: a Security section** on `--host`, `--apiKey` and `--cors`, and a safer WebSocket example (reported by @freyesperales, @GGGCI).
- **Dependencies.** MCP SDK 1.32.2, `@modelcontextprotocol/server` and `client` 2.4.0, `node` 2.1.2, and fixed transitive packages (reported by @nfortea). With SDK 1.32.2 a JSON-RPC batch (protocol 2025-03-26) of more than 100 messages to Streamable HTTP output is refused with `400`, as on every server built on the SDK since 1.30.1; up to 100 are answered as before.

## 4.2.3-rc.1

Upgrading from 4.2.2. Security fixes and dependency updates; upgrading is recommended. No new options, and no defaults change.

- **SSE sessions.** A `sessionId` that isn't a session this gateway created is always an unknown session (`503`), whatever its value (#378 by @Teycir; reported by @orshih6).
- **`--cors` applies to WebSocket.** With origins listed, a web page from another origin can no longer open a WebSocket (`403`, logged). Clients that aren't browsers send no origin and are unaffected; bare `--cors` and a gateway without `--cors` accept what they always have (#378 by @Teycir; reported by @Pst-itsl1, @thaisingle, @iamarica, @amanverma-wsu, @swarnpriya, @gaopeng32, @basavesh, @HexMystic, @Liam-G).
- **A warning when any web page can use a WebSocket server.** A stdio→WS gateway with neither `--cors` nor an API key prints one `WARNING: Neither --cors nor an API key is set` line on stderr at startup, even with `--logLevel none`, and logs each web page origin that connects. It changes nothing else.
- **Remote servers that redirect.** A redirect is still followed. `--header` and `--oauth2Bearer` go with it on the same origin, or from `http` to `https` on the same host; to any other origin it is followed without them, and logged once (reported by @amanverma-wsu, @swarnpriya, @gaopeng32, @basavesh, @oralabteam).
- **Several servers in one.** A server's capabilities are merged as plain data, whatever keys they contain (reported by @falhenaki).
- **README: a Security section** on `--host`, `--apiKey` and `--cors`, and a safer WebSocket example (reported by @freyesperales, @GGGCI).
- **Dependencies.** MCP SDK 1.32.2, `@modelcontextprotocol/server` and `client` 2.4.0, `node` 2.1.2, and fixed transitive packages (reported by @nfortea). With SDK 1.32.2 a JSON-RPC batch (protocol 2025-03-26) of more than 100 messages to Streamable HTTP output is refused with `400`, as on every server built on the SDK since 1.30.1; up to 100 are answered as before.

## 4.2.2

Upgrading from 4.2.1. No new options, and nothing changes for clients.

- **A warning when anyone on the network can use the gateway.** A gateway serving MCP without an API key on an address other machines can reach (no `--host`, `0.0.0.0`, `::` or a network address) prints one `WARNING: No API key is set` line on stderr after its startup listing, even with `--logLevel none`. With several servers in a `--config` file, it names the ones without a key. `--apiKey`, `SUPERGATEWAY_API_KEY` or `--host 127.0.0.1` turn it off. It changes nothing else (#360 by @shivasymbl, #370 by @wunsir, #371).
- **Debug logs honour `NO_COLOR`.** With `--logLevel debug` in a terminal, `NO_COLOR`, `FORCE_COLOR=0` and `TERM=dumb` now turn colour off (#368).
- Two cleanup steps that had no effect were removed (#363).

## 4.2.2-rc.1

Upgrading from 4.2.1. No new options, and nothing changes for clients.

- **A warning when anyone on the network can use the gateway.** A gateway serving MCP without an API key on an address other machines can reach (no `--host`, `0.0.0.0`, `::` or a network address) prints one `WARNING: No API key is set` line on stderr after its startup listing, even with `--logLevel none`. With several servers in a `--config` file, it names the ones without a key. `--apiKey`, `SUPERGATEWAY_API_KEY` or `--host 127.0.0.1` turn it off. It changes nothing else (#360 by @shivasymbl, #370 by @wunsir, #371).
- **Debug logs honour `NO_COLOR`.** With `--logLevel debug` in a terminal, `NO_COLOR`, `FORCE_COLOR=0` and `TERM=dumb` now turn colour off (#368).
- Two cleanup steps that had no effect were removed (#363).

## 4.2.1

Upgrading from 4.2.0. Mostly Windows fixes, and two config-file fixes on every platform. No new options.

### Fixes

- **Windows: a stopped server no longer keeps running.** Every `--stdio` server on Windows runs under `cmd.exe`, and stopping a session, a client or the gateway ended only the shell, leaving the server behind: one per session or connection since 4.1.0. Now the server's whole process tree is ended, and a stop that fails on a busy machine is retried while the server still runs (#335, by @joshmouch; #351).
- **Windows: `"command": "npx"` in a config file starts.** A command that is a script, as `npx` is (`npx.cmd`), now runs through `cmd.exe`, the way other MCP clients run it, and each argument still reaches the server exactly as written.
- **`"cors": false` on a server is honoured.** With `cors` set at the top level of a config file, a server set to `false` still answered browsers from any origin, and `--printConfig` left the setting out (#345, by @wunsir).
- **An empty `"apiKey"` list is refused.** In a config file, `"apiKey": []` on a server replaced a top-level key and served that server to anyone. A file with one now stops at startup and at `--checkConfig`, naming the line, as an empty `--apiKey`, key file or `SUPERGATEWAY_API_KEY` already did. To leave one server without a key, set `apiKey` on the servers that need one instead of at the top level (#347).

### Other

- On Windows, each server stop logs the processes it ended, and an error if one was outside that server's tree.
- The whole test suite, the standalone executable's tests, the cross-client battery and a 25-hour soak now run on Windows too.

## 4.2.1-rc.3

- **Windows: a server is no longer left running when stopping it fails once.** On a busy machine, the taskkill that ends a server's process tree could run past its 5-second limit and be cut off. The gateway then gave up on that server, which kept running until the gateway exited. A failed attempt is now retried while the server is still running, up to three times, each allowed 15 seconds; if all three fail, the gateway logs that the server may still be running (#351).
- Soak: the continuation round trip's time budget scales with the machine like every other request's, and a timeout names the call (#350).

## 4.2.1-rc.2

Two config-file fixes, on every platform, and a Windows diagnostic.

- **`"cors": false` on a server is honoured.** With `cors` set at the top level, a server set to `false` still answered browsers from any origin, and `--printConfig` left the setting out (#345, by @wunsir).
- **An empty `"apiKey"` list is refused.** On a server, `"apiKey": []` replaced a top-level key and served that server to anyone; every other empty key source was already refused. A file with one now stops at startup and `--checkConfig`, naming the line. To leave one server without a key, set `apiKey` on the servers that need one instead of at the top level (#347).
- Windows: when a server is stopped, the gateway logs each process taskkill reports ending, and logs an error if one of them is outside that server's process tree. This is to diagnose a rare soak incident in which a server ended mid-request.
- Tests and the soak: every gateway's whole log is kept with the soak's results; the first failure stops a CI run; a stalled Windows process-table read is retried; several timing-sensitive tests wait longer on a busy runner.

## 4.2.1-rc.1

Windows fixes. Nothing changes on Linux or macOS.

- **Windows: a stopped server no longer keeps running.** Every `--stdio` server on Windows runs under `cmd.exe`, and stopping a session, a client or the gateway ended only the shell, leaving the server behind: one per session or connection since 4.1.0. Now the server's whole process tree is ended (#335, by @joshmouch).
- **Windows: `"command": "npx"` in a config file starts.** A command that is a script, as `npx` is (`npx.cmd`), now runs through `cmd.exe`, the way other MCP clients run it, and each argument still reaches the server exactly as written. Before, `npx` was not found, and `npx.cmd` was refused by Node.
- Tests: the whole suite, the standalone executable's tests, the cross-client battery and every part of the soak now run on Windows too. A new test ends every kind of session on every output in every way, and requires that no server is left running.

## 4.2.0

Upgrading from 4.1.0. No breaking changes: everything new is behind a new flag or a config file, and a 4.1.0 command line runs as it did.

### New

- **Several servers from one config file.** `--config servers.json` reads the `mcpServers` file Claude Desktop and other clients use, and serves each server at `/<name>` on one port. Any option can be set per server or as a default. `--checkConfig` validates a file, and `--printConfig` prints the resolved one.
- **Servers combined on one URL.** An entry with its own `mcpServers` is served as one MCP server: tools, prompts and resources of all of them, with requests from the servers to the client (sampling, roots, elicitation) passed through. A combined entry can also be the one stdio server a desktop client launches.
- **Remote servers over any transport.** `--sse` and `--streamableHttp` servers (and `url` entries) can be served over SSE, WebSocket or Streamable HTTP, not only bridged to stdio. One remote entry may stay on stdio beside servers on the port.
- **`--toolPrefix` and `--tools`**: put a prefix before a server's tool names, and expose only the tools listed.
- **`--healthCheck server`**: the health endpoints start the MCP server, initialize and ping it, and answer 503 with the reason when it does not respond.
- **`--apiKey`, `--apiKeyFile`, `SUPERGATEWAY_API_KEY`**: require clients to present a key, as `Authorization: Bearer` or `X-API-Key`.
- **`--host`**: the address to listen on.
- **`--logFormat json`**: one JSON object per log line.
- **`--exitWithProcess <pid>`**: shut down, stopping the server, when the launcher exits.
- **Standalone executables and a Homebrew formula**: Supergateway with Node built in, for macOS, Linux (glibc and musl) and Windows.
- **MCP 2026-07-28** is now also served for a remote Streamable HTTP server and for combined servers, when they speak it; otherwise clients fall back as before.
- Unknown options and stray arguments are warned about at startup.
- `--printConfig` replaces every `env` value and the whole query of every URL, so a printed config carries no secrets. Command lines (`args`, `stdio`) are printed as written.

### Fixes

- A client that reconnects to an SSE or WebSocket gateway without initializing again (as the TypeScript SDK's SSE client does after a dropped stream) no longer has its calls refused by servers that enforce the handshake. A 4.1.0 regression.
- A client that retries after a slow server's start timed out now gets the server already starting, instead of starting a new one each time and timing out forever. A 4.1.0 regression.
- The `--sse` and `--streamableHttp` bridges stop reading the remote server while their client is not reading, instead of holding its output in memory.
- The bridges pass an upstream application error through with its own code, as before 4.0.0.
- `--stdio=cmd` and `--streamable-http url` start the gateway instead of "stdio→undefined not supported".
- A call's progress on a stateful session rides that call's own response stream when several calls are in flight.
- A stateful session whose server fails at startup no longer logs a counting error.
- A `--header` given as one word with no colon is no longer written to the log.
- On macOS, stopping a server no longer logs `Failed to signal child ... kill EPERM` with a stack trace when the server has exited but is not reaped yet.

## 4.2.0-rc.2

Nothing a client or a server can see changes from rc.1.

- The source is reorganised: the largest modules are split into focused ones, and what a combined session keeps track of (its servers, their requests of the client, the client's requests in flight) is in classes of their own. The moves are text-for-text; the rewrites were each checked against the code they replaced with 30,000 random sessions, and against 4.1.0 side by side.
- Tests: about 40 statements that no test would have missed are now pinned, found by changing every statement of the source one at a time. Tests that could fail on a slow or busy machine now wait for what they check.

## 4.2.0-rc.1

- `--printConfig` replaces every `env` value and the whole query of every URL, not only the values with a sensitive name. Command lines (`args`, `stdio`) are still printed as written.

## 4.2.0-rc.0

No breaking changes. Everything new is behind a new flag or a config file: a 4.1.0 command line runs as it did.

### New

- **Several servers from one config file.** `--config servers.json` reads the `mcpServers` file Claude Desktop and other clients use, and serves each server at `/<name>` on one port. Any option can be set per server or as a default. `--checkConfig` validates a file, and `--printConfig` prints the resolved one.
- **Servers combined on one URL.** An entry with its own `mcpServers` is served as one MCP server: tools, prompts and resources of all of them, with requests from the servers to the client (sampling, roots, elicitation) passed through. A combined entry can also be the one stdio server a desktop client launches.
- **Remote servers over any transport.** `--sse` and `--streamableHttp` servers (and `url` entries) can be served over SSE, WebSocket or Streamable HTTP, not only bridged to stdio. One remote entry may stay on stdio beside servers on the port.
- **`--toolPrefix` and `--tools`**: put a prefix before a server's tool names, and expose only the tools listed.
- **`--healthCheck server`**: the health endpoints start the MCP server, initialize and ping it, and answer 503 with the reason when it does not respond.
- **`--apiKey`, `--apiKeyFile`, `SUPERGATEWAY_API_KEY`**: require clients to present a key, as `Authorization: Bearer` or `X-API-Key`.
- **`--host`**: the address to listen on.
- **`--logFormat json`**: one JSON object per log line.
- **`--exitWithProcess <pid>`**: shut down, stopping the server, when the launcher exits.
- **Standalone executables and a Homebrew formula**: Supergateway with Node built in, for macOS, Linux (glibc and musl) and Windows.
- **MCP 2026-07-28** is now also served for a remote Streamable HTTP server and for combined servers, when they speak it; otherwise clients fall back as before.
- Unknown options and stray arguments are warned about at startup.

### Fixes

- A client that reconnects to an SSE or WebSocket gateway without initializing again (as the TypeScript SDK's SSE client does after a dropped stream) no longer has its calls refused by servers that enforce the handshake. A 4.1.0 regression.
- A client that retries after a slow server's start timed out now gets the server already starting, instead of starting a new one each time and timing out forever. A 4.1.0 regression.
- The `--sse` and `--streamableHttp` bridges stop reading the remote server while their client is not reading, instead of holding its output in memory.
- The bridges pass an upstream application error through with its own code, as before 4.0.0.
- `--stdio=cmd` and `--streamable-http url` start the gateway instead of "stdio→undefined not supported".
- A call's progress on a stateful session rides that call's own response stream when several calls are in flight.
- A stateful session whose server fails at startup no longer logs a counting error.
- A `--header` given as one word with no colon is no longer written to the log.
- On macOS, stopping a server no longer logs `Failed to signal child ... kill EPERM` with a stack trace when the server has exited but is not reaped yet.

## 4.1.0

No breaking changes to flags or protocol, and no new flags. Upgrading from 4.0.0:

### Behaviour change

- Each SSE and WebSocket connection now gets its own server process, as stateful Streamable HTTP sessions already did. Clients no longer share server state or see each other's replies, notifications or requests. A client that reconnects gets a fresh server, so in-memory server state does not survive a reconnect, and the gateway runs one server per live connection. Deployments that relied on every client sharing one server should review this before upgrading.

### Improvements and fixes

- Relay server-initiated requests (sampling, roots, elicitation), notifications, cancellation and string request ids through WebSocket and the `--sse` and `--streamableHttp` bridges, and stop cutting bridged calls off after 60 seconds.
- Stop reading a server's output while its client is not reading, instead of holding it all in memory. One slow client can no longer exhaust the gateway's memory and take every other client down with it.
- A malformed or oversized POST to an SSE session is answered with an error and no longer ends that session.
- Escape U+2028 and U+2029 in SSE JSON, so clients that split on Unicode line separators no longer cut a message in two.
- With `--sessionTimeout`, ping idle stateful event streams, so a session whose client vanished behind a proxy that keeps the stream open is still ended.
- Fail an SSE client's in-flight calls as soon as its server process exits, instead of leaving them to time out.
- Close a cancelled call's stream in stateful Streamable HTTP, instead of holding a connection open until the session ends.
- Keep idle HTTP connections for 65 seconds, longer than common load balancers keep theirs, to avoid intermittent connection resets and 502s.
- End the upstream session when a `--streamableHttp` bridge exits, and reconnect a bridge after its upstream restarts.
- Report an SSE upstream that never sends its endpoint event, instead of hanging.
- Stateless Streamable HTTP: accept JSON-RPC batches, start each server with the client's protocol version, and deliver `notifications/initialized` once.
- Accept request bodies up to 4 MB in the Streamable HTTP modes, as SSE already did, and answer a rejected body with a JSON-RPC error instead of an HTML page.
- Apply `--header` to every HTTP response, accept a `--sessionTimeout` of up to 30 days, and refuse a non-numeric one.
- Route path flags given without a leading slash, and handle a `--baseUrl` that ends in a slash.
- Refuse credentials in an upstream URL, with guidance to send them with `--header` instead, and never print them.
- Read large server output and large upstream events in linear time.

## 4.1.0-rc.0

### Improvements and fixes

- Give each WebSocket connection its own server process, as SSE connections now have: clients no longer receive each other's notifications or requests.
- Relay server-initiated requests (sampling, roots, elicitation), notifications, cancellation and string request ids through WebSocket and the `--sse` and `--streamableHttp` bridges, and stop cutting bridged calls off after 60 seconds.
- Stop reading a server's output while its client is not reading, instead of holding it all in memory. One slow client can no longer exhaust the gateway's memory and take every other client down with it.
- Fail an SSE client's in-flight calls as soon as its server process exits, instead of leaving them to time out.
- Close a cancelled call's stream in stateful Streamable HTTP, instead of holding a connection open until the session ends.
- Keep idle HTTP connections for 65 seconds, longer than common load balancers keep theirs, to avoid intermittent connection resets and 502s.
- End the upstream session when a `--streamableHttp` bridge exits, and reconnect a bridge after its upstream restarts.
- Report an SSE upstream that never sends its endpoint event, instead of hanging.
- Stateless Streamable HTTP: accept JSON-RPC batches, start each server with the client's protocol version, and deliver `notifications/initialized` once.
- Accept request bodies up to 4 MB in the Streamable HTTP modes, as SSE already did, and answer a rejected body with a JSON-RPC error instead of an HTML page.
- Apply `--header` to every HTTP response, accept a `--sessionTimeout` of up to 30 days, and refuse a non-numeric one.
- Route path flags given without a leading slash, and handle a `--baseUrl` that ends in a slash.
- Refuse credentials in an upstream URL, with guidance to send them with `--header` instead, and never print them.
- Read large server output and large upstream events in linear time.

## 4.0.0

### Breaking changes

- Requires Node.js 20 or newer.
- Stateful stdio→Streamable HTTP sessions now expire after 30 minutes of idleness. Previously an unconfigured session never expired, which stranded the server process of any client that disconnected without ending its session. Pass a large `--sessionTimeout` if you relied on the old behaviour.

### Improvements and fixes

- Support newer MCP protocols while preserving compatibility with older servers.
- Deliver a client's notifications and replies to the server instead of returning them to the client.
- Deliver a stateful server's progress notifications on the call they belong to, so the first one is no longer lost when a client has not yet opened its event stream.
- Answer 404 rather than 400 when a request carries a session id the gateway no longer holds, so a client whose session has expired or been ended starts a new one instead of failing every later call.
- Keep interactive operations isolated when servers return identical continuation state, and preserve signed multi-round operations and explicit continuation retries after completion.
- Improve SSE reconnection, HTTP session handling, and subprocess cleanup.
- Preserve Unicode text split across subprocess output chunks.
- Improve error handling and redact credentials from diagnostic logs.
- Report the correct version with `--version`.
- Fix the Deno container and install the requested Supergateway version in images.
- Exclude tests and development files from npm packages.

## 4.0.0-rc.4

- Answer 404 rather than 400 when a request carries a session id the gateway no longer holds, so a client whose session has expired or been ended starts a new one instead of failing every later call.

## 4.0.0-rc.3

- Deliver a stateful server's progress notifications on the call they belong to, so the first one is no longer lost when a client has not yet opened its event stream.

## 4.0.0-rc.2

- Deliver a client's notifications and replies to the server instead of returning them to the client.
- Expire an idle stateful session after 30 minutes, so a client that disconnects without ending its session no longer strands the server process it was using.

## 4.0.0-rc.1

- Keep interactive operations isolated when servers return identical continuation state.
- Preserve signed multi-round operations and explicit continuation retries after completion.

## 4.0.0-rc.0

### Breaking changes

- Requires Node.js 20 or newer.

### Improvements and fixes

- Support newer MCP protocols while preserving compatibility with older servers.
- Improve SSE reconnection, HTTP session handling, and subprocess cleanup.
- Preserve Unicode text split across subprocess output chunks.
- Improve error handling and redact credentials from diagnostic logs.
- Report the correct version with `--version`.
- Fix the Deno container and install the requested Supergateway version in images.
- Exclude tests and development files from npm packages.
