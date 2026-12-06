---
"@vivari/core": minor
---

`vivari.fs.watch()` and the `fs-change` event now see writes made by processes in the VM (`npm install`, a build, a dev server), not only the page's own writes. Events arrive in batches about every 16 ms, with each path reported once per batch (`"rename"` wins over `"change"`). A recursive `mkdir` reports every directory it creates, and restoring a snapshot reports its root (#76).

New `vivari.fs.flush({ includeCache? })` waits until the OPFS mirror holds every write made so far, so a reload right after it restores them. It resolves with `{ persisted, files, bytes, cachePending }`. Package-manager caches are left out unless `includeCache` is set, and `persisted` is `false` when the instance has no persistence (#77).
