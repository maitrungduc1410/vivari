// Spike (OFFLINE, Wasm-free): the awaited flush behind the SDK's fs.flush()
// (GitHub #77).
//
// The OPFS mirror is write-behind, so an embedder that writes and then reloads
// on purpose could lose the writes still queued. flush() used to be page-hide
// only: it took no options and resolved with nothing, so a caller could not tell
// what had reached disk or wait for the package-manager caches. Now it reports
// the files and bytes it wrote, leaves the caches alone by default (a cold
// install queues thousands), and drains them too with `includeCache`.
//
// The real opfs-persistence.js runs against the in-memory OPFS from
// scripts/lib/fake-opfs.mjs; every claim is checked by restoring into a fresh VFS.
//
//   run:  node scripts/spike-opfs-flush.mjs

import { createOpfsPersistence } from "../packages/kernel-host/opfs-persistence.js";
import { fakeOpfs, fakeVfs, bytes, text } from "./lib/fake-opfs.mjs";

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};

const lowPrefix = "/home/user/.cache/npm/";
const projectFile = "/home/user/app/src/main.js";
const CACHE_FILES = 150;

async function setup() {
  const storage = fakeOpfs();
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { storage } });
  const vfs = fakeVfs();
  const persistence = await createOpfsPersistence({ access: vfs, isLowPriority: (p) => p.startsWith(lowPrefix) });
  for (let i = 0; i < CACHE_FILES; i++) {
    const p = lowPrefix + "entry-" + i;
    vfs.writeFile(p, bytes("cache"));
    persistence.onWrite(p);
  }
  vfs.writeFile(projectFile, bytes("hello world"));
  persistence.onWrite(projectFile);
  persistence.__vfsForSpike = vfs;
  return persistence;
}
const reopen = async () => {
  const vfs = fakeVfs();
  await (await createOpfsPersistence({ access: vfs })).restore();
  return vfs;
};

const originalNavigator = globalThis.navigator;
try {
  console.log("== default: project paths only ==");
  {
    const persistence = await setup();
    const r = await persistence.flush();
    ok(r && typeof r === "object", "flush() resolves with a result");
    ok(r.files >= 1 && r.bytes >= 11, `it reports what it wrote (${r.files} files, ${r.bytes} B)`);
    ok(r.cachePending > 0, `and how many cache files it left queued (${r.cachePending})`);
    const after = await reopen();
    ok(text(after.entries.get(projectFile)?.bytes ?? new Uint8Array()) === "hello world", "the project file is on disk");
    ok(!after.entries.has(lowPrefix + "entry-" + (CACHE_FILES - 1)), "the cache was not waited for");
  }

  console.log("== includeCache: everything ==");
  {
    const persistence = await setup();
    const r = await persistence.flush({ includeCache: true });
    ok(r.cachePending === 0, `nothing is left queued (${r.cachePending})`);
    ok(r.files === CACHE_FILES + 1, `every file was written (${r.files} of ${CACHE_FILES + 1})`);
    const after = await reopen();
    let all = true;
    for (let i = 0; i < CACHE_FILES; i++) if (!after.entries.has(lowPrefix + "entry-" + i)) all = false;
    ok(all, "every cache file survives a reload");
  }

  console.log("== overlapping flushes ==");
  {
    // An embedder's includeCache flush, then page-hide's urgent flush before the first
    // settles. Each keeps its own promise: the page-hide flush must not switch the
    // caches off under a flush that was asked to wait for them.
    const persistence = await setup();
    const full = persistence.flush({ includeCache: true });
    const urgent = persistence.flush();
    const [ru, rf] = await Promise.all([urgent, full]);
    ok(ru && typeof ru.files === "number", "the urgent flush resolves");
    ok(rf.cachePending === 0, `the includeCache flush leaves nothing queued (${rf.cachePending})`);
    const after = await reopen();
    let all = true;
    for (let i = 0; i < CACHE_FILES; i++) if (!after.entries.has(lowPrefix + "entry-" + i)) all = false;
    ok(all, "every cache file survives a reload");
  }
  {
    // A write that arrives while an includeCache flush is draining is still covered: the
    // flush loops until the queues it promised are empty, not for one pass.
    const persistence = await setup();
    const vfs = persistence.__vfsForSpike;
    const full = persistence.flush({ includeCache: true });
    await new Promise((r) => setTimeout(r, 0));
    const late = lowPrefix + "late";
    if (vfs) {
      vfs.writeFile(late, bytes("late"));
      persistence.onWrite(late);
    }
    const rf = await full;
    ok(rf.cachePending === 0, `a cache write made mid-flush is drained too (${rf.cachePending})`);
  }

  console.log("== an idle mirror ==");
  {
    const persistence = await setup();
    await persistence.flush({ includeCache: true });
    const r = await persistence.flush();
    ok(r.files === 0 && r.bytes === 0 && r.cachePending === 0, `a second flush has nothing to do (${JSON.stringify(r)})`);
  }
} finally {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
}

console.log(failed ? `\nFAIL: ${failed} check(s)` : "\nPASS: flush() reports its writes and can wait for the caches");
process.exit(failed ? 1 : 0);
