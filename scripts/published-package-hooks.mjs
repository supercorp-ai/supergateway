// Module hooks for the release soak (registered by published-package.mjs):
// `supergateway` and `supergateway/...` resolve to the installed public
// package, as a dependent's would, and nothing may load from the checkout's
// own build, so a test that slipped past the redirect fails instead of
// quietly soaking the repo.

// Whether the specifier is the package's, and the context to resolve it in.
export function redirect(specifier, context, { parentURL }) {
  const own =
    specifier === 'supergateway' || specifier.startsWith('supergateway/')
  return { own, context: own ? { ...context, parentURL } : context }
}

// Throws if what resolved is not what the soak may load.
export function check(specifier, own, url, { installed, checkoutBuild }) {
  if (own && !url.startsWith(installed))
    throw new Error(
      `${specifier} resolved to ${url}, not the published package`,
    )
  if (url.startsWith(checkoutBuild))
    throw new Error(
      `${url} is the checkout's build; the soak imports the published package`,
    )
}

// module.register() (Node 20, which has no registerHooks): async hooks.
let data
export function initialize(given) {
  data = given
}
export async function resolve(specifier, context, next) {
  const { own, context: given } = redirect(specifier, context, data)
  const result = await next(specifier, given)
  check(specifier, own, result.url, data)
  return result
}
