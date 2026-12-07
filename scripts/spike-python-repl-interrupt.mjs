// Ctrl-C at an idle Python prompt: KeyboardInterrupt and a fresh prompt, with the
// session's names intact.
//
// It used to kill the interpreter. At `>>>` the process is parked in the blocking
// stdin read (OP_READ_STDIN), where no JS handler can run, so the REPL registered
// its SIGINT handler only while a statement ran, and with no handler the kernel
// applies the default action. Now the REPL keeps the handler for the whole
// session, and the kernel ends a parked read with EINTR when it posts a caught
// signal (Kernel#signal), as read(2) does. Pyodide maps a thrown `code: "EINTR"`
// to the errno, which is what makes `input()` interruptible too: CPython's read
// loop checks signals on EINTR and finds the interrupt byte.
//
// The REAL runtime and the REAL vendored interpreter, in this process. What is
// modelled is the kernel's half, in `stdin()` below: a scripted SIGINT does what
// Kernel#signal does (no handler: the process dies; a handler: set the byte and
// answer the parked read with EINTR). That half is gated against the real kernel
// in spike-signals.mjs ("a caught signal ends a parked stdin read").

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const INDEX_URL = ROOT + "packages/studio/public/vendor/pyodide/";
if (!fs.existsSync(path.join(INDEX_URL, "pyodide.mjs"))) {
  console.log("SKIP: no vendored Pyodide (npm run vendor:pyodide)");
  process.exit(process.env.VV_REQUIRE_PYODIDE ? 1 : 0);
}

const { createPythonRuntime } = await import(ROOT + "packages/runtime/builtins/python.js");
const { INTERRUPT_SIGINT } = await import(ROOT + "packages/protocol/syscall.js");

let failed = 0;
const ok = (cond, name, extra = "") => {
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${!cond && extra ? "\n     " + extra : ""}`);
  if (!cond) failed++;
};

const SIGINT = Symbol("SIGINT");
const hostRequire = createRequire(import.meta.url);
const req = (name) => hostRequire(name.startsWith("node:") ? name : "node:" + name);

// One REPL session over a scripted stdin. Returns the transcript and how it ended.
async function session(script, { echo = true } = {}) {
  let out = "";
  const handlers = new Set();
  const handled = [];
  const interrupt = new Uint8Array(new SharedArrayBuffer(1));
  let killed = false;
  const queue = script.slice();

  globalThis.__ocReadStdin = () => {
    for (;;) {
      if (!queue.length || killed) return null;
      const next = queue.shift();
      if (next !== SIGINT) return next;
      // Kernel#signal, for a process parked in OP_READ_STDIN.
      if (handlers.size === 0) {
        killed = true;
        return null;
      }
      interrupt[0] = INTERRUPT_SIGINT;
      for (const fn of [...handlers]) setImmediate(() => fn("SIGINT"));
      const err = new Error("EINTR");
      err.code = "EINTR";
      throw err;
    }
  };

  const sink = { write: (s) => { out += typeof s === "string" ? s : Buffer.from(s).toString(); return true; } };
  const proc = {
    argv: ["node", "/bin/python.js"],
    env: { VV_PYODIDE_INDEX_URL: INDEX_URL, ...(echo ? { VV_TTY: "1" } : {}) },
    cwd: () => "/",
    platform: "linux",
    versions: { node: process.versions.node },
    stdout: sink,
    stderr: sink,
    on: (name, fn) => {
      if (name === "SIGINT") handlers.add(fn);
      return proc;
    },
    once: (name, fn) => proc.on(name, fn),
    off: (name, fn) => proc.removeListener(name, fn),
    removeListener: (name, fn) => {
      if (name === "SIGINT") handlers.delete(fn);
      return proc;
    },
    nextTick: (fn, ...a) => queueMicrotask(() => fn(...a)),
    exit: () => {},
  };
  const py = createPythonRuntime({
    process: proc,
    require: req,
    trackHost: () => {},
    interrupt,
    signalHandled: (name) => handled.push(name),
  }).install(INDEX_URL);
  const code = await py.repl();
  return { out, code, killed, handled, armedAfter: handlers.size };
}

// The banner differs by version; everything from the first prompt on is the test.
const fromPrompt = (s) => s.slice(s.indexOf(">>> "));

{
  const r = await session(["x = 5\n", SIGINT, "print(x)\n"]);
  ok(!r.killed, "Ctrl-C at an idle >>> does not end the interpreter");
  ok(fromPrompt(r.out) === ">>> x = 5\n>>> \nKeyboardInterrupt\n>>> print(x)\n5\n>>> \n",
    "it prints KeyboardInterrupt and a fresh prompt, and the names defined before it survive",
    JSON.stringify(fromPrompt(r.out)));
  ok(r.handled.includes("SIGINT"), "the kernel is told it was handled, so its force-kill window stands down");
  ok(r.code === 0 && r.armedAfter === 0, "Ctrl-D still ends the session with 0, and the handler goes with it");
}

{
  // A half-typed line and a half-typed block are both abandoned, as CPython does.
  const r = await session(["if True:\n", "pr", SIGINT, "print('fresh')\n"]);
  ok(fromPrompt(r.out) === ">>> if True:\n... pr\nKeyboardInterrupt\n>>> print('fresh')\nfresh\n>>> \n",
    "a half-typed block and line are dropped and the next prompt is a top-level one",
    JSON.stringify(fromPrompt(r.out)));
}

{
  // Inside input(), the same EINTR reaches CPython's own read, which checks signals
  // and raises in the statement. The session goes on. This case is green on the
  // old REPL too, since the handler was already armed while a statement ran: what
  // it was missing was the kernel waking the parked read, which is the half this
  // harness models and spike-signals.mjs gates.
  const r = await session(["name = input('? ')\n", SIGINT, "print('alive')\n"], { echo: false });
  ok(!r.killed, "Ctrl-C at an input() prompt does not end the interpreter");
  // CPython's own report: the statement's traceback, starting on the prompt's line.
  ok(/>>> \? Traceback \(most recent call last\):\n[^]*\nKeyboardInterrupt\n>>> alive\n>>> \n$/.test(r.out),
    "input() raises KeyboardInterrupt in the statement and the REPL carries on", JSON.stringify(r.out));
}

{
  // Two in a row at a prompt that answers both: two interrupts, not an escalation.
  const r = await session([SIGINT, SIGINT, "print(1 + 1)\n"]);
  const n = r.out.split("KeyboardInterrupt").length - 1;
  ok(n === 2 && /2\n>>> \n$/.test(r.out), `two Ctrl-Cs are two interrupts (${n})`, JSON.stringify(r.out));
}

if (failed) {
  console.log(`\nFAIL: ${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nOK: Ctrl-C at an idle Python prompt");
process.exit(0);
