// Spike (OFFLINE): util.parseEnv and process.loadEnvFile behave like Node's.
//
// WHY THIS EXISTS. lib/util.js does `return binding.parseEnv(content)`, and the binding
// table had no parseEnv — so util.parseEnv was a FUNCTION that threw "binding.parseEnv is
// not a function" the moment anything called it. Nitro v3's c12 reads
// `nodeUtil.parseEnv` once and falls back to the `dotenv` package only when the value is
// FALSY, so it handed the throw straight to the dev server: a Vite 8 + nitro/vite project
// with a .env never printed its URL, and the downstream IDE could not test a project that
// uses a secret. In a bundled IDE the message names the minified binding
// ("oe.parseEnv is not a function"), which is why the report pointed at the consumer.
//
// PINNED TABLE PLUS A LIVE ORACLE. Node's parser (src/node_dotenv.cc) is BYTE-IDENTICAL
// from v22.20 through v26.14 — only the argument-scanning line moved — so the same
// vectors can be diffed against the HOST's util.parseEnv. That keeps the readable
// expectation in the pinned table AND catches a future Node that changes the rules
// (which is exactly the drift that made this a bug). Each vector names the C++ branch it
// pins, because the quirks are the contract: " is not an escape, ${VAR} is not
// expanded, a bare KEY line is dropped, and a key is never validated.
//
// The in-VM half exists because the SURFACE, not the parser, was broken: it asserts the
// binding is wired (typeof === "function"), that process.loadEnvFile is there with Node's
// precedence rule, and that `node --env-file` no longer carries its OWN, different parser.
//
//   run:  node scripts/spike-util-parseenv.mjs

import nodeUtil from "node:util";
import { bootSpikeKernel } from "./lib/spike-harness.mjs";
import { parseEnv } from "../packages/runtime/node/bindings/dotenv.js";
import { NODE_TAG } from "./vendor-node-lib.mjs";

let failed = 0;
const ok = (cond, msg, got) => {
  console.log((cond ? "  ok  " : "  FAIL") + "  " + msg + (got !== undefined ? "  (" + JSON.stringify(got) + ")" : ""));
  if (!cond) failed++;
};

// The literals this file must not contain: a dollar-brace (it would interpolate in the
// generator) and a backtick. Both are built at runtime instead.
const DOLLAR = "$" + "{HOME}";
const BT = String.fromCharCode(96);

console.log("== the parser, pinned to Node's Dotenv::ParseContent ==");
const VECTORS = [
  // KEY=VALUE, whitespace, empty values.
  ["A=1", { A: "1" }],
  ["A=", { A: "" }],
  ["A=   ", { A: "" }],
  ["A=  v  ", { A: "v" }],
  ["A = 1", { A: "1" }],
  ["A=a=b", { A: "a=b" }],
  ["A=1\n", { A: "1" }],
  // A line with no "=" is DROPPED, never an error.
  ["A", {}],
  ["A=1\nB", { A: "1" }],
  ["=value", {}],
  // Comments: only a "#" at the START of the trimmed line; a "#" in a value is a comment
  // with or without a space in front of it.
  ["# c\nA=1", { A: "1" }],
  ["A=1\n# c\n\nB=2", { A: "1", B: "2" }],
  ["A=value # comment", { A: "value" }],
  ["A=v\t#c", { A: "v" }],
  ["A=a#b", { A: "a" }],
  ["A=#b", { A: "" }],
  // A value region that trims to nothing swallows the newline: this is Node's, not a typo.
  ["A= \nB=2", { A: "B=2" }],
  ["A=\nB=2", { A: "", B: "2" }],
  // export prefix: needs the space, and is stripped before the key is used.
  ["export A=1", { A: "1" }],
  ["export   A = 1", { A: "1" }],
  ["exportA=1", { exportA: "1" }],
  // Quoted values: all three quote characters, and everything after the closing quote on
  // that line is discarded.
  ['A="q # not comment"', { A: "q # not comment" }],
  ["A='single'", { A: "single" }],
  ["A=" + BT + "tick" + BT, { A: "tick" }],
  ['A=""', { A: "" }],
  ['A="a"b', { A: "a" }],
  // The ONLY escape: \n, and only inside double quotes.
  ['A="l1\\nl2"', { A: "l1\nl2" }],
  ['A="a\\tb"', { A: "a\\tb" }],
  ["A='a\\nb'", { A: "a\\nb" }],
  ['A="say \\"hi\\""', { A: "say \\" }],
  // A double-quoted value may span lines; an unterminated quote keeps the opening one.
  ['A="x\ny"', { A: "x\ny" }],
  ['A="unterm\nB=2', { A: '"unterm', B: "2" }],
  // CRLF: every \r is removed up front, including inside a quoted value.
  ["A=1\r\nB=2", { A: "1", B: "2" }],
  ['A="x\r\ny"', { A: "x\ny" }],
  // No variable expansion: the literal text lands in the value.
  ["A=B=" + DOLLAR, { A: "B=" + DOLLAR }],
  // Duplicates: last one wins.
  ["A=1\nA=2", { A: "2" }],
  // Keys are not validated; a BOM is not stripped, so it becomes part of the key.
  ["A-B=1", { "A-B": "1" }],
  ["A B=1", { "A B": "1" }],
  ["\uFEFFA=1", { "\uFEFFA": "1" }],
  // After an UNQUOTED value Node trims what follows, so an indented "#" line is a
  // comment. After a quoted value it does not, and the same line is a key named "#c".
  // An unterminated quote goes through the unquoted path and trims too.
  ["A=1\n  # c=2", { A: "1" }],
  ["A=1\n\t#c=2", { A: "1" }],
  ['A="x"\n  #c=2', { "#c": "2", A: "x" }],
  ["A='x\n  #c=2", { A: "'x" }],
  // Keys come out in UTF-8 byte order (std::map<std::string>), which is code point order:
  // an astral character sorts AFTER U+FF01, where Array#sort would put it before.
  ["\u{1F600}=1\n\uFF01=2", { "\uFF01": "2", "\u{1F600}": "1" }],
];

