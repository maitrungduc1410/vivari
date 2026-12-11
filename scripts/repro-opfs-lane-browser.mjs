// Hand-run browser repro for the OPFS mirror lane: the real lane, client and worker over
// a REAL OPFS in a real Chrome, with the real Web Locks API.
//
// WHY THIS EXISTS. Every headless tier — including spike-opfs-mirror-lane.mjs, which is the
// gate — drives the lane against scripts/lib/fake-opfs.mjs, an in-memory stand-in. That gate
// owns the ordering/durability invariants; three things only a browser can show: that the
// journal handle and the vv-vfs-journal Web Lock hold with a second lane on the same origin,
// that replay rebuilds real OPFS bodies after a killed worker, and how the lane performs
// against the direct per-file path on your machine. scripts/lib/lane-browser-harness.mjs is
// the page half; this file names the page, the two routes it needs and what to print.
//
// Not in run-spikes.mjs on purpose: it needs a Chrome binary, so no tier can run it (same
// call as repro-starlight-browser.mjs).
//
// Usage:
//   VV_CHROME=/path/to/chrome node scripts/repro-opfs-lane-browser.mjs
//   node scripts/repro-opfs-lane-browser.mjs --serve-only   # serve the page, drive it yourself
//
// Needs Node >= 22 (the global WebSocket speaks CDP) and a Chrome/Chromium binary; no npm
// packages. Prints every assertion plus the two timings, and exits 1 if one failed.

import { runBrowserRepro } from "./lib/browser-repro.mjs";

// A page whose only job is to load the harness from the repo root, so the module graph under
// packages/ resolves exactly as it does in a build.
const INDEX_HTML =
  '<!doctype html>\n<meta charset="utf-8">\n<title>mirror lane over real OPFS</title>\n' +
  '<script type="module" src="/scripts/lib/lane-browser-harness.mjs"></script>\n';

// The direct-path baseline, served as a module: createSyncAccessHandle exists only in a
// worker, so the page cannot measure it (and that is exactly why the mirror lives in one).
const BASELINE_WORKER =
  'self.onmessage = async (event) => {\n' +
  '  const { n, size, dir } = event.data;\n' +
  '  try {\n' +
  '    const origin = await navigator.storage.getDirectory();\n' +
  '    const vfs = await origin.getDirectoryHandle("vv-vfs", { create: true });\n' +
  '    const files = await vfs.getDirectoryHandle("files", { create: true });\n' +
  '    const base = await files.getDirectoryHandle(dir, { create: true });\n' +
  '    const body = new Uint8Array(size).fill(7);\n' +
  '    const t0 = performance.now();\n' +
  '    for (let i = 0; i < n; i++) {\n' +
  '      const fh = await base.getFileHandle(i + ".bin", { create: true });\n' +
  '      const ah = await fh.createSyncAccessHandle();\n' +
  '      try { ah.truncate(0); ah.write(body, { at: 0 }); ah.flush(); } finally { ah.close(); }\n' +
  '    }\n' +
  '    self.postMessage({ ok: true, ms: performance.now() - t0 });\n' +
  '  } catch (err) {\n' +
  '    self.postMessage({ ok: false, error: String((err && err.stack) || err) });\n' +
  '  }\n' +
  '};\n';

await runBrowserRepro({
  pagePath: "/lane-repro.html",
  title: "the lane holds on real OPFS in Chrome",
  serveOnly: process.argv.includes("--serve-only"),
  routes: {
    "/lane-repro.html": { body: INDEX_HTML, type: "text/html; charset=utf-8" },
    "/lane-baseline-worker.mjs": { body: BASELINE_WORKER, type: "text/javascript; charset=utf-8" },
  },
  onResult(result) {
    if (typeof result.directMs === "number" && typeof result.laneMs === "number") {
      console.log("");
      console.log("direct path: " + result.directMs.toFixed(0) + " ms for 200 x 3 KiB");
      console.log("lane:        " + result.laneMs.toFixed(0) + " ms for 200 x 3 KiB");
    }
  },
});
