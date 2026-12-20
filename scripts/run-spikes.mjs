// Spike CI harness — one runner for the headless spikes that prove a template or
// subsystem still boots + serves in-VM. Turns the ad-hoc "run scripts/spike-*.mjs
// by hand" ritual into a gate we can wire into CI (see .gitlab-ci.yml).
//
// Tiers:
//   --offline   only spikes that need NO live registry network (fast; the default
//               gate). Still needs the Wasm VFS build for kernel-based ones.
//   --net       only spikes that cannot run without the network (slow). Needs a
//               vendored real npm at /tmp/vv-vendor, plus per-spike scratch dirs
//               and studio delivery assets — all auto-provisioned here, see
//               VENDORS below.
//   --all       both tiers (default when no tier flag is given).
//
// Filters: any extra args are substring filters on the spike name, e.g.
//   node scripts/run-spikes.mjs --net koa hono
// Suffix one with `$` to anchor it to the whole name — `lit$` is the `lit` spike,
// where a bare `lit` is also sqlite and pglite.
//
// Env: VV_SPIKE_TIMEOUT (per-spike ms, default 360000), VV_LIVE=1 (stream output).
// Exit code is non-zero if any selected spike fails, so CI fails loudly.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { matchesFilter } from "./lib/spike-filter.mjs";
import { NODE_TAG } from "./vendor-node-lib.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VENDOR_DIR = "/tmp/vv-vendor";
const VENDOR_NPM = path.join(VENDOR_DIR, "node_modules/npm");

// Host provisioning some spikes need before they can run at all. Two shapes:
//
//   { install: [<pkg@ver>...], dir, arg, probe }
//       `npm install` into a throwaway scratch dir. `arg` (relative to `dir`) is
//       the package root handed to the spike as argv[2]; `probe` (relative to
//       that root) is the idempotency check. Used by the spikes that load a real
//       CLI off the host disk — yarn/pnpm/corepack/tsgo/ws-demo.
//
//   { script: "vendor:<x>", asset: <repo-relative path> }
//       `npm run vendor:*`, which packs the browser DELIVERY asset the `-studio`
//       spikes decode through the shared loader. The vendor scripts are already
//       idempotent (they skip when the asset exists), and the assets are
//       gitignored build artifacts, so CI has to build them.
//
//       `always: true` drops the "is it already there" short-circuit and runs the
//       script every time, for a producer whose output is a SET rather than a
//       file. `asset` can then only be the manifest, and a manifest is exactly
//       what an interrupted producer leaves behind pointing at files it had not
//       written yet — so an existence check on it passes on a tree that is
//       missing most of its locks, which is the tree that produced this note.
//       Only the producer knows what the complete set is, so the producer is the
//       idempotency check: it reuses what is on disk, rebuilds what is not, and
//       costs ~0.3s when there is nothing to do. `args` are appended after `--`.
//
// Both shapes shell out to the live registry. That is why every spike carrying a
// `vendor` is `net: true` even when its own assertions are offline — the tier
// flag means "this spike cannot run without the network", not "it asserts over
// the network".
//
// Keep the pins in sync with the spike that asserts on them and with the matching
// scripts/vendor-*.mjs (each of those already carries the same note).
const VENDORS = {
  yarn: { install: ["yarn@1.22.22"], dir: "/tmp/vv-vendor-yarn", arg: "node_modules/yarn", probe: "bin/yarn.js" },
  // Probe pnpm 11's bundle, not bin/pnpm.cjs, so a dir left by the 9.x pin is re-provisioned.
  pnpm: { install: ["pnpm@11.28.9"], dir: "/tmp/vv-vendor-pnpm", arg: "node_modules/pnpm", probe: "dist/pnpm.mjs" },
  corepack: { install: ["corepack@0.35.0"], dir: "/tmp/vv-vendor-corepack", arg: "node_modules/corepack", probe: "dist/corepack.js" },
  tsgo: { install: ["tsgo-wasm"], dir: "/tmp/vv-vendor-tsgo", arg: "node_modules/tsgo-wasm", probe: "tsgo.wasm" },
  wsDemo: { install: ["express@^4.21.0", "ws@^8.18.0"], dir: "/tmp/vv-vendor-wsdemo", arg: ".", probe: "node_modules/ws/package.json" },
  // The studio's view layer has no test dependency of its own and the repo has no
  // test runner, so the one spike that renders a React component brings its own:
  // React (pinned to the studio's own major), a DOM, and the bundler that turns
  // TSX + `~icons/*` + `@/…` into something node can import. Nothing is added to
  // packages/studio for it. Keep react/react-dom in step with packages/studio/package.json.
  //
  // Babel and babel-plugin-react-compiler are not optional extras here. The
  // studio ships every component through the React Compiler (studio vite.config:
  // `babel({ presets: [reactCompilerPreset()] })`), the compiler memoises on
  // identity, and the notebook's store mutates in place — so a bundle built
  // without them renders a program with different behaviour from the one served,
  // and did: the view spike was fully green while the shipped notebook did not
  // repaint at all. Keep the plugin in step with packages/studio/package.json.
  nbView: {
    install: [
      "react@^19.2.7",
      "react-dom@^19.2.7",
      "jsdom@^28.0.0",
      "esbuild@^0.25.0",
      "@babel/core@^8.0.1",
      "babel-plugin-react-compiler@^1.0.0",
    ],
    dir: "/tmp/vv-vendor-nbview",
    arg: ".",
    probe: "node_modules/babel-plugin-react-compiler/package.json",
  },
  // The interpreter itself, as a directory rather than a packed asset: the
  // notebook transport spike spawns a real `python` and needs pyodide.mjs and the
  // wheels on disk exactly where the studio serves them from.
  pyodide: { script: "vendor:pyodide", asset: "packages/studio/public/vendor/pyodide/pyodide.mjs" },
  npmAsset: { script: "vendor:npm", asset: "packages/studio/public/vendor/npm-pack.bin" },
  yarnAsset: { script: "vendor:yarn", asset: "packages/studio/public/vendor/yarn-pack.bin" },
  pnpmAsset: { script: "vendor:pnpm", asset: "packages/studio/public/vendor/pnpm-pack.bin" },
  corepackAsset: { script: "vendor:corepack", asset: "packages/studio/public/vendor/corepack-pack.bin" },
  tsgoAsset: { script: "vendor:tsgo", asset: "packages/studio/public/vendor/tsgo-pack.bin" },
  // One lock per covered template plus an index, which the studio fetches per
  // template at project-create time and `runViteSpike` writes into the VFS so a
  // template spike installs the bytes the studio installs.
  //
  // `--strict` because a missing lock is this provisioning step's whole subject.
  // The generator's default is fail-soft — warn, exit 0, ship no lock — which is
  // right for `cloudflare-build.sh`, where a registry outage must not cancel the
  // deploy of a site whose locks are an optimisation. It is wrong here: exiting 0
  // having written nothing would hand the spike the empty tree it is being
  // provisioned to avoid, and it would fail one assertion deep instead of at the
  // step that could not do its job.
  locks: {
    script: "vendor:locks",
    args: ["--strict"],
    asset: "packages/studio/public/vendor/locks/index.json",
    always: true,
  },
};

