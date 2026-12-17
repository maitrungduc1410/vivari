---
"@vivari/core": patch
---

An import now sees a value that its module assigns after the importer has linked. Servers bundled with Rolldown export names that an `init()` call fills in later, and crashed at startup with `TypeError: undefined is not a function`.
