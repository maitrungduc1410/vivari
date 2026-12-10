// Spike (OFFLINE, Wasm-free): the boot restore is SCOPED — a tab materializes the
// projects it opens, not every project on the origin — and what it leaves behind stays
// in the shared index until something asks for it.
//
// WHY THIS EXISTS. The OPFS mirror's manifest is per ORIGIN: one index for every project
// plus the package-manager caches. restore() used to replay all of it into a tab's VFS,
// so a tab paid RAM and boot time for projects it never opens, and a second tab paid it
// again. BootOptions.deferRestoreRoots leaves the named project subtrees on OPFS and
// BootOptions.deferCacheFiles does the same, per FILE, for the package-manager caches; a
// project comes back with a "vv-restore-roots" request when its tab opens it, a cache
// body on the first syscall that reads it. The properties that make that safe — the
// deferred entries still merged into the shared index, an idempotent hydrate, a delete
// that is not undone, a cache body replayed once — are invisible in a browser until
// something is lost, so they are asserted here.
//
// HOW IT IS GATED. scripts/lib/fake-opfs.mjs is the in-memory OPFS + Web Locks + VFS
// facade the other OPFS spikes drive opfs-persistence.js against; each "tab" is a real
// createOpfsPersistence over its own fake VFS, and the tabs that share an origin share
// one fake OPFS and one fake lock manager. No kernel and no Wasm are involved. The two
// browser-only halves — the FS worker building the isDeferred predicate, and its
// per-opcode replay in front of a syscall — are read off their source at the end, the
// way the dep-cache-off spike pins worker-only wiring.
//
//   run:  node scripts/spike-opfs-scoped-restore.mjs

import { readFileSync } from "node:fs";
import { createOpfsPersistence } from "../packages/kernel-host/opfs-persistence.js";
import { fakeOpfs, fakeLocks, fakeVfs, bytes, text } from "./lib/fake-opfs.mjs";

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ok    " : "  FAIL  ") + msg);
  if (!cond) failed++;
};
const group = (name) => console.log("\n== " + name + " ==");

const MANIFEST = ["vv-vfs", "manifest.json"];
const CACHE = "/home/user/.cache/npm/_cacache/content-v2";

// One origin: a shared OPFS and shared Web Locks, exactly what two tabs on one origin
// share. Each tab installs its own view of navigator before it boots.
function origin() {
  return { storage: fakeOpfs(), locks: fakeLocks() };
}
function enter({ storage, locks }) {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { storage, locks } });
}
const indexOf = (storage) => new Map(JSON.parse(text(storage.readRaw(...MANIFEST))));
const bodyOf = (storage, path) =>
  storage.readRaw("vv-vfs", "files", ...path.split("/").filter(Boolean));

// A tab boots from the origin. The predicate mirrors the one the FS worker builds: a
// project root takes its whole subtree, a cache deferral takes file bodies only.
async function openTab(o, { deferRoots = [], deferCache = false } = {}) {
  enter(o);
  const vfs = fakeVfs();
  const p = await createOpfsPersistence({ access: vfs });
  const isDeferred =
    deferRoots.length || deferCache
      ? (path, entry) =>
          deferRoots.some((r) => path === r || path.startsWith(r + "/")) ||
          (deferCache && entry.k === "file" && path.startsWith(CACHE + "/"))
      : undefined;
  const res = await p.restore(undefined, isDeferred ? { isDeferred } : {});
  return { vfs, p, restored: res.restored, deferred: res.deferred };
}

