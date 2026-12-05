// Spike (OFFLINE): unit-test the pnpm/cmd-shim bin unwrap parser.
//
// pnpm installs a package's bin as a `#!/bin/sh` cmd-shim (an `exec node
// "<…>/foo.js" "$@"` wrapper) instead of the POSIX symlink-to-the-.js that npm
// uses. Our synchronous loader can't run shell, so runMain() unwraps the shim to
// the .js it execs (packages/runtime/module.js `resolveCmdShim` →
// `parseShellShimTarget`). Regression guard for the "SyntaxError: missing )
// after argument list" crash when the shim was (wrongly) compiled as JavaScript.
//
// The shim also exports NODE_PATH (pnpm's hoisted node_modules/.pnpm/node_modules)
// before its exec, and runMain() applies that too: the last section runs a shim in
// the VM and reads process.env.NODE_PATH from the program it wraps.
//
//   run:  node scripts/spike-cmd-shim.mjs   (offline; the last section boots the Wasm VFS)
import { parseShellShimTarget, parseShellShimNodePath } from "../packages/runtime/module.js";
import { bootSpikeKernel, writeProject } from "./lib/spike-harness.mjs";

let pass = 0;
let fail = 0;
function check(label, got, want) {
  const ok = got === want;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}  ->  ${JSON.stringify(got)}`);
  if (ok) pass++;
  else {
    fail++;
    console.log(`       expected ${JSON.stringify(want)}`);
  }
}

// The exact POSIX shim pnpm v9 writes for a bin (two exec branches, $basedir).
const PNPM_VITE_SHIM = `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")

case \`uname\` in
    *CYGWIN*) basedir=\`cygpath -w "$basedir"\`;;
esac

if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/../vite/bin/vite.js" "$@"
else
  exec node  "$basedir/../vite/bin/vite.js" "$@"
fi
`;

console.log("── parseShellShimTarget ──");
// pnpm's real shim → the wrapped vite.js (with $basedir still un-expanded).
check("pnpm vite shim", parseShellShimTarget(PNPM_VITE_SHIM), "$basedir/../vite/bin/vite.js");
// .cjs / .mjs targets are unwrapped too.
check(
  "bare exec node target.cjs",
  parseShellShimTarget("#!/bin/sh\nexec node  \"$basedir/../foo/bin/cli.cjs\" \"$@\"\n"),
  "$basedir/../foo/bin/cli.cjs",
);
check(
  "bash wrapper .mjs",
  parseShellShimTarget("#!/usr/bin/env bash\nexec node \"$basedir/x.mjs\" \"$@\"\n"),
  "$basedir/x.mjs",
);
// A real node bin is NOT a shim — leave it for the JS compiler.
check("node env bin", parseShellShimTarget("#!/usr/bin/env node\nconsole.log(1)\n"), null);
check("node abs bin", parseShellShimTarget("#!/usr/local/bin/node\nrequire('x')\n"), null);
// Non-shebang / non-shell / no .js target → null.
check("no shebang", parseShellShimTarget("exec node foo.js\n"), null);
check("python shebang", parseShellShimTarget("#!/usr/bin/python\nprint(1)\n"), null);
check("shell but no js target", parseShellShimTarget("#!/bin/sh\necho hello\n"), null);
check("non-string", parseShellShimTarget(null), null);

// The shim pnpm 10+ writes: NODE_PATH exported before the exec, alone when it was
// unset and ahead of the caller's otherwise.
const PNPM_NUXT_SHIM = `#!/bin/sh
basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")

case \`uname\` in
    *CYGWIN*) basedir=\`cygpath -w "$basedir"\`;;
esac

if [ -z "$NODE_PATH" ]; then
  export NODE_PATH="/app/node_modules/.pnpm/nuxt@4.7.0/node_modules/nuxt/bin/node_modules:/app/node_modules/.pnpm/node_modules"
else
  export NODE_PATH="/app/node_modules/.pnpm/nuxt@4.7.0/node_modules/nuxt/bin/node_modules:/app/node_modules/.pnpm/node_modules:$NODE_PATH"
fi
if [ -x "$basedir/node" ]; then
  exec "$basedir/node"  "$basedir/../tool/bin/tool.js" "$@"
else
  exec node  "$basedir/../tool/bin/tool.js" "$@"
fi
`;