// The curated spike set. `net` marks spikes that cannot run without the live
// registry — either they install from it, or they need a `vendor` provisioned off
// it. `timeout` overrides the default where an install is unusually heavy.
const SPIKES = [
  // --- offline (no live registry) --------------------------------------------
  { name: "toolchain", file: "spike-toolchain.mjs", net: false, timeout: 60000 },
  // The tiers themselves: an offline spike that cannot run without the --net
  // provisioning is a category error, and `http-binary-body` shipped as one —
  // green here, exit 2 in the verify job. Pure static reads of this file, the
  // harness and ci.yml, so it costs nothing and runs in the earliest gate.
  { name: "ci-tiers", file: "spike-ci-tiers.mjs", net: false, timeout: 60000 },
  // The install path's BUILD and BOOT wiring: the vendor steps the deploy runs,
  // the manifest paths the producers write against the ones the kernel fetches,
  // npm being loaded on demand rather than at boot, and the lock generator's
  // eligibility rule. All static, because every failure it covers is silent at
  // runtime — a vendor step nobody runs answers 200 with the SPA's index.html,
  // and a manifest nobody writes is caught and read as "feature off". No kernel,
  // no Wasm, so it runs in the earliest gate.
  { name: "install-latency", file: "spike-install-latency.mjs", net: false, timeout: 60000 },
  // Which listening port a project's preview opens on. Nuxt 4.7 binds a throwaway
  // ephemeral port before :3000, and taking the first listen showed a page that
  // never hydrated. Pure decision, Wasm-free.
  { name: "preview-port", file: "spike-preview-port.mjs", net: false, timeout: 60000 },
  // BootOptions.depCache: false reaches both workers and switches off the pack, the
  // restore and vv-depcache/'s creation. The workers only run in a browser, so this
  // reads the wiring off their source. Wasm-free.
  { name: "depcache-off", file: "spike-depcache-off.mjs", net: false, timeout: 60000 },
  // The OPFS mirror must not lose a delete to the write of the same path that
  // follows it while the drain is busy (old children came back after reload).
  // Drives the real opfs-persistence.js against an in-memory OPFS — no kernel, no
  // Wasm, so it runs in the earliest gate.
  { name: "opfs-delete-recreate", file: "spike-opfs-delete-recreate.mjs", net: false, timeout: 60000 },
  { name: "opfs-flush", file: "spike-opfs-flush.mjs", net: false, timeout: 60000 },
  // Two tabs on one origin share the mirror: the index is merged per kernel under a
  // Web Lock, replaced through a staged copy, and read under the same lock at boot.
  // Same in-memory OPFS as above (scripts/lib/fake-opfs.mjs), no kernel, no Wasm.
  { name: "opfs-multitab", file: "spike-opfs-multitab.mjs", net: false, timeout: 60000 },
  // The boot restore is SCOPED: a project's persisted subtree stays on OPFS until a
  // "vv-restore-roots" request asks for it, and cache bodies until a syscall reads them.
  // Drives the REAL stack over the in-memory OPFS — the wasm VFS, the shipped
  // createOpfsPersistence, a real FsServer and the shipped deferred-hydration gate,
  // through the real wire format — because the five ways this can lose data all live in
  // the gate, and reading the gate off the worker's source could not see any of them.
  // needsWasm for the crate, not for a kernel.
  { name: "opfs-scoped-restore", file: "spike-opfs-scoped-restore.mjs", net: false, needsWasm: true, timeout: 60000 },
  // The dep cache's index (vv-depcache/__index__) is shared by every tab too: each
  // change re-reads it and writes it back under a Web Lock, so two tabs installing
  // at once keep each other's snapshots. Shipped createDepCache, no kernel, no Wasm.
  { name: "depcache-multitab", file: "spike-depcache-multitab.mjs", net: false, timeout: 60000 },
  // A restored tree keeps the permission bits the manifest recorded. Recreating a
  // file through writeFile gives the create-time default (0o644), so a mode the user
  // changed was dropped on reload — invisible while nothing read the field, and a
  // real EACCES once access(X_OK) enforced a genuine execute bit. Same in-memory
  // OPFS, no kernel, no Wasm.
  { name: "opfs-mode", file: "spike-opfs-mode.mjs", net: false, timeout: 60000 },
  // The mirror lane (journal in its own worker) must never lose a write that the VFS
  // acknowledged. Its failure modes are all invisible in a browser until a reload
  // loses work: a batch whose delete lands after its write, an un-awaited write lost at
  // the watermark, a write swallowed by an in-flight flush, a torn journal tail that
  // refuses to boot, replay rolling back a newer direct write, one bad body wedging the
  // lane, a stale journal replayed by a non-lane boot, and a client promise never
  // settled on a worker fault. Besides the lane/client invariants it drives the SHIPPED
  // createOpfsPersistence: the manifest is a lane-flush barrier, a failed or hung lane is
  // contained and re-queued in order, and replay reads the index under the manifest lock.
  // Same in-memory OPFS as the spikes above — no kernel, no Wasm.
  { name: "opfs-mirror-lane", file: "spike-opfs-mirror-lane.mjs", net: false, timeout: 60000 },
  // The gates above read `public/vendor`, which is gitignored build output: it
  // survives between commands on a developer's machine and has never existed on
  // a fresh checkout. Three regressions came from that asymmetry, `predev` not
  // running `vendor:locks` and a stale snapshot among them, and the third was
  // six checks in `install-latency` itself that were green here and red in CI.
  // This re-runs the affected gates on a tree of tracked files only. Sorts after
  // them so a genuine failure is reported by the spike that owns it first.
  { name: "clean-checkout", file: "spike-clean-checkout.mjs", net: false, timeout: 180000 },
  // No CI job compiles the studio — `tsc -b` runs in the Cloudflare build, which
  // is the deploy — so a JS module imported from TypeScript without a .d.ts
  // merges green and breaks the site afterwards. Static, so it needs neither bun
  // nor the studio's node_modules.
  { name: "studio-types", file: "spike-studio-types.mjs", net: false, timeout: 60000 },
  // Monaco's hover/suggest widgets have to leave the editor pane, because the
  // preview iframe beside it paints over anything that does not. Static for the
  // same reason studio-types is: no CI job runs a browser, and the failure is a
  // paint-order fact that only shows up with a real long line in front of a real
  // human. Pins the four decisions that fix rests on.
  { name: "editor-widgets", file: "spike-editor-widgets.mjs", net: false, timeout: 60000 },
  // The studio's DELIVERY contract: the _headers Pages serves it under, the
  // kernel-asset assertion, and the SW's cache-first prefixes. Nothing local can
  // observe any of it — `vite preview` ignores _headers entirely — so the first
  // environment that evaluates these rules is production, and a duplicated
  // COOP/COEP there is comma-joined, fails to parse as a structured-field item,
  // and silently drops the app to `unsafe-none`: no SharedArrayBuffer, no boot.
  // Pure string and list work, so it runs in the earliest gate.
  { name: "site-headers", file: "spike-site-headers.mjs", net: false, timeout: 60000 },
  // The other half of the delivery contract: which requests the preview Service
  // Worker takes over. Same reason it is static — the routing bug that motivated
  // it (`/@fs/` in dev matching no bypass, so the kernel worker's own module
  // imports went through the SW and died on Firefox) is invisible to the built
  // app and to Chrome, i.e. to every environment CI has. sw.js is a classic
  // script with no imports, so it runs under `vm` with a stub `self`.
  { name: "sw-routing", file: "spike-sw-routing.mjs", net: false, timeout: 60000 },
  // Two Studio tabs on one origin: each tab's previews are served by that tab, through
  // the kernel token in the preview URL. The real sw.js under `vm`, like sw-routing.
  { name: "sw-multitab", file: "spike-sw-multitab.mjs", net: false, timeout: 60000 },
  // A frame inside a preview (Nuxt DevTools' panel) reaches the ws/SSE tunnel through
  // its parent preview's shim: the real WS_SHIM in three fake windows, the panel kept
  // out of window.frames as a shadow-root iframe is.
  { name: "sw-nested-tunnel", file: "spike-sw-nested-tunnel.mjs", net: false, timeout: 60000 },
  // Static for the same reason: Document-Isolation-Policy is Chromium-only and nothing
  // in CI runs a browser. The SW's mirroring runs under `vm` like sw-routing.
  { name: "sw-isolation-policy", file: "spike-sw-isolation-policy.mjs", net: false, timeout: 60000 },
  // Same reason this one is static: nothing in CI runs a browser, and no CI runner is a
  // Mac. The word-wrap chord's whole failure mode is macOS-only, so the matcher is
  // plain JS and this drives it with the event shapes macOS produces.
  { name: "word-wrap", file: "spike-word-wrap.mjs", net: false, timeout: 60000 },
  { name: "http-llhttp", file: "spike-http-llhttp.mjs", net: false, timeout: 60000 },
  // The guest realm sweep. Node's own global object is the wrong thing to test a
  // browser sweep against, so this rebuilds a Chrome worker global from a
  // recording (scripts/fixtures/realm-globals.json) and sweeps that. Pure
  // property work, no kernel/wasm.
  { name: "realm", file: "spike-realm.mjs", net: false, timeout: 60000 },
  // The other half of "what engine is the guest standing on": Error.captureStackTrace
  // and Error.prepareStackTrace are V8 extensions half of npm treats as the language,
  // and SpiderMonkey has only the first one, returning a string. Node is V8, so a fake
  // engine is built the way the realm spike builds a fake global object — running this
  // on the host's own Error would pass while Firefox failed, which is how it shipped.
  { name: "error-stack", file: "spike-error-stack.mjs", net: false, timeout: 60000 },
  // bun:jsc serialize/deserialize, compared case by case against a recording from
  // a real bun binary. Pure JS, no kernel/wasm.
  { name: "serialize", file: "spike-serialize.mjs", net: false, timeout: 60000 },
  // Bun.listen/Bun.connect over the VM's loopback network: two real processes on
  // one socket, so it needs the kernel and the Wasm VFS.
  { name: "bun-socket", file: "spike-bun-socket.mjs", net: false, needsWasm: true, timeout: 120000 },
  // bun init / bun pm as real processes: they write and read files in the VFS, so
  // they need the kernel and the Wasm VFS.
  { name: "bun-cli", file: "spike-bun-cli.mjs", net: false, needsWasm: true, timeout: 120000 },
  // ESM→CJS loader guarantees: top-level-await async retry + circular re-export
  // live bindings (SvelteKit config / astro runtime). Pure parser, no kernel/wasm.
  { name: "esm", file: "spike-esm.mjs", net: false, timeout: 60000 },
  // Module resolver: a missing main/exports.require target falls back to the build
  // that exists (nitro's pruned ESM-only deps). createModuleSystem over host fs, no
  // kernel/wasm.
  { name: "resolve-fallback", file: "spike-resolve-fallback.mjs", net: false, timeout: 60000 },
  // Module loader: a file: URL with a ?query or #hash gets its own instance, as in
  // Node (c12/@nuxt/kit config reloads). createModuleSystem over host fs, no kernel/wasm.
  { name: "import-query", file: "spike-import-query.mjs", net: false, timeout: 60000 },
  // Breakpoint debugger: the source instrumenter + in-guest CDP Debugger backend +
  // the debug-command SharedArrayBuffer channel (real Atomics across a worker).
  // Pure JS + vendored acorn, no kernel/wasm.
  { name: "debugger", file: "spike-debugger.mjs", net: false, timeout: 60000 },
  // pnpm/cmd-shim bin unwrap: the parser, then the shim's NODE_PATH in a real guest.
  { name: "cmd-shim", file: "spike-cmd-shim.mjs", net: false, needsWasm: true, timeout: 60000 },
  // The debugger's SSR eval seam: the REAL vite ModuleRunner + ssrTransform eval
  // path (installed vite, fake fetchModule transport) against createDebugger —
  // source-line breakpoints through the AsyncFunction constructor seam, HMR
  // rebind, and the padding-offset round-trip. Pure JS + node_modules, no
  // kernel/wasm.
  { name: "debugger-ssr-seam", file: "spike-debugger-ssr-seam.mjs", net: false, timeout: 60000 },
  // Import/export/share codecs (P2): zip writer verified with Node's zlib, and
  // the shareable-URL codec round-tripped. Pure web primitives, no kernel/wasm.
  { name: "zip-share", file: "spike-zip-share.mjs", net: false, timeout: 60000 },
  { name: "tar", file: "spike-tar.mjs", net: false, timeout: 60000 },
  // Bun support (pure-JS tier): the synchronous TS/JSX transform, the Bun global
  // API surface, the bun:test runner, and the /bin/bun.js CLI source — all proven
  // with no kernel/wasm, so this runs in the Wasm-free toolchain-gate.
  { name: "bun-offline", file: "spike-bun-offline.mjs", net: false, timeout: 60000 },
  { name: "html-rewriter", file: "spike-html-rewriter.mjs", net: false, timeout: 60000 },
  // node:sqlite against the host's real node:sqlite (the oracle), the FS worker's
  // SQLite lock table, and two connections in two "processes" sharing one database.
  // The engine is the committed sqlite3.wasm and the fs is node:fs: no kernel, no
  // VFS crate, so it runs in the Wasm-free toolchain-gate on every PR.
  { name: "node-sqlite", file: "spike-node-sqlite.mjs", net: false, timeout: 60000 },
  // Python (pure-JS tier): the python/gunicorn/uvicorn/flask argv seams run as
  // real Node subprocesses, CPython-faithful SystemExit, the generated bridge
  // dispatch source, and template-registry integrity. Pyodide itself is neither
  // committed nor installed by CI, so the interpreter-backed proof has to be
  // `net` (see "python" below) — everything provable without it lives here so
  // that Python, like Bun, is gated on every PR rather than nightly.
  { name: "python-offline", file: "spike-python-offline.mjs", net: false, timeout: 60000 },
  // The notebook: what a cell execution means, and what a save does to somebody
  // else's .ipynb. The kernel program is stdlib-only Python, so this runs it on
  // the HOST's CPython — persistence between cells, tracebacks and a real SIGINT
  // are executed here rather than described. No kernel, no Wasm, no network.
  { name: "notebook", file: "spike-notebook.mjs", net: false, timeout: 120000 },
  // Every shipped template's JavaScript parses. Templates are source stored in
  // template literals, where a backslash belongs to the OUTER literal first — a
  // regex can arrive in the generated project as a comment. No kernel, no Wasm,
  // no network: `node --check` per file, so it runs on every push.
  { name: "template-syntax", file: "spike-template-syntax.mjs", net: false, timeout: 120000 },
  // Signal delivery: the real Kernel, real Workers, a real SharedArrayBuffer and a
  // real Atomics.wait park — so it proves the mid-syscall path (the one a
  // postMessage cannot reach) as well as the default action, the grace window and
  // SIGKILL staying uncatchable. No VFS, no kernel-tier build needed.
  { name: "signals", file: "spike-signals.mjs", net: false, timeout: 60000 },
  // A socket's 'close' must arrive after its 'error'. Runs every scenario on the
  // HOST's real Node as well as in the VM and requires identical transcripts, so
  // the oracle is Node itself rather than our belief about it. needsWasm: the
  // guests are three-line node:net scripts that touch no file, but booting a
  // kernel at all starts the fs worker, and that worker loads the VFS crate.
  { name: "net-close-order", file: "spike-net-close-order.mjs", net: false, needsWasm: true, timeout: 120000 },
  // timers/promises is Node's file over our internal/timers; compared with the
  // host's Node scenario by scenario. It boots a kernel, hence needsWasm.
  { name: "timers-promises", file: "spike-timers-promises.mjs", net: false, needsWasm: true, timeout: 180000 },
  // diagnostics_channel, punycode and util/colors run Node 26's own files. Same
  // transcripts as the host's real Node, plus the Node 26 colour rule stated outright.
  { name: "node-lib-extras", file: "spike-node-lib-extras.mjs", net: false, needsWasm: true, timeout: 180000 },
  // A listen() that fails with EADDRINUSE must leave the port with the server that
  // holds it, and a listen in the port's other address family (devframe's loopback
  // twin) must succeed. Same-process transcripts against the host's real Node, plus the
  // browser path (handleHttpRequest) and a second process, bounded because the
  // regression is a hang. needsWasm for the same reason as net-close-order.
  { name: "net-listen-clash", file: "spike-net-listen-clash.mjs", net: false, needsWasm: true, timeout: 120000 },
  // Cross-process UNIX sockets both ways, and the socket FILE a pipe server owns from
  // listen() to close() (GitHub #44: Nuxt chmods it and shuts its vite-node server
  // down when it is missing). needsWasm: it boots a kernel.
  { name: "xpipe", file: "probe-xpipe.mjs", net: false, needsWasm: true, timeout: 120000 },
  // A guest's global fetch() to an in-VM server (issue #7): same-process and
  // cross-process, every scenario run on the host's real Node and in the VM with
  // identical transcripts required. needsWasm: it boots a kernel.
  { name: "fetch-loopback", file: "spike-fetch-loopback.mjs", net: false, needsWasm: true, timeout: 180000 },
  // A web stream a process builds carries the closed-promise stream.finished() reads
  // (undici's fetch, so pnpm 11, aborted every response without it). Host only.
  { name: "web-globals", file: "spike-web-globals.mjs", net: false, needsWasm: false, timeout: 30000 },
  // tls.connect to an outside host answers HTTP/1.1 through fetch (pnpm 11's undici
  // dials the registry this way). Stub fetcher, so offline; needsWasm: boots a kernel.
  { name: "tls-egress", file: "spike-tls-egress.mjs", net: false, needsWasm: true, timeout: 120000 },
  // Vivari.snapshot()/restore()'s FS-worker half: a tree with node_modules, a symlink
  // and a binary round-trips into a second kernel; damaged or path-escaping bytes are
  // refused before anything is written. needsWasm: real VFS.
  { name: "tree-snapshot", file: "spike-tree-snapshot.mjs", net: false, needsWasm: true, timeout: 120000 },
  { name: "host-watch", file: "spike-host-watch.mjs", net: false, needsWasm: true, timeout: 120000 },
  { name: "bin-commands", file: "spike-bin-commands.mjs", net: false, needsWasm: true, timeout: 180000 },
  { name: "dep-export", file: "spike-dep-export.mjs", net: false, needsWasm: true, timeout: 120000 },
  // GitHub #80: *.localhost goes to the VM by default and to the host under
  // BootOptions.localhostSubdomains = "host"; plain localhost stays the VM's.
  { name: "localhost-subdomains", file: "spike-localhost-subdomains.mjs", net: false, needsWasm: true, timeout: 120000 },
  // Terminal size: a launch size, inherited by children, changed by Kernel#resize into
  // stdout 'resize' + SIGWINCH. needsWasm: it boots a kernel.
  { name: "terminal-size", file: "spike-terminal-size.mjs", net: false, needsWasm: true, timeout: 120000 },
  // A program whose stdout is the terminal sees a TTY (and one writing into a pipe
  // does not); keypress events and cursor helpers work there. needsWasm: boots a kernel.
  { name: "terminal-tty", file: "spike-terminal-tty.mjs", net: false, needsWasm: true, timeout: 120000 },
  // fs.cpSync / fsPromises.cp against the host's real Node, case by case. Needs the
  // VFS (it copies real trees), so needsWasm; the host half runs as a child process.
  { name: "fs-cp", file: "spike-fs-cp.mjs", net: false, needsWasm: true, timeout: 120000 },
  // node:sqlite inside real guest processes: `node:sqlite` resolving and bare `sqlite`
  // not, a database that is a file in the Rust VFS, OP_FILE_LOCK over the syscall
  // bridge (a writer waits for another process, a killed process's lock is released),
  // and four writers at once ending with every row and a clean integrity_check.
  { name: "node-sqlite-vm", file: "spike-node-sqlite-vm.mjs", net: false, needsWasm: true, timeout: 180000 },
  // fs.writeFileSync(fd) (pnpm's lockfile through a FileHandle) and process.getBuiltinModule (Nitro 3).
  { name: "node-fd-builtin", file: "spike-node-fd-builtin.mjs", net: false, needsWasm: true, timeout: 120000 },
  // node:test (Node's own test_runner, vendored) against the host, transcript for transcript.
  { name: "node-test", file: "spike-node-test.mjs", net: false, needsWasm: true, timeout: 120000 },
  // What an Emscripten addon (sharp's wasm32 build) reads off the runtime: process.report, fds 0-2, shared-memory randomness.
  { name: "wasm-addon-runtime", file: "spike-wasm-addon-runtime.mjs", net: false, needsWasm: true, timeout: 120000 },
  { name: "fs-errors", file: "spike-fs-errors.mjs", net: false, needsWasm: true, timeout: 120000 },
  // The VM's `sh` against dash and bash --posix, idiom by idiom (every `npm run`
  // script goes through it). KNOWN_GAPS in the spike is the measured list of what
  // it gets wrong; a gap that starts passing fails too, so the list stays honest.
  { name: "sh-diff", file: "spike-sh-diff.mjs", net: false, needsWasm: true, timeout: 300000 },
  // The HOST fs surface against the 1 MiB shared window: `fs.writeFile` and
  // `fs.readFile` hand over whole files, unlike a process's syscalls, which are
  // chunked to fit. Both directions used to fail at ~1 MiB, the write side
  // silently. Drives the real SDK + the real kernel worker through the headless
  // twin (scripts/kernel-worker.mjs), so needsWasm.
  { name: "large-fs-payloads", file: "spike-large-fs-payloads.mjs", net: false, needsWasm: true, timeout: 120000 },
  { name: "worker-pool", file: "spike-worker-pool.mjs", net: false, needsWasm: true, timeout: 120000 },
  { name: "node-cli", file: "spike-node-cli.mjs", net: false, needsWasm: true, timeout: 120000 },
  // The interactive prompts. Slower than its assertion count suggests: a REPL is
  // driven by keystrokes and every check has to wait for the guest's next turn,
  // and one case deliberately waits out a timer to prove the loop is still going.
  { name: "repl", file: "spike-repl.mjs", net: false, needsWasm: true, timeout: 180000 },
  // A stack frame has to name the user's file at the user's line. Pins the LINE, not
  // just the filename, because the two halves of that fix (naming the script, and
  // keeping the TypeScript strip from deleting lines) fail independently — and a
  // named file with a wrong line reads as authoritative while sending you elsewhere.
  { name: "stack-traces", file: "spike-stack-traces.mjs", net: false, needsWasm: true, timeout: 120000 },
  // readline, which used to answer no question at all. Keystroke-driven like the repl
  // spike, so it is slow for its assertion count. The scaffolder that motivated it is
  // spike-scaffolder on the net tier, since a real npm is something only that tier has.
  { name: "readline", file: "spike-readline.mjs", net: false, needsWasm: true, timeout: 180000 },
  // --watch, for node and bun, on the shared supervisor. Slow by nature: every
  // assertion waits for a debounce and a respawn, and shortening the waits is how
  // a watch test becomes the flaky one everybody reruns.
  { name: "watch", file: "spike-watch.mjs", net: false, needsWasm: true, timeout: 600000 },
  // A sync child's stdin: `input`, and the EOF that has to follow it. The failure
  // it guards is a HANG, so the spike bounds its own VM run rather than letting CI
  // discover the regression as a timeout with no name on it.
  { name: "child-stdin", file: "spike-child-stdin.mjs", net: false, needsWasm: true, timeout: 120000 },
  // chmod/utimes have to CHANGE something, and stat has to read back what was
  // written — mode, mtime and atime, through the path, fd and l- forms.
  { name: "fs-metadata", file: "spike-fs-metadata.mjs", net: false, needsWasm: true, timeout: 120000 },
  // HKDF (against RFC 5869's own vectors) and keys as JWKs, both directions.
  // Needs the crypto wasm, hence needsWasm; no network, no filesystem.
  { name: "crypto-jwk", file: "spike-crypto-jwk.mjs", net: false, needsWasm: true, timeout: 180000 },
  // node:zlib brotli, cross-checked both ways against the host's libbrotli —
  // self-consistency is the one failure a round trip cannot catch alone.
  { name: "zlib-brotli", file: "spike-zlib-brotli.mjs", net: false, needsWasm: true, timeout: 120000 },
  // A ref'd MessagePort holds the loop, with or without a listener. This is what
  // `vitest run` was exiting 0 in the middle of; every case runs against the host.
  { name: "port-liveness", file: "spike-port-liveness.mjs", net: false, needsWasm: true, timeout: 180000 },
  // The same rules on a browser-shaped port, where headless cannot look: only
  // onmessage starts a port there, nothing refs, and a closed peer says nothing.
  { name: "port-browser", file: "spike-port-browser.mjs", net: false, timeout: 60000 },
  // Every constant table against the host, values included — a missing constant is
  // `undefined`, which is a silently wrong number rather than an error.
  { name: "constants", file: "spike-constants.mjs", net: false, needsWasm: true, timeout: 120000 },
  // net.BlockList / net.SocketAddress against the host's real Node — every rule kind,
  // both families, and the boundaries. needsWasm for the same reason as
  // net-close-order: it boots a kernel, which starts the fs worker.
  { name: "net-blocklist", file: "spike-net-blocklist.mjs", net: false, needsWasm: true, timeout: 120000 },
  // `__vv.diag()` must say WHY a process will not exit, not just that one hasn't.
  // Holds a guest open two different ways (a ref'd timer, a stdin reader) and
  // requires the reported `alive` breakdown to tell them apart — the distinction
  // the Bun template hang investigation had no way to make. Real Kernel + Workers,
  // no VFS needed.
  { name: "diag-liveness", file: "spike-diag-liveness.mjs", net: false, needsWasm: true, timeout: 60000 },
  { name: "active-resources", file: "spike-active-resources.mjs", net: false, needsWasm: true, timeout: 120000 },
  // server.close() and close{Idle,All}Connections() reach a server's connections, on both parser backends.
  { name: "http-connections", file: "spike-http-connections.mjs", net: false, needsWasm: true, timeout: 120000 },
  // /bin programs, lazy ones included, found by a guest that searches PATH itself.
  { name: "path-programs", file: "spike-path-programs.mjs", net: false, needsWasm: true, timeout: 120000 },
  // Exit codes and kernel survival when a guest fails; needs the VFS, so needsWasm.
  { name: "fatal-errors", file: "spike-fatal-errors.mjs", net: false, needsWasm: true, timeout: 120000 },
  // The inbound HTTP body path. Offline on purpose (plain node:http, no install):
  // a binary upload used to HANG rather than fail, so this belongs on every push.
  { name: "http-binary-body", file: "spike-http-binary-body.mjs", net: false, needsWasm: true, timeout: 120000 },
  // The mirror of http-binary-body: bodies leaving an in-VM server. Asserts the
  // bytes AND the encoding chosen for them — utf8 text that starts crossing as
  // base64 is a silent 33% inflation on every dev-server response.
  { name: "http-response-bytes", file: "spike-http-response-bytes.mjs", net: false, needsWasm: true, timeout: 120000 },
  // A login that survives to the next request. The seam dropped cookies both
  // ways, so every session flow in Node was silently unusable; the jar that fixes
  // it lives in the kernel, and this drives it through a real in-VM server.
  { name: "cookie-session", file: "spike-cookie-session.mjs", net: false, needsWasm: true, timeout: 120000 },
  // util.parseEnv / process.loadEnvFile / node --env-file: one parser, Node's. The binding
  // was missing, so util.parseEnv was a function that THREW, and c12 (Nitro) only falls back
  // to the dotenv package when the value is falsy — a .env killed the dev server before it
  // printed a URL. Pinned vectors plus a differential check against the host's own parser,
  // then the in-VM surface. needsWasm: it boots a kernel.
  { name: "util-parseenv", file: "spike-util-parseenv.mjs", net: false, needsWasm: true, timeout: 120000 },
  // Persistent dependency cache (P1): pack node_modules → snapshot → wipe →
  // restore → require, against the real Wasm VFS. Offline + deterministic.
  // `needsWasm`: offline but requires the Node Wasm VFS build (pkg-node), so it
  // can't run in the Wasm-free toolchain-gate — it runs in the verify job.
  { name: "dep-cache", file: "spike-dep-cache.mjs", net: false, needsWasm: true, timeout: 120000 },
  // The other half of that: the seam between the BUILD-TIME producer
  // (scripts/gen-depcache.mjs) and the browser. Packs a host tree through the
  // shipped pack(), wraps it the way the producer ships it, and drives the
  // kernel's own decoder + import + restore against the real Wasm VFS —
  // including the key derivation, which is what decides whether a shipped asset
  // is ever looked up at all. Offline: the fixture is hand-built, because what
  // a real template adds is size and size is not what fails.
  { name: "depcache-shipped", file: "spike-depcache-shipped.mjs", net: false, needsWasm: true, timeout: 120000 },
  // The optional network relay (kernel-host/net-relay.js + scripts/net-relay.mjs):
  // boots the reference relay as a child on a random loopback port and drives a
  // real kernel through it both ways — an OAuth-shaped callback IN to an in-VM
  // http server bound on the host, an echo round-trip OUT via net.connect — and
  // that with no relay configured an external dial is refused exactly as before.
  // Offline: every socket is loopback on this machine.
  { name: "net-relay", file: "spike-net-relay.mjs", net: false, needsWasm: true, timeout: 90000 },
  // The Next template's postinstall seeds a 30.4 MB wasm SWC package into Next's
  // cache dir. It has to LINK, not copy: a copy is 30 MB through the sync bridge
  // plus 30 MB of duplicate in the VFS heap, at the end of the install where no
  // progress UI is watching. Runs the shipped script and asserts the inode.
  { name: "seed-swc", file: "spike-seed-swc.mjs", net: false, needsWasm: true, timeout: 120000 },
  // Bun runtime on the real kernel (offline): bun --version, zero-config `bun run
  // app.ts` (TS strip + Bun global), Bun.serve preview through the http bridge,
  // and `bun test`. Needs the Node Wasm VFS build → runs in the verify job.
  // bun:test's matcher table against the one recorded from the binary. Offline and
  // Wasm-free: it builds bun:test directly, because the thing being checked is the
  // table, not the kernel.
  { name: "bun-test-matchers", file: "spike-bun-test-matchers.mjs", net: false, timeout: 60000 },
  { name: "bun", file: "spike-bun.mjs", net: false, needsWasm: true, timeout: 120000 },
  // Every template in the studio's "Bun" tab, run from its SHIPPED bytes: the file
  // map and manifest are read out of templates.ts and the manifest's own `dev`
  // command is run in the kernel. The spike above proves the APIs; this proves the
  // things a user actually clicks. Offline — the Bun templates take no runtime
  // dependencies, which the spike asserts rather than assumes.
  { name: "bun-templates", file: "spike-bun-templates.mjs", net: false, needsWasm: true, timeout: 180000 },
  // --- network: graduated templates gated here -------------------------------
  // The SDK's public types in a CONSUMER program: TypeScript 5.9 / 6.0 / 7, with and
  // without @types/node 26, with and without the async-iterable DOM lib. The SDK's
  // own typecheck sees one environment; OutputStream broke in two others (#111).
  // Net only because it installs the compilers with the host's npm.
  { name: "sdk-consumer-types", file: "spike-sdk-consumer-types.mjs", net: true, timeout: 300000 },
  { name: "koa", file: "spike-koa.mjs", net: true },
  { name: "hono", file: "spike-hono.mjs", net: true },
  // The S3 template. Installs the AWS SDK (net), then talks to an in-VM S3 that
  // verifies SigV4 byte for byte — so the signing is gated, not just the wiring.
  { name: "s3", file: "spike-s3.mjs", net: true, needsWasm: true, timeout: 300000 },
  // The shipped session template on real express-session. The offline
  // cookie-session spike gates the jar itself; this one exists for what a
  // hand-written server cannot check — a SIGNED, url-encoded `connect.sid` that
  // express-session parses back, and regenerate() rotating it on login.
  { name: "session-studio", file: "spike-session-studio.mjs", net: true, needsWasm: true, timeout: 300000 },
  { name: "h3", file: "spike-h3.mjs", net: true },
  { name: "fastify", file: "spike-fastify.mjs", net: true },
  // The flagship template, and the last of them to get a gate. It differs from its
  // neighbours in reading the SHIPPED template rather than a copy of it, including
  // the dev command — see the spike's header.
  // One gate for all 40 shipped lockfiles: installs each template in the VM from
  // its generated lock and asserts the tree is usable. Measured at 163s for the
  // full corpus on a warm in-VM npm cache; the timeout is generous because a
  // cold runner pays for every tarball.
  { name: "template-locks", file: "spike-template-locks.mjs", net: true, needsWasm: true, vendor: VENDORS.locks, timeout: 1800000 },
  { name: "react", file: "spike-react.mjs", net: true, needsWasm: true, vendor: VENDORS.locks, timeout: 600000 },
  { name: "preact", file: "spike-preact.mjs", net: true, vendor: VENDORS.locks },
  { name: "lit", file: "spike-lit.mjs", net: true, vendor: VENDORS.locks },
  { name: "solid", file: "spike-solid.mjs", net: true, vendor: VENDORS.locks },
  // Svelte + Qwik round out the Vite frontend variants (same runViteSpike gates as
  // preact/lit/solid: install, dev-server bind, GET / with the title marker,
  // /@vite/client, and the entry module — the last one is what catches a broken
  // Svelte compiler pass or Qwik optimizer plugin).
  //
  // Svelte is on Vite 8 since rolldown fixed the wasi tokio lifecycle, and carries one
  // extra gate the others do not: it runs the TWO rolldown dep-optimize passes the old
  // panic needed, and since neither pass is distinguishable in the log it asserts the
  // second one's `.vite/deps_ssr` instead.
  //
  // Qwik is still on Vite 7, and a note here briefly said that was the same bug and
  // therefore an unexamined pin. Wrong: `@builder.io/qwik@1.x` caps `peer vite ">=5 <8"`,
  // so Vite 8 is an ERESOLVE and the pin is required for as long as the template is on
  // v1. Re-measured on 1.20.4. Its spike header has the Qwik 2 numbers.
  { name: "svelte", file: "spike-svelte.mjs", net: true, vendor: VENDORS.locks },
  { name: "qwik", file: "spike-qwik.mjs", net: true, vendor: VENDORS.locks },
  { name: "vue", file: "spike-vue.mjs", net: true, vendor: VENDORS.locks },
  // Ember on Embroider + Vite, and the one frontend variant that is NOT pinned back:
  // it runs a single (client) rolldown pass, so Vite 8 holds. Reads the shipped bytes,
  // and gates the .gjs transform by content rather than by status — see its header.
  { name: "ember", file: "spike-ember.mjs", net: true, vendor: VENDORS.locks },
  // The Nest template's save -> recompile -> restart. Was probe-nest-watch.mjs, wired
  // into nothing and unable to start for want of an `npm` built-in that had been
  // removed; see the spike's header for why an unrunnable artifact was worse than none.
  { name: "nest-watch", file: "spike-nest-watch.mjs", net: true, needsWasm: true, timeout: 600000 },
  // VV_NO_HOST_ALS=1: its RSC-refresh gate exists for the AsyncLocalStorage
  // POLYFILL (the studio's browser-worker path), which the host's real ALS hides.
  { name: "next", file: "spike-next.mjs", net: true, env: { VV_NO_HOST_ALS: "1" }, timeout: 600000 },
  { name: "docusaurus", file: "spike-docusaurus.mjs", net: true, timeout: 600000 },
  { name: "vitepress", file: "spike-vitepress.mjs", net: true, timeout: 600000 },
  { name: "webpack", file: "spike-webpack.mjs", net: true },
  // Rspack/Rsbuild — the Rust bundler (@rspack/binding-wasm32-wasi, a
  // wasm32-wasip1-threads build) runs in-VM. rspack: build + serve; rsbuild: dev
  // server. Rust-core installs are heavy, so give them the longer budget.
  { name: "rspack", file: "spike-rspack.mjs", net: true, timeout: 600000 },
  { name: "rsbuild", file: "spike-rsbuild.mjs", net: true, timeout: 600000 },
  // Rspress (docs SSG on Rsbuild) — same wasm Rspack binding, plus an MDX/React/Shiki
  // pipeline and a much larger dep tree than plain Rsbuild, so budget like Docusaurus.
  { name: "rspress", file: "spike-rspress.mjs", net: true, timeout: 900000 },
  // Starlight (docs SSG on Astro) — Astro's first in-VM Vite build plus a content-collection
  // pipeline; installs ~500 packages, so budget like the other docs templates.
  { name: "starlight", file: "spike-starlight.mjs", net: true, timeout: 900000 },
  // The STUDIO-shape counterpart, and the gate that should have existed first: spike-starlight
  // above drives npm through the kernel directly, which passed while the browser hung. This one
  // uses the shared loader + /bin shims + baseProcEnv + the interactive shell's VV_RUN, and
  // budgets the registry metadata a cold install pulls (see its header).
  // Takes the packed npm asset for the same reason npm-studio does — it unpacks it through the
  // shared loader — and so it carries the same `vendor`. Without one it did not fail honestly:
  // it exited 2 on its own preflight in 0.0s, and whether that happened depended on whether
  // some EARLIER spike in the same run had provisioned the asset first. `npm-studio` does, and
  // sorts after both of these, so a full `spikes:net` run failed the pair and then provisioned
  // the very thing they were missing.
  { name: "starlight-studio", file: "spike-starlight-studio.mjs", net: true, vendor: VENDORS.npmAsset, timeout: 900000 },
  // Measures whether a PRE-BUILT dep-cache snapshot could replace a heavy template's first
  // install: install once, snapshot, wipe, restore, compare. Asserts a speedup RATIO rather
  // than a wall-clock budget so it does not go flaky on slower CI.
  { name: "starlight-depcache", file: "spike-starlight-depcache.mjs", net: true, vendor: VENDORS.npmAsset, timeout: 900000 },
  { name: "vitest", file: "spike-vitest.mjs", net: true },
  // Tailwind v4: proves the lightningcss -> lightningcss-wasm alias + the
  // @tailwindcss/oxide-wasm32-wasi selection let the v4 dev server generate CSS
  // in-VM. Rust-core install is heavy, so use the longer budget.
  { name: "tailwind", file: "spike-tailwind.mjs", net: true, timeout: 600000 },
  { name: "angular", file: "spike-angular.mjs", net: true, timeout: 600000 },
  // In-VM databases (WASM SQL engines). PGlite ships ~16 MB of WASM + data, so
  // its install + first-boot compile need a longer budget.
  { name: "sqlite", file: "spike-sqlite.mjs", net: true },
  // sharp's wasm32 build (what @nuxt/image's IPX resizes with), pthreads included.
  { name: "sharp", file: "spike-sharp.mjs", net: true, timeout: 600000 },
  // @libsql/client's local file: database (and drizzle on it) on node:sqlite's SQLite.
  { name: "libsql", file: "spike-libsql.mjs", net: true },
  { name: "pglite", file: "spike-pglite.mjs", net: true, timeout: 900000 },
  // Server-Sent Events over the vv-sse tunnel (streams past the buffered HTTP proxy).
  { name: "sse", file: "spike-sse.mjs", net: true },
  // GraphQL Yoga API + demo UI (queries via GET/POST + a mutation).
  { name: "graphql", file: "spike-graphql.mjs", net: true },
  // FeathersJS (Koa transport) REST service — find() + create().
  { name: "feathers", file: "spike-feathers.mjs", net: true },
  // Nitro (unjs) CLI dev server — rollup build + auto-imports, longer budget.
  { name: "nitro", file: "spike-nitro.mjs", net: true, timeout: 600000 },
  // Socket.IO showcase — UI + client script + engine.io handshake in-VM.
  { name: "socketio", file: "spike-socketio.mjs", net: true },
  // Slidev (Vite + Vue) CLI dev server — first build is heavy, longer budget.
  { name: "slidev", file: "spike-slidev.mjs", net: true, timeout: 600000 },
  // tRPC server — raw .ts entry through OC's loader (no `export type`), typed query.
  { name: "trpc", file: "spike-trpc.mjs", net: true },
  // Env ergonomics — inline `NAME=value cmd` prefix (via npm run), node --env-file,
  // and the dotenv package all loading a .env in-VM.
  { name: "dotenv", file: "spike-dotenv.mjs", net: true },
  // Bun install: `bun add <pkg>` delegates to the real npm CLI in-VM, writes a
  // text bun.lock, then a TS entry imports the installed dep. Network + Wasm VFS.
  { name: "bun-install", file: "spike-bun-install.mjs", net: true, needsWasm: true },
  // Astro dev server — Vite + @astrojs/compiler (Go/wasm) + esbuild; exercises the full
  // loader stack (live-binding fallback, globalThis.fs pre-seat, re-export getters). Heavy.
  { name: "astro", file: "spike-astro.mjs", net: true, timeout: 600000 },
  // The shipped Nuxt template (Nuxt 4, Vite 8): renders, serves the Vite client,
  // and pushes a js-update over the HMR socket on save. Its graduation gate.
  { name: "nuxt", file: "spike-nuxt.mjs", net: true, vendor: VENDORS.locks, timeout: 600000 },
  // The other Vite 8 SSR meta-framework, and the last template the rolldown-wasi
  // second-bundle panic held back. Its headline gate is the (ssr) dep-optimize pass
  // completing: it asserts `/` comes back server-RENDERED, since the panic's shape
  // was a dev server that bound its port and then served nothing.
  { name: "sveltekit", file: "spike-sveltekit.mjs", net: true, vendor: VENDORS.locks, timeout: 600000 },
  // The shipped Hamur template (a Bun framework): `bun install`, `bun run dev`, GET /.
  // The install passes; the dev server is red until the Bun shim has HTML imports and
  // Bun.serve's dev bundler. The template stays experimental until this passes. No
  // `vendor`: Hamur is not in the lock COVERAGE.
  { name: "hamur", file: "spike-hamur.mjs", net: true, needsWasm: true, vendor: VENDORS.locks, timeout: 600000 },
  // The breakpoint debugger's SSR eval seam, IN-VM: boots a kernel, installs real
  // vite, runs an SSR backend under VV_DEBUG, and drives the real CDP flow over the
  // debug SAB — breakpoint on an SSR module's ORIGINAL .ts line -> Debugger.paused at
  // that source line through the real ModuleRunner -> evaluateOnCallFrame -> stepOver
  // -> resume -> response completes; plus the node_modules exclusion and a
  // no-VV_DEBUG control boot. The offline seam spike (debugger-ssr-seam) proves the
  // same seam on the host with a fake transport; this one is the in-VM acceptance.
  // needsWasm: it boots a kernel.
  { name: "debugger-ssr", file: "spike-debugger-ssr.mjs", net: true, needsWasm: true, timeout: 900000 },
  // Python: the WSGI/ASGI bridge + the seven Python templates, driven against real
  // Pyodide. Kernel-free by necessity (bootPyodide can't be reached from Node —
  // see the header of the spike), so it proves Python semantics and protocol
  // conversion, not the preview tunnel. `net` because Django/Flask come from PyPI
  // via micropip and pytest from the Pyodide CDN; the pyodide npm package is
  // provisioned into the same scratch dir vendor-pyodide.mjs uses.
  { name: "python", file: "spike-python-bridge.mjs", net: true, timeout: 600000 },
  // The notebook's TRANSPORT: the launch string studio-kernel.ts types, typed at
  // the real shell, driving the real launcher, runtime, driver and interpreter,
  // with the frames required back into a real NotebookSession. Every other
  // notebook gate tests one end of that wire; three "I pressed Run and nothing
  // happened" reports shipped between them. `net` for the vendored interpreter,
  // which is also why it is the one spike that boots Pyodide from Node.
  { name: "notebook-transport", file: "spike-notebook-transport.mjs", net: true, vendor: VENDORS.pyodide, timeout: 600000 },
  // Ctrl-C at an idle `>>>`: the real runtime + Pyodide against a scripted
  // OP_READ_STDIN that models Kernel#signal's EINTR. The kernel half is in `signals`.
  { name: "python-repl-interrupt", file: "spike-python-repl-interrupt.mjs", net: true, vendor: VENDORS.pyodide, timeout: 180000 },
  // --- crypto-driven libraries (need `npm run build:crypto:node`) -------------
  // jsonwebtoken/jws: HS256/384/512 through the Wasm createHmac + the symmetric
  // KeyObject shim, and the RS256/PS256 asymmetric path through createSign/
  // createVerify. Proves the crypto layer holds up under a real library rather
  // than under our own unit calls.
  { name: "jwt", file: "spike-jwt.mjs", net: true, needsWasm: true },
  // jose importX509: the phase-3 X.509 driver. Imports a public key straight out
  // of a certificate via createPublicKey(certPem) and verifies a JWT with it
  // (RS256 + ES256), off the committed throwaway certs in scripts/fixtures/x509.
  { name: "jose", file: "spike-jose.mjs", net: true, needsWasm: true },
  // --- package managers: the North Star gate ---------------------------------
  // Running the REAL npm/yarn/pnpm/corepack CLIs in-VM is the headline capability
  // (README/roadmap), so it gets gated rather than hand-run. Each PM has two
  // spikes and they prove different things, so both are registered:
  //   <pm>         — the CLI loaded off the host disk: boots, does a live https
  //                  request through the in-VM stack, and completes a real install.
  //   <pm>-studio  — the BROWSER delivery path studio actually ships: the packed
  //                  vendor asset decodes + unpacks through the shared kernel-host
  //                  loader, and the CLI resolves on PATH via its /bin shim.
  // All of them drive the kernel, hence `needsWasm`. The `vendor` entries are what
  // make them runnable unattended — without one, the spike exits 2 on its own
  // "no vendored <pm>" preflight, which would register as a permanent FAIL.
  // `env` is how the tier turns on a spike's opt-in gates. Several of these were
  // written to be hand-run, so their most expensive assertion sits behind an env
  // flag AND initialises its ok-flag to `true` — skipping it does not merely skip,
  // it PASSES. Registering them without this table therefore bought a green tier
  // that had checked `--version` and nothing else: the four -studio spikes each
  // finished in under a second, never installing anything. The tier owns the
  // policy, so the flags belong here rather than flipped in each spike.
  //
  // npm additionally covers ground npm-studio does not: lifecycle scripts
  // (pre/post-install), the node-gyp stub being non-fatal, a dep's own JS
  // postinstall, .bin shim creation, `npm exec`, and an `npm ci` reinstall — three
  // full installs, hence the long budget. All of that is VV_PHASE2.
  { name: "npm", file: "spike-npm.mjs", net: true, needsWasm: true, env: { VV_PHASE2: "1" }, timeout: 600000 },
  // An interactive scaffolder, answered keystroke by keystroke. Net because it needs
  // the vendored npm; the readline API it exercises is covered offline.
  { name: "scaffolder", file: "spike-scaffolder.mjs", net: true, needsWasm: true, timeout: 180000 },
  { name: "npm-studio", file: "spike-npm-studio.mjs", net: true, needsWasm: true, vendor: VENDORS.npmAsset, env: { VV_NET: "1" }, timeout: 180000 },
  { name: "yarn", file: "spike-yarn.mjs", net: true, needsWasm: true, vendor: VENDORS.yarn, timeout: 600000 },
  { name: "yarn-studio", file: "spike-yarn-studio.mjs", net: true, needsWasm: true, vendor: VENDORS.yarnAsset, env: { VV_NET: "1" }, timeout: 180000 },
  // pnpm is the riskiest PM: real worker_threads for fetch/extract and a SYMLINKED
  // node_modules, on a ~20 MB / 900-file tree. Long budget for both.
  { name: "pnpm", file: "spike-pnpm.mjs", net: true, needsWasm: true, vendor: VENDORS.pnpm, timeout: 600000 },
  { name: "pnpm-studio", file: "spike-pnpm-studio.mjs", net: true, needsWasm: true, vendor: VENDORS.pnpmAsset, env: { VV_NET: "1" }, timeout: 300000 },
  // The monorepo template under the vendored pnpm: pnpm 11 reads nodeLinker only
  // from pnpm-workspace.yaml, and the isolated store breaks this template's preview.
  { name: "pnpm-monorepo", file: "spike-pnpm-monorepo.mjs", net: true, needsWasm: true, vendor: VENDORS.pnpmAsset, timeout: 600000 },
  // corepack proves the download->gunzip->untar->sha512-verify->exec path, so a
  // project can pin any yarn/pnpm version rather than only our vendored one.
  { name: "corepack", file: "spike-corepack.mjs", net: true, needsWasm: true, vendor: VENDORS.corepack, timeout: 600000 },
  { name: "corepack-studio", file: "spike-corepack-studio.mjs", net: true, needsWasm: true, vendor: VENDORS.corepackAsset, env: { VV_NET: "1" }, timeout: 300000 },
  // --- other real toolchains -------------------------------------------------
  // TypeScript 7 (tsgo): the Go/wasm compiler boots in a Process Worker off
  // globalThis.fs and type-checks VFS files. Gates both directions — a clean
  // project exits 0, and a real type error exits non-zero with a TS diagnostic
  // (without that second gate a compiler that never checks anything would pass).
  { name: "tsgo", file: "spike-tsgo.mjs", net: true, needsWasm: true, vendor: VENDORS.tsgo, timeout: 600000 },
  { name: "tsgo-studio", file: "spike-tsgo-studio.mjs", net: true, needsWasm: true, vendor: VENDORS.tsgoAsset, timeout: 300000 },
  // WebSocket template end-to-end: the kernel routes a tunneled ws 'open' to the
  // real `ws` backend on :3001 and relays frames BOTH ways (server push + a
  // client->server->client echo). No install in-VM, so a short budget is enough.
  { name: "ws-demo", file: "spike-ws-demo.mjs", net: true, needsWasm: true, vendor: VENDORS.wsDemo, timeout: 120000 },
  // --- the one view test -----------------------------------------------------
  // The notebook's SURFACE, rendered headlessly under <StrictMode>: does every
  // cell get a live editor holding that cell's source. `net` only because it
  // installs React and a DOM off the registry — it touches no network of its own
  // and needs neither the kernel nor Wasm. It is here because the notebook
  // shipped with every cell editor dead while spike-notebook's 186 assertions
  // passed; see that file's header.
  { name: "notebook-view", file: "spike-notebook-view.mjs", net: true, vendor: VENDORS.nbView, timeout: 120000 },
];

