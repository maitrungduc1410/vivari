// Spike (OFFLINE): `timers/promises` is Node's own file now, and it has to behave
// like Node's.
//
// The body is vendored verbatim from v26.14.0. What is ours is underneath it:
// `internal/timers` builds the `Timeout` / `Immediate` objects the body asks for
// and `insert` arms them on the runtime's loop, and `lib/timers`' clear functions
// know to hand those objects back. A mistake there does not throw, it changes
// WHEN something fires or whether the process waits for it, so each scenario runs
// on the host's real Node and in the VM and the transcripts must be identical.
//
// The hand-written module this replaced had three gaps the scenarios pin: no
// `scheduler`, no argument validation, and a `setInterval` that re-armed a
// timeout after each yield, so ticks that fired while the consumer was busy were
// lost instead of delivered in a burst.
//
//   run:  node scripts/spike-timers-promises.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { bootSpikeKernel, writeProject } from "./lib/spike-harness.mjs";

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};

const SCENARIOS = [
  {
    name: "setTimeout / setImmediate resolve with their value, in loop order",
    src: `const tp = require('timers/promises');
const seen = [];
tp.setTimeout(5, 'timeout').then((v) => seen.push(v));
tp.setImmediate('immediate').then((v) => seen.push(v));
setTimeout(() => seen.push('plain-timeout'), 20);
Promise.resolve().then(() => seen.push('microtask'));
setTimeout(() => console.log('OUT ' + seen.join(' | ')), 50);
`,
  },
  {
    name: "an aborted wait rejects with AbortError carrying the reason as cause",
    src: `const tp = require('timers/promises');
const seen = [];
const show = (tag) => (e) => seen.push(tag + ':' + e.name + ':' + e.code + ':' + (e.cause && e.cause.message));
const ac = new AbortController();
tp.setTimeout(1000, 'x', { signal: ac.signal }).then(() => seen.push('late'), show('during'));
tp.setImmediate('y', { signal: ac.signal }).then(() => seen.push('late-im'), show('immediate'));
ac.abort(new Error('stop'));
const pre = new AbortController(); pre.abort(new Error('already'));
tp.setTimeout(1, 'z', { signal: pre.signal }).then(() => seen.push('ran'), show('before'));
setTimeout(() => console.log('OUT ' + seen.join(' | ')), 50);
`,
  },
  {
    name: "bad arguments reject with Node's error codes instead of being ignored",
    src: `const tp = require('timers/promises');
const seen = [];
const code = (tag, p) => p.then(() => seen.push(tag + ':ok'), (e) => seen.push(tag + ':' + e.code));
(async () => {
  await code('delay', tp.setTimeout('soon'));
  await code('options', tp.setTimeout(1, null, 'nope'));
  await code('ref', tp.setTimeout(1, null, { ref: 'yes' }));
  await code('signal', tp.setImmediate(null, { signal: {} }));
  try { await tp.setInterval('x').next(); seen.push('interval:ok'); } catch (e) { seen.push('interval:' + e.code); }
  console.log('OUT ' + seen.join(' | '));
})();
`,
  },
  {
    name: "setInterval delivers ticks that fired while the consumer was busy",
    src: `const tp = require('timers/promises');
(async () => {
  const it = tp.setInterval(10, 'tick');
  await it.next();
  // Busy for several periods, on a timer the interval does not know about.
  await new Promise((r) => setTimeout(r, 75));
  // Count what is ready without a new timer turn: an immediate fires on the next
  // check phase, so every yield before it was already owed.
  let burst = 0, done = false;
  setImmediate(() => { done = true; });
  while (!done) { await it.next(); if (!done) burst++; }
  await it.return();
  console.log('OUT burst>=3:' + (burst >= 3));
})();
`,
  },
  {
    name: "an aborted setInterval ends the for-await with AbortError",
    src: `const tp = require('timers/promises');
(async () => {
  const ac = new AbortController();
  const seen = [];
  try {
    for await (const v of tp.setInterval(5, 'v', { signal: ac.signal })) {
      seen.push(v);
      if (seen.length === 2) ac.abort();
    }
  } catch (e) { seen.push(e.name + ':' + e.code); }
  console.log('OUT ' + seen.join(' | '));
})();
`,
  },
  {
    name: "scheduler.wait / scheduler.yield exist and guard their receiver",
    src: `const { scheduler } = require('timers/promises');
const seen = [];
(async () => {
  await scheduler.wait(2); seen.push('wait');
  await scheduler.yield(); seen.push('yield');
  try { scheduler.wait.call({}, 1); } catch (e) { seen.push(e.code); }
  try { new scheduler.constructor(); } catch (e) { seen.push(e.code); }
  console.log('OUT ' + seen.join(' | '));
})();
`,
  },
  {
    name: "ref: false does not hold the process open",
    src: `const tp = require('timers/promises');
tp.setTimeout(60000, null, { ref: false }).then(() => console.log('OUT timeout-fired'));
const it = tp.setInterval(60000, null, { ref: false }); it.next();
process.on('exit', () => console.log('OUT exited'));
`,
  },
  {
    name: "a negative delay warns once and fires on the next timer turn",
    src: `const tp = require('timers/promises');
const seen = [];
process.on('warning', (w) => seen.push('warn:' + w.name));
tp.setTimeout(-5, 'neg').then((v) => seen.push(v));
tp.setTimeout(-6, 'neg2').then((v) => seen.push(v));
setTimeout(() => console.log('OUT ' + seen.join(' | ')), 30);
`,
  },
  {
    name: "require('timers').clearTimeout still clears the loop's own timers",
    src: `const timers = require('timers');
const seen = [];
const t = timers.setTimeout(() => seen.push('cleared-one-fired'), 5);
timers.clearTimeout(t);
const i = timers.setInterval(() => { seen.push('i'); timers.clearInterval(i); }, 5);
const im = timers.setImmediate(() => seen.push('cleared-immediate-fired'));
timers.clearImmediate(im);
setTimeout(() => console.log('OUT ' + seen.join(' | ')), 40);
`,
  },
  {
    // net.js keeps a socket's idle Timeout after setTimeout(0) clears it and
    // calls refresh() on it at every write. A cleared timer that refresh()
    // brought back turned setTimeout(0) into a no-op one write later, which is
    // how a Bun dev server's HMR socket was closed after its first update.
    name: "refresh() does not bring back a cleared timer, and re-arms one that fired",
    src: `const seen = [];
const a = setTimeout(() => seen.push('cleared-fired'), 5);
clearTimeout(a);
a.refresh();
const b = setTimeout(() => {
  seen.push('fired-once');
  if (seen.filter((x) => x === 'fired-once').length === 1) b.refresh();
}, 5);
setTimeout(() => console.log('OUT ' + seen.join(' | ')), 60);
`,
  },
];

