# MCP OAuth provider recipes: Google, Microsoft Entra ID, Auth0, Okta, Amazon Cognito

Examples of `oauth` and `jwt` for common providers and setups. Each is a
config-file entry; see
[Signing in to remote servers](../mcp-oauth.md)
for what every key does. Values in `<angle brackets>` are yours: copy them
from your app's settings at the provider. Keep secrets out of the file with
`${VAR}` or `clientSecretFile`.

## A client you registered yourself

Many authorization servers neither take a client metadata document nor let
clients register themselves. Register an app with the provider, then:

```jsonc
"tasks": {
  "url": "https://mcp.example.com/mcp",
  "type": "http",
  "oauth": {
    "clientId": "<client id>",
    "clientSecret": "${TASKS_CLIENT_SECRET}",
    "callbackPort": 8765,
  },
}
```

- Register the redirect `http://localhost:8765/callback`. Without
  `callbackPort` the port is any free one, which a provider that matches
  redirects exactly refuses.
- A provider that wants an address rather than `localhost` gets
  `"callbackHost": "127.0.0.1"`: register `http://127.0.0.1:8765/callback`.
- An authorization server without metadata needs its endpoints:
  `"tokenUrl": "<your app's token URL>"` and
  `"authorizationUrl": "<your app's authorize URL>"`. Nothing is looked up
  then. `issuer`, if set, names it.
- A provider that takes only https redirects: set `redirectUrl` to one it
  takes, and sign in with `supergateway oauth login tasks --config servers.json --oauthLoginMethod paste`.
  Open the address it prints, then paste back the whole address the browser
  ends at.

This is how Slack, GitHub, Asana, HubSpot and Box apps are used: an app of
your own, with its client id and secret. For GitHub, use
`"callbackHost": "127.0.0.1"`.

**Headless servers.** `"loginMethod": "device"` signs in with a code entered
on the provider's page, from any device. It needs an authorization server
whose metadata lists a device endpoint; one configured by `tokenUrl` has
none. Otherwise, sign in with `supergateway oauth login --oauthLoginMethod paste` from a
terminal, as above.

## Google

```jsonc
"oauth": {
  "clientId": "<id>.apps.googleusercontent.com",
  "clientSecret": "${GOOGLE_CLIENT_SECRET}",
  "scopes": ["<the scopes the server needs>"],
  "authorizationParams": { "access_type": "offline", "prompt": "consent" },
}
```

- Create a **Desktop app** OAuth client. Its secret isn't secret (it ships
  with every copy of a desktop app), but Google still asks for it: give it as
  `clientSecret`.
- `access_type: offline` gets a refresh token; `prompt: consent` gets one
  again when you sign in a second time. Without them the token runs out
  within the hour and you sign in again.

## Microsoft Entra ID

```jsonc
"oauth": {
  "clientId": "<application (client) id>",
  "issuer": "https://login.microsoftonline.com/<tenant id>/v2.0",
  "resource": false,
  "scopes": ["api://<api app id>/<scope>", "offline_access"],
}
```

- Use your tenant's id in `issuer`, not `common` or `organizations`: their
  metadata's issuer is a `{tenantid}` template, which supergateway doesn't
  fill in, and the issuer must match exactly (a trailing slash aside). `authServerMetadataUrl` can point at the tenant's
  `.../v2.0/.well-known/openid-configuration` instead.
- `"resource": false`: Entra's v2 endpoints take the API in the scopes, not
  as a `resource` parameter.
- With `scopes` set, add `offline_access` yourself to get a refresh token.
  Unset, supergateway adds it where the authorization server lists it.

For `jwt` with Entra, name users by `oid`: an Entra `sub` is different for
each app, so a user's access tokens and the connect page's ID token would
never match.

```jsonc
"jwt": {
  "issuer": "https://login.microsoftonline.com/<tenant id>/v2.0",
  "audience": "<api app id>",
  "principalClaim": "oid",
}
```

