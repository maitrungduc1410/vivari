---
"@vivari/core": patch
---

`fs.writeFileSync(fd, string)`, which `FileHandle.writeFile` calls, writes to the fd, as Node does: it opened a file named after the fd at the root instead, so pnpm, which writes `pnpm-lock.yaml` through a `FileHandle`, left every lockfile empty. And `process.getBuiltinModule(id)` (Node 22.3) exists: Nitro 3, which Nuxt 5 runs on, reaches `node:fs` and `node:url` through it, and every page answered 500 ("process.getBuiltinModule is not a function").
