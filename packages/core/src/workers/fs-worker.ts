// @ts-nocheck — authored in TS for Vite's native worker bundling, but not strictly
// type-checked: it imports the generated wasm VFS + untyped kernel-host JS. esbuild
// (via Vite) is the compiler; strict typing is a separate, larger effort.
// The File System Worker (Phase 2 #14), browser side.
//
// It owns the single Rust/Wasm VirtualFileSystem and nothing else. The kernel
// used to hold the VFS and service every fs syscall on its own thread; now that
// work happens here, off the kernel's critical path. Each client (the kernel and
// every process) shares its SAB with us; a doorbell tells us which one has a
// request pending and FsServer runs it against the VFS and wakes the caller.
//
// Spawned as a *nested* worker from the kernel worker, like the Fetcher Worker.
//
// Persistence (OPFS): this worker is also where the VFS is mirrored to the
// Origin Private File System so a project survives reload. OPFS sync access
// handles are only available inside a Worker — this one — which is exactly why
// the adapter lives here. On boot we restore the manifest into the VFS BEFORE
// serving any syscall, but scoped: what the embedder defers (project roots, and
// optionally the package-manager cache bodies) stays on OPFS and is replayed on
// first use — see restore() and installDeferredHydration(). Afterwards FsServer
// forwards mutations to the adapter. With BootOptions.mirrorLane the file BODIES
// go to a third worker (mirror-worker.js -> kernel-host/mirror-lane.js) that
// journals them and rebuilds the per-path OPFS files off this thread; the manifest
// and its multi-tab merge stay in this worker's adapter, which is why the index is
// only written after the lane confirms a flush (a manifest must never name a body
// that is still journal-only).

import initKernel, { VirtualFileSystem } from "../../../vfs/pkg/vivari_vfs.js";
import { FsServer } from "../../../kernel-host/fs-server.js";
import { createOpfsPersistence } from "../../../kernel-host/opfs-persistence.js";
import { createMirrorLaneClient } from "../../../kernel-host/mirror-lane-client.js";
import { discardJournalIfUnlocked } from "../../../kernel-host/mirror-lane.js";
import { createDepCache, snapshotTreeOp, restoreTreeOp } from "../../../kernel-host/dep-cache.js";
import {
  decodeBytes,
  encodeString,
  bytesToU32,
  OP_READ_FILE,
  OP_OPEN,
  OP_STAT,
  OP_LSTAT,
  OP_EXISTS,
  OP_READDIR,
  OP_LINK,
  OP_RENAME,
  OP_CHMOD,
  OP_UTIMES,
  OP_UNLINK,
  OP_RMDIR,
} from "../../../protocol/syscall.js";

const post = (type, extra, transfer) =>
  self.postMessage({ type, ...extra }, transfer && transfer.length ? transfer : undefined);
const logMuted = (line) => post("log", { line, cls: "muted" });

// How long to wait for the mirror lane to take the vv-vfs-journal Web Lock and replay a
// crashed journal. A lane stuck there must not stall boot: the direct path is the fallback.
const MIRROR_LANE_READY_TIMEOUT_MS = 5000;
async function withTimeout(promise, ms, reason) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(reason)), ms);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

let server = null;
let vfsRef = null; // the live VFS, set as soon as it's constructed (pre-restore)
let depCache = null; // lockfile-keyed node_modules snapshot cache (P1)
let accessRef = null; // the vfs-bound facade, shared by persistence + dep cache
let compressionOn = false; // whole-file lazy compression gate (URL ?compress=1)
let depCacheOn = true; // BootOptions.depCache: false leaves vv-depcache/ uncreated
// Persist file bodies through the journal worker (BootOptions.mirrorLane) instead of a
// per-file open/truncate/write/flush/close on this worker's thread.
let mirrorLane = false;
// Subtrees to leave on OPFS at boot (BootOptions.deferRestoreRoots): their manifest
// entries are read but not replayed into the VFS until a hydrate request asks for
// them (the studio asks when the user opens that project). null = nothing deferred.
let deferRestoreRoots = null;
// Leave package-manager cache FILE bodies on OPFS too (BootOptions.deferCacheFiles).
// Directories are still replayed — an inode is free and a cache directory must list
// and stat normally — so each body is replayed the first time a syscall reads it
// (see installDeferredHydration).
let deferCacheFiles = false;
// POSIX O_TRUNC from Node's fs.constants (the runtime passes these straight through).
const O_TRUNC = 0o1000;
const queue = []; // messages that arrive before the VFS finishes booting