console.log("── parseShellShimNodePath ──");
check(
  "pnpm shim with NODE_PATH",
  parseShellShimNodePath(PNPM_NUXT_SHIM),
  "/app/node_modules/.pnpm/nuxt@4.7.0/node_modules/nuxt/bin/node_modules:/app/node_modules/.pnpm/node_modules",
);
check("pnpm v9 shim without NODE_PATH", parseShellShimNodePath(PNPM_VITE_SHIM), null);
check("node bin", parseShellShimNodePath('#!/usr/bin/env node\nprocess.env.NODE_PATH = "x"\n'), null);

console.log("── NODE_PATH in the VM ──");
const { kernel, out } = await bootSpikeKernel();
writeProject(kernel, "/app", {
  "node_modules/.bin/tool": PNPM_NUXT_SHIM,
  "node_modules/tool/bin/tool.js":
    "console.log('NODE_PATH=' + process.env.NODE_PATH);\n" +
    "let hoisted; try { hoisted = require('hoisted'); } catch (e) { hoisted = e.code; }\n" +
    "console.log('HOISTED=' + hoisted);\n",
  // Only pnpm's hoisted directory has it, as with a peer such as @nuxt/ui's tailwindcss.
  "node_modules/.pnpm/node_modules/hoisted/index.js": "module.exports = 'found';\n",
  "lib/extra/index.js": "module.exports = 'from NODE_PATH';\n",
  "plain.js": "let r; try { r = require('extra'); } catch (e) { r = e.code; } console.log('PLAIN=' + r);\n",
});
async function nodePathSeen(env) {
  const before = out.length;
  const pid = kernel.launch("node", ["/app/node_modules/.bin/tool"], { cwd: "/app", env: { HOME: "/home/user", PATH: "/bin", ...env } });
  await new Promise((resolve) => { kernel.procs.get(pid).onExit = resolve; });
  const m = out.slice(before).join("").match(/NODE_PATH=(.*)/);
  return m ? m[1] : null;
}
const SHIM_NODE_PATH = "/app/node_modules/.pnpm/nuxt@4.7.0/node_modules/nuxt/bin/node_modules:/app/node_modules/.pnpm/node_modules";
check("unset NODE_PATH -> the shim's", await nodePathSeen({}), SHIM_NODE_PATH);
check("set NODE_PATH -> the shim's, then the caller's", await nodePathSeen({ NODE_PATH: "/opt/lib" }), SHIM_NODE_PATH + ":/opt/lib");

// Node reads NODE_PATH at startup and searches it for a bare require() after the
// node_modules chain. Setting the variable is not enough on its own: the module
// system has to read it again once the shim's export is applied.
async function seen(script, tag, env = {}) {
  const before = out.length;
  const pid = kernel.launch("node", [script], { cwd: "/app", env: { HOME: "/home/user", PATH: "/bin", ...env } });
  await new Promise((resolve) => { kernel.procs.get(pid).onExit = resolve; });
  const m = out.slice(before).join("").match(new RegExp(tag + "=(.*)"));
  return m ? m[1] : null;
}
check("the shimmed program require()s a package only NODE_PATH reaches", await seen("/app/node_modules/.bin/tool", "HOISTED"), "found");
check("a plain program finds one in its own NODE_PATH", await seen("/app/plain.js", "PLAIN", { NODE_PATH: "/app/lib" }), "from NODE_PATH");
check("…and does not without it", await seen("/app/plain.js", "PLAIN"), "MODULE_NOT_FOUND");

const ok = fail === 0;
console.log(`\nRESULT: ${ok ? `PASS — ${pass} cases` : `FAIL — ${fail}/${pass + fail} cases`}`);
process.exit(ok ? 0 : 1);
