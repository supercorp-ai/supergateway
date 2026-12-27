# Alpine is pinned because a newer one moves the uvx image to a Python that
# some servers' dependencies (e.g. lxml for mcp-server-fetch) have no wheels for.
FROM node:24-alpine3.23

# Pin the npm used by `npx -y <server>`. This keeps tar 7.5.22 and drops
# npm 10's bundled copy of cross-spawn 7.0.6.
RUN npm install -g npm@11.21.3 --no-audit --no-fund && npm cache clean --force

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
ENV SUPERGATEWAY_OAUTH_DIR=/var/lib/supergateway/oauth

EXPOSE 8000

ENTRYPOINT ["supergateway"]

CMD ["--help"]
