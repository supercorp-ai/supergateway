# Verify Supergateway downloads: npm provenance, signed Docker images and SBOM

Everything we publish can be traced to the exact commit and GitHub workflow that built it. You don't have to check, and nothing changes if you don't. These steps are for anyone who wants to, or whose company requires it.

**npm package.** It is published from CI with npm provenance:

```bash
npm audit signatures
```

**Standalone executables.** Each archive is listed in the release's `SHA256SUMS` and has a build attestation. For releases after 4.4.0, each archive also has an attested SBOM, the list of npm packages the executables bundle:

```bash
gh attestation verify supergateway-linux-x64.tar.gz -R supercorp-ai/supergateway

# The SBOM attested to it
gh attestation verify supergateway-linux-x64.tar.gz -R supercorp-ai/supergateway \
  --predicate-type https://spdx.dev/Document/v2.3 --format json \
  --jq '.[0].verificationResult.statement.predicate'
```

**Docker images.** These steps apply to images released after 4.4.0. Older images carry build provenance but no signature or SBOM.

- Each image is signed with cosign, keyless, by the publishing workflow.
- Each signature is stored beside its image, as a `sha256-<digest>.sig` tag in the same repository. If a script picks the newest tag by sorting every tag, filter those out.
- Each image carries full build provenance and, from then on, an SBOM of every package inside.

```bash
# The signature: made by one of this repository's workflows
cosign verify supercorp/supergateway:uvx \
  --certificate-identity-regexp '^https://github.com/supercorp-ai/supergateway/\.github/workflows/' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

# The build attestation: which commit and workflow run built it
gh attestation verify oci://supercorp/supergateway:uvx -R supercorp-ai/supergateway

# The SBOM: every package inside, for vulnerability scanners
docker buildx imagetools inspect supercorp/supergateway:uvx --format '{{ json .SBOM }}'
```

The same commands work for `ghcr.io/supercorp-ai/supergateway`. It is the same image, with the same digest. In Kubernetes, a Sigstore policy (Kyverno or policy-controller) with the identity above admits only images we signed.
