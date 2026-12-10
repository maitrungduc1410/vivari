// The browser half of scripts/repro-opfs-lane-browser.mjs: drive the SHIPPED mirror lane,
// client and worker over a REAL OPFS in a real tab, then hand the result to the driver as
// window.__result. Loaded as a module by a page served from the repo root, which is why the
// imports below are absolute.
//
// Every headless tier (including spike-opfs-mirror-lane.mjs, the gate) uses the in-memory
// fake OPFS. That gate owns the ordering/durability invariants; this file covers what only
// a browser can: the real journal handle and the vv-vfs-journal Web Lock with two lanes on
// one origin, replay rebuilding real bodies after a killed worker, and the lane against the
// direct per-file path on the machine you run it on.
//
// The direct-path baseline runs in its own WORKER: createSyncAccessHandle exists only in a
// worker, never on a page's main thread — which is the same fact that puts the mirror in a
// worker in the first place.
import { createMirrorLaneClient } from "/packages/kernel-host/mirror-lane-client.js";

const N = 200;
const SIZE = 3072;
const BODY = (i) => new Uint8Array(SIZE).fill(i % 251);
const enc = new TextEncoder();
const dec = new TextDecoder();
const logs = [];
let failed = 0;
const log = (s) => logs.push(s);
const ok = (cond, msg) => {
  log((cond ? "ok    " : "FAIL  ") + msg);
  if (!cond) failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const origin = await navigator.storage.getDirectory();
try {
  await origin.removeEntry("vv-vfs", { recursive: true });
} catch {
  /* first run */
}
const vfs = await origin.getDirectoryHandle("vv-vfs", { create: true });
const files = await vfs.getDirectoryHandle("files", { create: true });

async function bodyAt(dirPath) {
  try {
    let dir = files;
    const parts = dirPath.split("/").filter(Boolean);
    const name = parts.pop();
    for (const p of parts) dir = await dir.getDirectoryHandle(p);
    const fh = await dir.getFileHandle(name);
    const file = await fh.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}
// The async writable API works on the page; the sync-access one does not.
async function writeOpfs(dirHandle, name, bytes) {
  const fh = await dirHandle.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(bytes);
  await w.close();
}
// The direct path, exactly what the mirror did per file before this change — in a worker,
// because createSyncAccessHandle does not exist on the main thread.
function runDirectBaseline() {
  return new Promise((resolve, reject) => {
    const worker = new Worker("/lane-baseline-worker.mjs", { type: "module" });
    worker.onmessage = (event) => {
      worker.terminate();
      if (event.data && event.data.ok) resolve(event.data.ms);
      else reject(new Error((event.data && event.data.error) || "baseline worker failed"));
    };
    worker.onerror = () => reject(new Error("baseline worker could not start"));
    worker.postMessage({ n: N, size: SIZE, dir: "baseline" });
  });
}
async function startClient() {
  const worker = new Worker("/packages/core/src/workers/mirror-worker.js", { type: "module" });
  const client = createMirrorLaneClient(worker, { onLog: (line) => log("  . " + line) });
  const ready = await client.ready;
  return { client, ready };
}

try {
  const directMs = await runDirectBaseline();

  // The same bodies through the journal worker.
  const started = await startClient();
  const client = started.client;
  ok(started.ready.replayed === 0, "a fresh origin starts with nothing to replay");

  const t1 = performance.now();
  for (let i = 0; i < N; i++) await client.write("/bench/" + i + ".bin", BODY(i));
  const flush = await client.flush();
  const laneMs = performance.now() - t1;
  ok(flush.flushed >= N, "flush() materialized the whole burst (" + flush.flushed + " of " + N + ")");
  ok((flush.errors || []).length === 0, "…with no per-entry errors");

  const b7 = await bodyAt("bench/7.bin");
  ok(b7 && b7.length === SIZE, "a lane body is on disk at the right size");
  ok(b7 && b7[0] === 7 % 251 && b7[SIZE - 1] === 7 % 251, "…with the bytes that were written");

  // Ordered materialization: the delete of the ancestor comes first, the write after it.
  await client.remove("/proj/a");
  await client.write("/proj/a/b.txt", enc.encode("keep me"));
  await client.flush();
  const kept = await bodyAt("proj/a/b.txt");
  ok(kept && dec.decode(kept) === "keep me", "a descendant written after its ancestor's delete survives");

  // One lane per origin: the Web Lock the fake cannot model.
  const worker2 = new Worker("/packages/core/src/workers/mirror-worker.js", { type: "module" });
  const c2 = createMirrorLaneClient(worker2);
  const outcome = await c2.ready.then(
    () => "ready",
    (e) => "rejected: " + ((e && e.message) || e),
  );
  ok(outcome !== "ready", "a second lane on the same origin does not start (" + outcome + ")");
  c2.terminate();

  // Crash replay: records in the journal, no flush, the worker killed like a closed tab.
  const replayPaths = [];
  const manifest = [];
  for (let i = 0; i < 50; i++) {
    const p = "/replay/" + i + ".bin";
    replayPaths.push(p);
    manifest.push([p, { k: "file", m: 420 }]);
  }
  await writeOpfs(vfs, "manifest.json", enc.encode(JSON.stringify(manifest)));
  for (const p of replayPaths) await client.write(p, BODY(3));
  client.terminate();
  await sleep(50);
  const again = await startClient();
  ok(
    again.ready.replayed >= replayPaths.length,
    "a new lane replays the crashed journal (" + again.ready.replayed + " records)",
  );
  const replayed = await bodyAt("replay/9.bin");
  ok(replayed && replayed.length === SIZE, "…and the reconstructed body is on disk");
  again.client.terminate();

  window.__result = { failed: failed, logs: logs, directMs: directMs, laneMs: laneMs };
} catch (error) {
  window.__result = {
    failed: failed + 1,
    logs: logs.concat(["ERROR " + ((error && error.stack) || error)]),
  };
}
