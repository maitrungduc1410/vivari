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
  OP_LINK,
  OP_MKDIR,
  OP_OPEN,
  OP_READDIR,
  OP_READLINK,
  OP_READ_FILE,
  OP_RENAME,
  OP_RMDIR,
  OP_STAT,
  OP_SYMLINK,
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
async function seed(o, { dirs = [], files = [], modes = {}, links = [] }) {
  const t = await openKernel(o);
  for (const d of dirs) await mkdir(t, d);
  for (const [path, body] of files) await write(t, path, body);
  for (const [target, path] of links) await call(t, OP_SYMLINK, [bytes(target), bytes(path)]);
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
  group("a bare readdir of a deferred directory lists it without materializing it");
  const before = tab.persistence.deferredCount();
  const names = await listed(tab, "/projects/b");
  ok(names.includes("sub") && names.includes("y.js"), "readdir() lists the directory it was never given (" + names.join(",") + ")");
  ok(tab.persistence.deferredCount() === before - 1, "only the directory INODE was materialized, no bodies");
  ok(tab.persistence.isDeferredPath("/projects/b/y.js"), "…so the children are still deferred");
  ok((await listed(tab, "/projects/b/sub")).join(",") === "w.js", "recursing into a deferred subdirectory works the same way");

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
  group("rmdir answers from the index, because the VFS cannot see the bodies");
  const o2 = origin();
  await seed(o2, {
    dirs: ["/projects/p", "/projects/empty"],
    files: [
      ["/projects/p/one.js", "one"],
      ["/projects/p/two.js", "two"],
    ],
  });
  const t2 = await openKernel(o2, { deferRoots: ["/projects/p", "/projects/empty"] });
  const emptyErr = await rejects(call(t2, OP_RMDIR, [bytes("/projects/p")]), "rmdir of a non-empty deferred project is ENOTEMPTY");
  ok(emptyErr && emptyErr.code === "ENOTEMPTY", "…with the POSIX code the caller matches on");
  ok(await exists(t2, "/projects/p/one.js"), "…and nothing was deleted");
  ok(bodyOf(o2.storage, "/projects/p/one.js") !== undefined, "…nor dropped from OPFS");
  await call(t2, OP_UNLINK, [bytes("/projects/p/one.js")]);
  ok(!bodyOf(o2.storage, "/projects/p/one.js"), "unlink() of a deferred body drops the OPFS copy instead of reading it");
  await call(t2, OP_UNLINK, [bytes("/projects/p/two.js")]);
  await call(t2, OP_RMDIR, [bytes("/projects/p")]);
  ok(!(await exists(t2, "/projects/p")), "…and an emptied deferred directory does rmdir");
  await call(t2, OP_RMDIR, [bytes("/projects/empty")]);
  ok(!(await exists(t2, "/projects/empty")), "an empty deferred directory rmdirs too");

  // ---------------------------------------------------------------------------
  group("a syscall that CREATES inside a deferred project finds its directory");
  // A deferred subtree has no inodes in this tab, so these opcodes used to take ENOENT for
  // a path the index says exists. None of them needs the entry's own bytes replayed (a
  // truncating open must NOT replay the ones it replaces), but all of them need a
  // directory — the deepest deferred ancestor, not merely the parent.
  //
  // Each case gets its OWN deferred project, still unmaterialized: the first syscall to
  // reach a project is what has to create its directory, and a shared project would have
  // been materialized by the case before it, hiding exactly what is being tested.
  async function deferredProject(name, { files = [], links = [] } = {}) {
    const o = origin();
    const root = "/projects/" + name;
    await seed(o, {
      dirs: [root],
      files: files.map(([path, body]) => [root + "/" + path, body]),
      links: links.map(([target, path]) => [target, root + "/" + path]),
    });
    return { o, root, t: await openKernel(o, { deferRoots: [root] }) };
  }

  const rl = await deferredProject("rl", { files: [["existing.js", "old"]], links: [["existing.js", "link.js"]] });
  ok(text(await call(rl.t, OP_READLINK, [bytes(rl.root + "/link.js")])) === "existing.js", "readlink of a deferred symlink answers with its target");

  const lk = await deferredProject("lk", { files: [["existing.js", "old"]] });
  await call(lk.t, OP_LINK, [bytes(lk.root + "/existing.js"), bytes(lk.root + "/hard.js")]);
  ok((await read(lk.t, lk.root + "/hard.js")) === "old", "link() inside a deferred project creates the new name");

  const wr = await deferredProject("wr");
  await write(wr.t, wr.root + "/new.js", "fresh");
  ok((await read(wr.t, wr.root + "/new.js")) === "fresh", "write of a NEW file inside a deferred project lands");

  const md = await deferredProject("md");
  await call(md.t, OP_MKDIR, [bytes(md.root + "/dir")]);
  ok((await statOf(md.t, md.root + "/dir")).kind === "dir", "a non-recursive mkdir inside a deferred project lands");

  const sl = await deferredProject("sl");
  await call(sl.t, OP_SYMLINK, [bytes("nowhere"), bytes(sl.root + "/link2.js")]);
  ok(text(await call(sl.t, OP_READLINK, [bytes(sl.root + "/link2.js")])) === "nowhere", "symlink() inside a deferred project lands");

  // O_WRONLY|O_CREAT|O_TRUNC: the bytes are replaced, not replayed, and the entry it
  // replaces must exist for the open to mean "w" instead of "create".
  const tr = await deferredProject("tr", { files: [["existing.js", "old"]] });
  await call(tr.t, OP_OPEN, [bytes(tr.root + "/existing.js"), u32ToBytes(0o1101), u32ToBytes(0o666)]);
  await write(tr.t, tr.root + "/existing.js", "replaced");
  ok((await read(tr.t, tr.root + "/existing.js")) === "replaced", "a truncating open replaces an existing deferred body");
  await tr.t.persistence.flush();
  const tr2 = await openKernel(tr.o);
  ok((await read(tr2, tr.root + "/existing.js")) === "replaced", "…and a fresh tab restores the replacement, not the old bytes");

  // …without O_CREAT the entry itself has to be materialized, or open(2) answers ENOENT.
  const nc = await deferredProject("nc", { files: [["existing.js", "old"]] });
  await call(nc.t, OP_OPEN, [bytes(nc.root + "/existing.js"), u32ToBytes(0o1001), u32ToBytes(0o666)]);
  ok((await statOf(nc.t, nc.root + "/existing.js")).size === 0, "a truncating open WITHOUT O_CREAT finds the deferred entry");

  const ex = await deferredProject("ex");
  const existsErr = await rejects(call(ex.t, OP_MKDIR, [bytes(ex.root)]), "mkdir of a deferred directory is EEXIST");
  ok(existsErr && existsErr.code === "EEXIST", "…with the POSIX code");

  // mkdir -p two levels down: the immediate parent is in NO index (only the deferred root
  // is), so a plain parent check would create a lookalike /projects/deep in the VFS instead
  // of materializing the directory the index knows about.
  const dp = await deferredProject("deep", { files: [["keep.js", "kept"]] });
  await call(dp.t, OP_MKDIR, [bytes(dp.root + "/a/b")], FLAG_RECURSIVE);
  ok(!dp.t.persistence.isDeferredPath(dp.root), "a recursive mkdir deep inside materialized the deferred root itself");
  ok((await statOf(dp.t, dp.root + "/a/b")).kind === "dir", "…and created the chain");
  const listing = await listed(dp.t, dp.root);
  ok(listing.includes("a") && listing.includes("keep.js"), "readdir lists the new chain beside the deferred entries (" + listing.join(",") + ")");
  await dp.t.persistence.flush();
  const dp2 = await openKernel(dp.o);
  ok((await statOf(dp2, dp.root + "/a/b")).kind === "dir", "a fresh tab restores that chain");
  ok((await read(dp2, dp.root + "/keep.js")) === "kept", "…without losing what the deferred project already held");

  // ---------------------------------------------------------------------------
  group("a rename of a deferred directory carries its children");
  const o3 = origin();
  await seed(o3, {
    dirs: ["/projects/mv", "/projects/mv/deep"],
    files: [
      ["/projects/mv/a.js", "a"],
      ["/projects/mv/deep/b.js", "b"],
    ],
  });
  const t3 = await openKernel(o3, { deferRoots: ["/projects/mv"] });
  await call(t3, OP_RENAME, [bytes("/projects/mv"), bytes("/projects/moved")]);
  ok((await read(t3, "/projects/moved/a.js")) === "a", "the moved directory kept its file");
  ok((await read(t3, "/projects/moved/deep/b.js")) === "b", "…and the one a level down");
  ok(!(await exists(t3, "/projects/mv/a.js")), "…while the old path is gone");
  await t3.persistence.flush();
  ok(!indexOf(o3.storage).has("/projects/mv/a.js"), "the index no longer names the old subtree");
  ok(indexOf(o3.storage).has("/projects/moved/deep/b.js"), "…and names the new one");

  // ---------------------------------------------------------------------------
  group("a lazily replayed file keeps the mode the manifest recorded");
  const o4 = origin();
  await seed(o4, { dirs: ["/projects/x"], files: [["/projects/x/run.sh", "#!/bin/sh\n"]], modes: { "/projects/x/run.sh": 0o755 } });
  const t4 = await openKernel(o4, { deferRoots: ["/projects/x"] });
  const stat = await statOf(t4, "/projects/x/run.sh");
  ok((stat.mode & 0o111) === 0o111, "the replay re-applied +x (" + (stat.mode & 0o777).toString(8) + ")");
  ok((await read(t4, "/projects/x/run.sh")).startsWith("#!/bin/sh"), "…with its bytes");

  // ---------------------------------------------------------------------------
  group("a write that lands during the replay is not overwritten by the stale bytes");
  // The replay awaits an OPFS read per entry. A write to that path in the meantime is
  // newer, and onWrite() forgets the deferred entry - but the materializer already has
  // the old bytes in hand, and replaying them would both undo the write and leave the
  // VFS disagreeing with the mirror (access bypasses onWrite).
  // The hook is armed only AFTER the seeding tab has written the tree: it pauses every
  // getFileHandle for the named body, and seeding itself opens that handle.
  let hook = null;
  const o5 = origin({ beforeFileHandle: async (name) => (hook ? hook(name) : undefined) });
  await seed(o5, { dirs: ["/projects/r"], files: [["/projects/r/y.js", "old"]] });
  const t5 = await openKernel(o5, { deferRoots: ["/projects/r"] });
  let release;
  let arrived;
  const paused = new Promise((r) => (release = r));
  const seen = new Promise((r) => (arrived = r));
  let once = true;
  hook = async (name) => {
    if (name === "y.js" && once) {
      once = false;
      arrived();
      await paused;
    }
  };
  const hydrating = t5.persistence.hydrate(["/projects/r"]);
  await seen;
  t5.vfs.write_file("/projects/r/y.js", bytes("newer"));
  t5.persistence.onWrite("/projects/r/y.js");
  release();
  await hydrating;
  ok((await read(t5, "/projects/r/y.js")) === "newer", "the newer write survived the replay");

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

  // ---------------------------------------------------------------------------
  group("the same scoped restore with the mirror lane on");
  const o7 = origin();
  await seed(o7, { dirs: ["/projects/l"], files: [["/projects/l/k.js", "k"]] });
  // The lane reads navigator.storage when it is CONSTRUCTED, so it has to be built after
  // the origin this tab is on is the installed one.
  enter(o7);
  const lane = await createMirrorLane();
  const t7 = await openKernel(o7, { deferRoots: ["/projects/l"], lane });
  ok(t7.deferred === 2, "the deferred project is deferred through the lane too (" + t7.deferred + ")");
  ok((await listed(t7, "/projects/l")).join(",") === "k.js", "readdir lists it");
  ok((await read(t7, "/projects/l/k.js")) === "k", "read replays it");
  await call(t7, OP_UNLINK, [bytes("/projects/l/k.js")]);
  await t7.persistence.flush();
  ok(!bodyOf(o7.storage, "/projects/l/k.js"), "a deferred drop goes through the lane and the body is gone");
  ok(!indexOf(o7.storage).has("/projects/l/k.js"), "…and the index is written only after the lane flush, without it");
  // ---------------------------------------------------------------------------
  group("a doomed lane's journal is replayed before the restore, and the project still defers");
  // The replay runs BEFORE the VFS restore (the FS worker's fs-mirror-lane channel) and
  // skips records the index no longer lists. A deferred path IS still in the index, so its
  // record is replayed into OPFS and the tab that defers it then hydrates the replayed
  // bytes — not the older body the index's own entry was written from.
  const o8 = origin();
  await seed(o8, { dirs: ["/projects/j"], files: [["/projects/j/k.js", "old"]] });
  enter(o8);
  const doomed = await createMirrorLane();
  await doomed.write("/projects/j/k.js", bytes("from-journal"));
  o8.storage.closeAllHandles(); // the tab dies with one record still in the journal
  const survivor = await createMirrorLane();
  await survivor.init(); // the replay the worker does before the VFS restore
  ok(bodyOf(o8.storage, "/projects/j/k.js") !== undefined, "the crashed journal's body was rebuilt into OPFS");
  const t8 = await openKernel(o8, { deferRoots: ["/projects/j"], lane: survivor });
  ok(t8.deferred === 2, "the replayed project is deferred at boot (" + t8.deferred + ")");
  ok(bodyOf(o8.storage, "/projects/j/k.js") !== undefined, "…so its body is still on OPFS");
  ok((await read(t8, "/projects/j/k.js")) === "from-journal", "and the deferred hydrate serves the replayed bytes");
} finally {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
}

console.log("\nRESULT: " + (failed ? "FAIL (" + failed + " check(s))" : "PASS: the boot restore is scoped and nothing deferred is lost"));
process.exit(failed ? 1 : 0);