const args = process.argv.slice(2);
const tier = args.includes("--offline") ? "offline" : args.includes("--net") ? "net" : "all";
const filters = args.filter((a) => !a.startsWith("--"));
const DEFAULT_TIMEOUT = Number(process.env.VV_SPIKE_TIMEOUT || 360000);

// A filter is a substring match and stays one: that is how the verify job's `bun`
// deliberately re-runs bun-offline and bun-templates alongside it. But a substring
// cannot say "this one and nothing else", and one of them could not: `lit` also
// selects sqlite and pglite, so template-gate's "framework templates must start
// their dev server" step was running two in-VM database spikes it does not name,
// and a failure in either would have been read as a template that stopped booting.
// A trailing `$` anchors the filter to the whole name, which is the only thing the
// substring form cannot express. Opt-in, so every existing filter is unaffected.
// Shared with spike-ci-tiers.mjs, which has to select the way this does — see the
// header of lib/spike-filter.mjs.
let selected = SPIKES.filter((s) => (tier === "all" ? true : tier === "net" ? s.net : !s.net));
if (filters.length) selected = selected.filter((s) => filters.some((f) => matchesFilter(s.name, f)));
// Drop spikes whose file doesn't exist yet, with a note (keeps the runner robust
// as the spike set evolves).
// Everything dropped below is recorded rather than only announced, so the summary can
// say what it did not run — see the note beside that line.
const skipped = [];
selected = selected.filter((s) => {
  const exists = fs.existsSync(path.join(ROOT, "scripts", s.file));
  if (!exists) {
    console.log(`  (skip ${s.name}: scripts/${s.file} not found)`);
    skipped.push({ name: s.name, why: `scripts/${s.file} not found` });
  }
  return exists;
});
// Drop spikes that need the Node Wasm VFS when it hasn't been built. Keeps the
// Wasm-free gate (toolchain-gate) green; these run in the verify job where the
// crates are built (see .github/workflows/ci.yml).
const WASM_VFS = path.join(ROOT, "packages/vfs/pkg-node/vivari_vfs.js");
selected = selected.filter((s) => {
  if (s.needsWasm && !fs.existsSync(WASM_VFS)) {
    console.log(`  (skip ${s.name}: Wasm VFS not built — run 'npm run build:vfs:node')`);
    skipped.push({ name: s.name, why: "Wasm VFS not built (npm run build:vfs:node)" });
    return false;
  }
  return true;
});