// Apply the current compression gate to the VFS. Guarded so an older wasm build
// without set_compression simply ignores the flag instead of throwing.
function applyCompression() {
  if (vfsRef && typeof vfsRef.set_compression === "function") {
    try {
      vfsRef.set_compression(compressionOn);
    } catch {
      /* older build — no-op */
    }
  }
}

function handle(msg) {
  switch (msg.type) {
    case "fs-register":
      server.register(msg.client, msg.sab, msg.port || null);
      break;
    case "fs-unregister":
      server.unregister(msg.client);
      break;
    case "fs": // the kernel's own doorbell (processes use their MessagePort)
      server.service(msg.client);
      break;
    case "fs-write-large":
      try {
        server.writeLarge(msg.path, new Uint8Array(msg.buffer, msg.byteOffset || 0, msg.byteLength));
        post("fs-write-large-ok", { id: msg.id });
      } catch (err) {
        post("fs-write-large-err", { id: msg.id, error: String(err?.message || err) });
      }
      break;
    case "fs-write-batch":
      try {
        const n = server.writeBatch(msg.entries, msg.buffer);
        post("fs-write-batch-ok", { id: msg.id, count: n });
      } catch (err) {
        post("fs-write-batch-err", { id: msg.id, error: String(err?.message || err) });
      }
      break;
    case "fs-flush":
      // Without an id: the page is hiding, best-effort and nobody waits. With one:
      // the SDK's fs.flush(), which awaits the reply.
      if (msg.id === undefined) {
        if (server && server.persistence) server.persistence.flush();
        break;
      }
      (async () => {
        try {
          const result =
            server && server.persistence
              ? { persisted: true, ...(await server.persistence.flush({ includeCache: !!msg.includeCache })) }
              : { persisted: false, files: 0, bytes: 0, cachePending: 0 };
          post("fs-flush-ok", { id: msg.id, result });
        } catch (err) {
          post("fs-flush-err", { id: msg.id, error: String(err?.message || err) });
        }
      })();
      break;
    case "fs-host-watch-add":
      server.addHostWatch(msg.id, msg.path, !!msg.recursive);
      break;
    case "fs-host-watch-remove":
      server.removeHostWatch(msg.id);
      break;
    // Materialize the subtrees the boot pass deferred for one project the user just
    // opened. The caller awaits this reply before it reads the project, and the paths
    // involved are exactly the ones this tab did not have in the VFS at all, so the
    // replay cannot race anything it was already using.
    case "fs-restore-roots":
      (async () => {
        try {
          let announced = false;
          const count =
            server && server.persistence
              ? await server.persistence.hydrate(msg.roots || [], (done, total) => {
                  if (total < 400) return; // small project: restore is instant, stay quiet
                  if (!announced) {
                    post("log", {
                      line: `  [opfs] restoring project files (${total} entries)…`,
                      cls: "muted",
                    });
                    announced = true;
                  } else if (done && done < total) {
                    post("log", { line: `  [opfs] restoring… ${done}/${total}`, cls: "muted" });
                  }
                })
              : 0;
          post("fs-restore-roots-ok", { id: msg.id, count });
        } catch (err) {
          post("fs-restore-roots-err", { id: msg.id, error: String(err?.message || err) });
        }
      })();
      break;
    case "fs-mem": {
      // Diagnostic: report the VFS's in-RAM content footprint (see the studio's
      // memory readout). Guarded so an older wasm build without mem_bytes/
      // file_count still answers (with -1) instead of throwing.
      const vfs = server && server.vfs;
      const bytes = vfs && typeof vfs.mem_bytes === "function" ? vfs.mem_bytes() : -1;
      const files = vfs && typeof vfs.file_count === "function" ? vfs.file_count() : -1;
      // Logical (uncompressed) footprint, so the readout can show the ratio.
      const logical =
        vfs && typeof vfs.logical_mem_bytes === "function" ? vfs.logical_mem_bytes() : -1;
      // How many indexed paths (project subtrees + cache bodies) this tab leaves on
      // OPFS instead of in the VFS: the memory readout and the smokes read it.
      const deferred = server && server.persistence ? server.persistence.deferredCount() : -1;
      post("fs-mem", { id: msg.id, bytes, files, logical, deferred });
      break;
    }
    case "fs-set-compression":
      compressionOn = !!msg.on;
      applyCompression();
      break;
    // ---- persistent dependency cache (P1) ---------------------------------
    // node_modules snapshots keyed by lockfile. These run against the in-worker
    // VFS + OPFS, so like writeLarge/writeBatch they answer over postMessage
    // (the kernel-fs client correlates the reply by id).
    case "dep-cache-has":
      (async () => {
        try {
          post("dep-cache-has-ok", { id: msg.id, has: depCache ? await depCache.has(msg.key) : false });
        } catch (err) {
          post("dep-cache-has-err", { id: msg.id, error: String(err?.message || err) });
        }
      })();
      break;
    case "dep-cache-save":
      (async () => {
        try {
          const res = depCache ? await depCache.save(msg.key, msg.dir, msg.aliases || []) : null;
          post("dep-cache-save-ok", { id: msg.id, result: res });
        } catch (err) {
          post("dep-cache-save-err", { id: msg.id, error: String(err?.message || err) });
        }
      })();
      break;
    // Take in a snapshot the app SHIPS (built by running the install at build time)
    // so a first run on a fresh origin can restore instead of installing. The bytes
    // are fetched by the kernel worker, which owns network access; the store
    // validates them (see importArchive) and answers null on anything malformed, so
    // a truncated or wrong asset degrades to a normal install.
    case "dep-cache-import":
      (async () => {
        try {
          const res = depCache
            ? await depCache.importArchive(msg.key, msg.archive, msg.aliases || [], { shipped: true })
            : null;
          post("dep-cache-import-ok", { id: msg.id, result: res });
        } catch (err) {
          post("dep-cache-import-err", { id: msg.id, error: String(err?.message || err) });
        }
      })();
      break;
    // Vivari.snapshot()/restore(): a whole tree to opaque bytes and back. The ops
    // live in dep-cache.js, shared with the headless twin (scripts/fs-worker.mjs).
    // A restored tree is mirrored to OPFS like any other write, minus what
    // shouldPersist already leaves out (node_modules among it).
    case "fs-snapshot":
      (async () => {
        try {
          const r = await snapshotTreeOp(accessRef, { root: msg.root, exclude: msg.exclude });
          post("fs-snapshot-ok", { id: msg.id, result: r }, [r.bytes.buffer]);
        } catch (err) {
          post("fs-snapshot-err", { id: msg.id, error: String(err?.message || err), code: err?.code });
        }
      })();
      break;
    case "fs-restore":
      (async () => {
        try {
          const onPath = server && server.persistence ? (p) => server.persistence.onWrite(p) : undefined;
          const result = await restoreTreeOp(accessRef, msg.bytes, msg.dir, onPath);
          // The restore writes the VFS directly, past FsServer, so tell watchers here.
          server.notifyWatch(msg.dir, "rename");
          post("fs-restore-ok", { id: msg.id, result });
        } catch (err) {
          post("fs-restore-err", { id: msg.id, error: String(err?.message || err), code: err?.code });
        }
      })();
      break;
    case "dep-cache-restore":
      (async () => {
        try {
          // Mirror every restored path through the write-behind store so the
          // cache-restored node_modules survives a reload exactly like one a real
          // install produced (which FsServer would have mirrored per-mutation).
          const onPath = server && server.persistence ? (p) => server.persistence.onWrite(p) : undefined;
          const count = depCache ? await depCache.restore(msg.key, msg.dir, onPath) : 0;
          if (count) server.notifyWatch(msg.dir, "rename");
          post("dep-cache-restore-ok", { id: msg.id, count });
        } catch (err) {
          post("dep-cache-restore-err", { id: msg.id, error: String(err?.message || err) });
        }
      })();
      break;
  }
}

