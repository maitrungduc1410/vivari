// Spike (OFFLINE, needs the Wasm VFS): two Node APIs real tools reach, run on the host's
// real Node and in the VM, with identical transcripts required.
//
//   1. fs.writeFileSync(fd, string), which FileHandle.writeFile calls, writes to the fd.
//      The binding opened a file named after the fd at the root instead, and the fd's
//      own file stayed empty: pnpm writes pnpm-lock.yaml through a FileHandle, so every
//      lockfile it wrote in the VM was empty.
//   2. process.getBuiltinModule(id) (Node 22.3) answers a builtin, or undefined for
//      anything else. Nitro 3, which Nuxt 5 runs on, reaches node:fs and node:url
//      through it, and without it every page answered 500. It follows Node's
//      normalizeRequirableId (no internal ids, scheme-only names need `node:`),
//      validates its argument, and bypasses a patched Module._load. A bun process is
//      also checked, against real Bun, since Bun answers `bun` and `bun:*` too.
//   3. The errors these throw match Node's text: EBADF on a closed fd is a failed
//      `write` with no path, and ERR_INVALID_ARG_TYPE shows the value it received.
//
//   run:  node scripts/spike-node-fd-builtin.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { bootSpikeKernel, writeProject } from "./lib/spike-harness.mjs";

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};

const PROBE = `
const fs = require("fs");
const path = require("path");
const out = [];
const file = path.join(process.cwd(), "lock.yaml");
const fd = fs.openSync(file, "w");
fs.writeFileSync(fd, "lockfileVersion: '9.0'\\n");
fs.writeFileSync(fd, "importers: {}\\n");
fs.closeSync(fd);
out.push("writeFileSync(fd): " + JSON.stringify(fs.readFileSync(file, "utf8")));
out.push("a file named after the fd: " + fs.existsSync(path.join(path.parse(file).root, String(fd))));
out.push("getBuiltinModule: " + typeof process.getBuiltinModule);
const b = process.getBuiltinModule;
out.push("node:fs: " + (b && b("node:fs") === require("fs")));
out.push("url (no scheme): " + (b && typeof b("url").pathToFileURL));
out.push("not a builtin: " + (b && b("left-pad")));
// The id rules of Node's normalizeRequirableId: a scheme-only builtin answers only
// with its scheme, and internal modules are not requirable.
for (const id of ["node:sqlite", "sqlite", "internal/errors", "node:internal/errors", "node:"]) {
  out.push("getBuiltinModule(" + JSON.stringify(id) + "): " + (b && typeof b(id)));
}
out.push("fs/promises: " + (b && b("fs/promises") === require("fs/promises")));
out.push("node:module: " + (b && b("node:module") === require("module")));
// ERR_INVALID_ARG_TYPE names the value it got, as Node's determineSpecificType does.
const bads = [42, 0, -0, NaN, -Infinity, 1.5, 10n, true, Symbol("s"), undefined, null,
  function named() {}, () => {}, {}, [], new Map(), Object.create(null)];
bads.forEach((bad, i) => {
  try {
    b(bad);
    out.push("getBuiltinModule(bads[" + i + "]): no throw");
  } catch (e) {
    out.push("getBuiltinModule(bads[" + i + "]): " + e.code + " " + e.message);
  }
});
// util.inspect past its depth: an object with nothing to show is printed whole, as
// Node does, so an empty null-prototype object reads "[Object: null prototype] {}".
const util = require("util");
class Foo { constructor() { this.a = 1; } }
const nested = (v) => ({ a: { b: { c: v } } });
[Object.create(null), Object.assign(Object.create(null), { x: 1 }), nested({ d: 1 }), nested({}),
  nested([]), nested([1]), nested(new Map()), nested(new Map([[1, 2]])), nested(new Foo()),
  nested(Object.create(null)), nested(Object.assign(Object.create(null), { x: 1 }))]
  .forEach((v, i) => out.push("inspect[" + i + "]: " + util.inspect(v)));
out.push("inspect depth -1: " + util.inspect(Object.create(null), { depth: -1 }) + " / " + util.inspect({ x: 1 }, { depth: -1 }));
// Node loads the builtin directly, so a patched Module._load (jest, proxyquire) does
// not see the call.
const Module = require("module");
const realLoad = Module._load;
Module._load = function (request) {
  return request === "fs" || request === "node:fs" ? { patched: true } : realLoad.apply(this, arguments);
};
out.push("bypasses Module._load: " + (b && b("fs") === fs));
Module._load = realLoad;
// fs.writeFileSync on an fd that is not open: no open happened, so the write is what
// failed, with no path.
const closed = fs.openSync(path.join(process.cwd(), "closed.txt"), "w");
fs.closeSync(closed);
try {
  fs.writeFileSync(closed, "x");
  out.push("writeFileSync(closed fd): no throw");
} catch (e) {
  out.push("writeFileSync(closed fd): " + [e.code, e.syscall, e.path, e.message].join(" | "));
}
(async () => {
  const handle = await require("fs/promises").open(path.join(process.cwd(), "handle.txt"), "w");
  await handle.writeFile("through a FileHandle");
  await handle.close();
  out.push("FileHandle.writeFile: " + JSON.stringify(fs.readFileSync(path.join(process.cwd(), "handle.txt"), "utf8")));
  console.log("PROBE " + JSON.stringify(out));
})();
`;

