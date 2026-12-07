---
"@vivari/core": patch
---

`Bun.serve`'s server has `timeout(request, seconds)`, which sets the idle timer of the request's socket, as in Bun. Hamur's dev server calls it before streaming `/_hamur/logs`, which answered 500 without it.
