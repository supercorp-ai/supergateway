#!/usr/bin/env bash
# Proof that the Helm chart in charts/supergateway installs, serves MCP
# through its Service, gates on its readiness probe and upgrades cleanly, in
# a throwaway kind cluster, with an image built from this checkout and loaded
# into it: nothing is pulled from Docker Hub or published anywhere.
#
# Upgrades start from the last chart published to
# oci://ghcr.io/supercorp-ai/charts/supergateway, installed with values every
# published chart has (tests/helm/values.yaml). Until one is published, they
# start from the chart in this checkout.
#
# Needs: docker, kind, kubectl, helm (or HELM=<path>), curl, jq, and
# `npm run pack:release` done.
set -euo pipefail

HELM=${HELM:-helm}
CLUSTER=${CLUSTER:-supergateway-chart}
RELEASE=chart
NAME=chart-supergateway
IMAGE=supergateway-chart-test:ci
PUBLISHED=ghcr.io/supercorp-ai/charts/supergateway
PORT=18080
KEY=chart-test-key
step() { printf '\n== %s\n' "$*"; }
work=$(mktemp -d)
forwarding=
cleanup() {
  [ -z "$forwarding" ] || kill "$forwarding" 2>/dev/null || true
  kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# The values every install and upgrade below starts from. The MCP server is
# tests/helm/add-server.cjs, given to the pod as ADD_SERVER: the image has
# Node, but not this repository's tests or the packages they import.
base=(-f tests/helm/values.yaml --set 'extraEnv[0].name=ADD_SERVER'
  --set-file 'extraEnv[0].value=tests/helm/add-server.cjs')

pods() { # the release's pods that are not on their way out
  kubectl get pods -l "app.kubernetes.io/instance=$RELEASE" -o json |
    jq -r '.items[] | select(.metadata.deletionTimestamp == null) | .metadata.name'
}
ready() { # the Ready condition of a pod
  kubectl get pod "$1" -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}'
}
settle() { # wait until the release runs exactly one pod, and forward to it through the Service
  for _ in $(seq 1 90); do
    [ "$(pods | wc -l)" -eq 1 ] && [ "$(ready "$(pods)")" = True ] && break
    sleep 2
  done
  [ "$(pods | wc -l)" -eq 1 ] || { kubectl get pods -o wide; echo "the release does not settle on one pod"; exit 1; }
  [ -z "$forwarding" ] || kill "$forwarding" 2>/dev/null || true
  kubectl port-forward "service/$NAME" "$PORT:80" >"$work/forward.log" 2>&1 &
  forwarding=$!
  disown
}
post() { # an MCP request to a server's path; prints the HTTP status and the body
  local path=$1 body=$2
  shift 2
  curl -q -sS -o "$work/reply" -w '%{http_code}' -X POST "http://127.0.0.1:$PORT$path" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    "$@" -d "$body" 2>/dev/null || true
  echo
  cat "$work/reply" 2>/dev/null || true
}
INITIALIZE='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"proof","version":"1"}}}'
CALL='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"add","arguments":{"a":2,"b":3}}}'
serves() { # a real MCP initialize and a tool call at this path, through the Service
  local path=$1 reply
  shift
  for _ in $(seq 1 30); do
    reply=$(post "$path" "$INITIALIZE" "$@")
    echo "$reply" | grep -q '"serverInfo":{"name":"chart-test"' && break
    sleep 1
  done
  echo "$reply" | grep -q '"serverInfo":{"name":"chart-test"' ||
    { echo "no MCP session at $path: $reply"; cat "$work/forward.log"; exit 1; }
  reply=$(post "$path" "$CALL" "$@")
  echo "$reply" | grep -q 'The sum of 2 and 3 is 5.' || { echo "no tool call at $path: $reply"; exit 1; }
  echo "$path: initialize and tools/call answered through the Service"
}

last_published() { # the newest stable chart version on GHCR, or nothing if there is none yet
  local reply status token
  reply=$(curl -q -sS -w '\n%{http_code}' "https://ghcr.io/token?scope=repository:${PUBLISHED#ghcr.io/}:pull")
  status=${reply##*$'\n'}
  case $status in
    200) token=$(echo "${reply%$'\n'*}" | jq -r .token) ;;
    # What GHCR answers for a package that does not exist (or is private).
    401 | 403) return 0 ;;
    *) echo "ghcr.io answered $status: $reply" >&2; return 1 ;;
  esac
  curl -q -fsS -H "Authorization: Bearer $token" "https://ghcr.io/v2/${PUBLISHED#ghcr.io/}/tags/list?n=10000" |
    jq -r '.tags[]' | { grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' || true; } | sort -V | tail -1
}

step "Build the base image from this checkout"
docker build -q -f docker/base.Dockerfile -t "$IMAGE" \
  --build-arg VERSION="$(node -p "require('./.release/manifest.json').version")" \
  --build-arg PACKAGE_SHA256="$(node -p "require('./.release/manifest.json').sha256")" .

