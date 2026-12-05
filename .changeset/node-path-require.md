---
"@vivari/core": patch
---

`require()` searches the directories in `NODE_PATH` after the `node_modules` chain, as Node does, including the `NODE_PATH` a pnpm `.bin` shim exports before it runs its bin. Before, the variable was set but only tools that read it themselves saw it, so a plain `require()` of a package reachable only from pnpm's hoisted `node_modules/.pnpm/node_modules` failed.
