// Spike (OFFLINE): the VM's `sh` against a real POSIX shell, idiom by idiom.
//
// WHY THIS EXISTS. `sh` in the VM is a small hand-written shell in
// packages/kernel-host/coreutils.js, and every gap in it has been found the same way:
// a user's script did the wrong thing, and that one construct got fixed. `npm run`
// hands every package.json script to it as `sh -c`, so a gap is not an edge case in
// an interactive toy, it is a script that silently misbehaves. This spike turns
// "whatever someone trips over next" into a measured list.
//
// HOW IT IS GATED. Each case runs under the host's real shells and in the VM, and
// stdout, stderr and the exit code must match. The oracle is `dash` (what /bin/sh is
// on the Linux CI runners) and `bash --posix`; a case where the two disagree is a
// bug in the corpus, not a finding, and fails the spike, so only portable behaviour
// is ever asserted. Paths differ between the two sides, so the scratch dir and HOME
// are printed as <D> and <HOME>.
//
// KNOWN_GAPS is the measured list of what the VM gets wrong today, each with a
// reason. A gap that starts passing also fails the spike, so the list cannot go
// stale in the comfortable direction: fix something, delete its entry.
//
// The corpus only uses programs the VM has (echo, cat, pwd, grep, head, tail, mkdir,
// rm, touch, node) plus shell builtins, so a mismatch is about the shell and not a
// missing binary. Where a builtin is missing (printf, test, read), that IS the gap.
//
//   run:  node scripts/spike-sh-diff.mjs            (gate)
//         node scripts/spike-sh-diff.mjs --report   (print every gap with its diff)

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { bootSpikeKernel, writeProject } from "./lib/spike-harness.mjs";

const REPORT = process.argv.includes("--report");

const SEED = {
  "in.txt": "apple\nbanana\ncherry\n",
  "g/a.txt": "A\n",
  "g/b.txt": "B\n",
  "g/c.md": "C\n",
};

