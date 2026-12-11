// Hand-run browser repro for the SCOPED boot restore: a project the tab never opens stays
// on real OPFS, and the syscalls that touch it are answered from the index until one needs
// the bytes.
//
// WHY THIS EXISTS NEXT TO THE SPIKE. spike-opfs-scoped-restore.mjs is the gate: it owns the
// five data-loss cases (a write during the replay, a rename carrying its subtree, rmdir's
// emptiness, a bare readdir, a lazy +x) and runs in every CI tier, against the real crate
// over an in-memory OPFS. What only a browser can add is the substrate: real
// createSyncAccessHandle, the index's staged replace, real Web Locks, and a hydrate that
// shares a real OPFS with other work. scripts/lib/scoped-browser-worker.mjs is the half that
// can do it (a worker, because createSyncAccessHandle does not exist on a page's thread);
// this file only names the page.
//
// Usage:
//   VV_CHROME=/path/to/chrome node scripts/repro-opfs-scoped-browser.mjs
//
// Needs Node >= 22 and a Chrome/Chromium binary; no npm packages. Exits 1 if a check failed.

import { runBrowserRepro } from "./lib/browser-repro.mjs";

await runBrowserRepro({
  pagePath: "/scripts/lib/scoped-browser-page.html",
  title: "the scoped restore holds on real OPFS in Chrome",
  serveOnly: process.argv.includes("--serve-only"),
});
