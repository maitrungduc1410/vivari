// Spike (OFFLINE, Wasm-free): which listening port gets a project's preview.
//
// WHY THIS EXISTS. Nuxt 4.7's `nuxt dev` listens on an ephemeral port and closes
// it (a free-port probe) before binding :3000, and its Nitro worker later serves
// SSR alone on that same number. The studio took the first listen as the preview,
// so the page rendered and never hydrated: no HMR, and buttons did nothing. The
// decision is `previewRoleFor` in packages/core/preview-port.js, which the kernel
// worker calls; the worker itself is browser-only, so this drives the function
// with the listen sequence measured from a real `nuxt dev` in the VM.
//
//   run:  node scripts/spike-preview-port.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { previewRoleFor } from "../packages/core/preview-port.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;
const ok = (cond, msg, got) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg + (got !== undefined ? `  (${JSON.stringify(got)})` : ""));
  if (!cond) failed++;
};

// The worker's bookkeeping around the decision, minus timers and posting: a port
// seen before is a restart, a "primary" makes the project pending.
function replay(manifest, listens) {
  const p = { serving: false, pending: false, multiPreview: !!manifest.multiPreview, declaredPort: manifest.port, ports: new Set() };
  const out = [];
  for (const port of listens) {
    if (p.ports.has(port)) {
      out.push([port, "restart"]);
      continue;
    }
    p.ports.add(port);
    const role = previewRoleFor(p, port);
    if (role === "primary") p.pending = true;
    out.push([port, role]);
  }
  return out;
}
const primaryOf = (seq) => (seq.find(([, r]) => r === "primary") || [])[0];

console.log("== Nuxt 4.7: the probe port and the Nitro worker are not the app ==");
// Measured: +913ms 32768 (nuxt dev), +1007ms 3000 (twice), +4303ms 24678, +6286ms 32768 (worker).
let seq = replay({ port: 3000 }, [32768, 3000, 3000, 24678, 32768]);
ok(primaryOf(seq) === 3000, "the preview opens on :3000, the declared port", seq);
ok(seq[0][1] === "wait", "…the earlier ephemeral listen waits instead of taking it", seq[0]);

console.log("\n== the ordinary shapes are unchanged ==");
seq = replay({ port: 5173 }, [5173, 24678]);
ok(primaryOf(seq) === 5173 && seq[1][1] === "internal", "a Vite template: its port is the preview, HMR's is internal", seq);
seq = replay({}, [4000, 4001]);
ok(primaryOf(seq) === 4000, "no declared port: the first listen is the preview, as before", seq);
seq = replay({ port: 5173, multiPreview: true }, [3001, 5173]);
ok(primaryOf(seq) === 3001 && seq[1][1] === "extra", "multi-preview: unchanged, the first server is primary and the next gets a tab", seq);
seq = replay({ port: 5173 }, [5174]);
ok(seq[0][1] === "wait", "a server that moved off its declared port waits (the worker falls back after a grace period)", seq);

console.log("\n== the worker uses it ==");
const kw = fs.readFileSync(path.join(ROOT, "packages/core/src/workers/kernel-worker.ts"), "utf8");
ok(/import \{ previewRoleFor \} from "\.\.\/\.\.\/preview-port\.js"/.test(kw), "kernel-worker.ts imports previewRoleFor");
ok(/const role = previewRoleFor\(p, port\)/.test(kw) && /role === "wait"/.test(kw) && /DECLARED_PORT_GRACE_MS/.test(kw), "…decides with it, and falls back on a timer");
ok(/declaredPort: manifest\.port/.test(kw), "…and records the template's declared port when a project registers");

console.log(failed ? `\nFAILED: ${failed}` : "\nPASS: the preview goes to the port the template declares");
process.exit(failed ? 1 : 0);
