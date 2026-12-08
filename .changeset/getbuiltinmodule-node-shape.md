---
"@vivari/core": patch
---

`process.getBuiltinModule(id)` follows Node: a non-string `id` throws `ERR_INVALID_ARG_TYPE`, internal modules and bare scheme-only names (`sqlite`) answer `undefined`, and a patched `Module._load` no longer sees the call. In a bun process it also answers `bun` and `bun:*`, as Bun does. `fs.writeFileSync` on a closed fd reports `EBADF: bad file descriptor, write` instead of a failed `open` of the fd number, and `ERR_INVALID_ARG_TYPE` messages show the value they got (`Received type number (42)`), as Node's do.

`node:test` is available: Node's own test runner is vendored, so `node file.test.js` runs `describe`/`it`, hooks, mocks and the spec reporter exactly as Node does (`node --test`, coverage and `mock.module()` are not supported). `util.inspect` past its depth labels objects as Node does (`[Object: null prototype]`, `{}` for an empty one).
