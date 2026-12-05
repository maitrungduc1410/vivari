// Spike (OFFLINE, Wasm-free): two Studio tabs on one origin each get their OWN
// previews from the shared Service Worker, even when both dev servers bind the same
// in-VM port.
//
// WHY THIS EXISTS. In mode A every tab's preview lives at /preview/<port>/ on the
// studio origin, and one SW serves them all. #23 routed a preview by the client that
// asked: a navigation by the window that started it, a subresource by its frame. But
// measured in Chrome 156, the FIRST navigation of an iframe whose parent sets `src`
// (how PreviewFrame loads every preview) carries an EMPTY clientId, so that load fell
// back to "the first kernel window", and the guess was then remembered for the frame.
// The bridge now adds its kernel token to preview URLs (`__vv_kernel`); the SW maps
// the token to the tab, records the frame, and redirects to the clean URL.
//
// A frame the APP creates at a root path (#58's redirect, no token) is attributed by
// its referrer: the preview document that created it was recorded, so its tab is known.
//
// HOW IT IS GATED. The real sw.js runs under `vm`. Two fake kernel windows answer
// every vv-http request with their own name, so each check reads which tab served it.
// The client list puts tab B FIRST, so the fallback heuristic picks B and only real
// routing can reach tab A.
//
//   run:  node scripts/spike-sw-multitab.mjs

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SW_SRC = path.join(ROOT, "packages/studio/public/sw.js");
const ORIGIN = "http://localhost:5173";

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};

