---
"@vivari/core": patch
---

A pnpm bin run through its `node_modules/.bin` shim sees the `NODE_PATH` the shim exports, as it does in Node: pnpm's hoisted `node_modules/.pnpm/node_modules`, ahead of a `NODE_PATH` already set. The loader runs the `.js` a shell shim execs without the shim, and dropped that export, so a package that only resolves through it was missing. Tailwind CSS resolves `@import "tailwindcss"` through `NODE_PATH`, so a Nuxt UI project whose `tailwindcss` comes from `@nuxt/ui`'s peer, such as [atidone](https://github.com/atinux/atidone), failed every page of `nuxt dev` with "Can't resolve 'tailwindcss'".
