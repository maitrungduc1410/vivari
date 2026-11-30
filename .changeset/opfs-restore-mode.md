---
"@vivari/core": patch
---

A reload keeps a file's permission bits. Restoring the VFS from OPFS recreated each entry with the create-time default mode, so a script made executable with `chmod +x` came back as `0o644` and `access(X_OK)` then failed on it. The restore now reapplies the mode the mirror recorded.
