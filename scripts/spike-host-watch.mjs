// Spike (OFFLINE): host watches, the FS-worker half of the SDK's fs.watch() and
// "fs-change" event (GitHub #76).
//
// The SDK used to build fs.watch() on `vv-fs-changed`, which the kernel worker
// posts only for writes the PAGE asked for. A process in the VM writes over its
// own SAB straight to the FS worker, so `npm install`, a build or a dev server
// writing a file reached no host watcher at all. Host watches live in FsServer
// next to the in-VM fs.watch registrations and see every mutation. This drives
// them through the headless fs-worker twin and a real Wasm VFS: a guest process
// writes, the kernel writes, a snapshot is restored, and the events have to
// arrive, scoped, batched and stoppable.
//
// Not covered here (browser only): the vv-watch-add / vv-fs-watch relay in
// kernel-worker.ts and the page's bridge.
//
//   run:  node scripts/spike-host-watch.mjs

import { bootSpikeKernel, defaultEnv } from "./lib/spike-harness.mjs";

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const h = await bootSpikeKernel();
const K = h.kernel;
const fs = h.kernelFs.fs;

const batches = [];
fs.setHostWatchHandler((events) => batches.push(events));
const eventsFor = (id) => batches.flat().filter((e) => e.id === id);
const pathsFor = (id) => new Set(eventsFor(id).map((e) => e.path));
const reset = () => (batches.length = 0);
// Events are batched on a timer in the FS worker; give it a few turns.
const settle = () => sleep(120);

K.mkdirp("/app");
K.mkdirp("/other");
fs.hostWatch(1, "/app", true);
fs.hostWatch(2, "/app", false);
fs.hostWatch(3, "/other", true);

const run = async (script) => {
  const r = await K.start("node", ["-e", script], { cwd: "/app", env: defaultEnv("/app"), capture: true });
  if (r.code !== 0) console.log(r.stderr);
  return r;
};

console.log("== a process in the VM writes ==");
await settle();
reset();
const r1 = await run(
  "const fs=require('fs');fs.writeFileSync('/app/out.txt','x');fs.mkdirSync('/app/sub/deep',{recursive:true});fs.writeFileSync('/app/sub/deep/f.txt','y');",
);
ok(r1.code === 0, "the guest ran");
await settle();
const rec = pathsFor(1);
ok(rec.has("/app/out.txt"), "a recursive watch sees a file the process created");
ok(rec.has("/app/sub/deep/f.txt"), "…and one nested two levels down");
ok(eventsFor(1).find((e) => e.path === "/app/out.txt")?.kind === "rename", "a created file is reported as rename");
const flat = pathsFor(2);
ok(flat.has("/app/out.txt") && flat.has("/app/sub"), "a non-recursive watch sees direct children");
ok(!flat.has("/app/sub/deep/f.txt"), "…and not a nested file");
ok(eventsFor(3).length === 0, "a watch on another directory sees nothing");

console.log("== batching ==");
reset();
await run("const fs=require('fs');for(let i=0;i<300;i++)fs.appendFileSync('/app/log.txt','line '+i+'\\n');");
await settle();
const logEvents = eventsFor(1).filter((e) => e.path === "/app/log.txt");
ok(logEvents.length >= 1 && logEvents.length < 30, `300 appends reach the host as ${logEvents.length} event(s), not 300`);
ok(logEvents[0]?.kind === "rename", "the first batch reports the file as new (rename wins over change)");
ok(batches.length < 30, `…in ${batches.length} message(s)`);

console.log("== the kernel's own writes ==");
reset();
K.writeFile("/app/kernel.txt", "k");
await settle();
ok(pathsFor(1).has("/app/kernel.txt"), "a kernel-side write is reported too");

console.log("== a restore, which writes past FsServer ==");
K.mkdirp("/src/pkg");
K.writeFile("/src/pkg/a.js", "a");
const snap = await fs.snapshotTree("/src", []);
reset();
await fs.restoreTree(snap.bytes, "/app/restored");
await settle();
ok(pathsFor(1).has("/app/restored"), "restoring a snapshot under the watch is reported");

console.log("== unwatch ==");
fs.hostUnwatch(1);
await settle();
reset();
K.writeFile("/app/after.txt", "z");
await settle();
ok(eventsFor(1).length === 0, "an unwatched id gets nothing more");
ok(pathsFor(2).has("/app/after.txt"), "…while other watches keep working");

console.log("== flush without persistence ==");
const flushed = await fs.flush();
ok(flushed && flushed.persisted === false && flushed.files === 0, `the headless runtime answers persisted:false (${JSON.stringify(flushed)})`);

console.log(failed ? `\nFAIL: ${failed} check(s)` : "\nPASS: host watches see every writer, batched and scoped");
process.exit(failed ? 1 : 0);
