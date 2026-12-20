// Spike (NET, host npm only): the SDK's public types compile in a CONSUMER's
// program, across the TypeScript and @types/node versions consumers actually use.
//
// The SDK's own typecheck uses `types: []` and one TypeScript, so it cannot see a
// type that depends on the consumer's environment. `OutputStream` is such a type:
// the global ReadableStream it builds on is the DOM's or @types/node's, and their
// async iterators differ between TypeScript and Node versions. That shipped broken
// twice in a row:
//
//   - an interface overriding `[Symbol.asyncIterator]` failed with @types/node 26
//     (TS2430: Node 26's iterator also requires Symbol.asyncDispose);
//   - dropping the override (#111) broke `for await (const chunk of proc.output)`
//     on TypeScript 5.x without the DOM.AsyncIterable lib (TS2504), which is the
//     usage the README shows.
//
// Each fix was checked against the matrix its author had in mind and was green
// there. This spike runs the whole matrix: TypeScript 5.9 / 6.0 / 7, with and
// without @types/node 26, with and without the async-iterable DOM lib. The
// consumer file imports the SDK SOURCE, so no build is needed.
//
// It installs the compilers with the host's npm into a cache dir (reused when the
// versions match), which is why it is net-tier.
//
//   run:  node scripts/spike-sdk-consumer-types.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SDK_INDEX = path.join(ROOT, "packages/core/src/index.ts");

// alias -> npm spec. Aliases let three majors live in one node_modules.
const COMPILERS = {
  ts5: "npm:typescript@~5.9.0",
  ts6: "npm:typescript@~6.0.0",
  ts7: "npm:typescript@^7.0.0",
};
const NODE_TYPES = "@types/node@^26.0.0";

const DEPS = { ...COMPILERS, "@types/node": NODE_TYPES.slice("@types/node@".length) };
const CACHE = path.join(os.tmpdir(), "vv-sdk-consumer-types");

let failed = 0;
const ok = (cond, msg, detail) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) {
    failed++;
    if (detail) console.log("      " + detail.trim().split("\n").join("\n      "));
  }
};

// ---- install (reused when the dependency set is unchanged) ------------------
const stamp = JSON.stringify(DEPS);
const stampFile = path.join(CACHE, ".deps");
if (!fs.existsSync(stampFile) || fs.readFileSync(stampFile, "utf8") !== stamp) {
  fs.rmSync(CACHE, { recursive: true, force: true });
  fs.mkdirSync(CACHE, { recursive: true });
  fs.writeFileSync(path.join(CACHE, "package.json"), JSON.stringify({ private: true, dependencies: DEPS }, null, 2));
  console.log("installing " + Object.values(DEPS).join(", ") + " …");
  const r = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"], {
    cwd: CACHE,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (r.status !== 0) {
    console.error(r.stdout + r.stderr);
    console.error("✗ npm install failed");
    process.exit(1);
  }
  fs.writeFileSync(stampFile, stamp);
}

// ---- the consumer -----------------------------------------------------------
// What a consumer writes, per the README: iterate the merged output, drain a
// stream with text(), and hand an OutputStream on as a plain ReadableStream.
const work = fs.mkdtempSync(path.join(os.tmpdir(), "vv-sdk-consumer-"));
fs.writeFileSync(
  path.join(work, "use.ts"),
  `import type { OutputStream, VivariProcess } from ${JSON.stringify(SDK_INDEX)};

export async function drain(proc: VivariProcess): Promise<string> {
  let all = "";
  for await (const chunk of proc.output) all += chunk;
  const err: OutputStream = proc.stderr;
  const plain: ReadableStream<string> = err;
  void plain;
  return all + (await proc.stdout.text());
}
`,
);

const LIBS = {
  "dom": ["es2022", "dom", "dom.iterable"],
  "dom+async": ["es2022", "dom", "dom.iterable", "dom.asynciterable"],
};
const TYPES = { "no node types": [], "@types/node 26": ["node"] };

try {
  for (const alias of Object.keys(COMPILERS)) {
    const pkg = JSON.parse(fs.readFileSync(path.join(CACHE, "node_modules", alias, "package.json"), "utf8"));
    console.log(`\nTypeScript ${pkg.version}`);
    const tsc = path.join(CACHE, "node_modules", alias, "bin", "tsc");
    for (const [libName, lib] of Object.entries(LIBS)) {
      for (const [typesName, types] of Object.entries(TYPES)) {
        fs.writeFileSync(
          path.join(work, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              strict: true,
              skipLibCheck: true,
              noEmit: true,
              target: "es2022",
              module: "esnext",
              moduleResolution: "bundler",
              allowImportingTsExtensions: true,
              lib,
              types,
              // Resolve @types/node from the install, not from the repo.
              typeRoots: [path.join(CACHE, "node_modules", "@types")],
            },
            files: ["use.ts"],
          }),
        );
        const r = spawnSync(process.execPath, [tsc, "-p", work], { encoding: "utf8" });
        const errors = (r.stdout + r.stderr).split("\n").filter((l) => /error TS\d+/.test(l)).join("\n");
        ok(r.status === 0, `lib ${libName}, ${typesName}`, errors || r.stdout + r.stderr);
      }
    }
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

console.log(failed ? `\n✗ ${failed} combination(s) failed` : "\n✓ sdk-consumer-types");
process.exit(failed ? 1 : 0);
