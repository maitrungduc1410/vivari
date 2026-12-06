// Spike (NET): the shipped SvelteKit template installs, server-renders and hot-updates in the VM.
//
// WHY THIS EXISTS. SvelteKit was held back by the rolldown-on-wasi second-bundle
// tokio panic (roadmap: "Deferred / follow-up"): a Vite 8 project that runs two
// rolldown-wasm dep-optimizes dies on the second one, and a Vite 8 + plugin 7 Svelte
// project runs an (ssr) optimize pass on top of the client one. That is upstream's
// bug, it cannot be turned off from user config, and it is why this template sat
// `experimental` for so long. It is fixed: rolldown 1.2.19 and 1.3.4 both run both
// passes here. So the headline gate below is the page coming back SERVER-RENDERED,
// not merely a dev server that bound a port.
//
// The second pass is NOT this template's doing, which an earlier version of this
// header got wrong by crediting SvelteKit with forcing it. Measured, the plain
// `svelte` SPA template writes the same 58 `.vite/deps` and 75 `.vite/deps_ssr`, so
// the two exercise the optimizer identically and `spike-svelte.mjs` holds that half.
// What is SvelteKit's own is SSR, hence check 3 below.
//
// Checks, in the order a user meets them:
//
//   1. `npm install` exits 0, with SvelteKit 2 on Vite 8.
//   2. rolldown's wasm binding is the version rolldown itself asks for. The template
//      declares neither any more (rolldown 1.3 lists it in its own optionalDependencies
//      again and npm auto-selects it on wasm32); a pin that drifts off rolldown's own
//      version is what stopped four Vite 8 templates booting once already.
//   3. `npm run dev` binds the declared port, and `/` comes back 200 with the page's
//      text AND Svelte's hydration markers -- so the route was rendered server-side,
//      rather than an empty app shell.
//   4. The two modules the page imports are served: the Vite client and SvelteKit's
//      generated client app.
//   5. An HMR socket opened the way the preview's shim opens one is `connected`.
//   6. Saving the route pushes a js-update for it over that socket, and SSR renders
//      the new text.
//
// HONEST LIMIT on check 3. It is CHARACTERISED, not failed-against: the panic was
// upstream's and is fixed, so there is no build on hand that reproduces it and no
// run of this file has ever seen that assertion red. What it does hold is the
// difference between a rendered route and a shell: `%sveltekit.body%` is a literal
// in the template's own app.html, so an un-run route leaves it in the response.
// Check 2 HAS been run against the bug: with the pin this template used to carry,
// a fresh resolve installs rolldown 1.3.4 beside binding 1.2.19 and it goes red.
//
//   run:  node scripts/spike-sveltekit.mjs      (VV_LIVE=1 to stream output)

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
  console.log(failed ? `\nRESULT: FAIL (${failed})` : "\nRESULT: PASS: SvelteKit server-renders and hot-updates in the VM");
  process.exit(failed ? 1 : 0);
};

