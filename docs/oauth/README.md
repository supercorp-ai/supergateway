# Signing in to remote servers

## Which client supergateway signs in as (`registration`)

An authorization server only lets known clients sign users in. With
`registration` left out (`"auto"`), supergateway uses the first of these that
works:

1. The client you registered yourself, when `clientId` is set.
2. A client metadata document, where the server says it takes one
   (`client_id_metadata_document_supported`): the one at `clientMetadataUrl`,
   or else supergateway's own,
   `https://supercorp-ai.github.io/supergateway/oauth/client.json`
   ([client.json](client.json)). supergateway's own covers signing in in the
   browser with the default callback, `http://localhost:<any port>/callback`,
   or `callbackHost` `127.0.0.1` or `::1`. A device login, or a `redirectUrl`
   elsewhere, skips it.
3. A client it registers itself (dynamic client registration), kept in the
   token directory and reused.

`"cimd"` uses only a document (`clientMetadataUrl`, or supergateway's own), and
`"dcr"` only registration. A sign-in already made keeps refreshing as the client
it was made with, whichever way that was.
