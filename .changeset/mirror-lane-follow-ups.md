---
"@vivari/core": patch
---

Filesystem: `fs.flush({ includeCache: true })` no longer returns with cache files still queued when a page-hide flush overlaps it (before the mirror lane it could hang instead). Mirror-lane crash replay no longer applies a stale directory delete over files another tab wrote under that directory after the crash. Debugger: a script whose registration fails part way no longer shares its id with the next evaluated script.
