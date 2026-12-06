// Spike (OFFLINE): diagnostics_channel, punycode and internal/util/colors are
// Node's own files now, and what is ours underneath them has to behave like Node.
//
// - diagnostics_channel used to be a stub whose channels never had subscribers,
//   so `subscribe()` was accepted and nothing was ever delivered: net's
//   `net.server.socket`, http's request channels and any library's own channel
//   (undici, fastify, pino) were silent. Underneath it now: the `errors` and
//   `diagnostics_channel` bindings, `WeakReference`, and AsyncLocalStorage's
//   Node 26 `withScope()`, which runStores() enters bound stores through.
// - punycode and `new Buffer()` warn only for code the user wrote. That question
//   is internalBinding('util').isInsideNodeModules, which used to answer false for
//   everything, so a dependency calling Buffer() warned as if the user had.
// - util.styleText consults colors.js, which now runs Node 26's internal/tty.
//
// Each scenario runs on the host's real Node and in the VM and the transcripts
// must match. The one Node 26 rule an older host does not share (FORCE_COLOR
// beats NO_COLOR) is asserted outright instead.
//
//   run:  node scripts/spike-node-lib-extras.mjs

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { bootSpikeKernel, writeProject } from "./lib/spike-harness.mjs";

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};

const SCENARIOS = [
  {
    name: "channel: subscribe, publish, hasSubscribers, unsubscribe",
    file: "dc-basic.js",
    src: `const dc = require('diagnostics_channel');
const seen = [];
const ch = dc.channel('my');
seen.push('has0:' + ch.hasSubscribers + ':' + dc.hasSubscribers('my'));
const fn = (m, n) => seen.push('msg:' + String(n) + ':' + m.x);
dc.subscribe('my', fn);
ch.subscribe((m) => seen.push('direct:' + m.x));
seen.push('has1:' + ch.hasSubscribers);
ch.publish({ x: 1 });
seen.push('unsub:' + dc.unsubscribe('my', fn) + ':' + dc.unsubscribe('my', fn));
ch.publish({ x: 2 });
seen.push('same:' + (dc.channel('my') === ch) + ':' + (ch instanceof dc.Channel));
const sym = Symbol('s'); dc.channel(sym).subscribe(() => seen.push('symbol'));
dc.channel(sym).publish({});
try { dc.channel(1); } catch (e) { seen.push(e.code); }
console.log('OUT ' + seen.join(' | '));
`,
  },
  {
    name: "a subscriber that throws is reported as uncaught, after the others ran",
    file: "dc-throw.js",
    src: `const dc = require('diagnostics_channel');
const seen = [];
process.on('uncaughtException', (e) => { seen.push('uncaught:' + e.message); });
const ch = dc.channel('t');
ch.subscribe(() => { throw new Error('sub'); });
ch.subscribe(() => seen.push('second-ran'));
ch.publish({});
seen.push('publish-returned');
setTimeout(() => console.log('OUT ' + seen.join(' | ')), 10);
`,
  },
  {
    name: "bindStore + runStores enter the store for the call and leave it after",
    file: "dc-stores.js",
    src: `const dc = require('diagnostics_channel');
const { AsyncLocalStorage } = require('async_hooks');
const seen = [];
const ch = dc.channel('s');
const als = new AsyncLocalStorage();
ch.bindStore(als, (d) => 'S' + d.x);
seen.push('has:' + ch.hasSubscribers);
seen.push('ret:' + ch.runStores({ x: 1 }, function (a) { seen.push('in:' + als.getStore() + ':' + a + ':' + this.t); return 'r'; }, { t: 'this' }, 'arg'));
seen.push('after:' + als.getStore());
ch.bindStore(als, () => { throw new Error('transform'); });
process.on('uncaughtException', (e) => seen.push('uncaught:' + e.message));
ch.runStores({ x: 2 }, () => seen.push('in2:' + als.getStore()));
seen.push('unbind:' + ch.unbindStore(als) + ':' + ch.hasSubscribers);
const s = als.withScope('W'); seen.push('scope:' + als.getStore()); s[Symbol.dispose](); seen.push('disposed:' + als.getStore());
setTimeout(() => console.log('OUT ' + seen.join(' | ')), 10);
`,
  },
  {
    name: "tracingChannel: sync, throwing, promise and callback traces",
    file: "dc-tracing.js",
    src: `const dc = require('diagnostics_channel');
const seen = [];
const tc = dc.tracingChannel('t');
seen.push('has0:' + tc.hasSubscribers);
const h = {
  start: (c) => seen.push('start:' + c.id),
  end: (c) => seen.push('end:' + c.id + ':' + c.result),
  asyncStart: (c) => seen.push('astart:' + c.id),
  asyncEnd: (c) => seen.push('aend:' + c.id + ':' + c.result),
  error: (c) => seen.push('error:' + c.id + ':' + c.error.message),
};
tc.subscribe(h);
seen.push('has1:' + tc.hasSubscribers);
tc.traceSync(() => 7, { id: 'sync' });
try { tc.traceSync(() => { throw new Error('boom'); }, { id: 'throw' }); } catch (e) { seen.push('caught:' + e.message); }
tc.traceCallback((a, cb) => setImmediate(() => cb(null, a * 2)), -1, { id: 'cb' }, null, 21, (err, v) => {
  seen.push('cb-result:' + v);
  tc.tracePromise(async () => 9, { id: 'promise' }).then(() => tc.tracePromise(async () => { throw new Error('rej'); }, { id: 'reject' })).catch((e) => {
    seen.push('rejected:' + e.message);
    tc.unsubscribe(h);
    seen.push('has2:' + tc.hasSubscribers);
    console.log('OUT ' + seen.join(' | '));
  });
});
`,
  },
  {
    name: "net publishes its lifecycle channels to a subscriber",
    file: "dc-net.js",
    src: `const dc = require('diagnostics_channel');
const net = require('net');
const seen = [];
dc.subscribe('net.server.listen:asyncStart', () => seen.push('listen-start'));
dc.subscribe('net.server.listen:asyncEnd', () => seen.push('listen-end'));
dc.subscribe('net.server.socket', (m) => seen.push('server-socket:' + (m.socket instanceof net.Socket)));
dc.subscribe('net.client.socket', (m) => seen.push('client-socket:' + (m.socket instanceof net.Socket)));
const srv = net.createServer((s) => s.end()).listen(0, () => {
  net.connect(srv.address().port).on('close', () => { srv.close(); console.log('OUT ' + seen.join(' | ')); });
});
`,
  },
  {
    name: "punycode works and warns about the user's own require",
    file: "puny-user.js",
    stderr: true,
    src: `const p = require('punycode');
console.log('OUT ' + [p.toASCII('mañana.com'), p.toUnicode('xn--maana-pta.com'), p.encode('ü'), p.ucs2.decode('a😀').join(','), p.version].join(' | '));
`,
  },
  {
    name: "punycode required from node_modules does not warn",
    file: "puny-dep.js",
    stderr: true,
    src: `console.log('OUT ' + require('dep-puny'));`,
  },
  // Two processes, not one: DEP0005 is printed once per process, so a single
  // process calling Buffer() from both places prints the same one line whoever
  // triggered it, and could not tell a correct check from one that always says no.
  {
    name: "Buffer() from a dependency does not warn",
    file: "buf-dep.js",
    stderr: true,
    src: `require('dep-buf'); console.log('OUT dep-only');`,
  },
  {
    name: "Buffer() from user code warns",
    file: "buf-user.js",
    stderr: true,
    src: `new Buffer(1); console.log('OUT user');`,
  },
  {
    name: "util.styleText follows FORCE_COLOR, NO_COLOR and TERM",
    file: "colors.js",
    src: `const util = require('util');
const seen = [];
const env = process.env;
for (const k of ['FORCE_COLOR', 'NO_COLOR', 'NODE_DISABLE_COLORS', 'TERM']) delete env[k];
const probe = (tag, vars) => {
  for (const k of ['FORCE_COLOR', 'NO_COLOR', 'NODE_DISABLE_COLORS', 'TERM']) delete env[k];
  Object.assign(env, vars);
  seen.push(tag + '=' + JSON.stringify(util.styleText('red', 'x')));
};
probe('none', {});
probe('force1', { FORCE_COLOR: '1' });
probe('force-empty', { FORCE_COLOR: '' });
probe('force3', { FORCE_COLOR: '3' });
probe('force0', { FORCE_COLOR: '0' });
probe('force-nonsense', { FORCE_COLOR: 'nonsense' });
probe('nocolor', { NO_COLOR: '1' });
probe('dumb', { TERM: 'dumb' });
probe('nostream', { FORCE_COLOR: '0' }); seen.push('validate-off=' + JSON.stringify(util.styleText('red', 'x', { validateStream: false })));
console.log('OUT ' + seen.join(' | '));
`,
  },
];

