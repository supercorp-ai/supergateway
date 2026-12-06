#!/usr/bin/env bash
# Proof that signing and SBOMs (beside the full provenance 4.4.0 already had)
# change nothing for anyone who pulls our images: the images and every
# existing tag stay as they were; signing adds only its standard .sig tags. Run in CI against a throwaway registry on localhost:5000
# (a container named kind-registry), with an ephemeral key, so nothing is
# published anywhere. Needs: docker buildx, crane, cosign (v2 on PATH),
# COSIGN3 (path to a cosign v3 binary), podman, skopeo, kind, kubectl, jq,
# curl, and `npm run pack:release` done.
set -euo pipefail

REG=localhost:5000
VERSION=$(node -p "require('./.release/manifest.json').version")
PACKAGE_SHA256=$(node -p "require('./.release/manifest.json').sha256")
export VERSION PACKAGE_SHA256
# The same timestamps in both builds, so only the attestations differ.
SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)
export SOURCE_DATE_EPOCH
crane() { command crane --insecure "$@"; }
step() { printf '\n== %s\n' "$*"; }

targets=$(docker buildx bake --print 2>/dev/null | jq -r '.group.default.targets[]')
echo "Images: $(echo $targets)"
tagged() {
  local repo=$1 sets=()
  for t in $targets; do sets+=(--set "$t.tags=$REG/$repo:$t"); done
  printf '%s\n' "${sets[@]}"
}

step "Build and push every image as the release does: with an SBOM and full provenance"
mapfile -t sets < <(tagged supergateway)
docker buildx bake --builder proof --push --set '*.platform=linux/amd64' "${sets[@]}"

step "Build the same images again as 4.4.0 shipped them: full provenance, no SBOM"
mapfile -t sets < <(tagged plain)
docker buildx bake --builder proof --push --set '*.platform=linux/amd64' \
  --set '*.attest=type=provenance,mode=max' --sbom=false "${sets[@]}"

image_of() { # the linux/amd64 image manifest, wherever the tag points
  crane manifest --platform linux/amd64 "$1"
}
config_of() { # its config, timestamps aside
  crane config --platform linux/amd64 "$1" |
    jq -S 'del(.created) | .history |= map(del(.created))'
}

for t in $targets; do
  step "$t: attestations are there, and the image is the image"
  index=$(crane manifest "$REG/supergateway:$t")
  attestation=$(echo "$index" | jq -r '.manifests[] | select(.annotations["vnd.docker.reference.type"] == "attestation-manifest") | .digest' | head -1)
  [ -n "$attestation" ] || { echo "$t: no attestation manifest"; exit 1; }
  predicates=$(crane manifest "$REG/supergateway@$attestation" | jq -r '.layers[].annotations["in-toto.io/predicate-type"]')
  echo "$predicates"
  echo "$predicates" | grep -q 'spdx' || { echo "$t: no SBOM"; exit 1; }
  echo "$predicates" | grep -q 'slsa.dev/provenance' || { echo "$t: no provenance"; exit 1; }
  # Full provenance: the build steps themselves, which minimal leaves out.
  provenance=$(crane manifest "$REG/supergateway@$attestation" | jq -r '.layers[] | select(.annotations["in-toto.io/predicate-type"] | test("provenance")) | .digest')
  crane blob "$REG/supergateway@$provenance" | jq -e '.predicate.buildDefinition.internalParameters.buildConfig.llbDefinition | length > 0' >/dev/null ||
    { echo "$t: provenance is not the full one"; exit 1; }
  # The 4.4.0-shaped build has the same provenance and no SBOM: the SBOM is
  # the only thing added beside the image.
  plain_index=$(crane manifest "$REG/plain:$t")
  plain_attestation=$(echo "$plain_index" | jq -r '.manifests[] | select(.annotations["vnd.docker.reference.type"] == "attestation-manifest") | .digest' | head -1)
  plain_predicates=$(crane manifest "$REG/plain@$plain_attestation" | jq -r '.layers[].annotations["in-toto.io/predicate-type"]')
  [ "$plain_predicates" = "https://slsa.dev/provenance/v1" ] ||
    { echo "$t: the 4.4.0-shaped build carries: $plain_predicates"; exit 1; }
  [ "$(echo "$index" | jq '.manifests | length')" = "$(echo "$plain_index" | jq '.manifests | length')" ] ||
    { echo "$t: the index has a different number of entries"; exit 1; }
  # Same layers, same config: what anyone pulls and runs is identical.
  [ "$(image_of "$REG/supergateway:$t" | jq -c '[.layers[].digest]')" = \
    "$(image_of "$REG/plain:$t" | jq -c '[.layers[].digest]')" ] ||
    { echo "$t: the layers differ"; exit 1; }
  [ "$(config_of "$REG/supergateway:$t")" = "$(config_of "$REG/plain:$t")" ] ||
    { echo "$t: the config differs"; diff <(config_of "$REG/supergateway:$t") <(config_of "$REG/plain:$t"); exit 1; }
  echo "$t: same layers and config with and without attestations"
