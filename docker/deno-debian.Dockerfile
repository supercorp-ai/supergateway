FROM base
# Deno's own glibc build, the same version as the Alpine deno image.
COPY --from=denoland/deno:bin-2.9.6 /deno /usr/local/bin/deno
# The settings the Alpine deno image inherits from denoland/deno:alpine, so a
# cache volume on /deno-dir and `deno install -g` work the same on both.
ENV DENO_USE_CGROUPS=1 \
    DENO_DIR=/deno-dir/ \
    DENO_INSTALL_ROOT=/usr/local \
    DENO_VERSION=2.9.6
RUN mkdir /deno-dir && chown node:node /deno-dir