const BUN_PROBE = `
const b = process.getBuiltinModule;
const out = [];
out.push("bun:sqlite: " + (b("bun:sqlite") === require("bun:sqlite")));
out.push("bun: " + (b("bun") === Bun));
out.push("node:fs: " + (b("node:fs") === require("fs")));
out.push("internal/errors: " + typeof b("internal/errors"));
out.push("left-pad: " + typeof b("left-pad"));
try { b(1); out.push("no throw"); } catch (e) { out.push(e.code + " " + e.message); }
console.log("PROBE " + JSON.stringify(out));
`;
// What bun 1.3.14 prints for BUN_PROBE, for hosts with no bun to ask.
const BUN_RECORDED = [
  "bun:sqlite: true",
  "bun: true",
  "node:fs: true",
  "internal/errors: undefined",
  "left-pad: undefined",
  'ERR_INVALID_ARG_TYPE The "moduleName" argument must be of type string. Received type number (1)',
];

const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "vv-fd-builtin-"));
fs.writeFileSync(path.join(hostDir, "probe.js"), PROBE);
const node = JSON.parse(execFileSync(process.execPath, ["probe.js"], { cwd: hostDir, encoding: "utf8" }).match(/PROBE (.*)/)[1]);
fs.rmSync(hostDir, { recursive: true, force: true });

const { kernel, out } = await bootSpikeKernel();
async function runInVm(program, file) {
  out.length = 0;
  writeProject(kernel, "/app", { [file]: file === "probe.js" ? PROBE : BUN_PROBE });
  const pid = kernel.launch(program, [file], { cwd: "/app", env: { HOME: "/home/user", PATH: "/bin" } });
  await new Promise((resolve) => {
    kernel.procs.get(pid).onExit = resolve;
  });
  const line = (out.join("").match(/PROBE (.*)/) || [])[1];
  return line ? JSON.parse(line) : [];
}
const compare = (ours, theirs, who) => {
  for (let i = 0; i < theirs.length; i++) ok(ours[i] === theirs[i], `${ours[i]}${ours[i] === theirs[i] ? "" : `  (${who}: ${theirs[i]})`}`);
};

console.log("== fs.writeFileSync(fd) and process.getBuiltinModule, against real Node ==");
compare(await runInVm("node", "probe.js"), node, "node");

// A bun process answers `bun` and `bun:*` too, and names the argument `moduleName`.
// Compared against a real bun when one is on PATH, else against bun 1.3.14's answer.
let bunExpected = BUN_RECORDED;
try {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vv-fd-builtin-bun-"));
  fs.writeFileSync(path.join(dir, "bun-probe.js"), BUN_PROBE);
  bunExpected = JSON.parse(execFileSync("bun", ["bun-probe.js"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).match(/PROBE (.*)/)[1]);
  fs.rmSync(dir, { recursive: true, force: true });
} catch {
  /* no bun on this host: the recorded answer stands */
}
console.log("== process.getBuiltinModule in a bun process, against real Bun ==");
compare(await runInVm("bun", "bun-probe.js"), bunExpected, "bun");

console.log(failed ? `\nFAILED: ${failed}` : "\nall passed");
process.exit(failed ? 1 : 0);
