// Spike (NET): the shipped Hamur template installs, starts and renders in the VM.
//
// It is the template's graduation gate, and it is RED today (#74). Hamur runs on
// Bun's own APIs and ships its sources as `.ts`, so every module goes through the
// Bun shim's TypeScript stripper, and the first install stops there: its
// postinstall `hamur typegen` dies on `SyntaxError: Unexpected token '!'` (a
// line-final non-null assertion). Past the stripper, `hamur dev` needs
// `Bun.build({ splitting, sourcemap })`, CSS entries and an HTML import served
// by `Bun.serve({ routes, development: { hmr } })`. Registered in the net tier,
// which is `continue-on-error`, so it reports without blocking.
//
// It runs the template as a user does: the shipped files, the manifest's own
// install and dev commands, and asserts what a user sees:
//
//   1. `bun install` exits 0, with hamur 0.0.3 in the tree.
//   2. `bun run dev` binds the template's declared port.
//   3. GET / renders the page.
//
//   run:  node scripts/spike-hamur.mjs            (VV_LIVE=1 to stream output)

import { bootSpikeKernel, writeProject, defaultEnv, LIVE } from "./lib/spike-harness.mjs";
import { loadShippedTemplates } from "./lib/shipped-templates.mjs";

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

console.log("\n== 3. GET / ==");
const get = async (u) => {
  const r = await k.handleHttpRequest(PORT, { port: PORT, method: "GET", url: u, headers: { host: "127.0.0.1:" + PORT }, body: "" });
  return { status: r.status, body: typeof r.body === "string" ? r.body : Buffer.from(r.body || []).toString() };
};
let page = { status: 0, body: "" };
for (let i = 0; i < 120 && page.status !== 200; i++) {
  page = await get("/");
  if (page.status !== 200) await new Promise((r) => setTimeout(r, 1000));
}
ok(page.status === 200 && page.body.includes("Hamur on Vivari"), "GET / renders the page", page.status);
done();