self.onmessage = (event) => {
  const d = event.data;
  // The compression gate can arrive before the VFS finishes booting; honor it
  // immediately (and again once the VFS exists) so it takes effect before the
  // OPFS restore, letting restored files compress on write.
  if (d && d.type === "fs-set-compression") {
    compressionOn = !!d.on;
    applyCompression();
    return;
  }
  // Like the compression gate, it arrives before the dependency cache is opened below.
  if (d && d.type === "fs-set-depcache") {
    depCacheOn = d.on !== false;
    return;
  }
  // BootOptions.mirrorLane: the same pre-restore channel as the compression gate, because
  // the lane replays a crashed journal before the VFS restore reads anything.
  if (d && d.type === "fs-mirror-lane") {
    mirrorLane = d.on !== false;
    return;
  }
  // Which subtrees to leave on OPFS at boot. Like the compression gate this must be
  // known BEFORE the restore below runs, so it is queued in its own channel instead
  // of waiting in `queue` for the VFS to exist.
  if (d && d.type === "fs-defer-roots") {
    // Normalised once, here: the predicate below is a prefix match, so "/a/" and "/a"
    // must mean the same project — with the slash kept, "/a/" would match nothing and
    // silently defer nothing. A root that is not a project directory simply matches
    // nothing either, which restores it at boot: the safe direction.
    deferRestoreRoots = Array.isArray(d.roots)
      ? d.roots
          .map((r) => String(r))
          .map((r) => (r.length > 1 ? r.replace(/\/+$/, "") : r))
          .filter(Boolean)
      : [];
    deferCacheFiles = d.cacheFiles === true;
    return;
  }
  if (server) handle(d);
  else queue.push(d);
};

