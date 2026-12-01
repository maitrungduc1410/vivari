// Spike (OFFLINE, no kernel, no Wasm): a frame INSIDE a preview can use the ws/SSE
// tunnel.
//
// WHY THIS EXISTS. A preview's WebSocket shim posts its connection frames to
// `window.parent`, and the kernel's frames come back only to the preview the
// embedder attached (`attachPreview`) or, through the Service Worker, to top-level
// preview tabs. A frame the APP opens inside its own preview, such as Nuxt
// DevTools' panel, therefore posted to the app's window, which does not talk to the
// kernel, and nothing ever came back: the panel's RPC socket never opened and it sat
// on "Loading..." forever. Each preview's shim now relays a child's outbound frame
// up to its own host and routes what comes back for that connId to the window that
// opened it. DevTools keeps its panel in a shadow root, so the route is remembered
// per connection: `window.frames` does not list a frame in a shadow root.
//
// HOW IT IS GATED. The real WS_SHIM text from sw.js runs in three fake windows, a
// kernel host, an app preview it frames, and a panel the app frames, wired with
// postMessage that records `source` and `origin` the way a browser does. The app
// window has no `frames` entry for the panel, as with a shadow-root iframe. A fourth,
// cross-origin child stands in for a third-party widget the app embeds, which must
// not get the tunnel: the bridge only trusts preview origins, and a relayed frame
// arrives with the preview's.
//
//   run:  node scripts/spike-sw-nested-tunnel.mjs

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SW = fs.readFileSync(path.join(ROOT, "packages/studio/public/sw.js"), "utf8");
// The shim is a template literal in sw.js; evaluate the literal itself so its
// escapes come out exactly as the SW injects them.
const literal = SW.match(/const WS_SHIM = (`[\s\S]*?`);\n/);
if (!literal) throw new Error("WS_SHIM not found in sw.js");
const WS_SHIM = vm.runInNewContext(literal[1]);
const sseLiteral = SW.match(/const SSE_SHIM = (`[\s\S]*?`);\n/);
if (!sseLiteral) throw new Error("SSE_SHIM not found in sw.js");
const SSE_SHIM = vm.runInNewContext(sseLiteral[1]);

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};

// A window: its own global, listeners, and a postMessage that delivers to it on a
// later task with the sender as `source`.
const queue = [];
const flush = async () => {
  while (queue.length) queue.shift()();
  await new Promise((r) => setTimeout(r, 0));
  while (queue.length) queue.shift()();
};
function makeWindow(name, pathname, base = "http://localhost:5173") {
  const listeners = [];
  const g = {
    name,
    location: new URL(`${base}${pathname}`),
    addEventListener: (type, fn) => type === "message" && listeners.push(fn),
    navigator: {},
    URL, Blob, ArrayBuffer, Uint8Array, btoa, console,
    frames: [],
    received: [],
    __vvNet: { emit() {}, register() {}, unregister() {}, now: () => 0, wall: () => 0 },
  };
  g.window = g;
  g.parent = g;
  g.deliver = (data, source, origin = "") => queue.push(() => {
    g.received.push(data);
    for (const fn of listeners) fn({ data, source, origin });
  });
  // As `event.source` seen from another window. Who posted is not recorded here:
  // only the parent links below need it.
  g.postMessage = (data) => g.deliver(data, null);
  vm.createContext(g);
  return g;
}
// What `parent.postMessage` looks like from inside `child`: a proxy whose
// postMessage stamps the child as the source.
const link = (child, parent) => {
  child.parent = { postMessage: (data) => parent.deliver(data, child, child.location.origin) };
};

const host = makeWindow("host", "/");
const app = makeWindow("app", "/preview/3000/");
const panel = makeWindow("panel", "/preview/3000/__nuxt_devtools__/client/");
link(app, host);
link(panel, app);
vm.runInContext(WS_SHIM, app);
vm.runInContext(WS_SHIM, panel);
// The host answers through the app window, as attachPreview does.
const answer = (data) => app.deliver({ ...data, dir: "in" }, host, host.location.origin);

console.log("== a socket the panel opens reaches the host ==");
const events = [];
vm.runInContext(
  `var s = new WebSocket('ws://localhost:9777/__ws');
   s.onopen = function(){ events.push('open'); };
   s.onmessage = function(e){ events.push('msg:' + e.data); };
   s.onclose = function(e){ events.push('close:' + e.code); };`,
  Object.assign(panel, { events }),
);
await flush();
const open = host.received.find((d) => d.type === "vv-ws" && d.dir === "out" && d.sub === "open");
ok(!!open, "the panel's open frame is relayed up to the host");
ok(open && open.port === 9777, `…for the port the panel dialled (${open && open.port})`);

