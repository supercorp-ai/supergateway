// Module hooks for the release soak (registered by published-package.mjs):
// `supergateway` and `supergateway/...` resolve to the installed public
// package, as a dependent's would, and nothing may load from the checkout's
// own build, so a test that slipped past the redirect fails instead of
// quietly soaking the repo.
let parentURL
let installed
let checkoutBuild

export function initialize(data) {
  ;({ parentURL, installed, checkoutBuild } = data)
}

export async function resolve(specifier, context, next) {
  const own =
    specifier === 'supergateway' || specifier.startsWith('supergateway/')
  const result = await next(
    specifier,
    own ? { ...context, parentURL } : context,
  )
  if (own && !result.url.startsWith(installed))
    throw new Error(
      `${specifier} resolved to ${result.url}, not the published package`,
    )
  if (result.url.startsWith(checkoutBuild))
    throw new Error(
      `${result.url} is the checkout's build; the soak imports the published package`,
    )
  return result
}
