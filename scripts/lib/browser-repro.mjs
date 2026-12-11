// The plumbing every hand-run browser repro shares: serve the repo root over http,
// launch a Chrome/Chromium, attach over CDP, wait for the page to publish window.__result,
// print it and exit with the right code.
//
// These repros are hand-run on purpose (they need a browser binary, so no CI tier can run
// them -- same call as repro-starlight-browser.mjs), which is exactly why they should be
// cheap to write: a page, its assertions, and nothing else. That was the situation with
// exactly one of them; the scoped-restore page made it two, and the second copy of a
// launch/CDP/wait sequence is where they would start to drift.
//
// The page must set window.__result = { logs: string[], failed: number, title?: string }.
// Everything is served same-origin and cross-origin isolated: a repro that boots the
// runtime needs SharedArrayBuffer, and the COOP/COEP headers below are what a real embedder
// serves anyway.
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
};

export function findChrome() {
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

/**
 * @param {{
 *   pagePath: string,
 *   title: string,
 *   routes?: Record<string, { body: string, type: string }>,
 *   serveOnly?: boolean,
 *   waitMs?: number,
 *   onResult?: (result: unknown) => void,
 * }} options
 */
export async function runBrowserRepro({ pagePath, title, routes = {}, serveOnly = false, waitMs = 180000, onResult }) {
  if (Number(process.versions.node.split(".")[0]) < 22) {
    console.error("needs Node >= 22 for the global WebSocket (CDP); this is " + process.version);
    process.exit(2);
  }
  let chrome = null;
  let server = null;
  let ws = null;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "vv-repro-chrome-"));
  const finish = (code) => {
    try {
      if (ws) ws.close();
    } catch {
      /* already gone */
    }
    if (chrome) chrome.kill("SIGKILL");
    if (server) server.close();
    fs.rmSync(profile, { recursive: true, force: true });
    process.exit(code);
  };
  process.on("SIGINT", () => finish(130));

  server = http.createServer((req, res) => {
    // A repro that boots the runtime needs cross-origin isolation for its SAB.
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    const url = new URL(req.url, "http://localhost");
    const route = routes[url.pathname];
    if (route) {
      res.writeHead(200, { "content-type": route.type });
      return res.end(route.body);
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
  const pageUrl = "http://localhost:" + server.address().port + pagePath;
  console.log("serving " + ROOT + " at " + pageUrl);

  if (serveOnly) {
    console.log("--serve-only: open that URL yourself, Ctrl-C to stop");
    await new Promise(() => {});
  }

  const bin = findChrome();
  if (!bin) {
    console.error("no Chrome found: set VV_CHROME to a Chrome/Chromium binary");
    finish(2);
  }
  console.log("chrome: " + bin);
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

  const deadline = Date.now() + waitMs;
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
  if (onResult) onResult(result);
  console.log("");
  console.log("RESULT: " + (result.failed ? "FAIL (" + result.failed + " check(s))" : "PASS - " + (result.title || title)));
  finish(result.failed ? 1 : 0);
}
