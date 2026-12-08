// Built-in programs, written as ordinary CommonJS Node programs that run inside a
// process worker via the runtime. The kernel installs each as `/bin/<name>.js`,
// so from a program's point of view they are just files on PATH. Everything —
// even the shell — is "just a Node process", exactly like StackBlitz's per-PID
// Node workers.

import { NODE_GYP_STUB } from "./node-gyp-stub.js";
import { BUN_PROGRAM, BUNX_PROGRAM } from "./programs/bun.js";
import { PYTHON_PROGRAM } from "./programs/python.js";
// The line editor + read/eval/print loop `node` (below) and `bun`
// (programs/bun.js) both run. Appended to a program's source rather than
// imported, because a guest program cannot import from the host — see
// programs/repl-kit.js for why, and for the config contract.
import { REPL_KIT_SRC } from "./programs/repl-kit.js";
import { WATCH_KIT_SRC } from "./programs/watch-kit.js";
import { RUFF_PROGRAM } from "./programs/ruff.js";
import { TEXT_UTILS } from "./programs/text-utils.js";
import { SH_EXPAND } from "./programs/sh-expand.js";

// The bare-command spellings of the launcher's `-m` entrypoints, as
// `<command>: <module>`. `pip3` sits beside `pip` the way `python3` sits beside
// `python`, because real installations ship both and scripts pick either.
//
// `venv` is deliberately absent: CPython ships no `venv` executable, so
// `python -m venv` is the only spelling there has ever been, and inventing a
// bare `venv` would be a command Vivari had and the outside world did not. The
// offline spike checks that exception against the host's real Python rather
// than taking this comment's word for it.
export const PYTHON_DELEGATES = {
  pip: "pip",
  pip3: "pip",
  uvicorn: "uvicorn",
  flask: "flask",
  gunicorn: "gunicorn",
  pytest: "pytest",
  // black and mypy reach the interpreter through plain runpy rather than a
  // dispatch arm — they need nothing a `-m` seam provides — so these two lines
  // are the whole of their CLI. Without them the wheels are vendored, the editor
  // formats on save, and `black .` at a prompt still answers "not found".
  black: "black",
  mypy: "mypy",
};

// One program, parameterised. argv is forwarded verbatim — `-r
// requirements.txt`, `--port 8000`, everything — and the child's exit code is
// the shim's, so `pytest && echo ok` and `pip install x && python main.py`
// behave.
function pythonDelegates() {
  const out = {};
  for (const [name, mod] of Object.entries(PYTHON_DELEGATES)) {
    out[name] = `
'use strict';
const cp = require('child_process');
// 'inherit' on fd 0: this is a transparent wrapper, so whatever terminal WE were
// given belongs to the module we delegate to. Left implicit, the child would get a
// pipe (child_process' default, and node's), and an interactive module would report
// no terminal.
const child = cp.spawn('python', ['-m', '${mod}'].concat(process.argv.slice(2)), { cwd: process.cwd(), env: process.env, stdio: ['inherit', 'pipe', 'pipe'] });
if (child.stdout) child.stdout.on('data', (d) => process.stdout.write(d));
if (child.stderr) child.stderr.on('data', (d) => process.stderr.write(d));
child.on('exit', (code) => process.exit(code | 0));
child.on('error', (e) => { process.stderr.write('${name}: ' + ((e && e.message) || e) + String.fromCharCode(10)); process.exit(1); });
`;
  }
  return out;
}

