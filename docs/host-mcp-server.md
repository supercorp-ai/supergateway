# Host an MCP server: reverse proxy, Docker Compose, Kubernetes, systemd, Windows service, Render (free)

Complete setups for what people build most often. Each links to the sections with the details.

## A gateway per user

When each user must reach the server with their own credentials, such as their own API token. Give each user an entry of their own in a [config file](combine-multiple-mcp-servers.md), with their own key and token:

```jsonc
{
  "port": 8000,
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "alice": {
      "command": "npx",
      "args": ["-y", "@notionhq/notion-mcp-server"],
      "env": { "NOTION_TOKEN": "ntn_alices_token" },
      "apiKey": "alices-gateway-key",
    },
    "bob": {
      "command": "npx",
      "args": ["-y", "@notionhq/notion-mcp-server"],
      "env": { "NOTION_TOKEN": "ntn_bobs_token" },
      "apiKey": "bobs-gateway-key",
    },
  },
}
```

```bash
chmod 600 users.json
npx -y supergateway --config users.json
```

- Alice's client uses `http://localhost:8000/alice/mcp` with her key. Only her key is accepted there, and only Bob's at `/bob/mcp`.
- Each user's server process gets that user's `env` on top of the gateway's own environment. So the tokens are written in the file, not passed as `${VAR}`: a variable in the gateway's environment would reach every user's server.
- Adding a user means editing the file and restarting. For users who come and go, run a gateway per user instead (a process or container each, with `--stdio`, `--apiKey` and only that user's token in its environment) and route to it.
- No flag or config key takes credentials from a client's request yet. From code, the [`serverProcess` hook](library.md#hooks) can (4.5.0).

## Behind a reverse proxy

When clients reach the gateway over HTTPS on a public name. Here nginx serves it at `https://mcp.example.com/files/`:

```bash
npx -y supergateway \
    --stdio "npx -y @modelcontextprotocol/server-filesystem ./my-folder" \
    --outputTransport streamableHttp --host 127.0.0.1 --port 8000 --apiKey "$MCP_API_KEY"
```

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  ''      '';
}

server {
  listen 443 ssl;
  server_name mcp.example.com;
  # ssl_certificate and ssl_certificate_key as usual

  location /files/ {
    proxy_pass http://127.0.0.1:8000/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;          # for WebSocket output
    proxy_set_header Connection $connection_upgrade;
    proxy_buffering off;                             # send each SSE event at once
    proxy_cache off;
    proxy_read_timeout 1h;                           # keep streams and long calls open
    proxy_send_timeout 1h;
  }
}
```

Clients use `https://mcp.example.com/files/mcp`.

