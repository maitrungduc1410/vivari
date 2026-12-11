// OPFS write-behind persistence for the Rust/Wasm VFS (Phase 2 — persistence).
//
// The VFS lives entirely in the File System Worker's wasm linear memory, so a
// reload wipes it. This adapter mirrors the VFS to the Origin Private File
// System (OPFS) so a project + its node_modules survive F5.
//
// Why OPFS: it is a real per-origin filesystem with SYNCHRONOUS access handles
// **inside a Worker** (createSyncAccessHandle) — the same primitive SQLite-wasm
// uses — which matches our worker-based, Atomics-blocking VFS far better than
// IndexedDB's async-only API. It draws from the large per-origin storage quota
// (shared with Cache API), so hundreds of MB of node_modules is fine.
//
// Model — WRITE-BEHIND MIRROR (not a backing store):
//   * The Rust VFS stays the source of truth in RAM (reads never touch OPFS →
//     no latency regression).
//   * FsServer forwards every successful *mutation* here (onWrite/onDelete/
//     onRename). We can't await OPFS from the synchronous syscall path, so we
//     only enqueue a dirty path and drain it on an async loop. Durability is
//     therefore eventual (a few ms behind); flush() forces a drain (page hide).
//   * Project paths and the index drain ahead of package-manager cache paths, and
//     the manifest is rewritten while the queue is busy: a reload must never roll
//     the index back to the last moment the queue happened to be empty.
//   * On boot restore() replays a small manifest back into the VFS BEFORE the
//     worker serves any syscall.
//
// Optional MIRROR LANE (BootOptions.mirrorLane; kernel-host/mirror-lane.js in a third
// worker, see ARCHITECTURE "Persistence"). File bodies and deletes are appended to one
// journal there instead of doing a synchronous open/write/flush/close per file on this
// thread; this module still owns the manifest and the queue. Two invariants keep that
// mirror honest, and the code below enforces both:
//   * the manifest may name a path only after a SUCCESSFUL lane.flush(): the lane's
//     journal is durable, but the per-path OPFS file the manifest points at is rebuilt
//     by a flush. A crash between append and flush, or a later boot that does not use the
//     lane (which discards the journal), would otherwise restore an index entry with no
//     body — so every manifest write is a flush barrier.
//   * a lane failure is CONTAINED: the lane is disabled for the rest of the session, its
//     client terminated, and every path it accepted since its last successful flush is
//     re-queued for the direct path before the index may name it.
//
// Layout under the origin's OPFS:
//   vv-vfs/
//     files/…            one real OPFS file per VFS file (bytes only)
//     manifest.json      [ [path, {k,m,t}], … ] — the index: kind, mode, and
//                        (for symlinks) target. Dirs/symlinks have no `files/`
//                        entry, so the manifest is what recreates them.
//     journal.wal        only with BootOptions.mirrorLane: the lane's write-ahead log.
//                        Owned by mirror-lane.js (replay, truncate, discard).
//
// `access` is a small vfs-bound facade injected by the File System Worker
// (read/walk/mkdirp/writeFile/symlink); this module never imports the wasm VFS
// directly, so it stays environment-agnostic and headless never loads it.

const ROOT_DIR = "vv-vfs";
const FILES_DIR = "files";
const MANIFEST = "manifest.json";

const enc = new TextEncoder();
const dec = new TextDecoder();

