---
"@vivari/core": patch
---

Runtime: `util.parseEnv` now matches Node on the cases a fuzz against Node found: an indented `#` line after an unquoted value is a comment, keys are ordered by code point (UTF-8 byte order) rather than UTF-16 code unit, and the result is a null-prototype object that keeps `__proto__` as an ordinary key. `node --env-file` given several files now lets the later file win between files, as Node does, while the starting environment still wins over all of them.