if (selected.length === 0) {
  console.error("No spikes selected.");
  process.exit(2);
}

async function ensureVendoredNpm() {
  if (fs.existsSync(path.join(VENDOR_NPM, "bin/npm-cli.js"))) return true;
  console.log("\n== provisioning vendored npm at " + VENDOR_DIR + " ==");
  fs.rmSync(VENDOR_DIR, { recursive: true, force: true });
  fs.mkdirSync(VENDOR_DIR, { recursive: true });
  const r = await spawnInherit("npm", ["install", "npm@10.9.2", "--no-save", "--no-audit", "--no-fund"], VENDOR_DIR);
  return r === 0 && fs.existsSync(path.join(VENDOR_NPM, "bin/npm-cli.js"));
}

/** Absolute path a `vendor` spec produces, and which the spike is handed as argv[2]. */
function vendorRoot(v) {
  return v.script ? path.join(ROOT, v.asset) : path.resolve(v.dir, v.arg);
}

/** Provision one `vendor` spec (see VENDORS). Idempotent; returns false if it failed. */
async function ensureVendor(v) {
  const root = vendorRoot(v);
  const probe = v.script ? root : path.join(root, v.probe);
  if (fs.existsSync(probe) && !v.always) return true;
  if (v.script) {
    const extra = v.args ? ["--", ...v.args] : [];
    console.log(`\n== provisioning ${v.asset} (npm run ${[v.script, ...extra].join(" ")}) ==`);
    const r = await spawnInherit("npm", ["run", v.script, ...extra], ROOT);
    return r === 0 && fs.existsSync(probe);
  }
  console.log(`\n== provisioning ${v.install.join(" ")} at ${v.dir} ==`);
  fs.rmSync(v.dir, { recursive: true, force: true });
  fs.mkdirSync(v.dir, { recursive: true });
  const r = await spawnInherit("npm", ["install", ...v.install, "--no-save", "--no-audit", "--no-fund"], v.dir);
  return r === 0 && fs.existsSync(probe);
}