const oracle = typeof nodeUtil.parseEnv === "function" ? nodeUtil.parseEnv : null;
// The host is the oracle ONLY when it is the line the runtime reports. Node 24 has
// util.parseEnv too, but predates two Node 26 rules (a null-prototype result, and
// `__proto__` as an ordinary own key), so comparing against it would be comparing
// against a different implementation. The pinned table is the Node-26 truth either
// way; only the host half is skipped, and the reason is printed.
const hostIsOracle = process.version === NODE_TAG;
if (oracle && !hostIsOracle) {
  console.log(
    `  note: host Node ${process.version} is not the runtime line (${NODE_TAG}); host-oracle checks skipped, the pinned table still asserts Node ${NODE_TAG} behaviour`,
  );
}
if (!oracle) console.log("  note: host Node has no util.parseEnv (<22.9), pinned table only");
for (const [src, want] of VECTORS) {
  const got = parseEnv(src);
  const same = JSON.stringify(got) === JSON.stringify(want);
  ok(same, JSON.stringify(src), same ? undefined : { got, want });
  if (oracle && hostIsOracle) {
    const reference = oracle(src);
    ok(JSON.stringify(reference) === JSON.stringify(got), "  same as the host parser", JSON.stringify(reference));
  }
}

console.log("== the object Node returns ==");
{
  // Upstream the object comes out of a std::map, so enumeration is byte-sorted, not in
  // file order. A consumer that diffs Object.keys sees the difference.
  const o = parseEnv("B=2\nA=1\nC=3");
  ok(JSON.stringify(Object.keys(o)) === '["A","B","C"]', "keys are enumerated in sorted order, like Node", Object.keys(o));
  ok(Object.getPrototypeOf(o) === null, "a null-prototype object, like Node's");
  if (oracle && hostIsOracle) ok(Object.getPrototypeOf(oracle("A=1")) === null, "  and the host's is one too");
  // On a null-prototype object `__proto__` is an ordinary key, so it is KEPT, and nothing
  // is polluted. An earlier version dropped it and asserted that Node does too, without
  // asking Node: it does not.
  const proto = parseEnv("__proto__=p");
  ok(JSON.stringify(Object.keys(proto)) === '["__proto__"]' && proto.__proto__ === "p", "__proto__=p is an own key", Object.keys(proto));
  if (oracle && hostIsOracle) ok(JSON.stringify(Object.entries(oracle("__proto__=p"))) === JSON.stringify(Object.entries(proto)), "  same as the host parser");
  ok(({}).p === undefined, "and pollutes nothing");
}

console.log("== in the VM: the binding is wired ==");
const h = await bootSpikeKernel();
const k = h.kernel;
k.mkdirp("/t");

// Files the guest parses, written here so the guest source itself needs no escapes.
k.writeFile("/t/.env", "A=file\nB=2\n");
k.writeFile("/t/cli.env", '# comment\nCLI_INLINE=value # trailing\nCLI_MULTI="l1\\nl2"\nexport CLI_EXPORTED = 7\nCLI_EMPTY=\nCLI_DOLLAR=' + DOLLAR + "\n");

const GUEST = [
  "const util = require('node:util');",
  "const out = {};",
  "out.version = process.version;",
  "out.typeofParseEnv = typeof util.parseEnv;",
  "out.own = Object.prototype.hasOwnProperty.call(util, 'parseEnv');",
  "out.basic = util.parseEnv('A=1').A;",
  "out.inline = util.parseEnv('A=v # c').A;",
  "out.noExpand = util.parseEnv('A=' + String.fromCharCode(36) + '{HOME}').A;",
  "out.nonString = (() => { try { util.parseEnv(42); return 'no throw'; } catch (e) { return e.code || e.name; } })();",
  "out.loadEnvFileType = typeof process.loadEnvFile;",
  "out.ret = String(process.loadEnvFile());",
  "out.fromEnv = process.env.A;",
  "out.fromFile = process.env.B;",
  "out.loadMissing = (() => { try { process.loadEnvFile('/t/missing.env'); return 'no throw'; } catch (e) { return e.code; } })();",
  "out.loadBadArg = (() => { try { process.loadEnvFile(42); return 'no throw'; } catch (e) { return e.code || e.name; } })();",
  "console.log('VV' + JSON.stringify(out));",
].join("\n");
k.writeFile("/t/probe.js", GUEST);