// One SW instance plus the window clients it can see.
// `store` (a Map) stands in for Cache Storage, which outlives the SW: hand the same
// one to a second loadSw() to model Chrome stopping an idle SW and starting a new one.
function loadSw({ store = null } = {}) {
  const keyOf = (k) => String((k && k.url) || k);
  const emptyCache = store
    ? {
        match: async (k) => (store.has(keyOf(k)) ? new Response(store.get(keyOf(k))) : undefined),
        put: async (k, res) => void store.set(keyOf(k), await res.text()),
        keys: async () => [],
        delete: async (k) => store.delete(keyOf(k)),
      }
    : { match: async () => undefined, put: async () => {}, keys: async () => [], delete: async () => true };
  const listeners = {};
  const clients = [];
  const ctx = {
    console: { log() {}, warn() {}, error() {}, debug() {}, info() {} },
    URL, Response, Request, Headers, MessageChannel, TextEncoder, TextDecoder,
    setTimeout, clearTimeout, atob, btoa, AbortSignal,
    fetch: async () => new Response("network", { status: 200 }),
    caches: { open: async () => emptyCache, keys: async () => [], match: async () => undefined, delete: async () => true },
  };
  ctx.self = {
    location: new URL(`${ORIGIN}/sw.js`),
    addEventListener: (type, fn) => ((listeners[type] ??= []).push(fn), undefined),
    clients: {
      get: async (id) => clients.find((c) => c.id === id),
      matchAll: async () => clients.slice(),
      claim: async () => {},
    },
    registration: { scope: `${ORIGIN}/` },
    skipWaiting: () => {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(SW_SRC, "utf8"), ctx, { filename: "packages/studio/public/sw.js" });

  // A kernel window answers vv-http with its own name and the path it was handed,
  // and records anything else posted to it (ws/SSE frames).
  // `answer` replaces that reply, for a check on what the SW makes of a given response.
  const kernel = (id, answer) => {
    const c = {
      id,
      url: `${ORIGIN}/`,
      frameType: "top-level",
      got: [],
      postMessage(msg, transfer) {
        if (msg && msg.type === "vv-http") {
          transfer[0].postMessage(answer ?? { status: 200, headers: { "content-type": "text/plain" }, body: `${id}:${msg.req.url}` });
        } else c.got.push(msg);
      },
    };
    clients.push(c);
    return c;
  };
  const frame = (id, url) => clients.push({ id, url: ORIGIN + url, frameType: "nested", postMessage() {} });

  const message = async (source, data) => {
    const waits = [];
    for (const fn of listeners.message) fn({ data, source, ports: [], waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  };
  const request = async ({ url, mode = "cors", clientId = "", resultingClientId = "", referrer = "" }) => {
    let responded;
    const event = {
      request: { url: ORIGIN + url, referrer: referrer && ORIGIN + referrer, mode, method: "GET", headers: new Headers() },
      clientId,
      resultingClientId,
      respondWith: (p) => (responded = Promise.resolve(p)),
      waitUntil() {},
    };
    for (const fn of listeners.fetch) fn(event);
    const res = await responded;
    if (!res) return { status: 0, body: "", location: null };
    return { status: res.status, body: await res.text(), location: res.headers.get("location"), coep: res.headers.get("cross-origin-embedder-policy"), corp: res.headers.get("cross-origin-resource-policy"), xfo: res.headers.get("x-frame-options"), csp: res.headers.get("content-security-policy") };
  };
  const peek = (expr) => vm.runInContext(expr, ctx);
  return { ctx, clients, kernel, frame, message, request, peek };
}

// Which kernel answered: the body starts with its name.
const servedBy = (r) => r.body.split(":")[0];

console.log("== the bridge and the SW agree on the parameter name ==");
{
  const bridgeSrc = fs.readFileSync(path.join(ROOT, "packages/core/src/bridge.ts"), "utf8");
  const inBridge = (bridgeSrc.match(/const PREVIEW_KERNEL_PARAM = "([^"]+)"/) || [])[1];
  const inSw = loadSw().peek("KERNEL_PARAM");
  ok(inBridge && inBridge === inSw, `bridge.ts and sw.js both use ${JSON.stringify(inSw)} (bridge: ${JSON.stringify(inBridge)})`);
}

console.log("\n== a tab's first preview load reaches that tab, not the first kernel window ==");
{
  const sw = loadSw();
  const b = sw.kernel("tab-B"); // listed first: what the heuristic would pick
  const a = sw.kernel("tab-A");
  await sw.message(a, { type: "vv-kernel-host", token: "aaaaaa" });
  await sw.message(b, { type: "vv-kernel-host", token: "bbbbbb" });

  // The iframe's first navigation: parent-set src, so clientId is empty (Chrome 156).
  const first = await sw.request({ url: "/preview/5173/?__vv_kernel=aaaaaa", mode: "navigate", resultingClientId: "frame-A" });
  ok(first.status === 302, `the tokened navigation is redirected (${first.status})`);
  ok(first.location === `${ORIGIN}/preview/5173/`, `…to the URL without the token (${first.location})`);
  // WebKit blocks a redirect into a frame of a COEP: require-corp page unless the 302
  // itself carries COEP, and Response.redirect() carries no headers at all.
  ok(first.coep === "require-corp" && first.corp === "same-origin", `…and carries COEP/CORP, or WebKit blocks it (coep=${first.coep}, corp=${first.corp})`);

  // The redirected navigation keeps the same resultingClientId.
  const doc = await sw.request({ url: "/preview/5173/", mode: "navigate", resultingClientId: "frame-A" });
  ok(servedBy(doc) === "tab-A", `the document comes from tab A (${servedBy(doc)})`);
  sw.frame("frame-A", "/preview/5173/");
  const sub = await sw.request({ url: "/preview/5173/src/main.tsx", clientId: "frame-A" });
  ok(servedBy(sub) === "tab-A", `…and so does its subresource (${servedBy(sub)})`);
  // A reload from inside the frame names the old document.
  const reload = await sw.request({ url: "/preview/5173/", mode: "navigate", clientId: "frame-A", resultingClientId: "frame-A2" });
  ok(servedBy(reload) === "tab-A", `…and a reload from inside the frame (${servedBy(reload)})`);

  const firstB = await sw.request({ url: "/preview/5173/?__vv_kernel=bbbbbb", mode: "navigate", resultingClientId: "frame-B" });
  const docB = await sw.request({ url: (firstB.location ?? ORIGIN + "/preview/5173/").slice(ORIGIN.length), mode: "navigate", resultingClientId: "frame-B" });
  ok(servedBy(docB) === "tab-B", `tab B's preview on the same port comes from tab B (${servedBy(docB)})`);

  // Control: without the token the first load is a guess, and it guesses tab B. This
  // is what #23 did for every first load, and why the token exists.
  const guess = await sw.request({ url: "/preview/5173/", mode: "navigate", resultingClientId: "frame-X" });
  ok(servedBy(guess) === "tab-B", `control: an untokened first load falls back to the first kernel window (${servedBy(guess)})`);
}

console.log("\n== the token never reaches the app ==");
{
  const sw = loadSw();
  const a = sw.kernel("tab-A");
  await sw.message(a, { type: "vv-kernel-host", token: "aaaaaa" });
  const r = await sw.request({ url: "/preview/5173/page?q=1&__vv_kernel=aaaaaa&t=2", mode: "navigate", resultingClientId: "f1" });
  ok(r.location === `${ORIGIN}/preview/5173/page?q=1&t=2`, `other query params survive the redirect (${r.location})`);
  // A non-navigation carrying the token (e.g. a fetch of a preview URL from the studio)
  // is served directly, routed by the token, with the token stripped.
  const f = await sw.request({ url: "/preview/5173/api?x=1&__vv_kernel=aaaaaa", clientId: "devtools" });
  ok(f.body === "tab-A:/api?x=1", `a tokened fetch reaches tab A without the token (${f.body})`);
  // An unknown token (the SW was revived and lost the map) still redirects to the
  // clean URL, which then takes the fallback.
  const lost = await sw.request({ url: "/preview/5173/?__vv_kernel=zzzzzz", mode: "navigate", resultingClientId: "f2" });
  ok(lost.status === 302 && lost.location === `${ORIGIN}/preview/5173/`, `an unknown token still redirects to the clean URL (${lost.status} ${lost.location})`);
}

console.log("\n== an app's error page can still be framed ==");
{
  // What Nitro's error handler, and so Nuxt's, answers a page that throws: a 500 that
  // forbids framing. The preview IS a frame, so the browser showed "refused to connect"
  // there, while the same URL in its own tab showed the error.
  const sw = loadSw();
  sw.kernel("tab-A", { status: 500, headers: { "content-type": "text/html", "x-frame-options": "DENY" }, body: "<h1>500</h1>" });
  const r = await sw.request({ url: "/preview/3000/", mode: "navigate", resultingClientId: "frame-A" });
  ok(r.status === 500 && r.body.includes("<h1>500</h1>"), `the error page reaches the frame as the app sent it (${r.status})`);
  ok(r.xfo === null, `without its X-Frame-Options (${r.xfo})`);
  ok(r.coep === "require-corp" && r.corp === "same-origin", `and with the preview's COEP/CORP (coep=${r.coep}, corp=${r.corp})`);

  // CSP's frame-ancestors forbids framing too; the rest of the policy must survive.
  const page = (csp) => {
    const s = loadSw();
    s.kernel("tab-A", { status: 200, headers: { "content-type": "text/html", "content-security-policy": csp }, body: "<h1>app</h1>" });
    return s.request({ url: "/preview/3000/", mode: "navigate", resultingClientId: "frame-A" });
  };
  const mixed = await page("default-src 'self'; frame-ancestors 'none'; script-src 'self' 'unsafe-inline'");
  ok(mixed.csp === "default-src 'self'; script-src 'self' 'unsafe-inline'", `frame-ancestors is dropped and the rest kept (${mixed.csp})`);
  const two = await page("frame-ancestors 'self', img-src 'self'; frame-ancestors 'none'");
  ok(two.csp === "img-src 'self'", `…in each of several policies, dropping one left empty (${two.csp})`);
  const only = await page("frame-ancestors 'none'");
  ok(only.csp === null, `a policy of only frame-ancestors goes entirely (${only.csp})`);
}

console.log("\n== a redirect to the app's own root stays in the preview ==");
{
  // h3's sendRedirect(event, '/todos'): followed as is, the frame left /preview/ and
  // loaded the studio itself, since a redirect keeps the referrer of the navigation
  // the studio started by setting the frame's src.
  const redirect = async (location, url = "/preview/3000/api/login", status = 302) => {
    const sw = loadSw();
    sw.kernel("tab-A", { status, headers: { location }, body: "" });
    return (await sw.request({ url, mode: "navigate", resultingClientId: "frame-A", referrer: "/" })).location;
  };
  ok((await redirect("/todos")) === "/preview/3000/todos", "a root path goes under the preview");
  ok((await redirect("/todos?tab=1#top")) === "/preview/3000/todos?tab=1#top", "with its query and hash");
  ok((await redirect("http://localhost:3000/todos")) === "/preview/3000/todos", "so does the guest's own absolute URL");
  ok((await redirect("http://127.0.0.1:3000/")) === "/preview/3000/", "on either loopback address");
  ok((await redirect("/todos", "/preview/3000/", 307)) === "/preview/3000/todos", "for any 3xx");
  ok((await redirect("/preview/3000/todos")) === "/preview/3000/todos", "one that already has the prefix (x-forwarded-prefix) is left alone");
  ok((await redirect("todos")) === "todos", "a relative one is left alone: the browser resolves it under the preview already");
  ok((await redirect("https://github.com/login/oauth/authorize?x=1")) === "https://github.com/login/oauth/authorize?x=1", "another site is left alone");
  ok((await redirect("http://localhost:5173/x")) === "http://localhost:5173/x", "so is another in-VM port");
  ok((await redirect("//example.com/x")) === "//example.com/x", "and a protocol-relative URL");
  // A studio served under a sub-path: the prefix is /studio/preview/3000, and a guest that
  // hardcoded the bare preview path must not end up with two of them.
  ok((await redirect("/todos", "/studio/preview/3000/api/login")) === "/studio/preview/3000/todos", "under a sub-path, a root path gets the whole prefix");
  ok((await redirect("/preview/3000/todos", "/studio/preview/3000/api/login")) === "/studio/preview/3000/todos", "…and the bare preview path written by hand gets it once, not twice");
  ok((await redirect("/studio/preview/3000/todos", "/studio/preview/3000/api/login")) === "/studio/preview/3000/todos", "…and one that already has it is left alone");
  ok((await redirect("/preview/30001/x")) === "/preview/3000/preview/30001/x", "another port's path is not mistaken for this one's");
}

console.log("\n== keep-prefix is decided per tab ==");
{
  const sw = loadSw();
  const b = sw.kernel("tab-B");
  const a = sw.kernel("tab-A");
  await sw.message(a, { type: "vv-kernel-host", token: "aaaaaa" });
  await sw.message(b, { type: "vv-kernel-host", token: "bbbbbb" });
  await sw.message(a, { type: "vv-keep-prefix-ports", ports: [5173] }); // tab A: a Docusaurus-style app
  await sw.message(b, { type: "vv-keep-prefix-ports", ports: [] });
  const ra = await sw.request({ url: "/preview/5173/docs/intro?__vv_kernel=aaaaaa", clientId: "x" });
  const rb = await sw.request({ url: "/preview/5173/docs/intro?__vv_kernel=bbbbbb", clientId: "x" });
  ok(ra.body === "tab-A:/preview/5173/docs/intro", `tab A keeps the prefix (${ra.body})`);
  ok(rb.body === "tab-B:/docs/intro", `tab B, same port, gets it stripped (${rb.body})`);
}

console.log("\n== ws/SSE frames from a preview go to its own tab ==");
{
  const sw = loadSw();
  const b = sw.kernel("tab-B");
  const a = sw.kernel("tab-A");
  await sw.message(a, { type: "vv-kernel-host", token: "aaaaaa" });
  await sw.message(b, { type: "vv-kernel-host", token: "bbbbbb" });
  await sw.request({ url: "/preview/5173/?__vv_kernel=aaaaaa", mode: "navigate", resultingClientId: "frame-A" });
  await sw.request({ url: "/preview/5173/", mode: "navigate", resultingClientId: "frame-A" });
  sw.frame("frame-A", "/preview/5173/");
  await sw.message({ id: "frame-A" }, { type: "vv-ws", dir: "out", sub: "open", connId: 1 });
  ok(a.got.some((m) => m.type === "vv-ws") && !b.got.some((m) => m.type === "vv-ws"), "the HMR socket frame reaches tab A only");
}

console.log("\n== a frame the app opens at a root path goes to the app's own tab ==");
{
  // Nuxt DevTools' panel: the app creates an iframe at /__nuxt_devtools__/client/. The
  // SW redirects it under the preview its referrer names (#58), with no kernel token,
  // and a new frame's navigation has an empty clientId. Tab B is listed first, so only
  // the referrer lookup can reach tab A.
  const sw = loadSw();
  sw.kernel("tab-B");
  const a = sw.kernel("tab-A");
  await sw.message(a, { type: "vv-kernel-host", token: "aaaaaa" });
  await sw.message(sw.clients[0], { type: "vv-kernel-host", token: "bbbbbb" });
  await sw.request({ url: "/preview/3000/?__vv_kernel=aaaaaa", mode: "navigate", resultingClientId: "frame-A" });
  await sw.request({ url: "/preview/3000/?__vv_kernel=bbbbbb", mode: "navigate", resultingClientId: "frame-B" });
  sw.frame("frame-A", "/preview/3000/about");
  sw.frame("frame-B", "/preview/3000/");

  const hop = await sw.request({ url: "/__nuxt_devtools__/client/", mode: "navigate", resultingClientId: "panel-A", referrer: "/preview/3000/about" });
  ok(hop.status === 307 && hop.location === "/preview/3000/__nuxt_devtools__/client/", `the panel is redirected under the preview (${hop.status} ${hop.location})`);
  const doc = await sw.request({ url: "/preview/3000/__nuxt_devtools__/client/", mode: "navigate", resultingClientId: "panel-A" });
  ok(servedBy(doc) === "tab-A", `…and served by the tab whose preview opened it (${servedBy(doc)})`);
  sw.frame("panel-A", "/preview/3000/__nuxt_devtools__/client/");
  const sub = await sw.request({ url: "/preview/3000/__nuxt_devtools__/client/app.js", clientId: "panel-A" });
  ok(servedBy(sub) === "tab-A", `…as are its subresources (${servedBy(sub)})`);

  // A link clicked inside the preview names the preview frame as its client.
  await sw.request({ url: "/login", mode: "navigate", clientId: "frame-A", resultingClientId: "frame-A2", referrer: "/preview/3000/about" });
  const login = await sw.request({ url: "/preview/3000/login", mode: "navigate", clientId: "frame-A", resultingClientId: "frame-A2" });
  ok(servedBy(login) === "tab-A", `a root-path link clicked in tab A's preview stays in tab A (${servedBy(login)})`);
}
{
  // The limit: two tabs showing the SAME preview URL. Nothing tells the two documents
  // apart, so nothing is recorded and the old fallback decides, as before.
  const sw = loadSw();
  sw.kernel("tab-B");
  const a = sw.kernel("tab-A");
  await sw.message(a, { type: "vv-kernel-host", token: "aaaaaa" });
  await sw.message(sw.clients[0], { type: "vv-kernel-host", token: "bbbbbb" });
  await sw.request({ url: "/preview/3000/?__vv_kernel=aaaaaa", mode: "navigate", resultingClientId: "frame-A" });
  await sw.request({ url: "/preview/3000/?__vv_kernel=bbbbbb", mode: "navigate", resultingClientId: "frame-B" });
  sw.frame("frame-A", "/preview/3000/");
  sw.frame("frame-B", "/preview/3000/");
  await sw.request({ url: "/__nuxt_devtools__/client/", mode: "navigate", resultingClientId: "panel-X", referrer: "/preview/3000/" });
  ok(sw.peek("frameKernel.has('panel-X')") === false, "with the same preview URL in both tabs, no guess is recorded");
}

console.log("\n== a window that hosts no kernel does not serve its own requests ==");
{
  // A preview popped out into its own tab, whose app's router (base `/`) rewrote the
  // tab's URL to the bare path: its client URL is outside /preview/, so it passes for a
  // kernel window. A navigation it starts back into the preview names it as clientId,
  // and was posted to it ("Preview timed out" in a browser, where it answers nothing).
  // Here it answers with its name, so the check reads who was asked.
  const sw = loadSw();
  sw.kernel("popped"); // never announces vv-kernel-host
  const a = sw.kernel("tab-A");
  await sw.message(a, { type: "vv-kernel-host", token: "aaaaaa" });
  const back = await sw.request({ url: "/preview/3000/about", mode: "navigate", clientId: "popped", resultingClientId: "popped-2" });
  ok(servedBy(back) === "tab-A", `the popped-out tab's navigation is served by the kernel's tab (${servedBy(back)})`);
  // The kernel's own tab still serves the requests it starts.
  const own = await sw.request({ url: "/preview/3000/", clientId: "tab-A" });
  ok(servedBy(own) === "tab-A", `the kernel's tab still serves its own requests (${servedBy(own)})`);
}

console.log("\n== ...and still after the Service Worker was stopped and started again ==");
{
  // Chrome stops an idle SW after about 30 s, and the bridge re-announces only at boot,
  // on controllerchange and before a preview loads. A popped-out tab reloaded after a
  // pause meets a new SW that heard no announcement, and with the kernel hosts kept
  // only in memory it fell back to the top-level heuristic, which picked the tab itself.
  const store = new Map();
  const before = loadSw({ store });
  before.kernel("popped");
  const a = before.kernel("tab-A");
  await before.message(a, { type: "vv-kernel-host", token: "aaaaaa" });
  const after = loadSw({ store }); // the same windows, a new SW that heard nothing
  after.kernel("popped");
  after.kernel("tab-A");
  const back = await after.request({ url: "/preview/3000/about", mode: "navigate", clientId: "popped", resultingClientId: "popped-3" });
  ok(servedBy(back) === "tab-A", `the popped-out tab's navigation is served by the kernel's tab after a restart (${servedBy(back)})`);
  // The revived SW must not keep routing to a tab that has closed since.
  const gone = loadSw({ store });
  gone.kernel("popped");
  gone.kernel("tab-B");
  const nav = await gone.request({ url: "/preview/3000/", mode: "navigate", clientId: "tab-B" });
  ok(servedBy(nav) === "tab-B", `a host remembered from a closed tab is dropped, and the live one serves (${servedBy(nav)})`);
  ok(!JSON.parse(store.get("https://vv.config/kernel-hosts") || "[]").includes("tab-A"), "…and the closed tab is pruned from what is remembered");
}

console.log("\n== routing maps forget clients that are gone ==");
{
  const sw = loadSw();
  const a = sw.kernel("tab-A");
  await sw.message(a, { type: "vv-kernel-host", token: "aaaaaa" });
  await sw.message(a, { type: "vv-keep-prefix-ports", ports: [] });
  await sw.request({ url: "/preview/5173/?__vv_kernel=aaaaaa", mode: "navigate", resultingClientId: "frame-A" });
  await sw.request({ url: "/preview/5173/", mode: "navigate", resultingClientId: "frame-A" });
  const t0 = Date.now();
  ok(typeof sw.ctx.pruneRouting === "function", "the SW has a pruning pass");
  if (typeof sw.ctx.pruneRouting !== "function") sw.ctx.pruneRouting = () => {};
  // Just recorded and not a client yet (a navigation records before the document
  // exists): a prune right now must keep it.
  sw.peek("lastPrune = 0");
  sw.ctx.pruneRouting([{ id: "tab-A" }], t0);
  ok(sw.peek("frameKernel.has('frame-A')"), "a frame still inside its grace period is kept");
  // Tab A and its frame are closed; a minute later everything about them goes.
  sw.peek("lastPrune = 0");
  sw.ctx.pruneRouting([], t0 + 61000);
  ok(sw.peek("frameKernel.size") === 0 && sw.peek("frameSeenAt.size") === 0, "frames of a closed tab are dropped");
  ok(sw.peek("kernelByToken.size") === 0, "…and its token");
  ok(sw.peek("keepPrefixByClient.size") === 0 && sw.peek("kernelHostIds.size") === 0, "…and its keep-prefix set and kernel-host entry");
}

console.log("\nRESULT: " + (failed ? `FAIL (${failed})` : "PASS: each tab's previews are served by that tab"));
process.exit(failed ? 1 : 0);
