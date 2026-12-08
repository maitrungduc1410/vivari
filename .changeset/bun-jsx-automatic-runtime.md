---
"@vivari/core": patch
---

Bun processes and `Bun.build` now compile JSX the way real Bun does: the automatic runtime (`react/jsx-dev-runtime`, or `react/jsx-runtime` in production) unless `tsconfig.json` says `"jsx": "react"`, which stays classic and honours `jsxFactory`. A React component file without `import React` used to build and then fail in the browser with `React is not defined`. Node processes keep the classic default.
