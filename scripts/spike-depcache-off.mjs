// Spike (OFFLINE, Wasm-free): `Vivari.boot({ depCache: false })` turns the dependency
// cache off end to end.
//
// The option is for an embedder that restores node_modules itself, for whom the cache
// was pure cost: after every install with a new lockfile the kernel packed the whole
// tree into OPFS (591 MB for a Nuxt starter with @nuxt/ui under pnpm). Off means three
// things, in two workers: no snapshot is packed (maybeSnapshotDeps), none is restored
// (tryRestoreDeps), and the FS worker never creates vv-depcache/. Those workers only
// run in a browser, so this reads the wiring off their source, one hop at a time, and
// fails naming the hop that broke. What each check reads is the smallest piece that
// carries the meaning: a function's first guard, not "the file mentions depCacheOn".
//
//   run:  node scripts/spike-depcache-off.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};

// The body of a top-level `[async ]function name(` up to the next top-level declaration.
function body(src, name) {
  const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, "m"));
  if (start < 0) return "";
  const rest = src.slice(start + 1);
  const end = rest.search(/^(?:async )?function |^const |^let |^export /m);
  return end < 0 ? rest : rest.slice(0, end);
}
// The first `if (…)` in a body, which is where an off switch has to be.
const firstGuard = (fn) => (fn.match(/if \(([^)]*)\)/) || [])[1] || "";

const vivari = read("packages/core/src/vivari.ts");
const bridge = read("packages/core/src/bridge.ts");
const kw = read("packages/core/src/workers/kernel-worker.ts");
const fsw = read("packages/core/src/workers/fs-worker.ts");
const types = read("packages/core/src/types.ts");

console.log("== the option reaches the kernel worker ==");
ok(/depCache\?: boolean;/.test(types), "BootOptions declares depCache");
ok(/bridge\.boot\([^)]*options\.depCache \?\? true[,)]/.test(vivari), "Vivari.boot passes options.depCache, on by default");
ok(/boot\([^)]*depCache = true[,)]/.test(bridge) && /type: "init"[^}]*\bdepCache\b/.test(bridge), "KernelBridge.boot puts it on the init message");
ok(/depCacheOn = m\.depCache !== false;/.test(kw), "the kernel worker reads it off init, on unless explicitly false");

console.log("== the kernel worker packs and restores nothing ==");
ok(/!depCacheOn\b/.test(firstGuard(body(kw, "tryRestoreDeps"))), "tryRestoreDeps returns before anything else when it is off");
ok(/!depCacheOn\b/.test(firstGuard(body(kw, "maybeSnapshotDeps"))), "maybeSnapshotDeps returns before anything else when it is off");
// tryFetchShippedSnapshot would fetch and import a shipped snapshot; only tryRestoreDeps may call it.
const shippedCallers = [...kw.matchAll(/tryFetchShippedSnapshot\(/g)].length;
ok(shippedCallers === 2 && /tryFetchShippedSnapshot\(/.test(body(kw, "tryRestoreDeps")), "the shipped-snapshot fetch is reached only through tryRestoreDeps");

console.log("== the FS worker never opens vv-depcache/ ==");
const compressAt = kw.indexOf('type: "fs-set-compression"');
const depAt = kw.indexOf('type: "fs-set-depcache", on: depCacheOn');
ok(depAt > 0, "the kernel worker sends fs-set-depcache with the option");
ok(depAt > compressAt && !/\bawait\b/.test(kw.slice(compressAt, depAt)), "…right after the compression gate, with no await between them and the FS worker's creation");
const handlerAt = fsw.indexOf('d.type === "fs-set-depcache"');
const queueAt = fsw.indexOf("if (server) handle(d);");
ok(handlerAt > 0 && handlerAt < queueAt, "the FS worker applies it on arrival, not behind the boot queue");
const initAt = fsw.search(/await initKernel\(/);
const openAt = fsw.indexOf("await createOpfsDepStorage()");
const guard = fsw.slice(fsw.lastIndexOf("if (", openAt), openAt);
ok(openAt > initAt && initAt > 0, "vv-depcache/ is opened only after the VFS boots, so the message has arrived by then");
ok(/^if \(depCacheOn &&/.test(guard), "…and only when the option is on");

console.log(failed ? `\nFAILED: ${failed}` : "\nall passed");
process.exit(failed ? 1 : 0);
