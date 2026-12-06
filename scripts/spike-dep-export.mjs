// Spike (OFFLINE): pinning node_modules for an embedder (GitHub #79):
// Vivari.exportDeps() packs a tree, the embedder hosts it and lists it in
// BootOptions.depCacheManifest, and a later boot restores it instead of installing.
//
// Two halves are driven here. The manifest rules (packages/core/depcache-sources.js,
// the same module the kernel worker imports): which entry a key resolves to, asset
// URLs relative to the manifest, malformed entries skipped, and a log line that
// never prints a signed URL's token. Then the round trip through the headless FS
// worker and a real Wasm VFS: what exportDeps packs (fs-snapshot of node_modules)
// must decode as a shipped dep-cache asset and restore into another kernel, under a
// key computed the way the kernel computes it.
//
// Not covered here (browser only): the vv-export-deps / vv-ensure-deps handlers and
// the manifest fetches in kernel-worker.ts. The order of the sources there is
// checked by reading the file, which is weaker than running it.
//
//   run:  node scripts/spike-dep-export.mjs

import { readFileSync } from "node:fs";
import { bootSpikeKernel } from "./lib/spike-harness.mjs";
import { decodeShippedSnapshot, hashDepKey } from "../packages/kernel-host/dep-cache.js";
import {
  assetResolverFor,
  describeManifestUrl,
  isManifest,
  snapshotEntry,
} from "../packages/core/depcache-sources.js";

let failed = 0;
const ok = (cond, msg, got) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg + (!cond && got !== undefined ? `  (${JSON.stringify(got)})` : ""));
  if (!cond) failed++;
};

console.log("== manifest rules ==");
const base = "https://cdn.example.com/deps/v3/index.json";
const resolve = assetResolverFor(base);
const manifest = {
  k1: { asset: "react-ts.bin", bytes: 1048576 },
  k2: { asset: "../shared/b.bin" },
  k3: { asset: "https://other.example.com/c.bin" },
  bad1: { bytes: 5 },
  bad2: "react-ts.bin",
  bad3: { asset: "" },
};
ok(snapshotEntry(manifest, "k1", resolve)?.url === "https://cdn.example.com/deps/v3/react-ts.bin", "an asset resolves against the manifest URL");
ok(snapshotEntry(manifest, "k1", resolve)?.bytes === 1048576, "and keeps its size");
ok(snapshotEntry(manifest, "k2", resolve)?.url === "https://cdn.example.com/deps/shared/b.bin", "a ../ asset too");
ok(snapshotEntry(manifest, "k3", resolve)?.url === "https://other.example.com/c.bin", "an absolute asset stays as it is");
for (const k of ["bad1", "bad2", "bad3", "missing", "toString", "__proto__"]) {
  ok(snapshotEntry(manifest, k, resolve) === null, `"${k}" gives no entry`);
}
ok(!isManifest([]) && !isManifest(null) && !isManifest("x") && isManifest({}), "only a plain object is a manifest");
ok(snapshotEntry([{ asset: "a" }], "0", resolve) === null, "an array is not read as a manifest");
let threw = false;
try {
  assetResolverFor("deps/index.json");
} catch {
  threw = true;
}
ok(threw, "a relative manifest URL is refused (the SDK resolves it against the page first)");
ok(
  describeManifestUrl("https://cdn.example.com/i.json?X-Amz-Signature=secret") === "https://cdn.example.com/i.json?…",
  "a log line drops the query, where a signed URL keeps its token",
);

console.log("== the worker consults the embedder first ==");
const worker = readFileSync(new URL("../packages/core/src/workers/kernel-worker.ts", import.meta.url), "utf8");
const fn = worker.slice(worker.indexOf("async function tryFetchShippedSnapshot"));
const iEmb = fn.indexOf('label: "embedder"');
const iBuilt = fn.indexOf('label: "prebuilt"');
ok(iEmb > 0 && iBuilt > iEmb, "the embedder source is listed before the built-in one");
ok(/snapshotEntry\(/.test(fn), "entries are read through depcache-sources.js");

console.log("== export, host, restore ==");
const a = await bootSpikeKernel();
const b = await bootSpikeKernel();
const A = a.kernel;
const pkg = JSON.stringify({ name: "tools", dependencies: { "left-pad": "1.3.0" } });
const lock = JSON.stringify({ name: "tools", lockfileVersion: 3, packages: { "node_modules/left-pad": { version: "1.3.0" } } });
A.mkdirp("/tools/node_modules/left-pad/lib");
A.mkdirp("/tools/node_modules/.bin");
A.writeFile("/tools/package.json", pkg);
A.writeFile("/tools/package-lock.json", lock);
A.writeFile("/tools/node_modules/left-pad/package.json", '{"name":"left-pad","version":"1.3.0","main":"lib/index.js"}');
A.writeFile("/tools/node_modules/left-pad/lib/index.js", "module.exports = (s, n) => String(s).padStart(n);");

// What vv-export-deps does: snapshot node_modules, key on the lockfile (+ package.json).
const snap = await a.kernelFs.fs.snapshotTree("/tools/node_modules", []);
ok(snap.bytes instanceof Uint8Array && snap.bytes.length > 0 && snap.files === 2, `node_modules packs (${snap.files} files)`);
const enc = new TextEncoder();
const lockKey = await hashDepKey("npm", enc.encode(lock), "package-lock.json");
const pjKey = await hashDepKey("npm", enc.encode(pkg), "package.json");
ok(lockKey !== pjKey, "the lockfile and package.json keys differ");

// What a later boot does with a manifest hit: decode the asset, import, restore.
const archive = await decodeShippedSnapshot(snap.bytes);
ok(archive instanceof Uint8Array, "the exported snapshot decodes as a shipped dep-cache asset");
const imported = await b.kernelFs.fs.depCacheImport(lockKey, archive, [pjKey]);
ok(!!imported && imported.files === 2, "the store accepts it", imported);
const B = b.kernel;
B.mkdirp("/work");
B.writeFile("/work/package.json", pkg);
B.writeFile("/work/package-lock.json", lock);
ok(await b.kernelFs.fs.depCacheHas(pjKey), "the package.json alias finds it too");
const count = await b.kernelFs.fs.depCacheRestore(lockKey, "/work");
ok(count > 0, `restore wrote ${count} entries`);
const r = await B.start("node", ["-e", "console.log(require('left-pad')('x', 3))"], {
  cwd: "/work",
  env: { PATH: "/bin" },
  capture: true,
});
ok(r.stdout === "  x\n", "the restored package loads in the other kernel", r.stdout + r.stderr);

console.log(failed ? `\nFAIL: ${failed} check(s)` : "\nPASS: exported node_modules restore from an embedder manifest");
process.exit(failed ? 1 : 0);
