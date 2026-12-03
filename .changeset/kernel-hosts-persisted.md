---
"@vivari/core": patch
---

The Service Worker remembers which windows host a kernel across a restart. Chrome stops an idle Service Worker after about 30 seconds, and the restarted one had forgotten every kernel host, so a popped-out preview whose app had rewritten its URL to `/` was again taken for one: reloading it after a pause sent its requests to itself and answered "Preview timed out". The hosts are now stored with the Service Worker's other settings, and a remembered window that has since closed is dropped.
