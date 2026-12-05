// Spike (OFFLINE, needs the Wasm VFS): what an Emscripten build of a native addon reads
// off the runtime before it runs a line of its own code. sharp's wasm32 build
// (@img/sharp-wasm32, what @nuxt/image's IPX resizes with) needed all three:
//
//   1. process.report. detect-libc's familySync() reads the C library off
//      getReport().header.glibcVersionRuntime once /usr/bin/ldd says nothing it knows
//      (the VM's stub prints no "GNU C Library"). process.report did not exist, the
//      family was null, and sharp looked for a binary named linuxnull-wasm32.
//   2. fds 0-2. Emscripten's Node runtime fstats stdin, stdout and stderr while it
//      sets up stdio, and printErr writes to fd 2. The VFS, whose fds start at 3,
//      answered EBADF, and the module stopped before it initialized.
//   3. randomFillSync on a SharedArrayBuffer view. A pthread build's Wasm memory is
//      shared, and Emscripten fills random bytes straight into it; WebCrypto refuses
//      such a view, so Rust's hash-map seeding failed and resvg panicked.
//
// Each case runs on the host's real Node and in the VM, and the transcripts must match.
// Two of the three facts are not the same on every host, so the comparison is kept to
// what does not vary: whether a report has a header at all (only a glibc Linux names
// glibcVersionRuntime in it, so a macOS host answers undefined there), and the glibc
// answer is checked on its own below. And headless, the guest's `crypto` is the host
// Node's, which accepts a shared view, so case 3 passes there with or without the fix;
// the last section plants a WebCrypto that refuses one, as a browser's does.
//
//   run:  node scripts/spike-wasm-addon-runtime.mjs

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

// What both sides print. Values that legitimately differ by machine (the glibc version,
// the stdio kinds of the host's own pipes) are reduced to what a library branches on.
const PROBE = `
const fs = require("fs");
const crypto = require("crypto");
const out = [];
const header = process.report && process.report.getReport().header;
out.push("report header: " + (header && typeof header === "object" ? "present" : "missing"));
for (const fd of [0, 1, 2]) {
  try {
    const st = fs.fstatSync(fd);
    out.push("fstat " + fd + ": " + (st.isFIFO() || st.isSocket() || st.isCharacterDevice() || st.isFile() ? "stdio" : "other"));
  } catch (e) {
    out.push("fstat " + fd + ": " + e.code);
  }
}
try {
  out.push("writeSync 2: " + fs.writeSync(2, "to stderr\\n"));
} catch (e) {
  out.push("writeSync 2: " + e.code);
}
try {
  const view = new Uint8Array(new SharedArrayBuffer(64), 16, 32);
  crypto.randomFillSync(view);
  out.push("randomFillSync shared: " + view.some(Boolean) + " " + new Uint8Array(view.buffer, 0, 16).every((b) => b === 0));
} catch (e) {
  out.push("randomFillSync shared: " + e.name);
}
try {
  globalThis.crypto.getRandomValues(new Uint8Array(new SharedArrayBuffer(8)));
  out.push("getRandomValues shared: filled");
} catch (e) {
  out.push("getRandomValues shared: refused");
}
console.log("PROBE " + JSON.stringify(out));
`;

const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "vv-wasm-addon-"));
fs.writeFileSync(path.join(hostDir, "probe.js"), PROBE);
const hostOut = execFileSync(process.execPath, ["probe.js"], { cwd: hostDir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
fs.rmSync(hostDir, { recursive: true, force: true });
const node = JSON.parse(hostOut.match(/PROBE (.*)/)[1]);

const { kernel, out } = await bootSpikeKernel();
writeProject(kernel, "/app", {
  "probe.js": PROBE,
  // detect-libc's familySync(), as sharp calls it (lib/detect-libc.js 2.x, its sync path).
  "libc.js": `
const fs = require("fs");
let family = null;
try { const ldd = fs.readFileSync("/usr/bin/ldd", "utf8"); if (ldd.includes("GNU C Library")) family = "glibc"; else if (ldd.includes("musl")) family = "musl"; } catch {}
if (!family) { const h = process.report && process.report.getReport().header; if (h && h.glibcVersionRuntime) family = "glibc"; }
console.log("LIBC " + family + " " + (process.report ? process.report.getReport().header.glibcVersionRuntime : ""));`,
});
async function run(script, tag) {
  const before = out.length;
  const pid = kernel.launch("node", [script], { cwd: "/app", env: { HOME: "/home/user", PATH: "/bin" } });
  await new Promise((resolve) => {
    kernel.procs.get(pid).onExit = resolve;
  });
  const text = out.slice(before).join("");
  return { text, line: (text.match(new RegExp(tag + " (.*)")) || [])[1] };
}

console.log("== the runtime an Emscripten addon reads, against real Node ==");
const vm = await run("probe.js", "PROBE");
const ours = vm.line ? JSON.parse(vm.line) : [];
for (let i = 0; i < node.length; i++) ok(ours[i] === node[i], `${ours[i]}${ours[i] === node[i] ? "" : `  (node: ${node[i]})`}`);
ok(vm.text.includes("to stderr"), "what writeSync(2) wrote reaches stderr");

console.log("== detect-libc's sync path picks glibc ==");
const libc = await run("libc.js", "LIBC");
ok(libc.line === "glibc 2.35", `familySync() is glibc, at the VM's glibc (${libc.line})`);

console.log("== randomFillSync on a shared view, under a WebCrypto that refuses one ==");
// scripts/process-worker.mjs plants it (VV_PLANT_STRICT_WEBCRYPTO) before the runtime
// loads, shaped like a browser's: getRandomValues throws on a SharedArrayBuffer view.
process.env.VV_PLANT_STRICT_WEBCRYPTO = "1";
const strict = await run("probe.js", "PROBE");
delete process.env.VV_PLANT_STRICT_WEBCRYPTO;
const strictLines = strict.line ? JSON.parse(strict.line) : [];
ok(strictLines.includes("getRandomValues shared: refused"), "control: the planted WebCrypto refuses a shared view, as a browser's does");
ok(strictLines.includes("randomFillSync shared: true true"), `randomFillSync still fills it, and only it (${strictLines.find((l) => l.startsWith("randomFillSync")) || "no line"})`);

console.log(failed ? `\nFAILED: ${failed}` : "\nall passed");
process.exit(failed ? 1 : 0);