export const COREUTILS = {
  // bun / bunx — the Bun runtime + package-manager analog. Unlike npm/yarn/pnpm
  // (real vendored JS CLIs), Bun is a native binary with no pure-JS build, so this
  // is a purpose-built shim: it runs TS/JS files with a `Bun` global installed,
  // runs package.json scripts, and DELEGATES `bun install` to the real npm CLI.
  // See packages/kernel-host/programs/bun.js + packages/runtime/builtins/bun.js.
  bun: BUN_PROGRAM,
  bunx: BUNX_PROGRAM,

  // python / python3 — the Python (CPython/WASM via Pyodide) runtime analog.
  // The tiny launcher installs eagerly on PATH; the heavy Pyodide bundle is
  // fetched from the same-origin vendored index ONLY when a `python` process runs
  // (globalThis.__ocInstallPython), so a plain node/bun process pays nothing at
  // boot. See packages/kernel-host/programs/python.js + packages/runtime/builtins/python.js.
  python: PYTHON_PROGRAM,
  python3: PYTHON_PROGRAM,

  // pip / pip3 / uvicorn / flask / gunicorn / pytest — the names a Python user
  // actually types. Each delegates to the `python` launcher's `-m <mod>` handling
  // (which boots Pyodide and, for the three servers, bridges the WSGI/ASGI app to
  // a guest http server so the preview opens). gunicorn is the generic WSGI
  // entrypoint, so Django, Flask, Bottle and Pyramid all share one seam.
  // See packages/kernel-host/programs/python.js.
  //
  // GENERATED rather than written out one by one, because they were four
  // hand-copied near-identical blocks and `pip` was missing from them for as
  // long as they existed — `python -m pip list` worked while `pip list` said
  // `sh: pip: not found`. spike-python-offline.mjs now derives the entrypoint
  // list from the launcher's own dispatch and requires each one to be reachable.
  ...pythonDelegates(),

  // ruff — the linter and formatter, and the only Python tool here that never
  // touches the interpreter: it is Rust compiled to wasm, so it is not one of
  // the `-m` delegates above and cannot be. That is also its point, since a
  // check that does not boot Pyodide is fast enough to run while someone types.
  // See packages/kernel-host/programs/ruff.js + scripts/vendor-ruff.mjs.
  ruff: RUFF_PROGRAM,

  // NOTE: there is no built-in `npm` here anymore. The Turbo-analog installer
  // (packages/kernel-host/programs/npm.js) has been RETIRED from the shipped
  // product — studio now boots the REAL npm CLI unconditionally (see
  // load-real-npm.js + packages/studio/src/workers/kernel-worker.js). The analog survives ONLY as an
  // offline test fixture: scripts/verify-node.mjs imports NPM_PROGRAM directly
  // and installs it to /bin/npm.js, so its deterministic install/tar/hoist
  // coverage keeps running without network. See roadmap.md ("Retiring the
  // Turbo-analog").

  // node-gyp stub on /bin: native addon builds can't run in-browser, so make
  // them a non-fatal no-op (North Star: real package managers). This is the
  // fallback for any node-gyp that resolves via PATH; real npm's own bundled
  // node-gyp shim is separately overwritten by stubNodeGyp() when it is loaded
  // into the VFS. See node-gyp-stub.js.
  "node-gyp": NODE_GYP_STUB,

  // npx: run a package's bin from node_modules/.bin (installing it first if it is
  // not already on PATH). Not installer logic, so it survives the switch to the
  // real npm/npx (North Star). Assumes the bin name matches the package name.
  npx: `
const cp = require('child_process');
const path = require('path');
const fs = require('fs');
const argv = process.argv.slice(2).filter((a) => a !== '-y' && a !== '--yes');
if (!argv.length) { process.stderr.write('usage: npx <command> [args]\\n'); process.exit(1); }
const name = argv[0];
const rest = argv.slice(1);
const cwd = process.cwd();
function binPath(dir) {
  const dirs = [];
  let cur = dir;
  for (;;) { dirs.push(cur + '/node_modules/.bin'); const p = path.dirname(cur); if (p === cur) break; cur = p; }
  if (process.env.PATH) dirs.push(process.env.PATH);
  dirs.push('/bin');
  return dirs.join(':');
}
const PATH = binPath(cwd);
const env = Object.assign({}, process.env, { PATH });
function onPath(bin) {
  for (const d of PATH.split(':')) {
    try { if (fs.existsSync(d + '/' + bin) || fs.existsSync(d + '/' + bin + '.js')) return true; } catch (e) {}
  }
  return false;
}
if (!onPath(name)) {
  process.stdout.write('npx: ' + name + ' not found locally, installing…\\n');
  const inst = cp.spawnSync('npm', ['install', name], { cwd, env, encoding: 'utf8' });
  if (inst.stdout) process.stdout.write(inst.stdout);
  if (inst.stderr) process.stderr.write(inst.stderr);
  if (inst.status) process.exit(inst.status);
}
// Run the local bin async (#15) so its output streams and a long-running tool
// (e.g. a dev server) doesn't freeze npx. Resolved via node_modules/.bin on PATH.
// 'inherit' on fd 0 for the same reason the python wrapper says: npx is transparent,
// and the tool it runs (a dev server, a scaffolder) is entitled to our terminal.
const child = cp.spawn(name, rest, { cwd, env, stdio: ['inherit', 'pipe', 'pipe'] });
child.stdout.on('data', (d) => process.stdout.write(d));
child.stderr.on('data', (d) => process.stderr.write(d));
child.on('error', (e) => { process.stderr.write('npx: ' + ((e && e.message) || e) + '\\n'); process.exit(127); });
child.on('close', (code) => process.exit(code | 0));
`,

  echo: `process.stdout.write(process.argv.slice(2).join(' ') + '\\n');\nprocess.exit(0);\n`,

  // Reset the terminal: home the cursor (\\x1b[H), erase the screen (\\x1b[2J),
  // and erase the scrollback (\\x1b[3J). xterm interprets the sequence, so the
  // visible output and history are wiped and the next prompt starts at the top.
  clear: `process.stdout.write('\\x1b[H\\x1b[2J\\x1b[3J');\nprocess.exit(0);\n`,

  pwd: `process.stdout.write(process.cwd() + '\\n');\nprocess.exit(0);\n`,

  true: `process.exit(0);\n`,

  false: `process.exit(1);\n`,

  cat: `
const fs = require('fs');
const path = require('path');
const files = process.argv.slice(2);
let rc = 0;
function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
async function main() {
  // No file operands (or '-') => copy stdin to stdout, the standard cat behaviour
  // a pipeline like \`echo hi | cat\` depends on.
  if (!files.length) {
    process.stdout.write(await readStdin());
  } else {
    for (const a of files) {
      if (a === '-') { process.stdout.write(await readStdin()); continue; }
      try {
        process.stdout.write(fs.readFileSync(path.resolve(process.cwd(), a)));
      } catch (e) {
        process.stderr.write('cat: ' + a + ': ' + (e.code || e.message) + '\\n');
        rc = 1;
      }
    }
  }
  process.exit(rc);
}
main();
`,

  ls: `
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
// Directories are printed bold-blue (GNU ls' di=01;34) so folders stand out.
// GNU-style --color mode: 'auto' (default) colors ONLY when an interactive
// terminal is attached (VV_TTY, set by the interactive shell) — so captured /
// piped / scripted output (\`sh -c\`, CI) stays plain. --color[=always] forces
// color; --color=never or a non-empty NO_COLOR disables it.
const colorArg = argv.find((a) => a === '--color' || a.startsWith('--color='));
const mode = colorArg == null ? 'auto' : (colorArg === '--color' ? 'always' : colorArg.slice(8));
const noColorEnv = process.env.NO_COLOR != null && process.env.NO_COLOR !== '';
const useColor = mode === 'never' ? false : mode === 'always' ? true : (!noColorEnv && process.env.VV_TTY === '1');
const args = argv.filter((a) => !a.startsWith('-'));
const target = args[0] ? path.resolve(process.cwd(), args[0]) : process.cwd();
try {
  const names = fs.readdirSync(target);
  if (names.length) {
    const out = names.map((name) => {
      if (!useColor) return name;
      let isDir = false;
      try { isDir = fs.statSync(path.join(target, name)).isDirectory(); } catch (e) {}
      return isDir ? '\\x1b[1;34m' + name + '\\x1b[0m' : name;
    });
    process.stdout.write(out.join('\\n') + '\\n');
  }
} catch (e) {
  process.stderr.write('ls: ' + (args[0] || '.') + ': ' + (e.code || e.message) + '\\n');
  process.exit(1);
}
process.exit(0);
`,

  mkdir: `
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const recursive = argv.includes('-p');
let rc = 0;
for (const d of argv.filter((a) => !a.startsWith('-'))) {
  try {
    fs.mkdirSync(path.resolve(process.cwd(), d), { recursive });
  } catch (e) {
    process.stderr.write('mkdir: ' + d + ': ' + (e.code || e.message) + '\\n');
    rc = 1;
  }
}
process.exit(rc);
`,

  rm: `
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const flags = argv.filter((a) => a.startsWith('-')).join('');
const recursive = flags.includes('r');
const force = flags.includes('f');
let rc = 0;
for (const f of argv.filter((a) => !a.startsWith('-'))) {
  try {
    fs.rmSync(path.resolve(process.cwd(), f), { recursive, force });
  } catch (e) {
    if (!force) {
      process.stderr.write('rm: ' + f + ': ' + (e.code || e.message) + '\\n');
      rc = 1;
    }
  }
}
process.exit(rc);
`,

  node: `
const path = require('path');
// argv is ['node', '/bin/node.js', ...cliArgs]; drop the launcher path so the
// loaded script sees Node semantics (argv[1] = its own path).
process.argv.splice(1, 1);
const cli = process.argv.slice(1); // node's own args: flags, then script, then its args

// Node CLI flags that consume the FOLLOWING token as a value (space form). Real
// tools spawn 'node' with flags (Nest: --enable-source-maps; others: -r, etc.),
// so we must skip flags to find the real entry instead of treating the first
// flag as the script (which required('/cwd/--enable-source-maps') -> not found).
const VALUE_FLAGS = new Set([
  '--loader', '--experimental-loader', '--conditions', '-C',
  '--title', '--cpu-prof-dir', '--heap-prof-dir', '--diagnostic-dir',
  '--redirect-warnings', '--disable-proto', '--report-dir', '--report-filename',
]);

// WHAT TO DO WITH A FLAG WE DO NOT IMPLEMENT. Every unrecognised flag used to be
// dropped on the floor ('boolean flag — ignore'), which made the CLI lie in the worst
// direction: \`node --watch server.js\` ran the server ONCE, printed nothing about
// watching, and exited 0, so the only evidence that --watch did nothing was that
// nothing ever restarted. \`node --check side.js\` EXECUTED the file it was asked only
// to parse. A misspelled flag exited 0 too.
//
// Erroring on everything unknown is the opposite mistake: real tools pass flags down
// (\`--enable-source-maps\`, \`--max-old-space-size=4096\`) that are genuinely harmless
// here, and failing those would break working projects to make a point.
//
// So flags fall into three groups, and the line between the last two is whether
// ignoring the flag means THE PROGRAM DOES NOT DO WHAT IT WAS ASKED:
//   1. implemented        — handled in the parse loop above.
//   2. ignorable          — the program still does its job, just without a
//                           refinement we cannot offer (no source-map decoration, no
//                           heap cap, no debugger port). Silence is honest enough.
//   3. refused by name    — the flag IS the job. --watch that never restarts and
//                           --test that runs no tests are not degraded runs, they are
//                           wrong answers, so they get a named error and exit 9.
const UNSUPPORTED_FLAGS = new Map([
  ['--test', 'discovering and running test files'],
  ['--test-name-pattern', 'discovering and running test files'],
  ['--test-reporter', 'discovering and running test files'],
  ['--test-concurrency', 'discovering and running test files'],
  ['--test-only', 'discovering and running test files'],
  ['--test-shard', 'discovering and running test files'],
  ['--test-force-exit', 'discovering and running test files'],
  ['--run', 'running a package.json script — use \`npm run\` instead'],
  ['--permission', 'the permission model'],
  ['--experimental-permission', 'the permission model'],
]);

// Group 2. Exact names first, then prefixes for the families that are open-ended
// (V8 tuning, --trace-*, the experimental flags). \`--experimental-strip-types\` and
// friends are in here for a different reason than the rest: types are ALWAYS stripped
// here, so asking for it changes nothing.
const IGNORED_FLAGS = new Set([
  '--enable-source-maps', '--no-warnings', '--warnings', '--frozen-intrinsics',
  '--preserve-symlinks', '--preserve-symlinks-main', '--zero-fill-buffers',
  '--abort-on-uncaught-exception', '--interpreted-frames-native-stack',
  '--pending-deprecation', '--expose-internals', '--expose-gc',
  '--unhandled-rejections', '--input-type', '--network-family-autoselection',
  '--force-node-api-uncaught-exceptions-policy', '--dns-result-order',
  '--enable-network-family-autoselection', '--allow-child-process',
  '--allow-worker', '--allow-fs-read', '--allow-fs-write', '--allow-addons',
]);
// Six names real node accepts that fell through to \`bad option\` — measured, not
// guessed. All six are group 2 by the definition above (the program still does its job,
// it just does not get the refinement), so refusing them was a misclassification. The
// two that turn up in practice are --stack-trace-limit, which error-reporting libraries
// set, and --nolazy, which debugger configs pass.
const IGNORED_PREFIXES = [
  '--stack-trace-limit', '--nolazy', '--es-module-specifier-resolution',
  '--optimize-for-size', '--optimize-', '--force-context-aware', '--http-parser',
  '--trace-', '--no-', '--experimental-', '--max-', '--min-', '--stack-size',
  '--openssl-', '--tls-', '--secure-heap', '--use-', '--v8-', '--perf-', '--icu-',
  '--snapshot-', '--build-snapshot', '--cpu-prof', '--heap-prof', '--heapsnapshot-',
  '--prof', '--report-', '--redirect-warnings', '--disable-', '--inspect', '--title',
  '--loader', '--conditions', '--diagnostic-dir', '--jitless', '--napi-modules',
  '--policy-integrity', '--test-udp-no-try-send', '--throw-deprecation',
];
function ignorableFlag(name) {
  if (IGNORED_FLAGS.has(name)) return true;
  for (const p of IGNORED_PREFIXES) if (name.slice(0, p.length) === p) return true;
  return false;
}

// \`--env-file[=path]\` / \`--env-file-if-exists\`: load a .env file into process.env.
// Parsed by \`node:util.parseEnv\` — the SAME parser Node's own --env-file uses, and the
// same one util.parseEnv exposes to a project — instead of a hand-written reader whose
// rules disagreed with it (this one had no inline comments, no multi-line quoted values,
// no \\n unescaping, and stripped quotes only when they were on both ends). A variable
// the process STARTED with is not overridden, but between files the later one wins
// (\`--env-file=a --env-file=b\` takes b's value), which is Node's order: it merges the
// files first and applies the result under the environment. Missing file: throw for
// --env-file, silently skip for --env-file-if-exists.
let envBeforeFiles = null;
function loadEnvFile(file, optional) {
  if (!envBeforeFiles) envBeforeFiles = new Set(Object.keys(process.env));
  const abs = file[0] === '/' ? file : path.resolve(process.cwd(), file);
  let txt;
  try { txt = require('fs').readFileSync(abs, 'utf8'); }
  catch (e) {
    if (optional) return;
    process.stderr.write('node: --env-file ' + file + ': ' + ((e && e.code) || (e && e.message) || e) + '\\n');
    process.exit(9);
  }
  const parsed = require('node:util').parseEnv(txt);
  for (const key of Object.keys(parsed)) {
    if (!envBeforeFiles.has(key)) process.env[key] = parsed[key];
  }
}

const preload = [];
let evalCode = null, printResult = false, entry = null, forceRepl = false, checkOnly = false, watchMode = false, i = 0;
const watchPaths = [];
for (; i < cli.length; i++) {
  const a = cli[i];
  // Everything after \`--\` is the program and its args, so the next token IS the
  // entry. Breaking with entry still null meant \`node -- app.js\` ran nothing at all.
  if (a === '--') { entry = cli[++i] || null; break; }
  // \`-\` is node's own spelling for "the program is on stdin". It is not a flag, so it
  // must not reach the flag branch below, where it now matches no prefix and would be
  // reported as a bad option.
  if (a === '-') { break; }
  // \`node -v\`/\`--version\` prints the runtime version and exits (some tooling,
  // and users, probe it). Answer with the spoofed process.version.
  if (a === '-v' || a === '--version') { process.stdout.write(process.version + '\\n'); process.exit(0); }
  // \`-i\`/\`--interactive\` forces the REPL even when stdin is not a terminal, which
  // is the only way to get one out of a pipe (\`node -i < script.js\`).
  if (a === '-i' || a === '--interactive') { forceRepl = true; continue; }
  if (a === '-e' || a === '--eval') { evalCode = cli[++i] || ''; continue; }
  if (a === '-p' || a === '--print') { evalCode = cli[++i] || ''; printResult = true; continue; }
  if (a[0] === '-') {
    const eq = a.indexOf('=');
    const name = eq >= 0 ? a.slice(0, eq) : a;
    if (name === '-r' || name === '--require' || name === '--import') {
      const val = eq >= 0 ? a.slice(eq + 1) : cli[++i];
      if (val) preload.push(val);
      continue;
    }
    if (name === '--env-file' || name === '--env-file-if-exists') {
      const val = eq >= 0 ? a.slice(eq + 1) : cli[++i];
      if (val) loadEnvFile(val, name === '--env-file-if-exists');
      continue;
    }
    if (name === '-c' || name === '--check') { checkOnly = true; continue; }
    // \`--watch\` and \`--watch-path\`: handled below by the shared watch kit. They
    // used to be in UNSUPPORTED_FLAGS, which is where a capability lives until it
    // exists — moving an entry out of that map is what implementing one looks like.
    if (name === '--watch') { watchMode = true; continue; }
    if (name === '--watch-path') {
      const val = eq >= 0 ? a.slice(eq + 1) : cli[++i];
      watchMode = true;
      if (val) watchPaths.push(val);
      continue;
    }
    // Node's \`--watch-preserve-output\` suppresses the screen clear. We do not clear
    // in the first place (see the watch section below), so it is already true.
    if (name === '--watch-preserve-output') { continue; }
    if (eq < 0 && VALUE_FLAGS.has(name)) i++; // consume the value token
    // A flag we cannot honour is REFUSED BY NAME rather than dropped. See the note
    // above UNSUPPORTED_FLAGS: this list is short on purpose.
    if (UNSUPPORTED_FLAGS.has(name)) {
      process.stderr.write('node: ' + name + ' is not implemented in the Vivari shim: ' + UNSUPPORTED_FLAGS.get(name) + '\\n');
      process.exit(9);
    }
    if (ignorableFlag(name)) continue;
    // Anything left is a flag neither we nor (probably) node knows. Node answers
    // \`bad option\` and exits 9; matching that is what keeps a typo from looking like
    // a successful run.
    process.stderr.write('node: bad option: ' + name + '\\n');
    process.exit(9);
  }
  // With -e/-p there is no script: every remaining token is an argument
  // (\`node -e code a b\` sees argv [node, a, b]). Taking \`a\` as the entry lost it.
  if (evalCode != null) { i--; break; }
  entry = a; break; // first non-flag token is the script
}
const rest = cli.slice(i + 1); // script's own args

// Node resolves \`-r\` requests, and \`-e\`'s require, as if from a file in the CWD:
// \`node -r dotenv/config app.js\` finds ./node_modules/dotenv. Ours used the plain
// \`require\` of THIS shim, which lives at /bin, so a bare specifier was looked up in
// /bin/node_modules and reported 'Cannot find module dotenv/config from /bin' — a
// project's own dependencies were unreachable from its own preloads. A relative path
// was already resolved against the cwd; the bare case is the one that was wrong.
const Module = require('module');
const cwdRequire =
  typeof Module.createRequire === 'function'
    ? Module.createRequire(path.resolve(process.cwd(), '[cli]'))
    : require;
const req = (m) => cwdRequire(m[0] === '.' || m[0] === '/' ? path.resolve(process.cwd(), m) : m);
if (typeof cwdRequire.resolve === 'function') {
  req.resolve = (m) => cwdRequire.resolve(m[0] === '.' || m[0] === '/' ? path.resolve(process.cwd(), m) : m);
}
for (const m of preload) {
  // A preload that cannot be loaded is FATAL on Node: the program never starts.
  // Warning and carrying on ran the program without its instrumentation — the
  // register hook, the polyfill, the tracer — and the only sign was a line in the
  // log above output that otherwise looked fine.
  try {
    req(m);
  } catch (e) {
    process.stderr.write('Error: Cannot find module ' + JSON.stringify(m) + '\\n');
    process.stderr.write(((e && e.stack) || (e && e.message) || String(e)) + '\\n');
    process.exit(1);
  }
}

if (evalCode != null) {
  process.argv = ['node', ...rest];
  // Real \`node -e\`/\`-p\` runs the code in a CommonJS module scope: require, module,
  // exports, __filename ('[eval]'), __dirname (cwd) are all in scope, and require
  // resolves relative to cwd. Indirect eval ran it in the GLOBAL scope where none
  // of these exist ('require is not defined' — the exact failure npm lifecycle
  // scripts hit, since they're literally \`node -e "require('fs')..."\`). Build the
  // Node module wrapper explicitly and pass a cwd-aware require (\`req\`).
  const mod = { exports: {}, id: '[eval]', filename: '[eval]', loaded: false, paths: [] };
  const dir = process.cwd();
  const body = printResult ? 'return (' + evalCode + '\\n);' : evalCode;
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', body);
  const r = fn(req, mod, mod.exports, '[eval]', dir);
  if (printResult) process.stdout.write(require('util').inspect(r) + '\\n');
} else if (!entry) {
  // No script and no \`-e\`: an interactive REPL, which is what \`node\` on its own
  // has always meant everywhere else. It used to be 'node: missing script' and
  // exit 1 — not because anything was missing, but because this third case had
  // never been written: the shim was a two-way branch between \`-e\` and a file.
  //
  // Gated on a terminal (or an explicit \`-i\`), because with a pipe or a redirect on
  // fd 0 the answer is a different one entirely: node READS THE PROGRAM FROM STDIN.
  // That is how \`echo 'console.log(1)' | node\` and \`node < build.js\` work, and it is
  // the shape a lot of generated tooling uses. We used to report 'missing script' —
  // and once isTTY stopped lying about pipes (see boot.js) this branch started being
  // reached, so it had to answer properly rather than refuse.
  if (!forceRepl && !process.stdin.isTTY) {
    let src = '';
    process.stdin.on('data', (c) => { src += typeof c === 'string' ? c : c.toString('utf8'); });
    process.stdin.on('end', () => {
      // Node runs a piped program as CommonJS under the name '[stdin]' — same shape as
      // the \`-e\` path above, which is why it is compiled the same way.
      const mod = { exports: {}, id: '[stdin]', filename: '[stdin]', loaded: false, paths: [] };
      try {
        const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', src);
        fn(req, mod, mod.exports, '[stdin]', process.cwd());
      } catch (e) {
        process.stderr.write(((e && e.stack) || (e && e.message) || String(e)) + '\\n');
        process.exit(1);
      }
    });
    process.stdin.resume();
    return;
  }
  // The REPL's own scope, matching Node's: \`require\` resolves from the cwd (that
  // is what \`req\` above is), and module/__filename/__dirname exist. They go on
  // the global because the kit evaluates through indirect eval, whose scope IS
  // the global scope — see repl-kit.js.
  globalThis.require = req;
  globalThis.module = { exports: {}, id: '[repl]', filename: '[repl]', loaded: false, paths: [] };
  globalThis.exports = globalThis.module.exports;
  globalThis.__filename = '[repl]';
  globalThis.__dirname = process.cwd();
  createRepl({
    banner: 'Welcome to Node.js ' + process.version + ' (Vivari).\\n' +
      'Type ".help" for more information.',
    prompt: '> ',
    contPrompt: '... ',
    historyFile: (process.env.HOME || '') + '/.node_repl_history',
    isIncomplete: replIncomplete,
    // \`let\`/\`const\`/\`class\` are hoisted to a global \`var\`, because an indirect
    // eval's lexical declarations do not survive the call that made them — see
    // replHoistDeclarations for the spec reason and for what it costs us.
    rewrite: replHoistDeclarations,
  });
} else if (watchMode && entry) {
  // Node dims these lines at a terminal and writes them plain when stderr is
  // redirected, which is what makes its output diffable in a log.
  const dimIfTty = (s) => (process.stderr.isTTY ? '\\x1b[2m' + s + '\\x1b[22m' : s);
  // \`node --watch app.js\`. It used to run the program once and exit 0, so the only
  // evidence that --watch had done nothing was that nothing ever restarted.
  //
  // The supervisor re-spawns \`node\` WITHOUT --watch — the child is an ordinary run,
  // and re-passing the flag would make every restart supervise a supervisor.
  const abs = path.resolve(process.cwd(), entry);
  const label = entry;
  const watched = watchPaths.length ? watchPaths.map((p) => path.resolve(process.cwd(), p)) : [abs];
  createWatcher({
    argv: ['node', abs, ...rest],
    label: label,
    paths: watched,
    // --watch-path is the user naming what to watch, so the kit does not also apply its
    // guess about which extensions matter. See isNoise in watch-kit.js.
    explicitPaths: watchPaths.length > 0,
    // Node's own wording, byte for byte, captured from \`node --watch\` on the host —
    // including the second sentence, which is the part that tells a reader the process
    // is still alive on purpose rather than hung. Dimmed the way node dims it, which
    // it only does at a terminal.
    onRunEnd: (code) => {
      const verb = code === 0 ? 'Completed running' : 'Failed running';
      const msg = verb + " '" + label + "'. Waiting for file changes before restarting...";
      process.stderr.write(dimIfTty(msg) + '\\n');
    },
    onRestart: () => {
      process.stderr.write(dimIfTty('Restarting ' + "'" + label + "'") + '\\n');
    },
    // Node clears the screen by default and --watch-preserve-output turns that off.
    // We never clear: the terminal here is the user's whole session record, and a
    // supervisor wiping it is worse than a scrollback that needs scrolling.
    clear: false,
  });
} else if (checkOnly) {
  // \`--check\` PARSES and stops. Routed through the loader's own pipeline (via the
  // runtime's __ocCheckSyntax seam) so it answers about the program that would really
  // run: a .ts file only parses once the types come off, and a module's \`import\` only
  // once the ESM rewrite has turned it into a call. Before this, --check fell through
  // to the ignore branch and the file was EXECUTED — side effects and all — which is
  // the one thing the flag exists to avoid.
  const abs = path.resolve(process.cwd(), entry);
  const check = globalThis.__ocCheckSyntax;
  if (typeof check !== 'function') {
    process.stderr.write('node: --check is unavailable in this runtime build\\n');
    process.exit(9);
  }
  try {
    check(abs);
  } catch (e) {
    // Node prints the error and exits 1; the message already carries file and line
    // now that wrappers name their script.
    process.stderr.write(((e && e.stack) || (e && e.message) || String(e)) + '\\n');
    process.exit(1);
  }
  process.exit(0);
} else {
  const abs = path.resolve(process.cwd(), entry);
  process.argv = ['node', abs, ...rest]; // script sees argv[1] = its own path
  // runMain, not require: the entry has to BE the main module. \`require(abs)\` loaded
  // it as an ordinary child of this shim, so \`require.main\` stayed /bin/node.js and
  // the \`if (require.main === module)\` guard that half of npm's CLIs are built
  // around was false — those programs ran their imports and then quietly did
  // nothing. runMain also hands back the module's top-level-await promise, which is
  // what lets the runtime notice a program that ends while still suspended instead
  // of reporting success.
  Module.runMain(abs);
}
` + REPL_KIT_SRC + WATCH_KIT_SRC,

  // A minimal POSIX-ish shell: sequencing (;), and/or (&& ||), comments (#),
  // pipes (|), redirects (< > >> 2> 2>> 2>&1), builtins (cd, pwd, export, :,
  // true, false), a leading NAME=value assignment prefix (\`PORT=3000 node app.js\`;
  // with no command it mutates the shell's own env), and everything else spawned
  // as a child process inheriting cwd/env. Words are expanded per POSIX at run
  // time (programs/sh-expand.js): parameters, $(...) and backticks, field
  // splitting, globs, quote removal. Not supported: $((...)), ~, background (&),
  // subshells and compound commands (if/for/while/case), here-documents.
  sh: `
const fs = require('fs');
const cp = require('child_process');
const path = require('path');

${SH_EXPAND}

const argv = process.argv;
let script = '';
// \`sh -c script name a b\` sets $0 to name and $1.. to a b; \`sh file a b\` sets $0
// to file. Bun.$ and npm both pass arguments this way.
if (argv[2] === '-c') {
  script = argv[3] || '';
  if (argv.length > 4) { shParams.arg0 = argv[4]; shParams.positional = argv.slice(5); }
} else if (argv[2]) {
  script = fs.readFileSync(argv[2], 'utf8');
  shParams.arg0 = argv[2];
  shParams.positional = argv.slice(3);
}

// Parse a token stream into command-list elements. Each element is a pipeline
// (stages separated by |) plus the operator that precedes it (; && ||). Each
// stage is { argv, redirs:[{fd, op, dup, file}] }, redirects in source order.
function parse(toks) {
  const els = [];
  let opBefore = ';';
  let stages = [];
  let stage = { argv: [], redirs: [] };
  const endStage = () => { stages.push(stage); stage = { argv: [], redirs: [] }; };
  const endPipe = () => { endStage(); els.push({ op: opBefore, stages: stages }); stages = []; };
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.t === 'word') { stage.argv.push(t.v); continue; }
    const v = t.v;
    if (v === '|') { endStage(); continue; }
    if (v === ';' || v === '&&' || v === '||') { endPipe(); opBefore = v; continue; }
    // A redirect: [n]op target. \`dup\` (>& <&) means the target names an fd.
    const m = /^([0-9]?)(>>|>&|<&|>|<)$/.exec(v);
    if (!m) continue;
    const r = { fd: m[1] ? Number(m[1]) : (m[2][0] === '<' ? 0 : 1), op: m[2], dup: m[2].length === 2 && m[2][1] === '&', file: null };
    const tgt = toks[i + 1];
    if (tgt && tgt.t === 'word') { r.file = tgt.v; i += 1; }
    stage.redirs.push(r);
  }
  endPipe();
  return els;
}

// External commands run ASYNC and stream their output live: a long-running server
// (e.g. \`node dist/main.js\`, spawned by \`nest start\` as \`sh -c 'node ...'\`) never
// exits, so spawnSync would block forever AND buffer all logs until exit — the
// Nest/Vite banner would never appear. Async spawn forwards each chunk as it lands.
// The foreground job of an interactive shell. \`currentChild\` is where the REPL's
// raw stdin is piped (so \`cat\`, a \`node\` REPL, the FIRST stage of a pipeline, etc.
// get keystrokes) instead of being line-edited by the shell itself. \`currentKill\`
// signals the WHOLE foreground job — for a pipeline that's every stage, so Ctrl+C
// tears the entire \`a | b | c\` down, not just the last stage.
let currentChild = null;
let currentKill = null;

// Interactive command history, shared between the line editor (up/down recall)
// and the \`history\` builtin below. Populated by the REPL in interactive mode;
// empty in batch mode (\`sh -c\`).
const commandHistory = [];

// Merge an assignment overlay onto the shell env for a spawned child. When there
// are no assignments we pass process.env by reference (unchanged behavior).
function envWith(assign) {
  return Object.keys(assign).length ? Object.assign({}, process.env, assign) : process.env;
}

// A stage arrives expanded (expandStage): leading NAME=value words are in
// \`assign\`, the command and its arguments in \`argv\`.
// The builtins: run in this process, because cd and export have to change it.
// \`io\` is where they write; with redirects, runPipeline hands them the stage's
// sinks. \`inPipeline\`: one stage of several, where exit ends only that stage.
const SH_BUILTINS = new Set(['cd', 'pwd', 'export', ':', 'true', 'false', 'exit', 'history']);
const STD_IO = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) };
function runBuiltin(cmd, args, io, inPipeline) {
  if (cmd === 'cd') {
    const dir = args[0] || process.env.HOME || '/';
    try { process.chdir(dir); return 0; }
    catch (e) {
      const why = e.code === 'ENOENT' ? 'No such file or directory' : e.code === 'ENOTDIR' ? 'Not a directory' : (e.code || e.message);
      io.err('sh: cd: ' + dir + ': ' + why + '\\n');
      return 1;
    }
  }
  if (cmd === 'pwd') { io.out(process.cwd() + '\\n'); return 0; }
  if (cmd === 'export') {
    for (const a of args) { const i = a.indexOf('='); if (i > 0) process.env[a.slice(0, i)] = a.slice(i + 1); }
    return 0;
  }
  if (cmd === ':' || cmd === 'true') return 0;
  if (cmd === 'false') return 1;
  // \`exit\` is a builtin in every sh, and it was missing here: \`sh -c 'exit 3'\`
  // went looking for a program called exit and reported 127 — a "not found" for
  // something that is not a program. Anything Bun.\$ runs comes through here, so
  // \`await \$\`exit 3\`\` saw the same wrong code.
  if (cmd === 'exit') {
    var wanted = args.length ? Number(args[0]) : shParams.status;
    // POSIX: a non-numeric argument is an error, and the code is masked to 8 bits.
    if (args.length && !Number.isFinite(wanted)) {
      io.err('exit: ' + args[0] + ': numeric argument required\\n');
      wanted = 2;
    }
    const code = ((wanted | 0) % 256 + 256) % 256;
    if (inPipeline) return code;
    process.exit(code);
    return code;
  }
  // \`history\` lists the interactive command history (bash-style, 1-indexed).
  if (cmd === 'history') {
    const lines = commandHistory.map((h, i) => String(i + 1).padStart(4) + '  ' + h);
    if (lines.length) io.out(lines.join('\\n') + '\\n');
    return 0;
  }
  return 127;
}

// A stage arrives expanded (expandStage): leading NAME=value words are in
// \`assign\`, the command and its arguments in \`argv\`.
function runSimple(stage) {
  const assign = stage.assign, rest = stage.argv;
  if (!rest.length && !Object.keys(assign).length) return Promise.resolve(0);
  // Bare \`NAME=value ...\` with no command: set the shell's own env (POSIX).
  if (!rest.length) {
    for (const k in assign) process.env[k] = assign[k];
    return Promise.resolve(0);
  }
  const cmd = rest[0];
  const args = rest.slice(1);
  if (SH_BUILTINS.has(cmd)) return Promise.resolve(runBuiltin(cmd, args, STD_IO, false));
  return new Promise((resolve) => {
    // A single command with no redirects takes our OWN fd 0, whatever that is. Saying
    // so matters when we do not have a terminal: \`sh -c node\` inside a captured
    // process must not hand the child a tty the shell itself has not got, or a bare
    // \`node\` opens a prompt that nobody can ever type at and the process hangs.
    //
    // Its stdout and stderr are ours too, as a real shell's foreground job writes to
    // the shell's terminal: 'inherit' makes the child a TTY exactly when we are one,
    // which full-screen programs (Nuxt's dev dashboard) wait for. child_process
    // copies what it writes to our streams.
    const child = cp.spawn(cmd, args, {
      cwd: process.cwd(),
      env: envWith(assign),
      stdio: ['inherit', 'inherit', 'inherit'],
      // We forward keystrokes to the job ourselves (inheritStdin, the line editor).
      vvRelayStdin: false,
    });
    currentChild = child;
    currentKill = (sig) => { try { child.kill(sig); } catch (e) {} };
    // A single command with no redirects comes through here, not runPipeline —
    // and \`sh -c cat\` is exactly that shape, so this is the branch \`execSync(cmd,
    // { input })\` actually depends on.
    if (script) inheritStdin(child);
    child.on('error', (e) => {
      currentChild = null; currentKill = null;
      process.stderr.write('sh: ' + (e && e.code === 'ENOENT' ? cmd + ': not found' : ((e && e.message) || e)) + '\\n');
      resolve(127);
    });
    child.on('close', (code) => { currentChild = null; currentKill = null; resolve(code == null ? 0 : code); });
  });
}

function resolvePath(f) { return path.isAbsolute(f) ? f : path.resolve(process.cwd(), f); }

// /dev/null is a discard sink: the VFS has no device nodes, so instead of opening
// a real fd (which would fail) we drop writes and read it as immediate EOF. This
// makes the ubiquitous \`cmd > /dev/null 2>&1\` / \`cmd 2>/dev/null\` / \`< /dev/null\`
// patterns work.
function isDevNull(f) { return resolvePath(f) === '/dev/null'; }

// The shell's own stdin belongs to the foreground job's first stage — that is what
// \`inherit\` means, and it is the whole of \`execSync('cat', { input })\`: the input
// reaches \`sh -c cat\`, and \`cat\` is a DIFFERENT process, so without this hand-off
// it reads a pipe nobody will ever write to or close.
//
// Only in batch mode (\`sh -c …\`, a script). The interactive REPL already routes
// keystrokes to \`currentChild\` and would double-write them here. Bytes that arrive
// before a command is running are held, not dropped: the kernel delivers a sync
// child's input at spawn, which is well before the pipeline exists. And we unref
// stdin after subscribing, because attaching a 'data' listener otherwise keeps the
// loop alive on its own — an async \`sh -c 'node server.js'\`, whose stdin no one
// ever ends, would then never be able to exit.
const shStdin = { chunks: [], ended: false, sink: null };
// Where to put bytes meant for a child's fd 0. \`child.stdin\` is null when the child
// inherited fd 0, which is node's answer and now ours — but in here 'inherit' is a
// routing decision rather than a shared descriptor, so the bytes still arrive at US
// and somebody has to forward them. \`_vvStdin\` is that path, named so it cannot be
// mistaken for the public stream. A shell is the only program entitled to use it:
// it is standing in for the kernel's fd table.
const fd0 = (child) => (child && (child.stdin || child._vvStdin)) || null;
if (script) {
  // A forwarder, not a reader: take the terminal's bytes raw and let whoever reads
  // them apply the line discipline (see icrnl in runtime/index.js).
  if (process.stdin.isTTY && process.stdin.setRawMode) process.stdin.setRawMode(true);
  process.stdin.on('data', (c) => {
    const buf = typeof c === 'string' ? Buffer.from(c) : c;
    const sink = fd0(shStdin.sink);
    if (sink) { try { sink.write(buf); } catch (e) {} }
    else shStdin.chunks.push(buf);
  });
  process.stdin.on('end', () => {
    shStdin.ended = true;
    const sink = fd0(shStdin.sink);
    if (sink) { try { sink.end(); } catch (e) {} }
  });
  if (process.stdin.unref) process.stdin.unref();
}
function inheritStdin(child) {
  shStdin.sink = child;
  const sink = fd0(child);
  if (!sink) return;
  for (const buf of shStdin.chunks.splice(0, shStdin.chunks.length)) {
    try { sink.write(buf); } catch (e) {}
  }
  if (shStdin.ended) { try { sink.end(); } catch (e) {} }
}

// Execute a pipeline of >=1 stages: wire each stage's stdout into the next
// stage's stdin, apply per-stage redirects, and resolve with the LAST stage's
// exit code (sh semantics; no pipefail).
//
// Redirects are applied LEFT TO RIGHT onto a small fd table per stage, the way a
// shell dups descriptors: \`2>&1 > f\` points fd 2 at what fd 1 was (the terminal)
// and only then moves fd 1 to f, while \`> f 2>&1\` sends both to f. Each table
// entry is a sink: the terminal's stdout/stderr, the next stage, a file, or nowhere.
// /dev/null, /dev/stdout and /dev/stderr are sinks too: the VFS has no device nodes.
//
// Builtins in a pipeline or with redirects run here, in this process, writing to
// their stage's sinks (\`: > f\` truncates f instead of spawning a program called :).
function runPipeline(stages) {
  return new Promise((resolveAll) => {
    const n = stages.length;
    const fds = [];
    const plans = stages.map((st, idx) => {
      const sinks = [idx === 0 ? { k: 'tty' } : { k: 'prev' }, idx === n - 1 ? { k: 'stdout' } : { k: 'next' }, { k: 'stderr' }];
      let bad = false;
      for (const r of st.redirs) {
        if (r.file == null) { process.stderr.write('sh: syntax error: redirection with no target\\n'); bad = true; break; }
        if (r.dup) {
          if (r.file === '-') { sinks[r.fd] = { k: 'null' }; continue; }
          if (!/^[0-9]$/.test(r.file) || !sinks[Number(r.file)]) { process.stderr.write('sh: ' + r.file + ': bad file descriptor\\n'); bad = true; break; }
          sinks[r.fd] = sinks[Number(r.file)];
          continue;
        }
        const abs = resolvePath(r.file);
        if (abs === '/dev/null') { sinks[r.fd] = { k: 'null' }; continue; }
        if (abs === '/dev/stdout' || abs === '/dev/stderr') { sinks[r.fd] = sinks[abs === '/dev/stdout' ? 1 : 2]; continue; }
        try {
          if (r.op === '<') sinks[r.fd] = { k: 'in', data: fs.readFileSync(abs) };
          else { const f = fs.openSync(abs, r.op === '>>' ? 'a' : 'w'); fds.push(f); sinks[r.fd] = { k: 'file', fd: f }; }
        } catch (e) {
          process.stderr.write('sh: ' + r.file + ': ' + (e.code === 'ENOENT' ? 'No such file or directory' : (e.code || e.message)) + '\\n');
          bad = true; break;
        }
      }
      return { st: st, sinks: sinks, bad: bad };
    });
    // Does stage idx read what the stage before it writes? Not when a < took fd 0.
    const fedByPrev = (idx) => idx < n && plans[idx].sinks[0].k === 'prev';
    const isBuiltin = (p) => !p.bad && p.st.argv.length && SH_BUILTINS.has(p.st.argv[0]);
    const children = plans.map((p) => {
      if (p.bad || !p.st.argv.length || isBuiltin(p)) return null;
      // SAY WHERE STDIN COMES FROM. Only a stage whose fd 0 is still the terminal
      // inherits it; every other one is fed. process.stdin.isTTY is what a program
      // branches on: \`echo 'console.log(1)' | node\` must run that text as a
      // program, not open a REPL and treat it as keystrokes.
      return cp.spawn(p.st.argv[0], p.st.argv.slice(1), {
        cwd: process.cwd(),
        env: envWith(p.st.assign),
        stdio: [p.sinks[0].k === 'tty' ? 'inherit' : 'pipe', 'pipe', 'pipe'],
        vvRelayStdin: false,
      });
    });
    // Interactive stdin goes to the FIRST stage (it reads the terminal); Ctrl+C
    // signals EVERY stage so the whole pipeline dies, not just one.
    currentChild = children[0];
    currentKill = (sig) => { for (const c of children) { if (c) { try { c.kill(sig); } catch (e) {} } } };
    const done = new Set();
    let lastCode = 0, remaining = n;
    const endNext = (idx) => { const next = children[idx + 1]; if (next && fedByPrev(idx + 1)) { try { next.stdin.end(); } catch (_) {} } };
    const finish = (idx, code) => {
      if (done.has(idx)) return;
      done.add(idx);
      endNext(idx);
      if (idx === n - 1) lastCode = code == null ? 0 : code;
      if (--remaining === 0) {
        for (const fd of fds) { try { fs.closeSync(fd); } catch (e) {} }
        currentChild = null; currentKill = null;
        resolveAll(lastCode);
      }
    };
    const writer = (sink, idx) => (buf) => {
      if (sink.k === 'stdout') process.stdout.write(buf);
      else if (sink.k === 'stderr') process.stderr.write(buf);
      else if (sink.k === 'file') { try { fs.writeSync(sink.fd, buf); } catch (e) {} }
      else if (sink.k === 'next') { const next = children[idx + 1]; if (next && fedByPrev(idx + 1)) { try { next.stdin.write(buf); } catch (e) {} } }
    };
    const builtins = [];
    for (let idx = 0; idx < n; idx++) {
      const p = plans[idx], child = children[idx];
      const out = writer(p.sinks[1], idx), err = writer(p.sinks[2], idx);
      if (!child) {
        if (isBuiltin(p)) builtins.push(() => finish(idx, runBuiltin(p.st.argv[0], p.st.argv.slice(1), { out: out, err: err }, n > 1)));
        else finish(idx, p.bad ? 1 : 0);
        continue;
      }
      child.stdout.on('data', out);
      child.stderr.on('data', err);
      child.on('error', (e) => {
        err('sh: ' + (e && e.code === 'ENOENT' ? p.st.argv[0] + ': not found' : ((e && e.message) || e)) + '\\n');
        finish(idx, 127);
      });
      child.on('close', (code) => finish(idx, code));
      const in0 = p.sinks[0];
      if (in0.k === 'in' || in0.k === 'null') {
        if (in0.k === 'in') { try { child.stdin.write(in0.data); } catch (e) {} }
        try { child.stdin.end(); } catch (e) {}
      } else if (in0.k === 'tty' && script) {
        inheritStdin(child);
      }
    }
    // After every child exists, so a builtin's output can reach the next stage.
    for (const b of builtins) b();
  });
}

async function runLine(line) {
  const toks = lex(line);
  if (!toks.length) return 0;
  let status = 0;
  for (const el of parse(toks)) {
    if (!el.stages.some((s) => s.argv.length || s.redirs.length)) continue;
    const skip = (el.op === '&&' && status !== 0) || (el.op === '||' && status === 0);
    if (skip) continue;
    // Words are expanded now, not when the line was read: \`X=1; echo $X\` must
    // see the X the previous command set, and $? the status it left.
    let stages;
    try {
      stages = [];
      for (const st of el.stages) stages.push(await expandStage(st));
    } catch (e) {
      process.stderr.write('sh: ' + ((e && e.message) || e) + '\\n');
      shParams.status = status = 2;
      if (script) process.exit(2);
      return status;
    }
    // Fast path: a single stage with no redirects runs inline (handles builtins).
    if (stages.length === 1 && stages[0].redirs.length === 0) status = await runSimple(stages[0]);
    else status = await runPipeline(stages);
    shParams.status = status;
  }
  return status;
}

// Batch mode: \`sh script\` or \`sh -c "..."\`. Run each line, then exit.
async function runBatch() {
  let status = 0;
  for (const raw of script.split('\\n')) {
    // Comments are the lexer's job: a # only starts one at the start of a word.
    const line = raw.trim();
    if (line) status = await runLine(line);
  }
  process.exit(status);
}

// Interactive mode: \`sh\` with no script. A real REPL over the raw TTY — it echoes
// keystrokes, edits the current line (backspace), runs on Enter, and forwards raw
// input to a foreground child while one is running. cwd/env persist across
// commands (one long-lived process), just like a local shell.
function runInteractive() {
  // Prompt shows the current folder name (basename of cwd) so you always know
  // where you are, e.g. \`asd$ \`. Root shows \`/\`. Recomputed each print so it
  // tracks \`cd\`.
  const cwdName = () => {
    const parts = process.cwd().split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '/';
  };
  const promptStr = () => '\\x1b[36m' + cwdName() + '$\\x1b[0m ';

  let line = '';   // current input buffer
  let pos = 0;     // cursor position within \`line\`
  const history = commandHistory; // shared with the \`history\` builtin
  let histIdx = 0; // == history.length means "editing a fresh line"
  let busy = false;
  const queue = [];

  // Tell the kernel whether we are parked at a prompt, so the stall watchdog does
  // not report an idle shell as stuck. Absent when this file runs on host node
  // (the spikes), which is why it is called through a guard rather than assumed.
  const awaiting = (w) => { if (process.__awaitingInput) process.__awaitingInput(w); };
  // Drawing a prompt IS the announcement: it is the only thing that hands control
  // back to the person. \`redraw()\` deliberately does not, because mid-edit we are
  // already waiting and the flag is already set.
  const prompt = () => { awaiting(true); process.stdout.write(promptStr()); };
  // Redraw the current line in place (col 0 → clear → prompt+line) and put the
  // cursor back at \`pos\`. Used for edits that aren't a plain append-at-end.
  const redraw = () => {
    process.stdout.write('\\r\\x1b[K' + promptStr() + line);
    const back = line.length - pos;
    if (back > 0) process.stdout.write('\\x1b[' + back + 'D');
  };
  const setLine = (s) => { line = s; pos = s.length; redraw(); };

  // ---- Tab completion -------------------------------------------------------
  const BUILTINS = ['cd', 'pwd', 'export', 'history'];
  // Scripting no-ops: still handled by runSimple / installed on /bin (used in
  // shell scripts and \`&&\`||\` chains), but hidden from Tab suggestions since
  // nobody completes them interactively and they only clutter the list.
  const HIDDEN_COMMANDS = new Set([':', 'true', 'false']);
  // Command names for the first token: builtins + every entry on PATH, with a
  // trailing '.js' stripped (coreutils live on disk as /bin/<name>.js).
  const listCommands = () => {
    const set = new Set(BUILTINS);
    for (const d of (process.env.PATH || '/bin').split(':').filter(Boolean)) {
      let names;
      try { names = fs.readdirSync(d); } catch (e) { continue; }
      for (const n of names) set.add(n.endsWith('.js') ? n.slice(0, -3) : n);
    }
    return Array.from(set).filter((c) => !HIDDEN_COMMANDS.has(c));
  };
  // Filesystem candidates for an argument token. \`frag\` may carry a directory
  // part (e.g. "src/comp"); we readdir the directory and match the basename.
  // Directories come back with a trailing '/'. \`base\` is the dir part of frag,
  // kept verbatim when the caller rebuilds the token.
  const listPaths = (frag) => {
    const slash = frag.lastIndexOf('/');
    const base = slash >= 0 ? frag.slice(0, slash + 1) : '';
    const namePart = slash >= 0 ? frag.slice(slash + 1) : frag;
    const dirAbs = base ? (path.isAbsolute(base) ? base : path.resolve(process.cwd(), base)) : process.cwd();
    let names;
    try { names = fs.readdirSync(dirAbs); } catch (e) { return { base: base, namePart: namePart, matches: [] }; }
    const matches = [];
    for (const n of names) {
      if (!n.startsWith(namePart)) continue;
      let isDir = false;
      try { isDir = fs.statSync(path.join(dirAbs, n)).isDirectory(); } catch (e) {}
      matches.push(isDir ? n + '/' : n);
    }
    return { base: base, namePart: namePart, matches: matches };
  };
  const commonPrefix = (arr) => {
    if (!arr.length) return '';
    let p = arr[0];
    for (let k = 1; k < arr.length; k++) {
      const s = arr[k]; let j = 0;
      while (j < p.length && j < s.length && p[j] === s[j]) j++;
      p = p.slice(0, j);
      if (!p) break;
    }
    return p;
  };
  // Complete the whitespace-delimited token ending at the cursor. First token →
  // command; later tokens → filesystem path. Unique match: insert it (+ a space,
  // unless it's a directory ending in '/'). Several: fill the longest common
  // prefix; if that adds nothing, print the candidate list and redraw.
  const complete = () => {
    const left = line.slice(0, pos);
    const lastSpace = left.lastIndexOf(' ');
    const frag = left.slice(lastSpace + 1);
    const isCommand = left.slice(0, lastSpace + 1).trim() === '';
    let candidates, typed;
    if (isCommand) {
      candidates = listCommands().filter((c) => c.startsWith(frag)).sort();
      typed = frag;
    } else {
      const r = listPaths(frag);
      candidates = r.matches.slice().sort();
      typed = r.namePart;
    }
    if (!candidates.length) return;
    if (candidates.length === 1) {
      const completed = candidates[0];
      const addSpace = !completed.endsWith('/');
      const insert = completed.slice(typed.length) + (addSpace ? ' ' : '');
      line = line.slice(0, pos) + insert + line.slice(pos); pos += insert.length; redraw();
      return;
    }
    const lcp = commonPrefix(candidates);
    if (lcp.length > typed.length) {
      const insert = lcp.slice(typed.length);
      line = line.slice(0, pos) + insert + line.slice(pos); pos += insert.length; redraw();
      return;
    }
    process.stdout.write('\\n' + candidates.join('  ') + '\\n');
    redraw();
  };

  const drain = async () => {
    if (busy) return;
    busy = true;
    // Running something is the end of waiting, and it is retracted BEFORE the first
    // command rather than after the last: everything from here until the prompt
    // comes back is work this shell is answerable for, including a command that
    // wedges before it ever spawns a child.
    awaiting(false);
    while (queue.length) {
      const l = queue.shift().trim();
      if (l) { try { await runLine(l); } catch (e) { process.stderr.write(String((e && e.message) || e) + '\\n'); } }
    }
    busy = false;
    prompt();
  };

  const submit = () => {
    process.stdout.write('\\n');
    const cmd = line;
    if (cmd.trim() && history[history.length - 1] !== cmd) history.push(cmd);
    histIdx = history.length;
    queue.push(cmd);
    line = ''; pos = 0;
    drain();
  };

  // Mark that an interactive terminal is attached. Child processes inherit this
  // (spawned with env: process.env), so tools like \`ls\` can enable color only in
  // a real terminal. Batch mode (\`sh script\` / \`sh -c\`, used by CI) never sets
  // it, keeping captured/piped output plain.
  process.env.VV_TTY = '1';

  process.stdin.setRawMode && process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdout.write('Vivari shell — type commands, Enter to run.\\n');
  prompt();

  // Auto-run a command at startup (VV_RUN), exactly as if the user had typed it.
  // Used by the demo "Run" button so a dev server runs IN this shell tab (its
  // lifecycle == the tab's): echo it after the prompt, then execute. If it is a
  // long-running server the drain stays busy on it (the tab is "held" like a real
  // \`npm run dev\`); Ctrl+C / closing the tab kills it. Control returns to an
  // interactive prompt if/when it exits.
  const auto = process.env.VV_RUN;
  if (auto) { process.stdout.write(auto + '\\n'); queue.push(auto); drain(); }

  process.stdin.on('data', (buf) => {
    const s = typeof buf === 'string' ? buf : buf.toString('utf8');
    // A foreground job owns stdin: Ctrl+C interrupts it (SIGINT to every stage of
    // a pipeline); otherwise pass keystrokes straight through to the first stage,
    // byte for byte, no line-edit/echo: the program drives the display, and its own
    // runtime turns Enter's \\r into \\n unless it asked for raw mode.
    if (currentChild) {
      if (s.indexOf('\\x03') !== -1) { if (currentKill) currentKill('SIGINT'); else { try { currentChild.kill('SIGINT'); } catch (e) {} } }
      else { const sink = fd0(currentChild); if (sink) { try { sink.write(buf); } catch (e) {} } }
      return;
    }
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      // CSI sequence: ESC [ <code>. Arrow keys, Home/End, Delete.
      if (ch === '\\x1b' && s[i + 1] === '[') {
        const code = s[i + 2];
        if (code === 'A') { // up → previous history entry
          if (histIdx > 0) { histIdx--; setLine(history[histIdx]); }
          i += 2; continue;
        }
        if (code === 'B') { // down → next history entry (or a fresh empty line)
          if (histIdx < history.length - 1) { histIdx++; setLine(history[histIdx]); }
          else if (histIdx < history.length) { histIdx = history.length; setLine(''); }
          i += 2; continue;
        }
        if (code === 'C') { if (pos < line.length) { pos++; process.stdout.write('\\x1b[C'); } i += 2; continue; } // right
        if (code === 'D') { if (pos > 0) { pos--; process.stdout.write('\\x1b[D'); } i += 2; continue; }          // left
        if (code === 'H') { pos = 0; redraw(); i += 2; continue; }               // Home
        if (code === 'F') { pos = line.length; redraw(); i += 2; continue; }     // End
        if (code === '3' && s[i + 3] === '~') { // Delete (forward)
          if (pos < line.length) { line = line.slice(0, pos) + line.slice(pos + 1); redraw(); }
          i += 3; continue;
        }
        if (code === '1' && s[i + 3] === '~') { pos = 0; redraw(); i += 3; continue; }            // Home
        if (code === '4' && s[i + 3] === '~') { pos = line.length; redraw(); i += 3; continue; }  // End
        i += 2; continue; // unknown CSI: swallow so it isn't echoed as garbage
      }
      if (ch === '\\r' || ch === '\\n') { submit(); }
      else if (ch === '\\x7f' || ch === '\\b') { // backspace: delete before cursor
        if (pos > 0) { line = line.slice(0, pos - 1) + line.slice(pos); pos--; redraw(); }
      } else if (ch === '\\x03') { // Ctrl+C: abort the current line
        process.stdout.write('^C\\n'); line = ''; pos = 0; histIdx = history.length; if (!busy) prompt();
      } else if (ch === '\\x04') { // Ctrl+D on an empty line: exit
        if (!line.length) { process.stdout.write('\\n'); process.exit(0); }
      } else if (ch === '\\x01') { pos = 0; redraw(); }          // Ctrl+A → start of line
      else if (ch === '\\x05') { pos = line.length; redraw(); }  // Ctrl+E → end of line
      else if (ch === '\\t') { complete(); }                     // Tab → autocomplete
      else if (ch >= ' ') { // printable: insert at cursor
        line = line.slice(0, pos) + ch + line.slice(pos); pos++;
        if (pos === line.length) process.stdout.write(ch); else redraw();
      }
    }
  });
}

if (argv[2]) runBatch();
else runInteractive();
`,
  // grep, head, tail, wc, touch, cp, mv (programs/text-utils.js).
  ...TEXT_UTILS,
};
