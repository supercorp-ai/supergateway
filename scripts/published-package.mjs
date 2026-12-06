// node --import ./scripts/published-package.mjs: imports of `supergateway`
// get the published package installed by install-soak-artifact.mjs (its
// SUPERGATEWAY_TEST_ENTRY), not the checkout. Set in NODE_OPTIONS, so every
// process a test starts, such as tests/helpers/api-start.mjs, gets it too.
import * as module from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { check, redirect } from './published-package-hooks.mjs'

const entry = process.env.SUPERGATEWAY_TEST_ENTRY
if (!entry)
  throw new Error('SUPERGATEWAY_TEST_ENTRY names no installed package')
// <prefix>/node_modules/supergateway/dist/index.js
const prefix = resolve(entry, '../../../..')
const url = (path) => pathToFileURL(path).href
const data = {
  // Resolving from inside the prefix finds its node_modules/supergateway
  // through the package's exports, like any dependent.
  parentURL: url(resolve(prefix, 'dependent.mjs')),
  installed: url(resolve(prefix, 'node_modules/supergateway')) + '/',
  checkoutBuild: url(fileURLToPath(new URL('../dist', import.meta.url))) + '/',
}
// registerHooks where Node has it (22.15+): Node 26 deprecates register(), and
// its warning on stderr would fail the tests that the library stays quiet.
if (module.registerHooks)
  module.registerHooks({
    resolve(specifier, context, next) {
      const { own, context: given } = redirect(specifier, context, data)
      const result = next(specifier, given)
      check(specifier, own, result.url, data)
      return result
    },
  })
else module.register('./published-package-hooks.mjs', import.meta.url, { data })
