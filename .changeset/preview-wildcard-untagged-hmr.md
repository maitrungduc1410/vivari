---
"@vivari/core": patch
---

On a wildcard preview origin without a tag (`<token>--<port>.<domain>`), the preview's WebSocket and EventSource shims now read the port from the hostname. They required the `-vv` tag, so HMR sockets went to port 0 and a Nuxt or Vite preview needed a manual reload after every save. The install panel's request count also keeps moving now: it comes from the kernel as data instead of the terminal spinner, which npm's own TTY spinner kept clearing. And a process serving on a UNIX socket, such as Nitro's dev worker, is no longer reported as stalled.
