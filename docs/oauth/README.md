# MCP OAuth client registration: which client Supergateway signs in as

How to turn signing in on, and every setting, is in
[Signing in to remote servers](../mcp-oauth.md). Recipes for
common providers, containers and proxies are in [providers.md](providers.md).
This page covers which client supergateway signs in as, and the client
metadata documents it publishes.

## Which client supergateway signs in as (`registration`)

An authorization server only lets known clients sign users in. With
`registration` left out (`"auto"`), supergateway uses the first of these that
works:

1. The client you registered yourself, when `clientId` is set.
2. A client metadata document, where the server says it takes one
   (`client_id_metadata_document_supported`): the one at `clientMetadataUrl`,
   or else supergateway's own,
   `https://supercorp-ai.github.io/supergateway/oauth/v1/client.json`
   ([v1/client.json](v1/client.json)). supergateway's own covers signing in in the
   browser with the default callback, `http://localhost:<any port>/callback`,
   or `callbackHost` `127.0.0.1` or `::1`. A device login, or a `redirectUrl`
   elsewhere, skips it.
3. A client it registers itself (dynamic client registration), kept in the
   token directory and reused.

`"cimd"` uses only a document (`clientMetadataUrl`, or supergateway's own), and
`"dcr"` only registration. A sign-in already made keeps refreshing as the client
it was made with, whichever way that was.

## supergateway's client metadata documents

Each document's URL is a client id that authorization servers have issued
grants to, so it is kept forever, under these rules:

- A published version (`v1/client.json`) only ever gains things: new
  redirects, grant types, or display fields. Nothing a release that uses it
  needs is ever removed or changed.
- Every version stays published. The workflow
  (`.github/workflows/client-metadata.yaml`) deploys all of
  `docs/oauth/v*/client.json` at once, never only the latest.
- A change that would break a release using a version goes into a new one
  (`v2/client.json`), used by new releases. A sign-in keeps refreshing as the
  client it was issued to, so grants made with `v1` stay on `v1`.
- No custom domain may ever be set on this repository's GitHub Pages, nor on
  an organization site (`supercorp-ai.github.io`). GitHub would then redirect
  the `github.io` URLs, and authorization servers don't follow redirects when
  they fetch a client document: every shipped release's sign-in would break.
  After each deployment the workflow checks that every URL answers 200 itself,
  with its own document.
- The organization (`supercorp-ai`) and the repository (`supergateway`) are
  never renamed, and the repository never made private: either takes the
  documents off their URLs.
- No other workflow may deploy this repository's GitHub Pages unless what it
  deploys includes every `docs/oauth/v*/client.json` at its path. A deployment
  replaces the whole site.
- An organization policy that turns GitHub Pages off breaks every release's
  sign-in where the document is used.

GitHub Pages is on for this repository with the source "GitHub Actions", and
the `github-pages` environment deploys from `main` only.