// stderr: "exact" (default) compares bytes; "nonempty" only that something was
// printed, for shell error messages whose wording differs between dash and bash.
const CASES = [
  // --- quoting ---
  ["q-single", "echo 'a  b'"],
  ["q-double", 'echo "a  b"'],
  ["q-concat", "echo a'b'\"c\""],
  ["q-hash-in-quotes", 'echo "a # b"'],
  ["q-hash-in-word", "echo a#b"],
  ["q-comment", "echo a # trailing comment"],
  ["q-backslash-space", "echo a\\ b"],
  ["q-escaped-dquote", 'echo "say \\"hi\\""'],
  ["q-empty-arg", 'node -e "console.log(process.argv.length)" ""'],

  // --- variables ---
  ["v-expand", "echo $FOO"],
  ["v-braces", "echo ${FOO}x"],
  ["v-in-dquotes", 'echo "$FOO baz"'],
  ["v-sq-literal", "echo '$FOO'"],
  ["v-unset", 'echo "[$NOPE]"'],
  ["v-default", "echo ${NOPE:-dflt}"],
  ["v-assign-default", "echo ${NOPE:=x} $NOPE"],
  ["v-assign-use", "X=1; echo $X"],
  ["v-prefix-env", 'X=2 node -e "console.log(process.env.X)"'],
  ["v-prefix-scoped", 'X=3 true; echo "[$X]"'],
  ["v-export", 'export Y=4; node -e "console.log(process.env.Y)"'],
  ["v-inherited", 'node -e "console.log(process.env.FOO)"'],
  ["v-status", "false; echo $?"],
  ["v-word-split", 'V="a b"; node -e "console.log(process.argv.length)" $V'],
  ["v-tilde", "echo ~"],
  ["v-length", "echo ${#FOO}"],
  ["v-alt", 'echo "[${FOO:+set}][${NOPE:+set}]"'],
  ["v-error", "sh -c 'echo ${NOPE:?missing}; echo after' 2>/dev/null || echo failed"],
  ["v-positional", "sh -c 'echo $0 $# \"$1\" \"$@\"' name 'a b' c"],
  ["v-at-empty", "sh -c 'node -e \"console.log(process.argv.length)\" \"$@\"' name"],
  ["v-split-empty", 'V=""; node -e "console.log(process.argv.length)" $V "$V"'],
  ["q-sq-escape", "echo 'it'\\''s'"],

  // --- operators ---
  ["op-and", "true && echo yes"],
  ["op-and-skip", "false && echo no; echo after"],
  ["op-or", "false || echo fallback"],
  ["op-chain", "false || true && echo ok"],
  ["op-seq", "echo a; echo b"],
  ["op-exit-status", "false"],
  ["op-exit-builtin", "exit 3"],
  ["op-exit-midway", "echo a; exit 2; echo b"],
  ["op-not", "! false && echo negated"],
  ["op-newlines", "echo a\necho b"],
  ["op-continuation", "echo a \\\n  b"],

  // --- redirection ---
  ["r-out", "echo hi > o.txt; cat o.txt"],
  ["r-out-nospace", "echo hi>o.txt; cat o.txt"],
  ["r-append", "echo a > o; echo b >> o; cat o"],
  ["r-in", "cat < in.txt"],
  ["r-err-file", 'node -e "console.error(1)" 2> e.txt; cat e.txt'],
  ["r-to-stderr", "echo oops >&2"],
  ["r-1to2", "echo oops 1>&2"],
  ["r-2to1", 'node -e "console.error(1)" 2>&1'],
  ["r-2to1-pipe", 'node -e "console.error(1)" 2>&1 | cat'],
  ["r-order", 'node -e "console.log(1);console.error(2)" 2>&1 > /dev/null'],
  ["r-devnull", "echo hidden > /dev/null; echo shown"],
  ["r-devnull-both", 'node -e "console.log(1);console.error(2)" > /dev/null 2>&1; echo done'],
  ["r-truncate", "echo x > t; : > t; cat t; echo end"],
  ["r-both-file", 'node -e "console.log(1);console.error(2)" > f 2>&1; cat f'],
  ["r-err-only-pipe", 'node -e "console.log(1);console.error(2)" 2>&1 >/dev/null | cat'],
  ["r-builtin-pipe", "pwd | cat"],
  ["r-builtin-redirect", "pwd > p; cat p"],
  ["r-missing-in", "cat < nope || echo failed", { stderr: "nonempty" }],
  ["r-dev-stderr", "echo oops > /dev/stderr"],

  // --- pipes ---
  ["p-simple", "echo hello | cat"],
  ["p-grep", "cat in.txt | grep an"],
  ["p-three", "cat in.txt | grep a | head -n 1"],
  ["p-status-last-ok", "false | true; echo $?"],
  ["p-status-last-fail", "true | false; echo $?"],
  ["p-builtin", "pwd | cat"],

  // --- expansion ---
  ["e-cmdsub", 'echo "x$(echo y)z"'],
  ["e-backtick", "echo `echo y`"],
  ["e-arith", "echo $((1+2))"],
  ["e-glob", "echo g/*.txt"],
  ["e-cmdsub-nested", 'echo "x$(echo $(echo in))y"'],
  ["e-cmdsub-trailing", 'V=$(node -e "console.log(1);console.log()"); echo "[$V]"'],
  ["e-glob-nomatch", "echo *.nope"],
  ["e-glob-dir", "echo g/*.txt"],
  ["e-glob-quoted", 'echo "g/*"'],
  ["e-glob-class", "echo g/[ab].txt"],
  ["e-glob-dot", "touch .hid; echo *"],
  ["e-glob-nomatch", "echo g/*.zzz"],
  ["e-glob-quoted", 'echo "g/*.txt"'],

  // --- control flow ---
  ["c-if", "if true; then echo y; else echo n; fi"],
  ["c-if-multiline", "if true\nthen\n  echo y\nfi"],
  ["c-for", "for x in a b c; do echo $x; done"],
  ["c-while", "i=0; while [ $i -lt 3 ]; do echo $i; i=$((i+1)); done"],
  ["c-case", "case $FOO in b*) echo matched;; *) echo no;; esac"],
  ["c-subshell", "(cd g && pwd); pwd"],
  ["c-group-pipe", "{ echo a; echo b; } | cat"],
  ["c-function", 'f() { echo "f:$1"; }; f arg'],
  ["c-set-e", "set -e; false; echo not-reached"],
  ["c-args", "set -- x y; echo $# \"$@\""],
  ["c-nested-sh", "sh -c 'echo $1 $2' _ a b"],

  // --- builtins ---
  ["b-printf", "printf '%s-%s\\n' a b"],
  ["b-test-file", "[ -f in.txt ] && echo exists"],
  ["b-test-string", '[ "$FOO" = bar ] && echo eq'],
  ["b-test-z", '[ -z "$NOPE" ] && echo empty'],
  ["b-test-cmd", "test -d g && echo dir"],
  ["b-cd", "cd g && pwd"],
  ["b-cd-missing", "cd nope || echo failed", { stderr: "nonempty" }],
  ["b-cd-file", "cd in.txt || echo failed", { stderr: "nonempty" }],
  ["b-cd-then", "cd g && pwd"],
  ["b-exit-last", "false; exit"],
  ["b-not-found", "nosuchcmd; echo $?", { stderr: "nonempty" }],
  ["b-command-v", "command -v node >/dev/null && echo has-node"],
  ["b-heredoc", "cat <<EOF\nline $FOO\nEOF"],
  ["b-heredoc-quoted", "cat <<'EOF'\n$FOO\nEOF"],
  ["b-read", "echo val | { read v; echo got:$v; }"],
];

