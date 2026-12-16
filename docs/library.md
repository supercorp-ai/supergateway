# Run Supergateway from Node.js code (startSupergateway)

Start a gateway inside your own Node program instead of spawning the command. `startSupergateway` takes the command line's flags, by the same names and with the values they take, and resolves once it listens:

```js
import { startSupergateway } from 'supergateway'

// supergateway --stdio "uvx mcp-server-git" --outputTransport streamableHttp --port 0 --host 127.0.0.1
const gateway = await startSupergateway({
  stdio: 'uvx mcp-server-git',
  outputTransport: 'streamableHttp',
  port: 0, // the system picks a free port
  host: '127.0.0.1',
})

gateway.port // the port it listens on
gateway.servers // [{ name: 'default', path: '/', outputTransport: 'streamableHttp', url: 'http://127.0.0.1:53124/mcp' }]

await gateway.close() // stops listening, every session and every server process
```

- **Flags as on the command line.** A flag you can repeat (`header`, `apiKey`, `cors`, `tools`, `toolName`, `healthEndpoint`) takes a string or an array of strings. A flag given without a value takes `true`: `stateful: true`, and `cors: true` for any origin. Unset flags have their usual defaults, so `port` is 8000 unless you give one.
- **`config` takes a file's path, or the config itself** as the [config file](combine-multiple-mcp-servers.md) holds it. Beside it go the flags the command line allows there, such as `port`:

  ```js
  await startSupergateway({
    port: 0,
    config: {
      mcpServers: { git: { command: 'uvx', args: ['mcp-server-git'] } },
    },
  })
  ```

- **It refuses what the command line refuses,** with the same messages, and also a flag it doesn't know or a value of the wrong type. A port in use rejects with `EADDRINUSE`. Nothing is left running after a rejection.
- **It leaves your process alone.** It installs no signal handlers, never exits, and logs nothing unless you give a `logger`. `exitWithProcess` closes the gateway instead of exiting. `printConfig` and `checkConfig` belong to the command line: `configOf(flags)` returns the config the flags stand for, secrets included, and rejects as the gateway would.
- **A remote server on stdio** (`{ streamableHttp: url }` or `{ sse: url }`) is served on your process's stdin and stdout, as the command does. The end of stdin closes the gateway, and `gateway.closed` resolves however it stops.
- **Options**, both optional, as a second argument:
  - `logger`: `{ info, error }`, which receives the lines the command line would log, warnings included, as `logLevel` and `logFormat` have them.
  - `env`: where `${VAR}` in a config and `SUPERGATEWAY_API_KEY` / `SUPERGATEWAY_API_KEY_FILE` are read from. Defaults to `process.env`.
- **Types:** `SupergatewayFlags`, `SupergatewayConfig`, `SupergatewayOptions` and `Supergateway` are exported.

## Status

`gateway.status()` says what the gateway is doing now, as plain JSON. It starts and probes nothing, and holds no env, arguments, headers or keys:

```js
gateway.status()
// {
//   state: 'running', // then 'closing', 'closed'
//   port: 53124, host: '127.0.0.1',
//   servers: [{
//     name: 'default', path: '/', outputTransport: 'streamableHttp', url: 'http://127.0.0.1:53124/mcp',
//     connections: 2, // open SSE and WebSocket connections, stateful sessions
//     health: { state: 'healthy', checkedAt: '2026-12-05T10:00:00.000Z' }, // or 'unknown', 'unhealthy' with error
//     processes: { running: 2, idle: 1, queued: 0, restarts: 0, lastExit: { code: 0, signal: null, at: '…' } },
//   }],
// }
```