function spawnInherit(cmd, argv, cwd) {
  return new Promise((resolve) => {
    const c = spawn(cmd, argv, { cwd, stdio: "inherit" });
    c.on("close", (code) => resolve(code | 0));
  });
}

function runSpike(s) {
  return new Promise((resolve) => {
    const timeout = s.timeout || DEFAULT_TIMEOUT;
    const started = Date.now();
    let timedOut = false;
    // argv[2] is the vendored tree the spike loads off the host disk. Spikes with
    // their own scratch dir get that; everything else gets the shared real npm.
    // (The `-studio` spikes read their packed asset from the repo and ignore it.)
    const vendorArg = s.vendor?.install ? vendorRoot(s.vendor) : VENDOR_NPM;
    const child = spawn("node", [path.join("scripts", s.file), vendorArg], {
      cwd: ROOT,
      env: { ...process.env, ...(s.env || {}) },
      stdio: process.env.VV_LIVE === "1" ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let buf = "";
    if (child.stdout) child.stdout.on("data", (d) => (buf += d));
    if (child.stderr) child.stderr.on("data", (d) => (buf += d));
    const killer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }, timeout);
    child.on("close", (code) => {
      clearTimeout(killer);
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      const pass = !timedOut && code === 0;
      if (!pass && process.env.VV_LIVE !== "1") {
        // The tail alone can miss the failing check: a spike that dumps its logs
        // after the checks (net-relay does) pushes the ✗ line out of the window,
        // and the CI log then says FAIL without saying which check. So print every
        // ✗ line, with the indented detail lines under it, ahead of the tail.
        const lines = buf.split("\n");
        const failing = [];
        for (let i = 0; i < lines.length; i++) {
          if (!/^\s*✗ /.test(lines[i])) continue;
          failing.push(lines[i]);
          while (i + 1 < lines.length && /^ {5,}\S/.test(lines[i + 1])) failing.push(lines[++i]);
        }
        if (failing.length) console.log("  failed checks:\n" + failing.join("\n") + "\n  ── tail ──");
        console.log(buf.slice(-2000));
      }
      console.log(`  ${pass ? "PASS" : "FAIL"}  ${s.name.padEnd(16)} (${secs}s${timedOut ? ", TIMED OUT" : `, exit ${code}`})`);
      resolve({ name: s.name, pass });
    });
  });
}

