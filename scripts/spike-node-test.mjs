// Spike (OFFLINE, needs the Wasm VFS): node:test, run on the host's real Node and in
// the VM, with identical transcripts required.
//
// lib/test.js and lib/internal/test_runner/* are Node's own (vendored verbatim by
// scripts/vendor-node-lib.mjs), so what this holds is the layer under them: the
// options, bindings, primordials and the internals node/internal/test_runner_deps.js
// stands in for. A test file runs the way `node file.test.js` runs it, in-process,
// with the default spec reporter; `node --test` (a child per file) and coverage are
// not part of it.
//
// Durations are the only thing normalised away. Everything else, including the
// exit code, the summary counts, the order hooks run in and the failure report, has
// to match byte for byte.
//
//   run:  node scripts/spike-node-test.mjs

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

// Each case is one test file. A failing test's report includes its stack, whose
// frames name files on each machine; the failures here throw from a helper whose
// frames are cut by the normaliser below, so the report itself is compared.
const CASES = {
  "passing.test.js": `
const test = require("node:test");
const { describe, it, before, after, beforeEach, afterEach } = test;
const assert = require("node:assert");
const log = [];
describe("math", () => {
  before(() => log.push("before"));
  beforeEach(() => log.push("beforeEach"));
  afterEach(() => log.push("afterEach"));
  after(() => console.log("hooks: " + log.join(",")));
  it("adds", () => assert.strictEqual(1 + 1, 2));
  it("waits", async () => { await new Promise((r) => setTimeout(r, 5)); });
  it.skip("is skipped", () => { throw new Error("never runs"); });
  it.todo("is todo");
});
test("subtests", async (t) => {
  await t.test("first", () => {});
  await t.test("second", () => {});
});
test("mock.fn", () => {
  const double = test.mock.fn((x) => x * 2);
  assert.strictEqual(double(3), 6);
  assert.strictEqual(double.mock.callCount(), 1);
  assert.deepStrictEqual(double.mock.calls[0].arguments, [3]);
});
test("mock timers", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fired = false;
  setTimeout(() => { fired = true; }, 1000);
  t.mock.timers.tick(999);
  assert.strictEqual(fired, false);
  t.mock.timers.tick(1);
  assert.strictEqual(fired, true);
});
test("t.assert", (t) => {
  t.assert.ok(true);
  t.assert.strictEqual("a", "a");
});
test("getBuiltinModule", () => {
  assert.strictEqual(process.getBuiltinModule("node:test"), test);
  assert.strictEqual(process.getBuiltinModule("test"), undefined);
});
`,
  "failing.test.js": `
const { test } = require("node:test");
test("ok", () => {});
test("throws", () => { throw new TypeError("boom"); });
test("rejects", async () => { throw new RangeError("later"); });
test("parent", async (t) => {
  await t.test("child fails", () => { throw new Error("inner"); });
});
`,
  "esm.test.mjs": `
import { test, describe, it } from "node:test";
import assert from "node:assert";
describe("esm", () => {
  it("imports node:test by name", () => assert.strictEqual(typeof test, "function"));
});
`,
};

// Durations differ run to run; stack frames name each machine's paths and runtime.
function normalise(text) {
  return text
    .replace(/\(\d+(\.\d+)?ms\)/g, "(Nms)")
    .replace(/^(\S*\s*ℹ duration_ms) [\d.]+$/gm, "$1 N")
    .split("\n")
    .filter((line) => !/^\s+at /.test(line))
    .join("\n");
}

function runHost(file, source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vv-node-test-"));
  fs.writeFileSync(path.join(dir, file), source);
  const r = spawnSync(process.execPath, [file], { cwd: dir, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, out: normalise(r.stdout + r.stderr) };
}

const { kernel, out } = await bootSpikeKernel();
async function runVm(file, source) {
  out.length = 0;
  writeProject(kernel, "/app", { [file]: source });
  const pid = kernel.launch("node", [file], { cwd: "/app", env: { HOME: "/home/user", PATH: "/bin", NO_COLOR: "1" } });
  // A runner that never reports its last test does not exit, so bound the wait
  // and report it as a failure rather than letting the tier time out silently.
  const status = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      kernel.stop(pid);
      resolve("timed out after 20s");
    }, 20000);
    kernel.procs.get(pid).onExit = (r) => {
      clearTimeout(timer);
      resolve(r && typeof r === "object" ? r.code : r);
    };
  });
  return { status, out: normalise(out.join("")) };
}

for (const [file, source] of Object.entries(CASES)) {
  console.log(`== ${file} ==`);
  const host = runHost(file, source);
  const vm = await runVm(file, source);
  ok(vm.status === host.status, `exit code ${vm.status}${vm.status === host.status ? "" : ` (node: ${host.status})`}`);
  const a = host.out.split("\n");
  const b = vm.out.split("\n");
  const n = Math.max(a.length, b.length);
  let diffs = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] === b[i]) continue;
    if (diffs++ < 8) console.log(`    line ${i + 1}\n      node: ${JSON.stringify(a[i])}\n      vm:   ${JSON.stringify(b[i])}`);
  }
  ok(diffs === 0, `transcript matches Node line for line (${a.length} lines${diffs ? `, ${diffs} differ` : ""})`);
}

console.log(failed ? `\nFAILED: ${failed}` : "\nall passed");
process.exit(failed ? 1 : 0);
