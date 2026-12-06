// Spike (OFFLINE): a program whose stdout is the terminal sees a TTY, and one whose
// stdout is a pipe does not; full-screen programs can read keys and move the cursor.
//
// WHY THIS EXISTS. process.stdout.isTTY was false for every process, so a program
// the interactive shell ran in the foreground could not tell it was drawing on a
// terminal. Nuxt's `nuxt dev` shows its dashboard (status panel, logs view,
// single-key shortcuts) only when stdout and stdin are TTYs, so it fell back to
// plain logs; and readline.emitKeypressEvents was a no-op, so the dashboard would
// not have heard its keys anyway. Now:
//   • the kernel decides `outputTty` per process (kernel-host/kernel.js
//     createProcess): a top-level process has it when it was given a terminal size
//     and is not captured; a child has it when it inherits its parent's terminal
//     stdout (child_process `stdio: 'inherit'`), which the shell does for a single
//     foreground command. A pipeline stage, a redirect, a captured run and a
//     `stdio: 'pipe'` child keep writing into a pipe, and stay false.
//   • a TTY stdout/stderr has tty.WriteStream's methods (builtins/process.js).
//   • emitKeypressEvents is Node's (node/internal/readline), and readline's cursor
//     helpers write Node's sequences to a TTY stream.
//
//   run:  node scripts/spike-terminal-tty.mjs

import { bootSpikeKernel } from "./lib/spike-harness.mjs";

let failed = 0;
const ok = (cond, msg, got) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg + (got !== undefined ? `  (${JSON.stringify(got)})` : ""));
  if (!cond) failed++;
};

const h = await bootSpikeKernel();
const k = h.kernel;
k.mkdirp("/tmp");
const SIZE = { cols: 100, rows: 30 };
const PROBE =
  "const t=require('tty');process.stdout.write(JSON.stringify({out:!!process.stdout.isTTY,err:!!process.stderr.isTTY,isatty:t.isatty(1),depth:process.stdout.getColorDepth?.()??null})+'\\n')";

// What the probe printed, out of everything the kernel's own terminal received.
async function probe(command, args, opts) {
  const start = h.out.length;
  const r = await k.start(command, args, { cwd: "/", env: { PATH: "/bin", TERM: "xterm-256color" }, ...opts });
  const text = (r.stdout || "") + h.out.slice(start).join("");
  const line = text.split("\n").find((l) => l.startsWith("{"));
  return line ? JSON.parse(line) : { missing: text.slice(-300) };
}

console.log("== who gets a TTY ==");
let p = await probe("node", ["-e", PROBE], { winsize: SIZE });
ok(p.out && p.err && p.isatty, "a top-level process given a terminal: stdout and stderr are TTYs, tty.isatty(1)", p);
ok(p.depth === 8, "…and getColorDepth() reads TERM=xterm-256color as 8 bits", p.depth);
p = await probe("node", ["-e", PROBE], {});
ok(p.out === false && p.isatty === false, "no terminal given: not a TTY", p);
p = await probe("node", ["-e", PROBE], { winsize: SIZE, capture: true });
ok(p.out === false, "captured output, even with a size: not a TTY", p);
p = await probe("sh", ["-c", `node -e "${PROBE.replace(/"/g, '\\"')}"`], { winsize: SIZE });
ok(p.out === true && p.err === true, "the shell's single foreground command inherits the terminal", p);
p = await probe("sh", ["-c", `node -e "${PROBE.replace(/"/g, '\\"')}" | cat`], { winsize: SIZE });
ok(p.out === false, "a pipeline stage writes into a pipe: not a TTY", p);
k.writeFile("/tmp/child.js", `const cp = require('child_process');
(async () => {
  for (const stdio of ['pipe', 'inherit']) {
    const c = cp.spawn('node', ['-e', ${JSON.stringify(PROBE)}], { stdio });
    if (stdio === 'pipe') c.stdout.on('data', (d) => process.stdout.write('pipe ' + d));
    await new Promise((resolve) => c.on('close', resolve));
  }
})();`);
{
  const start = h.out.length;
  await k.start("node", ["/tmp/child.js"], { cwd: "/", env: { PATH: "/bin" }, winsize: SIZE });
  const text = h.out.slice(start).join("");
  const piped = text.match(/pipe (\{.*\})/);
  const inherited = text.split("\n").find((l) => l.startsWith("{"));
  ok(piped && JSON.parse(piped[1]).out === false, "child_process stdio 'pipe': not a TTY", piped && piped[1]);
  ok(inherited && JSON.parse(inherited).out === true, "child_process stdio 'inherit' from a TTY: a TTY", inherited);
}