The connect page then asks for the `profile` scope, which puts `oid` in the
ID token.

## Auth0

```jsonc
"oauth": {
  "authorizationParams": { "audience": "<your API identifier>" },
}
```

- Auth0 issues a token for your API only when asked with `audience`. Put it
  in `authorizationParams`. A top-level `audience` key is refused, with a
  hint saying so: it is kept for token exchange.

## Okta (`jwt`)

```jsonc
"jwt": {
  "issuer": "https://<your okta domain>/oauth2/<authorization server id>",
  "audience": "<audience>",
  "principalClaim": { "accessToken": "uid", "idToken": "sub" },
}
```

- An Okta access token's `sub` is the user's login name, and `uid` their id,
  which is an ID token's `sub`. Name users by the id in both.
- Set `principalClaim` before users sign in: changing it later makes everyone
  sign in to their servers again.

## Amazon Cognito

```jsonc
"oauth": {
  "clientId": "<app client id>",
  "clientSecret": "${COGNITO_CLIENT_SECRET}",
  "scopes": ["openid", "<resource server>/<scope>"],
}
```

- Set `scopes` to ones the app client is allowed. Unset, supergateway asks
  for the scopes the MCP server names, or for none, which Cognito may not
  accept.
- Leave `clientSecret` out for an app client without a secret.

## A client that is its own account (`client_credentials`)

For machine-to-machine access, where no one signs in:

```jsonc
"oauth": {
  "grant": "client_credentials",
  "issuer": "https://auth.example.com",
  "clientId": "<client id>",
  "clientSecretFile": "/run/secrets/client-secret",
}
```

- It needs `issuer` or `tokenUrl`, so the secret goes only to the server
  meant; `clientId`; and `clientSecret` (or `clientSecretFile`) or
  `clientPrivateKey` (or `clientPrivateKeyFile`). Leave `loginMethod` out.
- A token is asked for whenever one is needed. It can't be combined with
  `"tokenSharing": "user"`.

## Containers

A browser on your machine can't reach a callback listening on the
container's own `localhost`. Pick one:

- **A fixed port, published.** The browser comes back to
  `http://localhost:8765/callback` on your machine, and Docker passes it in:

  ```jsonc
  "oauth": { "callbackPort": 8765, "callbackListen": "0.0.0.0" }
  ```

  ```bash
  docker run -p 127.0.0.1:8765:8765 ...
  ```

  Use `redirectUrl` instead of `callbackPort` when the redirect must be
  something else on this machine, such as a path you registered.

- **A device login.** `"loginMethod": "device"` needs no callback: the
  address and code are in the log and in clients' errors.
- **Sign in outside, first.** Run `supergateway oauth login` with the same
  `oauthDir` on a machine with a browser, or in the container with
  `--oauthLoginMethod device` or `paste` (`docker exec -it`).

Keep the token directory on a volume, so logins survive a new container.
supergateway's images already set `SUPERGATEWAY_OAUTH_DIR` to
`/var/lib/supergateway/oauth`, so a volume at `/var/lib/supergateway` keeps
them (`-v supergateway-tokens:/var/lib/supergateway`). In another image, set
`SUPERGATEWAY_OAUTH_DIR` to a directory **inside** the mount, such as
`/data/oauth` on a volume at `/data`. supergateway makes it, private to its
user. A directory owned by another user, or one others can write to, is
refused: a volume's root often is one of those. A group directory marked
setgid (`chmod g+s`, as Kubernetes `fsGroup` makes it) whose group the
process is in is allowed.

The token directory must be writable. A read-only volume, such as a
Kubernetes Secret or ConfigMap mount, can't be it. Nor can
`/var/lib/supergateway` in a container run as an arbitrary user id
(OpenShift): mount a volume that user can write, or point
`SUPERGATEWAY_OAUTH_DIR` at one.

