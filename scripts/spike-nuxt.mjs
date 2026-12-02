// Spike (NET): the shipped Nuxt template installs, renders and hot-updates in the VM.
//
// WHY THIS EXISTS. It is the gate that let the template leave `experimental`. Nuxt
// 4.7 on Vite 8 (rolldown) and the latest Vue; getting it there took a free-port
// probe that stole the preview, a telemetry prompt that crashed on tty streams and
// then took no keys, and Enter arriving as the wrong key. Those are gated where
// they live (spike-preview-port, spike-terminal-tty). This one runs the template as
// a user does: the shipped files, the shipped `dev` command, the generated lock
// when one exists, and asserts what a user sees:
//
//   1. `npm install` exits 0, with Nuxt 4 and Vite 8 in the tree.
//   2. `npm run dev` binds the template's declared port and `/` renders the page.
//   3. The page loads the Vite client, and it is served.
//   4. An HMR socket opened the way the preview's shim opens one is `connected`.
//   5. Saving app/app.vue pushes a js-update for it over that socket, and SSR
//      renders the new text.
//
//   run:  node scripts/spike-nuxt.mjs            (VV_LIVE=1 to stream output)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootSpikeKernel, writeProject, npmInstall, defaultEnv, VFS_NPM } from "./lib/spike-harness.mjs";
import { loadShippedTemplates } from "./lib/shipped-templates.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;
const ok = (cond, msg, got) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg + (got !== undefined ? `  (${JSON.stringify(got)})` : ""));
  if (!cond) failed++;
};
const done = () => {
  console.log(failed ? `\nRESULT: FAIL (${failed})` : "\nRESULT: PASS — Nuxt renders and hot-updates in the VM");
  process.exit(failed ? 1 : 0);
};

const t = (await loadShippedTemplates()).find((x) => x.manifest.id === "nuxt");
if (!t) {
  console.error("No `nuxt` template in packages/studio/src/vv/templates.ts — did its id change?");
  process.exit(2);
}
const PORT = t.manifest.port;
const ENTRY = t.manifest.entry; // app/app.vue
const h = await bootSpikeKernel({ npm: true });
const k = h.kernel;
const dir = "/nuxt";
writeProject(k, dir, t.files);
const lockPath = path.join(ROOT, "packages/studio/public/vendor/locks/nuxt.json");
if (fs.existsSync(lockPath)) {
  k.writeFile(dir + "/package-lock.json", fs.readFileSync(lockPath, "utf8"));
  console.log("[nuxt] installing from the generated lockfile");
} else {
  console.log("[nuxt] NO generated lockfile — installing from ranges. Generate it: npm run vendor:locks -- nuxt");
}
const env = { ...defaultEnv(dir), ...(t.manifest.env || {}) };

console.log("== 1. install ==");
const inst = await npmInstall(h, { dir, env });
ok(inst.code === 0, "npm install exits 0", inst.code);
if (inst.code !== 0) done();
const version = (p) => {
  try {
    return JSON.parse(k.readFile(`${dir}/node_modules/${p}/package.json`)).version;
  } catch {
    return null;
  }
};
ok(/^4\./.test(version("nuxt") || ""), "Nuxt 4 is installed", version("nuxt"));
ok(/^8\./.test(version("vite") || ""), "…on Vite 8", version("vite"));

console.log("\n== 2. the dev server renders ==");
// The template's own dev command, as the studio runs it.
const devArgs = t.manifest.dev.split(/\s+/).slice(1); // "npm run dev" -> ["run", "dev"]
k.start("node", [VFS_NPM + "/bin/npm-cli.js", ...devArgs], { cwd: dir, env });
const tb = Date.now();
while (!h.listening.has(PORT) && Date.now() - tb < 300000) await new Promise((r) => setTimeout(r, 200));
ok(h.listening.has(PORT), `the dev server binds :${PORT}, the template's declared port`);
if (!h.listening.has(PORT)) {
  console.log(h.out.join("").slice(-4000));
  done();
}
const get = async (u) => {
  const r = await k.handleHttpRequest(PORT, { port: PORT, method: "GET", url: u, headers: { host: "127.0.0.1:" + PORT }, body: "" });
  return { status: r.status, body: typeof r.body === "string" ? r.body : Buffer.from(r.body || []).toString() };
};
let page = { status: 0, body: "" };
for (let i = 0; i < 120 && page.status !== 200; i++) {
  page = await get("/");
  if (page.status !== 200) await new Promise((r) => setTimeout(r, 1000));
}
ok(page.status === 200 && page.body.includes("Nuxt 4 on Vivari"), "GET / renders the page", page.status);

console.log("\n== 3. the client ==");
ok(page.body.includes("/_nuxt/@vite/client"), "the page loads the Vite client");
const client = await get("/_nuxt/@vite/client");
ok(client.status === 200, "…and the dev server serves it", client.status);
// Vite pushes an update only for a module a client has loaded, and there is no
// browser here: request the component the way the page's module graph does, or
// a save yields only a `file-changed` event and the check below measures warmup
// timing instead of HMR.
const comp = await get("/_nuxt/app.vue");
ok(comp.status === 200, "the component the browser imports, /_nuxt/app.vue, is served", comp.status);

console.log("\n== 4. the HMR socket ==");
const inbox = [];
k.onWsSend = (m) => inbox.push(m);
k.handleWsClient({ sub: "open", connId: "hmr1", port: PORT, fallbackPort: PORT, path: "/_nuxt/", protocols: "vite-hmr" });
const waitFor = async (pred, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (inbox.some(pred)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};
ok(await waitFor((m) => m.sub === "msg" && String(m.data).includes('"connected"'), 15000), "the socket the preview opens on /_nuxt/ is connected");

console.log("\n== 5. saving the entry ==");
const mark = inbox.length;
k.writeFile(`${dir}/${ENTRY}`, k.readFile(`${dir}/${ENTRY}`).replace("Nuxt 4 on Vivari", "Nuxt 4 edited on Vivari"));
const fresh = (m) => inbox.indexOf(m) >= mark && m.sub === "msg";
ok(
  await waitFor((m) => fresh(m) && /"type":"update"/.test(String(m.data)) && /"path":"\/app\.vue"/.test(String(m.data)), 20000),
  "a js-update for /app.vue arrives over the socket",
  inbox.slice(mark).map((m) => String(m.data || m.sub).slice(0, 80)),
);
let after = await get("/");
for (let i = 0; i < 20 && !after.body.includes("Nuxt 4 edited"); i++) {
  await new Promise((r) => setTimeout(r, 500));
  after = await get("/");
}
ok(after.body.includes("Nuxt 4 edited on Vivari"), "…and SSR renders the new text");
done();