console.log("== keys and the cursor ==");
k.writeFile("/tmp/keys.js", `const readline = require('readline');
readline.emitKeypressEvents(process.stdin);
process.stdin.setRawMode(true);
const seen = [];
process.stdin.on('keypress', (s, key) => {
  seen.push(key.name + (key.ctrl ? '+ctrl' : ''));
  if (key.name === 'q') {
    readline.cursorTo(process.stdout, 3);
    readline.moveCursor(process.stdout, -1, 2);
    readline.clearLine(process.stdout, 0);
    process.stdout.write('KEYS ' + seen.join(',') + '\\n');
    process.exit(0);
  }
});`);
{
  const start = h.out.length;
  const pid = k.launch("node", ["/tmp/keys.js"], { cwd: "/", env: { PATH: "/bin" }, winsize: SIZE });
  await new Promise((r) => setTimeout(r, 1500));
  k.sendStdin(pid, new TextEncoder().encode("l\x1b[A\x1b[Bxq"));
  for (let i = 0; i < 40 && !h.out.slice(start).join("").includes("KEYS"); i++) await new Promise((r) => setTimeout(r, 100));
  const text = h.out.slice(start).join("");
  ok(/KEYS l,up,down,x,q/.test(text), "emitKeypressEvents parses letters and arrow keys", text.match(/KEYS \S*/)?.[0]);
  ok(text.includes("\x1b[4G\x1b[1D\x1b[2B\x1b[2K"), "cursorTo / moveCursor / clearLine write Node's sequences to a TTY", text.slice(0, 40));
}
{
  const start = h.out.length;
  await k.start("node", ["-e", "require('readline').cursorTo(process.stdout, 3); process.stdout.write('DONE')"], { cwd: "/", env: { PATH: "/bin" } });
  const text = h.out.slice(start).join("");
  ok(text === "DONE", "…and nothing to a stream that is not one", text);
}

console.log("== tty.WriteStream is a stream ==");
// @clack/core (consola's prompt, which Nuxt uses to ask about telemetry) does
// exactly this. With plain-object tty streams `pipe` threw `dest.on is not a
// function` and every request to `nuxt dev` answered 500.
k.writeFile("/tmp/clack.js", `const tty = require('tty');
const { Writable, Readable } = require('stream');
const e = new tty.WriteStream(0);
let got = '';
e._write = (c, enc, cb) => { got += c; cb(); };
process.stdin.pipe(e);
new tty.WriteStream(1).write('VIA1\\n');
setTimeout(() => {
  process.stdout.write('PIPE ' + JSON.stringify({ w: e instanceof Writable, r: new tty.ReadStream(0) instanceof Readable, got }) + '\\n');
  process.exit(0);
}, 1000);`);
{
  const start = h.out.length;
  const pid = k.launch("node", ["/tmp/clack.js"], { cwd: "/", env: { PATH: "/bin" }, winsize: SIZE });
  await new Promise((r) => setTimeout(r, 600));
  k.sendStdin(pid, new TextEncoder().encode("abc"));
  for (let i = 0; i < 40 && !h.out.slice(start).join("").includes("PIPE"); i++) await new Promise((r) => setTimeout(r, 100));
  const text = h.out.slice(start).join("");
  const m = text.match(/PIPE (\{.*\})/);
  const res = m ? JSON.parse(m[1]) : null;
  ok(res && res.w && res.r, "tty.WriteStream and tty.ReadStream are a Writable and a Readable", m && m[1]);
  ok(res && res.got === "abc", "…stdin pipes into a WriteStream whose _write was replaced", res && res.got);
  ok(text.includes("VIA1"), "…and WriteStream(1) writes where process.stdout does", text.slice(0, 80));
}

