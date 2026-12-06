---
"@vivari/core": patch
---

Bun projects get further in the VM, found by running the Hamur framework:

- `.ts`/`.tsx` files are transpiled by a real parser (a vendored Sucrase), with the old type stripper as a fallback. Many constructs it got wrong now run, among them types inside a template literal's `${}`, `a < b ? x : a > b`, `this:` parameters and inline `type` imports.
- A program with a `#!/usr/bin/env bun` shebang runs under `bun` when executed directly or from an npm script, and `process.execPath` in a bun process is `/bin/bun`.
- An ES module that imports from a module still evaluating (an import cycle) now reads those imports lazily from the start, instead of failing later with `Cannot access 'x' before initialization` from a function another module already took.
- A bun process resolves package `exports` with the `"bun"` condition first, as Bun does.
- `bun --config=<file>` is accepted, `bun install --ignore-scripts` is passed on to npm, and a script that ends with `process.exit(code)` after a top-level `await` no longer prints `bun: Error: process.exit called`.