// A small vfs-bound facade the OPFS adapter uses to read current state and to
// replay a restore. Keeps the adapter free of any wasm-VFS dependency.
function buildAccess(vfs) {
  return {
    // Current truth for one path (following nothing: lstat, so symlinks report
    // as symlinks). Returns null if the path is gone.
    read(path) {
      let m;
      try {
        m = JSON.parse(vfs.lstat(path));
      } catch {
        return null;
      }
      if (m.kind === "dir") return { kind: "dir", mode: m.mode };
      if (m.kind === "symlink") return { kind: "symlink", mode: m.mode, target: vfs.readlink(path) };
      return { kind: "file", mode: m.mode, bytes: vfs.read_file(path) };
    },
    // Every path under `path` (inclusive), used to re-mirror a renamed subtree.
    walk(path) {
      const out = [];
      const rec = (p) => {
        let m;
        try {
          m = JSON.parse(vfs.lstat(p));
        } catch {
          return;
        }
        out.push(p);
        if (m.kind === "dir") {
          let kids = [];
          try {
            kids = vfs.readdir(p);
          } catch {
            /* not a dir anymore */
          }
          for (const k of kids) rec(p === "/" ? "/" + k : p + "/" + k);
        }
      };
      rec(path);
      return out;
    },
    mkdirp(path) {
      try {
        vfs.mkdir(path, true);
      } catch {
        /* exists */
      }
    },
    writeFile(path, bytes) {
      try {
        vfs.write_file(path, bytes);
      } catch {
        /* parent missing / restore race — skip */
      }
    },
    symlink(target, path) {
      try {
        vfs.symlink(target, path);
      } catch {
        /* exists */
      }
    },
    // Re-apply a mode the OPFS manifest recorded. Recreating a file through
    // write_file gives it the create-time default (0o644), so a mode the user
    // changed was dropped on reload — a `chmod +x` script came back
    // non-executable and the next access(X_OK) threw EACCES while stat() said
    // 0o644. Nothing read the field, so it went unnoticed until access() began
    // enforcing a real execute bit. Symlinks are skipped by the caller: chmod(2)
    // on a link is a no-op, and following it would retarget the change.
    chmod(path, mode) {
      try {
        vfs.set_mode(path, mode, false);
      } catch {
        /* gone, or a VFS build without set_mode */
      }
    },
  };
}

