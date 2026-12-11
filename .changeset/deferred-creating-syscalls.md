---
"@vivari/core": patch
---

Filesystem: with `BootOptions.deferRestoreRoots`, the syscalls that create an entry inside a project that has not been opened yet now find their directory. `writeFile` of a new file, `mkdir`, `symlink`, `link`, and a truncating `open` used to fail with ENOENT because a deferred subtree has no inode in the tab until `restoreRoots` materializes it; they now materialize the deepest deferred ancestor first (not replaying the bytes a truncating open is about to replace), `readlink` replays a deferred symlink, and `mkdir`/`symlink`/`link` on a path that already exists in the index answer EEXIST instead of creating a second inode beside it.
