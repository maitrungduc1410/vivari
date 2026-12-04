---
"@vivari/core": minor
---

`Vivari.boot({ depCache: false })` turns the dependency cache off: no `node_modules` snapshot is packed into OPFS after an install, none is restored, and `vv-depcache/` is not created. For an embedder that restores `node_modules` itself, the cache was pure cost: after every install with a new lockfile it packed the whole tree, a store kept inside `node_modules` included (591 MB for a Nuxt starter with `@nuxt/ui` under pnpm), into a blob the embedder never had read back. On by default, as before.
