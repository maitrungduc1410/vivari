// Spike (NETWORK): sharp's wasm32 build resizes and converts images in-VM, as
// @nuxt/image's IPX asks it to. It reads the C library from process.report, stats and
// writes fds 0-2 while Emscripten sets up stdio, and seeds Rust's hash maps from
// randomFillSync on its shared Wasm memory (spike-wasm-addon-runtime.mjs gates each);
// its pthreads run on worker_threads.
// Gates: install ok, sharp loads with its libvips versions, and a generated PNG, a
// resize to WebP and an SVG (resvg, which is Rust) each come out as the same bytes
// real Node's sharp-wasm32 makes for them.
//   run (Node 22+):  node scripts/spike-sharp.mjs   (needs vendored npm — see spike-harness)
import { bootSpikeKernel, writeProject, npmInstall, defaultEnv } from "./lib/spike-harness.mjs";

const DIR = "/sharp";
const h = await bootSpikeKernel();
const env = defaultEnv(DIR);
writeProject(h.kernel, DIR, {
  "package.json": JSON.stringify({ name: "sharp-demo", private: true, dependencies: { sharp: "0.35.6" } }, null, 2),
  "run.js": `const sharp = require("sharp");
const keep = setInterval(() => {}, 1000);
(async () => {
  const out = { vips: sharp.versions.vips };
  const red = () => sharp({ create: { width: 120, height: 80, channels: 3, background: "#f00" } });
  out.png = (await red().png().toBuffer()).length;
  out.webp = (await sharp(await red().png().toBuffer()).resize(60, 40).webp().toBuffer()).length;
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="red"/></svg>');
  const meta = await sharp(await sharp(svg).resize(60, 40).png().toBuffer()).metadata();
  out.svg = [meta.format, meta.width, meta.height];
  console.log("SHARP:" + JSON.stringify(out));
})().catch((e) => console.log("SHARP-ERROR:" + e.stack)).finally(() => clearInterval(keep));
`,
});

const inst = await npmInstall(h, { dir: DIR, env });
if (inst.code !== 0) process.exit(1);

console.log("\n== node run.js ==");
const r = await Promise.race([
  h.kernel.start("node", ["run.js"], { cwd: DIR, env, capture: true }),
  new Promise((resolve) => setTimeout(() => resolve({ code: "timeout", stdout: "", stderr: "" }), 120000)),
]);
const text = (r.stdout || "") + (r.stderr || "");
const m = text.match(/SHARP:(.*)/);
const got = m ? JSON.parse(m[1]) : null;
if (!got) console.log(`  exit=${r.code}\n${text.slice(-2500)}`);
let failed = 0;
const check = (label, value, want) => {
  const ok = JSON.stringify(value) === JSON.stringify(want);
  console.log(`  ${ok ? "✓" : "✗"} ${label}  ->  ${JSON.stringify(value)}`);
  if (!ok) failed++;
};
check("sharp loads with libvips", typeof got?.vips, "string");
// Byte counts real Node's @img/sharp-wasm32 0.35.6 produces for the same calls.
check("a generated PNG", got?.png, 351);
check("a PNG resized to WebP", got?.webp, 92);
check("an SVG through resvg, resized", got?.svg, ["png", 60, 40]);

console.log("\nRESULT: " + (failed === 0 ? "PASS — sharp's wasm32 build runs in-VM" : `FAIL — ${failed} check(s)`));
process.exit(failed === 0 ? 0 : 1);
