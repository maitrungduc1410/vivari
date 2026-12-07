// Spike (NET): the shipped Hamur template installs, starts and renders in the VM.
//
// It is the template's graduation gate. It runs the template as a user does:
// the shipped files and the manifest's own install and dev commands. `hamur dev`
// is Bun's full-stack dev server underneath (an HTML import served by Bun.serve
// with bunfig [serve.static] plugins, and Bun.build with splitting and linked
// source maps for the SSR worker), so a green run here is the end-to-end proof
// of that support. It asserts what a user sees:
//
//   1. `bun install` exits 0, with hamur 0.0.3 in the tree.
//   2. `bun run dev` binds the template's declared port.
//   3. GET / renders the page.
//   4. The browser shell links a client script that loads and parses as a
//      strict ES module (a browser refuses anything else).
//   5. Editing a page shows up on the next request.
//
//   run:  node scripts/spike-hamur.mjs            (VV_LIVE=1 to stream output)

import { bootSpikeKernel, writeProject, defaultEnv, LIVE } from "./lib/spike-harness.mjs";
import { loadShippedTemplates } from "./lib/shipped-templates.mjs";
import { parse as parseJs } from "../packages/runtime/vendor/acorn.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let failed = 0;
const ok = (cond, msg, got) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg + (got !== undefined ? `  (${JSON.stringify(got)})` : ""));
  if (!cond) failed++;
};
const done = () => {
  console.log(failed ? `\nRESULT: FAIL (${failed})` : "\nRESULT: PASS — Hamur installs, starts and renders in the VM");
  process.exit(failed ? 1 : 0);
};

const t = (await loadShippedTemplates()).find((x) => x.manifest.id === "hamur");
if (!t) {
  console.error("No `hamur` template in packages/studio/src/vv/templates.ts — did its id change?");
  process.exit(2);
}
const PORT = t.manifest.port;
// `bun install` delegates to the real npm CLI, so the vendored npm is needed up front.
const h = await bootSpikeKernel({ npm: true });
const k = h.kernel;
const dir = "/hamur";
writeProject(k, dir, t.files);
// The studio writes the generated lock into the project before the install runs
// (vv-create-project), so the gate installs from it too. `hamur` is in COVERAGE,
// so a missing lock is a provisioning failure, not a reason to fall back.
const lockPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../packages/studio/public/vendor/locks/hamur.json");
ok(fs.existsSync(lockPath), "the generated lock exists (npm run vendor:locks -- hamur)");
if (fs.existsSync(lockPath)) k.writeFile(`${dir}/package-lock.json`, fs.readFileSync(lockPath, "utf8"));
const env = { ...defaultEnv(dir), ...(t.manifest.env || {}) };
const argv = (cmd) => cmd.split(/\s+/); // "bun run dev" -> ["bun", "run", "dev"]

console.log(`== 1. \`${t.manifest.install}\` ==`);
const [icmd, ...iargs] = argv(t.manifest.install);
const t0 = Date.now();
const inst = await k.start(icmd, iargs, { cwd: dir, env, capture: !LIVE });
console.log(`  exit=${inst.code}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
ok(inst.code === 0, `\`${t.manifest.install}\` exits 0`, inst.code);
if (inst.code !== 0) {
  console.log("---- install output tail ----\n" + ((inst.stdout || "") + (inst.stderr || "") || h.out.join("")).slice(-3000));
  done();
}
let version = null;
try {
  version = JSON.parse(k.readFile(`${dir}/node_modules/hamur/package.json`)).version;
} catch {}
ok(version === "0.0.3", "hamur 0.0.3 is installed", version);

console.log(`\n== 2. \`${t.manifest.dev}\` ==`);
const devStart = h.out.length;
const [dcmd, ...dargs] = argv(t.manifest.dev);
k.start(dcmd, dargs, { cwd: dir, env });
const tb = Date.now();
while (!h.listening.has(PORT) && Date.now() - tb < 300000) await new Promise((r) => setTimeout(r, 200));
ok(h.listening.has(PORT), `the dev server binds :${PORT}, the template's declared port`);
if (!h.listening.has(PORT)) {
  console.log("---- dev output tail ----\n" + h.out.slice(devStart).join("").slice(-3000));
  done();
}