const t = (await loadShippedTemplates()).find((x) => x.manifest.id === "sveltekit");
if (!t) {
  console.error("No `sveltekit` template in packages/studio/src/vv/templates.ts. Did its id change?");
  process.exit(2);
}
const PORT = t.manifest.port;
const ENTRY = t.manifest.entry; // src/routes/+page.svelte
const h = await bootSpikeKernel({ npm: true });
const k = h.kernel;
const dir = "/sveltekit";
writeProject(k, dir, t.files);
const lockPath = path.join(ROOT, "packages/studio/public/vendor/locks/sveltekit.json");
if (fs.existsSync(lockPath)) {
  k.writeFile(dir + "/package-lock.json", fs.readFileSync(lockPath, "utf8"));
  console.log("[sveltekit] installing from the generated lockfile");
} else {
  console.log("[sveltekit] NO generated lockfile, installing from ranges. Generate it: npm run vendor:locks -- sveltekit");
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
ok(/^2\./.test(version("@sveltejs/kit") || ""), "SvelteKit 2 is installed", version("@sveltejs/kit"));
ok(/^8\./.test(version("vite") || ""), "…on Vite 8", version("vite"));
ok(/^5\./.test(version("svelte") || ""), "…with Svelte 5", version("svelte"));

console.log("\n== 2. rolldown and its wasm binding agree ==");
const rolldown = version("rolldown");
const binding = version("@rolldown/binding-wasm32-wasi");
ok(!!binding, "the wasm32 binding is installed, with no help from the template", binding);
ok(binding === rolldown, "…at rolldown's own version", { rolldown, binding });

console.log("\n== 3. the dev server server-renders ==");
// The template's own dev command, as the studio runs it.
const devArgs = t.manifest.dev.split(/\s+/).slice(1); // "npm run dev -- --configLoader native"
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
ok(page.status === 200 && page.body.includes("SvelteKit on Vivari"), "GET / renders the page", page.status);
// `%sveltekit.body%` is replaced with the rendered route, and Svelte 5 writes
// `<!--[-->` anchors into it for the client to hydrate against. An app shell that
// never ran the route (the shape the second-bundle panic produced) has the text
// nowhere and these nowhere, so this is what separates SSR from a 200.
ok(page.body.includes("<!--[-->") && !page.body.includes("%sveltekit.body%"), "…server-side, with hydration markers in place");

console.log("\n== 4. the client ==");
// Vite only pushes an update for a module a client has loaded, and there is no
// browser here: request what the page imports, the way the page's module graph
// does, or the save below yields a `file-changed` event and nothing more.
const clientMods = [...page.body.matchAll(/import\(["']([^"']+)["']\)/g)].map((m) => m[1]);
const vite = await get("/@vite/client");
ok(vite.status === 200, "the dev server serves the Vite client", vite.status);
ok(clientMods.length > 0, "the page imports SvelteKit's client entry", clientMods);
for (const u of clientMods) {
  const r = await get(u);
  ok(r.status === 200, `…and serves ${u}`, r.status);
}
const route = await get("/" + ENTRY);
ok(route.status === 200, `the route module /${ENTRY} is served`, route.status);

console.log("\n== 5. the HMR socket ==");
const inbox = [];
k.onWsSend = (m) => inbox.push(m);
k.handleWsClient({ sub: "open", connId: "hmr1", port: PORT, fallbackPort: PORT, path: "/", protocols: "vite-hmr" });
const waitFor = async (pred, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (inbox.some(pred)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};
ok(await waitFor((m) => m.sub === "msg" && String(m.data).includes('"connected"'), 15000), "the socket the preview opens is connected");

console.log("\n== 6. saving the route ==");
const mark = inbox.length;
k.writeFile(`${dir}/${ENTRY}`, k.readFile(`${dir}/${ENTRY}`).replace("SvelteKit on Vivari", "SvelteKit edited on Vivari"));
const fresh = (m) => inbox.indexOf(m) >= mark && m.sub === "msg";
// A SvelteKit route is `+page.svelte`, so the path is matched literally rather
// than compiled into a RegExp: `+` there is a quantifier, and the first version
// of this check reported a missing update while the update sat in the inbox.
const updatesEntry = (data) => String(data).includes('"type":"update"') && String(data).includes(`"path":"/${ENTRY}"`);
ok(
  await waitFor((m) => fresh(m) && updatesEntry(m.data), 20000),
  `a js-update for /${ENTRY} arrives over the socket`,
  inbox.slice(mark).map((m) => String(m.data || m.sub).slice(0, 80)),
);
let after = await get("/");
for (let i = 0; i < 20 && !after.body.includes("SvelteKit edited"); i++) {
  await new Promise((r) => setTimeout(r, 500));
  after = await get("/");
}
ok(after.body.includes("SvelteKit edited on Vivari"), "…and SSR renders the new text");
done();
