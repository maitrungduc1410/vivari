---
"@vivari/core": patch
---

`timeout.refresh()` no longer brings back a timer that `clearTimeout()` cleared, matching Node. A socket's `setTimeout(0)` used to undo itself on the next write, so an idle timeout could close a socket that had turned it off.