const DEPS = {
  "node_modules/dep-puny/index.js": "module.exports = require('punycode').encode('ü');",
  "node_modules/dep-buf/index.js": "new Buffer(2); module.exports = 1;",
};

// Only the warning lines: the pid differs by design, and the trailing hint is
// identical on both sides but carries the binary's name.
const normStderr = (s) =>
  s
    .split("\n")
    .filter((l) => /^\(node:\d+\)/.test(l))
    .map((l) => l.replace(/\(node:\d+\)/, "(node:PID)"))
    .join(" ⏎ ");
const outLines = (s) => s.split("\n").filter((l) => l.startsWith("OUT ")).join(" / ");

// ── the host's real Node ─────────────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vv-node-lib-extras-"));
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
  fs.writeFileSync(path.join(tmp, rel), text);
};
for (const [rel, text] of Object.entries(DEPS)) write(rel, text);
const hostOut = [];
for (const s of SCENARIOS) {
  write(s.file, s.src);
  const r = spawnSync(process.execPath, [s.file], { cwd: tmp, encoding: "utf8", timeout: 20000, env: { PATH: process.env.PATH } });
  let out = r.status === 0 ? outLines(r.stdout) : "HOST_FAILED: " + r.stderr;
  if (s.stderr) out += " // " + normStderr(r.stderr);
  hostOut.push(out);
}

