---
"@vivari/core": patch
---

`.ts` files written without semicolons now run under `bun` and `node --experimental-strip-types`. A non-null `!` at the end of a line is removed (and a file whose only TypeScript is that `!` is now stripped at all), a destructuring rename (`const { a: b } = …`) is kept instead of being cut to `{ a }`, and a type annotation, `type` alias or `interface` ends at the line break instead of swallowing the next statement (#74).
