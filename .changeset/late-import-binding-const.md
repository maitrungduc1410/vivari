---
"@vivari/core": patch
---

A module that imports a `const` export whose value is `undefined` (for example `export const win = typeof window !== "undefined" ? window : undefined`) no longer runs on the slow live-binding path. Since the previous fix it did, and calls inside it could be about 100 times slower.
