// Spike (OFFLINE, needs the Wasm VFS): two Node APIs real tools reach, run on the host's
// real Node and in the VM, with identical transcripts required.
//
//   1. fs.writeFileSync(fd, string), which FileHandle.writeFile calls, writes to the fd.
//      The binding opened a file named after the fd at the root instead, and the fd's
//      own file stayed empty: pnpm writes pnpm-lock.yaml through a FileHandle, so every
//      lockfile it wrote in the VM was empty.
//   2. process.getBuiltinModule(id) (Node 22.3) answers a builtin, or undefined for
//      anything else. Nitro 3, which Nuxt 5 runs on, reaches node:fs and node:url
//      through it, and without it every page answered 500.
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
(async () => {
  const handle = await require("fs/promises").open(path.join(process.cwd(), "handle.txt"), "w");
  await handle.writeFile("through a FileHandle");
  await handle.close();
  out.push("FileHandle.writeFile: " + JSON.stringify(fs.readFileSync(path.join(process.cwd(), "handle.txt"), "utf8")));
  console.log("PROBE " + JSON.stringify(out));
})();
`;

const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "vv-fd-builtin-"));
fs.writeFileSync(path.join(hostDir, "probe.js"), PROBE);
const node = JSON.parse(execFileSync(process.execPath, ["probe.js"], { cwd: hostDir, encoding: "utf8" }).match(/PROBE (.*)/)[1]);
fs.rmSync(hostDir, { recursive: true, force: true });

const { kernel, out } = await bootSpikeKernel();
writeProject(kernel, "/app", { "probe.js": PROBE });
const pid = kernel.launch("node", ["probe.js"], { cwd: "/app", env: { HOME: "/home/user", PATH: "/bin" } });
await new Promise((resolve) => {
  kernel.procs.get(pid).onExit = resolve;
});
const line = (out.join("").match(/PROBE (.*)/) || [])[1];
const ours = line ? JSON.parse(line) : [];

console.log("== fs.writeFileSync(fd) and process.getBuiltinModule, against real Node ==");
for (let i = 0; i < node.length; i++) ok(ours[i] === node[i], `${ours[i]}${ours[i] === node[i] ? "" : `  (node: ${node[i]})`}`);

console.log(failed ? `\nFAILED: ${failed}` : "\nall passed");
process.exit(failed ? 1 : 0);
