---
"@vivari/core": patch
---

A preview served under a sub-path no longer gets its prefix twice when the guest redirects to the bare `/preview/<port>/…` path itself: that part is replaced by the real prefix.
