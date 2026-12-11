---
"@vivari/core": patch
---

A module namespace, from `import * as ns` or `import()`, has no `__esModule` and its `Symbol.toStringTag` is "Module", as in Node: it was the module's exports object, which carries the flag for CommonJS interop. vite-node reads `__esModule` on a namespace's `default` and then uses that object in place of the module, so with zod 4, whose default export is its `z` namespace, `import { z } from 'zod'` was undefined and every Nuxt page that used zod on the server answered 500. `require()` of an ES module still carries the flag, as Node's `require(esm)` does.
