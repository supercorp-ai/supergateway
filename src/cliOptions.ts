import yargs from 'yargs'
import { getVersion } from './lib/getVersion.js'

// Express routes only match paths that start with `/`. `--ssePath sse` used to
// register a route no request could reach, so every request got a 404, and
// the startup log printed `http://localhost:8000sse`.
export const routePath = (path: string) =>
  path.startsWith('/') ? path : `/${path}`

// Every option the gateway accepts. Declared once: parseCli reads the command
// line with it, and unknownArguments asks it what it declares.
export const cli = (args: string[]) =>
  yargs(args)
    .version(getVersion())
    .option('stdio', {
      type: 'string',
      description: 'Command to run an MCP server over Stdio',
    })
    .option('sse', {
      type: 'string',
      description: 'SSE URL to connect to',
    })
    .option('streamableHttp', {
      type: 'string',
      description: 'Streamable HTTP URL to connect to',
    })
    .option('outputTransport', {
      type: 'string',
      choices: ['stdio', 'sse', 'ws', 'streamableHttp'],
      description:
        'Transport for output. Default is "sse" when using --stdio and "stdio" when using --sse or --streamableHttp.',
    })
    .option('port', {
      type: 'number',
      default: 8000,
      description: '(stdio→SSE, stdio→WS) Port for output MCP server',
    })
    .option('host', {
      type: 'string',
      description:
        '(stdio→SSE, stdio→WS, stdio→Streamable HTTP) Address to listen on, e.g. 127.0.0.1 or ::1. Defaults to every interface.',
    })
    .option('baseUrl', {
      type: 'string',
      default: '',
      description: '(stdio→SSE) Base URL for output MCP server',
    })
    .option('ssePath', {
      type: 'string',
      default: '/sse',
      description: '(stdio→SSE) Path for SSE subscriptions',
      coerce: routePath,
    })
    .option('messagePath', {
      type: 'string',
      default: '/message',
      description: '(stdio→SSE, stdio→WS) Path for messages',
      coerce: routePath,
    })
    .option('streamableHttpPath', {
      type: 'string',
      default: '/mcp',
      description: '(stdio→StreamableHttp) Path for StreamableHttp',
      coerce: routePath,
    })
    .option('logLevel', {
      choices: ['debug', 'info', 'none'] as const,
      default: 'info',
      description: 'Logging level',
    })
    .option('logFormat', {
      choices: ['text', 'json'] as const,
      default: 'text',
      description:
        'Log line format: text (default) or json, one JSON object per line',
    })
    .option('cors', {
      type: 'array',
      description:
        'Enable CORS. Use --cors with no values to allow all origins, or supply one or more allowed origins (e.g. --cors "http://example.com" or --cors "/example\\.com$/" for regex matching).',
    })
    .option('healthEndpoint', {
      type: 'array',
      default: [],
      description:
        'One or more endpoints returning "ok", e.g. --healthEndpoint /healthz --healthEndpoint /readyz',
      coerce: (paths: unknown[]) =>
        paths.map((path) => routePath(String(path))),
    })
    .option('toolPrefix', {
      type: 'string',
      description:
        'Put this before every tool name the server lists, e.g. --toolPrefix github_ turns "search" into "github_search". Clients call the tool by that name; the server still gets its own. Used as given: add your own separator',
    })
    .option('tools', {
      type: 'array',
      description:
        "Expose only these tools, by the server's own names, e.g. --tools search --tools get_issue. Other tools are left out of the list, and a call to one gets the error a server gives for a tool it doesn't have",
      coerce: (names: unknown[]) => names.map(String),
    })
    .option('toolName', {
      type: 'array',
      string: true,
      description:
        'Give one tool another name: its own name, "=", and the name clients see, e.g. --toolName search=github_search. Repeat for several tools. The new name is used exactly as given (--toolPrefix applies to the other tools); a call by the old name gets the error a server gives for a tool it doesn\'t have',
      coerce: (names: unknown[]) => names.map(String),
    })
    .option('healthCheck', {
      choices: ['gateway', 'server'] as const,
      default: 'gateway',
      description:
        'What the health endpoints check: "gateway" (default) answers "ok" while the gateway is up; "server" also starts the MCP server, initializes and pings it, and answers 503 when it does not respond. The result is reused for 10s.',
    })
    .option('header', {
      type: 'array',
      default: [],
      description:
        'Headers to be added to the request headers, e.g. --header "x-user-id: 123"',
    })
    .option('oauth2Bearer', {
      type: 'string',
      description:
        'Authorization header to be added, e.g. --oauth2Bearer "some-access-token" adds "Authorization: Bearer some-access-token"',
    })
    .option('apiKey', {
      type: 'array',
      // Strings, not numbers: a key like `0123` or `1e3` must stay itself.
      string: true,
      description:
        '(stdio→SSE, stdio→WS, stdio→Streamable HTTP) Require clients to present this key, as `Authorization: Bearer <key>` or `X-API-Key: <key>`. Repeat for several keys. Also SUPERGATEWAY_API_KEY.',
    })
    .option('apiKeyFile', {
      type: 'string',
      description:
        '(stdio→SSE, stdio→WS, stdio→Streamable HTTP) Read keys for --apiKey from this file, one per line. Also SUPERGATEWAY_API_KEY_FILE.',
    })
    .option('stateful', {
      type: 'boolean',
      default: false,
      description:
        'Whether the server is stateful. Only supported for stdio→StreamableHttp.',
    })
    .option('sessionTimeout', {
      type: 'number',
      description:
        'Session timeout in milliseconds. Only supported for stateful stdio→StreamableHttp. Defaults to 30 minutes of idleness; a client that disconnects without terminating its session used to keep its child process alive forever.',
    })
    .option('protocolVersion', {
      type: 'string',
      description:
        'MCP protocol version to use for auto-initialization when the request has no MCP-Protocol-Version header. Defaults to "2024-11-05" if not specified.',
      default: '2024-11-05',
    })
    .option('config', {
      type: 'string',
      description:
        'Read servers and settings from a JSON or JSONC file. It uses "mcpServers" like Claude Desktop, so one of those files works as-is. Gateway-wide flags (--port, --host, --logLevel, --logFormat, --exitWithProcess, --healthEndpoint, --apiKey, --apiKeyFile) override it.',
    })
    .option('printConfig', {
      type: 'boolean',
      description:
        'Print the config this command is equivalent to, secrets redacted, and exit',
    })
    .option('checkConfig', {
      type: 'boolean',
      description: 'Check the --config file and exit',
    })
    .option('exitWithProcess', {
      type: 'number',
      description:
        "Shut down, stopping the MCP server, when process <pid> exits. Pass the launcher's PID (e.g. $$); it need not be the direct parent, so it works through npx. Checked about once a second.",
    })
    // Signing in to a remote server (OAuth), and the access tokens clients
    // may present (`jwt`): a config file's `oauth` and `jwt`, one field a
    // flag. No `choices`: what is wrong with `oauth` fails its login, not
    // the start, as in a file.
    .option('oauth', {
      type: 'boolean',
      description:
        '(SSE→stdio, Streamable HTTP→stdio) Sign in to the remote server with OAuth when it answers 401, and keep the login in --tokenDir. Any --oauth<Field> flag turns it on. Not --oauth2Bearer, which sends a fixed token',
    })
    .option('oauthClientId', {
      type: 'string',
      description:
        'OAuth: the client you registered with the server; without it, one is had by a client metadata document or registered',
    })
    .option('oauthClientSecret', {
      type: 'string',
      description:
        "OAuth: the client's secret. Visible in the process list: prefer SUPERGATEWAY_OAUTH_CLIENT_SECRET or --oauthClientSecretFile",
    })
    .option('oauthClientSecretFile', {
      type: 'string',
      description:
        'OAuth: a file holding the client secret, read when used. Also SUPERGATEWAY_OAUTH_CLIENT_SECRET_FILE',
    })
    .option('oauthClientPrivateKeyFile', {
      type: 'string',
      description:
        "OAuth: a file holding the client's private key (PEM or JWK), for private_key_jwt",
    })
    .option('oauthTokenEndpointAuthMethod', {
      type: 'string',
      description:
        'OAuth: none, client_secret_basic, client_secret_post or private_key_jwt',
    })
    .option('oauthClientMetadataUrl', {
      type: 'string',
      description:
        "OAuth: your client metadata document's https URL, used as the client id",
    })
    .option('oauthRegistration', {
      type: 'string',
      description:
        'OAuth: how a client is had without --oauthClientId: auto (default), cimd or dcr',
    })
    .option('oauthGrant', {
      type: 'string',
      description:
        'OAuth: authorization_code (default: a user signs in) or client_credentials (the client is its own account)',
    })
    .option('oauthLoginMethod', {
      type: 'string',
      description:
        'OAuth: how the user signs in: auto (default), browser, print (open nothing; print the address) or device',
    })
    .option('oauthScopes', {
      type: 'string',
      description: 'OAuth: the scopes to ask for, separated by spaces',
    })
    .option('oauthAuthServerMetadataUrl', {
      type: 'string',
      description:
        "OAuth: the authorization server's metadata URL, if the server doesn't say",
    })
    .option('oauthTokenUrl', {
      type: 'string',
      description:
        'OAuth: the token endpoint, for an authorization server without metadata',
    })
    .option('oauthAuthorizationUrl', {
      type: 'string',
      description:
        'OAuth: the authorization endpoint, with --oauthTokenUrl, for a user to sign in at',
    })
    .option('oauthIssuer', {
      type: 'string',
      description:
        'OAuth: the authorization server to sign in at, of those the server lists',
    })
    .option('oauthResource', {
      type: 'string',
      description:
        "OAuth: the resource to ask tokens for, if not the server's own; false to name none (Microsoft Entra)",
    })
    .option('oauthRedirectUrl', {
      type: 'string',
      description:
        'OAuth: the redirect URI, instead of http://localhost:<port>/callback',
    })
    .option('oauthCallbackPort', {
      type: 'number',
      description:
        'OAuth: the port of the default redirect URI; any free one unless set',
    })
    .option('oauthCallbackHost', {
      type: 'string',
      description:
        'OAuth: the host in the default redirect URI: localhost unless set (127.0.0.1 for servers that want an address)',
    })
    .option('oauthCallbackListen', {
      type: 'string',
      description:
        "OAuth: the address the callback listens on, if not the redirect's host (0.0.0.0 in a container)",
    })
    .option('oauthLoginTimeout', {
      type: 'number',
      description:
        'OAuth: ms a login waits for the user before it gives up (default 300000)',
    })
    .option('oauthLoginWait', {
      type: 'number',
      description:
        "OAuth: ms a client's request waits for a login before it is answered without one (default 45000)",
    })
    .option('oauthTokenSharing', {
      type: 'string',
      description:
        'OAuth, with --jwtIssuer: shared (one account for every user) or user (each their own, through the connect page)',
    })
    .option('tokenDir', {
      type: 'string',
      description:
        'Where OAuth logins are kept: SUPERGATEWAY_TOKEN_DIR unless set, else a directory in your user config. Also beside --config',
    })
    .option('noBrowser', {
      type: 'boolean',
      description:
        'OAuth: open no browser to sign in; print the address. As --oauthLoginMethod print',
    })
    .option('deviceCode', {
      type: 'boolean',
      description:
        "OAuth: sign in with a code entered on the server's own page. As --oauthLoginMethod device",
    })
    .option('jwtIssuer', {
      type: 'string',
      description:
        '(stdio→SSE, stdio→WS, stdio→Streamable HTTP) Let in clients with an access token (a JWT) from this issuer, beside or instead of --apiKey. Repeat for several',
    })
    .option('jwtAudience', {
      type: 'string',
      description:
        "JWT: who tokens must be for (aud); the server's resource unless set. Repeat for several",
    })
    .option('jwtJwksUrl', {
      type: 'string',
      description:
        "JWT: the issuer's keys, if not where its metadata says (one issuer only)",
    })
    .option('jwtRequiredScopes', {
      type: 'string',
      description: 'JWT: scopes every token must carry, separated by spaces',
    })
    .option('jwtResource', {
      type: 'string',
      description:
        'JWT: the URL clients reach the server at, if not --baseUrl and its path (behind a proxy that changes the path)',
    })
    .option('jwtAuthorizationServers', {
      type: 'string',
      description:
        'JWT: where clients are sent to sign in, if not the issuers. Repeat for several',
    })
    .option('jwtResourceName', {
      type: 'string',
      description: 'JWT: a name for the server, for people',
    })
    .option('jwtResourceDocumentation', {
      type: 'string',
      description: 'JWT: where people can read about using the server',
    })
    .option('jwtAlgorithms', {
      type: 'array',
      string: true,
      description:
        'JWT: the signing algorithms accepted, e.g. --jwtAlgorithms RS256 ES256; every asymmetric one unless set',
    })
    .option('jwtClockSkew', {
      type: 'number',
      description: "JWT: ms a token's times may be off by (default 60000)",
    })
    .option('jwtPrincipalClaim', {
      type: 'string',
      description:
        'JWT: the claim that names a user, instead of sub (oid for Microsoft Entra)',
    })
    .help()
