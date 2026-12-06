// Spike (NETWORK): the Svelte template's Vite dev server boots, serves and runs BOTH
// rolldown dep-optimize passes in-VM.
//
// WHY THE SECOND PASS IS THE POINT. This template was pinned to Vite 7 because on
// Vite 8 + `@sveltejs/vite-plugin-svelte` 7 it runs an (ssr) dep-optimize pass on top
// of the client one, and user config cannot turn it off. In-VM the second rolldown-wasm
// bundle panicked with "Access tokio runtime failed in spawn": napi's tokio runtime is
// a Rust static, shut down after the first bundle and never re-initialised under wasi,
// so the dev server died (rolldown#8747, #9134; napi-rs#2847). Vite 7 sidestepped it by
// using the esbuild optimizer. Rolldown fixed the lifecycle, so the template is on
// Vite 8 + plugin 7 and this spike is what holds that.
//
// THE SECOND PASS IS INVISIBLE IN THE LOG. The dev server prints one `(client)`
// optimize line and nothing for the ssr pass, so grepping output cannot tell a
// two-pass run from a one-pass one, and a green run would be indistinguishable from
// a lucky single pass. What the pass leaves behind is `node_modules/.vite/deps_ssr`,
// which is a fact on disk, so that is the gate. Measured on rolldown 1.3.4: 58 entries
// in `deps`, 75 in `deps_ssr`.
//
// IT WAS RUN AGAINST THE OLD BUILD, and the result is why this gate is here rather
// than a comment. Installed back at the pinned pair, Vite 7.3.8 + plugin 6.2.4,
// `.vite` holds `deps` (72 entries) and NO `deps_ssr`: the old build ran one pass, so
// the assertion is red there and green here. Ember is the control for the other
// candidate cause, since it is also on Vite 8 and also writes no `deps_ssr` (its
// `@embroider/vite` configures no ssr environment), so the pass is not Vite 8 by
// itself. Weigh that one as the weaker reading it is: the probe behind it watched the
// client optimize land and never got a 200 out of `/`, which is expected for a
// `keepPreviewPrefix` template but means it saw less than this gate does.
// What this does NOT separate is plugin 7 from Vite 8's ssr environment as the
// thing that introduces it: the two versions peer-lock to each other and move
// together, so nothing here can tell them apart, and the claim stops at "on the pair
// the template ships, both passes run".
//
// HONEST LIMIT. None of that is a run against the PANIC, which was upstream's and is
// fixed, so no build on hand reproduces it. A future rolldown that regressed the
// lifecycle would still be caught, since a second bundle that panics writes no
// directory.
//
// It uses the SHIPPED template bytes (lib/shipped-templates.mjs), like spike-react.
// It could not while the template was pinned to Vite 7, because the spike deliberately
// differed from it; that is over, so the copy is gone with the pin.
//
// Run (Node 22+, needs network for npm; see spike-vite-lib.mjs for setup):
//   node scripts/spike-svelte.mjs

import { runViteSpike } from "./spike-vite-lib.mjs";
import { loadShippedTemplates } from "./lib/shipped-templates.mjs";

const svelte = (await loadShippedTemplates()).find((t) => t.manifest.id === "svelte-ts");
if (!svelte) {
  console.error("No `svelte-ts` template in packages/studio/src/vv/templates.ts. Did its id change?");
  process.exit(2);
}

const ok = await runViteSpike({
  name: "Svelte",
  dir: "/svelte",
  templateId: "svelte-ts",
  files: svelte.files,
  entryModule: "/src/App.svelte",
  titleMarker: /Vite \+ Svelte/,
  extraChecks: async ({ pollDir }) => {
    const ssr = await pollDir("node_modules/.vite/deps_ssr");
    return [
      {
        label: "the (ssr) optimize pass ran too, so this is the two-pass path",
        ok: ssr.length > 0,
        detail: `${ssr.length} entries in .vite/deps_ssr`,
      },
    ];
  },
});

process.exit(ok ? 0 : 1);
