// A synchronous CommonJS module system — the whole reason brick #1 exists.
//
// `require()` is inherently synchronous in Node: it reads the file, compiles it,
// and returns `module.exports` right away. We can only do that in the browser
// because reads go through the sync bridge (Atomics.wait). Resolution follows
// Node's algorithm: core builtins, relative/absolute paths (with .js/.json and
// directory/index/package.json "main"), and bare specifiers walked up through
// node_modules.

import { transpileEsm, transpileEsmLive, esmBindingImportSpecs, rewriteCjsDynamicImport } from "./esm.js";
import { fileUrlSpecifierToPath } from "./file-url.js";
import { maybePatchEsbuildInProcess } from "./esbuild-inproc-patch.js";
import { maybePatchPnpmStoreAliases } from "./toolchain-shims.js";
import { maybePatchLibsqlNative } from "./libsql-patch.js";
import { maybeTranspileTypeScript, findTsconfigCompilerOptions, jsxOptionsFromTsconfig } from "./typescript-transform.js";
// The native-addon message. It is in builtins/ next to the rest of the
// "impossible in a browser, here is what to use instead" catalogue, and that file
// imports nothing, so the loader pays only for the strings.
import { nativeAddonError } from "./builtins/bun-unsupported.js";
// Bun.plugin's RUNTIME hooks. Both seams below are one boolean read until a
// process actually calls Bun.plugin(), which no plain `node` process does.
import { bunPluginsActive, bunPluginResolve, bunPluginLoad } from "./builtins/bun-build.js";
import { HTMLBundle } from "./builtins/bun-html.js";

// Captured at import time so a guest that reassigns `globalThis.eval` cannot get
// between the loader and the modules it compiles. (The runtime does wrap the global
// `Function` — to redirect dynamic import() inside escape-hatch bodies like
// piscina's `new Function('s','return import(s)')` — and module wrappers must never
// go through that; they already had their imports rewritten.)
const RealEval = eval;

// Compile a module wrapper so that STACK FRAMES NAME THE USER'S FILE.
//
// `new Function(params, body)` produces an anonymous script, which is why every
// guest frame used to read
//
//   at f (eval at compile (…/packages/runtime/module.js:585:11), <anonymous>:3:21)
//
// naming OUR loader and hiding theirs. V8 takes the name from a `//# sourceURL`
// comment, but only on a script it parses as a whole — there is no way to attach
// one through the Function constructor, whose body is spliced into a synthesised
// `function anonymous(…) {\n … \n}` (a fixed but unreportable two-line offset).
//
// So we build the wrapper as a source text and hand it to INDIRECT eval, which
// parses it as a script and honours the directive. `(0, RealEval)` is what makes it
// indirect: the body then evaluates in global scope with no access to any binding
// in here, exactly like a Function-constructed body. Nothing else about the
// wrapper's semantics changes, and the CSP requirement is unchanged (both forms
// need `unsafe-eval`).
//
// The header is deliberately kept on the SAME LINE as the body's first character:
// that is what makes reported line numbers equal the file's own line numbers,
// which is the whole point. The cost is that a COLUMN on line 1 is shifted right
// by the header's width; lines 2+ are exact in both axes. Worth it — a wrong line
// sends you to the wrong code, a wrong column on one line does not.
function compileWrapper(params, body, filename, wantAsync) {
  const head = (wantAsync ? "(async function (" : "(function (") + params.join(", ") + ") {";
  // `\n` before the directive so a body ending in a line comment cannot eat it.
  const text = head + body + "\n})\n//# sourceURL=" + sourceUrlFor(filename);
  const fn = (0, RealEval)(text);
  // A body with an unbalanced `}` can close the wrapper early and leave eval
  // returning whatever the trailing garbage evaluated to. The Function constructor
  // reported that as a SyntaxError; keep reporting it as one, or the failure
  // resurfaces much later as "wrapper.call is not a function".
  if (typeof fn !== "function") throw new SyntaxError("Unexpected end of input");
  return fn;
}

// Stack frames should carry the same URL shape the debugger registers scripts under
// (see toUrl in debugger.js), so a frame and a breakpoint agree on one identity.
// The wrapper parameter lists. See the long note at the compile site in compile()
// for why ESM gets __oc_-prefixed names and CJS gets the classic five.
const ESM_PARAMS = ["__oc_exports", "__oc_require", "__oc_module"];
const CJS_PARAMS = ["exports", "require", "module", "__filename", "__dirname"];