console.log("== an inherited fd 0 gets the keystrokes, with Enter as its mode wants ==");
// `npm run dev` spawns the script with stdio:'inherit'. On a real machine the
// script reads the terminal directly; here keystrokes reach the foreground job,
// which is npm, and used to stop there, so a prompt under `npm run` (Nuxt's
// telemetry question) could not be answered. The parent below never reads stdin.
//
// Enter arrives as \r and the reader's line discipline decides: a raw-mode reader
// keeps \r (readline's `return`, which prompt libraries submit on), a cooked one
// gets \n. `sh` used to turn every \r into \n on the way through, so clack's yes/no
// prompt read Enter as a cursor key and flipped its answer instead of submitting.
k.writeFile("/tmp/inh-parent.js", `require('child_process').spawn('node', ['/tmp/inh-child.js', process.argv[2]], { stdio: 'inherit' }).on('exit', (c) => process.exit(c));`);
k.writeFile("/tmp/inh-child.js", `if (process.argv[2] === 'raw') process.stdin.setRawMode(true);
let got = '';
process.stdin.on('data', (d) => { got += d; if (got.includes('q')) { process.stdout.write('GOT ' + JSON.stringify(got) + '\\n'); process.exit(0); } });`);
for (const mode of ["raw", "cooked"]) {
  const want = mode === "raw" ? "a\rq" : "a\nq";
  for (const [label, cmd, args, typed] of [
    ["node parent", "node", ["/tmp/inh-parent.js", mode], ""],
    ["sh -c 'node parent'", "sh", ["-c", `node /tmp/inh-parent.js ${mode}`], ""],
    ["interactive sh", "sh", [], `node /tmp/inh-parent.js ${mode}\r`],
  ]) {
    const start = h.out.length;
    let exited = false;
    const pid = k.launch(cmd, args, { cwd: "/", env: { PATH: "/bin" }, winsize: SIZE });
    const target = typed ? null : pid;
    // Seeing `GOT ` means the grandchild is done, not that the process we
    // launched is: its exit still has to climb through the parent (and `sh`,
    // for the `sh -c` row), so sampling it at that moment raced, and lost on a
    // slow CI runner. A launched process is waited for until it is gone; the
    // interactive shell is never meant to exit, so it stops at `GOT `.
    const done = new Promise((r) => {
      const t = setInterval(() => {
        const finished = typed ? h.out.slice(start).join("").includes("GOT ") : !k.procs.has(pid);
        if (finished) { clearInterval(t); exited = !k.procs.has(pid) || !!typed; r(); }
      }, 50);
      setTimeout(() => { clearInterval(t); exited = !k.procs.has(pid) || !!typed; r(); }, 10000);
    });
    if (typed) {
      await new Promise((r) => setTimeout(r, 1200));
      k.sendStdin(pid, new TextEncoder().encode(typed));
    }
    await new Promise((r) => setTimeout(r, 1500));
    k.sendStdin(target ?? pid, new TextEncoder().encode("a\r"));
    await new Promise((r) => setTimeout(r, 200));
    k.sendStdin(target ?? pid, new TextEncoder().encode("q"));
    await done;
    const m = h.out.slice(start).join("").match(/GOT (".*")/);
    ok(m && JSON.parse(m[1]) === want, `${label}, ${mode}: the grandchild reads each key once, Enter as ${mode === "raw" ? "\\r" : "\\n"}`, m && m[1]);
    if (!typed) ok(exited, `${label}, ${mode}: …and the parent exits with it`);
    if (typed) k.stop(pid);
  }
}

console.log("== Ctrl-C in the interactive shell ==");
// The shell turns Ctrl-C into one SIGINT for its foreground job. It used to arrive
// twice when the handler made a syscall (the kernel's message and the SAB bit
// each delivered it, see dispatchSignalEvent in runtime/index.js), and Nuxt's dev
// server reads a second Ctrl-C as "exit now".
k.writeFile("/tmp/ctrlc.js", `const fs = require('fs');
process.stdin.setRawMode(true);
process.on('SIGINT', () => {
  fs.appendFileSync('/tmp/ctrlc.log', 'SIGINT\\n');
  setTimeout(() => process.exit(0), 500);
});
fs.writeFileSync('/tmp/ctrlc.log', '');
process.stdout.write('READY\\n');
setInterval(() => {}, 1000);`);
{
  const start = h.out.length;
  const sh = k.launch("sh", [], { cwd: "/", env: { PATH: "/bin" }, winsize: SIZE });
  await new Promise((r) => setTimeout(r, 1500));
  k.sendStdin(sh, new TextEncoder().encode("node /tmp/ctrlc.js\r"));
  for (let i = 0; i < 50 && !h.out.slice(start).join("").includes("READY"); i++) await new Promise((r) => setTimeout(r, 100));
  k.sendStdin(sh, new TextEncoder().encode("\x03"));
  await new Promise((r) => setTimeout(r, 1500));
  const log = k.readFile("/tmp/ctrlc.log");
  ok(log === "SIGINT\n", "one Ctrl-C is one SIGINT, though the handler makes a syscall", log);
  k.stop(sh);
}

console.log(failed ? `\nFAILED: ${failed}` : "\nPASS: the terminal is a TTY to the programs drawing on it, and only to them");
process.exit(failed ? 1 : 0);
