// The browser half of scripts/repro-opfs-scoped-browser.mjs: the scoped boot restore
// driven on the REAL stack in a real tab - the wasm VFS, real OPFS (sync access handles),
// real Web Locks, the shipped adapter, a real FsServer and the shipped deferred-hydration
// gate - through the real wire format (a SAB, FsServer.service(), STATE_RESPONSE_*).
//
// WHY THIS EXISTS NEXT TO THE SPIKE. spike-opfs-scoped-restore.mjs is the gate: it owns
// the five data-loss cases and the ordering rules, and it runs in every CI tier. What only
// a browser can show is the substrate: that createSyncAccessHandle, the index's staged
// replace, the Web Lock and a hydrate that interleaves with other OPFS work behave the way
// the in-memory fake assumes. The direct-path baseline in repro-opfs-lane-browser.mjs
// exists for the same reason.
//
// Runs in a WORKER, because createSyncAccessHandle does not exist on a page's main thread.
import initKernel, { VirtualFileSystem } from "/packages/vfs/pkg/vivari_vfs.js";
import { FsServer } from "/packages/kernel-host/fs-server.js";
import { createOpfsPersistence } from "/packages/kernel-host/opfs-persistence.js";
import { buildAccess } from "/packages/kernel-host/vfs-access.js";
import { installDeferredHydration } from "/packages/kernel-host/deferred-hydration.js";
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
} from "/packages/protocol/syscall.js";

const logs = [];
let failed = 0;
const ok = (cond, msg) => {
  logs.push((cond ? "ok    " : "FAIL  ") + msg);
  if (!cond) failed++;
};
const group = (name) => logs.push("== " + name + " ==");

const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (s) => enc.encode(s);

await initKernel();

// Start from an empty origin: a previous run's tree would be restored at boot.
const originDir = await navigator.storage.getDirectory();
try {
  await originDir.removeEntry("vv-vfs", { recursive: true });
} catch {
  /* first run on this profile */
}

