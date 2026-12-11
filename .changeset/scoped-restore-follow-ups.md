---
"@vivari/core": patch
---

Filesystem: inside a deferred project that has not been opened yet, creating a name now works. A write, an `open` with `O_CREAT` or `O_TRUNC`, a non-recursive `mkdir`, a `symlink` or a `link` replays the deferred parent directory first instead of failing with `ENOENT`, and `readlink` replays the link. An existing deferred name keeps its POSIX answer (`EEXIST` for `mkdir`, `symlink`, `link` and an `O_EXCL` open), and a rename onto a deferred directory replays it first so none of its old children stay deferred under the new one.