export async function createOpfsPersistence({
  access,
  shouldPersist = () => true,
  isLowPriority = () => false,
  // Optional write-ahead lane (kernel-host/mirror-lane.js, in its own worker). When
  // present, file bodies and deletes go through one journal handle there instead of a
  // per-file open/truncate/write/flush/close on this thread; the manifest stays here.
  lane = null,
  // Called with ONE line when the lane fails and this session falls back to direct
  // writes. Optional: a host without a console must still get the fallback, not a throw.
  onLaneError = () => {},
  // Watchdog for a lane worker that hangs instead of dying (see withFlushTimeout). Only
  // tests override it; a materialization pass is well under this in practice.
  laneFlushTimeoutMs = 30000,
}) {
  if (lane) await lane.ready;
  // False once the lane has failed; never retried in this session (see failLane).
  let laneActive = !!lane;
  const origin = await navigator.storage.getDirectory();
  const base = await origin.getDirectoryHandle(ROOT_DIR, { create: true });
  const filesBase = await base.getDirectoryHandle(FILES_DIR, { create: true });

  // path (VFS absolute) -> { k:'file'|'dir'|'symlink', m:mode, t:target? }
  const meta = new Map();
  // path -> 'w' (write/create) | 'd' (delete) | 'r' (delete subtree,
  // then recreate). Insertion order = drain order.
  const pending = new Map();
  // Mirrors pending, for paths the caller marks low priority (the package-manager
  // caches). They ARE persisted — reused across projects and reloads — but a cold
  // install enqueues thousands of store files, and draining those first delayed the
  // user's own writes by minutes and kept the manifest from being written at all.
  const pendingLow = new Map();
  // Paths handed to the LANE since its last successful flush, in last-occurrence order
  // (delete then set, so an entry moves to the end), exactly like `pending`. A lane
  // flush is the only point at which its journal records become per-path OPFS files, so
  // until it returns these are the paths a failure has to send back through the direct
  // path. Cleared only by a successful lane.flush() or by failLane().
  const laneBatch = new Map();
  // Paths re-queued after a lane failure that the direct path has not processed yet. A
  // manifest write filters them out (writeManifest): the index may not name a body the
  // lane held but never rebuilt. Entries leave when the direct drain handles the path.
  const laneResidue = new Set();
  // flush() calls in flight, by what they promised. A page-hide flush lands the project
  // paths and the index now and leaves the caches queued (a hiding tab must not wait for
  // a cold install); an includeCache flush waits for the caches too. Counted rather than
  // one flag, because they overlap: a single flag let the second call overwrite the
  // first's promise, so an includeCache flush with a page-hide flush landing mid-drain
  // stopped draining the caches and returned with them still queued.
  let urgentFlushes = 0;
  let cacheFlushes = 0;
  // Whether a drain may take cache work: always, unless a page-hide flush is waiting and
  // nobody has asked for the caches.
  const cacheAllowed = () => cacheFlushes > 0 || urgentFlushes === 0;
  // Running totals of file bytes put on disk, so flush() can report its own share.
  let writtenFiles = 0;
  let writtenBytes = 0;
  let draining = false;
  let manifestDirty = false;
  // The manifest is the WHOLE index serialized in one go, so its cost is O(paths
  // persisted) — and drain() used to rewrite it every time the queue emptied. When
  // OPFS is fast enough to keep up, the queue empties after almost every write, which
  // makes the total manifest bytes quadratic in the number of paths. Measured on a cold
  // Starlight install: 12,847 rewrites totalling ~2.1 GB, to index ~3,000 paths.
  // Coalescing to at most one rewrite per second collapses that to a handful with no
  // durability change that matters: this is an explicitly write-behind mirror (a few ms
  // to a second behind), file bytes are already on disk before the manifest names them,
  // and flush() on page-hide always forces a final write.
  const MANIFEST_MIN_INTERVAL_MS = 1000;
  let lastManifestWrite = 0;
  let manifestTimer = null;
  // The mirror is per ORIGIN, not per tab: a second Studio tab restores the same tree
  // and mirrors its own writes into the same OPFS directory. The index used to be
  // rewritten as a whole from THIS kernel's `meta`, so a tab that had never seen
  // another tab's paths silently dropped them — measured with two tabs: after tab A
  // wrote one file, tab B's whole project disappeared from the index and was gone on
  // the next reload. So track what this kernel changed and merge exactly that into
  // whatever the index holds on disk, under a Web Lock so two tabs cannot interleave
  // the read-modify-write.
  const owned = new Map(); // path -> "w" (write/create) | "d" (delete)
  const MANIFEST_LOCK = "vv-vfs-manifest";
  // Manifest entries NOT replayed into the VFS yet: the subtrees an embedder
  // deferred at boot (see restore's `isDeferred`). They stay in `meta`, so the
  // index merge below keeps writing them and a later hydrate() finds them.
  const deferred = new Map(); // path -> entry
  // Basenames of deferred files per directory. Directories themselves are always
  // materialized (an inode costs nothing, and readdir/stat of a cache directory must
  // behave), so READDIR needs these names to list a cache directory whose files are
  // still only on OPFS. Set once per deferred file, dropped when it is replayed.
  const deferredByDir = new Map(); // dir -> Set<name>
  // Paths this kernel has replayed into the VFS (boot restore + hydrate).
  const materialized = new Set();
  const dirOf = (p) => {
    const i = p.lastIndexOf("/");
    return i > 0 ? p.slice(0, i) : "/";
  };
  const nameOf = (p) => p.slice(p.lastIndexOf("/") + 1);
  function noteDeferred(path, m) {
    deferred.set(path, m);
    const dir = dirOf(path);
    let names = deferredByDir.get(dir);
    if (!names) deferredByDir.set(dir, (names = new Set()));
    names.add(nameOf(path));
  }
  function forgetDeferred(path) {
    if (!deferred.delete(path)) return;
    const dir = dirOf(path);
    const names = deferredByDir.get(dir);
    if (!names) return;
    names.delete(nameOf(path));
    if (!names.size) deferredByDir.delete(dir);
  }
  // path and everything below it (a deleted directory): no deferred entry under it
  // may be replayed after the delete.
  function forgetDeferredSubtree(path) {
    forgetDeferred(path);
    if (!deferred.size) return;
    const pre = path + "/";
    for (const k of [...deferred.keys()]) if (k.startsWith(pre)) forgetDeferred(k);
  }

  const parts = (p) => p.split("/").filter(Boolean);

  // ---- low-level OPFS helpers (all async: handle acquisition is async) -------
  async function dirFor(path, create) {
    let h = filesBase;
    for (const part of parts(path)) h = await h.getDirectoryHandle(part, { create });
    return h;
  }
  async function parentFor(path, create) {
    const ps = parts(path);
    const name = ps.pop();
    let h = filesBase;
    for (const part of ps) h = await h.getDirectoryHandle(part, { create });
    return [h, name];
  }
  async function writeBytes(path, bytes) {
    if (laneActive) {
      // Recorded before the call: a lane.write() that never lands still hands this path
      // to the lane, and failLane() has to give it back to the direct path.
      laneBatch.delete(path);
      laneBatch.set(path, "w");
      try {
        await withLaneTimeout(lane.write(path, bytes), "write");
        return;
      } catch (err) {
        // A rejected lane write IS a lane failure (journal short write, dying worker).
        // drain()'s generic per-entry catch would swallow it and keep using a broken lane,
        // so dispatch it here; failLane() re-queues this path, and the rethrow keeps the
        // entry's manifest bookkeeping out of this pass.
        failLane(err);
        throw err;
      }
    }
    const [dir, name] = await parentFor(path, true);
    const fh = await dir.getFileHandle(name, { create: true });
    const ah = await fh.createSyncAccessHandle();
    try {
      ah.truncate(0);
      if (bytes && bytes.length) ah.write(bytes, { at: 0 });
      ah.flush();
    } finally {
      ah.close();
    }
  }
  async function readBytes(path) {
    const [dir, name] = await parentFor(path, false);
    const fh = await dir.getFileHandle(name);
    const ah = await fh.createSyncAccessHandle();
    try {
      const size = ah.getSize();
      const buf = new Uint8Array(size);
      if (size) ah.read(buf, { at: 0 });
      return buf;
    } finally {
      ah.close();
    }
  }
  async function removePath(path) {
    if (laneActive) {
      laneBatch.delete(path);
      laneBatch.set(path, "d");
      try {
        await withLaneTimeout(lane.remove(path), "remove");
        return;
      } catch (err) {
        // A failed lane delete is a lane failure, not a per-entry hiccup: failLane()
        // disables the lane and re-queues this path (and its batch) for the direct path.
        // Not rethrown — deleting an absent path is already tolerated below, and callers
        // off the drain path (dropDeferred, restore's prune) must not see a rejection.
        failLane(err);
        return;
      }
    }
    try {
      const [dir, name] = await parentFor(path, false);
      await dir.removeEntry(name, { recursive: true });
    } catch {
      /* already gone / never written */
    }
  }
  // OPFS has no atomic replace: `truncate(0)` + `write()` leaves the file EMPTY for the
  // few milliseconds in between. A tab that boots during that window read an empty index,
  // failed to parse it and restored NOTHING — measured with two tabs: after a reload every
  // project was gone while the index itself was intact. So writers stage a complete copy
  // and then replace the live file, and readers fall back to the staged copy and retry
  // instead of treating "mid-write" as "nothing saved".
  const MANIFEST_STAGE = MANIFEST + ".new";
  const READ_RETRIES = 6;
  const READ_RETRY_MS = 100;
  let manifestUnreadable = false; // logged once; suppresses overwriting a bad index

  async function readJsonFile(name) {
    const fh = await base.getFileHandle(name); // throws NotFoundError when absent
    const ah = await fh.createSyncAccessHandle();
    try {
      const size = ah.getSize();
      const buf = new Uint8Array(size);
      if (size) ah.read(buf, { at: 0 });
      return JSON.parse(dec.decode(buf));
    } finally {
      ah.close();
    }
  }

  // -> { entries: Map | null, ok: boolean }. `ok:false` means an index EXISTS but could
  // not be parsed: the caller must not replace it with its own (empty) view.
  async function readManifest() {
    let present = false;
    for (let attempt = 0; attempt < READ_RETRIES; attempt++) {
      for (const name of [MANIFEST, MANIFEST_STAGE]) {
        let parsed;
        try {
          parsed = await readJsonFile(name);
        } catch (err) {
          if (err && err.name === "NotFoundError") continue; // absent: try the other copy
          present = true; // exists but is being rewritten right now
          continue;
        }
        if (Array.isArray(parsed)) return { entries: new Map(parsed), ok: true };
        present = true;
      }
      if (!present) return { entries: null, ok: true }; // first boot on this origin
      if (attempt < READ_RETRIES - 1) await new Promise((r) => setTimeout(r, READ_RETRY_MS));
    }
    return { entries: null, ok: false };
  }

  async function writeIndexFile(name, bytes) {
    const fh = await base.getFileHandle(name, { create: true });
    const ah = await fh.createSyncAccessHandle();
    try {
      ah.truncate(0);
      ah.write(bytes, { at: 0 });
      ah.flush();
    } finally {
      ah.close();
    }
  }

  // Replace the live index. `move()` is atomic where the engine has it (Chrome's OPFS);
  // without it a reader can still catch the copy mid-flight, which is survivable now that
  // the staged copy exists and is complete.
  async function replaceManifest(bytes) {
    await writeIndexFile(MANIFEST_STAGE, bytes);
    try {
      const staged = await base.getFileHandle(MANIFEST_STAGE);
      if (typeof staged.move === "function") {
        await staged.move(MANIFEST);
        return;
      }
    } catch {
      /* fall through to the copy path */
    }
    try {
      await writeIndexFile(MANIFEST, bytes);
    } finally {
      try {
        await base.removeEntry(MANIFEST_STAGE);
      } catch {
        /* already gone */
      }
    }
  }

  // navigator.locks serializes index access across tabs: the read-modify-write in
  // writeManifest and the read in restore. Where it is missing (older engine) the work
  // still runs, just without the interleave guard.
  function withManifestLock(fn) {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    return locks && typeof locks.request === "function" ? locks.request(MANIFEST_LOCK, fn) : fn();
  }

  async function writeManifest() {
    const apply = async () => {
      // Take this pass's changes up front. The drain keeps running while the index is
      // read and replaced below, and whatever it records in the meantime must survive
      // for the next pass: clearing `owned` after the write dropped those paths from
      // the index for good.
      const batch = new Map(owned);
      owned.clear();
      // A path a failed lane handed back is not on disk yet: listing it would name a body
      // that may not exist (the lane's flush never completed). Its direct re-write re-owns
      // it, so it lands in a later pass. mergeIntoIndex filters the same paths out of the
      // no-index fallback below.
      for (const path of laneResidue) batch.delete(path);
      try {
        await mergeIntoIndex(batch);
      } catch (err) {
        // Put back what did not land, unless a newer change to the same path did.
        for (const [path, op] of batch) if (!owned.has(path)) owned.set(path, op);
        throw err;
      }
    };
    await withManifestLock(apply);
  }

  // Read-merge-write: apply only this kernel's changes, so paths another tab mirrored
  // and this kernel never saw stay in the index. With no index at all (first boot)
  // this kernel's `meta` is the best view there is. Runs under the manifest lock.
  async function mergeIntoIndex(batch) {
    const index = await readManifest();
    // An index that exists but cannot be parsed must not be replaced by this tab's
    // partial view: that turns a transient read race into real data loss. Keep the
    // changes queued and let a later pass (or the next boot) try again.
    if (!index.ok) {
      if (!manifestUnreadable) {
        manifestUnreadable = true;
        console.warn("[opfs] the VFS index is unreadable; keeping it rather than overwriting it");
      }
      throw new Error("vv-vfs: manifest unreadable");
    }
    manifestUnreadable = false;
    const onDisk = index.entries ?? new Map(meta);
    // First boot, no index yet: `meta` is the best view this kernel has, minus the paths
    // a failed lane still owes the direct path (see writeManifest's batch filter) — a
    // manifest must not name a body the lane never rebuilt.
    if (!index.entries) for (const path of laneResidue) onDisk.delete(path);
    for (const [path, op] of batch) {
      if (op === "d") onDisk.delete(path);
      else {
        const e = meta.get(path);
        if (e) onDisk.set(path, e);
        else onDisk.delete(path); // vanished between enqueue and drain
      }
    }
    await replaceManifest(enc.encode(JSON.stringify([...onDisk.entries()])));
  }

  // ---- the write-behind queue ----------------------------------------------
  function queueFor(path) {
    return isLowPriority(path) ? pendingLow : pending;
  }
  function onWrite(path) {
    if (!shouldPersist(path)) return;
    // A write makes any deferred copy of this path obsolete. The VFS now holds the
    // truth (the caller wrote it) and drain() mirrors it over the OPFS blob, so the
    // old bytes must never be replayed on top.
    forgetDeferred(path);
    const queue = queueFor(path);
    // A delete followed by a write must not leave old descendants on disk.
    queue.set(path, queue.get(path) === "d" || queue.get(path) === "r" ? "r" : "w");
    kick();
  }
  function onDelete(path) {
    if (!shouldPersist(path)) return;
    // A deleted path (and its subtree) can no longer be replayed: a deferred file
    // removed by this tab must not resurrect on the next read.
    forgetDeferredSubtree(path);
    // Drop any queued writes under this subtree — they're moot now. Both queues are
    // swept: a directory can hold project paths and cache paths at once.
    const pre = path + "/";
    for (const queue of [pending, pendingLow])
      for (const k of [...queue.keys()]) if (k === path || k.startsWith(pre)) queue.delete(k);
    queueFor(path).set(path, "d");
    kick();
  }
  function onRename(from, to) {
    // rename already moved the subtree in the VFS. Mirror it as: delete the old
    // path (recursive on disk) + re-enqueue every path now living under `to`.
    if (shouldPersist(from)) onDelete(from);
    if (shouldPersist(to)) for (const p of access.walk(to)) onWrite(p);
  }

  function kick() {
    if (!draining) drain();
  }

  // Wait out an in-flight drain without starting a second one (two loops would interleave
  // the queue). The drain's own finally re-kicks when new work arrived.
  async function settleDrain() {
    while (draining) await new Promise((r) => setTimeout(r, 0));
  }

  // Arm the one-shot index refresh. The callback must never write a manifest that races a
  // lane flush: a manifest written while the lane still holds a path names a body that is
  // not on disk (see the file header). So it defers to a running drain — whose end-of-pass
  // flushes the lane and then writes a due index — and otherwise flushes the lane itself
  // first. Re-arming is safe: maybeWriteManifest() arms this again when the minimum
  // interval has not elapsed, so a quiet system cannot leave `manifestDirty` stuck.
  function armManifestTimer(delayMs) {
    if (manifestTimer || typeof setTimeout !== "function") return;
    manifestTimer = setTimeout(() => {
      manifestTimer = null;
      if (!manifestDirty || draining) return; // the drain in flight writes it after its flush
      void (async () => {
        if (!(await flushLane())) return; // requeued paths: their drain writes the index
        await maybeWriteManifest(true);
      })();
    }, delayMs);
  }

  // A lane worker that HANGS (rather than dies) leaves flush() pending forever: drain()
  // would never finish and page-hide would spin in settleDrain(). The watchdog turns it into
  // an ordinary lane failure — terminate() releases the journal handle and the Web Lock, and
  // the batch is re-queued onto the direct path like any other failure.
  // Used around every await on the lane, not just flush(): lane.write()/remove() return
  // the client's byte-backpressure promise, and a worker that hangs while unacked bytes are
  // over the 8 MiB mark would otherwise block drain() BEFORE any flush, so the flush watchdog
  // would never run. `what` only names the operation in the error line.
  function withLaneTimeout(run, what) {
    let timer = null;
    return Promise.race([
      run,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("lane " + what + " did not answer in " + laneFlushTimeoutMs + "ms")),
          laneFlushTimeoutMs,
        );
      }),
    ]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  }

  // Materialize the lane's journal records into per-path OPFS files. The journal is the
  // durable copy only until this returns, so every manifest write calls this first.
  // Returns false when the lane failed: failLane() has disabled it and put its paths back
  // on the direct queue, so the caller must NOT write the manifest now (the next drain
  // re-persists them directly and then writes the index).
  async function flushLane() {
    if (!laneActive) return true;
    if (!laneBatch.size) return true; // nothing handed over since the last successful flush
    try {
      const result = await withLaneTimeout(lane.flush(), "flush"); // one fsync per drain, not per file
      // The lane CONTAINS per-entry materialization failures: it reports them in
      // result.errors and still truncates its journal, so "resolved" does not mean every
      // body it accepted is on disk. The client cannot map an error line to a path, so the
      // whole batch goes back through the direct path — a duplicate direct write is
      // harmless, a manifest naming a journal-only body is not.
      const errors = result && Array.isArray(result.errors) ? result.errors : [];
      if (errors.length) {
        failLane(new Error(String(errors[0]).trim()));
        return false;
      }
      laneBatch.clear(); // every path the manifest could name is materialized now
      return true;
    } catch (err) {
      failLane(err);
      return false;
    }
  }

  // A lane failure ends the lane for this session: it is not retried, because its journal
  // may hold records whose per-path bodies were never rebuilt. Every path it accepted since
  // the last successful flush goes back to the DIRECT queue in the same order as
  // `laneBatch` (a deleted ancestor before a re-created descendant, or the recreate would
  // be undone); `laneResidue` keeps the index from naming them until that drain runs.
  // terminate() releases the worker's journal handle and Web Lock (a failed worker must
  // never keep holding them). kick() covers failures outside a drain — a debounce timer,
  // dropDeferred(), the page-hide flush — where no loop is around to pick the paths up.
  function failLane(err) {
    if (!laneActive) return;
    laneActive = false;
    const batch = [...laneBatch];
    laneBatch.clear();
    // These ops are OLDER than anything still queued: drain() takes entries FIFO, so
    // every batch op was already dequeued when it was handed to the lane, and whatever is
    // queued now was enqueued after. PREPEND them, preserving their last-occurrence order,
    // or a failed "delete /a" would be applied after a newer "write /a/b" and delete the
    // file the VFS still holds. A newer queued op for the SAME path supersedes the batch
    // one (the newer op stays where it is).
    const prepend = new Map([
      [pending, []],
      [pendingLow, []],
    ]);
    for (const [path, op] of batch) {
      laneResidue.add(path);
      const queue = queueFor(path);
      if (queue.has(path)) continue; // the newer queued op wins
      // A failed delete re-runs as the direct path's "remove, then re-read the current
      // truth" (op "r"). A batch can carry the delete of an ancestor that the VFS has
      // since re-populated with a directory/symlink/file, and a bare "d" would leave the
      // re-created node out of OPFS while the user still has it in the VFS.
      prepend.get(queue).push([path, op === "d" ? "r" : op]);
    }
    for (const [queue, ops] of prepend) {
      if (!ops.length) continue;
      const newer = [...queue]; // in order, and all of it is newer than the batch
      queue.clear();
      for (const [path, op] of ops) queue.set(path, op);
      for (const [path, op] of newer) if (!queue.has(path)) queue.set(path, op);
    }
    try {
      lane.terminate();
    } catch {
      /* already gone */
    }
    const reason = err && err.message ? err.message : String(err);
    try {
      onLaneError("[opfs] mirror lane failed (" + reason + "); writing directly from now on");
    } catch {
      /* a host logger throwing must not turn a lane failure into a crash */
    }
    kick();
  }

  async function drain() {
    draining = true;
    try {
      for (;;) {
        // Project paths always win; cache paths only run with nothing urgent queued.
        const queue = pending.size ? pending : cacheAllowed() && pendingLow.size ? pendingLow : null;
        if (!queue) {
          // Queue is empty, but the lane's journal is durable while its per-path files are
          // not: the index may not be written before the lane flush succeeds. A failed
          // flush re-queues the lane's paths, so loop again and let the DIRECT path
          // re-persist them before the manifest can name them.
          if (laneActive && !(await flushLane())) continue;
          break;
        }
        const path = queue.keys().next().value;
        const op = queue.get(path);
        queue.delete(path);
        try {
          if (op === "d" || op === "r") {
            await removePath(path);
            meta.delete(path);
            owned.set(path, "d");
            const pre = path + "/";
            for (const k of [...meta.keys()])
              if (k.startsWith(pre)) {
                meta.delete(k);
                owned.set(k, "d");
              }
            manifestDirty = true;
          }
          if (op === "w" || op === "r") {
            const e = access.read(path); // current truth from the VFS
            if (!e) continue; // vanished between enqueue and drain
            if (e.kind === "file") {
              await writeBytes(path, e.bytes);
              writtenFiles++;
              writtenBytes += e.bytes.byteLength;
            } else if (e.kind === "dir") await dirFor(path, true);
            // symlink: nothing on disk, manifest carries the target
            meta.set(path, { k: e.kind, m: e.mode | 0, t: e.target });
            owned.set(path, "w");
            manifestDirty = true;
          }
        } catch {
          /* keep draining; a single bad entry shouldn't wedge the queue */
        } finally {
          // A path a failed lane handed back is on the direct path (or its write failed,
          // which is the direct path's existing best-effort behaviour) as of now, so the
          // index may name it again from the next manifest write on. EXCEPT when this very
          // iteration is what failed and re-queued it: then it keeps blocking the index
          // until a later pass actually runs it directly.
          if (!pending.has(path) && !pendingLow.has(path)) laneResidue.delete(path);
        }
        // The manifest is the only durable statement of what is on disk, so under a
        // long backlog it must not wait for the queue to empty: that is how a reload
        // can restore a tree that is minutes older than what OPFS already holds. The
        // lane is the exception: it is flushed first, or the write is skipped this pass.
        if (manifestDirty && Date.now() - lastManifestWrite >= MANIFEST_MIN_INTERVAL_MS) {
          if (laneActive && !(await flushLane())) continue;
          await maybeWriteManifest(false);
        }
      }
      if (manifestDirty) await maybeWriteManifest(false);
    } finally {
      draining = false;
      // Work arrived while we were finishing (cache work waits for flush()).
      if ((pending.size || pendingLow.size) && cacheAllowed()) drain();
    }
  }

  // Write the manifest, unless one went out less than MANIFEST_MIN_INTERVAL_MS ago —
  // in which case arm a timer so the index still lands promptly once writes stop.
  // `force` (flush / page-hide) always writes. Either way this is a lane FLUSH BARRIER:
  // the index may only name bodies the lane has already rebuilt.
  async function maybeWriteManifest(force) {
    if (!manifestDirty) return;
    const since = Date.now() - lastManifestWrite;
    if (!force && since < MANIFEST_MIN_INTERVAL_MS) {
      armManifestTimer(MANIFEST_MIN_INTERVAL_MS - since);
      return;
    }
    // Covers the paths that reach here without a drain: the debounce timer, dropDeferred().
    // On failure the lane's paths have been requeued; the next drain persists them directly
    // and writes the index, so do not write one that names a journal-only body.
    if (!(await flushLane())) return;
    if (manifestTimer) {
      clearTimeout(manifestTimer);
      manifestTimer = null;
    }
    // Best-effort: a transient OPFS hiccup here must not escape as an unhandled
    // rejection. The flag drops BEFORE the write, so a change the drain records while
    // it is in flight raises it again instead of being cleared with it.
    manifestDirty = false;
    try {
      await writeManifest();
      lastManifestWrite = Date.now();
    } catch {
      manifestDirty = true; // retry on the next drain
    }
  }

  // Force everything queued to hit disk. Used on page hide, and by the SDK's
  // `fs.flush()`, which awaits the result.
  //
  // By default it promises only the project paths (plus the index). Waiting for a
  // cold install's thousands of cache files would mean the tab closes before the
  // user's own edits reach the manifest. `includeCache` drains the package-manager
  // caches too, for a caller that can wait (an embedder about to reload on purpose).
  //
  // Resolves with what this call put on disk: `files`/`bytes` written while it ran,
  // and `cachePending`, the cache files still queued (0 with includeCache, unless
  // more arrived while it ran).
  async function flush({ includeCache = false } = {}) {
    const files0 = writtenFiles;
    const bytes0 = writtenBytes;
    if (includeCache) cacheFlushes++;
    else urgentFlushes++;
    try {
      // A drain ends by re-kicking itself when work arrived meanwhile (and the flush is
      // not urgent), so wait for quiet before each look at the queues. With no lane this
      // is exactly the loop flush() always had: keep draining until the queues it promises
      // are empty, so an overlapping flush cannot return with work still queued.
      for (;;) {
        await settleDrain();
        if (pending.size || (includeCache && pendingLow.size)) {
          await drain();
          continue;
        }
        // drain() flushes the lane at the end of its pass; this covers a pass that ran no
        // entries but left bodies in the lane. A failure HERE re-queues the lane's paths
        // onto the direct queues, so loop and let the direct path re-persist them before
        // the forced index write: the page-hide promise is "the index only names what is
        // on disk", not "the index is written at any cost". failLane() turns the lane off,
        // so this cannot repeat.
        if (laneActive && !(await flushLane())) continue;
        break;
      }
      // Unconditionally force the manifest: drain() only coalesces it, so a debounced
      // write may still be outstanding even with an empty queue. This is the one place
      // durability is promised, so it must not be skipped.
      await maybeWriteManifest(true);
    } finally {
      if (includeCache) cacheFlushes--;
      else urgentFlushes--;
      if (pending.size || pendingLow.size) kick();
    }
    return { files: writtenFiles - files0, bytes: writtenBytes - bytes0, cachePending: pendingLow.size };
  }

  // ---- restore: boot skeleton + on-demand hydrate --------------------------
  // The manifest is this origin's durable index of EVERY path (every project, every
  // package-manager cache). Replaying all of it at boot made every tab pay for every
  // project, including the ones it never opens. So the replay is split in two:
  //
  //   * restore() materializes what this tab needs regardless, and leaves the
  //     subtrees the embedder deferred in `deferred` — still indexed in `meta`, so
  //     writes, deletes and the cross-tab index merge keep working for them;
  //   * hydrate() materializes one of those subtrees when its project is opened.
  //
  // Both share materialize(): the replay order and the per-entry error handling are
  // the easy things to let drift apart.
  // `stillWanted` guards a HYDRATE, never the boot restore: entries replayed from
  // OPFS while the FsServer keeps serving other processes can be invalidated mid-read
  // (another client wrote or deleted that path), and those bytes are already stale —
  // replaying them overwrites the newer write, or resurrects the deleted path, and
  // because the replay writes through `access` (past `onWrite`) the VFS and the mirror
  // then disagree. hydrateFile() has always re-checked; this is the same check for the
  // subtree path.
  async function materialize(entries, onProgress, stillWanted) {
    // Recreate in a safe order: dirs (shallow → deep), then files, then symlinks
    // (a symlink's target may live anywhere in the tree).
    const order = { dir: 0, file: 1, symlink: 2 };
    const sorted = [...entries].sort((a, b) => {
      const ka = order[a[1].k] ?? 1;
      const kb = order[b[1].k] ?? 1;
      if (ka !== kb) return ka - kb;
      return parts(a[0]).length - parts(b[0]).length; // shallower first
    });

    const total = sorted.length;
    let n = 0;
    if (typeof onProgress === "function") onProgress(0, total);
    // Sequential replay. An earlier attempt to overlap the per-file OPFS reads
    // with bounded concurrency stalled near the end of a large restore: opening
    // many `createSyncAccessHandle`s at once runs into OPFS's exclusive-lock /
    // handle-count limits and some acquisitions never settle, wedging boot. The
    // durable speed-up for a big node_modules is the lockfile-keyed dependency
    // cache (dep-cache.js), not parallelizing this per-file loop.
    for (const [path, m] of sorted) {
      try {
        if (m.k === "dir") {
          access.mkdirp(path);
        } else if (m.k === "file") {
          const slash = path.lastIndexOf("/");
          if (slash > 0) access.mkdirp(path.slice(0, slash));
          const bytes = await readBytes(path);
          if (stillWanted && !stillWanted(path)) continue;
          access.writeFile(path, bytes);
        } else if (m.k === "symlink") {
          const slash = path.lastIndexOf("/");
          if (slash > 0) access.mkdirp(path.slice(0, slash));
          access.symlink(m.t, path);
        }
        // Re-apply the recorded mode. The replay above recreates bytes, dirs and
        // links, but each comes back with the create-time default (write_file
        // 0o644, mkdir 0o755). A file the user chmodded +x therefore lost the bit
        // on reload, and since access(X_OK) enforces it the restored script failed
        // to run. The manifest has carried the mode all along; nothing read it.
        // Symlinks are skipped: chmod(2) on a link is a no-op.
        if (m.k !== "symlink" && typeof access.chmod === "function") {
          try {
            access.chmod(path, m.m);
          } catch {
            /* a VFS build without set_mode, or the path vanished — keep restoring */
          }
        }
        n++;
        materialized.add(path);
        // Report roughly every 5% (min every 200 entries) so a big node_modules
        // restore shows a moving count instead of a long silent stall.
        if (typeof onProgress === "function" && n % Math.max(200, Math.ceil(total / 20)) === 0)
          onProgress(n, total);
      } catch {
        /* skip a corrupt entry, keep restoring the rest */
      }
    }
    if (typeof onProgress === "function") onProgress(n, total);
    return n;
  }

  // Replay the manifest into the VFS. Returns { restored, deferred } (0/0 when
  // nothing was persisted yet). Runs BEFORE the FS worker serves any syscall and
  // calls the VFS directly (via `access`), so it never re-enters the queue.
  // `options.isDeferred(path, entry)` names the entries to leave on OPFS at boot:
  // a deferred project subtree takes every entry; a deferred package-manager cache
  // only the file bodies.
  async function restore(onProgress, options = {}) {
    // `isDeferred(path, entry)` sees the kind too: a deferred project subtree
    // takes every entry, a deferred package-manager cache only the file bodies (its
    // directories are materialized, so listing/stat-ing a cache directory behaves).
    const shouldDefer =
      typeof options.isDeferred === "function" ? options.isDeferred : () => false;
    // Read under the manifest lock, so a tab booting while another rewrites the index
    // waits for the write instead of racing it. Without the lock a read can land between
    // the copy fallback's truncate and write, and the sync access handle held while
    // reading can make the other tab's move() and its fallback both fail.
    // readManifest still retries, for engines with no Web Locks.
    const index = await withManifestLock(readManifest);
    if (!index.ok) {
      console.warn("[opfs] the VFS index is unreadable; starting with an empty workspace");
      return { restored: 0, deferred: 0 };
    }
    if (!index.entries || index.entries.size === 0) {
      return { restored: 0, deferred: 0 }; // first run on this origin
    }
    const arr = [...index.entries.entries()];

    // Drop anything `shouldPersist` now rejects. Older builds mirrored
    // node_modules file-by-file; replaying it here is the dominant cold-reopen
    // cost, and it's sourced from the dependency-cache snapshot now. Seeding
    // `meta` with kept paths only also drops the stale entries from the manifest
    // on the next drain (writeManifest serializes `meta`).
    const keep = [];
    const drop = [];
    const later = [];
    for (const e of arr) {
      if (!shouldPersist(e[0])) drop.push(e);
      else if (shouldDefer(e[0], e[1])) later.push(e);
      else keep.push(e);
    }
    for (const [path, m] of keep) meta.set(path, m);
    // Deferred paths stay in the index this tab merges into — that is what lets a
    // later hydrate() find them, and what stops a write elsewhere from dropping them.
    for (const [path, m] of later) {
      meta.set(path, m);
      noteDeferred(path, m);
    }
    // Those paths are not persisted any more, so their index entries are dead weight
    // everywhere — record the deletion so the merge below drops them from the shared
    // index instead of leaving every other tab to rediscover them.
    for (const [path] of drop) owned.set(path, "d");

    // Best-effort: reclaim OPFS space from legacy node_modules blobs that are no
    // longer referenced. Delete each distinct top-level node_modules subtree
    // once, OFF the boot path (non-blocking) so it never delays serving syscalls.
    const pruneRoots = new Set();
    for (const [path] of drop) {
      const i = path.indexOf("/node_modules");
      if (i >= 0) pruneRoots.add(path.slice(0, i + "/node_modules".length));
    }
    if (pruneRoots.size) {
      void (async () => {
        for (const r of pruneRoots) await removePath(r);
        try {
          await writeManifest();
        } catch {
          manifestDirty = true; // a later drain will rewrite the manifest
        }
      })();
    }

    const restored = await materialize(keep, onProgress);
    return { restored, deferred: later.length };
  }

  // Materialize the deferred entries under `roots` — a project root the user just
  // opened — and forget them from the deferred set. Idempotent: a second call for
  // the same root returns 0, because materialized paths are no longer deferred.
  async function hydrate(roots, onProgress) {
    const list = (Array.isArray(roots) ? roots : [])
      .map((r) => String(r || "").replace(/\/+$/, ""))
      .filter(Boolean);
    if (!list.length) return 0;
    const within = (p) => list.some((r) => p === r || p.startsWith(r + "/"));
    // The deferred set is the manifest as this kernel read it at boot, and a project
    // another tab created since then is only in the manifest on disk. Merge in the
    // entries under the requested roots that this kernel has never seen, so opening
    // a fresh cross-tab project does not need a reload first. Local changes that are
    // still queued are skipped: re-reading the index must not resurrect a path this
    // tab has already deleted or is in the middle of rewriting. Read under the manifest
    // lock for the same reason restore() does: a sync access handle on the index while
    // another tab replaces it can make that tab's move() and copy fallback both fail.
    const index = await withManifestLock(readManifest);
    if (index.ok && index.entries) {
      for (const [path, m] of index.entries) {
        if (!within(path) || meta.has(path) || materialized.has(path)) continue;
        if (owned.has(path) || pending.has(path) || pendingLow.has(path)) continue;
        if (!shouldPersist(path)) continue;
        meta.set(path, m);
        noteDeferred(path, m);
      }
    }
    const selected = [];
    for (const [path, m] of deferred) if (within(path)) selected.push([path, m]);
    if (!selected.length) return 0;
    const n = await materialize(selected, onProgress, (p) => deferred.has(p));
    // "Attempted" is what matters: an entry whose OPFS blob is gone (another tab
    // deleted the project after this one booted) cannot be materialized, and a retry
    // on the next open would re-read the same missing blob.
    for (const [path] of selected) forgetDeferred(path);
    return n;
  }

  // ---- targeted replay: one file, the first time a syscall needs it ---------
  // The boot pass leaves package-manager cache BODIES on OPFS (see restore's
  // isDeferred). A cache read is served by replaying exactly the file it names, on
  // the spot: the FS worker awaits this before dispatching the syscall, so the VFS
  // never sees a half-materialized cache and the caller's read is synchronous. The
  // entry stops being deferred at that point, so it is replayed once, not per syscall.
  async function hydrateFile(path) {
    const m = deferred.get(path);
    if (!m) return false;
    let ok = true;
    try {
      const slash = path.lastIndexOf("/");
      if (slash > 0) access.mkdirp(path.slice(0, slash));
      if (m.k === "file") {
        const bytes = await readBytes(path);
        // A write/delete from another client may have invalidated the entry while the
        // OPFS read was in flight; those bytes are already stale, so do not replay them.
        if (!deferred.has(path)) return false;
        access.writeFile(path, bytes);
      } else if (m.k === "symlink") access.symlink(m.t, path);
      else access.mkdirp(path);
      // Re-apply the recorded mode, exactly as materialize() does. write_file gives a
      // file the create-time default (0o644) and mkdir gives a directory 0o755, so a
      // lazy replay used to drop a chmod the boot restore preserved: a `+x` script came
      // back non-executable and the next access(X_OK) threw EACCES. Symlinks are
      // skipped — chmod(2) on a link is a no-op.
      if (m.k !== "symlink" && typeof access.chmod === "function") {
        try {
          access.chmod(path, m.m);
        } catch {
          /* a VFS build without set_mode, or the path vanished — keep restoring */
        }
      }
    } catch {
      ok = false;
    }
    forgetDeferred(path);
    if (ok) materialized.add(path);
    return ok;
  }

  // Materialize a deferred DIRECTORY and everything the index holds under it. A
  // per-file replay is enough when a syscall names one path, but not when it moves a
  // whole tree: rename(2) takes the directory's inode and its children together, so
  // hydrating only the entry itself moved an empty directory, and onRename's
  // onDelete(from) then dropped the deferred children the move never carried.
  async function hydrateSubtree(path) {
    const m = deferred.get(path);
    if (!m) return false;
    if (m.k !== "dir") return hydrateFile(path);
    const pre = path + "/";
    const selected = [];
    for (const [p, e] of deferred) if (p === path || p.startsWith(pre)) selected.push([p, e]);
    if (!selected.length) return hydrateFile(path);
    const n = await materialize(selected, undefined, (p) => deferred.has(p));
    for (const [p] of selected) forgetDeferred(p);
    return n > 0;
  }

  // Remove a deferred entry WITHOUT replaying it: the caller is deleting it (cacache
  // rm on a corrupt entry), and the old bytes are not worth reading. Returns false
  // when the path is not deferred, so the caller takes the normal VFS path.
  async function dropDeferred(path) {
    const m = deferred.get(path);
    if (!m) return false;
    await removePath(path); // recursive on OPFS for a directory
    if (m.k === "dir") {
      // The VFS never saw the subtree, so the whole index entry set has to go with it.
      const pre = path + "/";
      for (const k of [...deferred.keys()]) {
        if (!k.startsWith(pre)) continue;
        meta.delete(k);
        owned.set(k, "d");
        forgetDeferred(k);
      }
    }
    meta.delete(path);
    owned.set(path, "d");
    forgetDeferred(path);
    manifestDirty = true;
    // Nothing was queued for this path, so no drain will run; the index still has to
    // record the delete, and maybeWriteManifest is coalesced anyway.
    void maybeWriteManifest(false);
    return true;
  }

  // Names of the deferred children of a directory, for the FS worker's READDIR merge.
  function deferredNames(dir) {
    const names = deferredByDir.get(dir);
    return names ? [...names] : null;
  }

  const isDeferredPath = (path) => deferred.has(path);
  const deferredCount = () => deferred.size;
  // The manifest entry for a deferred path, so the gate can answer "is this a
  // directory?" before it decides between replay and an errno.
  const deferredEntry = (path) => deferred.get(path) || null;

  return {
    onWrite,
    onDelete,
    onRename,
    flush,
    restore,
    hydrate,
    hydrateFile,
    hydrateSubtree,
    dropDeferred,
    deferredNames,
    deferredEntry,
    isDeferredPath,
    deferredCount,
  };
}
