// Hand-run browser repro for the OPFS mirror lane: the real lane, client and worker over
// a REAL OPFS in a real Chrome, with the real Web Locks API.
//
// WHY THIS EXISTS. Every headless tier — including spike-opfs-mirror-lane.mjs, which is the
// gate — drives the lane against scripts/lib/fake-opfs.mjs, an in-memory stand-in. That gate
// owns the ordering/durability invariants; three things only a browser can show: that the
// journal handle and the vv-vfs-journal Web Lock hold with a second lane on the same origin,
// that replay rebuilds real OPFS bodies after a killed worker, and how the lane performs
// against the direct per-file path on your machine. scripts/lib/lane-browser-harness.mjs is
// the page half; this file serves it, launches Chrome and drives it over CDP.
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

import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "vv-lane-page-"));
const SERVE_ONLY = process.argv.includes("--serve-only");

if (Number(process.versions.node.split(".")[0]) < 22) {
  console.error("needs Node >= 22 for the global WebSocket (CDP); this is " + process.version);
  process.exit(2);
}

function findChrome() {
  if (process.env.VV_CHROME) return process.env.VV_CHROME;
  const candidates = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ];
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

// A page whose only job is to load the harness from the repo root, so the module graph under
// packages/ resolves exactly as it does in a build.
const INDEX_HTML =
  '<!doctype html>\n<meta charset="utf-8">\n<title>mirror lane over real OPFS</title>\n' +
  '<script type="module" src="/scripts/lib/lane-browser-harness.mjs"></script>\n';
const PAGE_PATH = "/lane-repro.html";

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
const BASELINE_PATH = "/lane-baseline-worker.mjs";

let chrome = null;
let server = null;
let ws = null;
const finish = (code) => {
  try {
    if (ws) ws.close();
  } catch {
    /* already gone */
  }
  if (chrome) chrome.kill("SIGKILL");
  if (server) server.close();
  fs.rmSync(PAGE_DIR, { recursive: true, force: true });
  process.exit(code);
};
process.on("SIGINT", () => finish(130));

server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === PAGE_PATH) {
    res.writeHead(200, { "content-type": TYPES[".html"] });
    return res.end(INDEX_HTML);
  }
  if (url.pathname === BASELINE_PATH) {
    res.writeHead(200, { "content-type": TYPES[".mjs"] });
    return res.end(BASELINE_WORKER);
  }
  let file = path.join(ROOT, decodeURIComponent(url.pathname));
  if (!file.startsWith(ROOT)) return res.writeHead(403).end();
  fs.stat(file, (err, st) => {
    if (err) return res.writeHead(404).end("not found");
    if (st.isDirectory()) file = path.join(file, "index.html");
    fs.readFile(file, (readErr, data) => {
      if (readErr) return res.writeHead(404).end("not found");
      res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
      res.end(data);
    });
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const pageUrl = "http://localhost:" + server.address().port + PAGE_PATH;
console.log("serving " + ROOT + " at " + pageUrl);

if (SERVE_ONLY) {
  console.log("--serve-only: open that URL yourself, Ctrl-C to stop");
  await new Promise(() => {});
}

const bin = findChrome();
if (!bin) {
  console.error("no Chrome found: set VV_CHROME to a Chrome/Chromium binary");
  finish(2);
}
console.log("chrome: " + bin);
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "vv-lane-chrome-"));
const flags = [
  "--disable-gpu",
  "--no-sandbox",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-dev-shm-usage",
  "--user-data-dir=" + profile,
  "--remote-debugging-port=0",
];
// The Playwright headless shell IS headless; a full Chrome needs the flag.
if (!/headless_shell/.test(bin)) flags.unshift("--headless=new");
chrome = spawn(bin, flags.concat("about:blank"), { stdio: ["ignore", "pipe", "pipe"] });

const wsUrl = await new Promise((resolve, reject) => {
  let buf = "";
  const timer = setTimeout(() => reject(new Error("no DevTools endpoint from chrome: " + buf.slice(-500))), 30000);
  chrome.stderr.on("data", (chunk) => {
    buf += chunk.toString();
    const found = buf.match(/DevTools listening on (ws:[/][/][^\s]+)/);
    if (found) {
      clearTimeout(timer);
      resolve(found[1]);
    }
  });
  chrome.on("exit", (code) => {
    clearTimeout(timer);
    reject(new Error("chrome exited " + code + ": " + buf.slice(-500)));
  });
});

ws = new WebSocket(wsUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = () => reject(new Error("cannot connect to the DevTools websocket"));
});
let seq = 0;
const pending = new Map();
const events = [];
ws.onmessage = (msg) => {
  const d = JSON.parse(msg.data);
  if (d.id && pending.has(d.id)) {
    pending.get(d.id)(d);
    pending.delete(d.id);
    return;
  }
  events.push(d);
};
const send = (method, params, sessionId) =>
  new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id: id, method: method, params: params || {}, sessionId: sessionId }));
  });

const target = await send("Target.createTarget", { url: pageUrl });
const attached = await send("Target.attachToTarget", { targetId: target.result.targetId, flatten: true });
const session = attached.result.sessionId;
await send("Runtime.enable", {}, session);
await send("Log.enable", {}, session);

const deadline = Date.now() + 180000;
let result = null;
while (Date.now() < deadline) {
  const evaluated = await send(
    "Runtime.evaluate",
    { expression: "window.__result ? JSON.stringify(window.__result) : null", returnByValue: true },
    session,
  );
  const value = evaluated.result && evaluated.result.result && evaluated.result.result.value;
  if (value) {
    result = JSON.parse(value);
    break;
  }
  const thrown = events.find((e) => e.method === "Runtime.exceptionThrown");
  if (thrown) {
    console.error("page exception: " + JSON.stringify(thrown.params.exceptionDetails && thrown.params.exceptionDetails.text));
    console.error(JSON.stringify(thrown.params.exceptionDetails, null, 1).slice(0, 2000));
    break;
  }
  await new Promise((r) => setTimeout(r, 750));
}

if (!result) {
  console.error("the page never reported a result");
  finish(2);
}
for (const line of result.logs) console.log(line);
if (typeof result.directMs === "number" && typeof result.laneMs === "number") {
  console.log("");
  console.log("direct path: " + result.directMs.toFixed(0) + " ms for 200 x 3 KiB");
  console.log("lane:        " + result.laneMs.toFixed(0) + " ms for 200 x 3 KiB");
}
console.log("");
console.log("RESULT: " + (result.failed ? "FAIL (" + result.failed + " check(s))" : "PASS - the lane holds on real OPFS in Chrome"));
finish(result.failed ? 1 : 0);
