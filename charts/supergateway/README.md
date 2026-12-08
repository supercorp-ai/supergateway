# Supergateway Helm chart

Runs [Supergateway](https://github.com/supercorp-ai/supergateway) in Kubernetes. You set it up with a Supergateway [config file](https://github.com/supercorp-ai/supergateway#several-servers-from-a-config-file), written under `config` in your values. The other values are only about Kubernetes.

The chart's version is the Supergateway version it runs. Release candidates are pre-release chart versions, so Helm installs them only when you ask for one with `--version` or `--devel`.

## Install

```yaml
# values.yaml
config:
  outputTransport: streamableHttp
  healthEndpoint: /healthz
  healthCheck: server
  mcpServers:
    fetch:
      command: uvx
      args: [mcp-server-fetch]
image:
  variant: uvx
apiKey:
  existingSecret: mcp-keys # a Secret with the keys under `api-keys`, one per line
```

```bash
helm install mcp oci://ghcr.io/supercorp-ai/charts/supergateway -f values.yaml
```

Clients in the cluster use `http://mcp-supergateway/fetch/mcp` with a key. The pod's log lists each server's URL.

## Values

| Value                                     | Default                             | What it is                                                                                                                                                                            |
| ----------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config`                                  | `{}`                                | The Supergateway config file. Required: at least one server in `mcpServers`. Rendered as JSON into a ConfigMap, and the gateway runs with `--config` on it. A change starts new pods. |
| `image.repository`                        | `ghcr.io/supercorp-ai/supergateway` | Also published as `docker.io/supercorp/supergateway`, the same images.                                                                                                                |
| `image.variant`                           | `base`                              | `base`, `uvx`, `deno`, `debian`, `uvx-debian` or `deno-debian` (see [the images](https://github.com/supercorp-ai/supergateway#images-with-dependencies)).                             |
| `image.tag`                               | `""`                                | The whole tag, used as it is (`variant` is then not used). Empty: `<chart version>` for `base`, `<chart version>-<variant>` for the others.                                           |
| `image.pullPolicy`                        | `IfNotPresent`                      |                                                                                                                                                                                       |
| `imagePullSecrets`                        | `[]`                                | For a registry mirror that needs them.                                                                                                                                                |
| `replicaCount`                            | `1`                                 | SSE connections and stateful sessions live in one pod: with more than one, each client must keep reaching the same pod.                                                               |
| `apiKey.keys`                             | `[]`                                | Keys every client must present (`Authorization: Bearer <key>` or `X-API-Key: <key>`), kept in a Secret the chart creates. A change starts new pods.                                   |
| `apiKey.existingSecret`                   | `""`                                | Or a Secret of your own. Read when a pod starts: after changing it, `kubectl rollout restart deployment/<release>-supergateway`.                                                      |
| `apiKey.existingSecretKey`                | `api-keys`                          | The key in that Secret, whose value holds the keys, one per line.                                                                                                                     |
| `extraEnv`                                | `[]`                                | More environment variables, as in a container's `env`.                                                                                                                                |
| `tokenStorage.enabled`                    | `false`                             | A volume for OAuth sign-ins (see [OAuth sign-ins](#oauth-sign-ins)). Off, they last as long as the pod.                                                                               |
| `tokenStorage.mountPath`                  | `/var/lib/supergateway`             | Where the volume is mounted. The gateway keeps sign-ins in `oauth` there, given to it as `SUPERGATEWAY_OAUTH_DIR`.                                                                    |
| `tokenStorage.existingClaim`              | `""`                                | A PersistentVolumeClaim of your own.                                                                                                                                                  |
| `tokenStorage.volume`                     | `{}`                                | Or any other volume, as in a pod's `volumes` without its name (`nfs: {...}`, for example).                                                                                            |
| `tokenStorage.storageClassName`           | `""`                                | For the claim the chart makes otherwise, `<release>-supergateway-tokens`. Empty: the cluster's default class; `-`: none.                                                              |
| `tokenStorage.accessModes`                | `[ReadWriteOnce]`                   | `ReadWriteMany` for more than one replica.                                                                                                                                            |
| `tokenStorage.size`                       | `100Mi`                             |                                                                                                                                                                                       |
| `strategy`                                | `{}`                                | The Deployment's `strategy`. `type: Recreate` with a ReadWriteOnce token volume on several nodes.                                                                                     |
| `service.type`, `service.port`            | `ClusterIP`, `80`                   |                                                                                                                                                                                       |
| `ingress.*`                               | disabled                            | `enabled`, `className`, `annotations`, `hosts` (each with `host` and `paths`), `tls`, as in other charts.                                                                             |
| `resources`                               | `{}`                                |                                                                                                                                                                                       |
| `podSecurityContext`, `securityContext`   | non-root                            | The images' `node` user (1000), no privilege escalation, no capabilities. Helm merges your maps into these: set a key to `null` to remove it.                                         |
| `nodeSelector`, `tolerations`, `affinity` | none                                |                                                                                                                                                                                       |

## What the chart reads from the config

It changes nothing in `config`. It reads three keys:

- **`port`** (default `8000`): the container port the Service sends traffic to. It must be a port number: `0` can't be reached through a Service.
- **`healthEndpoint`** at the top level: the first one is the readiness probe. Without one, the pod has no probes. With one server and `"healthCheck": "server"`, the probe starts the server, initializes and pings it, so a new pod joins the Service only once its server answers, and an upgrade whose server can't start leaves the old pods serving. With several servers, the top-level endpoint answers for the gateway alone, so one failing server doesn't take the whole pod out.
- **`healthCheck`**: where it is `server`, at the top level or on any server, the liveness probe only checks that the port is open, so a failing MCP server doesn't restart the pod. Otherwise the liveness probe asks the health endpoint too.

## Secrets for servers

`${VAR}` in a config value is read from the gateway's environment, and each server inherits that environment. Give a server a token from a Secret with `extraEnv`:

```yaml
config:
  mcpServers:
    github:
      command: npx
      args: [-y, '@modelcontextprotocol/server-github']
      env:
        GITHUB_PERSONAL_ACCESS_TOKEN: ${GITHUB_TOKEN}
extraEnv:
  - name: GITHUB_TOKEN
    valueFrom:
      secretKeyRef:
        name: github
        key: token
```

A literal `$` in a config value is `$$`. A `stdio` command line is expanded by the shell instead.

## OAuth sign-ins

A remote server whose entry has `"oauth"` is signed in to, and its tokens are kept and refreshed in a token directory. Without a volume that directory is in the pod, so each new pod has to sign in again. To keep sign-ins across restarts and upgrades:

```yaml
config:
  mcpServers:
    linear:
      url: https://mcp.linear.app/mcp
      oauth: {}
tokenStorage:
  enabled: true # a 100Mi ReadWriteOnce claim, mounted at /var/lib/supergateway
```

Then sign in once from the pod. `--oauthLoginMethod paste` prints the address to open and reads back the one the browser ends at; `--oauthLoginMethod device` signs in with a code instead, where the server offers it:

```bash
kubectl exec -it deployment/mcp-supergateway -- \
  supergateway oauth login linear --config /etc/supergateway/config.json --oauthLoginMethod paste
```

- **The gateway makes its own directory**, `oauth`, in the volume, and is given it as `SUPERGATEWAY_OAUTH_DIR`. It keeps tokens only in a directory its user owns that no one else can write to, unless the directory's group is the pod's and it is setgid, as `fsGroup` leaves it. So it can't be the mount itself. Leave `oauthDir` out of `config`: it would take the place of the volume's directory.
- **The volume must be writable** by the pod's user (1000), or its group (1000) with `fsGroup`. Most storage classes apply `fsGroup`; NFS doesn't, so the export must let user 1000 write.
- **Not a Secret, ConfigMap or read-only volume.** Their files are root-owned links, and tokens are rewritten each time they refresh.
- **More than one replica** need a `ReadWriteMany` volume (`tokenStorage.accessModes`, or `existingClaim`/`volume` with NFS, EFS, Azure Files, Filestore), so every pod shares the sign-ins and only one of them refreshes a token at a time. One replica is fine with `ReadWriteOnce`; on a cluster of several nodes, set `strategy.type: Recreate` so an upgrade's new pod isn't left waiting for the old pod's volume.
- **The chart's claim is deleted with the release.** For sign-ins that outlive it, make the claim yourself and give it as `existingClaim`. Restoring tokens from a backup usually means signing in again: servers that rotate refresh tokens refuse a used one.

## Good to know

- **Server order.** Helm keeps values as maps, so the servers reach the config file in name order. Where order matters (combined servers that offer the same tool name), rename with `toolNames` or `toolPrefix` instead.
- **`apiKey`** locks every server. For a key on one server only, set `apiKey` on that server in `config`, from `extraEnv` as above.
- **Ingress.** SSE and Streamable HTTP streams need buffering off and long timeouts, as in [Behind a reverse proxy](https://github.com/supercorp-ai/supergateway#behind-a-reverse-proxy). With ingress-nginx, for example: `nginx.ingress.kubernetes.io/proxy-buffering: "off"` and `nginx.ingress.kubernetes.io/proxy-read-timeout: "3600"`.
- **Caches.** `npx`, `uvx` and `deno` download servers into the `node` user's home on each new pod. Keep that in mind for start time.

## Verifying the chart

Each chart is signed with cosign, keyless, by the workflow that publishes the images:

```bash
cosign verify ghcr.io/supercorp-ai/charts/supergateway:<version> \
  --certificate-identity-regexp '^https://github.com/supercorp-ai/supergateway/\.github/workflows/docker-publish\.yaml@refs/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```
