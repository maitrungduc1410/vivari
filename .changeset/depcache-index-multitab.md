---
"@vivari/core": patch
---

The dependency cache's index (`vv-depcache/`) is shared by every tab on an origin, and two tabs installing at once could erase each other's entries, so a cached `node_modules` was reinstalled from scratch. Each change now re-reads the index and writes it back under a Web Lock, and a lookup sees a snapshot another tab saved without a reload.
