# @vivari/core

From 1.1.0 on, entries are generated from [changesets](https://github.com/changesets/changesets). `@vivari/core` and `@vivari/react` are released together under the same version.

## 1.14.2

### Patch Changes

- [#111](https://github.com/maitrungduc1410/vivari/pull/111) [`2f24ba1`](https://github.com/maitrungduc1410/vivari/commit/2f24ba18fc93561e372a600f5e26a16af49cee3e) Thanks [@kele23](https://github.com/kele23)! - The SDK's types now compile in a program that loads `@types/node` 26, and `for await (const chunk of proc.output)` still compiles on TypeScript 5.x. `OutputStream` is now an intersection, `ReadableStream<string> & { text(); [Symbol.asyncIterator]() }`, instead of an interface extending `ReadableStream`: as an interface, redeclaring the iterator conflicts with Node 26's `ReadableStreamAsyncIterator` (TS2430), and leaving it out drops iteration on TypeScript 5.x without the `DOM.AsyncIterable` lib (TS2504). The type's name and use are unchanged.

## 1.14.1

### Patch Changes

- [`daddfcb`](https://github.com/maitrungduc1410/vivari/commit/daddfcbf066894b981dec3dccda66684e71c234c) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - A module that imports a `const` export whose value is `undefined` (for example `export const win = typeof window !== "undefined" ? window : undefined`) no longer runs on the slow live-binding path. Since the previous fix it did, and calls inside it could be about 100 times slower.

- [#109](https://github.com/maitrungduc1410/vivari/pull/109) [`55b3c96`](https://github.com/maitrungduc1410/vivari/commit/55b3c96573685ded94f13e0963f545c9bc1dc5d9) Thanks [@onmax](https://github.com/onmax)! - An import now sees a value that its module assigns after the importer has linked. Servers bundled with Rolldown export names that an `init()` call fills in later, and crashed at startup with `TypeError: undefined is not a function`.

## 1.14.0

### Minor Changes

- [#101](https://github.com/maitrungduc1410/vivari/pull/101) [`5e862d3`](https://github.com/maitrungduc1410/vivari/commit/5e862d391b66f873b462f331ba7433cca244215c) Thanks [@kele23](https://github.com/kele23)! - Filesystem: opt-in `BootOptions.mirrorLane` persists VFS file bodies through an append-only journal in a dedicated worker instead of a per-file `createSyncAccessHandle → truncate → write → flush → close` on the FS worker's thread. The FS thread only appends to one journal handle; the lane fsyncs the journal once per drain and rebuilds the per-path OPFS files afterwards, so per-file fsync is traded for one journal fsync per drain (a tab crash is safe either way; an OS/power loss can drop the last drain's bodies, where the direct path fsynced each file) — measured in an embedding app on Chrome 156: a 200 × 3 KiB project write drops from ~1.0 s to ~16 ms on the FS thread, and 1 000 edits from ~4.3 s to ~0.1 s. The lane serializes all journal/state mutations and its flush is single-flight, materializes the pending operations in order, and the manifest is only rewritten after a successful lane flush, so the index never names a body that exists only in the journal. A journal left by a crashed tab is replayed before the VFS restore, guarded against newer direct-path writes (a record is skipped when the index no longer lists its path or the OPFS body is newer), and a boot that does not use the lane discards it. A lane that cannot start — a second tab owns the `vv-vfs-journal` Web Lock, private mode, no worker support, or no answer within 5 s — is terminated and the tab mirrors directly; a lane failure after startup is contained the same way, with every path it had accepted since its last successful flush re-queued onto the direct path.

- [#100](https://github.com/maitrungduc1410/vivari/pull/100) [`6d98cbb`](https://github.com/maitrungduc1410/vivari/commit/6d98cbb7d81459a3faa7358888418c039481137a) Thanks [@kele23](https://github.com/kele23)! - Filesystem: the boot restore can be scoped. `BootOptions.deferRestoreRoots` names project roots whose persisted entries stay in the OPFS mirror, and `KernelBridge.restoreRoots([root])` (the new `vv-restore-roots` request) replays one of them into the VFS when that project is opened, resolving with the number of entries replayed; `BootOptions.deferCacheFiles` does the same per FILE for the package-manager caches, replaying a body on the first syscall that reads it. A tab therefore pays RAM, boot time and OPFS traffic for the projects it opens instead of for every project on the origin.
  
  Deferred entries stay in the shared index (so other tabs keep merging into it), and every syscall that would otherwise not know a body exists is answered from that index: existence is a probe, `readdir` materializes the directory inode and merges the names still deferred, a truncating write never replays old bytes, a rename materializes the whole subtree it moves (and the destination's parent), `rmdir` reports `ENOTEMPTY` rather than deleting a directory whose bodies are only deferred, and deleting a deferred entry drops the OPFS copy instead of reading it. A replay that loses a race with a newer write or a delete is discarded instead of overwriting it, and a lazily replayed file keeps the mode the manifest recorded. Both hydrations run under the `vv-vfs-manifest` Web Lock, so opening a project in one tab cannot hold a sync access handle on the index while another tab replaces it.

- [#102](https://github.com/maitrungduc1410/vivari/pull/102) [`98ce202`](https://github.com/maitrungduc1410/vivari/commit/98ce2027b7bbf49f424975248957a665590452d2) Thanks [@kele23](https://github.com/kele23)! - Debugger: breakpoints, stepping and `evaluateOnCallFrame` now reach Vite SSR/backend modules — code the ModuleRunner evaluates through `new AsyncFunction`, which never passes the require loader. Under `VV_DEBUG` the runtime patches the intrinsic AsyncFunction constructor before the entry loads and remaps lines through each module's inline source map, so breakpoints bind on the original `.ts` source and rebind across HMR re-evals; `new Function` / `vm.compileFunction` bodies naming a project `sourceURL` are covered too. Lines remap, identifier names do not yet; nothing installs without `VV_DEBUG`.

### Patch Changes

- [#98](https://github.com/maitrungduc1410/vivari/pull/98) [`c291fbc`](https://github.com/maitrungduc1410/vivari/commit/c291fbc92dfcd14705e8fa47290b2d7603a7f2f0) Thanks [@atinux](https://github.com/atinux)! - A module namespace, from `import * as ns` or `import()`, has no `__esModule` and its `Symbol.toStringTag` is "Module", as in Node: it was the module's exports object, which carries the flag for CommonJS interop. vite-node reads `__esModule` on a namespace's `default` and then uses that object in place of the module, so with zod 4, whose default export is its `z` namespace, `import { z } from 'zod'` was undefined and every Nuxt page that used zod on the server answered 500. `require()` of an ES module still carries the flag, as Node's `require(esm)` does.

- [`0e9be86`](https://github.com/maitrungduc1410/vivari/commit/0e9be86e168b11ae2fd0a29b2b3639b009f24681) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Filesystem: `fs.flush({ includeCache: true })` no longer returns with cache files still queued when a page-hide flush overlaps it (before the mirror lane it could hang instead). Mirror-lane crash replay no longer applies a stale directory delete over files another tab wrote under that directory after the crash. Debugger: a script whose registration fails part way no longer shares its id with the next evaluated script.

- [`2593192`](https://github.com/maitrungduc1410/vivari/commit/2593192a7544d1211fd9b0b77b205ab12ff35a87) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Filesystem: inside a deferred project that has not been opened yet, creating a name now works. A write, an `open` with `O_CREAT` or `O_TRUNC`, a non-recursive `mkdir`, a `symlink` or a `link` replays the deferred parent directory first instead of failing with `ENOENT`, and `readlink` replays the link. An existing deferred name keeps its POSIX answer (`EEXIST` for `mkdir`, `symlink`, `link` and an `O_EXCL` open), and a rename onto a deferred directory replays it first so none of its old children stay deferred under the new one.

- [#99](https://github.com/maitrungduc1410/vivari/pull/99) [`79a6014`](https://github.com/maitrungduc1410/vivari/commit/79a60148a43c2a84cf56b3eb4b207922a71ac548) Thanks [@atinux](https://github.com/atinux)! - A preview's POST reaches the guest server with the `Origin` a browser would send it. The browser adds `Origin` to a fetch after the Service Worker, so the guest got none, and a form navigation's carried the page's origin, not the guest's (`127.0.0.1:<port>`): servers that check it refused every form and action from their own page, as `@nuxthub/functions` did ("Cross-site requests to server functions are forbidden"). A request from the preview's own pages now carries the guest's own origin; one from another site keeps that site's.

## 1.13.3

### Patch Changes

- [`1fa5686`](https://github.com/maitrungduc1410/vivari/commit/1fa568675c56fe5ac6b39687a1227abeb5cf8ce8) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `process.getBuiltinModule(id)` follows Node: a non-string `id` throws `ERR_INVALID_ARG_TYPE`, internal modules and bare scheme-only names (`sqlite`) answer `undefined`, and a patched `Module._load` no longer sees the call. In a bun process it also answers `bun` and `bun:*`, as Bun does. `fs.writeFileSync` on a closed fd reports `EBADF: bad file descriptor, write` instead of a failed `open` of the fd number, and `ERR_INVALID_ARG_TYPE` messages show the value they got (`Received type number (42)`), as Node's do.
  
  `node:test` is available: Node's own test runner is vendored, so `node file.test.js` runs `describe`/`it`, hooks, mocks and the spec reporter exactly as Node does (`node --test`, coverage and `mock.module()` are not supported). `util.inspect` past its depth labels objects as Node does (`[Object: null prototype]`, `{}` for an empty one).

## 1.13.2

### Patch Changes

- [#95](https://github.com/maitrungduc1410/vivari/pull/95) [`a859b66`](https://github.com/maitrungduc1410/vivari/commit/a859b66117a5cd78352d3deee625e9cb3508c8d4) Thanks [@atinux](https://github.com/atinux)! - `fs.writeFileSync(fd, string)`, which `FileHandle.writeFile` calls, writes to the fd, as Node does: it opened a file named after the fd at the root instead, so pnpm, which writes `pnpm-lock.yaml` through a `FileHandle`, left every lockfile empty. And `process.getBuiltinModule(id)` (Node 22.3) exists: Nitro 3, which Nuxt 5 runs on, reaches `node:fs` and `node:url` through it, and every page answered 500 ("process.getBuiltinModule is not a function").

## 1.13.1

### Patch Changes

- [`c399c3b`](https://github.com/maitrungduc1410/vivari/commit/c399c3bd14fc1ea811fa7fa336e966f1a87a26e7) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Runtime: `util.parseEnv` now matches Node on the cases a fuzz against Node found: an indented `#` line after an unquoted value is a comment, keys are ordered by code point (UTF-8 byte order) rather than UTF-16 code unit, and the result is a null-prototype object that keeps `__proto__` as an ordinary key. `node --env-file` given several files now lets the later file win between files, as Node does, while the starting environment still wins over all of them.

## 1.13.0

### Minor Changes

- [#91](https://github.com/maitrungduc1410/vivari/pull/91) [`5637698`](https://github.com/maitrungduc1410/vivari/commit/563769800fe3a0ceacb9931b4732143975889bb4) Thanks [@kele23](https://github.com/kele23)! - Runtime: a `.env` file is now parsed by Node's own rules, from one implementation. `node:util` exported `parseEnv` but nothing implemented its binding, so `util.parseEnv` was a function that threw `binding.parseEnv is not a function` the moment it was called, and Nitro v3's c12 reads `nodeUtil.parseEnv` once, falling back to the `dotenv` package only when the value is FALSY, so a Vite 8 + `nitro/vite` project with a `.env` died before its dev server printed a URL. Now `util.parseEnv` works, `process.loadEnvFile()` exists (Node's precedence rule: a variable already in the environment wins over the file), and `node --env-file` uses the same parser instead of its own, weaker one. The parser is a port of Node's `Dotenv::ParseContent`, so its quirks are the contract: `\n` is the only escape and only inside double quotes, `${VAR}` is not expanded, and a line without `=` is dropped rather than reported.

## 1.12.0

### Minor Changes

- [`403d5af`](https://github.com/maitrungduc1410/vivari/commit/403d5af13a725238531ad57b1d3a4327e35b7879) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Bun HTML routes with `development.hmr` now hot-swap React components with their state through React Fast Refresh, with no `import.meta.hot.accept()` needed. A module whose exports are all components takes its own update, a changed hook signature remounts the component, and a module that gains a non-component export reloads the page.

### Patch Changes

- [`403d5af`](https://github.com/maitrungduc1410/vivari/commit/403d5af13a725238531ad57b1d3a4327e35b7879) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Bun processes and `Bun.build` now compile JSX the way real Bun does: the automatic runtime (`react/jsx-dev-runtime`, or `react/jsx-runtime` in production) unless `tsconfig.json` says `"jsx": "react"`, which stays classic and honours `jsxFactory`. A React component file without `import React` used to build and then fail in the browser with `React is not defined`. Node processes keep the classic default.

- [`403d5af`](https://github.com/maitrungduc1410/vivari/commit/403d5af13a725238531ad57b1d3a4327e35b7879) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `Bun.Transpiler` and the JSX comment pragmas now behave like real Bun. `transformSync()` uses the automatic runtime by default and emits no `jsxDEV` import unless `autoImportJSX` is set, its `tsconfig` option selects classic JSX, and `scanImports()` reports the `react/jsx-dev-runtime` and `react` entries Bun adds for a JSX file. `@jsxRuntime`, `@jsxImportSource`, `@jsx` and `@jsxFrag` comments are read in `bun run` and `Bun.build`. The `bun-react` template now passes its tsconfig to `Bun.Transpiler`; projects created from the earlier template need the same one-line change.

- [`403d5af`](https://github.com/maitrungduc1410/vivari/commit/403d5af13a725238531ad57b1d3a4327e35b7879) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `process.on('uncaughtException')` now fires in a guest for a synchronous throw in the main module, `uncaughtExceptionMonitor` and `process.setUncaughtExceptionCaptureCallback()` work as in Node, and `process.exit()` inside a handler exits with its code. A throwing HTTP request handler is now an uncaught exception instead of a 400 sent to the client, so a server with no handler exits 1, as on Node.

- [`403d5af`](https://github.com/maitrungduc1410/vivari/commit/403d5af13a725238531ad57b1d3a4327e35b7879) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - The kernel reports when a terminal's shell goes back to its prompt (`Kernel#onAwaiting`, forwarded to the page as `term-awaiting`). The studio uses it to stop showing "Installing dependencies" when a Run command finishes without starting a server, such as the Bun test template.

## 1.11.0

### Minor Changes

- [`546cc82`](https://github.com/maitrungduc1410/vivari/commit/546cc82f387276bb0d3e5fa8f38d0b006b852207) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Bun HTML routes get real hot module replacement. With `development.hmr`, `import.meta.hot` works as in Bun (`accept`, `data`, `dispose`, the `bun:` events): an edit is rebuilt and the changed modules are swapped into the open page, stylesheets swap in place, and the page reloads only when nothing accepts the update. React Fast Refresh is not implemented. A page whose update cannot be applied (for example an update chunk that fails to load) reloads instead of silently keeping the old code, and a page served under the preview's `/preview/<port>/` path fetches its update chunks under that prefix even when its script is named root-absolute. The HMR socket is no longer closed by the server's HTTP `idleTimeout`, so later edits still reach the page, and update chunks are served with or without the preview prefix.

### Patch Changes

- [`546cc82`](https://github.com/maitrungduc1410/vivari/commit/546cc82f387276bb0d3e5fa8f38d0b006b852207) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `Bun.spawn` and `Bun.spawnSync` with a program that does not exist throw the error real Bun throws, with its `code`, `errno`, `path` and (for a path) `syscall`. A bare name is looked up on the child's `env.PATH` and a relative path against its `cwd`, so a program that would run is no longer refused.

- [`546cc82`](https://github.com/maitrungduc1410/vivari/commit/546cc82f387276bb0d3e5fa8f38d0b006b852207) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - The dependency cache's index (`vv-depcache/`) is shared by every tab on an origin, and two tabs installing at once could erase each other's entries, so a cached `node_modules` was reinstalled from scratch. Each change now re-reads the index and writes it back under a Web Lock, and a lookup sees a snapshot another tab saved without a reload.

- [`546cc82`](https://github.com/maitrungduc1410/vivari/commit/546cc82f387276bb0d3e5fa8f38d0b006b852207) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Ctrl-C at an idle Python `>>>` now raises `KeyboardInterrupt` and shows a fresh prompt instead of ending the interpreter, and it interrupts `input()` too. A caught signal ends a blocking stdin read with `EINTR`, as `read(2)` does.

- [`546cc82`](https://github.com/maitrungduc1410/vivari/commit/546cc82f387276bb0d3e5fa8f38d0b006b852207) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `timeout.refresh()` no longer brings back a timer that `clearTimeout()` cleared, matching Node. A socket's `setTimeout(0)` used to undo itself on the next write, so an idle timeout could close a socket that had turned it off.

## 1.10.2

### Patch Changes

- [`a7e2f27`](https://github.com/maitrungduc1410/vivari/commit/a7e2f270ad159be89d98a6ca9a88424b1759a322) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `Bun.serve`'s server has `timeout(request, seconds)`, which sets the idle timer of the request's socket, as in Bun. Hamur's dev server calls it before streaming `/_hamur/logs`, which answered 500 without it.

## 1.10.1

### Patch Changes

- [`3b0cfb0`](https://github.com/maitrungduc1410/vivari/commit/3b0cfb0890cb56b991382702bf53d69d40dad532) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `Bun.serve` HTML routes with `development.hmr` now live-reload the page on an edit, over a WebSocket at `/_bun/hmr` (module state is not kept and `import.meta.hot` is still undefined). `server.requestIP(req)` returns the peer of the socket the request came in on, `{ address, family, port }`, instead of `null`, and `null` only for a `Request` the server did not receive.

- [`d129244`](https://github.com/maitrungduc1410/vivari/commit/d1292441bdc745860199c730e5bf3a96a789c4ae) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `sh` applies redirects left to right like POSIX (`>&2`, `1>&2`, `2>&1 > f`), builtins honour redirects and pipes (`: > f`, `pwd | cat`), and `process.chdir` throws Node's `ENOENT`/`ENOTDIR` for a missing directory, so `cd nope || …` takes the right branch.

## 1.10.0

### Minor Changes

- [`d0d5ec6`](https://github.com/maitrungduc1410/vivari/commit/d0d5ec66958fb401787ff0ffd8840913ab859be0) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - The VM's `sh` now expands words like a POSIX shell: `$VAR` and the `${...}` operators, `$?`, positional parameters, `$(...)` and backticks, field splitting and globs. A `#` inside quotes or a word no longer starts a comment, and backslash escapes work. This reaches every `npm run` script, `child_process` with `shell: true`, and `Bun.$`. Also fixes `node -e code a b`, which treated `a` as a script path.

## 1.9.0

### Minor Changes

- [`e62e6cb`](https://github.com/maitrungduc1410/vivari/commit/e62e6cb75f9a2709c11376936c4afd76911eb03b) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Bun's full-stack dev server works in the VM, enough to run Hamur's `hamur dev` ([#75](https://github.com/maitrungduc1410/vivari/issues/75)). An `.html` import in a Bun process is an `HTMLBundle`, and a `Bun.serve` route holding one serves the page with its scripts and stylesheets bundled, using the `[serve.static]` plugins and `define` from the bunfig passed with `--config`. HMR is not implemented and says so; an edit shows on the next request. `Bun.build` gains `sourcemap` (line-level), `metafile`, CSS, `naming.chunk`/`naming.asset` and single-entry `splitting` (import() targets inlined, with a warning), and resolves import cycles the way the runtime does. `Bun.spawn` now honours `stdin`/`stdout`/`stderr`/`stdio` with Bun's defaults, so an inherited child's output reaches the terminal. The Hamur template is no longer experimental.

## 1.8.0

### Minor Changes

- [`ea946f8`](https://github.com/maitrungduc1410/vivari/commit/ea946f8664125e169b08c0757a5b96da11d45a12) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `BootOptions.localhostSubdomains: "host"` sends `*.localhost` names to the host instead of the VM's loopback, so code in the VM can reach a host dev server on `https://<name>.localhost` ([#80](https://github.com/maitrungduc1410/vivari/issues/80)). The default (`"vm"`) is unchanged, and plain `localhost` and loopback addresses stay the VM's either way. The `ERR_VIVARI_LOOPBACK_TLS` error now says which rule made the host local and, for `*.localhost`, how to change it.

## 1.7.0

### Minor Changes

- [`fd8bffd`](https://github.com/maitrungduc1410/vivari/commit/fd8bffd7ea41cd9929d1e3cb1d0834cb7054f4f1) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - New `BootOptions.commands` installs your own programs on `/bin` on every boot (`/bin` is rebuilt each boot, so writing there yourself did not survive a reload). A name that is already a built-in makes `boot()` reject unless the entry says `{ source, override: true }`. `/bin` also gains `grep`, `head`, `tail`, `wc`, `touch`, `cp` and `mv` ([#78](https://github.com/maitrungduc1410/vivari/issues/78)).
  
  New `vivari.ensureDeps(dir)` restores a missing `node_modules` from the dependency cache and reports `present`, `restored` or `missing`. `vivari.exportDeps(dir)` packs `node_modules` with the keys a later boot looks it up under, and `BootOptions.depCacheManifest` points the kernel at your own hosted snapshots, so every user gets a pinned tree without installing ([#79](https://github.com/maitrungduc1410/vivari/issues/79)).

## 1.6.0

### Minor Changes

- [`d9c40e9`](https://github.com/maitrungduc1410/vivari/commit/d9c40e97e833c5ea55d6e95e6f489e24c701672b) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `vivari.fs.watch()` and the `fs-change` event now see writes made by processes in the VM (`npm install`, a build, a dev server), not only the page's own writes. Events arrive in batches about every 16 ms, with each path reported once per batch (`"rename"` wins over `"change"`). A recursive `mkdir` reports every directory it creates, and restoring a snapshot reports its root ([#76](https://github.com/maitrungduc1410/vivari/issues/76)).
  
  New `vivari.fs.flush({ includeCache? })` waits until the OPFS mirror holds every write made so far, so a reload right after it restores them. It resolves with `{ persisted, files, bytes, cachePending }`. Package-manager caches are left out unless `includeCache` is set, and `persisted` is `false` when the instance has no persistence ([#77](https://github.com/maitrungduc1410/vivari/issues/77)).

## 1.5.0

### Minor Changes

- [`272439c`](https://github.com/maitrungduc1410/vivari/commit/272439c5f095e8511ebf5729712acf58ab70f8e4) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - The in-browser Node runtime moves from v24 to v26.14.0. `process.version` reports `v26.14.0`, and the vendored `lib/` and `internal/` modules are that release's own sources, so guest code sees Node 26 behaviour: the new `fs.mkstemp`, `util.debounce`/`util.throttle`, the `zlib.crc32c` checksum, `node:sqlite`'s `Database`/`Statement` names (the `*Sync` names still work) and binding `undefined` as NULL, and `fs.watch`'s `ignore` option. `timers/promises` is Node's own module too, so it gains `scheduler.wait`/`scheduler.yield`, rejects bad arguments with Node's error codes, and its `setInterval` no longer drops ticks that fire while the loop body is busy. `process.emitWarning` exists now, with Node's default stderr output; it was missing, so vendored code that warns used to throw instead. `diagnostics_channel` is Node's real module, so subscribers now receive what is published (it was an inert stub), including the `net` and `http` channels. `punycode` and `Buffer()` warn only for the user's own code, not for a dependency's. Colour detection for `util.styleText` follows Node 26, where `FORCE_COLOR` wins over `NO_COLOR` with a warning.

### Patch Changes

- [`50ed09f`](https://github.com/maitrungduc1410/vivari/commit/50ed09f052cad40eac24258e4a21b474e9990a57) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Bun projects get further in the VM, found by running the Hamur framework:
  
  - `.ts`/`.tsx` files are transpiled by a real parser (a vendored Sucrase), with the old type stripper as a fallback. Many constructs it got wrong now run, among them types inside a template literal's `${}`, `a < b ? x : a > b`, `this:` parameters and inline `type` imports.
  - A program with a `#!/usr/bin/env bun` shebang runs under `bun` when executed directly or from an npm script, and `process.execPath` in a bun process is `/bin/bun`.
  - An ES module that imports from a module still evaluating (an import cycle) now reads those imports lazily from the start, instead of failing later with `Cannot access 'x' before initialization` from a function another module already took.
  - A bun process resolves package `exports` with the `"bun"` condition first, as Bun does.
  - `bun --config=<file>` is accepted, `bun install --ignore-scripts` is passed on to npm, and a script that ends with `process.exit(code)` after a top-level `await` no longer prints `bun: Error: process.exit called`.

- [`b8283de`](https://github.com/maitrungduc1410/vivari/commit/b8283de3f4e01387d8e44d6435fe9df38445a820) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `.ts` files written without semicolons now run under `bun` and `node --experimental-strip-types`. A non-null `!` at the end of a line is removed (and a file whose only TypeScript is that `!` is now stripped at all), a destructuring rename (`const { a: b } = …`) is kept instead of being cut to `{ a }`, and a type annotation, `type` alias or `interface` ends at the line break instead of swallowing the next statement ([#74](https://github.com/maitrungduc1410/vivari/issues/74)).

## 1.4.0

### Minor Changes

- [#69](https://github.com/maitrungduc1410/vivari/pull/69) [`2de4ae7`](https://github.com/maitrungduc1410/vivari/commit/2de4ae7ebf4bccac66145edb52c5c664c745e805) Thanks [@atinux](https://github.com/atinux)! - `Vivari.boot({ depCache: false })` turns the dependency cache off: no `node_modules` snapshot is packed into OPFS after an install, none is restored, and `vv-depcache/` is not created. For an embedder that restores `node_modules` itself, the cache was pure cost: after every install with a new lockfile it packed the whole tree, a store kept inside `node_modules` included (591 MB for a Nuxt starter with `@nuxt/ui` under pnpm), into a blob the embedder never had read back. On by default, as before.

### Patch Changes

- [#67](https://github.com/maitrungduc1410/vivari/pull/67) [`1e0782f`](https://github.com/maitrungduc1410/vivari/commit/1e0782f5915e2715730079f3f322aaf2b55a7d72) Thanks [@atinux](https://github.com/atinux)! - A pnpm bin run through its `node_modules/.bin` shim sees the `NODE_PATH` the shim exports, as it does in Node: pnpm's hoisted `node_modules/.pnpm/node_modules`, ahead of a `NODE_PATH` already set. The loader runs the `.js` a shell shim execs without the shim, and dropped that export, so a package that only resolves through it was missing. Tailwind CSS resolves `@import "tailwindcss"` through `NODE_PATH`, so a Nuxt UI project whose `tailwindcss` comes from `@nuxt/ui`'s peer, such as [atidone](https://github.com/atinux/atidone), failed every page of `nuxt dev` with "Can't resolve 'tailwindcss'".

- [#66](https://github.com/maitrungduc1410/vivari/pull/66) [`1f69a34`](https://github.com/maitrungduc1410/vivari/commit/1f69a3435ec2f556102b26036b42f36d38e26f48) Thanks [@atinux](https://github.com/atinux)! - `@libsql/client` opens local `file:` and `:memory:` databases, on the SQLite node:sqlite gives the VM. libsql's native addon has no wasm32 build, so its first import failed with "Neon: unsupported Linux architecture: wasm32": drizzle's `drizzle-orm/libsql`, and NuxtHub's default SQLite database in `nuxt dev`, crashed the server before it served a page ("worker exited with code 1"). libsql's own JavaScript, and everything above it, runs unchanged. Embedded replicas (`syncUrl`), encryption, `authorizer()` and `loadExtension()` need libSQL's engine and throw an error that says so.

- [`e82ee6b`](https://github.com/maitrungduc1410/vivari/commit/e82ee6b44c1617989fd27216768a265a4fad798b) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `require()` searches the directories in `NODE_PATH` after the `node_modules` chain, as Node does, including the `NODE_PATH` a pnpm `.bin` shim exports before it runs its bin. Before, the variable was set but only tools that read it themselves saw it, so a plain `require()` of a package reachable only from pnpm's hoisted `node_modules/.pnpm/node_modules` failed.

- [#70](https://github.com/maitrungduc1410/vivari/pull/70) [`dec672e`](https://github.com/maitrungduc1410/vivari/commit/dec672e38ba76ad98c2f0cfd54c586fde94bf23f) Thanks [@atinux](https://github.com/atinux)! - A preview's redirect to its own root stays in the preview. A guest answering `302 Location: /todos` (h3's `sendRedirect`), or with its own absolute URL (`http://localhost:3000/todos`), meant its own root, which in a mode A preview is under `/preview/<port>/`; followed as is, the frame left the preview and loaded the embedding page inside itself. The Service Worker now puts the prefix on such a `Location`, as it already tells the guest through `x-forwarded-prefix`. A `Location` that already has the prefix, a relative one, another site's and another port's are left as they are.

- [`e82ee6b`](https://github.com/maitrungduc1410/vivari/commit/e82ee6b44c1617989fd27216768a265a4fad798b) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - A preview served under a sub-path no longer gets its prefix twice when the guest redirects to the bare `/preview/<port>/…` path itself: that part is replaced by the real prefix.

- [#68](https://github.com/maitrungduc1410/vivari/pull/68) [`0cfcf50`](https://github.com/maitrungduc1410/vivari/commit/0cfcf507bd582ca842ba38ca82f1b90496e64dd9) Thanks [@atinux](https://github.com/atinux)! - A `Request` a process builds keeps every header it is given, as Node's does, including the ones a browser's `Request` drops because the Fetch spec forbids a page to set them (`Cookie`, `Host`, `Origin`, `Referer`, `Content-Length`, …). A server that turns its request into a web `Request` read no `Cookie` on it: Nuxt's `useSession()`, which nuxt-auth-utils' `setUserSession()` uses, started a new session on every request, so a login lasted one response and every page after it answered 401.

- [#71](https://github.com/maitrungduc1410/vivari/pull/71) [`d12e4f6`](https://github.com/maitrungduc1410/vivari/commit/d12e4f61a98d4a7d8c4fa16f8c4c9284670c5dc5) Thanks [@atinux](https://github.com/atinux)! - sharp's wasm32 build runs: `sharp(input).resize(…).webp().toBuffer()` works in the VM, so @nuxt/image's IPX can resize images. Three things it reads off the runtime were not there. `process.report.getReport()` exists, with a header that names glibc 2.35, the C library detect-libc's `familySync()` reads (sharp looked for a binary named `linuxnull-wasm32`). `fs.fstatSync()` on fds 0-2 reports a terminal or a pipe and `fs.writeSync(1|2)` writes to stdout and stderr, instead of `EBADF`, which stopped Emscripten's runtime before the module initialized ("sharp.libvipsVersion is not a function"). And `crypto.randomFillSync()` fills a view on a `SharedArrayBuffer`, as Node's does: Emscripten pthread builds fill random bytes straight into their shared Wasm memory, and WebCrypto's refusal made resvg panic on every SVG.

## 1.3.11

### Patch Changes

- [`e23177d`](https://github.com/maitrungduc1410/vivari/commit/e23177d8ea41499430d7115cb56177b57917fa61) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - The Service Worker remembers which windows host a kernel across a restart. Chrome stops an idle Service Worker after about 30 seconds, and the restarted one had forgotten every kernel host, so a popped-out preview whose app had rewritten its URL to `/` was again taken for one: reloading it after a pause sent its requests to itself and answered "Preview timed out". The hosts are now stored with the Service Worker's other settings, and a remembered window that has since closed is dropped.

- [#64](https://github.com/maitrungduc1410/vivari/pull/64) [`ca23a90`](https://github.com/maitrungduc1410/vivari/commit/ca23a90fb0abcecd083fcfe30c28b1e187c3edb7) Thanks [@atinux](https://github.com/atinux)! - A preview request started by a window that hosts no kernel now goes to the window that does. A popped-out preview whose app rewrote its URL to the bare path (a router with base `/`) passed for a kernel window, so a navigation it started back into `/preview/<port>/` was sent to itself and answered "Preview timed out".

## 1.3.10

### Patch Changes

- [`f8d22b8`](https://github.com/maitrungduc1410/vivari/commit/f8d22b80255efac0e0cc1c9967c893ac4b6efc06) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - A project's preview opens on the port its template declares rather than on the first port its dev server binds. Nuxt 4.7 listens on an ephemeral port before `:3000` and its Nitro worker later serves SSR alone on that number, so the preview showed a page that rendered and never hydrated: no HMR, and buttons did nothing. Other ports wait for the declared one, with a fallback after 15 s for a server that moved off it. Multi-preview templates are unchanged.

- [`f8d22b8`](https://github.com/maitrungduc1410/vivari/commit/f8d22b80255efac0e0cc1c9967c893ac4b6efc06) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Prompts under `npm run` work. `tty.ReadStream` and `tty.WriteStream` are real streams now, as in Node: they were plain objects, so `@clack/core`'s prompt (under consola, which Nuxt 4 uses to ask about telemetry) failed on `dest.on is not a function` when it piped stdin into `new tty.WriteStream(0)`, and every request to `nuxt dev` answered 500. And a child spawned with `stdio: 'inherit'` now receives the keys its parent's terminal gets while it runs, as it would by sharing fd 0: under `npm run dev` the keys stopped at npm and the prompt could not be answered. `npx` and the `pip`/`pytest` wrappers had the same gap. Enter reaches a raw-mode reader as `\r` (readline's `return`) and a cooked one as `\n`: the shell used to turn every `\r` into `\n`, so a yes/no prompt read Enter as a cursor key, flipped its answer and never submitted.

## 1.3.9

### Patch Changes

- [`bb79d05`](https://github.com/maitrungduc1410/vivari/commit/bb79d05ba203f2fb69a008e4edde836b1e54467d) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - On a wildcard preview origin without a tag (`<token>--<port>.<domain>`), the preview's WebSocket and EventSource shims now read the port from the hostname. They required the `-vv` tag, so HMR sockets went to port 0 and a Nuxt or Vite preview needed a manual reload after every save. The install panel's request count also keeps moving now: it comes from the kernel as data instead of the terminal spinner, which npm's own TTY spinner kept clearing. And a process serving on a UNIX socket, such as Nitro's dev worker, is no longer reported as stalled.

## 1.3.8

### Patch Changes

- [`7599cee`](https://github.com/maitrungduc1410/vivari/commit/7599cee7f75639a0ea27d672aaee2bf72d3911a7) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - With two Studio tabs open on one origin, a frame a preview's app opens at a root path, such as the Nuxt DevTools panel, is served by that preview's own tab. The Service Worker's redirect for such a frame carried nothing naming the tab, so the panel could be served by the other tab's kernel. The redirect now looks up the preview document that opened the frame and records the frame against its tab. Two tabs showing the same preview URL still cannot be told apart and keep the previous behaviour.

## 1.3.7

### Patch Changes

- [#57](https://github.com/maitrungduc1410/vivari/pull/57) [`640a232`](https://github.com/maitrungduc1410/vivari/commit/640a232ad047a2c9984a05564321b112efef3149) Thanks [@atinux](https://github.com/atinux)! - A port can be listened on once per address family, as in Node: a server on `::1` beside one on `127.0.0.1` at the same port listens instead of failing with `EADDRINUSE`. devframe, which Nuxt DevTools uses, listens on `localhost` and then binds the same port on the other loopback address, so `nuxt dev` with DevTools on failed to start (`DF0052`). Every dial to the port still reaches the first server, which is where such a second server forwards its requests anyway. A second server in a family the port already has, or beside a dual-stack `::` server, still fails with `EADDRINUSE`. If the first server closes while the second stays open, the second takes the port over, so a dial still reaches it.

- [#59](https://github.com/maitrungduc1410/vivari/pull/59) [`a202b8d`](https://github.com/maitrungduc1410/vivari/commit/a202b8d73b43bf7e88e22f750c60159fd520e969) Thanks [@atinux](https://github.com/atinux)! - A frame inside a preview, such as the Nuxt DevTools panel, can use the WebSocket and SSE tunnel. Its shim posted connection frames to the preview's window, which does not talk to the kernel, and the kernel's frames came back only to the preview itself, so the panel's RPC socket never opened and the panel stayed on "Loading...". Each preview's shim now passes a child frame's outbound frames up to its own host, and sends what comes back for that connection to the frame that opened it, including a frame in a shadow root. Only a same-origin frame is relayed: a cross-origin frame the app embeds does not get the tunnel.

- [#58](https://github.com/maitrungduc1410/vivari/pull/58) [`dd0006a`](https://github.com/maitrungduc1410/vivari/commit/dd0006aa4ea7154641d0a6dddd7bb14f7a3bf224) Thanks [@atinux](https://github.com/atinux)! - A preview page that navigates a frame, or itself, to a root path stays in the preview: the Service Worker redirects that navigation to the same path under the preview its referrer names, as it already routes a root-path subresource. Nuxt DevTools opens its panel as a frame at `/__nuxt_devtools__/client/`, which used to go to the network and load the embedding page inside the preview, which for an app that embeds Vivari booted a second copy of it. A navigation with no readable preview referrer is left to the browser as before. The redirect is a 307, so a form `POST` to a root path keeps its method and body.

## 1.3.6

### Patch Changes

- [#54](https://github.com/maitrungduc1410/vivari/pull/54) [`02e7b47`](https://github.com/maitrungduc1410/vivari/commit/02e7b4732654f6ab5a17314da713543b10a96ee6) Thanks [@atinux](https://github.com/atinux)! - An `http.Server` knows its connections, so `server.close()` closes the idle keep-alive ones and `closeIdleConnections()` and `closeAllConnections()` close what they say, as in Node. The list behind them was always empty, so `server.close()` waited for every keep-alive or streaming connection to end by itself: with a browser connected, `nuxt dev`'s `r` (hard restart, `@nuxt/cli` 4.1) hung at "Restarting Nuxt in a new process..." and `q` waited out its 15 s budget. A connection that has not sent a request yet counts as active, as in Node, so `server.close()` leaves it open.

- [`8aa959d`](https://github.com/maitrungduc1410/vivari/commit/8aa959d0ce9cf3c967f1ebdf4e128a59313403ce) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - A reload keeps a file's permission bits. Restoring the VFS from OPFS recreated each entry with the create-time default mode, so a script made executable with `chmod +x` came back as `0o644` and `access(X_OK)` then failed on it. The restore now reapplies the mode the mirror recorded.

## 1.3.5

### Patch Changes

- [#52](https://github.com/maitrungduc1410/vivari/pull/52) [`bf47e79`](https://github.com/maitrungduc1410/vivari/commit/bf47e79e1affc794b586daa9181eec8e0766600b) Thanks [@atinux](https://github.com/atinux)! - `process.getActiveResourcesInfo()` exists and names what keeps a process alive, as Node does: its listening servers, sockets, child processes, fork channel, watchers, ref'd timers and immediates. Nuxt's CLI calls it when `nuxt dev` overruns its shutdown budget, to say what is still open before it exits anyway; the TypeError used to replace that exit, so `q` could sit at "Cleaning up..." until every close hook finished, or forever.

- [#52](https://github.com/maitrungduc1410/vivari/pull/52) [`873a06d`](https://github.com/maitrungduc1410/vivari/commit/873a06dc478f797430523540506e216f9228fdfe) Thanks [@atinux](https://github.com/atinux)! - `child_process.fork` messages now travel as JSON, as Node's default `serialization: 'json'` does, and as structured clone with `'advanced'`. Sending used to structured-clone every message, which throws on a Proxy, and `send()` swallowed the throw: Nuxt's CLI sends its citty args (a Proxy) to the fork it hard-restarts into, and that fork waited for them forever, so `nuxt dev`'s `r` hung at "Restarting Nuxt in a new process...". A message JSON cannot encode (a BigInt) now throws out of `send()`, as in Node, instead of being dropped.

- [#52](https://github.com/maitrungduc1410/vivari/pull/52) [`f3d9678`](https://github.com/maitrungduc1410/vivari/commit/f3d9678f6b9abd72550faf82b05d9b8ea1a3eee4) Thanks [@atinux](https://github.com/atinux)! - `/bin`'s programs are on `PATH` under their bare names (`/bin/pnpm` next to `/bin/pnpm.js`), and npm, pnpm, yarn, corepack and tsc are there before their first use, as an installed tool would be. A program that searches `PATH` itself, as `which` does, found nothing: Nuxt's CLI checks for `pnpm` that way before `nuxt module add` installs with it, and stopped at "`pnpm` was not found" in a VM where `pnpm add` works. A tool found that way and spawned by its `/bin` path also loads on first use.

- [#52](https://github.com/maitrungduc1410/vivari/pull/52) [`d8a7a50`](https://github.com/maitrungduc1410/vivari/commit/d8a7a5040852d839cdb164f709cac86ab9ff1060) Thanks [@atinux](https://github.com/atinux)! - A preview's error page shows in the preview frame. The Service Worker drops `X-Frame-Options` and CSP's `frame-ancestors` (keeping the rest of the policy) from preview responses: Nitro's error handler, which Nuxt's uses, sends `DENY` on every error page, so an app's 500 rendered as the browser's "refused to connect" in the IDE's frame, while the same URL in its own tab showed the error.

- [#52](https://github.com/maitrungduc1410/vivari/pull/52) [`adb8d1b`](https://github.com/maitrungduc1410/vivari/commit/adb8d1b7637f02b52cd0ba0681c723ca75fcca10) Thanks [@atinux](https://github.com/atinux)! - A process's `ReadableStream` is async iterable in Safari too (`for await` and `values()`), including a `fetch` response's body. pnpm reads every tarball that way, so `pnpm install` and `pnpm add` failed on iOS with `undefined is not a function`.

- [#52](https://github.com/maitrungduc1410/vivari/pull/52) [`eab0b05`](https://github.com/maitrungduc1410/vivari/commit/eab0b05f551ed8d95dc8f396d060354b9e9baa35) Thanks [@atinux](https://github.com/atinux)! - `readline.createInterface()` on a terminal decodes its input into `keypress` events, as Node's does. Prompt libraries listen for them without asking: clack's confirm and select prompts (Nuxt's CLI, create-* scaffolders) sat on their question whatever was typed, so `nuxt module remove @nuxt/ui` never got past "Do you also want to remove them?".

- [#52](https://github.com/maitrungduc1410/vivari/pull/52) [`33806ef`](https://github.com/maitrungduc1410/vivari/commit/33806ef767a0ba36ea4fa6d776b21d3904eef63b) Thanks [@atinux](https://github.com/atinux)! - A process whose stdout writes to the terminal now sees `process.stdout.isTTY` (and `tty.isatty(1)`) as true, with `getColorDepth`, `hasColors` and the cursor methods, and `readline.emitKeypressEvents` works. A child spawned with `stdio: 'inherit'` from a TTY gets the same. CLIs that draw a dashboard only on a TTY, such as `nuxt dev`, now draw it. A signal is also delivered once: a SIGINT handler that made a syscall used to run twice.

## 1.3.4

### Patch Changes

- [#49](https://github.com/maitrungduc1410/vivari/pull/49) [`052c930`](https://github.com/maitrungduc1410/vivari/commit/052c93006d44f776596eddee13c9499878615da5) Thanks [@atinux](https://github.com/atinux)! - A `file:` URL imported with a `?query` or `#hash` now loads its own module instance, as in Node, instead of returning the module already loaded from that path. Config loaders that re-import a file with a cache-busting query now see the edited file: c12 does this for `nuxt.config.ts`, so `nuxt dev` used to print "nuxt.config.ts saved without changing config" for every edit and never reload.

- [#50](https://github.com/maitrungduc1410/vivari/pull/50) [`5e3f524`](https://github.com/maitrungduc1410/vivari/commit/5e3f52462865b943db244971017b44c563315710) Thanks [@atinux](https://github.com/atinux)! - `stream.finished()` now works on web streams a process creates in the browser, and `performance.markResourceTiming` exists, as in Node. undici's `fetch` uses both on every response body; without them it aborted each response, so `pnpm add` in a browser tab waited out its retries on every package's metadata and took minutes.

## 1.3.3

### Patch Changes

- [#47](https://github.com/maitrungduc1410/vivari/pull/47) [`1d1ad56`](https://github.com/maitrungduc1410/vivari/commit/1d1ad56639c86ce0ce3ed5b4842ea0541e0b04c1) Thanks [@atinux](https://github.com/atinux)! - Previews now load on Safari and every iOS browser. The preview Service Worker's first redirect (which takes the routing token off the preview URL) carried no headers, and WebKit refused it inside a cross-origin isolated page ("Redirection was blocked by Cross-Origin-Embedder-Policy"), so the preview stayed blank; it now carries the same COEP/CORP as the preview document.

- [#46](https://github.com/maitrungduc1410/vivari/pull/46) [`23e5f14`](https://github.com/maitrungduc1410/vivari/commit/23e5f14a320a6cd73edc585738b3139e7dedaf31) Thanks [@atinux](https://github.com/atinux)! - A server listening on a UNIX socket path now leaves a file at that path, as on a real system, and closing the server removes it. Tools that `chmod` or `stat` their socket right after `listen()` no longer fail with `ENOENT`; Nuxt 4's `nuxt dev` did exactly that with its vite-node `nuxt.sock`, closed the server, and its SSR worker's connection then failed with `connect ENOENT`.

## 1.3.2

### Patch Changes

- [#42](https://github.com/maitrungduc1410/vivari/pull/42) [`b31486d`](https://github.com/maitrungduc1410/vivari/commit/b31486d67eb4e051155aab705a2c4bb5b672d30b) Thanks [@visveshkhanna](https://github.com/visveshkhanna)! - A vendor manifest whose body is cut off mid-transfer is now reported as a transient, dim line instead of a red "this build was assembled without it" error that names a build command. Only a body that arrives and fails to parse (an SPA fallback page, for example) is still reported as a build defect.

## 1.3.1

### Patch Changes

- [`d13e37f`](https://github.com/maitrungduc1410/vivari/commit/d13e37f3cd757c4d647f53e859f97c8fe1f5ac0b) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - ES modules that put a comment inside an `import { … }` or `export { … }` list now load correctly. parse5 8.1 does this, and the comment was being read as part of the name, so the export came out `undefined`; Astro Starlight pages that render Markdown failed with a 500 `MDXError`.

## 1.3.0

### Minor Changes

- [`3bc9309`](https://github.com/maitrungduc1410/vivari/commit/3bc93091a7545d546809f44e297cbd4b2e924347) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - The bundled pnpm is now 11. `tls.connect` to an outside host works for HTTP/1.1 clients such as the undici pnpm 11 ships: requests written into the socket are answered through fetch, and anything that is not HTTP is refused by name. New `vivari.snapshot(path)` and `vivari.restore(bytes, { mountPoint })` pack a directory, `node_modules` included, into opaque bytes and unpack them, so a warmed project can skip its install next session; restore validates the bytes before writing anything. `vivari.spawn(..., { terminal: { cols, rows } })` and `proc.resize({ cols, rows })` give a process its real terminal size: it sees `process.stdout.columns`/`rows`, then a `'resize'` event and `SIGWINCH` when the size changes, and children inherit it. `vivari.export()` now returns each file's bytes as `contents`, as documented; it used to leave `contents` undefined.

## 1.2.1

### Patch Changes

- [#29](https://github.com/maitrungduc1410/vivari/pull/29) [`3c31838`](https://github.com/maitrungduc1410/vivari/commit/3c31838fbe4e504deab307a9c4a4a4f556bc1cae) Thanks [@kele23](https://github.com/kele23)! - Runtime: the ESM→CJS transpiler now skips comments between `export` and the declaration it prefixes. zod v4's build emits `export /*@__NO_SIDE_EFFECTS__*/ function`, which the scanner read as "not an export" and left in the CJS body — every server route importing zod failed in-VM with `Unexpected token 'export'`.

- [#35](https://github.com/maitrungduc1410/vivari/pull/35) [`990d83a`](https://github.com/maitrungduc1410/vivari/commit/990d83a8bbcc26194d6dabfab8e18726860f6ff3) Thanks [@kele23](https://github.com/kele23)! - Runtime: one shared rule (`file-url.js`) converts `file:` URLs to VFS paths and back. `import.meta.url`, `pathToFileURL()` (Node and Bun) and the debugger build three-slash URLs from root-relative paths, so a relative module id can no longer become a URL host, and every conversion call site goes through that rule instead of stripping the prefix by hand — a stripped URL came back as a RELATIVE path. Chrome decides what a `file:` URL means with a **platform-dependent** parser — `url/url_parse_file.cc` has a WIN32 branch that reads `file:/home/user/x` as the UNC path `file://home/user/x` — so `fileURLToPath()` now rebuilds the path a hostful URL describes instead of throwing `ERR_INVALID_FILE_URL_HOST`, which made PGlite's CJS build (and anything else that locates data through `"file:" + __filename`) fail to boot on Windows only. The recovery cannot undo what the parser normalised (the host is lowercased, `123` becomes `0.0.0.123`, `localhost` collapses), so it returns the path the URL now describes, not the one it meant. `pathToFileURL()` also percent-encodes a literal `%` so file names round-trip.

## 1.2.0

### Minor Changes

- [`890c5f0`](https://github.com/maitrungduc1410/vivari/commit/890c5f00a97a507b2464a8ce98463a72dd095b63) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - `node:sqlite` is available in guest processes (`DatabaseSync`, `StatementSync`), on the same wasm SQLite as `bun:sqlite`, and matches real Node's behaviour case by case. SQLite file locks are now real across processes and threads, so several processes can write one database without losing rows; `bun:sqlite` gets this too. `crypto.getCurves()` exists and returns an empty list until ECDH is supported.

## 1.1.5

### Patch Changes

- [#23](https://github.com/maitrungduc1410/vivari/pull/23) [`740afb2`](https://github.com/maitrungduc1410/vivari/commit/740afb2c4d277d2bc3f9dff70c48c97a3f572adf) Thanks [@kele23](https://github.com/kele23)! - Preview: each preview request is routed to the kernel that owns it, so two Studio tabs on one origin — each with its own kernel and dev server, both binding the same in-VM port — no longer serve each other's previews. A navigation is attributed to the window that started it and the frame it creates is remembered by resultingClientId; keep-prefix ports are tracked per kernel, and ws/SSE tunnel frames stay with their own kernel's preview windows.
  
  A frame's first navigation carries no client id in Chrome, so in same-origin mode `previewUrlFor()` now adds this kernel's token as a `__vv_kernel` query parameter (also available as `KernelBridge.sameOriginPreviewUrl()`), and `vv-kernel-host` carries the same token. The SW routes that navigation by the token and redirects to the URL without it, so the app never sees the parameter. If you compare or parse URLs returned by `previewUrlFor()`, expect the extra parameter in same-origin mode.

- [#22](https://github.com/maitrungduc1410/vivari/pull/22) [`a2843e8`](https://github.com/maitrungduc1410/vivari/commit/a2843e8e755f132f1041bcdc3b7f90c9cc912967) Thanks [@kele23](https://github.com/kele23)! - OPFS: a second Studio tab on the same origin no longer drops the first tab's paths from the VFS mirror's index — the write is a read-merge-write of this kernel's changed paths, serialized with a 'vv-vfs-manifest' Web Lock — and the index is replaced through a staged copy, so a tab that boots while another is writing restores the tree instead of an empty workspace. Boot reads the index under the same lock, and a change recorded while an index write is in flight is kept for the next write instead of being dropped from the index.

- [`b01cac1`](https://github.com/maitrungduc1410/vivari/commit/b01cac1e321c7cf600a6f93d61cc65aa8005794e) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Kernel: when an on-demand tool (`npm`, `yarn`, `pnpm`, `corepack`, `tsc`) cannot be loaded, the reason is printed in the terminal that ran the command instead of only `sh: npm: not found`, and the next run retries. A missing vendor asset now counts as a failed load, whether the server answers 404 or serves an HTML page in its place (a dev server or SPA fallback); it used to count as a finished one, which left the tool unavailable until a reload.

- [#19](https://github.com/maitrungduc1410/vivari/pull/19) [`86a20ce`](https://github.com/maitrungduc1410/vivari/commit/86a20cec6a0f20ea8b7cc43a9e1a49ec298e348e) Thanks [@kele23](https://github.com/kele23)! - Runtime: fall back to the next `exports` condition (and to `module`) when a package's declared `main`/`require` target is absent, so pruned ESM-only copies such as nitro's traced `dist/node_modules` load instead of throwing `MODULE_NOT_FOUND`.

- [#20](https://github.com/maitrungduc1410/vivari/pull/20) [`682b821`](https://github.com/maitrungduc1410/vivari/commit/682b821f99b82a63756e8327df26d9a4e0ffe43f) Thanks [@kele23](https://github.com/kele23)! - Runtime: `import.meta.resolve()` now returns a URL string like Node, instead of the bare filesystem path `require.resolve()` returns: `file://…` for modules (escaped the way `pathToFileURL` does, so `@scope` stays literal) and `node:…` for Node core builtins. Other ids such as `bun:sqlite` and `bun` come back unchanged, as in Bun.

- [#21](https://github.com/maitrungduc1410/vivari/pull/21) [`831c0d5`](https://github.com/maitrungduc1410/vivari/commit/831c0d50122a0ca89e91035a4ed061e4c1ab8ce9) Thanks [@kele23](https://github.com/kele23)! - Runtime: the OPFS mirror drains project paths ahead of package-manager cache paths and rewrites its manifest while the queue is busy, so an edit made during a cold install survives a reload instead of being lost behind the cache backlog.

## 1.1.4

### Patch Changes

- [`3921534`](https://github.com/maitrungduc1410/vivari/commit/39215341e186579f08ecebeff0126ee43056b528) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Resolve symlinks in `fs.realpathSync.native` / `fs.realpath.native` (`binding.realpath`) so Vite's dependency optimizer can follow `pnpm`'s `.pnpm` symlink layout, and remap registry-aliased WASM packages (`lightningcss-wasm`, `esbuild-wasm`, `@rollup/wasm-node`, `bcryptjs`) when `pnpm` reads back from its content-addressed store so subsequent `pnpm` commands no longer fail with `ERR_PNPM_UNEXPECTED_PKG_CONTENT_IN_STORE` (GitHub issue [#17](https://github.com/maitrungduc1410/vivari/issues/17)).

## 1.1.3

### Patch Changes

- [`f469db1`](https://github.com/maitrungduc1410/vivari/commit/f469db17ab58c7c3608e699f0605b6afd4e5ba43) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Preserve inbound Host headers and make the browser runtime's legacy `url.parse` compatible with protocol-relative host strings used by current development servers.

## 1.1.2

### Patch Changes

- [`b15a8f4`](https://github.com/maitrungduc1410/vivari/commit/b15a8f40deb02133d8bd87203fbab5d674bdbfa1) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - Guard `@npmcli/arborist`'s `#loadPeerSet` against a peer node that gets replaced and detached in its virtual `peerSet` mid-iteration (triggered by `@angular/build` → `vitest@4.1.12` → `@vitest/browser-webdriverio@4.1.11`), preventing `TypeError: Cannot read properties of null (reading 'edgesOut')` during `npm install`.

## 1.1.1

### Patch Changes

- [`93a6a79`](https://github.com/maitrungduc1410/vivari/commit/93a6a79b35d4e8800e93f67af6827761c07b494c) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - A `MessagePort` follows Node's rules in the browser: `onmessage` and `addEventListener('message')` now start the port and keep the process alive like `on('message')`, a port stops holding when its other end closes, and a worker's `parentPort` is a real `MessagePort` (GitHub issue [#13](https://github.com/maitrungduc1410/vivari/issues/13)).

## 1.1.0

### Minor Changes

- [#9](https://github.com/maitrungduc1410/vivari/pull/9) [`973e503`](https://github.com/maitrungduc1410/vivari/commit/973e503c1b1a5e4c792635b2cc1bd8f43442f12e) Thanks [@ThailerL](https://github.com/ThailerL)! - Add a `connection` event (with the `ConnectionEvent` and `ConnectionListener` types) that fires when one process in the VM opens a TCP connection to a server in another, before either end can send anything. It reports the server's port, the connection's `remotePort`, both pids, and the client's still-running ancestors.

- [#10](https://github.com/maitrungduc1410/vivari/pull/10) [`525b244`](https://github.com/maitrungduc1410/vivari/commit/525b24471aea1f15c8b97a675390421c7d827691) Thanks [@ThailerL](https://github.com/ThailerL)! - Previews now carry the host page's `Document-Isolation-Policy` (Chromium), so a same-origin preview lands in the page's agent cluster and its `contentWindow.location` stays readable. Declare the value with the new `BootOptions.documentIsolationPolicy` (the `DocumentIsolationPolicy` type, `"none"` for no header); left unset, the Service Worker learns it with a `HEAD` to the page's URL, without its query or fragment and without following redirects. Previews served to a cross-origin IDE (modes B and C) get no policy.

### Patch Changes

- [#9](https://github.com/maitrungduc1410/vivari/pull/9) [`973e503`](https://github.com/maitrungduc1410/vivari/commit/973e503c1b1a5e4c792635b2cc1bd8f43442f12e) Thanks [@ThailerL](https://github.com/ThailerL)! - A server accepting a connection from another process in the VM now sees a real `socket.remoteAddress` and `socket.remotePort`, which used to be `undefined`. The kernel picks the client's port from the ephemeral range, unique across the VM while the connection is open, so two processes dialing the same server no longer report the same `localPort`.

- [`4898638`](https://github.com/maitrungduc1410/vivari/commit/48986382c7118534cd67489474efdbe207427dcf) Thanks [@maitrungduc1410](https://github.com/maitrungduc1410)! - A cross-process TCP dial that finds every client port in use now fails with `EADDRNOTAVAIL`, as on a real host, instead of `ECONNREFUSED`.

- [#11](https://github.com/maitrungduc1410/vivari/pull/11) [`700ed05`](https://github.com/maitrungduc1410/vivari/commit/700ed05daea0b8ab8fe46aefeedfd1a9073d7ed2) Thanks [@ThailerL](https://github.com/ThailerL)! - A hard-reloaded page (Ctrl+Shift+R) has no Service Worker controller, so its previews used to go to the host's origin while `boot()` reported success. The page now asks the preview Service Worker to claim it. The standalone preview tab of modes B and C, `__vv-preview-boot.html`, does the same and comes back after a hard reload instead of waiting for a controller that never came.

## 1.0.3

### Patch Changes

- [#6](https://github.com/maitrungduc1410/vivari/pull/6) Thanks [@maceip](https://github.com/maceip)! - An optional network relay, off by default: with `BootOptions.netRelay` pointing at a local agent (`scripts/net-relay.mjs`), `connect()` to an external host rides a Wisp stream, and `listen(port)` also binds `127.0.0.1:<port>` on the relay's machine, so a browser redirected to `http://localhost:<port>/callback` reaches the in-VM server. Follow-ups harden it: the relay token is never logged, a failed dial emits `error` (`ECONNREFUSED`, `ENOTFOUND`) instead of `connect` then `close`, and a dropped relay reconnects with backoff and re-announces its listeners.
- [#5](https://github.com/maitrungduc1410/vivari/pull/5) Thanks [@ThailerL](https://github.com/ThailerL)! - A second `listen()` on a port that is already taken fails with `EADDRINUSE` without unregistering the server that holds it, which the same process could no longer reach.
- [#8](https://github.com/maitrungduc1410/vivari/pull/8) Thanks [@kkrausse](https://github.com/kkrausse)! - Deleting a file or directory in OPFS and recreating it at the same path, or changing its kind, no longer loses the new entry on reload.
- [#7](https://github.com/maitrungduc1410/vivari/issues/7) - A guest's `fetch("http://localhost:<port>")` reaches a server listening on that port in the VM, as `http.get` already did, instead of going to the browser's own localhost. `https:` to a local host rejects with `ERR_VIVARI_LOOPBACK_TLS`.

## 1.0.2

### Patch Changes

- The runtime works on Firefox. Packages that need V8's structured stack traces, such as `depd`, no longer crash on `require`, and uncaught errors keep their message.
- Whole-file reads made by the kernel (`vivari.export()`, recursive copy, search) no longer skip files larger than the 1 MiB shared window. `export()` used to drop them and still report `truncated: false`.

## 1.0.1

### Patch Changes

- Python: a notebook, `subprocess`, `python -m` for any module, `--reload`, and a scientific stack that works offline.
- Node and Bun: interactive REPLs, Bun's `new Worker()` on real threads, and wider Bun API coverage.
- The kernel keeps a cookie jar, so a login survives to the next request.
- File-system payloads larger than the 1 MiB shared window are carried whole.
- Node-fidelity fixes across the runtime, file system, network and codecs: HTTP body encoding is decided by the bytes, not the `Content-Type`; a handle's close callback runs in its loop phase; a failing guest process fails without taking the kernel down.
- `npm run dev` no longer kills a running Vite dev server, and the stall watchdog no longer reports a healthy dev server as stuck.

## 1.0.0

First release.