const originalNavigator = globalThis.navigator;
try {
  const o = origin();

  // ---- seed: three projects, one cache -------------------------------------
  {
    const t = await openTab(o);
    t.vfs.writeFile("/projects/a/x.js", bytes("a-x"));
    t.p.onWrite("/projects/a/x.js");
    t.vfs.writeFile("/projects/a/run.sh", bytes("script"));
    t.vfs.entries.get("/projects/a/run.sh").mode = 0o755;
    t.p.onWrite("/projects/a/run.sh");
    t.vfs.symlink("/projects/a/run.sh", "/projects/a/link");
    t.p.onWrite("/projects/a/link");
    t.vfs.writeFile("/projects/b/y.js", bytes("b-y"));
    t.p.onWrite("/projects/b/y.js");
    t.vfs.writeFile("/projects/c/z.js", bytes("c-z"));
    t.p.onWrite("/projects/c/z.js");
    for (const name of ["f1", "f2"]) {
      t.vfs.writeFile(CACHE + "/" + name, bytes("cache-" + name));
      t.p.onWrite(CACHE + "/" + name);
    }
    await t.p.flush({ includeCache: true });
  }

  group("the boot restore is scoped to what the tab opens");
  const roots = ["/projects/a", "/projects/b"];
  const tab = await openTab(o, { deferRoots: roots });
  ok(!tab.vfs.entries.has("/projects/a/x.js"), "a deferred project's file is NOT in the VFS");
  ok(!tab.vfs.entries.has("/projects/a/run.sh"), "…not even the executable one");
  ok(tab.vfs.entries.has("/projects/c/z.js"), "the project the tab was not told about is restored");
  ok(text(tab.vfs.entries.get("/projects/c/z.js").bytes) === "c-z", "…with its bytes");
  ok(tab.deferred === 4, "the deferred count is the two subtrees' entries (" + tab.deferred + ")");
  ok(tab.p.isDeferredPath("/projects/a/x.js") === true, "isDeferredPath() answers for the FS worker");
  ok((bodyOf(o.storage, "/projects/a/x.js") || []).length > 0, "the deferred body is still on OPFS");
  ok(indexOf(o.storage).has("/projects/a/x.js"), "…and the shared index still lists it");

  group("a write elsewhere does not drop the deferred entries from the index");
  tab.vfs.writeFile("/projects/c/new.js", bytes("c-new"));
  tab.p.onWrite("/projects/c/new.js");
  await tab.p.flush();
  const merged = indexOf(o.storage);
  ok(merged.has("/projects/c/new.js"), "the write landed");
  ok(merged.has("/projects/a/x.js") && merged.has("/projects/b/y.js"), "the deferred projects are still in the index");

  group("hydrate materializes one project, once");
  const n = await tab.p.hydrate(["/projects/a"]);
  ok(n === 3, "hydrate() replays exactly that subtree's entries (" + n + ")");
  ok(text(tab.vfs.entries.get("/projects/a/x.js").bytes) === "a-x", "…with their bytes");
  ok(tab.vfs.entries.get("/projects/a/run.sh").mode === 0o755, "…and the recorded mode (chmod +x survives)");
  ok(tab.vfs.entries.get("/projects/a/link").kind === "symlink", "…and the symlink");
  ok(tab.vfs.entries.get("/projects/a/link").target === "/projects/a/run.sh", "…pointing where it did");
  ok(!tab.vfs.entries.has("/projects/b/y.js"), "a project the tab did not open stays deferred");
  ok((await tab.p.hydrate(["/projects/a"])) === 0, "hydrate() is idempotent: a second call replays nothing");

  group("a project another tab created after this tab booted opens without a reload");
  const other = await openTab(o);
  other.vfs.writeFile("/projects/late/l.js", bytes("late"));
  other.p.onWrite("/projects/late/l.js");
  await other.p.flush();
  ok(!tab.vfs.entries.has("/projects/late/l.js"), "the already-booted tab has not seen it");
  ok((await tab.p.hydrate(["/projects/late"])) === 1, "hydrate() reads the index again and finds it");
  ok(text(tab.vfs.entries.get("/projects/late/l.js").bytes) === "late", "…with its bytes");

  group("a delete is not undone by a later hydrate");
  const t2 = await openTab(o, { deferRoots: ["/projects/b"] });
  ok(!t2.vfs.entries.has("/projects/b/y.js"), "the project starts deferred");
  for (const k of t2.vfs.walk("/projects/b")) t2.vfs.entries.delete(k);
  t2.p.onDelete("/projects/b");
  ok((await t2.p.hydrate(["/projects/b"])) === 0, "hydrating the root the tab just deleted replays nothing");
  ok(!t2.vfs.entries.has("/projects/b/y.js"), "…so the deleted project is not resurrected");

  group("an unknown root costs one boot, never data");
  const all = await openTab(o, { deferRoots: ["/projects/nope"] });
  ok(all.deferred === 0, "a root the index does not contain defers nothing");
  ok(all.vfs.entries.has("/projects/a/x.js") && all.vfs.entries.has("/projects/c/z.js"), "…and everything is restored as before");

  group("cache bodies: replayed once, dropped without reading");
  const c = await openTab(o, { deferCache: true });
  ok(c.vfs.entries.has(CACHE + "/f1") === false, "a cache body is NOT in the VFS");
  ok(c.p.isDeferredPath(CACHE + "/f1") === true, "…it is deferred");
  const dirNames = c.p.deferredNames(CACHE);
  ok(Array.isArray(dirNames) && dirNames.length === 2, "deferredNames() lists them for the READDIR merge (" + dirNames + ")");
  ok((await c.p.hydrateFile(CACHE + "/f1")) === true, "hydrateFile() replays exactly that body");
  ok(text(c.vfs.entries.get(CACHE + "/f1").bytes) === "cache-f1", "…with its bytes");
  ok((await c.p.hydrateFile(CACHE + "/f1")) === false, "a second read replays nothing: it is no longer deferred");
  ok((await c.p.dropDeferred(CACHE + "/f2")) === true, "dropDeferred() takes a deferred body…");
  ok(!bodyOf(o.storage, CACHE + "/f2"), "…and removes the OPFS copy instead of reading it");
  ok(c.p.isDeferredPath(CACHE + "/f2") === false, "…so nothing can replay it later");

  group("the browser-only halves say what this spike assumes");
  const src = readFileSync(new URL("../packages/core/src/workers/fs-worker.ts", import.meta.url), "utf8");
  const setOf = (name) => {
    const at = src.indexOf("const " + name + " = new Set([");
    if (at < 0) return "";
    return src.slice(at, src.indexOf("]);", at));
  };
  ok(/OP_READ_FILE/.test(setOf("OBSERVE_BYTES")) && /OP_OPEN/.test(setOf("OBSERVE_BYTES")), "reads/open are among the opcodes that replay a body");
  ok(/OP_UNLINK/.test(setOf("DROP_DEFERRED")) && /OP_RMDIR/.test(setOf("DROP_DEFERRED")), "unlink/rmdir drop the copy instead of replaying it");
  ok(/OP_EXISTS/.test(setOf("PROBE_ONLY")), "exists is answered from the index, without bytes");
  ok(/O_TRUNC/.test(src), "a truncating open is not replayed (it replaces the bytes)");
  ok(/entry\.k === "file"/.test(src), "the cache deferral is per FILE, so cache dirs still list");
} finally {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
}

console.log("\nRESULT: " + (failed ? "FAIL (" + failed + " check(s))" : "PASS: the boot restore is scoped and nothing deferred is lost"));
process.exit(failed ? 1 : 0);
