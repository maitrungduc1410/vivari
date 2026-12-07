---
"@vivari/core": minor
---

The VM's `sh` now expands words like a POSIX shell: `$VAR` and the `${...}` operators, `$?`, positional parameters, `$(...)` and backticks, field splitting and globs. A `#` inside quotes or a word no longer starts a comment, and backslash escapes work. This reaches every `npm run` script, `child_process` with `shell: true`, and `Bun.$`. Also fixes `node -e code a b`, which treated `a` as a script path.
