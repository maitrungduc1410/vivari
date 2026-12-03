---
"@vivari/core": patch
---

A preview request started by a window that hosts no kernel now goes to the window that does. A popped-out preview whose app rewrote its URL to the bare path (a router with base `/`) passed for a kernel window, so a navigation it started back into `/preview/<port>/` was sent to itself and answered "Preview timed out".