// One tab: real crate, real OPFS, real locks, real FsServer, shipped gate.
async function openKernel({ deferRoots = [], deferCache = false } = {}) {
  const vfs = new VirtualFileSystem();
  const persistence = await createOpfsPersistence({ access: buildAccess(vfs) });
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

async function call(t, opcode, fields = [], flags = 0) {
  const req = encodeRequest(fields, flags);
  t.data.set(req, 0);
  Atomics.store(t.ctrl, I_OPCODE, opcode);
  Atomics.store(t.ctrl, I_REQ_LEN, req.length);
  Atomics.store(t.ctrl, I_STATE, STATE_REQUEST);
  t.server.service(1);
  for (let spins = 0; Atomics.load(t.ctrl, I_STATE) === STATE_REQUEST; spins++) {
    if (spins > 100000) throw new Error("no reply for opcode " + opcode);
    await new Promise((r) => setTimeout(r, 0));
  }
  const payload = t.data.slice(0, Atomics.load(t.ctrl, I_RES_LEN));
  if (Atomics.load(t.ctrl, I_STATE) === STATE_RESPONSE_ERR) {
    const code = dec.decode(payload);
    const err = new Error(code);
    err.code = code;
    throw err;
  }
  return payload;
}

const exists = async (t, path) => (await call(t, OP_EXISTS, [bytes(path)]))[0] === 1;
const read = async (t, path) => dec.decode(await call(t, OP_READ_FILE, [bytes(path)]));
const listed = async (t, path) =>
  dec.decode(await call(t, OP_READDIR, [bytes(path)])).split("\n").filter(Boolean);
const statOf = async (t, path) => JSON.parse(dec.decode(await call(t, OP_STAT, [bytes(path)])));
const write = (t, path, body) => call(t, OP_WRITE_FILE, [bytes(path), bytes(body)]);
const mkdir = (t, path) => call(t, OP_MKDIR, [bytes(path)], FLAG_RECURSIVE);
const CACHE = "/home/user/.cache/npm/_cacache/content-v2";

async function seed({ dirs = [], files = [], modes = {} }) {
  const t = await openKernel();
  for (const d of dirs) await mkdir(t, d);
  for (const [path, body] of files) await write(t, path, body);
  for (const [path, mode] of Object.entries(modes)) t.vfs.set_mode(path, mode, false);
  await t.persistence.flush();
  return t;
}

try {
  group("a project another tab never opens stays on OPFS");
  await seed({
    dirs: ["/projects/a", "/projects/b", "/projects/b/sub", "/projects/p", "/projects/empty"],
    files: [
      ["/projects/a/x.js", "a"],
      ["/projects/b/y.js", "b"],
      ["/projects/b/sub/w.js", "w"],
      ["/projects/p/one.js", "one"],
      ["/projects/p/two.js", "two"],
    ],
  });
  const tab = await openKernel({ deferRoots: ["/projects/b", "/projects/p", "/projects/empty"] });
  ok(tab.restored === 2, "boot restores what it was not asked to defer (" + tab.restored + " entries)");
  ok(tab.deferred === 8, "…and leaves the 8 deferred entries on real OPFS (" + tab.deferred + ")");
  ok(!tab.vfs.exists("/projects/b/y.js"), "the deferred project is not in this tab's VFS");
  ok(await exists(tab, "/projects/b/y.js"), "exists() is answered from the index");
  ok((await listed(tab, "/projects/b")).join(",") === "sub,y.js", "readdir lists it from the index, without its bodies");
  ok(tab.persistence.isDeferredPath("/projects/b/y.js"), "…and the bodies are still deferred");
  ok((await read(tab, "/projects/b/y.js")) === "b", "a read replays exactly that body");
  ok((await read(tab, "/projects/b/sub/w.js")) === "w", "…and one a level down");

  group("rmdir answers from the index on real OPFS");
  let rmdirErr = null;
  try {
    await call(tab, OP_RMDIR, [bytes("/projects/p")]);
  } catch (err) {
    rmdirErr = err;
  }
  ok(rmdirErr && rmdirErr.code === "ENOTEMPTY", "rmdir of a non-empty deferred project is ENOTEMPTY");
  ok(await exists(tab, "/projects/p/one.js"), "…and nothing was deleted");
  await call(tab, OP_UNLINK, [bytes("/projects/p/one.js")]);
  await call(tab, OP_UNLINK, [bytes("/projects/p/two.js")]);
  await call(tab, OP_RMDIR, [bytes("/projects/p")]);
  ok(!(await exists(tab, "/projects/p")), "an emptied deferred directory does rmdir");
  await call(tab, OP_RMDIR, [bytes("/projects/empty")]);
  ok(!(await exists(tab, "/projects/empty")), "an empty deferred directory rmdirs too");

  group("a rename of a deferred directory carries its children");
  await mkdir(tab, "/projects/mv");
  await mkdir(tab, "/projects/mv/deep");
  await write(tab, "/projects/mv/a.js", "a");
  await write(tab, "/projects/mv/deep/b.js", "b");
  await tab.persistence.flush();
  const mv = await openKernel({ deferRoots: ["/projects/mv"] });
  await call(mv, OP_RENAME, [bytes("/projects/mv"), bytes("/projects/moved")]);
  ok((await read(mv, "/projects/moved/a.js")) === "a", "the moved directory kept its file");
  ok((await read(mv, "/projects/moved/deep/b.js")) === "b", "…and the one a level down");
  await mv.persistence.flush();
  const again = await openKernel();
  ok(await exists(again, "/projects/moved/deep/b.js"), "a fresh tab restores the moved subtree");
  ok(!(await exists(again, "/projects/mv/a.js")), "…and not the old one");

  group("a lazily replayed file keeps the mode the manifest recorded");
  await seed({ dirs: ["/projects/x"], files: [["/projects/x/run.sh", "#!/bin/sh\n"]], modes: { "/projects/x/run.sh": 0o755 } });
  const exec = await openKernel({ deferRoots: ["/projects/x"] });
  const st = await statOf(exec, "/projects/x/run.sh");
  ok((st.mode & 0o111) === 0o111, "the replay re-applied +x (" + (st.mode & 0o777).toString(8) + ")");

  group("a syscall that CREATES inside a deferred project finds its directory");
  // The same gap the Node spike pins, on real OPFS: the first syscall to reach a project is
  // what has to create its directory, so this runs on a project nothing has touched yet.
  await seed({ dirs: ["/projects/create"], files: [["/projects/create/keep.js", "kept"]] });
  const cr = await openKernel({ deferRoots: ["/projects/create"] });
  await write(cr, "/projects/create/new.js", "fresh");
  ok((await read(cr, "/projects/create/new.js")) === "fresh", "a write of a NEW file inside a deferred project lands");
  await call(cr, OP_MKDIR, [bytes("/projects/create/dir")]);
  ok((await statOf(cr, "/projects/create/dir")).kind === "dir", "a mkdir inside a deferred project lands");
  ok((await listed(cr, "/projects/create")).includes("new.js"), "readdir lists the created entry beside the deferred one");
  await cr.persistence.flush();
  const cr2 = await openKernel();
  ok((await read(cr2, "/projects/create/new.js")) === "fresh", "a fresh tab restores it");
  ok((await read(cr2, "/projects/create/keep.js")) === "kept", "…without losing what the project already held");

  group("the cache bodies: replayed once, dropped without reading");
  await seed({ dirs: [CACHE], files: [[CACHE + "/f1", "cache-f1"], [CACHE + "/f2", "cache-f2"]] });
  const cache = await openKernel({ deferCache: true });
  ok(!cache.vfs.exists(CACHE + "/f1"), "a cache body is NOT in the VFS");
  ok((await read(cache, CACHE + "/f1")) === "cache-f1", "a read replays exactly that body");
  ok(!cache.persistence.isDeferredPath(CACHE + "/f1"), "…and it is no longer deferred");
} catch (err) {
  ok(false, "the run threw: " + ((err && (err.stack || err.message)) || err));
}

self.postMessage({ logs: logs, failed: failed, title: "the scoped restore holds on real OPFS in Chrome" });