// System/volatile dirs we never persist: coreutils are re-installed each boot,
// and /tmp, /proc, /dev are ephemeral by definition. Everything else (your
// /app, node_modules, /data, the package-manager caches under /home/user/.cache,
// …) is mirrored.
// /etc and /usr are re-seeded by the VFS constructor every boot (os-release, ldd),
// so persisting them is redundant and would let a stale copy shadow a changed seed.
// /var/cache holds the kernel's transient outbound-fetch buffer (vv-fetch): its
// in-memory index is rebuilt per session and never read back across reloads, so
// persisting those tarball bodies is pure dead weight — the durable, reusable copy
// is npm/yarn/pnpm's own content-addressed cache under /home/user/.cache.
const IGNORE = ["/bin", "/tmp", "/proc", "/dev", "/etc", "/usr", "/var/cache"];

// Volatile paths INSIDE an otherwise-persisted package-manager cache. The cache
// itself is deliberately durable (see npm_config_cache in kernel-worker) — these
// two shapes are not, and mirroring them dominated the whole install:
//
//   _logs/…      npm appends to its debug log on every log line. Every append
//                re-enqueues the path, and drain() rewrites the file IN FULL each
//                time, so a log that grows to ~1.5 MB gets rewritten thousands of
//                times. Measured on a cold Starlight install: 3,800 enqueues of
//                one log file, and that single file accounted for essentially all
//                of the ~2.7 GB of mirrored file bytes. It is a diagnostic that
//                nothing reads back across reloads.
//   …/tmp/…      cacache (and yarn) write content to a staging file and then
//                rename it into place, so every one of these is written to OPFS
//                and deleted moments later. Pure waste: 820 renames on the same
//                install. The renamed-to path IS persisted, so nothing is lost.
//
// Kept deliberately narrow: only under a `.cache` directory, so a user's own
// `_logs/` or `tmp/` in their project is still mirrored.
const isVolatileCachePath = (p) => {
  if (!p.includes("/.cache/")) return false;
  return p.includes("/_logs/") || p.endsWith("/_logs") || p.includes("/tmp/") || p.endsWith("/tmp");
};

// Package-manager caches are persisted on purpose (see npm_config_cache in
// kernel-worker.ts), but a cold install enqueues thousands of store files. The
// mirror drains them as background work: project paths must never wait behind
// them, or a reload restores a stale index and loses the user's own edits.
const PM_CACHE_PREFIXES = [
  "/home/user/.local/share/pnpm", // pnpm content-addressed store
  "/home/user/.cache/pnpm", // pnpm registry metadata cache
  "/home/user/.cache/npm", // npm cacache (its debug log is pruned separately)
  "/home/user/.cache/yarn",
  "/home/user/.cache/corepack",
  "/home/user/.local/share/corepack",
  "/home/user/.npm",
  "/home/user/.yarn",
  "/home/user/.bun",
];
const isPmCachePath = (p) =>
  PM_CACHE_PREFIXES.some((pre) => p === pre || p.startsWith(pre + "/"));