// ── the VM ───────────────────────────────────────────────────────────────────
const h = await bootSpikeKernel();
const DIR = "/t";
const files = { ...DEPS };
for (const s of SCENARIOS) files[s.file] = s.src;
// Node 26 only: FORCE_COLOR set alongside NO_COLOR wins, with one warning.
files["colors-both.js"] = `const util = require('util');
process.env.NO_COLOR = '1'; process.env.FORCE_COLOR = '3';
const a = util.styleText('red', 'x'); const b = util.styleText('red', 'y');
console.log('OUT ' + JSON.stringify(a) + ' ' + JSON.stringify(b));
`;
writeProject(h.kernel, DIR, files);

const vmOut = [];
for (const s of SCENARIOS) {
  const r = await h.kernel.start("node", [`${DIR}/${s.file}`], { cwd: DIR, capture: true });
  let out = outLines(r.stdout || "");
  if (out && s.stderr) out += " // " + normStderr(r.stderr || "");
  vmOut.push(out || `VM_NO_OUTPUT (code=${r.code}) ${(r.stderr || "").split("\n").slice(0, 3).join(" ")}`);
}
const both = await h.kernel.start("node", [`${DIR}/colors-both.js`], { cwd: DIR, capture: true });

console.log("== the VM's transcript matches real Node's, scenario by scenario ==");
for (const [i, s] of SCENARIOS.entries()) {
  const same = hostOut[i] === vmOut[i] && hostOut[i].startsWith("OUT ");
  ok(same, s.name);
  if (!same) {
    console.log("      host: " + hostOut[i]);
    console.log("      vm:   " + vmOut[i]);
  }
}

// ── stated outright, so a drifting host cannot redefine them ─────────────────
console.log("\n== the invariants, stated outright ==");
const at = (file) => vmOut[SCENARIOS.findIndex((s) => s.file === file)];
ok(at("dc-basic.js").includes("msg:my:1 | direct:1"), "a subscriber receives what is published");
ok(at("dc-stores.js").includes("in:S1:arg:this") && at("dc-stores.js").includes("after:undefined"), "runStores enters the bound store and leaves it");
ok(at("dc-net.js").includes("server-socket:true"), "net.server.socket reaches a subscriber (the old stub never delivered it)");
ok(/DEP0040/.test(at("puny-user.js")) && !/DEP0040/.test(at("puny-dep.js")), "DEP0040 for the user's require, none for a dependency's");
ok(/DEP0005/.test(at("buf-user.js")) && !/DEP0005/.test(at("buf-dep.js")), "DEP0005 for the user's Buffer() and not the dependency's");
ok(
  outLines(both.stdout || "") === 'OUT "\\u001b[31mx\\u001b[39m" "\\u001b[31my\\u001b[39m"' &&
    (both.stderr.match(/The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set\./g) || []).length === 1,
  "Node 26: FORCE_COLOR beats NO_COLOR, with one warning",
);

await h.shutdown?.();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