console.log(`Spike runner: tier=${tier}, ${selected.length} spike(s): ${selected.map((s) => s.name).join(", ")}`);
// The differential spikes run the same script on this host and in the VM and compare
// the transcripts, so on this machine the HOST is the oracle. On any Node but the line
// the runtime reports (NODE_TAG) that oracle is a different implementation, and a
// difference it produces is not a regression: say so once, up front, instead of letting
// a contributor attribute a red spike to their change. spike-util-parseenv skips its
// host half in that case; the rest of each spike still runs.
if (process.version !== NODE_TAG) {
  console.log(
    `note: host Node ${process.version} is not the runtime line (${NODE_TAG}). The differential spikes use the host as their oracle, so host-caused differences here are expected, not a regression.`,
  );
}

const needNet = selected.some((s) => s.net);
if (needNet && !(await ensureVendoredNpm())) {
  console.error("Failed to provision vendored npm; cannot run network spikes.");
  process.exit(2);
}

const results = [];
for (const s of selected) {
  console.log(`\n=== spike: ${s.name} (${s.net ? "network" : "offline"}) ===`);
  // Provisioning failure is a FAIL, not a skip: these spikes exit 2 on their own
  // "no vendored <x>" preflight, and a gate that quietly disappears when its
  // input is missing is the failure mode this table exists to avoid.
  if (s.vendor && !(await ensureVendor(s.vendor))) {
    console.log(`  FAIL  ${s.name.padEnd(16)} (could not provision ${s.vendor.asset || s.vendor.install.join(" ")})`);
    results.push({ name: s.name, pass: false });
    continue;
  }
  results.push(await runSpike(s));
}

