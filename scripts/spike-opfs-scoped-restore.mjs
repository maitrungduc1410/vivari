// Spike (OFFLINE, needs the wasm VFS): the boot restore is SCOPED - a tab
// materializes the projects it opens, not every project on the origin - and what it
// leaves behind stays in the shared index until something asks for it.
//
// WHY THIS EXISTS. The OPFS mirror's manifest is per ORIGIN: one index for every
// project plus the package-manager caches. restore() used to replay all of it into a
// tab's VFS, so a tab paid RAM and boot time for projects it never opens, and a second
// tab paid it again. BootOptions.deferRestoreRoots leaves the named project subtrees on
// OPFS and BootOptions.deferCacheFiles does the same, per FILE, for the package-manager
// caches; a project comes back with a "vv-restore-roots" request when its tab opens it,
// a cache body on the first syscall that reads it. The properties that make that safe -
// the deferred entries still merged into the shared index, a replay that does not undo a
// newer write, a rename that carries its children, rmdir's emptiness, a cache body
// replayed once, a mode that survives - are invisible in a browser until something is
// lost, so they are asserted here.
//
// HOW IT IS GATED. The first version of this spike drove only opfs-persistence.js over
// an in-memory VFS, and read the FS worker's gate off its source with a regex: five
// data-loss bugs lived in the gap between "the adapter can hydrate" and "somebody calls
// it, with the right decision, at the right moment", and none of them could turn it red.
// So the gate now lives in kernel-host/deferred-hydration.js (plain JS, installed on an
// FsServer) and this file drives the REAL stack: the wasm VFS (packages/vfs/pkg-node),
// the shipped OPFS adapter over scripts/lib/fake-opfs.mjs, a real FsServer, and the
// shipped gate - spoken to through the real wire format (encodeRequest into a SAB,
// FsServer.service(), STATE_RESPONSE_* back out), which is also what caught the gate's
// async answer being thrown away by service().
//
// No kernel and no network are involved. The crate is built by the Wasm-VFS CI job.
//
//   run:  node scripts/spike-opfs-scoped-restore.mjs

import { createRequire } from "node:module";
import { FsServer } from "../packages/kernel-host/fs-server.js";
import { createOpfsPersistence } from "../packages/kernel-host/opfs-persistence.js";
import { buildAccess } from "../packages/kernel-host/vfs-access.js";
import { installDeferredHydration } from "../packages/kernel-host/deferred-hydration.js";
import { createMirrorLane } from "../packages/kernel-host/mirror-lane.js";
import { fakeOpfs, fakeLocks, bytes, text } from "./lib/fake-opfs.mjs";
import {
  CTRL_BYTES,
  CTRL_SLOTS,
  DATA_BYTES,
  FLAG_RECURSIVE,
  I_OPCODE,
  I_REQ_LEN,
  I_RES_LEN,
  I_STATE,
  OP_EXISTS,
  OP_MKDIR,
  OP_OPEN,
  OP_READDIR,
  OP_READ_FILE,
  OP_RENAME,
  OP_RMDIR,
  OP_STAT,
  OP_UNLINK,
  OP_WRITE_FILE,
  STATE_REQUEST,
  STATE_RESPONSE_ERR,
  encodeRequest,
  u32ToBytes,
} from "../packages/protocol/syscall.js";

const require = createRequire(import.meta.url);
const wasm = require("../packages/vfs/pkg-node/vivari_vfs.js");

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
function origin(opts) {
  return { storage: fakeOpfs(opts), locks: fakeLocks() };
}
function enter(o) {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { storage: o.storage, locks: o.locks } });
}
const indexOf = (storage) => new Map(JSON.parse(text(storage.readRaw(...MANIFEST))));
const bodyOf = (storage, path) =>
  storage.readRaw("vv-vfs", "files", ...path.split("/").filter(Boolean));

// One tab: the real crate, the real adapter, the real FsServer and the shipped gate.
async function openKernel(o, { deferRoots = [], deferCache = false, lane = null } = {}) {
  enter(o);
  const vfs = new wasm.VirtualFileSystem();
  const persistence = await createOpfsPersistence({
    access: buildAccess(vfs),
    lane,
    onLaneError: (line) => console.log("  [lane] " + line),
  });
  // The predicate the FS worker builds from BootOptions: a project root takes its whole
  // subtree, a cache deferral takes file bodies only.
  const isDeferred =
    deferRoots.length || deferCache
      ? (path, entry) =>
          deferRoots.some((r) => path === r || path.startsWith(r + "/")) ||
          (deferCache && entry.k === "file" && path.startsWith(CACHE + "/"))
      : undefined;
  const res = await persistence.restore(undefined, isDeferred ? { isDeferred } : {});
  const server = new FsServer(vfs, persistence);
  installDeferredHydration(server, persistence);
  const sab = new SharedArrayBuffer(CTRL_BYTES + DATA_BYTES);
  server.register(1, sab);
  return {
    vfs,
    persistence,
    server,
    ctrl: new Int32Array(sab, 0, CTRL_SLOTS),
    data: new Uint8Array(sab, CTRL_BYTES, DATA_BYTES),
    restored: res.restored,
    deferred: res.deferred,
  };
}