step "A kind cluster, with the image loaded"
kind create cluster --name "$CLUSTER" --wait 120s
kind load docker-image "$IMAGE" --name "$CLUSTER"
"$HELM" version --short

last=$(last_published)
if [ -n "$last" ]; then
  step "Install the last published chart, $last"
  "$HELM" install "$RELEASE" "oci://$PUBLISHED" --version "$last" "${base[@]}" --wait --timeout 3m
else
  step "No chart published yet: install the chart in this checkout"
  "$HELM" install "$RELEASE" charts/supergateway "${base[@]}" --wait --timeout 3m
fi
settle
pod=$(pods)
serves /add/mcp
[ "$(kubectl get deployment "$NAME" -o jsonpath='{.spec.template.spec.containers[0].readinessProbe.httpGet.path}')" = /healthz ]
echo "$pod: Ready on its readiness probe, /healthz"

step "Upgrade to the chart in this checkout, the same values"
"$HELM" upgrade "$RELEASE" charts/supergateway "${base[@]}" --wait --timeout 3m
settle
pod=$(pods)
serves /add/mcp
[ "$(kubectl exec "$pod" -- id -u)" = 1000 ] || { echo "not the node user"; exit 1; }
# shellcheck disable=SC2016 # expanded in the pod
[ "$(kubectl exec "$pod" -- sh -c 'test -w "$HOME" && echo "$HOME"')" = /home/node ] ||
  { echo "no writable home for npx and uvx caches"; exit 1; }
echo "$pod: runs as the image's node user, with its home"

step "Upgrade with a server added to the config: new pods take it"
cat >"$work/second.yaml" <<'YAML'
config:
  mcpServers:
    second:
      stdio: node -e "$ADD_SERVER"
YAML
"$HELM" upgrade "$RELEASE" charts/supergateway "${base[@]}" -f "$work/second.yaml" --wait --timeout 3m
settle
[ "$(pods)" != "$pod" ] || { echo "a new config did not start a new pod"; exit 1; }
pod=$(pods)
serves /add/mcp
serves /second/mcp

step "Upgrade with an API key: new pods require it"
keyed=(-f "$work/second.yaml" --set "apiKey.keys[0]=$KEY")
"$HELM" upgrade "$RELEASE" charts/supergateway "${base[@]}" "${keyed[@]}" --wait --timeout 3m
settle
[ "$(pods)" != "$pod" ] || { echo "a new key did not start a new pod"; exit 1; }
pod=$(pods)
status=$(post /add/mcp "$INITIALIZE" | sed -n 1p)
[ "$status" = 401 ] || { echo "without the key: $status, not 401"; exit 1; }
echo "without the key: 401"
serves /add/mcp -H "Authorization: Bearer $KEY"
serves /second/mcp -H "X-API-Key: $KEY"

# One server, so the top-level health endpoint checks it: with several, it
# answers for the gateway alone.
step "Upgrade to a server that cannot start: the probe holds it back, the old pod serves"
cat >"$work/broken.yaml" <<'YAML'
config:
  mcpServers:
    add:
      stdio: node -e "process.exit(1)"
YAML
if "$HELM" upgrade "$RELEASE" charts/supergateway "${base[@]}" --set "apiKey.keys[0]=$KEY" -f "$work/broken.yaml" \
  --wait --timeout 60s; then
  echo "an upgrade whose server cannot start went through"
  exit 1
fi
[ "$(ready "$pod")" = True ] || { echo "the old pod is no longer Ready"; exit 1; }
new=$(pods | grep -vx "$pod" || true)
[ -n "$new" ] && [ "$(ready "$new")" != True ] || { kubectl get pods; echo "the broken pod is Ready"; exit 1; }
kubectl get pod "$new" -o jsonpath='{.status.containerStatuses[0].restartCount}' | grep -qx 0 ||
  { echo "the liveness probe restarted a pod whose server is down"; exit 1; }
serves /add/mcp -H "Authorization: Bearer $KEY"
echo "$new: not Ready; $pod still serves"

step "Upgrade back to a working config"
"$HELM" upgrade "$RELEASE" charts/supergateway "${base[@]}" "${keyed[@]}" --wait --timeout 3m
settle
serves /add/mcp -H "Authorization: Bearer $KEY"

step "Uninstall: nothing is left behind"
kill "$forwarding" 2>/dev/null || true
forwarding=
"$HELM" uninstall "$RELEASE" --wait
# The pods go after their Deployment, in the background.
kubectl wait --for=delete pod -l "app.kubernetes.io/instance=$RELEASE" --timeout=90s
left=$(kubectl get all,configmap,secret,ingress -l "app.kubernetes.io/instance=$RELEASE" -o name)
[ -z "$left" ] || { echo "left behind: $left"; exit 1; }

echo
echo "PROOF PASSED: the chart installs, serves MCP, gates on its probe and upgrades cleanly."
