---
"@vivari/core": minor
---

Bun's full-stack dev server works in the VM, enough to run Hamur's `hamur dev` (#75). An `.html` import in a Bun process is an `HTMLBundle`, and a `Bun.serve` route holding one serves the page with its scripts and stylesheets bundled, using the `[serve.static]` plugins and `define` from the bunfig passed with `--config`. HMR is not implemented and says so; an edit shows on the next request. `Bun.build` gains `sourcemap` (line-level), `metafile`, CSS, `naming.chunk`/`naming.asset` and single-entry `splitting` (import() targets inlined, with a warning), and resolves import cycles the way the runtime does. `Bun.spawn` now honours `stdin`/`stdout`/`stderr`/`stdio` with Bun's defaults, so an inherited child's output reaches the terminal. The Hamur template is no longer experimental.