// ---- deferred package-manager cache bodies: replay on first use -----------
// The boot restore leaves cache FILE bodies on OPFS (BootOptions.deferCacheFiles);
// directories are replayed. A syscall that needs a body's bytes asks the mirror to
// replay exactly that file before it runs — the caller is parked in Atomics.wait, so
// this is the same trick as writeLarge. Everything else is answered without bytes:
//   * a truncating write replaces the content, so it must NOT replay the old bytes;
//   * deleting a deferred entry drops its OPFS copy instead of reading it;
//   * existence is a probe, so it is answered from the index.
// npm/pnpm's warm-install reads (cacache's content path: stat + open/read; pnpm's
// link/copy out of the store) all land on the replay rule.
const OBSERVE_BYTES = new Set([
  OP_READ_FILE,
  OP_OPEN,
  OP_STAT,
  OP_LSTAT,
  OP_LINK,
  OP_RENAME,
  OP_CHMOD,
  OP_UTIMES,
]);
const DROP_DEFERRED = new Set([OP_UNLINK, OP_RMDIR]);
const PROBE_ONLY = new Set([OP_EXISTS]);

function installDeferredHydration(target, persistence) {
  if (!persistence) return;
  target.beforeRequest = (req) => {
    if (!OBSERVE_BYTES.has(req.opcode) && !DROP_DEFERRED.has(req.opcode) && !PROBE_ONLY.has(req.opcode))
      return null;
    const path = decodeBytes(req.fields[0]);
    if (!persistence.isDeferredPath(path)) return null;
    if (PROBE_ONLY.has(req.opcode)) return { done: new Uint8Array([1]) };
    if (DROP_DEFERRED.has(req.opcode))
      return persistence
        .dropDeferred(path)
        .then((dropped) => (dropped ? { done: new Uint8Array(0) } : null));
    if (req.opcode === OP_OPEN) {
      const oflags = bytesToU32(req.fields[1]) | 0;
      // 'w' (O_WRONLY|O_TRUNC) replaces the bytes; a read, a read+write or an
      // append needs the old ones.
      if ((oflags & 3) === 1 && (oflags & O_TRUNC) !== 0) return null;
    }
    return persistence.hydrateFile(path);
  };
  // A cache directory lists normally except for the files still deferred: merge their
  // names in, so maintenance commands (npm cache verify, pnpm store status) see the
  // same tree the mirror holds.
  target.afterResponse = (req, bytes) => {
    if (req.opcode !== OP_READDIR || persistence.deferredCount() === 0) return null;
    const names = persistence.deferredNames(decodeBytes(req.fields[0]));
    if (!names || !names.length) return null;
    const listed = decodeBytes(bytes).split("\n").filter(Boolean);
    return encodeString([...new Set([...listed, ...names])].sort().join("\n"));
  };
}

const shouldPersist = (p) => {
  // node_modules is NOT mirrored file-by-file: it's large (thousands of files),
  // which made the per-file OPFS restore the dominant cold-reopen cost. Instead
  // it's persisted as a single lockfile-keyed snapshot by the dependency cache
  // (dep-cache.js) and restored in one pass on project open/run. Excluding it
  // here also turns dep-cache.restore()'s per-path mirror callback into a no-op,
  // so a restored node_modules isn't re-mirrored (no double storage).
  if (p.endsWith("/node_modules") || p.includes("/node_modules/")) return false;
  for (const pre of IGNORE) if (p === pre || p.startsWith(pre + "/")) return false;
  if (isVolatileCachePath(p)) return false;
  return true;
};

