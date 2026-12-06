// Spike (NETWORK): prove the Qwik template's Vite dev server boots + serves in-VM.
// Qwik is the heaviest of the frontend variants (its optimizer plugin does more than a
// plain JSX transform), so the entry-module gate is the meaningful one here.
//
// THE VITE 7 PIN IS A PEER CAP, NOT THE ROLLDOWN BUG, and this spike is the wrong
// place to look for it. `svelte` was pinned to Vite 7 by the rolldown-on-wasi
// second-bundle panic and has since dropped that pin; `run-spikes.mjs` and a roadmap
// note briefly said Qwik was waiting on the same fix. It is not. `@builder.io/qwik@1.x`
// declares `peer vite ">=5 <8"` and there is no v1 release that lifts it, so Vite 8 is
// an ERESOLVE before anything runs: re-measured against 1.20.4, `vite@^8.4.0` fails
// host-side resolution with `peer vite@">=5 <8" from @builder.io/qwik@1.20.4`. Nothing
// about this VM is involved, so there is no in-VM gate that could tell you.
//
// Vite 8 for Qwik means Qwik 2, which is a renamed package (`@qwik.dev/core`,
// `peer vite ">=8 <9"`) and currently a release candidate. Measured, 2.0.0-rc.5 on
// Vite 8.4.1 / rolldown 1.3.4 does work in-VM, with the optimizer genuinely running
// (`/src/app.tsx` comes back as `componentQrl`/`qrlDEV` QRL segments, not JSX) and one
// dep-optimize pass, no `deps_ssr`. The template stays on v1 while v2 is an rc; the
// numbers are in roadmap.md under "Qwik's Vite 7 pin is real".
//
// It uses the SHIPPED template bytes (lib/shipped-templates.mjs), like its neighbours.
// It used to hand-copy them, excused as a deliberate difference from the template the
// way svelte's genuinely was. That was not true here: the copy was byte-identical
// except for the wording of one comment, so it was drift risk and nothing else.
//
// Run (Node 22+):  node scripts/spike-qwik.mjs   (see spike-vite-lib.mjs for setup)

import { runViteSpike } from "./spike-vite-lib.mjs";
import { loadShippedTemplates } from "./lib/shipped-templates.mjs";

const qwik = (await loadShippedTemplates()).find((t) => t.manifest.id === "qwik");
if (!qwik) {
  console.error("No `qwik` template in packages/studio/src/vv/templates.ts. Did its id change?");
  process.exit(2);
}

const ok = await runViteSpike({
  name: "Qwik",
  dir: "/qwik",
  templateId: "qwik",
  files: qwik.files,
  entryModule: "/src/main.tsx",
  titleMarker: /Vite \+ Qwik/,
});

process.exit(ok ? 0 : 1);
