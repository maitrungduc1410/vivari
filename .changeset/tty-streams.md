---
"@vivari/core": patch
---

Prompts under `npm run` work. `tty.ReadStream` and `tty.WriteStream` are real streams now, as in Node: they were plain objects, so `@clack/core`'s prompt (under consola, which Nuxt 4 uses to ask about telemetry) failed on `dest.on is not a function` when it piped stdin into `new tty.WriteStream(0)`, and every request to `nuxt dev` answered 500. And a child spawned with `stdio: 'inherit'` now receives the keys its parent's terminal gets while it runs, as it would by sharing fd 0: under `npm run dev` the keys stopped at npm and the prompt could not be answered. `npx` and the `pip`/`pytest` wrappers had the same gap. Enter reaches a raw-mode reader as `\r` (readline's `return`) and a cooked one as `\n`: the shell used to turn every `\r` into `\n`, so a yes/no prompt read Enter as a cursor key, flipped its answer and never submitted.
