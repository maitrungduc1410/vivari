---
"@vivari/core": minor
---

Bun HTML routes get real hot module replacement. With `development.hmr`, `import.meta.hot` works as in Bun (`accept`, `data`, `dispose`, the `bun:` events): an edit is rebuilt and the changed modules are swapped into the open page, stylesheets swap in place, and the page reloads only when nothing accepts the update. React Fast Refresh is not implemented. A page whose update cannot be applied (for example an update chunk that fails to load) reloads instead of silently keeping the old code, and a page served under the preview's `/preview/<port>/` path fetches its update chunks under that prefix even when its script is named root-absolute. The HMR socket is no longer closed by the server's HTTP `idleTimeout`, so later edits still reach the page, and update chunks are served with or without the preview prefix.