- **Buffering off** matters for SSE output and for Streamable HTTP's event streams: with it on, events wait in nginx. nginx's default timeout of 60 seconds would end idle streams and long calls.
- **SSE output under a path** needs `--baseUrl` with that path: `--baseUrl https://mcp.example.com/files` makes the message endpoint `/files/message`. Only its path is used (see [Troubleshooting](../README.md#--baseurl-host-is-not-used)).
- **`--host 127.0.0.1`** keeps the gateway reachable only through the proxy.
- **Web pages.** Clients that aren't browsers are never affected by the gateway's browser checks. Without a key, connections from the proxy arrive on loopback, so a web page served at `mcp.example.com` that calls the gateway there is refused (`403`, `Forbidden: host not allowed`) until `--cors` lists its origin: `--cors https://mcp.example.com`. See [Security](../README.md#security).

## Docker and Kubernetes

When the gateway runs in a container. Pin a version tag (see [Run any MCP server in Docker](../README.md#run-any-mcp-server-in-docker-over-http)):

```bash
docker run -d --name mcp-fetch -p 8000:8000 -e SUPERGATEWAY_API_KEY="$MCP_API_KEY" \
  supercorp/supergateway:4.5.0-uvx \
  --stdio "uvx mcp-server-fetch" --outputTransport streamableHttp \
  --healthEndpoint /healthz
```

- The tags are `<version>`, `<version>-uvx` and `<version>-deno`, and from 4.5.0 `<version>-debian`, `<version>-uvx-debian` and `<version>-deno-debian` for servers that need glibc.
- The gateway listens on every interface unless `--host` says otherwise, which a container needs. `--host 127.0.0.1` inside a container would accept connections from that container only.
- `docker stop` sends SIGTERM. The gateway stops each server process (SIGTERM, then SIGKILL after 5 seconds) and exits with code 0, within Docker's default 10 seconds.
- Started without `-i`, the container has no stdin to close, so the gateway keeps running (see [Shutdown](../README.md#shutdown)).

In Kubernetes, the same image with a readiness probe that checks the server (from 4.5.0, the [Helm chart](../README.md#run-mcp-servers-on-kubernetes-helm-chart) sets this up from a config file):

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: mcp-fetch
stringData:
  api-key: change-me
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: mcp-fetch
spec:
  replicas: 1
  selector:
    matchLabels:
      app: mcp-fetch
  template:
    metadata:
      labels:
        app: mcp-fetch
    spec:
      containers:
        - name: supergateway
          image: supercorp/supergateway:4.5.0-uvx
          args:
            - --stdio
            - uvx mcp-server-fetch
            - --outputTransport
            - streamableHttp
            - --host
            - 0.0.0.0
            - --port
            - '8000'
            - --healthEndpoint
            - /ready
            - --healthCheck
            - server
          env:
            - name: SUPERGATEWAY_API_KEY
              valueFrom:
                secretKeyRef:
                  name: mcp-fetch
                  key: api-key
          ports:
            - containerPort: 8000
          readinessProbe:
            httpGet:
              path: /ready
              port: 8000
            periodSeconds: 10
            timeoutSeconds: 15
          livenessProbe:
            tcpSocket:
              port: 8000
            periodSeconds: 10
---
apiVersion: v1
kind: Service
metadata:
  name: mcp-fetch
spec:
  selector:
    app: mcp-fetch
  ports:
    - port: 80
      targetPort: 8000
```

Clients in the cluster use `http://mcp-fetch/mcp` with the key.

- **Readiness:** with `--healthCheck server`, `/ready` starts the server, initializes and pings it, and answers `503` with the reason while it can't. A check can take up to 10 seconds, hence `timeoutSeconds: 15`. The answer is reused for 10 seconds, so the probe starts at most one server per 10 seconds. Health endpoints never need the key.
- **Liveness** is a TCP check: with one server, every health endpoint checks the server, and a failing server shouldn't restart the pod. With several servers in a [config file](combine-multiple-mcp-servers.md), a top-level `healthEndpoint` answers for the gateway alone and can be the liveness probe.
- **Shutdown:** Kubernetes sends SIGTERM and waits 30 seconds by default; the gateway needs at most about 5.
- **Replicas:** SSE connections, stateful sessions and 2026-07-28 continuations live in one pod's memory. With more than one replica, each client must keep reaching the same pod.
- **OAuth sign-ins** are kept in `SUPERGATEWAY_OAUTH_DIR` (`/var/lib/supergateway/oauth` in the images), so mount a PersistentVolumeClaim at `/var/lib/supergateway` to keep them past the pod. With the pod running as user 1000, set `fsGroup: 1000` so it can write there; the gateway makes `oauth` itself. Replicas share sign-ins only on a `ReadWriteMany` volume. A Secret or read-only volume can't hold tokens: they are rewritten as they refresh.

## Docker Compose

The same container with Compose, a health check, and the key in a file rather than the environment:

```yaml
services:
  mcp-fetch:
    image: supercorp/supergateway:4.5.0-uvx
    command:
      - --stdio
      - uvx mcp-server-fetch
      - --outputTransport
      - streamableHttp
      - --healthEndpoint
      - /healthz
      - --healthCheck
      - server
    environment:
      SUPERGATEWAY_API_KEY_FILE: /run/secrets/mcp_api_key
    secrets:
      - mcp_api_key
    ports:
      - '8000:8000'
    restart: unless-stopped
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - "fetch('http://127.0.0.1:8000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
      interval: 30s
      timeout: 15s
      start_period: 10s
      retries: 3

secrets:
  mcp_api_key:
    file: ./mcp_api_key.txt
```

```bash
(umask 077; openssl rand -hex 32 > mcp_api_key.txt)
docker compose up -d
docker compose ps   # STATUS turns to "healthy"
```

- **The check uses `node`**, which every image has; they have no `curl`, and the Debian ones no `wget`. The double quotes around the script matter: unquoted, YAML reads `r.ok ? 0 : 1` as a mapping.
- **`--healthCheck server`** makes "healthy" mean the server starts and answers; while it can't, the endpoint answers `503` with the reason and the container turns `unhealthy`. Docker doesn't restart an unhealthy container. It shows in `docker compose ps`, and another service can wait for it with `depends_on: { mcp-fetch: { condition: service_healthy } }`. `restart: unless-stopped` restarts the gateway if it exits.
- **The key** is read from the file at startup. To rotate it, add the new key on a line of its own, restart, move clients over, then remove the old one.
- **OAuth sign-ins**, for a remote server with `oauth` in a [config file](mcp-oauth.md), survive `docker compose down` and new images with a named volume, `volumes: [supergateway-tokens:/var/lib/supergateway]` on the service and `supergateway-tokens: {}` under a top-level `volumes`. Sign in ahead of time with `docker compose run --rm mcp-fetch oauth login <server> --config <file> --oauthLoginMethod paste`.

## systemd

On a Linux server, run the [standalone executable](../README.md#without-node-standalone-executables) as a service. The key stays in a root-only file, handed to the service with `LoadCredential`:

```bash
curl -fsSL https://github.com/supercorp-ai/supergateway/releases/latest/download/supergateway-linux-x64.tar.gz \
  | sudo tar -xz -C /usr/local/bin supergateway
sudo install -d -m 700 /etc/supergateway
sudo sh -c 'umask 077; openssl rand -hex 32 > /etc/supergateway/api-key'
```

`/etc/systemd/system/supergateway.service`:

```ini
[Unit]
Description=Supergateway: mcp-server-fetch over Streamable HTTP
Wants=network-online.target
After=network-online.target

[Service]
ExecStart=/usr/local/bin/supergateway --stdio "uvx mcp-server-fetch" \
    --outputTransport streamableHttp --port 8000 --healthEndpoint /healthz
LoadCredential=api-key:/etc/supergateway/api-key
Environment=SUPERGATEWAY_API_KEY_FILE=%d/api-key
Restart=on-failure
RestartSec=5
TimeoutStopSec=15

# A user of its own, created while the service runs; uv's cache in /var/cache.
DynamicUser=yes
CacheDirectory=supergateway
Environment=HOME=/var/cache/supergateway

NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now supergateway
journalctl -u supergateway -f
```

- **The server's runtime** must be installed system-wide, here `uvx` in `/usr/local/bin` or `/usr/bin`; `ProtectHome` hides anything under `/home`. `HOME` points at the cache directory, the one place the service can write, so `uv` and `npx` keep their downloads there between restarts. Give servers more places to write with `ReadWritePaths=`.
- **The hardening leaves out** `MemoryDenyWriteExecute`, which stops Node's and Python's JIT, and `PrivateNetwork`, `IPAddressDeny` and `RestrictAddressFamilies=none`, which would cut off servers that call the internet. `systemd-analyze security supergateway` rates the unit above at 3.0 ("OK").
- **`LoadCredential`** and `%d` need systemd 248 or newer (Debian 12, Ubuntu 22.04, RHEL 9). Credentials are readable by the service alone, and never appear in `systemctl show`.
- **Stopping** sends SIGTERM; the gateway stops each server process and exits with code 0. `Restart=on-failure` restarts it if it exits with an error, such as the port being in use. A server that exits doesn't stop the gateway: the next client gets a new one (see [Coming from 3.x](coming-from-3x.md#when-the-server-exits)).
- **Started by systemd**, stdin is `/dev/null`, so the gateway keeps running (see [Shutdown](../README.md#shutdown)).

## Windows service

A Windows service must answer the Service Control Manager, and `supergateway.exe` is a console program that doesn't, so `sc.exe create` with it alone fails to start (error 1053). [WinSW](https://github.com/winsw/winsw) (free, MIT) is a small wrapper that does: it runs the program as a service, restarts it when it fails, stops it with Ctrl+C and writes its logs.

In `C:\supergateway`, put `supergateway.exe` from the `win-x64` archive, `WinSW-x64.exe` from [WinSW's releases](https://github.com/winsw/winsw/releases) renamed to `supergateway-service.exe`, and beside it `supergateway-service.xml`:

```xml
<service>
  <id>supergateway</id>
  <name>Supergateway</name>
  <description>MCP servers over HTTP</description>
  <executable>cmd.exe</executable>
  <arguments>/c C:\supergateway\supergateway.exe --config C:\supergateway\servers.json &lt; NUL</arguments>
  <env name="SUPERGATEWAY_API_KEY_FILE" value="C:\supergateway\api-key.txt" />
  <onfailure action="restart" delay="10 sec" />
  <stopparentprocessfirst>true</stopparentprocessfirst>
  <stoptimeout>15 sec</stoptimeout>
  <log mode="roll-by-size" />
</service>
```

`C:\supergateway\servers.json`:

```jsonc
{
  "port": 8000,
  "healthEndpoint": "/healthz",
  "outputTransport": "streamableHttp",
  "mcpServers": {
    "fetch": {
      "command": "C:\\Users\\me\\.local\\bin\\uvx.exe",
      "args": ["mcp-server-fetch"],
    },
  },
}
```

In an Administrator PowerShell:

```powershell
$bytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
-join ($bytes | ForEach-Object { '{0:x2}' -f $_ }) | Set-Content C:\supergateway\api-key.txt
New-NetFirewallRule -DisplayName Supergateway -Direction Inbound -Protocol TCP -LocalPort 8000 -Action Allow
C:\supergateway\supergateway-service.exe install
C:\supergateway\supergateway-service.exe start
```

- **`< NUL`:** a service has no stdin, and the gateway stops when its stdin ends. `cmd.exe` gives it `NUL` instead, as `< /dev/null` does on Linux and macOS (see [Shutdown](../README.md#shutdown)).
- **The config file** keeps the command line free of quotes, which `cmd.exe /c` would otherwise need care with. Clients use `http://<host>:8000/fetch/mcp`.
- **The service runs as LocalSystem,** which doesn't have your user's `PATH`: give `command` as a full path, or install the server's runtime for all users. Its downloads go under `C:\Windows\System32\config\systemprofile`.
- **Stopping** sends Ctrl+C. `stopparentprocessfirst` lets the gateway end its servers' process trees itself and exit with code 0 before WinSW ends anything left.
- **Logs** are `supergateway-service.out.log` and `supergateway-service.err.log` beside the XML.
- **The firewall rule** lets other machines reach the port; leave it out if only this machine's clients use the gateway.

## Host an MCP server for free on Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/supercorp-ai/supergateway)

The button creates the service in [render.yaml](../render.yaml) on [Render](https://render.com)'s free plan: the published `4.5.0-uvx` image, serving `mcp-server-fetch` over Streamable HTTP, with a generated key. No payment method is needed.

- **Clients** use `https://<service>.onrender.com/mcp` with the key, which is `SUPERGATEWAY_API_KEY` on the service's Environment page.
- **Another server:** change the service's Docker Command in the dashboard, or copy `render.yaml` into a repository of your own and change `dockerCommand`. It starts with `supergateway` because Render runs it in place of the image's entrypoint.
- **Port:** Render sends traffic to port 10000, its `PORT`. The gateway doesn't read `PORT`, so the command passes `--port 10000`.
- **Free web services** stop after 15 minutes without traffic and take about a minute to start on the next request. They have 512 MB and a tenth of a CPU, which is enough for a light server or two. Sessions don't survive a stop: clients get `404` for their session and start a new one. A workspace has 750 free hours a month.
- **Health:** Render checks `/healthz` before sending traffic and while the service runs.

## From your own program

When a program starts the gateway: a test suite, a desktop app, an agent. With the library (4.5.0), there is no free-port helper or log to read:

```js
import { startSupergateway } from 'supergateway'

const gateway = await startSupergateway({
  port: 0, // any free port
  host: '127.0.0.1',
  config: {
    outputTransport: 'streamableHttp',
    mcpServers: {
      fetch: { command: 'uvx', args: ['mcp-server-fetch'] },
      git: { command: 'uvx', args: ['mcp-server-git'] },
    },
  },
})

for (const { name, url } of gateway.servers) console.log(name, url)
// fetch http://127.0.0.1:53124/fetch/mcp
// git http://127.0.0.1:53124/git/mcp

process.on('SIGTERM', async () => {
  await gateway.close() // stops every server process
  process.exit(0)
})
```

See [From code](library.md) for the options, [status](library.md#status) and [hooks](library.md#hooks).

With 4.4.0, start the command instead, and pass your program's PID so the gateway stops if your program dies first:

```bash
npx -y supergateway@4.4.0 --config servers.json --host 127.0.0.1 --port 8000 \
    --healthEndpoint /healthz --exitWithProcess "$$" < /dev/null
```

Wait until `/healthz` answers `ok` before connecting. From 4.5.0, `--port 0` also works here: the `Listening on port N` line gives the port, and with `--logFormat json` the line with `"event": "listening"` gives each server's URL as data (see [`--logFormat`](command-line-flags.md)).