// A SPIKE YOU ASKED FOR BY NAME AND DID NOT GET IS A FAILURE, not a skip. The
// distinction is in how the runner was invoked and so cannot be forgotten: a bare tier
// (`--offline`) legitimately drops the Wasm gates on a machine without the crates,
// while every naming invocation — all of CI's — is a caller who listed these gates
// because this job is where they run. `--no-skips` was the other candidate and this is
// better for one reason: a flag protects the jobs someone remembered to put it on, and
// the next job added is the one that matters.
const missing = filters.length ? skipped : [];

const failed = results.filter((r) => !r.pass);
console.log("\n──────────────── summary ────────────────");
for (const r of results) console.log(`  ${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
// The skipped ones are named HERE, not only where they were dropped. A skip takes a
// spike out of the selection, so it leaves the denominator too, and this line used to
// read `19/19 passed` for a run that had quietly not run 26 of the tier's 45 gates —
// with the reason scrolled far above, and exit 0 under it. A sign-off was given on
// that number. A count that moves with what was skipped is not a count of the tier.
for (const s of skipped) console.log(`  ${missing.length ? "MISS" : "SKIP"}  ${s.name}  (${s.why})`);
console.log(
  `  ${results.length - failed.length}/${results.length} passed` +
    (skipped.length ? `, ${skipped.length} SKIPPED of ${results.length + skipped.length} in this tier` : ""),
);
if (missing.length) {
  console.log(`\n  ${missing.length} spike(s) named on the command line did not run. That is a failure:`);
  console.log("  you asked for them here, so this is the job that was supposed to have what they need.");
}
process.exit(failed.length || missing.length ? 1 : 0);
