---
"@vivari/core": minor
---

New `BootOptions.commands` installs your own programs on `/bin` on every boot (`/bin` is rebuilt each boot, so writing there yourself did not survive a reload). A name that is already a built-in makes `boot()` reject unless the entry says `{ source, override: true }`. `/bin` also gains `grep`, `head`, `tail`, `wc`, `touch`, `cp` and `mv` (#78).

New `vivari.ensureDeps(dir)` restores a missing `node_modules` from the dependency cache and reports `present`, `restored` or `missing`. `vivari.exportDeps(dir)` packs `node_modules` with the keys a later boot looks it up under, and `BootOptions.depCacheManifest` points the kernel at your own hosted snapshots, so every user gets a pinned tree without installing (#79).