console.log("\n== what the host sends back reaches the panel ==");
answer({ type: "vv-ws", sub: "open", connId: open && open.connId });
answer({ type: "vv-ws", sub: "msg", connId: open && open.connId, data: "hello" });
await flush();
ok(events.includes("open"), "the panel's socket opens");
ok(events.includes("msg:hello"), "…and receives a message");

console.log("\n== the panel's sends go up, and a close ends the route ==");
vm.runInContext(`try { s.send('ping') } catch (e) { events.push('send-failed') }`, panel);
await flush();
ok(host.received.some((d) => d.type === "vv-ws" && d.dir === "out" && d.sub === "send" && d.data === "ping"), "a send reaches the host");
answer({ type: "vv-ws", sub: "close", connId: open && open.connId, code: 1000 });
await flush();
ok(events.includes("close:1000"), "the close reaches the panel");
const before = panel.received.length;
answer({ type: "vv-ws", sub: "msg", connId: open && open.connId, data: "late" });
await flush();
ok(panel.received.length === before, "a frame after the close is not forwarded");

console.log("\n== the app's own socket is untouched ==");
const appEvents = [];
vm.runInContext(
  `var a = new WebSocket('ws://localhost:3000/_nuxt/');
   a.onopen = function(){ appEvents.push('open'); };`,
  Object.assign(app, { appEvents }),
);
await flush();
const appOpen = host.received.filter((d) => d.dir === "out" && d.sub === "open").pop();
const panelBefore = panel.received.length;
answer({ type: "vv-ws", sub: "open", connId: appOpen.connId });
await flush();
ok(appEvents.includes("open"), "the app's socket opens");
ok(panel.received.length === panelBefore, "…and its frames are not sent to the panel");
ok(host.received.filter((d) => d.dir === "out" && d.sub === "open").length === 2, "each open reaches the host once");

console.log("\n== a cross-origin child does not get the tunnel ==");
const widget = makeWindow("widget", "/embed/", "https://widget.example");
link(widget, app);
vm.runInContext(WS_SHIM, widget);
const opensBefore = host.received.filter((d) => d.dir === "out" && d.sub === "open").length;
vm.runInContext(`new WebSocket('ws://localhost:3000/_nuxt/')`, widget);
await flush();
ok(host.received.filter((d) => d.dir === "out" && d.sub === "open").length === opensBefore, "its open frame is not relayed to the host");

console.log("\n== mode C: the port comes from the hostname, with or without a tag ==");
// A wildcard preview is served at `/` on `<token>--<port>[-<tag>].<domain>`, so the
// shims have no /preview/<port>/ to read and must take the port from the host. They
// used to require the `-vv` tag, so an untagged deploy (vivari.run) sent every HMR
// socket to port 0 while HTTP, routed by the SW's own optional-tag rule, worked.
for (const host of ["0p4e27--3000.vivari.run", "0p4e27--3000-vv.example.com", "0p4e27--3000-dev.example.com"]) {
  const base = `https://${host}`;
  const shimHost = makeWindow("host", "/");
  const page = makeWindow("page", "/", base);
  link(page, shimHost);
  vm.runInContext(WS_SHIM, page);
  vm.runInContext(SSE_SHIM, page);
  // What Vite's client builds on a default-port https origin: an empty port.
  vm.runInContext(`new WebSocket('wss://${host}:/_nuxt/'); new EventSource('/events');`, page);
  await flush();
  const ws = shimHost.received.find((d) => d.type === "vv-ws" && d.sub === "open");
  const sse = shimHost.received.find((d) => d.type === "vv-sse" && d.sub === "open");
  ok(ws && ws.port === 3000 && ws.path === "/_nuxt/", `${host}: HMR socket goes to :3000 /_nuxt/ (${ws && ws.port} ${ws && ws.path})`);
  ok(sse && sse.port === 3000, `${host}: EventSource goes to :3000 (${sse && sse.port})`);
}

console.log("\nRESULT: " + (failed ? `FAIL (${failed})` : "PASS — a frame inside a preview has a working tunnel"));
process.exit(failed ? 1 : 0);