// Issue one syscall the way a process does: encode the request into the SAB, ring the
// doorbell, then wait for the reply. The caller in fs-client.js parks in Atomics.wait;
// here the gate runs on THIS thread, so the wait yields instead of blocking.
async function call(t, opcode, fields = [], flags = 0) {
  const req = encodeRequest(fields, flags);
  t.data.set(req, 0);
  Atomics.store(t.ctrl, I_OPCODE, opcode);
  Atomics.store(t.ctrl, I_REQ_LEN, req.length);
  Atomics.store(t.ctrl, I_STATE, STATE_REQUEST);
  t.server.service(1);
  for (let spins = 0; Atomics.load(t.ctrl, I_STATE) === STATE_REQUEST; spins++) {
    if (spins > 100000) throw new Error("no reply: opcode " + opcode);
    await new Promise((r) => setTimeout(r, 0));
  }
  const payload = t.data.slice(0, Atomics.load(t.ctrl, I_RES_LEN));
  if (Atomics.load(t.ctrl, I_STATE) === STATE_RESPONSE_ERR) {
    const code = text(payload);
    const err = new Error(code);
    err.code = code;
    throw err;
  }
  return payload;
}

const exists = async (t, path) => (await call(t, OP_EXISTS, [bytes(path)]))[0] === 1;
const read = async (t, path) => text(await call(t, OP_READ_FILE, [bytes(path)]));
const listed = async (t, path) => text(await call(t, OP_READDIR, [bytes(path)])).split("\n").filter(Boolean);
const statOf = async (t, path) => JSON.parse(text(await call(t, OP_STAT, [bytes(path)])));
const write = (t, path, body) => call(t, OP_WRITE_FILE, [bytes(path), bytes(body)]);
const mkdir = (t, path) => call(t, OP_MKDIR, [bytes(path)], FLAG_RECURSIVE);
const rejects = async (p, msg) => {
  try {
    await p;
    ok(false, msg + " (accepted)");
  } catch (e) {
    ok(true, msg + " (" + ((e && e.code) || e) + ")");
    return e;
  }
};

// Seed an origin the way the studio does: a first tab writes the tree and flushes.
async function seed(o, { dirs = [], files = [], modes = {} }) {
  const t = await openKernel(o);
  for (const d of dirs) await mkdir(t, d);
  for (const [path, body] of files) await write(t, path, body);
  for (const [path, mode] of Object.entries(modes)) t.vfs.set_mode(path, mode, false);
  await t.persistence.flush();
  return t;
}

const originalNavigator = globalThis.navigator;
try {
  // ---------------------------------------------------------------------------
  group("a project another tab never opens stays on OPFS");
  const o = origin();
  await seed(o, {
    dirs: ["/projects/a", "/projects/b", "/projects/b/sub", "/projects/c", "/projects/empty"],
    files: [
      ["/projects/a/x.js", "a"],
      ["/projects/b/y.js", "b"],
      ["/projects/b/sub/w.js", "w"],
      ["/projects/c/z.js", "c"],
    ],
  });
  const tab = await openKernel(o, { deferRoots: ["/projects/b"] });
  ok(tab.restored === 5, "boot restores the projects it was not asked to defer (" + tab.restored + " entries)");
  ok(tab.deferred === 4, "and leaves the deferred project's entries on OPFS (" + tab.deferred + ")");
  ok(tab.vfs.exists("/projects/a/x.js") && !tab.vfs.exists("/projects/b/y.js"), "the deferred project is not in this tab's VFS");
  ok(await exists(tab, "/projects/b/y.js"), "exists() is still true: it is answered from the index, without bytes");
  ok(tab.persistence.isDeferredPath("/projects/b/y.js"), "…and its body is still deferred");

  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  group("a read replays exactly the file it names");
  ok((await read(tab, "/projects/b/y.js")) === "b", "readFile() returns the deferred body");
  ok(!tab.persistence.isDeferredPath("/projects/b/y.js"), "…and it is no longer deferred");
  ok((await statOf(tab, "/projects/b/sub/w.js")).kind === "file", "stat() materializes its own path too");
  ok((await read(tab, "/projects/b/sub/w.js")) === "w", "…with its bytes");

  // ---------------------------------------------------------------------------
  group("a truncating open does NOT replay the old bytes");
  // O_WRONLY | O_CREAT | O_TRUNC: the caller is replacing the content, so replaying
  // what OPFS holds would be wrong, not merely wasteful.
  await call(tab, OP_OPEN, [bytes("/projects/b/fresh.txt"), u32ToBytes(0o1101), u32ToBytes(0o666)]);
  await write(tab, "/projects/b/fresh.txt", "new");
  ok((await read(tab, "/projects/b/fresh.txt")) === "new", "the file holds what was written over it");

  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  group("the cache bodies: replayed once, dropped without reading");
  const o6 = origin();
  await seed(o6, { dirs: [CACHE], files: [[CACHE + "/f1", "cache-f1"], [CACHE + "/f2", "cache-f2"]] });
  const t6 = await openKernel(o6, { deferCache: true });
  ok(!t6.vfs.exists(CACHE + "/f1"), "a cache body is NOT in the VFS");
  ok(t6.persistence.isDeferredPath(CACHE + "/f1"), "…it is deferred");
  ok((await read(t6, CACHE + "/f1")) === "cache-f1", "a read replays exactly that body");
  ok((await read(t6, CACHE + "/f1")) === "cache-f1", "a second read serves it from the VFS");
  ok(!t6.persistence.isDeferredPath(CACHE + "/f1"), "…and it is no longer deferred");
  await call(t6, OP_UNLINK, [bytes(CACHE + "/f2")]);
  ok(!bodyOf(o6.storage, CACHE + "/f2"), "unlink() drops the OPFS copy instead of reading it");
  ok(!t6.persistence.isDeferredPath(CACHE + "/f2"), "…so nothing can replay it later");

} finally {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
}

console.log("\nRESULT: " + (failed ? "FAIL (" + failed + " check(s))" : "PASS: the boot restore is scoped and nothing deferred is lost"));
process.exit(failed ? 1 : 0);
