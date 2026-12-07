---
"@vivari/core": patch
---

`sh` applies redirects left to right like POSIX (`>&2`, `1>&2`, `2>&1 > f`), builtins honour redirects and pipes (`: > f`, `pwd | cat`), and `process.chdir` throws Node's `ENOENT`/`ENOTDIR` for a missing directory, so `cd nope || …` takes the right branch.
