FROM base
# Deno's own glibc build, the same version as the Alpine deno image.
COPY --from=denoland/deno:bin-2.9.6 /deno /usr/local/bin/deno