// The template keeps the preview prefix and sets Hamur's app.baseURL to it, so
// the page lives at /preview/<port>/, where the Service Worker hands it over
// unchanged. Hamur's client router matches routes against that path: under any
// other base it finds no route, never starts, and an edit has no running page
// module to hot-update.
const BASE = `/preview/${PORT}/`;
ok(t.manifest.keepPreviewPrefix === true && t.files["hamur.config.ts"].includes(`baseURL: "${BASE}"`), `the template keeps the preview prefix and sets app.baseURL to ${BASE}`);

console.log(`\n== 3. GET ${BASE} ==`);
const get = async (u) => {
  const r = await k.handleHttpRequest(PORT, { port: PORT, method: "GET", url: u, headers: { host: "127.0.0.1:" + PORT }, body: "" });
  return { status: r.status, body: typeof r.body === "string" ? r.body : Buffer.from(r.body || []).toString() };
};
let page = { status: 0, body: "" };
for (let i = 0; i < 120 && page.status !== 200; i++) {
  page = await get(BASE);
  if (page.status !== 200) await new Promise((r) => setTimeout(r, 1000));
}
ok(page.status === 200 && page.body.includes("Hamur on Vivari"), `GET ${BASE} renders the page`, page.status);

console.log("\n== 4. the client shell ==");
const shell = await get("/_hamur/shell");
const script = /<script[^>]*src="(\/_bun\/client\/[^"]+\.js)"/.exec(shell.body);
ok(shell.status === 200 && !!script, "/_hamur/shell links a bundled /_bun/client script", shell.status);
if (script) {
  const js = await get(script[1]);
  let parseErr = null;
  try { parseJs(js.body, { ecmaVersion: "latest", sourceType: "module" }); } catch (e) { parseErr = e.message; }
  ok(js.status === 200 && parseErr === null, "…which loads and parses as a strict ES module", parseErr || js.status);
}

console.log("\n== 5. an edit ==");
const pageFile = `${dir}/app/pages/index.ts`;
k.writeFile(pageFile, String(k.readFile(pageFile)).replace("Hamur on Vivari", "Hamur edited in Vivari"));
let edited = { status: 0, body: "" };
for (let i = 0; i < 60 && !edited.body.includes("Hamur edited in Vivari"); i++) {
  await new Promise((r) => setTimeout(r, 1000));
  edited = await get(BASE);
}
ok(edited.body.includes("Hamur edited in Vivari"), `editing app/pages/index.ts shows on the next GET ${BASE}`, edited.status);

// Hamur answers its dev data routes (/_hamur/logs, the devtools) only to a local
// request: a loopback peer read through server.requestIP, a loopback Host and no
// proxy header. A preview request carries no Host (a service worker cannot see
// one, so the bridge's ClientRequest supplies 127.0.0.1) and the SW's
// x-forwarded-prefix, which is not a proxy header to Hamur. When requestIP
// answered null, every page printed "Refused /_hamur/logs from an unknown
// address: no dev token" and the browser got a 403.
console.log("\n== 6. a dev data route from the preview ==");
const outBefore = h.out.length;
const logs = await k.handleHttpRequest(PORT, {
  port: PORT,
  method: "GET",
  url: "/_hamur/logs?once=1",
  headers: { accept: "text/event-stream", "x-forwarded-prefix": `/preview/${PORT}` },
  body: "",
});
const refused = h.out.slice(outBefore).join("").match(/Refused [^\n]*/);
const logsBody = typeof logs.body === "string" ? logs.body : Buffer.from(logs.body || []).toString();
ok(logs.status === 200, "GET /_hamur/logs with the headers a preview sends is answered, not refused", logs.status === 200 ? 200 : `${logs.status} ${logsBody.slice(0, 300)}`);
ok(!refused, "hamur dev logs no refusal for it", refused && refused[0]);
done();