// OPFS-backed blob store for the dependency cache (P1). Snapshots live under a
// SEPARATE origin dir (vv-depcache/) from the VFS mirror (vv-vfs/), one flat
// file per key (the key is percent-encoded so it's a safe filename). Sync access
// handles are available here (a Worker), the same primitive the VFS mirror uses.
async function createOpfsDepStorage() {
  const origin = await navigator.storage.getDirectory();
  const base = await origin.getDirectoryHandle("vv-depcache", { create: true });
  const nameFor = (key) => encodeURIComponent(key);
  return {
    async get(key) {
      try {
        const fh = await base.getFileHandle(nameFor(key));
        const ah = await fh.createSyncAccessHandle();
        try {
          const size = ah.getSize();
          const buf = new Uint8Array(size);
          if (size) ah.read(buf, { at: 0 });
          return buf;
        } finally {
          ah.close();
        }
      } catch {
        return null; // absent
      }
    },
    async put(key, bytes) {
      const fh = await base.getFileHandle(nameFor(key), { create: true });
      const ah = await fh.createSyncAccessHandle();
      try {
        ah.truncate(0);
        if (bytes && bytes.length) ah.write(bytes, { at: 0 });
        ah.flush();
      } finally {
        ah.close();
      }
    },
    async delete(key) {
      try {
        await base.removeEntry(nameFor(key));
      } catch {
        /* already gone */
      }
    },
    // Every tab on the origin shares vv-depcache/, so dep-cache.js does its index
    // read-modify-write under this lock (the OPFS manifest's pattern). Without
    // Web Locks (no such browser ships SAB) it degrades to unlocked.
    lock(fn) {
      const locks = (navigator as any).locks;
      return locks && typeof locks.request === "function" ? locks.request("vv-depcache-index", fn) : fn();
    },
  };
}

