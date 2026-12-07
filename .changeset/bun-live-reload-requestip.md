---
"@vivari/core": patch
---

`Bun.serve` HTML routes with `development.hmr` now live-reload the page on an edit, over a WebSocket at `/_bun/hmr` (module state is not kept and `import.meta.hot` is still undefined). `server.requestIP(req)` returns the peer of the socket the request came in on, `{ address, family, port }`, instead of `null`, and `null` only for a `Request` the server did not receive.