SCENARIOS.push({
  name: "process.emitWarning: the object, the event, and the default stderr line",
  stderr: true,
  src: `const seen = [];
seen.push('listeners:' + process.listenerCount('warning'));
process.on('warning', (w) => seen.push([w.name, w.code, w.message, w.detail].join('/')));
process.emitWarning('plain');
process.emitWarning('typed', 'CustomWarning', 'VV001');
process.emitWarning('opts', { type: 'OptsWarning', code: 'VV002', detail: 'more' });
process.emitWarning('old api', 'DeprecationWarning', 'DEP9999');
try { process.emitWarning(42); } catch (e) { seen.push('bad:' + e.code); }
seen.push('sync-end');
setTimeout(() => console.log('OUT ' + seen.join(' | ')), 20);
`,
});

// The default printer's lines, with the pid taken out (it differs by design).
const normStderr = (s) => s.replace(/\(node:\d+\)/g, "(node:PID)").trim().split("\n").join(" ⏎ ");
const outLines = (s) => s.split("\n").filter((l) => l.startsWith("OUT ")).join(" / ");

// ── the host's real Node ─────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vv-timers-promises-"));
const hostOut = [];
for (const [i, s] of SCENARIOS.entries()) {
  const file = path.join(tmp, `s${i}.js`);
  fs.writeFileSync(file, s.src);
  const r = spawnSync(process.execPath, [file], { encoding: "utf8", timeout: 20000 });
  let out = r.status === 0 ? outLines(r.stdout) : "HOST_FAILED: " + r.stderr;
  if (s.stderr) out += " // " + normStderr(r.stderr);
  hostOut.push(out);
}

// ── the VM ───────────────────────────────────────────────────────────────────
const h = await bootSpikeKernel();
const DIR = "/t";
const files = {};
for (const [i, s] of SCENARIOS.entries()) files[`s${i}.js`] = s.src;
writeProject(h.kernel, DIR, files);

const vmOut = [];
for (const [i] of SCENARIOS.entries()) {
  const started = Date.now();
  const r = await h.kernel.start("node", [`${DIR}/s${i}.js`], { cwd: DIR, capture: true });
  let out = outLines(r.stdout || "");
  if (out && SCENARIOS[i].stderr) out += " // " + normStderr(r.stderr || "");
  vmOut.push(out || `VM_NO_OUTPUT (code=${r.code}) ${(r.stderr || "").split("\n").slice(0, 3).join(" ")}`);
  if (i === 6) vmOut.ms = Date.now() - started;
}

console.log("== the VM's transcript matches real Node's, scenario by scenario ==");
for (const [i, s] of SCENARIOS.entries()) {
  const same = hostOut[i] === vmOut[i] && hostOut[i].startsWith("OUT ");
  ok(same, s.name);
  if (!same) {
    console.log("      host: " + hostOut[i]);
    console.log("      vm:   " + vmOut[i]);
  }
}

// ── stated outright, so a drifting host cannot redefine them ─────────────────
console.log("\n== the invariants, stated outright ==");
ok(vmOut[3] === "OUT burst>=3:true", "missed interval ticks arrive as a burst, not one per new timer");
ok(/during:AbortError:ABORT_ERR:stop/.test(vmOut[1]), "an abort mid-wait carries the signal's reason as cause");
ok(vmOut[2].includes("delay:ERR_INVALID_ARG_TYPE"), "a non-number delay is refused");
ok(vmOut[5] === "OUT wait | yield | ERR_INVALID_THIS | ERR_ILLEGAL_CONSTRUCTOR", "scheduler is present and guarded");
ok(vmOut[6] === "OUT exited" && vmOut.ms < 10000, `ref:false lets the process exit at once (${vmOut.ms}ms)`);
ok((vmOut[7].match(/warn:TimeoutNegativeWarning/g) || []).length === 1, "a negative delay warns exactly once");

await h.shutdown?.();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