`health` is the last health check's result (`healthCheck: 'server'`), or `unhealthy` once a server's processes keep stopping; `unknown` until something has told. `idle`, `queued` and `restarts` count the processes [kept or shared](combine-multiple-mcp-servers.md#server-processes).

## Hooks

Functions given with the options, called as the gateway serves. None is a command-line flag. Each is told which server it is about.

```js
await startSupergateway(flags, {
  // Every HTTP request and WebSocket upgrade, before it is served.
  onRequest: ({ server, method, path, headers, remoteAddress }) => {
    if (!isAllowed(headers))
      return { refuse: { status: 401, message: 'Sign in first' } }
  },
  // Every JSON-RPC message, both ways. A request to the server can be refused:
  // the client gets an error under its id.
  onMessage: async ({ server, direction, message }) => {
    if (
      direction === 'toServer' &&
      message.method === 'tools/call' &&
      !(await hasCredit())
    )
      return { refuse: { code: -32000, message: 'Out of credit' } }
  },
  // A process for this request's client: env added to its environment, and the
  // key of the processes it may share or reuse.
  serverProcess: ({ headers }) => ({
    env: { GITHUB_TOKEN: tokenFor(headers.authorization) },
  }),
  onProcessExit: ({ server, pid, code, signal }) => {},
  onHealthChange: ({ server, healthy, error }) => {},
})
```

- **Refusing:** `onRequest` and `onMessage` return `{ refuse: { message, status?, code? } }` to refuse. A refused request gets that HTTP status (403 by default) and a JSON-RPC error body; a refused message to the server is answered with that JSON-RPC error code (-32000 by default) if it is a request, and dropped if it is a notification. A client's answer to the server is never refused. A refusal is `message`: a string, `status`: 400 to 599, `code`: an integer; anything else refuses with the fixed message below, and is logged.
- **Order:** messages to the server wait for `onMessage`, one after another, so none overtakes another. Messages to the client are only shown to it and are never held. A hook gets a copy of each message and of the request's headers: what it does with them changes nothing.
- **Errors:** a refusing hook that throws refuses with a fixed message (500 for a request, -32603 for a message), never its own error's, which goes to your `logger`. What `onProcessExit` and `onHealthChange` throw is logged.
- **Processes per user:** clients whose `serverProcess` returns different keys never share or reuse a process. Without a key, the env is the key, so different credentials never meet in one process.
  - Each process starts with the env of the client it was started for. Kept or shared processes ([Server processes](combine-multiple-mcp-servers.md#server-processes)) serve only clients of their key. Those started up front (`minProcesses`) serve only clients with no key.
  - `maxProcesses` counts every key's processes together. A new key's process takes the place of an idle one of another key, or, with every one busy, the client gets 503 with `Retry-After`. A key's process with no client left stops after `processIdleTimeout`, or a minute.
  - A session (SSE, stateful Streamable HTTP) and a 2026-07-28 continuation belong to the key that opened them: a client of another key is told they don't exist. Without a key the env is the key, so if the env varies per request (a short-lived token), give a `key` that doesn't, or a session opened under one env is refused under the next.
  - A client that leaves while its server is still starting doesn't hand it on to the next client, as it does without the hooks.
  - `serverProcess` is synchronous and asked for every request; fetch what it needs in `onRequest`. It returns `{ env?: { [name]: string }, key?: string }`; anything else refuses the request. A remote server has no process to give the env to.
  - The env reaches the server as its environment, for the server to read there. Start the server with `command` and `args`, and don't name the variable in a `stdio` command line (`"stdio": "server --token $TOKEN"`): a shell command line is no place for a value that came from a client. `${VAR}` in a config file is read when the config loads, from the gateway's environment (the `env` option), never from the hook's.

    ```js
    await startSupergateway(
      {
        config: {
          mcpServers: {
            github: {
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-github'],
              outputTransport: 'streamableHttp',
            },
          },
        },
      },
      {
        // The server reads GITHUB_PERSONAL_ACCESS_TOKEN from its environment.
        serverProcess: ({ headers }) => ({
          env: {
            GITHUB_PERSONAL_ACCESS_TOKEN: tokenFor(headers.authorization),
          },
        }),
      },
    )
    ```
- **Health endpoints** are never shown to `onRequest` or `serverProcess`: probes aren't clients, and an auth hook mustn't fail them.
- **A server on stdio output** (a remote one bridged, or servers combined) gets `onMessage` too; it has no HTTP requests, so `onRequest` and `serverProcess` don't apply. A health check's process is started without `serverProcess`: it serves no client.

`streamableHttpToStdio` and `sseToStdio` stay importable from `supergateway/dist/gateways/streamableHttpToStdio.js` and `supergateway/dist/gateways/sseToStdio.js`, for programs that already use them. They take the process over and exit when the client goes away. New code uses `startSupergateway({ streamableHttp: url })` or `startSupergateway({ sse: url })`.

What `supergateway` exports follows semver, as the command line does. Files under `supergateway/dist/` keep importing as they do today, and the ones dependents use are tested to stay where they are, but the rest of `dist/` is the gateway's own and can change.