// What the VM gets wrong today, grouped by cause. Each line is a measured
// mismatch; see --report for the exact diff.
const NO_COMPOUND = "no compound commands: if/for/while/case/(...)/{...}/functions are run as programs";
const NO_TEST = "no test/[ builtin";
const KNOWN_GAPS = {
  "v-tilde": "no tilde expansion",
  "op-not": "no ! pipeline negation",
  "op-continuation": "backslash-newline is not a line continuation (lines are split before lexing)",
  "e-arith": "no arithmetic expansion $((...))",
  "c-if": NO_COMPOUND,
  "c-if-multiline": NO_COMPOUND + "; batch mode runs line by line",
  "c-for": NO_COMPOUND,
  "c-while": NO_COMPOUND,
  "c-case": NO_COMPOUND,
  "c-subshell": NO_COMPOUND,
  "c-group-pipe": NO_COMPOUND,
  "c-function": NO_COMPOUND,
  "c-set-e": "no set builtin (set -e, set --)",
  "c-args": "no set builtin (set -- x y)",
  "b-printf": "no printf builtin or program",
  "b-test-file": NO_TEST,
  "b-test-string": NO_TEST,
  "b-test-z": NO_TEST,
  "b-test-cmd": NO_TEST,
  "b-command-v": "no command builtin",
  "b-heredoc": "no here-documents",
  "b-heredoc-quoted": "no here-documents",
  "b-read": "no read builtin, and no { } group",
};

const HOST_NODE_DIR = path.dirname(process.execPath);
const ORACLES = [
  ["dash", ["dash", ["-c"]]],
  ["bash --posix", ["bash", ["--posix", "-c"]]],
].filter(([, [bin]]) => spawnSync(bin, ["-c", "true"]).status === 0);
if (!ORACLES.length) {
  console.log("  ✗ no oracle shell (dash or bash) on this host");
  process.exit(1);
}