(async () => {
  // Pass the wasm URL explicitly instead of relying on the glue's default
  // `new URL('..._bg.wasm', import.meta.url)`. When this worker is bundled the
  // glue is inlined here, so its default would resolve next to the bundle
  // and 404. The sibling-dir "../../../vfs/pkg/" form is correct both in the
  // Vite dev server and in the studio build.
  post("log", { line: "  [boot] initializing virtual file system…", cls: "muted" });
  await initKernel(new URL("../../../vfs/pkg/vivari_vfs_bg.wasm", import.meta.url));
  const vfs = new VirtualFileSystem();
  // Honor a compression flag that may have arrived before the VFS existed, so it
  // is in force before the OPFS restore below.
  vfsRef = vfs;
  applyCompression();

  // Best-effort OPFS persistence. If the API is missing or throws (private
  // mode, quota, older engine), we run exactly like before — purely in RAM.
  let persistence = null;
  accessRef = buildAccess(vfs);
  try {
    if (typeof navigator !== "undefined" && navigator.storage && navigator.storage.getDirectory) {
      // BootOptions.mirrorLane: hand file bodies to a dedicated OPFS worker that journals
      // them and rebuilds the per-path files off this thread (kernel-host/mirror-lane.js).
      // A lane that cannot start (another tab holds the journal, private mode, no worker)
      // falls back to the direct write path, and a lane that HANGS while taking the lock is
      // the same case after MIRROR_LANE_READY_TIMEOUT_MS: terminate it, never half-use it.
      let lane = null;
      if (mirrorLane) {
        let client = null;
        try {
          const worker = new Worker(new URL("./mirror-worker.js", import.meta.url), {
            type: "module",
          });
          client = createMirrorLaneClient(worker, { onLog: logMuted });
          await withTimeout(
            client.ready,
            MIRROR_LANE_READY_TIMEOUT_MS,
            "no journal lock after " + MIRROR_LANE_READY_TIMEOUT_MS + "ms",
          );
          lane = client;
        } catch (error) {
          const reason = error && error.message ? error.message : String(error);
          logMuted("  [opfs] mirror lane unavailable (" + reason + "), writing directly");
          // Terminate even on a timeout: the worker may still be holding the journal handle
          // and the Web Lock, and a failed lane must never keep either.
          if (client) client.terminate();
          lane = null;
        }
      }
      if (!lane) {
        // A boot that does not use the lane invalidates any journal a crashed lane left
        // behind, so a LATER lane boot cannot replay it over the direct writes made here
        // (the replay is also stale-guarded, but an absent journal is unambiguous). This
        // returns false when a LIVE lane in another tab owns the lock, which is correct:
        // that tab's journal is not stale. Only a real removal is worth a log line.
        try {
          if (await discardJournalIfUnlocked()) {
            logMuted("  [opfs] discarded a journal left by a previous session");
          }
        } catch {
          /* last resort: a journal cleanup failure must not stop the boot */
        }
      }
      persistence = await createOpfsPersistence({
        access: accessRef,
        shouldPersist,
        isLowPriority: isPmCachePath,
        lane,
        onLaneError: logMuted,
      });
      // Restoring a saved project (esp. its node_modules) can take a while — the
      // VFS is re-hydrated entry-by-entry. Report progress so the user knows the
      // "stall" is real work, not a hang. Only chatter when there's a lot to do.
      const t0 = Date.now();
      let announced = false;
      // The embedder names the subtrees it would rather pay for on demand (the
      // studio: every project it knows about), and optionally the package-manager
      // caches, for which only the FILE bodies are deferred — a cache directory is
      // replayed in full so listing and stat-ing it behave.
      const roots = deferRestoreRoots || [];
      const isDeferred =
        roots.length || deferCacheFiles
          ? (p, entry) =>
              (roots.length > 0 && roots.some((r) => p === r || p.startsWith(r + "/"))) ||
              (deferCacheFiles && entry.k === "file" && isPmCachePath(p))
          : undefined;
      const { restored, deferred } = await persistence.restore(
        (done, total) => {
          // Structured progress for the host UI (relayed by the kernel worker as
          // `boot-progress`). Always emitted — even for small projects — so a
          // progress bar can fill and settle instead of never appearing.
          post("boot-progress", { phase: "restore", done, total });
          if (total < 400) return; // small project: restore is instant, stay quiet
          if (!announced) {
            post("log", { line: `  [opfs] restoring saved project (${total} entries)…`, cls: "muted" });
            announced = true;
          } else if (done && done < total) {
            post("log", { line: `  [opfs] restoring… ${done}/${total}`, cls: "muted" });
          }
        },
        isDeferred ? { isDeferred } : {},
      );
      if (restored > 0 || deferred > 0)
        post("log", {
          line:
            `  [opfs] restored ${restored} entries from a previous session` +
            (deferred ? ` (${deferred} deferred until first use)` : "") +
            ` (${Date.now() - t0}ms)`,
          cls: "muted",
        });
    }
  } catch (err) {
    post("log", { line: "  [opfs] persistence unavailable: " + (err?.message || err), cls: "muted" });
    persistence = null;
  }

  // Persistent dependency cache (P1): OPFS-backed node_modules snapshots keyed by
  // lockfile. Independent of the write-behind mirror above — if it fails to
  // initialize we simply have no dep cache (installs run as before).
  try {
    if (depCacheOn && typeof navigator !== "undefined" && navigator.storage && navigator.storage.getDirectory) {
      const storage = await createOpfsDepStorage();
      depCache = await createDepCache({ access: accessRef, storage });
      post("log", { line: "  [depcache] ready", cls: "muted" });
    }
  } catch (err) {
    post("log", { line: "  [depcache] unavailable: " + (err?.message || err), cls: "muted" });
    depCache = null;
  }

  server = new FsServer(vfs, persistence);
  installDeferredHydration(server, persistence);
  // Tell the kernel when a fetched response body has been fully read, so it can
  // drop its reference and reclaim the scratch file. These bodies live in Wasm
  // memory that never shrinks, so holding them past their single read is a direct
  // cost to peak residency — and the kernel cannot see the read, which happens
  // here over the SAB.
  server.onBodyConsumed = (path) => post("fetch-body-consumed", { path });
  // Batched host-watch events (the SDK's fs.watch), relayed by the kernel worker.
  server.onHostWatch = (events) => post("fs-host-watch", { events });
  post("ready");
  for (const msg of queue.splice(0)) handle(msg);
})();
