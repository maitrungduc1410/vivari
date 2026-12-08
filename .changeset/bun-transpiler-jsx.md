---
"@vivari/core": patch
---

`Bun.Transpiler` and the JSX comment pragmas now behave like real Bun. `transformSync()` uses the automatic runtime by default and emits no `jsxDEV` import unless `autoImportJSX` is set, its `tsconfig` option selects classic JSX, and `scanImports()` reports the `react/jsx-dev-runtime` and `react` entries Bun adds for a JSX file. `@jsxRuntime`, `@jsxImportSource`, `@jsx` and `@jsxFrag` comments are read in `bun run` and `Bun.build`. The `bun-react` template now passes its tsconfig to `Bun.Transpiler`; projects created from the earlier template need the same one-line change.