function sourceUrlFor(filename) {
  if (/^[a-z]+:\/\//i.test(filename)) return filename;
  // A sourceURL runs to end-of-line, so a newline in the path would truncate the
  // directive and silently re-anonymise the script.
  const clean = String(filename).replace(/[\r\n]/g, "");
  return clean.startsWith("/") ? "file://" + clean : "file:///" + clean;
}

// The other direction — a file: specifier back to a plain VFS path — and the reason
// it is one shared rule (./file-url.js) instead of a `slice("file://".length)` per call
// site: a HOST must never come back as a RELATIVE path. `"file:" + __filename` is
// `file://home/user/x` on Chrome/Windows (url/url_parse_file.cc takes its WIN32 branch
// for anything that is not `C:\` and not exactly three slashes), so a naive strip hands
// the loader "home/user/x", which resolves against nothing and silently loads the wrong
// file. Whatever a parser promoted goes back in front of the pathname, and the result
// always starts with "/". Only file: specifiers come through here — bare specifiers,
// relative paths and package.json subpath imports (`#foo`) must reach resolveFilename
// verbatim (a `#` is NOT a URL hash); the caller does that check.
// Exported for the offline unit test (scripts/spike-esm.mjs).
export function fromFileUrl(request) {
  const p = fileUrlSpecifierToPath(request);
  return p === null ? request : p;
}

// Pure: given a bin file's source, return the .js/.cjs/.mjs target token that a
// shell cmd-shim `exec`s (with pnpm's `$basedir` left un-expanded), or null when
// it isn't an unwrappable shell shim — a real `#!/usr/bin/env node` bin, a
// non-shell shebang, or no `.js` exec target. pnpm (and npm-on-Windows) install a
// package's bin as such a `#!/bin/sh` wrapper instead of the POSIX symlink npm
// uses; our loader can't run shell, so runMain unwraps it to the .js it runs.
// Exported for the offline unit test (scripts/spike-cmd-shim.mjs).
export function parseShellShimTarget(source) {
  if (typeof source !== "string" || !source.startsWith("#!")) return null;
  const nl = source.indexOf("\n");
  const shebang = source.slice(0, nl < 0 ? source.length : nl);
  if (/\bnode\b/.test(shebang)) return null; // real node bin — compile it as JS
  if (!/\b(sh|bash|dash)\b/.test(shebang)) return null; // only shell wrappers
  const m =
    source.match(/exec\s+(?:"[^"]*"|\S+)\s+"?([^"\s]+\.[cm]?js)"?/) ||
    source.match(/"?(\$basedir\/[^"\s]+\.[cm]?js)"?/);
  return (m && m[1]) || null;
}

// Pure: the NODE_PATH a pnpm cmd-shim exports before it execs its target (its
// `export NODE_PATH="…"` when NODE_PATH is unset, with `$basedir` left un-expanded),
// or null when the shim sets none. pnpm puts its hoisted `node_modules/.pnpm/node_modules`
// there, and tools that resolve through NODE_PATH, such as Tailwind's
// `@import "tailwindcss"` under a pnpm layout, find packages only through it.
// Exported for the offline unit test (scripts/spike-cmd-shim.mjs).
export function parseShellShimNodePath(source) {
  if (parseShellShimTarget(source) == null) return null;
  const m = source.match(/export\s+NODE_PATH="([^"$]*(?:\$basedir[^"$]*)*)"/);
  return m ? m[1] : null;
}

export function createModuleSystem({ fs, path, builtins, process, globals, nodeModules }) {
  const cache = Object.create(null);
  // Modules imported by a file: URL with a ?query or #hash, keyed by path + suffix (see load).
  const urlCache = Object.create(null);
  // The entry module (Node's `require.main` / `process.mainModule`). Set by
  // runMain; every require's `require.main` points at it.
  let mainModule = undefined;
  // Check the LIVE builtins object, not a snapshot: index.js finishes wiring it
  // (adds `module`, then every `node:`-prefixed alias) AFTER this system is
  // constructed, so a Set captured here would miss `node:module`/`node:fs`/... .
  const hasBuiltin = (request) => Object.prototype.hasOwnProperty.call(builtins, request);
  // Vendored modules the loader can serve lazily (e.g. `semver`) without eagerly
  // instantiating them for every process — resolved only when actually required.
  const hasLazyBuiltin = (request) => !!nodeModules && nodeModules.has(request);
  // A wasm N-API addon ships a matched set: the binding, the @napi-rs/wasm-runtime
  // host and the @emnapi/* halves are built together, and the bridge between the
  // host and emnapi is a private ABI, not a public API. We vendor only the host
  // (at 0.2.x, patched for our cooperative loop) and it normally wins as a
  // builtin — which silently mismatches any addon that brings a newer emnapi.
  // emnapi 2 is the break: its NodeEnv calls bridge.setLastError/deleteEnv, which
  // the 0.2.x bundle has never heard of, so the addon dies in instantiate. That is
  // every Vite 8 project, via rolldown >= 1.2.1.
  //
  // So hand an emnapi-2 addon the copy it installed, which is self-consistent by
  // construction, and leave everything else on the vendored host: emnapi-1 addons
  // (rspack, tailwind's oxide) are proven against it by their spikes, and their
  // newer hosts don't work here anyway — the threaded path hangs where the
  // vendored one takes the sync route.
  const emnapiMajor = (fromDir) => {
    for (const nm of nodeModulesPaths(fromDir)) {
      const pkg = readPkg(path.join(nm, "@emnapi/runtime"));
      const major = pkg && typeof pkg.version === "string" ? parseInt(pkg.version, 10) : NaN;
      if (!Number.isNaN(major)) return major;
    }
    return 0;
  };

  function Module(id) {
    this.id = id;
    this.filename = id;
    this.exports = {};
    this.loaded = false;
    this.children = [];
    // Node exposes the module's node_modules lookup paths here. Real tools read it
    // — e.g. @nestjs/cli's getModulePaths() does `module.paths.slice(...)` to build
    // the `paths` for require.resolve('typescript', {paths}); a missing array threw
    // and surfaced as "TypeScript could not be found". Filled in load().
    this.paths = [];
  }

  const isFile = (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  // Resolution order: JS/JSON first (so a compiled `.js` shadows its `.ts` source
  // when both exist — matching tsc/Node output layouts), then the TS/JSX
  // extensions Bun resolves natively. TS files are transpiled at compile() time.
  const EXTS = [".js", ".mjs", ".cjs", ".json", ".ts", ".tsx", ".mts", ".cts", ".jsx"];
  const tryExtensions = (p) => {
    if (isFile(p)) return p;
    for (const ext of EXTS) if (isFile(p + ext)) return p + ext;
    return null;
  };

  const loadIndex = (dir) => {
    for (const ext of EXTS) {
      const f = path.join(dir, "index" + ext);
      if (isFile(f)) return f;
    }
    return null;
  };

  const readPkg = (dir) => {
    const p = path.join(dir, "package.json");
    if (!isFile(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    } catch {
      return null;
    }
  };

  // package.json "exports"/"imports" condition resolution. Everything in this
  // runtime is loaded through require() (ESM is transpiled to CJS at load), so we
  // resolve like Node's require(): "node"/"require" first, then "default", and
  // only fall to "import" last. Putting "default" ahead of "import" matters for
  // dual packages that omit a "require" key but ship a CJS "default" (e.g.
  // tslib: { module, import: <esm>, default: <cjs> }) — require() must land on
  // the CJS default, not the ESM import.
  //
  // Node stops at the first matching condition and fails when that file is
  // missing. Packages shipped as pruned, ESM-only copies keep the CJS target in
  // "main"/"require" after removing it from the tarball (nitro's traced
  // dist/node_modules: defu declares lib/defu.cjs but only ships dist/defu.mjs),
  // so a single pick makes an installed package unloadable. Collect every
  // candidate in condition order and take the first that exists; loading the ESM
  // build is safe because this runtime transpiles ESM to CJS at load.
  const EXPORT_CONDITIONS = ["node", "require", "default", "import"];
  // A bun process also matches "bun", ahead of the rest, as real Bun does. Packages
  // written for Bun point it at their TypeScript source and "node" at a build; Hamur
  // does, and its plugins import `hamur/kit` from a bun process, so reading "node"
  // there loaded the dist copy beside the source copy the app already had: two
  // instances of one module, and `useHamur()` failing in the one with no context.
  const BUN_EXPORT_CONDITIONS = ["bun", ...EXPORT_CONDITIONS];
  function conditionTargets(val, out = []) {
    if (typeof val === "string") {
      out.push(val);
    } else if (Array.isArray(val)) {
      for (const v of val) conditionTargets(v, out);
    } else if (val && typeof val === "object") {
      for (const c of globalThis.Bun ? BUN_EXPORT_CONDITIONS : EXPORT_CONDITIONS) {
        if (Object.prototype.hasOwnProperty.call(val, c)) conditionTargets(val[c], out);
      }
    }
    return out;
  }
  // The wildcard branch below rewrites "*" per request, so it still needs a
  // single target; the first candidate is the same one the old picker returned.
  function pickCondition(val) {
    return conditionTargets(val)[0] ?? null;
  }

  function resolveExports(pkgDir, exportsField, sub) {
    let candidates = [];
    if (typeof exportsField === "string" || Array.isArray(exportsField)) {
      if (sub === ".") candidates = conditionTargets(exportsField);
    } else if (exportsField && typeof exportsField === "object") {
      const keys = Object.keys(exportsField);
      const isSubpathMap = keys.some((k) => k.startsWith("."));
      if (isSubpathMap) {
        if (Object.prototype.hasOwnProperty.call(exportsField, sub)) {
          candidates = conditionTargets(exportsField[sub]);
        } else {
          for (const k of keys) {
            if (k.endsWith("/*")) {
              const pre = k.slice(0, -1);
              if (sub.startsWith(pre)) {
                const t = pickCondition(exportsField[k]);
                if (t) {
                  candidates = [t.replace("*", sub.slice(pre.length))];
                  break;
                }
              }
            }
          }
        }
      } else if (sub === ".") {
        candidates = conditionTargets(exportsField);
      }
    }
    for (const target of candidates) {
      const full = path.join(pkgDir, target);
      const resolved = tryExtensions(full) || (isFile(full) && full) || null;
      if (resolved) return resolved;
    }
    return null;
  }

  function splitBare(request) {
    const parts = request.split("/");
    let name;
    let rest;
    if (request[0] === "@") {
      name = parts.slice(0, 2).join("/");
      rest = parts.slice(2);
    } else {
      name = parts[0];
      rest = parts.slice(1);
    }
    return { name, sub: rest.length ? "./" + rest.join("/") : "." };
  }

  function loadAsDirectory(dir) {
    const pkg = readPkg(dir);
    if (pkg) {
      if (pkg.exports) {
        const r = resolveExports(dir, pkg.exports, ".");
        if (r) return r;
      }
      // "main" first (the CJS entry require() wants), then "module" (the ESM one
      // bundlers use): a pruned, ESM-only copy can keep a "main" whose file was
      // removed, leaving "module" as the only entry that exists on disk.
      for (const field of [pkg.main, pkg.module]) {
        if (typeof field !== "string") continue;
        const target = path.join(dir, field);
        const resolved = tryExtensions(target) || loadIndex(target);
        if (resolved) return resolved;
      }
    }
    return loadIndex(dir);
  }

  function nodeModulesPaths(fromDir) {
    const dirs = [];
    let cur = fromDir;
    for (;;) {
      if (path.basename(cur) !== "node_modules") dirs.push(path.join(cur, "node_modules"));
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return dirs;
  }

  // The directories NODE_PATH names, which Node searches for a bare specifier after
  // the node_modules chain (Module._initPaths, read once at startup). pnpm's .bin shim
  // exports one (its hoisted node_modules/.pnpm/node_modules) before it execs the bin,
  // and runMain applies that export, then reads the paths again as the exec'd process
  // would. Node also adds ~/.node_modules, ~/.node_libraries and <prefix>/lib/node;
  // nothing installs there in the VM, and every one would be a lookup on each miss.
  // One divergence: Node's ESM resolver ignores NODE_PATH, and here import and require
  // share this resolver, so an `import` of such a package succeeds where Node's throws.
  let globalPaths = [];
  function initPaths() {
    const raw = process && process.env ? process.env.NODE_PATH : "";
    globalPaths = typeof raw === "string" && raw ? raw.split(":").filter(Boolean).map((p) => path.resolve(p)) : [];
    if (typeof Module === "function") Module.globalPaths = globalPaths.slice();
    return globalPaths;
  }

  // package.json "imports" (subpath imports, specifiers starting with '#'). They
  // resolve against the package scope (nearest package.json) of the importing
  // file, honouring the same conditions as "exports". Targets may be relative
  // paths or bare specifiers (which resolve normally). Used e.g. by Vite's
  // `#module-sync-enabled` -> ./misc/{true,false}.js condition switch.
  function resolveImports(request, fromDir) {
    let cur = fromDir;
    for (;;) {
      const pkg = readPkg(cur);
      if (pkg) {
        if (pkg.imports && typeof pkg.imports === "object") {
          let target = null;
          if (Object.prototype.hasOwnProperty.call(pkg.imports, request)) {
            target = pickCondition(pkg.imports[request]);
          } else {
            for (const k of Object.keys(pkg.imports)) {
              if (k.endsWith("/*")) {
                const pre = k.slice(0, -1);
                if (request.startsWith(pre)) {
                  const t = pickCondition(pkg.imports[k]);
                  if (t) {
                    target = t.replace("*", request.slice(pre.length));
                    break;
                  }
                }
              }
            }
          }
          if (target) {
            if (target.startsWith("./") || target.startsWith("../") || target.startsWith("/")) {
              const full = path.resolve(cur, target);
              const r = tryExtensions(full) || (isFile(full) ? full : null);
              if (r) return r;
            } else {
              return resolveFilename(target, cur).id; // bare specifier target
            }
          }
        }
        break; // stop at the first (nearest) package scope, like Node
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  function importsModuleInProgress(esmSrc, fromDir) {
    for (const spec of esmBindingImportSpecs(esmSrc)) {
      let r;
      try {
        r = resolveFilename(spec, fromDir);
      } catch {
        continue;
      }
      if (r && !r.builtin) {
        const m = cache[r.id];
        if (m && !m.loaded) return true;
      }
    }
    return false;
  }

  function resolveFilename(request, fromDir) {
    // Any file: specifier, not just "file://": `file:/home/user/x` is the same URL
    // with one slash, and Node accepts it as a dynamic import.
    if (request.startsWith("file:")) request = fromFileUrl(request);
    // Bun.plugin onResolve. It runs BEFORE builtin resolution, which is Bun's
    // order and the only useful one: a plugin that redirects `node:fs` or shadows
    // a package name has to be able to win against what is already there.
    if (bunPluginsActive()) {
      const hooked = bunPluginResolve(request, fromDir);
      if (hooked) return { builtin: false, id: hooked };
    }
    const overridable = request === "@napi-rs/wasm-runtime" && emnapiMajor(fromDir) >= 2;
    if (!overridable) {
      if (hasBuiltin(request)) return { builtin: true, id: request };
      if (hasLazyBuiltin(request)) return { builtin: true, id: request };
    }

    if (request[0] === "#") {
      const r = resolveImports(request, fromDir);
      if (r) return { builtin: false, id: r };
      const err = new Error(`Cannot find package import '${request}' from '${fromDir}'`);
      err.code = "MODULE_NOT_FOUND";
      throw err;
    }

    let resolved = null;
    // Node treats "." and ".." (bare, no slash) as relative too — e.g.
    // `require('.')` loads the current directory's index/main. They don't match a
    // startsWith('./') check, so handle them explicitly or they'd fall through to
    // the node_modules branch and look for a package literally named "." (npm's
    // @sigstore/tuf does `require('.')`).
    if (
      request === "." ||
      request === ".." ||
      request.startsWith("/") ||
      request.startsWith("./") ||
      request.startsWith("../")
    ) {
      const base = path.resolve(fromDir, request);
      resolved = tryExtensions(base) || loadAsDirectory(base);
    } else {
      const { name, sub } = splitBare(request);
      for (const nm of globalPaths.length ? nodeModulesPaths(fromDir).concat(globalPaths) : nodeModulesPaths(fromDir)) {
        const pkgDir = path.join(nm, name);
        const pkg = readPkg(pkgDir);
        if (pkg && pkg.exports) {
          const r = resolveExports(pkgDir, pkg.exports, sub);
          if (r) {
            resolved = r;
            break;
          }
        }
        const base = sub === "." ? pkgDir : path.join(pkgDir, sub.slice(2));
        resolved = tryExtensions(base) || loadAsDirectory(base);
        if (resolved) break;
      }
    }

    if (!resolved) {
      // Nothing installed — fall back to the vendored copy.
      if (overridable && (hasBuiltin(request) || hasLazyBuiltin(request)))
        return { builtin: true, id: request };
      const err = new Error(`Cannot find module '${request}' from '${fromDir}'`);
      err.code = "MODULE_NOT_FOUND";
      throw err;
    }
    return { builtin: false, id: resolved };
  }

  // Node resolves a module's path through symlinks to its realpath by default
  // (preserveSymlinks=false), so `__dirname` / `import.meta.url` / relative
  // requires resolve from the file's REAL location. This matters for
  // node_modules/.bin shims: `.bin/vite` is a symlink to `../vite/bin/vite.js`,
  // and the bin does `import('../dist/node/cli.js')` — which only resolves if the
  // entry's dirname is `vite/bin`, not `.bin`. Fall back to the given path if the
  // fs has no realpath or the path doesn't exist.
  const realpath = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };

  function makeRequire(fromDir) {
    // Route through Module._load / Module._resolveFilename (rather than calling
    // `load`/`resolveFilename` directly) so tools that monkey-patch those seams
    // — ts-node, tsx, jest, proxyquire, module-alias — actually intercept every
    // require, exactly as they do in Node.
    const parent = { filename: path.join(fromDir, "__oc_require__") };
    const require = (request) => Module._load(request, parent, false);
    // Honor require.resolve(request, { paths: [...] }) — Node resolves as if
    // required from each given dir, in order (used by @nestjs/cli to find the
    // project's typescript). Falls back to this module's own dir.
    require.resolve = (request, options) => Module._resolveFilename(request, parent, false, options);
    require.cache = cache;
    // Live view of the entry module: it's set during runMain AFTER the entry
    // begins compiling, so a static snapshot here would read undefined for the
    // very module that needs `require.main === module` to be true.
    Object.defineProperty(require, "main", { configurable: true, enumerable: true, get: () => mainModule });
    require.extensions = Module._extensions;
    return require;
  }

  function load(request, fromDir) {
    const r = resolveFilename(request, fromDir);
    if (r.builtin) {
      if (Object.prototype.hasOwnProperty.call(builtins, r.id)) return builtins[r.id];
      return nodeModules.require(r.id); // lazy vendored module (loader-cached)
    }

    const filename = realpath(r.id); // canonicalize symlinks (see realpath above)
    // Node's ESM loader keys a module by its whole URL, so `import(url + "?t=2")`
    // evaluates the file again: c12/@nuxt/kit reload nuxt.config that way. Such a
    // file: URL gets its own instance here too; a plain path keeps `cache`.
    const suffix = request.startsWith("file:") ? (/[?#].*$/.exec(request) || [""])[0] : "";
    const store = suffix ? urlCache : cache;
    const key = filename + suffix;
    if (store[key]) return store[key].exports;

    const module = new Module(filename);
    module.paths = nodeModulesPaths(path.dirname(filename));
    store[key] = module;
    let ok = false;
    try {
      compile(module, filename);
      ok = true;
    } finally {
      if (!ok) delete store[key];
    }
    module.loaded = true;
    return module.exports;
  }

  // JSX lowering options for a given file, from the nearest tsconfig.json
  // (cached per directory). The default depends on who is running the file: a
  // bun process gets Bun's automatic runtime unless tsconfig says `"jsx":
  // "react"`, a node process stays classic unless tsconfig asks for
  // react-jsx. See jsxOptionsFromTsconfig for the measurements.
  const _tsconfigCache = new Map();
  const tsconfigHost = {
    readFile: (p) => fs.readFileSync(p, "utf8"),
    isFile,
    dirname: path.dirname,
    join: path.join,
  };
  function jsxOptionsFor(filename) {
    const dir = path.dirname(filename);
    let co = _tsconfigCache.get(dir);
    if (co === undefined) {
      try { co = findTsconfigCompilerOptions(dir, tsconfigHost); } catch { co = null; }
      _tsconfigCache.set(dir, co);
    }
    const env = (globalThis.process && globalThis.process.env) || {};
    return jsxOptionsFromTsconfig(co, { bun: !!globalThis.Bun, production: env.NODE_ENV === "production" });
  }

  function compile(module, filename, providedSource) {
    // A `.node` file is a compiled native addon — machine code, not JavaScript.
    // The check has to be HERE, at the top of compile(), and not only on
    // Module._extensions['.node']: `load()` calls compile() directly, so the
    // extension table is consulted by tools that reach for it but never by our own
    // require path. Without this, the read below pulled the binary in as UTF-8
    // text and the wrapper compile reported `SyntaxError: Invalid or unexpected
    // token` — a parse error about a file that was never source, naming a `.node`
    // path most people have never heard of, on the most common hard failure a real
    // Node project meets in the browser. See builtins/bun-unsupported.js for the
    // message and the substitution map it carries.
    if (path.extname(filename) === ".node") throw nativeAddonError(filename);
    // Bun's HTML import: under `bun`, `import page from "./index.html"` is an
    // HTMLBundle that Bun.serve knows how to serve (builtins/bun-html.js). Under
    // node the file is still compiled as JavaScript and fails the way Node does.
    if (globalThis.Bun && providedSource == null && path.extname(filename) === ".html") {
      module.exports = new HTMLBundle(filename);
      return;
    }
    // Bun.plugin onLoad. The hook owns the bytes for a path it matches, including
    // for a virtual module in its own namespace (which has no file behind it at
    // all). bun-build.js does the Bun loader -> JavaScript conversion, so this
    // seam keeps exactly one concept: source text for a filename.
    let pluginLoaded = false;
    if (providedSource == null && bunPluginsActive()) {
      const hooked = bunPluginLoad(filename);
      if (hooked != null) { providedSource = hooked; pluginLoaded = true; }
    }
    // A plugin's result is already JavaScript (bun-build.js turned `loader: "json"`
    // into `module.exports = …`), so it must not be JSON.parse()d a second time
    // just because the path happens to end in .json.
    if (!pluginLoaded && path.extname(filename) === ".json") {
      const txt = providedSource != null ? providedSource : fs.readFileSync(filename, "utf8");
      module.exports = JSON.parse(txt);
      return;
    }
    let source = providedSource != null ? providedSource : fs.readFileSync(filename, "utf8");
    if (source.charCodeAt(0) === 0xfeff) source = source.slice(1); // strip BOM
    if (source.startsWith("#!")) source = "//" + source.slice(2); // neutralize shebang

    // Transparent in-process esbuild service: rewrite esbuild-wasm's lib/main.js
    // so its Go service runs in this thread instead of spawning a child whose
    // stdio pipe deadlocks under a worker pool. No-op for everything else. This
    // replaces the old per-project scripts/vv-ng.mjs patch (see
    // esbuild-inproc-patch.js).
    const esbPatched = maybePatchEsbuildInProcess(source, filename, fs, path);
    if (esbPatched != null) source = esbPatched;

    const pnpmPatched = maybePatchPnpmStoreAliases(source, filename);
    if (pnpmPatched != null) source = pnpmPatched;

    // libsql's native addon has no wasm32 build: give it node:sqlite's SQLite (see libsql-patch.js).
    const libsqlPatched = maybePatchLibsqlNative(source, filename);
    if (libsqlPatched != null) source = libsqlPatched;

    // Bun-style zero-config TypeScript/JSX: strip types + lower JSX synchronously
    // for `.ts`/`.tsx`/`.mts`/`.cts`/`.jsx` before the ESM pass sees the source.
    // A no-op (returns null) for plain JS and for `.ts` files that contain no
    // type syntax, so ordinary modules are untouched. See typescript-transform.js.
    const tsCompiled = maybeTranspileTypeScript(source, filename, jsxOptionsFor(filename));
    if (tsCompiled != null) source = tsCompiled;

    // Breakpoint-debugger instrumentation. When a debug session is attached
    // (index.js installs `globalThis.__vvDebugHook`), weave probes into the guest's
    // OWN source (node_modules excluded) on plain, line-preserving ECMAScript —
    // after the TS/JSX strip, before the ESM rewrite. The hook registers the script
    // (Debugger.scriptParsed) and returns the woven code; it self-heals to the
    // original source on any failure, so debugging never breaks a run. Zero cost
    // when no session is attached (one global read).
    const dh = globalThis.__vvDebugHook;
    if (dh && dh.shouldInstrument(filename)) {
      try {
        const woven = dh.instrument(source, filename, {
          isModule: /(^|[\n;])\s*(import|export)\b/.test(source),
        });
        if (typeof woven === "string" && woven.length) source = woven;
      } catch {
        /* leave source un-instrumented — that file just isn't breakpointable */
      }
    }

    // ESM support (#13): transpile import/export -> our synchronous CJS at load
    // time. `.cjs` is always CommonJS; everything else is scanned and rewritten
    // only if it actually uses module syntax (transpileEsm returns null for
    // plain CJS, so require/module.exports files are untouched).
    let isEsm = false;
    let esmSource = null; // pre-transpile ESM source, kept for the live-binding fallback
    if (path.extname(filename) !== ".cjs") {
      const esm = transpileEsm(source, filename, { lateBindingGuard: true });
      if (esm != null) {
        esmSource = source;
        source = esm;
        isEsm = true;
        // A back-edge of an import cycle: this module binds a name from a module
        // that is still evaluating (an ancestor on the require stack). The eager
        // snapshot would read it in its TDZ, and the retry below would then run the
        // module a SECOND time in a fresh scope, while cycle partners that already
        // took this module's hoisted functions from the aborted first run keep
        // calling those, whose imports never initialise (Hamur's typegen.ts:
        // "Cannot access 'doorRoots' before initialization", from a function a
        // partner held). Real ESM reads such bindings lazily, so start live here
        // and never run an attempt that can abort halfway.
        if (importsModuleInProgress(esmSource, path.dirname(filename))) {
          const live = transpileEsmLive(esmSource, filename);
          if (live != null) source = live;
        }
      }
    }
    // Pure CJS still needs its dynamic `import()` routed through our loader (ESM
    // files got theirs rewritten above). Otherwise `await import('chalk')` in a
    // CommonJS module escapes to the host realm's native import(). See esm.js.
    if (!isEsm) {
      const rewritten = rewriteCjsDynamicImport(source, filename);
      if (rewritten != null) source = rewritten;
    }

    const dirname = path.dirname(filename);
    const require = makeRequire(dirname);

    // The classic CommonJS wrapper. Only the real wrapper params are injected;
    // Buffer/process/console/global/timers are true globals (set on globalThis by
    // the runtime), exactly like Node. Injecting them as params instead would make
    // a userland `const Buffer = require('buffer').Buffer` an "Identifier already
    // declared" SyntaxError.
    //
    // ESM modules get NONE of the CJS wrapper identifiers as their normal names:
    // real ES modules have no `require`/`__filename`/`__dirname`/`module`/`exports`
    // as free variables, and ESM code routinely binds those names itself —
    //   import { createRequire } from 'module';
    //   const require = createRequire(import.meta.url);
    //   import module from 'node:module';           // TS7's getExePath.js
    //   const __dirname = path.dirname(fileURLToPath(import.meta.url));
    // Injecting any of them as params would make those declarations throw
    // "Identifier already declared". So the transpiler's generated code refers to
    // EVERYTHING under an __oc_ prefix — __oc_require (import rewrites, __oc_import,
    // __oc_meta.resolve), __oc_exports, __oc_module — and we inject those here.
    // import.meta.url is provided via __oc_meta.
    //
    // Both lists are module-level constants because compileWrapper interpolates them
    // into the wrapper's header, and the header's width is what the line-1 column
    // offset costs — see compileWrapper.
    let wrapper;
    let isAsync = false;
    try {
      wrapper = isEsm
        ? compileWrapper(ESM_PARAMS, source, filename, false)
        : compileWrapper(CJS_PARAMS, source, filename, false);
    } catch (err) {
      // Top-level await: real ESM allows `await` at the module top level, but our
      // CJS wrapper is a plain (non-async) function, so `new Function` rejects the
      // parse. Recompile the ESM body as an AsyncFunction — the module then
      // evaluates to a Promise we thread through runMain()/run() (the entry) so the
      // top-level body can await while the loop pumps. Modern CLIs (e.g. Vite's
      // bin: `await import('node:inspector')`) need this. Only ESM can hit it; CJS
      // never legally has top-level await.
      //
      // We can't reliably sniff TLA from the error MESSAGE: `await x` at top level
      // parses `await` as an identifier, so the parser blames the NEXT token —
      // `SyntaxError: Unexpected identifier 'x'` — not the tidy "await is only valid…"
      // string. (@sveltejs/kit's core/sync/ts.js does `ts = (await import('ts')).default`
      // → after our import-rewrite `await __oc_import('ts')` → "Unexpected identifier
      // '__oc_import'".) So for ESM we just RETRY as an AsyncFunction on any compile
      // error: real TLA then compiles, and a genuine syntax error fails again and is
      // reported. The retry is error-path only, so there's no cost on the happy path.
      if (isEsm) {
        try {
          wrapper = compileWrapper(ESM_PARAMS, source, filename, true);
          isAsync = true;
        } catch (e2) {
          e2.message += ` (while compiling ${filename} [esm])`;
          throw e2;
        }
      } else {
        // The same retry, for a file that reached the CJS path only because it has
        // no import/export to detect. `transpileEsm` decides ESM-ness by SYNTAX, so
        // a script whose only module-level feature is a top-level await —
        //
        //   const input = await Bun.stdin.text();   // tools/uniq.ts, no imports
        //
        // looked like CommonJS, got the non-async wrapper, and failed with "await is
        // only valid in async functions and the top level bodies of modules", which
        // tells the author nothing they can act on. Bun runs that file, and so does
        // Node given `"type": "module"`.
        //
        // The CJS parameter names are kept rather than switching to the ESM wrapper,
        // so `require`/`module`/`exports`/`__filename` keep working alongside the
        // await — which is also what Bun does. A file that was simply mis-typed
        // fails this compile too, and the ORIGINAL error is what gets reported.
        try {
          wrapper = compileWrapper(CJS_PARAMS, source, filename, true);
          isAsync = true;
        } catch {
          // Compilation (parse) errors are otherwise anonymous ("<anonymous>"); name
          // the offending file + module kind so loader bugs are debuggable.
          err.message += ` (while compiling ${filename} [cjs])`;
          throw err;
        }
      }
    }
    // Run an ESM wrapper with the live-binding fallback: a circular import of a
    // const/class/singleton reads its source binding eagerly (`const X = m.X`), before
    // the source finished initialising → "Cannot access 'X' before initialization" (or,
    // for a name whose eager snapshot we dropped, "X is not defined"). Recompile THIS
    // module so imports become live bindings read lazily via `with(__oc_live)` and
    // re-run it ONCE. Only ESM, only when the throw looks like that, only if we still
    // have the source. The eager attempt threw in the prelude (before the body ran), so
    // re-running only re-defines the (configurable) export getters + re-runs cached
    // requires — no double body side effects. astro's runtime needs this (Fragment,
    // apiContextRoutesSymbol, AstroConfigSchema, globalContentLayer, telemetry, …).
    //
    // The same retry covers a snapshot that read `undefined` from a module that does
    // export the name (transpileEsm's lateBindingGuard). An async wrapper reports that
    // guard as a rejection, so it is thrown again here, where the retry can see it.
    const runEsm = () => {
      try {
        const ret = wrapper.call(module.exports, module.exports, require, module);
        if (isAsync && module.lateBinding) {
          ret.catch(() => {});
          throw new ReferenceError("an imported binding is not defined yet");
        }
        return ret;
      } catch (e) {
        // The flag only carries the guard's verdict to this catch; it is not module state.
        delete module.lateBinding;
        if (
          esmSource != null &&
          e instanceof ReferenceError &&
          /before initialization|is not defined/.test((e && e.message) || "")
        ) {
          const live = transpileEsmLive(esmSource, filename);
          if (live != null) {
            let w2;
            try {
              w2 = compileWrapper(ESM_PARAMS, live, filename, false);
              isAsync = false;
            } catch {
              w2 = compileWrapper(ESM_PARAMS, live, filename, true);
              isAsync = true;
            }
            return w2.call(module.exports, module.exports, require, module);
          }
        }
        throw e;
      }
    };
    // Debug aid: name the module whose TOP-LEVEL evaluation throws. Parse errors
    // already get the filename appended above, but a runtime throw during a
    // module's body (e.g. an ESM/CJS interop mismatch → `undefined.map`) is
    // otherwise anonymous in the stack. Gated so it's zero-cost in normal runs.
    if (process.env.VV_TRACE_MODULES) {
      try {
        if (isEsm) {
          const ret = runEsm();
          if (isAsync) module.evaluating = ret;
        } else {
          const ret = wrapper.call(module.exports, module.exports, require, module, filename, dirname);
          if (isAsync) module.evaluating = ret;
        }
      } catch (e) {
        try {
          process.stderr.write(`[vv-module-throw] ${filename}: ${(e && e.message) || e}\n`);
        } catch {}
        // process.stderr routes through the kernel asynchronously, so it's lost if
        // the worker crashes right after. Also prepend the throwing module's path
        // to the error message (once per module up the require chain) so the
        // synchronous worker-error line shows the full chain: `[outer] [inner] …`.
        try {
          if (e && typeof e === "object" && !e.__ocTraced) {
            e.__ocTraced = true;
            const tag = `[${filename}] `;
            if (typeof e.stack === "string") e.stack = tag + e.stack;
            e.message = tag + e.message;
          }
        } catch {}
        throw e;
      }
      return;
    }
    if (isEsm) {
      const ret = runEsm();
      // A top-level-await module evaluates to a Promise; expose it so the entry
      // (runMain) can await the top-level body. A synchronous ESM module — even one
      // compiled to an async wrapper — has already fully run by the time this
      // returns (an async function runs sync up to its first real await, and there
      // is none), so its exports are complete for require() callers.
      if (isAsync) module.evaluating = ret;
    } else {
      // A CJS-shaped file that needed the async wrapper (top-level await) also
      // evaluates to a Promise, and the entry has to be able to await it — same
      // contract as the ESM branch above.
      const ret = wrapper.call(module.exports, module.exports, require, module, filename, dirname);
      if (isAsync) module.evaluating = ret;
    }
  }

  // pnpm (and npm on Windows) install a package's bin as a SHELL cmd-shim — a
  // `#!/bin/sh` wrapper that `exec node "<…>/foo.js" "$@"` — instead of the POSIX
  // symlink-to-the-real-.js that npm uses. Our loader can't run shell, so if the
  // program is a shim, unwrap it to the .js it execs. Cheap: only extension-less
  // files (bins) are ever candidates, and we only read shell shebangs — a real
  // `#!/usr/bin/env node` bin returns null and is compiled as JS as before.
  function resolveCmdShim(file) {
    const ext = path.extname(file);
    // Only extension-less files (bins) are ever shims; skip obvious JS/JSON/native.
    if (ext === ".js" || ext === ".cjs" || ext === ".mjs" || ext === ".json" || ext === ".node") return null;
    let src;
    try {
      src = fs.readFileSync(file, "utf8");
    } catch {
      return null;
    }
    let target = parseShellShimTarget(src);
    if (!target) return null;
    // Expand pnpm's `$basedir` (= the shim's dir) and collapse `..` for the VFS.
    target = target.replace(/\$basedir/g, path.dirname(file));
    target = target.startsWith("/") ? path.resolve(target) : path.resolve(path.dirname(file), target);
    const nodePath = parseShellShimNodePath(src);
    return { target, nodePath: nodePath && nodePath.replace(/\$basedir/g, path.dirname(file)) };
  }

  // The main module's top-level-await promise while it is still pending, else null.
  // See the note in runMain: this is what tells run() a program ended suspended.
  let mainPendingPromise = null;
  let mainPendingFile = null;

  function runMain(entry) {
    const abs = entry.startsWith("/") ? entry : path.resolve(process.cwd(), entry);
    const dir = path.dirname(abs);
    const r = resolveFilename(abs, dir);
    if (r.builtin) return load(abs, dir); // degenerate: entry is a builtin id
    // Unwrap a pnpm/cmd-shim bin to the real .js it wraps, then run THAT as main.
    // Node's argv[1] for a bin is the resolved .js (not the shim), so mirror it.
    const shim = resolveCmdShim(realpath(r.id));
    const shimTarget = shim && shim.target;
    if (shimTarget && shimTarget !== realpath(r.id)) {
      // What the shim exports before its exec: its NODE_PATH, ahead of one already set.
      if (shim.nodePath) {
        const prev = process.env.NODE_PATH;
        process.env.NODE_PATH = prev ? shim.nodePath + ":" + prev : shim.nodePath;
        // The exec'd node reads NODE_PATH at startup, so require() searches it too.
        initPaths();
      }
      try {
        if (Array.isArray(process.argv) && process.argv[1] === entry) process.argv[1] = shimTarget;
      } catch {}
      return runMain(shimTarget);
    }
    const filename = realpath(r.id);
    let mod = cache[filename];
    if (!mod) {
      mod = new Module(filename);
      mod.paths = nodeModulesPaths(path.dirname(filename));
      // Publish the entry as require.main / process.mainModule BEFORE its body
      // runs, so the extremely common `if (require.main === module)` guard is
      // true inside the entry itself (Node sets the main module up front too).
      mod.main = true;
      mainModule = mod;
      Module.main = mod;
      try { process.mainModule = mod; } catch {}
      cache[filename] = mod;
      let ok = false;
      try {
        compile(mod, filename);
        ok = true;
      } finally {
        if (!ok) delete cache[filename];
      }
      mod.loaded = true;
    } else {
      mod.main = true;
      mainModule = mod;
      Module.main = mod;
      try { process.mainModule = mod; } catch {}
    }
    // A top-level-await entry evaluates to a Promise; return it so run() can await
    // the top-level body while the loop drives timers/microtasks.
    // Remember whether the main module is still suspended on a top-level await.
    // `node` inside the VM is itself a shim (/bin/node.js) that calls runMain again
    // with the user's file, so the LAST call is the one that matters — and the entry
    // the runtime handed us is not it. run() reads this when the loop runs dry: a
    // main module still pending there will never finish, and Node exits 13 rather
    // than pretending the program succeeded.
    const evaluating = mod.evaluating;
    if (evaluating && typeof evaluating.then === "function") {
      mainPendingPromise = evaluating;
      mainPendingFile = filename;
      const settle = () => {
        if (mainPendingPromise === evaluating) mainPendingPromise = null;
      };
      evaluating.then(settle, settle);
    } else if (mainPendingFile === filename) {
      // Re-running the same main: whatever it was suspended on no longer applies.
      // Any OTHER module finishing must not clear it — `node app.mjs` nests two
      // runMain calls, the /bin/node.js shim around the user's file, and the shim
      // returns last. Clearing on it would erase the only thing worth reporting.
      mainPendingPromise = null;
    }
    return evaluating ? evaluating : mod.exports;
  }

  // ── Make `Module` a real, patchable constructor ────────────────────────────
  // Node's `module` builtin default export IS this class. Real tools reach for
  // these seams directly: npm's `promzard` hand-builds a Module and calls
  // `_nodeModulePaths`/`_resolveFilename`/`mod.require`; ts-node/tsx/jest patch
  // `_load`, `_resolveFilename`, `prototype.require`, or `_extensions['.js']` to
  // intercept requires; module runners read `_cache`, `wrap`, `_compile`.
  Module._cache = cache;
  // Node ships `.js`/`.json`/`.node` handlers on Module._extensions (aka
  // require.extensions). Tools both PATCH them (ts-node/tsx) and READ their keys
  // to decide an extension is natively loadable — rechoir (webpack-cli's config
  // loader) does `Object.keys(require.extensions).includes('.js')` and throws
  // "No module loader found for '.js'" if it's absent. Delegate to our compiler so
  // a direct `_extensions['.js'](module, filename)` call still works.
  Module._extensions = Object.create(null);
  Module._extensions[".js"] = (module, filename) => compile(module, filename);
  Module._extensions[".json"] = (module, filename) => compile(module, filename);
  // Bun-style native TypeScript/JSX: the same compiler handles them (compile()
  // transpiles by extension). Registering the handlers also satisfies tools that
  // probe `require.extensions` before loading a `.ts`/`.tsx` entry.
  for (const e of [".ts", ".tsx", ".mts", ".cts", ".jsx"]) {
    Module._extensions[e] = (module, filename) => compile(module, filename);
  }
  // `.node` goes through the same compiler as everything else, which is where the
  // check lives, so a tool that calls `_extensions['.node'](module, filename)`
  // directly gets the identical message rather than a second, thinner one. NOTE
  // `.node` is deliberately NOT in EXTS: a package that probes with
  // require.resolve('./build/foo.node') before falling back to pure JS must keep
  // getting "not found" for a file that does not exist, or it takes the native
  // branch and fails here instead of taking the branch that works.
  Module._extensions[".node"] = (module, filename) => compile(module, filename);
  initPaths();
  Module._initPaths = initPaths;
  Module.wrapper = [
    "(function (exports, require, module, __filename, __dirname) { ",
    "\n});",
  ];
  Module.wrap = (script) => Module.wrapper[0] + script + Module.wrapper[1];

  Module._nodeModulePaths = (dir) => nodeModulesPaths(dir);

  Module._resolveFilename = function _resolveFilename(request, parent, _isMain, options) {
    // require.resolve(request, { paths: [...] }) — resolve as if required from
    // each given dir, in order (used by @nestjs/cli to find project typescript).
    if (options && Array.isArray(options.paths)) {
      for (const base of options.paths) {
        try {
          const r = resolveFilename(request, base);
          return r.builtin ? r.id : realpath(r.id);
        } catch {
          /* try the next candidate path */
        }
      }
    }
    const base = parent && parent.filename ? path.dirname(parent.filename) : process.cwd();
    const r = resolveFilename(request, base);
    return r.builtin ? r.id : realpath(r.id);
  };

  // The central require funnel — patch this to intercept every require (jest,
  // proxyquire, module-alias do). Mirrors Node's Module._load(request, parent).
  Module._load = function _load(request, parent, _isMain) {
    const base = parent && parent.filename ? path.dirname(parent.filename) : process.cwd();
    return load(request, base);
  };

  Module.isBuiltin = (request) => {
    if (typeof request !== "string") return false;
    const name = request.startsWith("node:") ? request.slice(5) : request;
    // The lazy check gets the request as written: `node:sqlite` is a builtin and the
    // bare `sqlite` is an npm package (see PREFIX_ONLY in node/loader.js).
    return hasBuiltin(name) || hasBuiltin("node:" + name) || hasLazyBuiltin(request);
  };

  // syncBuiltinESMExports is a no-op for us (no separate ESM builtin namespace to
  // resync); real tools call it after mutating a builtin and expect it to exist.
  Module.syncBuiltinESMExports = () => {};

  Module.createRequire = (from) => {
    // Node takes a path or a URL, and the URL is the common argument
    // (`createRequire(import.meta.url)`). A file: URL must not come back relative here
    // — `"file:" + __filename` is `file://home/user/x` on Chrome/Windows — so this goes
    // through the same rule as resolveFilename instead of its own prefix strip.
    let p = typeof from === "string" ? from : from && typeof from.href === "string" ? from.href : "/";
    if (p.startsWith("file:")) p = fromFileUrl(p);
    // Node treats a base path ENDING IN '/' as the directory itself (so its own
    // node_modules is searched), not that directory's parent. The trailing slash
    // is load-bearing: the Angular CLI does `createRequire(projectRoot + '/')` to
    // resolve `@angular/core/package.json` from the project root. A plain
    // `path.dirname('/ng/')` yields '/', which drops '/ng/node_modules'.
    const dir = p.endsWith("/") ? p.replace(/\/+$/, "") || "/" : path.dirname(p);
    return makeRequire(dir);
  };

  Module.prototype.require = function moduleRequire(request) {
    return Module._load(request, this, false);
  };

  // Instance load()/_compile(): run a file (or a source string) into THIS
  // module — ts-node/tsx build a Module then call `mod._compile(transpiled, fn)`.
  Module.prototype.load = function moduleLoad(filename) {
    this.filename = filename;
    this.paths = nodeModulesPaths(path.dirname(filename));
    if (!cache[filename]) cache[filename] = this;
    compile(this, filename);
    this.loaded = true;
  };
  Module.prototype._compile = function moduleCompile(content, filename) {
    this.filename = filename;
    if (!this.paths || !this.paths.length) this.paths = nodeModulesPaths(path.dirname(filename));
    compile(this, filename, content);
    this.loaded = true;
    return this.exports;
  };

  // `node --check` / `node -c`: parse a file and say whether it parses, WITHOUT
  // running it. It has to go through the same transforms the loader would, or it
  // would answer about a different program than the one that runs — a `.ts` file is
  // a syntax error until the types come off, and a module's `import` is a syntax
  // error until the ESM rewrite turns it into a call. The esbuild patch and the
  // debugger weaving are skipped: neither can change whether the source parses.
  //
  // Throws the SyntaxError for the caller to report; returns nothing on success.
  function checkSyntax(filename, providedSource) {
    let source = providedSource != null ? providedSource : fs.readFileSync(filename, "utf8");
    if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
    if (source.startsWith("#!")) source = "//" + source.slice(2);
    const ts = maybeTranspileTypeScript(source, filename, jsxOptionsFor(filename));
    if (ts != null) source = ts;
    let isEsm = false;
    if (path.extname(filename) !== ".cjs") {
      const esm = transpileEsm(source, filename);
      if (esm != null) {
        source = esm;
        isEsm = true;
      }
    }
    if (!isEsm) {
      const rewritten = rewriteCjsDynamicImport(source, filename);
      if (rewritten != null) source = rewritten;
    }
    // NOT compileWrapper. That one uses indirect eval so it can attach a sourceURL,
    // and eval means a body can CLOSE THE WRAPPER EARLY and run whatever follows —
    //
    //     }); process.stdout.write('side effect'); (function(){
    //
    // evaluates as a complete script, and the `typeof fn !== "function"` guard does not
    // notice because the last function expression is still the completion value. So
    // --check ran the file it exists to avoid running. The Function constructor cannot
    // be escaped that way: an unbalanced body is a SyntaxError, which is the answer
    // --check wants. It also has no need for a sourceURL, since it produces no frames.
    const params = isEsm ? ESM_PARAMS : CJS_PARAMS;
    try {
      new Function(params.join(", "), source);
    } catch {
      // Top-level await is legal in a module and in a file we run as one, so a plain
      // wrapper rejecting the parse is not yet an answer — compile() does the same
      // retry before it believes an error. Only the async attempt failing is a real
      // syntax error, and that is the one worth reporting.
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      new AsyncFunction(params.join(", "), source);
    }
  }

  return {
    runMain,
    makeRequire,
    resolveFilename,
    checkSyntax,
    Module,
    cache,
    setMainModule: (m) => (mainModule = m),
    // True while the main module is still suspended on a top-level await.
    isMainPending: () => mainPendingPromise !== null,
  };
}