function seedDir(dir) {
  for (const [rel, body] of Object.entries(SEED)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
}

const scrub = (s, dir, home) => String(s ?? "").split(dir).join("<D>").split(home).join("<HOME>");

function runHost([bin, pre], script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vv-sh-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vv-home-"));
  seedDir(dir);
  // stdout and stderr go to FILES, not to spawnSync's pipes. libuv makes those pipes
  // with socketpair(), and on Linux `> /dev/stderr` reopens /proc/self/fd/2, which
  // fails with ENXIO for a socket. macOS dups the fd instead, so the case passed
  // locally and both oracles failed on the CI runner. A file is what a shell's stderr
  // is when you redirect it, so the oracles see the ordinary case.
  const io = fs.mkdtempSync(path.join(os.tmpdir(), "vv-io-"));
  const outFd = fs.openSync(path.join(io, "out"), "w");
  const errFd = fs.openSync(path.join(io, "err"), "w");
  let r;
  try {
    r = spawnSync(bin, [...pre, script], {
      cwd: dir,
      env: { HOME: home, PATH: `${HOST_NODE_DIR}:/usr/bin:/bin`, FOO: "bar" },
      stdio: ["ignore", outFd, errFd],
      timeout: 15000,
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  const stdout = fs.readFileSync(path.join(io, "out"), "utf8");
  const stderr = fs.readFileSync(path.join(io, "err"), "utf8");
  // macOS puts the scratch dir under /var but pwd reports /private/var.
  const real = fs.realpathSync(dir);
  const out = { code: r.status, stdout: scrub(scrub(stdout, real, home), dir, home), stderr: scrub(scrub(stderr, real, home), dir, home) };
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(io, { recursive: true, force: true });
  return out;
}

const h = await bootSpikeKernel();
const VM_HOME = "/home/user";
let n = 0;
async function runVm(script) {
  const dir = `/t/c${n++}`;
  writeProject(h.kernel, dir, SEED);
  let timer;
  const r = await Promise.race([
    h.kernel.start("sh", ["-c", script], {
      cwd: dir,
      env: { HOME: VM_HOME, PATH: "/bin", FOO: "bar" },
      capture: true,
    }),
    new Promise((res) => { timer = setTimeout(() => res({ code: "TIMEOUT", stdout: "", stderr: "" }), 15000); }),
  ]);
  clearTimeout(timer);
  return { code: r.code, stdout: scrub(r.stdout, dir, VM_HOME), stderr: scrub(r.stderr, dir, VM_HOME) };
}

function same(a, b, opts) {
  if (a.code !== b.code || a.stdout !== b.stdout) return false;
  if (opts.stderr === "nonempty") return (a.stderr.length > 0) === (b.stderr.length > 0);
  return a.stderr === b.stderr;
}

const show = (r) => `code=${r.code} stdout=${JSON.stringify(r.stdout)} stderr=${JSON.stringify(r.stderr)}`;

let failed = 0;
const gaps = [];
console.log(`oracles: ${ORACLES.map(([n]) => n).join(", ")}; ${CASES.length} cases`);
for (const [name, script, opts = {}] of CASES) {
  const ref = runHost(ORACLES[0][1], script);
  let portable = true;
  for (const [oname, o] of ORACLES.slice(1)) {
    const other = runHost(o, script);
    if (!same(ref, other, opts)) {
      portable = false;
      console.log(`  ✗ ${name}: oracles disagree, fix the case\n      ${ORACLES[0][0]}: ${show(ref)}\n      ${oname}: ${show(other)}`);
    }
  }
  if (!portable) { failed++; continue; }
  const vm = await runVm(script);
  const match = same(ref, vm, opts);
  const known = Object.hasOwn(KNOWN_GAPS, name);
  if (!match) gaps.push(name);
  if (match && known) {
    failed++;
    console.log(`  ✗ ${name}: listed in KNOWN_GAPS but now matches, delete the entry`);
  } else if (!match && !known) {
    failed++;
    console.log(`  ✗ ${name}: VM differs from the oracle\n      want ${show(ref)}\n      got  ${show(vm)}`);
  } else if (!match && REPORT) {
    console.log(`  ~ ${name} (known: ${KNOWN_GAPS[name]})\n      want ${show(ref)}\n      got  ${show(vm)}`);
  }
}
for (const name of Object.keys(KNOWN_GAPS)) {
  if (!CASES.some(([n]) => n === name)) { failed++; console.log(`  ✗ KNOWN_GAPS names ${name}, which is not a case`); }
}

console.log(`\n${CASES.length - gaps.length}/${CASES.length} cases match the oracle; ${gaps.length} gaps (${Object.keys(KNOWN_GAPS).length} known)`);
console.log(failed ? `✗ ${failed} problem(s)` : "✓ sh-diff");
process.exit(failed ? 1 : 0);
