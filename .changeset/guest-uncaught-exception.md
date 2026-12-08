---
"@vivari/core": patch
---

`process.on('uncaughtException')` now fires in a guest for a synchronous throw in the main module, `uncaughtExceptionMonitor` and `process.setUncaughtExceptionCaptureCallback()` work as in Node, and `process.exit()` inside a handler exits with its code. A throwing HTTP request handler is now an uncaught exception instead of a 400 sent to the client, so a server with no handler exits 1, as on Node.