done

step "Sign beside each image, the standard way: only .sig tags are added"
tag_digests() { # every tag and the digest it points to
  crane ls "$REG/supergateway" | sort | while read -r tag; do
    echo "$tag $(crane digest "$REG/supergateway:$tag")"
  done
}
tag_digests > tags-before.txt
cat tags-before.txt
dir=$(mktemp -d)
(cd "$dir" && COSIGN_PASSWORD= cosign generate-key-pair >/dev/null)
expected=()
for t in $targets; do
  digest=$(crane digest "$REG/supergateway:$t")
  expected+=("${digest/:/-}.sig")
  COSIGN_PASSWORD= cosign sign --yes --key "$dir/cosign.key" --tlog-upload=false \
    --allow-insecure-registry --allow-http-registry "$REG/supergateway@$digest" >/dev/null
done
tag_digests > tags-after.txt
# Every tag there before points where it did.
grep -vxFf tags-after.txt tags-before.txt && { echo "signing moved or removed a tag"; exit 1; }
# What was added is exactly one sha256-<digest>.sig per image.
added=$( (grep -vxFf tags-before.txt tags-after.txt || true) | awk '{print $1}' | sort)
[ "$added" = "$(printf '%s\n' "${expected[@]}" | sort -u)" ] ||
  { echo "unexpected tags added:"; echo "$added"; exit 1; }
echo "No tag moved; added only:"; echo "$added"

step "Both cosign v2 and v3 verify them; an unsigned image fails"
for t in $targets; do
  for bin in cosign "$COSIGN3"; do
    "$bin" verify --key "$dir/cosign.pub" --insecure-ignore-tlog \
      --allow-insecure-registry --allow-http-registry "$REG/supergateway:$t" >/dev/null
  done
  echo "$t: verified by $(cosign version 2>/dev/null | grep GitVersion | awk '{print $2}') and $("$COSIGN3" version 2>/dev/null | grep GitVersion | awk '{print $2}')"
done
if cosign verify --key "$dir/cosign.pub" --insecure-ignore-tlog --allow-insecure-registry \
  --allow-http-registry "$REG/plain:base" >/dev/null 2>&1; then
  echo "an unsigned image verified"; exit 1
fi

session() { # a real MCP initialize against a gateway on this port
  for _ in $(seq 1 60); do
    reply=$(curl -s -X POST "http://127.0.0.1:$1/mcp" \
      -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
      -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"proof","version":"1"}}}' || true)
    echo "$reply" | grep -q '"serverInfo"' && return 0
    sleep 1
  done
  echo "no MCP session on port $1: $reply"; return 1
}

step "Clients pull and run the signed images"
for t in $targets; do
  [ "$(docker run --rm --pull always "$REG/supergateway:$t" --version)" = "$VERSION" ]
  [ "$(podman run --rm --tls-verify=false "$REG/supergateway:$t" --version)" = "$VERSION" ]
  skopeo inspect --tls-verify=false "docker://$REG/supergateway:$t" >/dev/null
  crane pull "$REG/supergateway:$t" "$dir/$t.tar"
  echo "$t: docker, podman, skopeo and crane"
done
mount=(-v "$PWD:/app:ro" -w /app)
serve=(--stdio 'node tests/helpers/mock-mcp-server.js stdio' --outputTransport streamableHttp --port 8000)
docker run -d --name proof-docker -p 127.0.0.1:18001:8000 "${mount[@]}" "$REG/supergateway:base" "${serve[@]}" >/dev/null
session 18001 && echo "docker: MCP session served"
podman run -d --name proof-podman --tls-verify=false -p 127.0.0.1:18002:8000 "${mount[@]}" "$REG/supergateway:base" "${serve[@]}" >/dev/null
session 18002 && echo "podman: MCP session served"
docker rm -f proof-docker >/dev/null; podman rm -f proof-podman >/dev/null

step "Kubernetes (containerd, in kind) pulls and runs them"
cat > kind.yaml <<'YAML'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
containerdConfigPatches:
  - |-
    [plugins."io.containerd.grpc.v1.cri".registry.mirrors."localhost:5000"]
      endpoint = ["http://kind-registry:5000"]
YAML
kind create cluster --name proof --config kind.yaml --wait 120s
docker network connect kind kind-registry 2>/dev/null || true
for t in $targets; do
  kubectl run "sg-$t" --image="localhost:5000/supergateway:$t" --restart=Never -- --version
  kubectl wait --for=jsonpath='{.status.phase}'=Succeeded "pod/sg-$t" --timeout=180s
  [ "$(kubectl logs "sg-$t")" = "$VERSION" ]
  echo "$t: containerd pulled and ran it"
done
kind delete cluster --name proof

echo
echo "PROOF PASSED: attestations and signatures change nothing anyone pulls or runs."
