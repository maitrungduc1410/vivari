---
"@vivari/core": patch
---

A port can be listened on once per address family, as in Node: a server on `::1` beside one on `127.0.0.1` at the same port listens instead of failing with `EADDRINUSE`. devframe, which Nuxt DevTools uses, listens on `localhost` and then binds the same port on the other loopback address, so `nuxt dev` with DevTools on failed to start (`DF0052`). Every dial to the port still reaches the first server, which is where such a second server forwards its requests anyway. A second server in a family the port already has, or beside a dual-stack `::` server, still fails with `EADDRINUSE`. If the first server closes while the second stays open, the second takes the port over, so a dial still reaches it.
