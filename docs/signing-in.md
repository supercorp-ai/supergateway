# Signing in to remote servers (OAuth)

A remote server that asks for a login can be signed in to by the gateway, which then keeps the tokens fresh. Turn it on with `oauth` on a `url` entry of a [config file](config-file.md#several-servers-from-a-config-file):

```jsonc
{
  "mcpServers": {
    "notes": {
      "url": "https://mcp.example.com/mcp",
      "type": "http",
      "oauth": {},
    },
  },
}
```

Without a config file, the flags say the same for the one remote server (4.5.0):

```bash
npx -y supergateway --streamableHttp https://mcp.example.com/mcp --oauth
npx -y supergateway --streamableHttp https://mcp.example.com/mcp --oauthClientId my-client --oauthScopes "read write" --oauthLoginMethod print
```

- **`--oauth`** turns it on, as `"oauth": {}`. These [settings](#oauth-settings) have a flag, `--oauth` and its name: `--oauthClientId`, `--oauthClientSecret`, `--oauthClientSecretFile`, `--oauthScopes` (separated by spaces), `--oauthCallbackPort` and `--oauthLoginMethod`. Any of them turns it on; `--oauth=false` turns it off, and the others are then ignored, with a warning. The other settings have no flag: put them in a [config file](config-file.md#several-servers-from-a-config-file), as above. So does a gateway that is its own account (`grant`).
- **The client secret** is better kept out of the process list: `SUPERGATEWAY_OAUTH_CLIENT_SECRET` or `SUPERGATEWAY_OAUTH_CLIENT_SECRET_FILE` in the environment, or `--oauthClientSecretFile`. `--oauthClientSecret` works, with a warning that everyone on the machine can read it. With a secret, the first sign-in is at the authorization server the remote server names. If the remote server later names another one than this login was made at, the secret is not sent there: the sign-in fails, naming both. If the new one is right, set `"issuer"` in a config file, or run `supergateway oauth logout` (which also removes the earlier login) and sign in again.
- **`--oauthLoginMethod print`** opens no browser: the address is logged and the callback listens. `--oauthLoginMethod device` signs in with a code. (`supergateway oauth login --oauthLoginMethod paste` also reads the address back, below.)
- **Beside `--config`** the `--oauth*` flags are ignored, with a warning saying where the setting goes in the file.
- `--printConfig` prints the `oauth` they stand for, with the secret replaced.

- **`"oauth": {}`** (or `true`) signs in with what the server's metadata says. Top-level OAuth settings apply to every remote server by default. A combined server can have its own settings. In a shared file, an object containing only unfamiliar client fields (such as `client_id`) does not enable sign-in. An empty object or a recognized gateway setting does. Use `"oauth": false` on an entry to disable inherited sign-in.
- **Sign-in starts on a challenge.** A server that never asks is sent no OAuth token. A fixed Authorization header or `--oauth2Bearer` takes precedence. For a request that can be retried, either a `401` or a `403` with `insufficient_scope` can trigger sign-in. The gateway finds the authorization server, gets a client ([`registration`](oauth/README.md)), and starts a login: it opens a browser (at most 3 times without a login completing) and logs `<server>: sign in to <issuer>: open <url>`. The request waits for the login up to `loginWait` (45 s), and is then answered with where to sign in; the login goes on.
- **Tokens are kept** in `oauthDir` (a top-level key of the file), else `SUPERGATEWAY_OAUTH_DIR`, else `~/.config/supergateway/oauth` (`$XDG_CONFIG_HOME/supergateway/oauth`; `%APPDATA%\supergateway\oauth` on Windows). The Docker images set `SUPERGATEWAY_OAUTH_DIR=/var/lib/supergateway/oauth`: see [Keeping OAuth sign-ins](../README.md#keeping-oauth-sign-ins). The directory must be yours and writable by no one else. On Windows the default directory is in your profile (`%APPDATA%`), which by default only you can write to; a custom `oauthDir` should also be one only you can write to, since the gateway does not check its access list on Windows. Gateways sharing it share logins, and only one of them signs in at a time.
- **A health check** (`"healthCheck": "server"`) never starts a login. It reports one as needed.
- A fixed `Authorization` header or `oauth2Bearer` takes precedence over `oauth` when forwarding requests. The gateway passes through refusals as it did before OAuth support. Remove the fixed credential to let the gateway sign in. An explicit `oauth login` reports the conflict.
- An invalid `oauth` setting leaves the gateway running. If a login is needed, it fails and explains why. An unknown key is warned about, with the name meant where another client's is recognised. Signing in needs Node 20 or later.

Recipes for Google, Microsoft Entra, Auth0, Okta, GitHub, Slack, Cognito, containers and proxies are in [docs/oauth/providers.md](oauth/providers.md).

## Signing in ahead of time

```bash
npx -y supergateway oauth login notes --config servers.json   # or: oauth login https://mcp.example.com/mcp
npx -y supergateway oauth logout notes --config servers.json
```

- `oauth login` signs in as the gateway would, and keeps the login where the gateway finds it. `--oauthLoginMethod` picks how: `browser` (the default, unless the file sets `loginMethod`), `paste` prints the address and reads back the one the browser ends at, for a machine without a browser (it needs a terminal, and without one exits `3` at once), `print` prints the address and waits for the redirect, and `device` signs in with a code entered on the server's own page, where it offers one. Logins are kept where the gateway keeps them: the file's `oauthDir`, else `SUPERGATEWAY_OAUTH_DIR`, else the default.
- A server in a combined entry is `entry/server`. A URL no entry names is signed in to with the top-level `oauth`.
- `oauth logout` revokes the tokens where the server offers it, and removes them. `oauth logout --prune --config servers.json` removes the logins of every server the file no longer names; it needs an `oauthDir` of the file's own.
- Exit codes: `0` done, `3` the login needs a terminal and there is none, `4` the authorization server refused, `75` a server could not be reached or answer (try again later), `1` anything else.

## What clients see

A request that needs a login is answered with a JSON-RPC error, code `-31401`, whose `data.supergateway` says why:

```jsonc
{
  "code": -31401,
  "message": "…",
  "data": {
    "supergateway": {
      "reason": "loginRequired", // or loginFailed, tokenRejected, userRequired
      "code": "notLoggedIn", // exactly why: noRefreshToken, refreshTokenRefused, scopeRequired, ...
      "url": "https://auth.example.com/authorize?…", // where to sign in
      "userCode": "WDJB-MJHT", // a device login's code
      "expiresAt": "2026-12-08T10:05:00.000Z",
      "server": "notes",
      "issuer": "https://auth.example.com",
    },
  },
}
```

A client that declared it can send its user to an address (`elicitation.url`) gets MCP's own `-32042` error instead, with the same address and the same `data.supergateway`. The `reason` and `code` values are kept from version to version; the `message` is not. Handle a `reason` you don't know as `loginRequired`.

From code, [`status()`](library.md#status) gives each server's logins in `logins`, by name (`entry/member` when combined): `state` (`none`, `authorized`, `refreshing`, `paused`, `loginRequired`), `code`, `url`, `expiresAt`, `registration`, and more. The `onLogin` option is told each login that needs someone: `{ type: 'prompt', server, issuer, url, userCode?, expiresAt }`, to show it in your own UI. Ignore a `type` you don't know.

## `oauth` settings

Every one is optional.

| Key                                        | What it does                                                                                                                                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `clientId`                                 | A client you registered with the authorization server yourself. Without it, see [`registration`](oauth/README.md)                                                                                            |
| `clientSecret`, `clientSecretFile`         | Its secret, or a file holding it. Needs `issuer` or `tokenUrl`, so the secret goes only to that server                                                                                                       |
| `clientPrivateKey`, `clientPrivateKeyFile` | Its private key (PEM or JWK), for `private_key_jwt`; needs `clientId`, and `issuer` or `tokenUrl`                                                                                                            |
| `tokenEndpointAuthMethod`                  | `none`, `client_secret_basic`, `client_secret_post` or `private_key_jwt`                                                                                                                                     |
| `clientMetadataUrl`                        | Your own client metadata document (an https URL); its URL is the client id                                                                                                                                   |
| `registration`                             | How a client is had without `clientId`: `auto` (default), `cimd` or `dcr`. See [docs/oauth](oauth/README.md)                                                                                                 |
| `grant`                                    | `authorization_code` (default: a user signs in) or `client_credentials` (the client is its own account; needs `issuer` or `tokenUrl`, `clientId`, and a secret or key)                                       |
| `loginMethod`                              | `browser` (default: a browser where one opens, the address printed either way), `print` (open nothing), `paste` (only with `supergateway oauth login`) or `device`. Leave it out with `tokenSharing: "user"` |
| `scopes`                                   | The scopes to ask for, a string or a list. Unset: those the server asks for, with `offline_access` where the authorization server lists it                                                                   |
| `issuer`                                   | The authorization server to use, or a list of those allowed. Where the server's metadata lists some, it must be one of them                                                                                  |
| `authServerMetadataUrl`                    | The authorization server's metadata, instead of looking for it                                                                                                                                               |
| `tokenUrl`, `authorizationUrl`             | For an authorization server without metadata: its token endpoint, and its login page                                                                                                                         |
| `resource`                                 | The resource to name in requests, or `false` to name none                                                                                                                                                    |
| `authorizationParams`                      | More parameters for the login page, such as `{ "prompt": "consent" }`. Those supergateway sets itself (`scope`, `state`, `redirect_uri`, `resource`, ...) are refused                                        |
| `callbackPort`                             | The port of the redirect, `http://localhost:<port>/callback`. Unset: one used before with this server, else any free one                                                                                     |
| `callbackHost`                             | The host in that redirect instead of `localhost`, such as `127.0.0.1`                                                                                                                                        |
| `callbackListen`                           | The address to listen on for it, if not the redirect's host, such as `0.0.0.0` in a container                                                                                                                |
| `redirectUrl`                              | A whole redirect URL instead. One not on this machine needs `supergateway oauth login --oauthLoginMethod paste`                                                                                              |
| `loginTimeout`                             | ms a login waits for the user (300000)                                                                                                                                                                       |
| `loginWait`                                | ms a request waits for a login before it is answered without one (45000)                                                                                                                                     |
| `tokenSharing`                             | `shared`: one account for every client. `user`: each user's own (below). Must be set when the entry has `jwt`                                                                                                |

`clientId`, the secret and key, `callbackPort` and `redirectUrl` belong to one server, so they can't be top-level defaults. `audience` is refused: for an Auth0 audience, use `authorizationParams`.

## Requiring a sign-in from clients (`jwt`)

`jwt` lets clients in with access tokens from your identity provider, beside or instead of `apiKey`. A request passes if either does. The gateway serves its resource metadata at `/.well-known/oauth-protected-resource<path>`, so MCP clients find where to sign in, and answers a request without a valid token with `401` and a `WWW-Authenticate` challenge. It checks each token's signature against the issuer's published keys, its issuer, audience, lifetime and scopes; it never issues tokens and never passes one on.

```jsonc
{
  "port": 8000,
  "baseUrl": "https://mcp.example.com",
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "./my-folder"],
      "jwt": {
        "issuer": "https://login.example.com",
        "requiredScopes": "mcp:use",
      },
    },
  },
}
```

| Key                     | What it does                                                                                                               |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `issuer`                | Required: the issuer (`iss`) tokens come from, or a list                                                                   |
| `audience`              | Who tokens must be for (`aud`), one or a list. Default: `resource`                                                         |
| `resource`              | The URL clients reach the server at. Default: `baseUrl` and the server's path; set it behind a proxy that changes the path |
| `requiredScopes`        | Scopes every token must carry (else `403 insufficient_scope`)                                                              |
| `jwksUrl`               | The issuer's keys, if not where its metadata says (one issuer only)                                                        |
| `authorizationServers`  | Where clients are sent to sign in. Default: the issuers                                                                    |
| `resourceName`          | A name for people                                                                                                          |
| `resourceDocumentation` | A page for people about using it                                                                                           |
| `algorithms`            | The signing algorithms accepted. Default: every asymmetric one; `none` and `HS*` are refused                               |
| `clockSkew`             | ms tokens' times may be off by (60000, at most 300000)                                                                     |
| `principalClaim`        | The claim that names a user instead of `sub`, or `{ "accessToken": …, "idToken": … }`. Set it before users sign in         |
| `oidc`                  | `{ clientId, clientSecret? or clientSecretFile? }`: the gateway's own client at the issuer, for the connect page (below)   |

Pick a `principalClaim` users can't change. `sub` (the default), Microsoft Entra's `oid` and Okta's `uid` are stable. A claim users can edit themselves, such as Entra's `email`, lets one user become another by setting it to the other's value.

`jwt` is an endpoint setting like `apiKey`: top-level for every server, or on one. Unlike `oauth`, a `jwt` that is wrong stops the gateway at startup. It needs `baseUrl` or `resource`, a listening output (not stdio), and Node 20 or later.

Without a config file, two keys have a flag (4.5.0): `--jwtIssuer` and `--jwtAudience`, each of which can be repeated. The other keys have no flag: put them in a [config file](config-file.md#several-servers-from-a-config-file). A mistake names the flag: `Error: --jwtIssuer[1]: …`. `--jwtIssuer` with `--oauth` is refused: whose account the remote server sees ([`tokenSharing`](#each-users-own-account-tokensharing-user)) is set in a config file.

```bash
npx -y supergateway --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
  --outputTransport streamableHttp --baseUrl https://mcp.example.com \
  --jwtIssuer https://login.example.com --jwtAudience https://mcp.example.com
```

## Each user's own account (`tokenSharing: "user"`)

With `jwt`, many users reach one gateway. A remote server's `oauth` must then say whose account it uses: `"tokenSharing": "shared"` for one account for all of them, or `"user"` for each user's own.

```jsonc
{
  "port": 8000,
  "baseUrl": "https://mcp.example.com",
  "outputTransport": "streamableHttp",
  "jwt": { "issuer": "https://login.example.com" },
  "mcpServers": {
    "notes": {
      "url": "https://mcp.example.com/mcp",
      "type": "http",
      "oauth": { "tokenSharing": "user" },
    },
  },
}
```

- A user who hasn't signed in to the server gets the error above, with `url` a link to the gateway's connect page, under `<baseUrl>/.supergateway/`. There they sign in twice in one browser: at your issuer, to prove the link is theirs, then at the server. Their grant is used for their requests only.
- A request from no user (an API key, a health check) gets `reason: "userRequired"`.
- `baseUrl` is required, and must be https (http only on this machine). Callback settings (`callbackPort`, `callbackHost`, `callbackListen`, `redirectUrl`), `grant: "client_credentials"`, and any `loginMethod` are refused: each user signs in through the connect page.
- A client you register with the server takes the redirect `<baseUrl>/.supergateway/oauth/callback`. Without one, at an https `baseUrl` the gateway serves its own client metadata document at `<baseUrl>/.supergateway/client.json`.
- At your issuer, the gateway uses `jwt.oidc` (redirect `<baseUrl>/.supergateway/oidc/callback`), or registers itself where the issuer lets it.
- `onLogin` is told once per link made, with the user's `principal` id, so you can send it to them some other way too. `status()` counts users' logins in `users`.
- To remove one user's logins and links: `supergateway oauth logout notes --config servers.json --user <issuer> <subject>`, or `--all` instead of the server for every one.
