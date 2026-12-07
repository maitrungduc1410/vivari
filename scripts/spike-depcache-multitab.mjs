// Two tabs, one dep cache: the vv-depcache index must keep both tabs' entries.
//
// Every tab on an origin shares the vv-depcache/ OPFS directory, and the index is
// one blob in it. The cache used to load that blob once at boot and rewrite it
// from its own in-memory copy on every change, so whichever tab wrote last erased
// the other's entries: tab A's snapshot blob stayed on disk, unreachable, and its
// next project installed from scratch. Now every change is a read-modify-write
// under a lock (storage.lock, a Web Lock in the browser).
//
// Drives the SHIPPED createDepCache over one shared in-memory storage and one fake
// Web Lock (scripts/lib/fake-opfs.mjs), with a yield inside every storage call so
// the two instances genuinely interleave. Wasm-free.

import { createDepCache, packTree } from "../packages/kernel-host/dep-cache.js";
import { fakeLocks, fakeVfs, bytes } from "./lib/fake-opfs.mjs";

let failed = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
  if (!ok) failed++;
};

const tick = () => new Promise((r) => setTimeout(r, 0));

// One OPFS directory shared by every "tab". Each call yields, the way an OPFS
// handle round-trip does, so an unlocked read-modify-write can be overtaken.
function sharedStorage(locks) {
  const blobs = new Map();
  const base = {
    blobs,
    async get(k) {
      await tick();
      const v = blobs.get(k);
      return v ? v.slice() : null;
    },
    async put(k, v) {
      await tick();
      blobs.set(k, v.slice());
    },
    async delete(k) {
      await tick();
      blobs.delete(k);
    },
  };
  // Each tab gets its own adapter over the same bytes, as each tab's fs worker does.
  return () => ({ ...base, ...(locks ? { lock: (fn) => locks.request("vv-depcache-index", fn) } : {}) });
}

function archiveFor(name) {
  const vfs = fakeVfs();
  vfs.mkdirp("/src");
  vfs.mkdirp("/src/" + name);
  vfs.writeFile("/src/" + name + "/index.js", bytes("module.exports = " + JSON.stringify(name)));
  return packTree(vfs, "/src").archive;
}

const indexKeys = (storage) => {
  const raw = storage.blobs.get("__index__");
  return raw ? Object.keys(JSON.parse(new TextDecoder().decode(raw)).entries).sort() : [];
};

// 1. Sequential: A saves, then B (booted before A saved) saves. The old code lost A.
{
  const locks = fakeLocks();
  const make = sharedStorage(locks);
  const s = make();
  const A = await createDepCache({ access: fakeVfs(), storage: make() });
  const B = await createDepCache({ access: fakeVfs(), storage: make() });
  await A.importArchive("ka", archiveFor("a"), ["ka-alias"]);
  await B.importArchive("kb", archiveFor("b"));
  check("a second tab's write keeps the first tab's entries", JSON.stringify(indexKeys(s)) === JSON.stringify(["ka", "ka-alias", "kb"]), indexKeys(s).join(","));
  const C = await createDepCache({ access: fakeVfs(), storage: make() });
  check("a fresh tab finds both snapshots", (await C.has("ka")) && (await C.has("kb")) && (await C.has("ka-alias")));
}

// 2. Concurrent: both tabs import at once, many times over.
{
  const locks = fakeLocks();
  const make = sharedStorage(locks);
  const s = make();
  const A = await createDepCache({ access: fakeVfs(), storage: make() });
  const B = await createDepCache({ access: fakeVfs(), storage: make() });
  const jobs = [];
  for (let i = 0; i < 8; i++) {
    jobs.push(A.importArchive("a" + i, archiveFor("a" + i)));
    jobs.push(B.importArchive("b" + i, archiveFor("b" + i)));
  }
  await Promise.all(jobs);
  const keys = indexKeys(s);
  check("16 concurrent imports from two tabs all reach the index", keys.length === 16, `${keys.length} entries`);
  const missing = keys.filter((k) => !s.blobs.has(k));
  check("every index entry has its blob", missing.length === 0, missing.join(","));
}

// 3. A tab sees a snapshot another tab saved after it booted, without a reload,
//    and restores it.
{
  const locks = fakeLocks();
  const make = sharedStorage(locks);
  const A = await createDepCache({ access: fakeVfs(), storage: make() });
  const vfs = fakeVfs();
  const B = await createDepCache({ access: vfs, storage: make() });
  await A.importArchive("ka", archiveFor("a"));
  check("a lookup re-reads the index another tab wrote", await B.has("ka"));
  const n = await B.restore("ka", "/proj");
  check("and restores from it", n > 0 && !!vfs.read("/proj/node_modules/a/index.js"), `restored ${n}`);
}

// 4. A clear in one tab is not undone by the other tab's next write.
{
  const locks = fakeLocks();
  const make = sharedStorage(locks);
  const s = make();
  const A = await createDepCache({ access: fakeVfs(), storage: make() });
  await A.importArchive("ka", archiveFor("a"));
  // B boots knowing "ka", so a write from its stale copy would bring it back.
  const B = await createDepCache({ access: fakeVfs(), storage: make() });
  await A.clear();
  await B.importArchive("kb", archiveFor("b"));
  check("a cleared entry stays cleared after another tab writes", JSON.stringify(indexKeys(s)) === JSON.stringify(["kb"]), indexKeys(s).join(","));
}

// 5. The index write waits for the lock (the change is not applied while another
//    tab holds it).
{
  const locks = fakeLocks();
  const make = sharedStorage(locks);
  const s = make();
  const A = await createDepCache({ access: fakeVfs(), storage: make() });
  const release = await locks.hold("vv-depcache-index");
  const pending = A.importArchive("ka", archiveFor("a"));
  for (let i = 0; i < 10; i++) await tick();
  check("the index is not written while the lock is held", !indexKeys(s).includes("ka"));
  release();
  await pending;
  check("and is written once it is released", indexKeys(s).includes("ka"));
}

// 6. Without a lock (an adapter that has none), one instance's own concurrent
//    callers are still serialised, so they cannot lose each other's entries.
{
  const make = sharedStorage(null);
  const s = make();
  const A = await createDepCache({ access: fakeVfs(), storage: make() });
  await Promise.all([0, 1, 2, 3].map((i) => A.importArchive("k" + i, archiveFor("p" + i))));
  check("one tab's concurrent imports all land without a storage lock", indexKeys(s).length === 4, indexKeys(s).join(","));
}

// 7. An unreadable index on disk does not take the cache down.
{
  const locks = fakeLocks();
  const make = sharedStorage(locks);
  const s = make();
  s.blobs.set("__index__", bytes("{not json"));
  const A = await createDepCache({ access: fakeVfs(), storage: make() });
  await A.importArchive("ka", archiveFor("a"));
  check("a corrupt index is replaced by a readable one", indexKeys(s).includes("ka"));
}

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall dep-cache multi-tab checks passed");