const run = async (argv, env) => {
  const r = await Promise.race([
    k.start("node", argv, { cwd: "/t", env, capture: true }),
    new Promise((resolve) => setTimeout(() => resolve({ code: "timeout", stdout: "", stderr: "" }), 20000)),
  ]);
  const line = (r.stdout || "").split("\n").find((l) => l.startsWith("VV"));
  return { code: r.code, stderr: r.stderr || "", value: line ? JSON.parse(line.slice(2)) : null };
};

{
  const r = await run(["/t/probe.js"], { PATH: "/bin", A: "from-env" });
  ok(r.code === 0 && r.value, "a guest process runs the probe", r.code === 0 ? undefined : r.stderr.slice(0, 400));
  const v = r.value || {};
  ok(v.typeofParseEnv === "function", "util.parseEnv is callable in the VM (it threw before)", v.typeofParseEnv);
  ok(v.own === true, "and is an own property of node:util, as on Node");
  ok(v.basic === "1", "KEY=VALUE parses inside the VM", v.basic);
  ok(v.inline === "v", "the in-VM parser strips inline comments", v.inline);
  ok(v.noExpand === DOLLAR, "no variable expansion, so a literal survives", v.noExpand);
  ok(v.nonString === "ERR_INVALID_ARG_TYPE", "a non-string throws Node's code, from the vendored lib/", v.nonString);
  ok(v.loadEnvFileType === "function", "process.loadEnvFile exists (it was undefined)", v.loadEnvFileType);
  ok(v.ret === "undefined", "loadEnvFile returns undefined", v.ret);
  ok(v.fromEnv === "from-env", "an already-set variable WINS over the file", v.fromEnv);
  ok(v.fromFile === "2", "and a missing one is added from the file", v.fromFile);
  ok(v.loadMissing === "ENOENT", "a missing file is a plain ENOENT", v.loadMissing);
  ok(v.loadBadArg === "ERR_INVALID_ARG_TYPE", "a non-path argument is ERR_INVALID_ARG_TYPE", v.loadBadArg);
}

{
  // node --env-file used to be a SECOND parser with different rules (no inline comments,
  // no multi-line quoted values, no \n unescaping). It now shares util.parseEnv, so the
  // file below has to come out exactly like the parser says.
  const CLI = "const o = { inline: process.env.CLI_INLINE, multi: process.env.CLI_MULTI, exported: process.env.CLI_EXPORTED, empty: process.env.CLI_EMPTY, dollar: process.env.CLI_DOLLAR };" +
    "console.log('VV' + JSON.stringify(o));";
  const r = await run(["--env-file=/t/cli.env", "-e", CLI], { PATH: "/bin" });
  const v = r.value || {};
  ok(r.code === 0 && r.value, "node --env-file runs", r.code === 0 ? undefined : r.stderr.slice(0, 400));
  ok(v.inline === "value", "--env-file strips an inline comment, like the parser", v.inline);
  ok(v.multi === "l1\nl2", "--env-file honours a multi-line double-quoted value and its newline escape", v.multi);
  ok(v.exported === "7", "--env-file honours the export prefix", v.exported);
  ok(v.empty === "", "--env-file keeps an empty value", v.empty);
  ok(v.dollar === DOLLAR, "--env-file does not expand variables", v.dollar);
}

{
  // Several files: the LATER file wins between files, and the starting environment wins
  // over all of them (measured on host Node). The shim used to let the first file win.
  k.writeFile("/t/a.env", "ORDER=a\nONLY_A=1\nPRESET=file\n");
  k.writeFile("/t/b.env", "ORDER=b\nPRESET=file\n");
  const CLI = "console.log('VV' + JSON.stringify({ order: process.env.ORDER, onlyA: process.env.ONLY_A, preset: process.env.PRESET }));";
  const r = await run(["--env-file=/t/a.env", "--env-file-if-exists=/t/b.env", "-e", CLI], { PATH: "/bin", PRESET: "env" });
  const v = r.value || {};
  ok(v.order === "b", "with two --env-file flags the later file wins", v.order);
  ok(v.onlyA === "1", "and a key only the first file has is still set", v.onlyA);
  ok(v.preset === "env", "and the starting environment still wins over both", v.preset);
}

console.log(failed === 0 ? "\nall passed" : "\n" + failed + " check(s) failed");
// Explicit, like the other kernel spikes: the fs worker and the kernel's own timers keep
// the host loop alive, so a spike that only sets exitCode hangs until the CI timeout.
process.exit(failed === 0 ? 0 : 1);
