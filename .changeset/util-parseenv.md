---
"@vivari/core": minor
---

Runtime: a `.env` file is now parsed by Node's own rules, from one implementation. `node:util`
exported `parseEnv` but nothing implemented its binding, so `util.parseEnv` was a function that
threw `binding.parseEnv is not a function` the moment it was called — and Nitro v3's c12 reads
`nodeUtil.parseEnv` once, falling back to the `dotenv` package only when the value is FALSY, so a
Vite 8 + `nitro/vite` project with a `.env` died before its dev server printed a URL. Now
`util.parseEnv` works, `process.loadEnvFile()` exists (Node's precedence rule: a variable already
in the environment wins over the file), and `node --env-file` uses the same parser instead of its
own, weaker one. The parser is a port of Node's `Dotenv::ParseContent`, so its quirks are the
contract: `\n` is the only escape and only inside double quotes, `${VAR}` is not expanded, and a
line without `=` is dropped rather than reported.
