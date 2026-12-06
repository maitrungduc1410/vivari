// Spike (OFFLINE): who answers a `*.localhost` name (GitHub #80).
//
// By default the VM claims `*.localhost` as its own loopback, so a host dev server
// on https://<name>.localhost (the usual way to serve a cross-origin isolated page
// over HTTPS without DNS) was unreachable from inside, and the error ("…has no
// TLS") pointed at the embedder's certificates. BootOptions.localhostSubdomains =
// "host" sends those names to the host; plain `localhost` and the loopback
// literals stay the VM's either way.
//
// Two tiers. The predicate itself (node/bindings/net.js), which fetch, http,
// https, tls.connect and net.connect all share, over a table of names in both
// modes. Then a real kernel: a server on the HOST and one inside the VM on the
// same port number, so every answer says who served it, read by guest fetch() and
// http.get() in each mode.
//
// Not covered here (browser only): the init message carrying the option to the
// kernel worker, and the browser's own fetch resolving <name>.localhost.
//
//   run:  node scripts/spike-localhost-subdomains.mjs

import http from "node:http";
import { createNetBindings } from "../packages/runtime/node/bindings/net.js";
import { bootSpikeKernel } from "./lib/spike-harness.mjs";

let failed = 0;
const ok = (cond, msg, got) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg + (!cond && got !== undefined ? `  (${JSON.stringify(got)})` : ""));
  if (!cond) failed++;
};

console.log("== the predicate ==");
const fakeProcess = { nextTick: (fn, ...a) => queueMicrotask(() => fn(...a)) };
const vm = createNetBindings({ process: fakeProcess }).tcp_wrap;
const host = createNetBindings({ process: fakeProcess, localhostSubdomains: "host" }).tcp_wrap;
const table = [
  // name, local by default, local under "host"
  ["localhost", true, true],
  ["LOCALHOST.", true, true],
  ["app.localhost", true, false],
  ["vivari-spike.localhost", true, false],
  ["a.b.localhost.", true, false],
  ["127.0.0.1", true, true],
  ["127.8.9.1", true, true],
  ["::1", true, true],
  ["vivari", true, true],
  ["example.com", false, false],
  ["localhost.example.com", false, false],
  ["notlocalhost", false, false],
];
for (const [name, inVm, inHost] of table) {
  ok(vm.isLocalDestination(name) === inVm, `default: ${name} is ${inVm ? "the VM's" : "outside"}`);
  ok(host.isLocalDestination(name) === inHost, `"host": ${name} is ${inHost ? "the VM's" : "outside"}`);
}
ok(vm.localDestinationRule("app.localhost") === "*.localhost", "the rule that matched is named");
ok(/matches \*\.localhost/.test(vm.explainLocalDestination("app.localhost")), "the explanation names it");
ok(/localhostSubdomains: "host"/.test(vm.explainLocalDestination.hint("app.localhost")), "and says how to send it to the host");
ok(vm.explainLocalDestination.hint("localhost") === "", "no such hint for plain localhost, which no option moves");

console.log("== in a kernel ==");
// The host server binds a real port; the in-VM server takes the same number on
// the virtual network, which does not touch the host's.
const hostServer = http.createServer((_q, r) => r.end("host"));
await new Promise((res) => hostServer.listen(0, "127.0.0.1", res));
const port = hostServer.address().port;

const h = await bootSpikeKernel();
const k = h.kernel;
k.mkdirp("/w");
k.writeFile(
  "/w/probe.js",
  `
const http = require("http");
const port = ${port};
const server = http.createServer((q, r) => r.end("vm")).listen(port, async () => {
  const show = async (label, url) => {
    try {
      const r = await fetch(url);
      console.log(label, await r.text());
    } catch (e) {
      console.log(label, "ERR", e.code || (e.cause && e.cause.code) || "", String(e.message).replace(/\\n/g, " "));
    }
  };
  await show("fetch-localhost", "http://localhost:" + port + "/");
  await show("fetch-sub", "http://app.localhost:" + port + "/");
  await show("fetch-sub-https", "https://app.localhost:" + port + "/");
  await new Promise((done) =>
    http.get("http://app.localhost:" + port + "/", (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => (console.log("http-sub", b), done()));
    }).on("error", (e) => (console.log("http-sub ERR", e.code), done())),
  );
  server.close();
});
`,
);
const run = async () => {
  const r = await k.start("node", ["/w/probe.js"], { cwd: "/w", env: { PATH: "/bin" }, capture: true });
  const lines = Object.fromEntries(
    (r.stdout || "").trim().split("\n").map((l) => [l.split(" ")[0], l.slice(l.indexOf(" ") + 1)]),
  );
  return { lines, err: r.stderr, code: r.code };
};

let r = await run();
ok(r.lines["fetch-localhost"] === "vm", "default: fetch to localhost reaches the VM's server", r);
ok(r.lines["fetch-sub"] === "vm", "default: fetch to app.localhost reaches the VM's server too", r.lines);
ok(r.lines["http-sub"] === "vm", "default: so does http.get", r.lines);
const tlsLine = r.lines["fetch-sub-https"] || "";
ok(/ERR_VIVARI_LOOPBACK_TLS/.test(tlsLine), "default: https to app.localhost is refused", tlsLine);
ok(/matches \*\.localhost/.test(tlsLine) && /localhostSubdomains: "host"/.test(tlsLine),
  "and the refusal names the rule and the option", tlsLine);

k.localhostSubdomains = "host";
r = await run();
ok(r.lines["fetch-localhost"] === "vm", '"host": plain localhost still reaches the VM', r.lines);
ok(r.lines["fetch-sub"] === "host", '"host": fetch to app.localhost reaches the host server', r.lines);
ok(r.lines["http-sub"] === "host", '"host": and so does http.get, over the fetcher', r.lines);
ok(!/ERR_VIVARI_LOOPBACK_TLS/.test(r.lines["fetch-sub-https"] || ""),
  '"host": https to app.localhost is no longer refused as the VM\'s', r.lines["fetch-sub-https"]);

hostServer.close();
console.log(failed ? `\nFAIL: ${failed} check(s)` : "\nPASS: *.localhost goes where BootOptions.localhostSubdomains says");
process.exit(failed ? 1 : 0);