Behind a proxy, a container signs in through it only as the next section says;
when a sign-in request fails with `HTTPS_PROXY` set but not followed, its
error says so.

## Behind a company proxy

Node's `fetch`, which signing in uses, ignores `HTTPS_PROXY` unless told to
follow it. Start supergateway with `NODE_USE_ENV_PROXY=1` (Node 24, or 22.21
and later), or `node --use-env-proxy`. A request that fails or isn't answered
while `HTTPS_PROXY` is set but not followed says so in its error.

A proxy that inspects TLS needs its certificate trusted: set
`NODE_EXTRA_CA_CERTS` to its certificate file, or `NODE_USE_SYSTEM_CA=1`.
The error for an untrusted certificate says so.

## When the sign-in page says it did not complete

After you sign in, the browser comes back to supergateway's callback page,
which says `Signed in. You can close this tab.` once the tokens are kept.

If it says `Sign-in did not complete. Return to the terminal to see why.`,
or can't be reached, the gateway that started the login may have stopped
or restarted, or another supergateway sharing the token directory may have
taken the login over. A login cut short is kept for up to 10 minutes from
when it started, and the next gateway or `supergateway oauth login` that asks for
the same thing resumes it at the same address. Once one is waiting again, **reload the page**: it
hands the same answer to the one now waiting.

If the reloaded page says
`This is not the sign-in supergateway is waiting for.`, start again.

## Each user's own account

With `jwt`, `"tokenSharing": "user"` signs each user in to the server with
their own account, through the gateway's connect page:

```jsonc
{
  "baseUrl": "https://mcp.example.com",
  "outputTransport": "streamableHttp",
  "jwt": {
    "issuer": "https://login.example.com",
    "oidc": { "clientId": "<gateway's client id at your issuer>" },
  },
  "mcpServers": {
    "tasks": {
      "url": "https://tasks.example.net/mcp",
      "type": "http",
      "oauth": {
        "tokenSharing": "user",
        "clientId": "<client id>",
        "clientSecret": "${TASKS_CLIENT_SECRET}",
      },
    },
  },
}
```

- At your issuer, register the redirect
  `https://mcp.example.com/.supergateway/oidc/callback` for `oidc`. Without
  `oidc`, the gateway registers itself there, where the issuer lets it.
- At the server's authorization server, register
  `https://mcp.example.com/.supergateway/oauth/callback`. Without
  `clientId`, the gateway signs in as its own client metadata document at
  `https://mcp.example.com/.supergateway/client.json`, where that server
  takes one.
- A user who has no login yet gets a link to the connect page in their
  client's error (`url`), and through `onLogin`.
- To remove a user's logins and links (they left, or asked to be
  forgotten):
  `supergateway oauth logout tasks --config servers.json --user https://login.example.com <subject>`.
  `--all` in place of `tasks` does it for every server.

## Requiring a sign-in from clients (`jwt`)

```jsonc
{
  "baseUrl": "https://mcp.example.com",
  "mcpServers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "./my-folder"],
      "outputTransport": "streamableHttp",
      "jwt": {
        "issuer": "https://login.example.com",
        "audience": "https://mcp.example.com/files/mcp",
        "requiredScopes": ["mcp:read", "mcp:write"],
      },
    },
  },
}
```

- MCP clients read the resource metadata at
  `https://mcp.example.com/.well-known/oauth-protected-resource/files/mcp`,
  and sign in at the issuer it names.
- A token without every scope in `requiredScopes` gets `403` with
  `insufficient_scope`, so the client can ask for more.
- Behind a proxy that changes the path, set `resource` to the URL clients
  use.
- `apiKey` can stay beside it: a request with either a valid key or a valid
  token passes.

## Backups

Tokens aren't worth backing up. Many servers rotate refresh tokens: each
refresh replaces the one kept, and a copy restored from before is refused
(`refreshTokenRefused`). Sign in again after a restore.
