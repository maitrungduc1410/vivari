---
"@vivari/core": patch
---

Ctrl-C at an idle Python `>>>` now raises `KeyboardInterrupt` and shows a fresh prompt instead of ending the interpreter, and it interrupts `input()` too. A caught signal ends a blocking stdin read with `EINTR`, as `read(2)` does.
