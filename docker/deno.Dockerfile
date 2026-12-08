FROM denoland/deno:alpine-2.9.6
RUN apk add --no-cache libstdc++
# Reuse the Node runtime and installed gateway from our base image.
COPY --from=base /usr/local/ /usr/local/
# Preserve the same optional non-root user as the other variants.
COPY --from=base /etc/passwd /etc/group /etc/
COPY --from=base --chown=node:node /home/node/ /home/node/
# The token directory of the other variants (see base.Dockerfile).
RUN install -d -o node -g node -m 700 /var/lib/supergateway
ENV SUPERGATEWAY_TOKEN_DIR=/var/lib/supergateway/oauth

EXPOSE 8000
ENTRYPOINT ["supergateway"]
CMD ["--help"]
