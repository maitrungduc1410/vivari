---
"@vivari/core": patch
---

`Bun.spawn` and `Bun.spawnSync` with a program that does not exist throw the error real Bun throws, with its `code`, `errno`, `path` and (for a path) `syscall`. A bare name is looked up on the child's `env.PATH` and a relative path against its `cwd`, so a program that would run is no longer refused.
