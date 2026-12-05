---
"@vivari/core": patch
---

`@libsql/client` opens local `file:` and `:memory:` databases, on the SQLite node:sqlite gives the VM. libsql's native addon has no wasm32 build, so its first import failed with "Neon: unsupported Linux architecture: wasm32": drizzle's `drizzle-orm/libsql`, and NuxtHub's default SQLite database in `nuxt dev`, crashed the server before it served a page ("worker exited with code 1"). libsql's own JavaScript, and everything above it, runs unchanged. Embedded replicas (`syncUrl`), encryption, `authorizer()` and `loadExtension()` need libSQL's engine and throw an error that says so.
