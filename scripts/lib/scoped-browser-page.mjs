// The page half of scripts/repro-opfs-scoped-browser.mjs: it owns nothing, it only
// starts the worker that can actually do the work (createSyncAccessHandle exists only in
// a worker) and hands its report to the driver as window.__result.
const worker = new Worker("/scripts/lib/scoped-browser-worker.mjs", { type: "module" });
worker.onmessage = (event) => {
  window.__result = event.data;
};
worker.onerror = (event) => {
  window.__result = { logs: ["FAIL  the worker never ran: " + (event.message || event)], failed: 1 };
};
