# The glibc counterpart of base.Dockerfile, for servers whose native builds
# exist for glibc only (manylinux-only wheels, prebuilt binaries). Debian is
# pinned to trixie as Alpine is pinned to 3.23 there.
FROM node:24-trixie-slim

# The system trust store, as Alpine has it: trixie-slim leaves it out, and
# servers that verify TLS with the system store (Python's ssl, curl) need it.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Node's bundled npm can lag behind tar fixes; 10.9.11 bundles a tar without
# the known flaw that `npx -y <server>` would use to unpack packages.
RUN npm install -g npm@10.9.11 --no-audit --no-fund && npm cache clean --force

ARG VERSION
ARG PACKAGE_SHA256
COPY .release/supergateway.tgz /tmp/supergateway.tgz
# The tarball can be an unpublished candidate or the exact published release.
RUN echo "$PACKAGE_SHA256  /tmp/supergateway.tgz" | sha256sum -c - \
    && npm install -g /tmp/supergateway.tgz --omit=dev --ignore-scripts --engine-strict --no-audit --no-fund \
    && test "$(supergateway --version)" = "$VERSION" \
    && rm /tmp/supergateway.tgz \
    && npm cache clean --force

# Where OAuth sign-ins are kept. Only a server whose entry has "oauth" reads
# it; nothing else does. It is not a VOLUME, so no one gets an anonymous
# volume: mount one there to keep sign-ins across containers. The `node`
# user owns the directory, so a new named volume does too, and the gateway
# makes `oauth` in it whether it runs as root or as `node`.
RUN install -d -o node -g node -m 700 /var/lib/supergateway
ENV SUPERGATEWAY_TOKEN_DIR=/var/lib/supergateway/oauth

EXPOSE 8000

ENTRYPOINT ["supergateway"]

CMD ["--help"]
