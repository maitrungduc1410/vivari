// The Node runtime shim. Given a shared-memory channel to the kernel, it wires
// up core builtins, globals, and a CommonJS module system, then runs a program
// exactly like `node <entry>` would - synchronously, inside a worker.

import { createSyscalls } from "./fs-client.js";
import { interruptView, takePendingSignals } from "../protocol/syscall.js";
import { createEventLoop, CAPTURE_FN } from "./loop.js";
import { createSignalDelivery } from "./signals.js";
import { createNodeModules } from "./node/loader.js";
import { createOs } from "./builtins/os.js";
import { createProcess } from "./builtins/process.js";
import { createChildProcess } from "./builtins/child_process.js";
import { createModuleSystem } from "./module.js";
import { createWebSocket } from "./websocket.js";
import { rewriteDynamicImportToGlobal } from "./esm.js";
import { isEsbuildInprocActive, esbuildWasmBytes } from "./esbuild-inproc-patch.js";
import { createBunRuntime } from "./builtins/bun.js";
import { createVivariSqliteHost } from "./builtins/bun-sqlite.js";
import {
  IPC_PATH_ENV,
  IPC_MODE_ENV,
  attachChannel,
  encodeMessage,
  normalizeMode,
  requireMessage,
} from "./builtins/bun-ipc.js";
import { createPythonRuntime } from "./builtins/python.js";
import { captureHostRealm, sealGuestRealm, installBunRealm } from "./realm.js";
import { installMessagePort } from "./message-port.js";
import { installWebGlobals } from "./web-globals.js";

// The host realm as it was before a single line of ours ran. Taken at module
// load, which is the last moment the answer is knowable: every global the runtime
// installs from here on is indistinguishable, afterwards, from one the browser
// put there. `realm.js` explains what is done with it and why.
const HOST_REALM = captureHostRealm(globalThis);

function createConsole(process, util, passthrough) {
  // In dev, Vite injects @vite/client into every module worker; its HMR banners
  // ("[vite] connecting...", "[vite] connected.", "[vite] server connection
  // lost. …", …) reach this console (which pipes to the guest terminal) once the
  // client's WebSocket opens after we've replaced globalThis.console. Keep that
  // dev-only noise in the real DevTools console instead of the guest terminal.
  // (No-op in production builds, which ship no @vite/client.)
  const relay =
    passthrough && typeof passthrough.debug === "function" ? passthrough : null;
  const isViteBanner = (a) => typeof a[0] === "string" && a[0].startsWith("[vite]");
  const toOut = (...a) => {
    if (relay && isViteBanner(a)) return void relay.debug(...a);
    process.stdout.write(util.format(...a) + "\n");
  };
  const toErr = (...a) => {
    if (relay && isViteBanner(a)) return void relay.debug(...a);
    process.stderr.write(util.format(...a) + "\n");
  };
  return {
    log: toOut,
    info: toOut,
    debug: toOut,
    warn: toErr,
    error: toErr,
    trace: toErr,
    dir: (o) => toOut(util.inspect(o)),
    assert: (cond, ...a) => {
      if (!cond) toErr("Assertion failed:", ...a);
    },
    // no-op timing/grouping/counting helpers. Kept complete (matching Node's
    // Console surface) because some libraries bind every method up front - e.g.
    // @edge-runtime/primitives (pulled by Next.js) does
    // `console.count.bind(console)`, `console.timeLog.bind(console)`, ... at load,
    // which throws "reading 'bind' of undefined" if any method is missing.
    time() {},
    timeEnd() {},
    timeLog() {},
    timeStamp() {},
    count() {},
    countReset() {},
    group() {},
    groupCollapsed() {},
    groupEnd() {},
    clear() {},
    dirxml(...a) {
      toOut(...a);
    },
    table(o) {
      toOut(util.inspect(o));
    },
  };
}

export function createRuntime({
  ctrl,
  data,
  notify,
  pid = 1,
  ppid = 0,
  argv = [],
  env = {},
  cwd = "/",
  // Is there a terminal on the other end of stdin? False for a CAPTURED process —
  // spawnSync, an internal kernel.start — where the only party who could send
  // stdin is parked waiting for this process to exit. Defaults true so an embedder
  // that does not pass it keeps the interactive behaviour it had.
  tty = true,
  // The terminal's size, { cols, rows }, when the spawner knows it (Vivari.spawn's
  // `terminal`, the studio's xterm). Null means "unknown" and keeps 80x24.
  winsize = null,
  // Is what stdout and stderr write to the terminal? Then they are TTYs (see
  // asTerminal in builtins/process.js). The kernel decides it (createProcess).
  outputTty = false,
  // Who answers a `*.localhost` name: "vm" (the virtual network, the default) or
  // "host" (the page's own fetch, like any outside host). Kernel-wide, from
  // BootOptions.localhostSubdomains; see localRule in node/bindings/net.js.
  localhostSubdomains = "vm",
  stdout = () => {},
  stderr = () => {},
  codec = null,
  cryptoCodec = null,
  // Host async_hooks (real AsyncLocalStorage) when running on a Node worker; null
  // in the browser. Delegated to by internal/async_hooks for cross-await context
  // propagation (Next.js App Router / RSC). See internal-binding.js.
  hostAsyncHooks = null,
  // Host worker_threads.markAsUntransferable (Node worker only) - used to protect the
  // Buffer pool's ArrayBuffer from being detached by a guest transferList. Null in
  // the browser (where the buffer.js detached-pool guard is the fallback).
  hostMarkUntransferable = null,
  // Worker threads (#16 stage 2b). `postRaw(msg, transfer)` sends a message to the
  // kernel with transferables (MessagePorts) - the shell provides it. `thread`
  // carries this worker's identity when it *is* a spawned thread.
  postRaw = null,
  thread = null,
  // child_process.fork child side: a dedicated IPC MessagePort to the parent.
  // When set, `process.send` / 'message' / connected / channel / disconnect are
  // bridged onto it (see below). Null for normal processes and worker threads.
  ipcPort = null,
  // Breakpoint debugger channel. `{ sab, send }`: `sab` is the debug-command
  // SharedArrayBuffer (kernel writes commands, this worker reads them while paused);
  // `send(jsonString)` posts a CDP event/response toward the frontend. Present only
  // when the process was spawned under a debug session (env VV_DEBUG=1). Null
  // otherwise → the debugger + instrumentation stay completely dormant.
  debug = null,
}) {
  // Signal delivery (packages/runtime/signals.js). Built after `process` is a
  // real EventEmitter (it needs newListener/emit), so the syscall park loop and
  // the event loop reach it through these forward declarations.
  let onPendingSignals = () => {};
  // Set once signal delivery exists (below). Lets a guest that handled a signal
  // and is deliberately still running say so — see signals.js.
  let signalStandDown = () => {};
  let drainSignals = () => {};
  let drainWinsize = () => {};
  let dispatchWinsizeEvent = () => {};
  let dispatchSignalEvent = () => {};

  const syscalls = createSyscalls({
    ctrl,
    data,
    notify,
    // Called while parked mid-syscall: queue only, never run guest code here.
    onSignal: (names) => onPendingSignals(names),
  });

  // Breakpoint debugger (packages/runtime/debugger.js). Created lazily in run() so
  // the parser (acorn) + backend code-split out of every non-debug process. Held
  // here so the returned `dispatchDebugCommand` can forward running-state commands.
  let __dbg = null;
  // The kernel is the authority on what gets debugged: it only wires a debug SAB
  // for a process it decided is a target (debug mode on / VV_DEBUG, minus the
  // shell + package-manager skip-list). So attaching on the SAB's presence alone
  // avoids depending on env propagation timing.
  // Which BACKEND a debug target gets. A `python` process is a Node guest whose
  // entry is our own launcher shim, so the JS backend would instrument that shim
  // — probes through a 2500-line file that only calls into Pyodide, a start gate
  // in front of it, and a target the user cannot set a useful breakpoint in. The
  // .py source never passes through the JS module loader; the interpreter that
  // runs it has its own debugging interface, and builtins/python-debugger.js
  // speaks the same CDP over the same SAB. So the kernel says which it is, and
  // exactly one of the two attaches.
  const debugIsPython = !!(debug && debug.sab && debug.lang === "python");
  const debugEnabled = !!(debug && debug.sab) && !debugIsPython;

  // Liveness counter for real net handles (Phase 2 #8): a listening net.Server or
  // an open socket keeps the loop alive, exactly like libuv's active handles.
  const netLiveness = { active: 0 };
  // Liveness counter for async children (#15): a running child keeps the parent's
  // loop alive so it can stream the child's output and see its exit.
  const childLiveness = { active: 0 };
  // Liveness counter for worker_threads (2b): a running Worker (parent side) or an
  // active parentPort 'message' listener (child side) keeps the loop alive.
  const threadLiveness = { active: 0 };
  // Liveness counter for host-backed async (WebAssembly.compile / fetch /
  // DecompressionStream via Response body readers). Their promises settle on the
  // HOST's queues, invisible to our loop, so a bare `node script.js` that only
  // `await`s one would otherwise exit before it resolves. Each in-flight op refs
  // the loop (like a libuv handle) and wakes the idle wait when it settles.
  const hostLiveness = { active: 0 };
  // Liveness counter for fs.watch (roadmap #19 stage B): a persistent FSWatcher
  // keeps the loop alive (like libuv's fs_event handle), so a bare `fs.watch`
  // script stays up until the watcher is closed.
  const watchLiveness = { active: 0 };
  // Liveness counter for WebSocket tunnels (roadmap #19 stage C): each live
  // browser<->in-VM ws relay connection keeps the loop turning so it can pump
  // frames (like an open socket handle).
  const wsLiveness = { active: 0 };
  // Liveness counter for Server-Sent Events tunnels: each live browser<->in-VM SSE
  // relay (a loopback GET holding an open text/event-stream response) keeps the loop
  // turning so it can pump chunks, like an open socket handle.
  const sseLiveness = { active: 0 };
  // Liveness counter for interactive stdin: while a consumer is actively reading
  // process.stdin (flowing / has a 'data' listener), it refs the loop like an
  // open TTY handle so an idle REPL/shell waits for the next keystroke instead of
  // exiting. Toggled by stdin.resume()/pause() below.
  const stdinLiveness = { active: 0 };
  // A counter that holds more than one kind of handle also counts each kind by
  // Node's name for it (`types`), so process.getActiveResourcesInfo() can say what
  // is holding the loop: a fork child's IPC channel and a Worker share
  // threadLiveness, a server and its sockets share netLiveness.
  const countResource = (live, name, delta) => {
    const types = live.types || (live.types = new Map());
    const n = (types.get(name) || 0) + delta;
    if (n > 0) types.set(name, n);
    else types.delete(name);
  };
  // Interactive stdin delivery: keystrokes the kernel pushes (host terminal ->
  // process worker -> here) are queued and drained inside a loop turn (doStdin),
  // like doNet/doChildren. Wired just below once `stream` exists.
  let drainStdin = () => {};
  let dispatchStdin = () => {};
  // Assigned once child_process is built; the loop drains child events through it.
  let drainChildEvents = () => {};
  // Assigned once worker_threads is required; the loop drains its queued events.
  let drainThreadEvents = () => {};
  let dispatchThreadEvent = () => {};
  // fs.watch delivery: change events pushed by the File System Worker are queued
  // and drained inside a loop turn (like doNet/doChildren). Wired just below.
  let drainWatchEvents = () => {};
  let dispatchWatchEvent = () => {};
  // How many ports this process has registered with the kernel (each real
  // net.Server.listen calls syscalls.listen). While non-zero, `doNet` drains
  // inbound requests on every `net` wake.
  const netServers = { count: 0 };

  // Bridges one external request (Service Worker / kernel.handleHttpRequest) into
  // this process's real http server. Wired below once the real http module exists.
  let bridgeHttp = null;

  // The process event loop (Phase 2 #5): real nextTick > microtask > timers >
  // immediate ordering, timers firing even while a server is idle. On a `net`
  // wake it drains queued requests and replays each through the real http stack
  // (Phase 2 #8 stage 2) so the server that answers is Node's own lib/http.js.
  const loop = createEventLoop({
    isAlive: () =>
      netLiveness.active > 0 ||
      childLiveness.active > 0 ||
      threadLiveness.active > 0 ||
      hostLiveness.active > 0 ||
      watchLiveness.active > 0 ||
      wsLiveness.active > 0 ||
      sseLiveness.active > 0 ||
      stdinLiveness.active > 0,
    doNet: () => {
      if (netServers.count === 0 || !bridgeHttp) return;
      for (;;) {
        const ev = syscalls.tryAccept();
        if (!ev) break;
        bridgeHttp(ev);
      }
    },
    doChildren: () => drainChildEvents(),
    doThreads: () => drainThreadEvents(),
    doWatch: () => drainWatchEvents(),
    doStdin: () => drainStdin(),
    doSignal: () => {
      drainWinsize();
      drainSignals();
    },
    onPark: (parked) => announceParked(parked),
  });

  // "I am parked waiting to be handed work." The stall watchdog reads silence and
  // cannot tell a worker waiting for a job from one wedged inside it; this is the
  // same answer the shell gives for a prompt (process.__awaitingInput), for the same
  // reason, over the same wire — a parked worker is not a second kind of problem, it
  // is a second kind of waiting.
  //
  // WHY IT IS SAFE TO EXCUSE, stated as the condition rather than the conclusion.
  // Two facts have to hold together, and neither is a guess:
  //
  //   1. The loop is parked. Established by the loop itself, not inferred from
  //      silence — a process wedged inside a callback never reaches that point.
  //   2. Every liveness counter except `threadLiveness` is zero, so no operation of
  //      its own is outstanding: no fetch in flight, no child process running, no
  //      socket, no watcher, no stdin. On a worker thread the remaining counter is
  //      normally its parentPort listener — an inbound channel it does not control.
  //      It cannot make progress; it can only be given some.
  //
  // The second condition is what keeps a real hang reportable. A process waiting on
  // something IT started — a fetch that never resolves, a child that never exits —
  // holds a different counter, stays unexcused, and is still reported. That is the
  // distinction the watchdog exists to draw, and it is drawn from handles rather
  // than from how long anything has been quiet.
  //
  // The exception, stated because the counter cannot tell them apart: `threadLiveness`
  // is incremented BOTH by the child-side parentPort listener and by each running
  // Worker on the parent side (node/lib/worker_threads.js), so a worker that spawns a
  // nested worker and parks waiting on it announces `work` too — waiting on something
  // it started, which the paragraph above says is excluded. The watchdog covers that
  // from the other side rather than here: the nested worker is watched under its own
  // name, and if it is one of the threads nobody can watch, `hasUnwatchedChild`
  // revokes this announcement (core/terminal-feedback.js). Splitting the counter would
  // state it more precisely at the cost of a second liveness channel through every
  // Worker path; the revocation already closes the hole.
  //
  // `isMainThread` is load bearing, not tidiness. Because of that same double
  // counting, a PARENT parked while its pool works — exactly the process worth
  // reporting when a pool hangs — would otherwise excuse itself.
  const parkedAwaitingWork = () =>
    !!(thread && !thread.isMainThread && thread.parentPort) &&
    threadLiveness.active > 0 &&
    netLiveness.active === 0 &&
    childLiveness.active === 0 &&
    hostLiveness.active === 0 &&
    watchLiveness.active === 0 &&
    wsLiveness.active === 0 &&
    sseLiveness.active === 0 &&
    stdinLiveness.active === 0;

  const announceParked = (parked) => announceAwaiting("work", parked && parkedAwaitingWork());

  const os = createOs();
  const process = createProcess({
    pid,
    ppid,
    argv,
    env,
    cwd,
    stdout,
    stderr,
    nextTick: loop.nextTick,
    // process.exit() flags the loop so drive() returns the right code even when
    // exit() is called from a raw Promise microtask (its throw would escape).
    onExit: (code) => loop.requestExit(code),
    winsize,
    outputTty,
  });

  // process.chdir() has to ask the filesystem. createProcess only normalizes the
  // path, which made chdir to a missing directory succeed silently: `cd nope || …`
  // in sh took the wrong branch and everything after `cd nope &&` ran in a
  // directory that does not exist. Node's error shape: the code, its message, and
  // `chdir '<from>' -> '<to>'`, with path and dest set.
  const setCwd = process.chdir;
  const CHDIR_ERRNO = { ENOENT: [-2, "no such file or directory"], ENOTDIR: [-20, "not a directory"], EACCES: [-13, "permission denied"], ELOOP: [-40, "too many symbolic links encountered"] };
  process.chdir = (dir) => {
    if (typeof dir !== "string") {
      const e = new TypeError('The "directory" argument must be of type string. Received ' + (dir === null ? "null" : typeof dir));
      e.code = "ERR_INVALID_ARG_TYPE";
      throw e;
    }
    const from = process.cwd();
    const parts = [];
    for (const c of ((dir.startsWith("/") ? "" : from + "/") + dir).split("/")) {
      if (!c || c === ".") continue;
      if (c === "..") parts.pop();
      else parts.push(c);
    }
    let code = null;
    try {
      if (syscalls.stat("/" + parts.join("/")).kind !== "dir") code = "ENOTDIR";
    } catch (err) {
      code = (err && (err.code || err.message)) || "ENOENT";
    }
    if (code) {
      const [errno, desc] = CHDIR_ERRNO[code] || [-2, code];
      const e = new Error(code + ": " + desc + ", chdir '" + from + "' -> '" + dir + "'");
      Object.assign(e, { errno, code, syscall: "chdir", path: from, dest: dir });
      throw e;
    }
    setCwd(dir);
  };

  // process.kill(pid, signal): send a signal to another process via the kernel,
  // the same path child.kill() takes. Tools that manage their own children by pid
  // rely on this - NestJS's watch mode kills the app child with process.kill()
  // before respawning it on each recompile. signal 0 is an existence probe.
  process.kill = (targetPid, signal = "SIGTERM") => {
    syscalls.kill(targetPid | 0, signal);
    return true;
  };

  // The capture callback replaces 'uncaughtException' for as long as it is set
  // (the loop reads it in raise()). Node's validation order is kept: the type is
  // checked before "already set", so a bad argument says so even while one is
  // active. Messages are Node's, measured on the host.
  Object.defineProperty(process, CAPTURE_FN, { value: null, writable: true, enumerable: false, configurable: true });
  process.setUncaughtExceptionCaptureCallback = (fn) => {
    if (fn === null) {
      process[CAPTURE_FN] = null;
      return;
    }
    if (typeof fn !== "function") {
      let shown;
      try {
        shown = typeof fn + " (" + String(fn) + ")";
      } catch {
        shown = typeof fn;
      }
      const e = new TypeError('The "fn" argument must be of type function or null. Received type ' + shown);
      e.code = "ERR_INVALID_ARG_TYPE";
      throw e;
    }
    if (process[CAPTURE_FN] !== null) {
      const e = new Error("`process.setupUncaughtExceptionCapture()` was called while a capture callback was already active");
      e.code = "ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET";
      throw e;
    }
    process[CAPTURE_FN] = fn;
  };
  process.hasUncaughtExceptionCaptureCallback = () => process[CAPTURE_FN] !== null;

  // Node's names for what keeps the loop alive: the ref'd handles, then one
  // "Timeout" per ref'd timer and one "Immediate" per pending ref'd immediate, as
  // Node lists them. Tools read it to explain a process that will not exit: Nuxt's
  // CLI calls it when a dev server overruns its shutdown budget, and before this
  // existed the TypeError replaced its "exiting anyway" with a hang.
  // Host-backed work other than fetch (WebAssembly.compile, response body reads)
  // has no handle in Node and is not listed.
  process.getActiveResourcesInfo = () => {
    const out = [];
    const add = (name, n) => {
      for (let i = 0; i < n; i++) out.push(name);
    };
    for (const live of [netLiveness, threadLiveness]) for (const [name, n] of live.types || []) add(name, n);
    add("ProcessWrap", childLiveness.active);
    add("FSEventWrap", watchLiveness.active);
    // The preview's WebSocket and SSE relays, and fetch, are connections in Node.
    add("TCPSocketWrap", wsLiveness.active + sseLiveness.active + pendingFetches.size);
    add(process.stdin?.isTTY ? "TTYWrap" : "PipeWrap", stdinLiveness.active);
    const { timers, immediates } = loop.handleStats();
    add("Timeout", timers);
    add("Immediate", immediates);
    return out;
  };

  // Wire the fs.watch host onto `process` (roadmap #19 stage B). The vendored
  // internal/fs/watchers builtin reaches this to register a watch with the File
  // System Worker and to receive the change events it pushes back. Each watchId is
  // unique per process; a persistent watcher refs the loop like a real fs handle.
  const watchHandlers = new Map(); // watchId -> (event, filename) => void
  const watchQueue = [];
  dispatchWatchEvent = (msg) => {
    watchQueue.push(msg);
    loop.wakeNet();
  };
  drainWatchEvents = () => {
    while (watchQueue.length) {
      const m = watchQueue.shift();
      const h = watchHandlers.get(m.watchId);
      if (h) h(m.event, m.filename);
    }
  };
  process.__fsWatch = {
    add: (watchId, path, recursive, persistent) => {
      syscalls.watch(watchId, path, !!recursive);
      if (persistent) {
        watchLiveness.active++;
        loop.wakeNet();
      }
    },
    remove: (watchId, persistent) => {
      try {
        syscalls.unwatch(watchId);
      } catch {
        /* FS worker gone */
      }
      if (persistent && watchLiveness.active > 0) watchLiveness.active--;
    },
    register: (watchId, handler) => watchHandlers.set(watchId, handler),
    unregister: (watchId) => watchHandlers.delete(watchId),
  };

  // "I am waiting, and this is what for." The stall watchdog reads silence and
  // cannot tell a process parked on something external from one wedged inside its
  // own work, so a process that knows which it is says so and the watchdog stays
  // quiet about it.
  //
  // ONE MESSAGE, CARRYING THE REASON, because there is one fact here with two
  // instances. This started as `awaiting-input` for a shell at a prompt, and the
  // second instance — a pool worker parked on its parentPort — arrived within the
  // month and would have fitted a second mechanism just as well. Two mechanisms
  // would have meant two suppression rules, two flags on the proc, and two chances
  // for the next kind of waiting to be added to neither. The class is waiting; the
  // reason says which kind, and is carried so a report can name it rather than
  // guess.
  //
  // It holds no state about whether a program IS waiting: the announcement is the
  // whole mechanism, so a program that stops announcing goes back to being watched
  // rather than staying excused by something this file remembered about it.
  //
  // What it does keep is which reasons are currently claimed, and that is not
  // bookkeeping — it is what stops the two announcers erasing each other. They run
  // unconditionally and independently: the shell calls `input` when it draws a prompt,
  // and the loop calls `work` on EVERY park and unpark, whatever the process is. So a
  // shell sitting at its prompt parks, the loop announces `work: false` (a main thread
  // is never parked-awaiting-work), and with one shared boolean that would retract the
  // prompt's standing claim and report the idle shell — the bug this whole mechanism
  // was added to fix. Keyed by reason, a claim can only be cleared by whoever made it.
  //
  // Only transitions of the OVERALL state go on the wire, which is also what keeps the
  // loop's per-park call free: for the common process that never awaits anything, both
  // sides of every park are already-false and nothing is sent.
  const awaitingClaims = new Set();
  const announceAwaiting = (reason, waiting) => {
    if (!postRaw) return;
    const before = awaitingClaims.size > 0;
    if (waiting) awaitingClaims.add(reason);
    else awaitingClaims.delete(reason);
    const after = awaitingClaims.size > 0;
    if (before === after) return;
    try {
      postRaw({ type: "awaiting", reason: after ? reason : null, waiting: after });
    } catch {
      /* kernel gone */
    }
  };

  // The interactive-input instance, and the API the shell already calls. Only
  // programs that TAKE interactive input have any business calling this — see the
  // prompt in kernel-host/coreutils.js, which is still its one caller.
  process.__awaitingInput = (waiting) => announceAwaiting("input", waiting);

  // Wire the worker_threads host onto `process` so the lazily-required
  // node:worker_threads builtin (2b) can read this thread's identity, spawn nested
  // workers (brokered by the kernel), and pump its events through our loop.
  process.__wtHost = {
    isMainThread: thread ? !!thread.isMainThread : true,
    threadId: thread ? thread.threadId | 0 : 0,
    workerData: thread ? thread.workerData : null,
    parentPort: thread ? thread.parentPort || null : null,
    wake: () => loop.wakeNet(),
    // `name` is Node's for the handle: "Worker", "ProcessWrap" for a fork (which
    // rides a Worker here), "MessagePort" for a port with listeners.
    retain: (name = "Worker") => {
      threadLiveness.active++;
      countResource(threadLiveness, name, 1);
      loop.wakeNet();
    },
    release: (name = "Worker") => {
      if (threadLiveness.active > 0) threadLiveness.active--;
      countResource(threadLiveness, name, -1);
      // Wake for the same reason retain() does, in the opposite direction: a
      // release can happen inside a HOST event callback (a MessagePort delivery
      // that closes its own port, say), and the loop is parked in waitForNext
      // with no reason to look again. Retaining without waking would miss work;
      // releasing without waking hangs a process that has just finished — which
      // is worse, because it looks like the deadlock it is only after 30s.
      loop.wakeNet();
    },
    registerDrain: (fn) => {
      drainThreadEvents = fn;
    },
    registerDispatch: (fn) => {
      dispatchThreadEvent = fn;
    },
    spawn: (reqId, spec, port, extraTransfer) => {
      // `port` is the child's parentPort end; `extraTransfer` are MessagePorts (and
      // other transferables) embedded in spec.workerData — both must be in the
      // transfer list or structuredClone rejects the ports ("could not be cloned").
      if (postRaw) {
        const transfer = extraTransfer && extraTransfer.length ? [port, ...extraTransfer] : [port];
        postRaw({ type: "thread-spawn", reqId, spec, port }, transfer);
      }
    },
    terminate: (reqId) => {
      if (postRaw) postRaw({ type: "thread-terminate", reqId });
    },
  };

  // Node's MessagePort semantics from the first line of the guest, not from its
  // first require('worker_threads'): on Node the global MessageChannel IS that
  // module's. Ports the guest was handed in workerData are the guest's from the
  // start. Everything the runtime itself listens on is not — see message-port.js.
  const messagePorts = installMessagePort(globalThis, process.__wtHost);
  if (messagePorts && thread && thread.workerData) messagePorts.markGuestIn(thread.workerData);

  // Expose the host's real markAsUntransferable so buffer.js's createPool() can mark
  // the shared pool untransferable to the platform's postMessage. Must be set BEFORE
  // the buffer module is first required (its top-level createPool runs on load).
  if (typeof hostMarkUntransferable === "function") {
    globalThis.__ocHostMarkUntransferable = hostMarkUntransferable;
  }

  // Path B: Node's REAL lib/ modules run on top of our internalBinding layer.
  // `path`, `buffer`, `fs`, `events` and `util` are vendored, unmodified Node
  // v26.14.0 source; `Buffer` is the real Buffer (Uint8Array subclass) over
  // internalBinding('buffer'), `fs` is Node's real lib/fs.js over
  // internalBinding('fs') (node/bindings/fs.js -> Rust VFS via the sync bridge),
  // and `events`/`util` run on our shared internal layer (util.inspect bridged).
  // Cross-process pipe (UNIX socket) bridge. The net binding uses `postRaw` to
  // relay socket bytes to the kernel (which forwards them to the peer process) and
  // `wake` to nudge the loop when inbound bytes arrive; it publishes `dispatch` so
  // kernel-delivered pipe messages route back into the binding. See bindings/net.js.
  const pipeBridge = { postRaw, wake: loop.wakeNet, dispatch: null };
  // The SQLite host behind BOTH node:sqlite and bun:sqlite: where the engine comes
  // from, which fs its VFS talks to, and the FS worker's lock table. One per process,
  // so the two modules share one wasm engine. Built on first use, by which point the
  // requires it closes over (declared further down) exist.
  let sqliteHost = null;
  const getSqliteHost = () =>
    sqliteHost ||
    (sqliteHost = createVivariSqliteHost({
      require: vvRootRequire,
      makeCwdRequire: () => moduleSystem.makeRequire(process.cwd() || cwd || "/"),
      process,
      lock: typeof syscalls.fileLock === "function" ? syscalls.fileLock : null,
    }));
  const nodeModules = createNodeModules({ hostBuiltin: (id) => (Object.prototype.hasOwnProperty.call(builtins, id) ? builtins[id] : undefined), process, syscalls, netLiveness, netServers, codec, cryptoCodec, hostAsyncHooks, pipeBridge, queueClose: loop.queueClose, sqliteHost: getSqliteHost, localhostSubdomains });
  const bufferModule = nodeModules.require("buffer");
  const Buffer = bufferModule.Buffer;
  const path = nodeModules.require("path");
  const EventEmitter = nodeModules.require("events");
  const util = nodeModules.require("util");
  const fs = nodeModules.require("fs");

  // ---- process.loadEnvFile --------------------------------------------------
  // Node 24's API, and the second caller of the SAME parser util.parseEnv exposes:
  // upstream both sit on one Dotenv, so a project cannot get one answer from its own
  // .env parse and another from the runtime. Returns undefined, and a variable already
  // present in process.env WINS over the file — Node's rule, and the reason a secret
  // passed through the dev-server environment keeps working when the file also has it.
  process.loadEnvFile = (file = ".env") => {
    const url = nodeModules.require("url");
    let spec;
    if (typeof file === "string") {
      spec = file;
    } else if (Buffer.isBuffer(file)) {
      spec = file.toString();
    } else if (file instanceof url.URL) {
      spec = url.fileURLToPath(file);
    } else {
      const received = file === null ? "null" : `type ${typeof file} (${String(file)})`;
      const err = new TypeError('The "path" argument must be of type string or an instance of Buffer or URL. Received ' + received);
      err.code = "ERR_INVALID_ARG_TYPE";
      throw err;
    }
    const parsed = util.parseEnv(fs.readFileSync(path.resolve(process.cwd(), spec), "utf8"));
    for (const key of Object.keys(parsed)) if (!(key in process.env)) process.env[key] = parsed[key];
  };
  const stream = nodeModules.require("stream");
  const streamPromises = nodeModules.require("stream/promises");
  const stringDecoder = nodeModules.require("string_decoder");
  const asyncHooks = nodeModules.require("async_hooks");
  const net = nodeModules.require("net");
  const timers = nodeModules.require("timers");
  const diagnosticsChannel = nodeModules.require("diagnostics_channel");
  const cluster = nodeModules.require("cluster");
  // Phase 2 #8 stage 2: `http` IS Node's real lib/http.js now (Brick 5 is gone).
  // The browser preview reaches it through the bridge wired below.
  const http = nodeModules.require("http");
  // NOTE: `assert` is deliberately NOT in the eager table below. It is served
  // lazily by the vendored `node/lib/assert.js`, so `require('assert')` and
  // `require('assert/strict')` return the two halves of ONE module. An eager
  // shim used to win here (module.js consults `builtins` before the loader),
  // which made the two ids structurally different objects.

  // ---- real event surface on `process` --------------------------------------
  // Node's `process` IS an EventEmitter, and real tools depend on it: npm's
  // logging/output (`proc-log`) is literally `process.emit('output'|'log', ...)`
  // consumed by a `process.on('output', ...)` handler, and libraries register
  // `process.on('exit'|'uncaughtException'|...)`. The boot stub's no-op on/emit
  // silently dropped every event (npm ran but printed nothing). Mix a genuine
  // EventEmitter's methods onto the existing process object (keeping its own
  // props like exit/stdout/cwd) and give it an unlimited listener budget.
  {
    const ee = new EventEmitter();
    ee.setMaxListeners(0);
    const chainable = new Set([
      "on", "addListener", "once", "prependListener", "prependOnceListener",
      "off", "removeListener", "removeAllListeners", "setMaxListeners",
    ]);
    const methods = [
      ...chainable,
      "getMaxListeners", "listeners", "rawListeners", "listenerCount", "eventNames", "emit",
    ];
    for (const m of methods) {
      process[m] = (...args) => {
        const r = ee[m](...args);
        return chainable.has(m) ? process : r; // Node returns the emitter (→ process) for chainable ops
      };
    }
  }
  // ---- process.emitWarning -----------------------------------------------------
  // Node's lib/internal/process/warning.js, minus --trace-warnings and
  // --redirect-warnings. It was missing entirely, and the vendored lib calls it
  // on real paths (timers' negative/NaN/overflow delays, mkdtemp templates,
  // fs.cp's timestamp precision, http's insecure parser, Buffer() DEP0005), so
  // each of those died as "process.emitWarning is not a function" instead of
  // warning. The default printer is an ordinary 'warning' listener, as in Node,
  // so listenerCount('warning') reads 1 there too.
  {
    const { codes: { ERR_INVALID_ARG_TYPE } } = nodeModules.require("internal/errors");
    const noWarnings = () =>
      process.env.NODE_NO_WARNINGS === "1" || (process.execArgv || []).includes("--no-warnings");
    let hintedTrace = false;
    process.emitWarning = function emitWarning(warning, type, code, ctor) {
      let detail;
      if (type !== null && typeof type === "object" && !Array.isArray(type)) {
        ctor = type.ctor;
        code = type.code;
        if (typeof type.detail === "string") detail = type.detail;
        type = type.type || "Warning";
      } else if (typeof type === "function") {
        ctor = type;
        code = undefined;
        type = "Warning";
      }
      if (type === undefined) type = "Warning";
      if (typeof code === "function") {
        ctor = code;
        code = undefined;
      }
      if (typeof type !== "string") throw new ERR_INVALID_ARG_TYPE("type", "string", type);
      if (code !== undefined && typeof code !== "string") throw new ERR_INVALID_ARG_TYPE("code", "string", code);
      if (typeof warning === "string") {
        const message = warning;
        warning = new Error(message);
        warning.name = String(type || "Warning");
        if (code !== undefined) warning.code = code;
        if (detail !== undefined) warning.detail = detail;
        if (typeof Error.captureStackTrace === "function") Error.captureStackTrace(warning, ctor || process.emitWarning);
      } else if (!(warning instanceof Error)) {
        throw new ERR_INVALID_ARG_TYPE("warning", ["Error", "string"], warning);
      }
      if (warning.name === "DeprecationWarning") {
        if (process.noDeprecation) return;
        if (process.throwDeprecation) throw warning;
      }
      process.nextTick(() => process.emit("warning", warning));
    };
    process.on("warning", (warning) => {
      if (!(warning instanceof Error) || noWarnings()) return;
      const isDeprecation = warning.name === "DeprecationWarning";
      if (isDeprecation && process.noDeprecation) return;
      const trace = process.traceProcessWarnings || (isDeprecation && process.traceDeprecation);
      let msg = `(node:${process.pid}) `;
      if (warning.code) msg += `[${warning.code}] `;
      if (trace && warning.stack) {
        msg += `${warning.stack}`;
      } else {
        msg += typeof warning.toString === "function" ? `${warning.toString()}` : Error.prototype.toString.call(warning);
      }
      if (typeof warning.detail === "string") msg += `\n${warning.detail}`;
      if (!trace && !hintedTrace) {
        hintedTrace = true;
        msg += "\n(Use `node --trace-warnings ...` to show where the warning was created)";
      }
      try {
        process.stderr.write(`${msg}\n`);
      } catch {}
    });
  }
  // Node's process.exit([code]) defaults to process.exitCode when code is omitted
  // (npm's exit-handler sets process.exitCode then calls process.exit()). The stub
  // exit() throws the loop's exit sentinel; wrap it to resolve the default here.
  {
    const rawExit = process.exit;
    process.exit = (code) =>
      rawExit(code == null ? (process.exitCode == null ? 0 : process.exitCode | 0) : code | 0);
  }

  // ---- signals ---------------------------------------------------------------
  // `process.on('SIGTERM'|'SIGINT', …)` is now real: the kernel posts the signal
  // to us (SAB bits + a message) and we emit it on a loop turn. Registering a
  // listener is also what tells the kernel to POST rather than APPLY the signal,
  // so a process with no handler keeps today's immediate termination. Deliberately
  // no loop-liveness ref, matching Node: a signal handler does not keep a
  // process alive on its own.
  {
    const signals = createSignalDelivery({ process, loop, postRaw });
    onPendingSignals = signals.onPending;
    drainSignals = signals.drain;
    // The kernel marks a signal in the SAB and posts a message, and either can
    // reach us first: the bits are harvested whenever we park in a syscall. So the
    // message only says "look": the bits decide, and taking them leaves nothing
    // for the other path to deliver again. Taking the message itself delivered
    // SIGINT twice to a handler that made a syscall (it harvested the bit the
    // message had already delivered), and Nuxt's dev server reads a second
    // Ctrl-C as "exit now" (exit 130, "Something went wrong").
    dispatchSignalEvent = () => {
      const names = takePendingSignals(ctrl);
      if (names) signals.onPending(names);
    };
    signalStandDown = signals.standDown;
  }

  // ---- terminal size ----------------------------------------------------------
  // The kernel posts { type: "winsize", cols, rows } when the terminal this process
  // writes to changes size (Kernel#resize). Applied on a loop turn, like a signal,
  // in Node's order: the std streams' 'resize' first (Node's tty.WriteStream
  // refreshes its size from its own SIGWINCH listener, registered before any of
  // the program's), then 'SIGWINCH' on process. SIGWINCH's default action is to
  // do nothing, so it is emitted rather than sent through the kernel's signal
  // path, whose default for an unhandled signal is to terminate.
  {
    let pendingWinsize = null;
    dispatchWinsizeEvent = (msg) => {
      const cols = msg && msg.cols | 0;
      const rows = msg && msg.rows | 0;
      if (!(cols > 0 && rows > 0)) return;
      pendingWinsize = { cols, rows };
      loop.wakeNet();
    };
    drainWinsize = () => {
      if (!pendingWinsize) return;
      const { cols, rows } = pendingWinsize;
      pendingWinsize = null;
      const changed = [process.stdout, process.stderr].filter(
        (s) => s && (s.columns !== cols || s.rows !== rows),
      );
      if (!changed.length) return;
      for (const s of changed) {
        s.columns = cols;
        s.rows = rows;
      }
      for (const s of changed) if (typeof s.emit === "function") s.emit("resize");
      process.emit("SIGWINCH", "SIGWINCH");
    };
  }

  // A fork channel carries what Node's default `serialization: 'json'` carries: the
  // message's JSON. postMessage alone structured-clones, which throws on a Proxy, a
  // function or a class instance with private state, where JSON keeps the plain data
  // and drops the rest. Nuxt's CLI sends its citty args, a Proxy, to the fork it
  // restarts into; the clone threw and the fork waited for them forever.
  // `serialization: 'advanced'` is structured clone in Node too, so it passes through.
  // Unlike Bun's channel, Node's default is "json". A message JSON cannot encode (a
  // BigInt) throws out of send() in Node, callback or not, so it is encoded outside
  // the try that turns a channel failure into the callback's error.
  const ipcEncode = (msg, advanced) => (advanced ? requireMessage(msg) : JSON.parse(JSON.stringify(requireMessage(msg))));

  // ---- fork IPC (child side): process.send / 'message' / disconnect ----------
  // A forked child (child_process.fork) runs as a normal main-thread process, but
  // gets a dedicated IPC MessagePort to its parent. Expose Node's fork surface -
  // process.send(), 'message' events, process.connected / process.channel /
  // process.disconnect() - bridged onto that port. Next.js's `next dev` forks its
  // dev server and gates the whole boot on `process.send` existing, then hands
  // over start options across this channel, so this is what unlocks Next dev.
  if (ipcPort) {
    process.connected = true;
    // Read and removed before user code, as Node does.
    const ipcAdvanced = !!env && env[IPC_MODE_ENV] === "advanced";
    if (env) delete env[IPC_MODE_ENV];
    let msgListeners = 0;
    let ipcRefed = false;
    const ipcRetain = () => {
      if (!ipcRefed) { ipcRefed = true; threadLiveness.active++; countResource(threadLiveness, "PipeWrap", 1); loop.wakeNet(); }
    };
    const ipcRelease = () => {
      if (ipcRefed) {
        ipcRefed = false;
        if (threadLiveness.active > 0) threadLiveness.active--;
        countResource(threadLiveness, "PipeWrap", -1);
        loop.wakeNet();
      }
    };
    const doDisconnect = () => {
      if (!process.connected) return;
      process.connected = false;
      process.channel = null;
      ipcRelease();
      try { ipcPort.close && ipcPort.close(); } catch { /* ignore */ }
      loop.nextTick(() => process.emit("disconnect"));
      loop.wakeNet();
    };
    // process.channel is a truthy object in a fork child; ref/unref toggle liveness.
    process.channel = { ref: ipcRetain, unref: ipcRelease, hasRef: () => ipcRefed };
    ipcPort.onmessage = (e) => {
      const data = e && e.data;
      if (data && data.__ocIpcDisconnect) { doDisconnect(); return; }
      // Deliver inside a loop turn (like worker_threads / stdin), so a process.exit()
      // from the handler is honoured and microtasks flush after it.
      loop.nextTick(() => process.emit("message", data));
      loop.wakeNet();
    };
    try { ipcPort.start && ipcPort.start(); } catch { /* auto-starts */ }
    // A live IPC channel with a 'message' consumer refs the loop (Node semantics),
    // so a fork child doesn't exit between boot and binding its server port.
    process.on("newListener", (name) => { if (name === "message" && msgListeners++ === 0) ipcRetain(); });
    process.on("removeListener", (name) => { if (name === "message" && msgListeners > 0 && --msgListeners === 0) ipcRelease(); });
    process.send = (msg, sendHandle, options, cb) => {
      if (typeof sendHandle === "function") cb = sendHandle;
      else if (typeof options === "function") cb = options;
      if (!process.connected) {
        const err = new Error("Channel closed");
        err.code = "ERR_IPC_CHANNEL_CLOSED";
        if (cb) loop.nextTick(() => cb(err));
        else loop.nextTick(() => process.emit("error", err));
        return false;
      }
      const data = ipcEncode(msg, ipcAdvanced);
      try {
        ipcPort.postMessage(data);
      } catch (e) {
        if (cb) loop.nextTick(() => cb(e));
        return false;
      }
      if (cb) loop.nextTick(() => cb(null));
      return true;
    };
    process.disconnect = doDisconnect;
  } else if (env && env[IPC_PATH_ENV]) {
    // ---- Bun.spawn({ ipc }) channel (child side) -----------------------------
    // A child spawned with an IPC channel is a separate PROCESS, not a thread, so
    // there is no MessagePort to hand it. Its channel is a UNIX socket on a path
    // the parent generated and passed in the environment (builtins/bun-ipc.js
    // records why a path and not the fd real bun inherits), and the surface it
    // gets is the one the binary gives: Node's fork surface, not a Bun-specific
    // name. That is measured — a child under `Bun.spawn({ipc})` sees
    // `process.send`, `process.on("message")`, `process.connected`,
    // `process.channel` and `process.disconnect`, and nothing on the Bun global.
    const channelPath = String(env[IPC_PATH_ENV]);
    const mode = normalizeMode(env[IPC_MODE_ENV]);
    // Delete before anything else can read them. Not for tidiness: `env` is what
    // this process passes on when IT spawns something, and an inherited channel
    // path would send a GRANDCHILD dialling our parent's server, where it would
    // be accepted as the child and interleave its frames with ours. bun and node
    // both erase their NODE_CHANNEL_FD before the first guest line for the same
    // reason, which is why neither is visible to a child that looks for it.
    delete env[IPC_PATH_ENV];
    delete env[IPC_MODE_ENV];

    const socket = net.connect(channelPath);
    // An open channel must not be what keeps this process running. Under real bun
    // a child that never touches the channel exits the moment its script ends,
    // while a child holding a 'message' listener stays up until someone
    // disconnects — measured both ways. `unref` here plus the ref-on-first-
    // listener below is that rule; see the message-listener gotcha in AGENTS.md,
    // which this project has already paid for once.
    socket.unref();

    process.connected = true;
    let msgListeners = 0;
    let ipcRefed = false;
    const ipcRetain = () => {
      if (ipcRefed || !process.connected) return;
      ipcRefed = true;
      socket.ref();
      loop.wakeNet();
    };
    const ipcRelease = () => {
      if (!ipcRefed) return;
      ipcRefed = false;
      socket.unref();
      loop.wakeNet();
    };
    // Both ends can hang up, and the far end hanging up is not an error: the
    // parent may call disconnect(), or simply exit, and the kernel closes the
    // relay under us either way.
    const markDisconnected = () => {
      if (!process.connected) return;
      process.connected = false;
      process.channel = null;
      ipcRelease();
      loop.nextTick(() => process.emit("disconnect"));
      loop.wakeNet();
    };

    const channel = attachChannel({
      socket,
      mode,
      onMessage: (message) => {
        // Deliver on a loop turn, like the fork path above, so a process.exit()
        // from the handler is honoured and microtasks flush after it. nextTick is
        // FIFO, so several messages that arrived in one chunk stay in order.
        loop.nextTick(() => process.emit("message", message));
        loop.wakeNet();
      },
      onClose: markDisconnected,
    });

    process.channel = { ref: ipcRetain, unref: ipcRelease, hasRef: () => ipcRefed };
    process.on("newListener", (name) => { if (name === "message" && msgListeners++ === 0) ipcRetain(); });
    process.on("removeListener", (name) => { if (name === "message" && msgListeners > 0 && --msgListeners === 0) ipcRelease(); });

    process.send = (msg, sendHandle, options, cb) => {
      if (typeof sendHandle === "function") cb = sendHandle;
      else if (typeof options === "function") cb = options;
      // Refused before serialization, and with Bun's sentence, because this is the
      // mistake a caller makes when a value they expected turned out undefined.
      requireMessage(msg);
      if (!process.connected || !channel.open) {
        // Bun's child returns false here and stays quiet — measured, and it is the
        // opposite of the fork path above, which follows Node and emits. We do not
        // emit either: `process.emit('error')` with no listener throws, and a
        // channel closing under a program that never asked for an error handler
        // would turn an orderly disconnect into a crash.
        const err = new Error("Channel closed");
        err.code = "ERR_IPC_CHANNEL_CLOSED";
        if (cb) loop.nextTick(() => cb(err));
        return false;
      }
      // Encoded here rather than on the way out, so an unclonable value throws a
      // DataCloneError at the call site (real bun's behaviour) and so the message
      // is captured as it was at send() rather than as it is when it drains.
      const wrote = channel.write(encodeMessage(msg, mode));
      if (cb) loop.nextTick(() => cb(null));
      return wrote;
    };
    // close() runs markDisconnected through onClose, and is itself a no-op on an
    // already-closed channel, so calling disconnect() twice is safe.
    process.disconnect = () => channel.close();
  }

  // ---- legacy process.binding(name) shim ------------------------------------
  // Deprecated in real Node but still called by bundled deps: yarn's vendored
  // `safer-buffer` (`process.binding('buffer').kStringMaxLength`), `builtin-modules`
  // (`Object.keys(process.binding('natives'))`), a `constants` polyfill
  // (`process.binding('constants')`), and a `util` legacy path. Delegate to the
  // same internalBinding seam the vendored Node lib uses; `natives` (source
  // strings - we have none) becomes a name→'' map so `Object.keys` yields the
  // core module list - drawn from listPublicBuiltins(), the SAME truthful source
  // Module.builtinModules uses. Unknown names return {} rather than throwing.
  {
    process.binding = (name) => {
      if (name === "natives") {
        const out = {};
        // Called long after boot (only by user bundles), so `builtins` - which
        // listPublicBuiltins() reads - is fully wired by now.
        for (const n of listPublicBuiltins()) out[n] = "";
        return out;
      }
      let b = {};
      try {
        b = nodeModules.internalBinding(name) || {};
      } catch {
        b = {};
      }
      // safer-buffer reads .kStringMaxLength off the buffer binding.
      if (name === "buffer" && b.kStringMaxLength == null) {
        return { ...b, kStringMaxLength: (1 << 29) - 1 };
      }
      return b;
    };
  }

  // ---- interactive stdin (real, flowing TTY) --------------------------------
  // Replace the boot-time no-op stdin with a genuine flowing Readable so a REPL,
  // readline, or our shell's line editor can read keystrokes the kernel pushes in
  // (host terminal -> process worker -> dispatchStdin). It presents as a TTY
  // (isTTY:true, setRawMode) since interactive tools branch on that. While a
  // consumer is actively reading (flowing / has a 'data' listener) it refs the
  // loop like an open handle so an idle shell waits for input instead of exiting.
  const stdin = new stream.Readable({ read() {} });
  stdin.fd = 0;
  // Was hardcoded true, which made isTTY useless as the thing it is for: a
  // program could not tell an interactive shell from a spawnSync. `node` with no
  // script is where that stopped being academic — it has to answer "REPL" to one
  // and "missing script" to the other, and a captured process that opens a prompt
  // waits for input that by construction can never arrive.
  //
  // NOT THE WHOLE QUESTION, though. `capture` means "nobody can type at me", which
  // is narrower than "there is no terminal here": an ASYNC child spawned with
  // stdio:'pipe' goes through handleSpawnAsync with stream:true, so it is not
  // captured and still reports isTTY true, where real Node would say false. This
  // narrows a value that used to be true for every process in the system; it does
  // not finish the job, and the remaining gap needs the parent's stdio intent
  // plumbed through the spawn spec.
  // `undefined` rather than `false` when it is not a terminal, which is what real node
  // reports: isTTY is a property of tty.ReadStream, so on a pipe there is nothing to
  // read it off. Both are falsy, so no `if (isTTY)` cares — but a program that prints
  // it, and the differential spike that compares us against the host, both do.
  if (tty) stdin.isTTY = true;
  else delete stdin.isTTY;
  stdin.isRaw = false;
  let stdinRefed = false;
  const setStdinRef = (on) => {
    if (on === stdinRefed) return;
    stdinRefed = on;
    if (on) stdinLiveness.active++;
    else if (stdinLiveness.active > 0) stdinLiveness.active--;
    loop.wakeNet();
  };
  const origResume = stdin.resume.bind(stdin);
  const origPause = stdin.pause.bind(stdin);
  stdin.resume = () => {
    setStdinRef(true);
    return origResume();
  };
  stdin.pause = () => {
    setStdinRef(false);
    return origPause();
  };
  stdin.ref = () => {
    setStdinRef(true);
    return stdin;
  };
  stdin.unref = () => {
    setStdinRef(false);
    return stdin;
  };
  // Node's TTY exposes setRawMode(bool); we only record it (there's no cooked-mode
  // line discipline below us - the terminal/line editor lives in guest code).
  stdin.setRawMode = (mode) => {
    stdin.isRaw = !!mode;
    return stdin;
  };
  process.stdin = stdin;
  // At EOF, release stdin's loop-ref. Attaching a 'data' listener resumes the
  // stream (setStdinRef(true)), which keeps the loop alive like an open TTY so an
  // idle shell/REPL waits for input. But once stdin ends (Ctrl+D, a closed pipe),
  // a process that only consumes stdin - e.g. a pipeline stage `... | node x.js`
  // that reads to 'end' and produces its output - must be free to go quiescent and
  // exit instead of hanging forever. Node unrefs the stdin handle at EOF; we mirror
  // that here. Other liveness (timers, servers, children) still keeps it alive.
  stdin.on("end", () => setStdinRef(false));
  // Queue + drain: dispatchStdin (called from the worker's onmessage, off-turn)
  // enqueues; drainStdin (a loop turn) pushes into the Readable so 'data' fires in
  // a controlled turn. A null chunk is stdin EOF (Ctrl+D / closed terminal).
  //
  // The terminal's line discipline lives here, the one part of it that matters:
  // ICRNL. A terminal sends Enter as \r, and a tty in cooked mode hands a reader
  // \n; in raw mode the reader gets \r. Readline names the two keys differently
  // (\r is `return`, \n is `enter`), and prompt libraries submit on `return`
  // alone, so a raw-mode prompt handed \n read every Enter as a cursor key: clack's
  // yes/no question flipped its answer and never submitted. This used to be done by
  // `sh` for every byte it forwarded, which is right for a line reader and wrong
  // for a raw one; the reader is the only one who knows which it is.
  const icrnl = (buf) => {
    if (!stdin.isTTY || stdin.isRaw || buf.indexOf(13) === -1) return buf;
    const out = Buffer.from(buf);
    for (let i = 0; i < out.length; i++) if (out[i] === 13) out[i] = 10;
    return out;
  };
  // A child spawned with fd 0 'inherit' reads the terminal before we do, as it
  // would by sharing the descriptor (child_process.js relayInheritedStdin). It
  // taps the bytes as they arrive, untranslated, since its own line discipline
  // decides about \r; while a tap is attached the bytes are its, not ours.
  const rawTaps = new Set();
  stdin._vvTapRaw = (fn) => {
    rawTaps.add(fn);
    return () => rawTaps.delete(fn);
  };
  const stdinQueue = [];
  drainStdin = () => {
    while (stdinQueue.length) {
      const chunk = stdinQueue.shift();
      if (chunk === null) {
        stdin.push(null);
        continue;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
      if (rawTaps.size) {
        for (const tap of [...rawTaps]) tap(buf);
        continue;
      }
      stdin.push(icrnl(buf));
    }
  };
  dispatchStdin = (msg) => {
    stdinQueue.push(msg && msg.chunk != null ? msg.chunk : null);
    loop.wakeNet();
  };

  const child_process = createChildProcess({
    sys: syscalls,
    process,
    Buffer,
    EventEmitter,
    Readable: stream.Readable,
    childLiveness,
    wake: loop.wakeNet,
    // Parent -> child stdin: child.stdin.write() relays here to the kernel, which
    // delivers it to the child process' own stdin (see kernel.handleChildStdin).
    postRaw,
  });
  // The loop drains queued child events (stdout/stderr/exit) each turn (#15).
  drainChildEvents = child_process._drain;

  // Fork children stream their stdout/stderr to us (kernel `stream: true`), keyed
  // by child pid. We route those chunks here rather than through the async-spawn
  // ChildProcess registry (fork rides the worker_threads path, not spawnAsync).
  const forkChildren = new Map(); // childPid -> { onOut(chunk), onErr(chunk) }

  // child_process.fork(modulePath[, args][, options]) - a forked child is a
  // separate process running <modulePath> with a bidirectional IPC channel. We
  // build it on the worker_threads spawn plumbing (same kernel spawn + lifecycle
  // + MessageChannel), but boot the child in fork mode so it gets process.send /
  // 'message' rather than a worker parentPort. This is what makes `next dev`
  // (which forks its dev server and talks to it over IPC) run.
  child_process.fork = (modulePath, args, options) => {
    if (args && !Array.isArray(args)) { options = args; args = undefined; }
    args = args || [];
    options = options || {};
    const wt = nodeModules.require("worker_threads");
    const child = new EventEmitter();
    child.connected = true;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    // fork stdio: default (silent:false) is 'inherit' - the child's output shows on
    // OUR std streams (which bubble to the terminal). silent:true (or stdio 'pipe')
    // pipes it onto child.stdout/child.stderr Readables instead.
    const stdio = options.stdio;
    const silent = options.silent === true || stdio === "pipe" || (Array.isArray(stdio) && stdio[1] === "pipe");
    const outStream = silent ? new stream.Readable({ read() {} }) : null;
    const errStream = silent ? new stream.Readable({ read() {} }) : null;
    child.stdout = outStream;
    child.stderr = errStream;
    // KNOWN DIVERGENCE, left deliberately. Node gives `child.stdin` a writable for
    // `fork(mod, { silent: true })` (and for an explicit 'pipe' on fd 0) and null only
    // when the child inherits — measured, not read off the docs. We answer null in
    // every case, which is wrong for the silent one.
    //
    // It is left because the honest fix is not a value here. A forked child rides
    // worker_threads, so `child.pid` below is a THREAD id, while the `child-stdin`
    // channel is addressed by kernel pid (kernel.handleChildStdin looks up
    // `procs.get(childPid)`). Handing back a writable would therefore accept bytes
    // that either go nowhere or, if a threadId happened to match a live pid, reach
    // somebody else's stdin. A null that says "you cannot write to this" is wrong in
    // the direction that costs a caller an unused branch; an object would be wrong in
    // the direction that loses or misroutes data. Making it right means giving forked
    // children an addressable fd 0, which is a change to the fork model, not a line.
    child.stdin = null;
    child.stdio = [null, outStream, errStream, null];
    const pushOut = (s, chunk) => {
      if (s) s.push(chunk == null ? null : Buffer.from(String(chunk), "utf8"));
    };
    const handlers = {
      onOut: (chunk) => (silent ? pushOut(outStream, chunk) : process.stdout.write(chunk)),
      onErr: (chunk) => (silent ? pushOut(errStream, chunk) : process.stderr.write(chunk)),
    };
    const advanced = options.serialization === "advanced";
    let worker;
    try {
      worker = new wt.Worker(String(modulePath), {
        argv: (args || []).map(String),
        // Node tells the child its channel's serialization through this variable.
        env: { ...(options.env || process.env), [IPC_MODE_ENV]: advanced ? "advanced" : "json" },
        cwd: options.cwd || process.cwd(),
        _ocFork: true,
      });
    } catch (e) {
      child.pid = -1;
      loop.nextTick(() => { child.emit("error", e); child.emit("exit", 1, null); });
      return child;
    }
    child.pid = 0; // real pid arrives with 'online' (the kernel-assigned threadId)
    child.channel = { ref: () => worker.ref(), unref: () => worker.unref() };
    child.send = (msg, sendHandle, sendOpts, cb) => {
      if (typeof sendHandle === "function") cb = sendHandle;
      else if (typeof sendOpts === "function") cb = sendOpts;
      if (!child.connected) {
        const err = new Error("Channel closed");
        err.code = "ERR_IPC_CHANNEL_CLOSED";
        if (cb) loop.nextTick(() => cb(err));
        return false;
      }
      const data = ipcEncode(msg, advanced);
      try { worker.postMessage(data); } catch (e) { if (cb) loop.nextTick(() => cb(e)); return false; }
      if (cb) loop.nextTick(() => cb(null));
      return true;
    };
    child.disconnect = () => {
      if (!child.connected) return;
      child.connected = false;
      try { worker.postMessage({ __ocIpcDisconnect: true }); } catch { /* ignore */ }
      loop.nextTick(() => child.emit("disconnect"));
    };
    child.kill = (signal) => {
      child.killed = true;
      worker.terminate();
      return true;
    };
    child.ref = () => { worker.ref(); return child; };
    child.unref = () => { worker.unref(); return child; };
    worker.on("online", () => { child.pid = worker.threadId; forkChildren.set(child.pid, handlers); child.emit("spawn"); });
    worker.on("message", (m) => child.emit("message", m));
    worker.on("error", (e) => child.emit("error", e));
    worker.on("exit", (code) => {
      child.connected = false;
      child.exitCode = code | 0;
      if (child.pid > 0) forkChildren.delete(child.pid);
      pushOut(outStream, null);
      pushOut(errStream, null);
      loop.nextTick(() => { child.emit("exit", code | 0, null); child.emit("close", code | 0, null); });
    });
    return child;
  };

  // Replay an external request through the real http *client* into the in-VM real
  // http *server* over the net loopback, then send the collected response back to
  // the kernel. This is the cross-VM seam: the kernel/SW protocol is unchanged
  // ({port,method,url,headers,body} in -> {status,headers,body} out), but Node's
  // own http parses/serves it. Bodies cross through the kernel as JSON strings, so
  // textual responses go as utf8 and *binary* responses (images, fonts, wasm - the
  // Vite dev server serves these) go base64-encoded with `bodyEncoding:'base64'`
  // so the Service Worker can reconstruct the exact bytes (roadmap #19 stage A).
  const HOP_BY_HOP = ["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade"];
  // Can these bytes cross as a utf8 string and come back identical? That is the
  // only question that matters, and the bytes answer it — the Content-Type does
  // not. A header saying `text/html; charset=iso-8859-1` is a promise about how
  // to *interpret* the bytes, not a promise that they are utf8, and decoding
  // them as utf8 anyway replaces every high byte with U+FFFD. `fatal` makes the
  // decoder throw instead of substituting; `ignoreBOM` keeps a leading U+FEFF in
  // the string instead of eating it (a stripped BOM is three lost bytes).
  // One pass, and it hands back the string it just validated.
  const asLosslessUtf8 = (buf) => {
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    } catch {
      return null;
    }
  };
  const pickHeaders = (src, drop) => {
    const out = {};
    for (const k of Object.keys(src || {})) {
      const lk = k.toLowerCase();
      if (drop.includes(lk) || HOP_BY_HOP.includes(lk)) continue;
      out[k] = src[k];
    }
    return out;
  };
  bridgeHttp = (ev) => {
    const { reqId, port, req } = ev;
    let done = false;
    const reply = (resp) => {
      if (done) return;
      done = true;
      try {
        syscalls.respond(reqId, resp);
      } catch {
        /* kernel gone */
      }
    };
    const fail = (e) =>
      reply({
        status: 502,
        headers: { "content-type": "text/plain" },
        body: "Bad Gateway: " + (e && e.message ? e.message : String(e)) + "\n",
      });
    let creq;
    try {
      creq = http.request(
        {
          host: "127.0.0.1",
          port,
          method: req.method || "GET",
          path: req.url || "/",
          // Preserve the caller's Host. Browser requests normally cannot supply
          // one and ClientRequest generates 127.0.0.1, while headless callers
          // use localhost to satisfy current webpack-dev-server host validation.
          headers: pickHeaders(req.headers, ["content-length"]),
        },
        (cres) => {
          const chunks = [];
          cres.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
          cres.on("end", () => {
            const buf = Buffer.concat(chunks);
            const headers = pickHeaders(cres.headers, ["content-length"]);
            const resp = { status: cres.statusCode || 200, headers };
            // Every response takes the same test, whatever it calls itself: utf8 if
            // the bytes survive the trip, base64 if they don't. There used to be a
            // "fast path" here that trusted a textual Content-Type and skipped the
            // check — it silently corrupted every latin-1 page and CSV an in-VM
            // server produced.
            const text = asLosslessUtf8(buf);
            if (text !== null) {
              resp.body = text;
            } else {
              resp.body = buf.toString("base64");
              resp.bodyEncoding = "base64";
            }
            reply(resp);
          });
          cres.on("error", fail);
        },
      );
    } catch (e) {
      fail(e);
      return;
    }
    creq.on("error", fail);
    // A binary body (a file upload) crossed the JSON boundary base64-encoded,
    // exactly as binary responses do in the other direction; rebuild the bytes so
    // the guest handler sees what the client actually sent.
    let body;
    if (req.bodyPath) {
      // A body too big for the 1 MiB syscall window came through the VFS.
      try {
        body = fs.readFileSync(req.bodyPath);
      } catch (e) {
        fail(e);
        return;
      }
      try { fs.unlinkSync(req.bodyPath); } catch { /* best effort: it is scratch */ }
    } else if (req.bodyEncoding === "base64" && typeof req.body === "string") {
      body = Buffer.from(req.body, "base64");
    } else {
      body = req.body;
    }
    if (body != null && body !== "" && req.method !== "GET" && req.method !== "HEAD") creq.end(body);
    else creq.end();
  };

  // A real in-VM WebSocket *client* (roadmap #19 stage C), over Node's own http
  // upgrade + the net loopback. Exposed as the `WebSocket` global so guest code
  // can use it, and used by the HMR relay below to reach an in-VM ws server (e.g.
  // Vite's dev-server HMR socket) on behalf of the browser preview.
  const WebSocketClient = createWebSocket({ http, Buffer });
  // Override any host `WebSocket` (Node's undici one, or a browser Worker's
  // native one): those reach the REAL network and can't see an in-VM ws server,
  // so guest code (and our HMR relay) must use the in-VM client instead.
  globalThis.WebSocket = WebSocketClient;

  // ---- WebSocket tunnel relay (roadmap #19 stage C) -------------------------
  // The browser preview can't reach an in-VM ws server directly (the Service
  // Worker can't intercept a real WebSocket upgrade). Instead a `WebSocket`
  // polyfill in the preview iframe tunnels each logical connection to us as
  // messages (kernel -> this process): ws-open / ws-in (client->server data) /
  // ws-close. We open a genuine in-VM WebSocket to 127.0.0.1:<port> for each and
  // relay decoded messages back out (postRaw -> kernel -> host -> iframe) as
  // ws-out {sub:'open'|'msg'|'close'}. Framing lives entirely here, in one place.
  const wsConns = new Map(); // connId -> WebSocket
  const wsOut = (connId, sub, extra) => {
    if (postRaw) postRaw({ type: "ws-out", connId, sub, ...extra });
  };
  const wsRelay = {
    open(connId, port, path, protocols, attempt = 0) {
      if (wsConns.has(connId)) return;
      let sock;
      try {
        sock = new WebSocketClient("ws://127.0.0.1:" + (port | 0) + (path || "/"), protocols || undefined);
      } catch {
        wsOut(connId, "close", { code: 1006 });
        return;
      }
      wsConns.set(connId, sock);
      wsLiveness.active++;
      loop.wakeNet();
      sock.binaryType = "arraybuffer";
      let opened = false;
      sock.onopen = () => {
        opened = true;
        wsOut(connId, "open", { protocol: sock.protocol });
      };
      sock.onmessage = (ev) => {
        const binary = typeof ev.data !== "string";
        wsOut(connId, "msg", { data: ev.data, binary });
      };
      sock.onclose = (ev) => {
        if (wsConns.delete(connId) && wsLiveness.active > 0) wsLiveness.active--;
        // Racing the dev server's readiness on the loopback can close a brand-new
        // socket before it ever opened; retry a few times (the in-VM server is
        // right here, so this settles fast) before giving up on the browser end.
        if (!opened && attempt < 5) {
          loop.setTimeout(() => this.open(connId, port, path, protocols, attempt + 1), 120);
          return;
        }
        wsOut(connId, "close", { code: ev.code, reason: ev.reason });
      };
      sock.onerror = () => {
        /* a following close event carries the teardown (and any retry) */
      };
    },
    inbound(connId, data) {
      const sock = wsConns.get(connId);
      if (sock && sock.readyState === 1) {
        try {
          sock.send(data);
        } catch {
          /* closing */
        }
      }
    },
    close(connId, code, reason) {
      const sock = wsConns.get(connId);
      if (sock) {
        try {
          sock.close(code, reason);
        } catch {
          /* already gone */
        }
      }
    },
  };
  const dispatchWs = (msg) => {
    if (!msg) return;
    if (msg.type === "ws-open") wsRelay.open(msg.connId, msg.port, msg.path, msg.protocols);
    else if (msg.type === "ws-in") wsRelay.inbound(msg.connId, msg.data);
    else if (msg.type === "ws-close") wsRelay.close(msg.connId, msg.code, msg.reason);
    loop.wakeNet();
  };

  // ---- Server-Sent Events tunnel relay --------------------------------------
  // The browser preview can't stream a `text/event-stream` response through the
  // buffered HTTP preview proxy (the Service Worker resolves one complete body,
  // so a never-ending SSE response just times out). So an `EventSource` polyfill
  // in the preview iframe tunnels each logical connection to us as messages
  // (kernel -> this process): sse-open / sse-close. We open a genuine in-VM
  // loopback GET to 127.0.0.1:<port><path> for each, forward the raw event-stream
  // bytes back out (postRaw -> kernel -> host -> iframe) as sse-out
  // {sub:'open'|'chunk'|'close'}, and the iframe polyfill parses the SSE frames.
  // Mirrors the WebSocket tunnel above; SSE is one-way (server -> client) so
  // there's no inbound leg.
  const sseConns = new Map(); // connId -> ClientRequest
  const sseOut = (connId, sub, extra) => {
    if (postRaw) postRaw({ type: "sse-out", connId, sub, ...extra });
  };
  const sseDrop = (connId) => {
    if (sseConns.delete(connId) && sseLiveness.active > 0) sseLiveness.active--;
  };
  const sseRelay = {
    open(connId, port, path) {
      if (sseConns.has(connId)) return;
      let creq;
      try {
        creq = http.request(
          {
            host: "127.0.0.1",
            port: port | 0,
            method: "GET",
            path: path || "/",
            headers: { accept: "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
          },
          (cres) => {
            sseOut(connId, "open", { status: cres.statusCode | 0 });
            cres.on("data", (chunk) => {
              const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
              sseOut(connId, "chunk", { data: text });
            });
            cres.on("end", () => {
              sseDrop(connId);
              sseOut(connId, "close", {});
            });
            cres.on("error", () => {
              sseDrop(connId);
              sseOut(connId, "close", {});
            });
          },
        );
      } catch {
        sseOut(connId, "close", {});
        return;
      }
      creq.on("error", () => {
        sseDrop(connId);
        sseOut(connId, "close", {});
      });
      sseConns.set(connId, creq);
      sseLiveness.active++;
      loop.wakeNet();
      try {
        creq.end();
      } catch {
        /* closing */
      }
    },
    close(connId) {
      const creq = sseConns.get(connId);
      sseDrop(connId);
      if (creq) {
        try {
          creq.destroy();
        } catch {
          /* already gone */
        }
      }
    },
  };
  const dispatchSse = (msg) => {
    if (!msg) return;
    if (msg.type === "sse-open") sseRelay.open(msg.connId, msg.port, msg.path);
    else if (msg.type === "sse-close") sseRelay.close(msg.connId);
    loop.wakeNet();
  };

  // Pass the still-native console (Vite's HMR client logs through it) so
  // createConsole can relay [vite] banners there instead of the guest terminal.
  const consoleObj = createConsole(process, util, globalThis.console);

  // Globals visible to user code (both as wrapper params and on globalThis).
  const globals = {
    process,
    Buffer,
    console: consoleObj,
    global: globalThis,
  };
  // Capture the *host realm* process before we shadow it: in a Node worker_threads
  // runtime this is the real Node process (used for the exit-sentinel safety net
  // below); in a browser Worker it's undefined and we fall back to event listeners.
  const hostRealmProcess = globalThis.process;
  globalThis.process = process;
  globalThis.Buffer = Buffer;
  globalThis.console = consoleObj;
  globalThis.global = globalThis;
  installWebGlobals(globalThis);
  // Worker-global alias: browser Workers already have `self`, but the headless
  // Node worker_threads runtime does not. Some libraries (e.g. esbuild-wasm's
  // browser build, which mirrors globals off `self`) rely on it existing.
  if (typeof globalThis.self === "undefined") globalThis.self = globalThis;

  // Keep the loop alive while host-backed async work is pending (see hostLiveness
  // above). We monkey-patch the few entry points whose promises resolve off our
  // loop so `await`-ing them from a bare script no longer races the loop to exit.
  const trackHost = (p) => {
    if (!p || typeof p.then !== "function") return p;
    hostLiveness.active++;
    const done = () => {
      if (hostLiveness.active > 0) hostLiveness.active--;
      loop.wakeNet(); // break an idle waitForNext so the loop re-evaluates
    };
    p.then(done, done); // consumes settlement only for liveness; original p is returned
    return p;
  };
  const wrapHostAsync = (obj, name) => {
    const orig = obj && obj[name];
    if (typeof orig !== "function" || orig.__ocHostWrapped) return;
    const wrapped = function (...args) {
      return trackHost(orig.apply(this, args));
    };
    wrapped.__ocHostWrapped = true;
    obj[name] = wrapped;
  };
  // Accessors need at-most-once tracking where methods do not: a method mints a
  // fresh promise per call, but `closed` is created once per reader/writer and
  // handed back on every read, so refing each access would stack up refs that its
  // single settlement can never balance - a permanently alive loop, i.e. a hung
  // guest.
  const trackedHostPromises = new WeakSet();
  const trackHostOnce = (p) => {
    if (!p || typeof p.then !== "function" || trackedHostPromises.has(p)) return p;
    trackedHostPromises.add(p);
    return trackHost(p);
  };
  // Getter variant of wrapHostAsync, for host promises exposed as accessors
  // rather than methods (writer.ready, writer.closed, reader.closed) -
  // wrapHostAsync bails on those because the property is not a function. The
  // replacement stays an accessor: `ready` hands out a *different* promise each
  // time the queue fills and drains, so collapsing it to a data property would
  // pin the first one forever, and reading the original getter here at patch
  // time would force the promise into existence before any stream is in play.
  const wrapHostAsyncGetter = (obj, name) => {
    const desc = obj && Object.getOwnPropertyDescriptor(obj, name);
    if (!desc || typeof desc.get !== "function" || desc.get.__ocHostWrapped || !desc.configurable) return;
    const origGet = desc.get;
    const get = function () {
      return trackHostOnce(origGet.call(this));
    };
    get.__ocHostWrapped = true;
    Object.defineProperty(obj, name, { ...desc, get });
  };
  if (typeof WebAssembly !== "undefined") {
    for (const m of ["compile", "instantiate", "compileStreaming", "instantiateStreaming"]) {
      wrapHostAsync(WebAssembly, m);
    }
  }
  // Host alias for the *global* fetch(). Unlike http/https (which egress via
  // __ocfetch -> the Fetcher Worker, where rewrite() already maps the alias), the
  // global fetch is the host realm's real fetch used directly, so it needs its own
  // rewrite. Map `http://host.vivari.internal:<port>/...` to the studio's own
  // hostname (this realm is a Worker on the studio origin, so location.hostname IS
  // the host) - reaching a service on the HOST machine when the studio is served
  // locally. Headless (no browser realm) has no location and no-ops.
  const HOST_ALIAS = "host.vivari.internal";
  const rewriteHostAlias = (input) => {
    // Read from the captured location, not the global one: this runs long after
    // the realm sweep hid `location` from the guest (realm.js).
    const loc = HOST_REALM.held.get("location");
    const host = loc && loc.hostname;
    if (!host) return input;
    const rewriteStr = (s) => {
      try {
        const u = new URL(String(s));
        if (u.hostname === HOST_ALIAS) {
          u.hostname = host;
          return u.toString();
        }
      } catch {
        /* not an absolute URL - leave untouched */
      }
      return s;
    };
    if (typeof input === "string") return rewriteStr(input);
    if (typeof URL !== "undefined" && input instanceof URL) return new URL(rewriteStr(input.href));
    // Request: rebuild only if the URL actually changed (preserves method/headers/body).
    if (typeof Request !== "undefined" && input instanceof Request) {
      const next = rewriteStr(input.url);
      return next === input.url ? input : new Request(next, input);
    }
    return input;
  };
  // The exact sentences a browser uses when a fetch never reached the network.
  // Chrome, Firefox, Safari and undici each have their own, and all four are
  // deliberately contentless: the spec forbids telling page code WHY, because the
  // difference between "no such host" and "that host refused your origin" is
  // itself information about a network the page cannot see.
  const OPAQUE_FETCH_FAILURES = [
    "Failed to fetch",
    "NetworkError when attempting to fetch resource",
    "Load failed",
    "fetch failed",
  ];
  // A guest's `fetch` IS the tab's own fetch (wrapped just below), so a request to
  // an origin without a CORS policy fails in the BROWSER and never reaches the
  // kernel. What the guest saw was `TypeError: Failed to fetch` and nothing else —
  // which reads as a bug in the guest's code, and is the single most common way a
  // program that works under a real `bun` appears broken here. The browser will not
  // say which cause it was, so neither does this: it names both, and says who made
  // the decision.
  const explainFetchFailure = (input, err) => {
    const msg = String((err && err.message) || "");
    if (!OPAQUE_FETCH_FAILURES.some((m) => msg === m || msg.startsWith(m))) return err;
    let url = "";
    try {
      url = typeof input === "string" ? input : input && (input.url || input.href) ? input.url || input.href : "";
    } catch {}
    let origin = "this page";
    try {
      if (typeof location !== "undefined" && location && location.origin) origin = location.origin;
    } catch {}
    const e = new TypeError(
      msg +
        " — the request was made from a browser tab" +
        (url ? " to " + url : "") +
        ", so the browser decided it could not be sent and there is no HTTP status to report. Two causes look " +
        "identical from here, and the browser will not say which: the host is unreachable, or it did not send " +
        "an Access-Control-Allow-Origin for " +
        origin +
        " (any request carrying a custom header is preflighted with OPTIONS first). A URL that works from curl " +
        "or from a real bun process can fail here for the second reason alone.",
      { cause: err }
    );
    // Still a TypeError, because that is what fetch rejects with and what callers
    // branch on.
    return e;
  };
  // A destination INSIDE the VM (localhost, 127/8, ::1, … — decided by the virtual
  // network's own isLocalDestination, never by the port) is not the tab's to
  // answer: internal/fetch-loopback.js sends it through the vendored http client,
  // so it reaches in-VM servers in this process and others exactly as http.get
  // does. Everything else, host.vivari.internal included, is the host's fetch.
  if (typeof globalThis.fetch === "function") {
    const hostFetch = globalThis.fetch;
    if (!hostFetch.__ocHostWrapped) {
      const loopbackFetch = nodeModules.require("internal/fetch-loopback");
      const wrappedFetch = function (input, init) {
        const viaHost = (i, n) =>
          hostFetch.call(this, rewriteHostAlias(i), n).catch((err) => {
            throw explainFetchFailure(i, err);
          });
        // "tls" (https to an in-VM host) rejects inside fetch(): there is no in-VM
        // TLS, and the host would answer from a different machine.
        if (loopbackFetch.route(input)) return trackHost(loopbackFetch.fetch(input, init, viaHost));
        return trackHost(viaHost(input, init));
      };
      wrappedFetch.__ocHostWrapped = true;
      globalThis.fetch = wrappedFetch;
    }
  }
  // DecompressionStream/Blob consumers land here: new Response(stream).arrayBuffer().
  if (typeof Response !== "undefined" && Response.prototype) {
    for (const m of ["arrayBuffer", "text", "json", "blob", "formData"]) wrapHostAsync(Response.prototype, m);
  }
  if (typeof Blob !== "undefined" && Blob.prototype) {
    for (const m of ["arrayBuffer", "text"]) wrapHostAsync(Blob.prototype, m);
  }
  // A WHATWG ReadableStream reader's read()/cancel() promises also settle off our
  // loop. Consuming a `fetch()` response body incrementally (rather than
  // buffering it whole via Response.arrayBuffer) drives these - e.g. corepack
  // streams a package-manager tarball through Readable.fromWeb (see
  // internal/webstreams/adapters.js), which pumps one reader.read() per chunk.
  // Without refing the loop it would exit mid-download.
  for (const ctor of ["ReadableStreamDefaultReader", "ReadableStreamBYOBReader"]) {
    const C = globalThis[ctor];
    if (typeof C === "function" && C.prototype) {
      wrapHostAsync(C.prototype, "read");
      wrapHostAsync(C.prototype, "cancel");
    }
  }
  // The writer side of the same story. Writable.fromWeb / Duplex.fromWeb pump a
  // `writer.ready` -> `writer.write(chunk)` pair per chunk and finish with
  // close()/abort(), all settling on the host's queues; unrefed, the loop can
  // exit out from under a half-written transfer exactly as it could mid-download
  // before. The `closed` accessors matter too: the adapters hang the stream's
  // premature-close and error reporting off them (adapters.js), so a loop that
  // exits while one is pending drops the failure on the floor. Realms without
  // Web Streams (the headless worker_threads runtime) simply skip this.
  {
    const C = globalThis.WritableStreamDefaultWriter;
    if (typeof C === "function" && C.prototype) {
      for (const m of ["write", "close", "abort"]) wrapHostAsync(C.prototype, m);
      for (const g of ["ready", "closed"]) wrapHostAsyncGetter(C.prototype, g);
    }
  }
  for (const ctor of ["ReadableStreamDefaultReader", "ReadableStreamBYOBReader"]) {
    const C = globalThis[ctor];
    if (typeof C === "function" && C.prototype) wrapHostAsyncGetter(C.prototype, "closed");
  }

  // Exit-sentinel safety net. process.exit() throws a sentinel that the loop's
  // runCallback catches - but when exit() is called from a raw Promise microtask
  // (async continuation / .then / .catch / queueMicrotask) the throw escapes the
  // loop and would crash the worker realm (Node aborts on an unhandled rejection;
  // browsers fire 'error'/'unhandledrejection'). exit() already flagged the loop
  // (onExit -> requestExit) so drive() will still return the right code; here we
  // just keep the escaped sentinel from taking the whole worker down. Genuine
  // errors are left untouched.
  const isExitSentinel = (v) => v && typeof v === "object" && v.__processExit !== undefined;
  // These hooks are the ONLY place a guest error that escaped the loop can be
  // caught: guest promises are host promises, so a rejection nobody handled
  // surfaces on the host realm, not in any of our own try/catches.
  //
  // They used to rethrow, and the comments claimed that produced "default
  // reporting". It did not. Rethrowing from inside a host unhandledRejection
  // handler escalated to the host's uncaughtException handler, which rethrew
  // again, and `Promise.reject(new Error("x"))` in a guest script then HUNG FOR
  // EVER — the guest's loop still had nothing to do and the kernel was still
  // waiting for an exit. Measured, twice, before it was believed. Routing into the
  // loop instead gives Node's actual behaviour: the guest's hooks get a chance,
  // and with no hooks the stack is printed and the process exits 1.
  if (hostRealmProcess && typeof hostRealmProcess.on === "function") {
    hostRealmProcess.on("unhandledRejection", (reason, promise) => {
      if (isExitSentinel(reason)) loop.requestExit(reason.__processExit);
      else loop.raiseUnhandledRejection(reason, promise);
    });
    hostRealmProcess.on("uncaughtException", (err) => {
      if (isExitSentinel(err)) loop.requestExit(err.__processExit);
      else loop.raiseUncaught(err);
    });
  } else if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("unhandledrejection", (ev) => {
      const r = ev && ev.reason;
      ev.preventDefault?.();
      if (isExitSentinel(r)) loop.requestExit(r.__processExit);
      else loop.raiseUnhandledRejection(r, ev && ev.promise);
    });
    globalThis.addEventListener("error", (ev) => {
      const r = ev && (ev.error ?? ev.reason);
      ev.preventDefault?.();
      if (isExitSentinel(r)) loop.requestExit(r.__processExit);
      // An 'error' event with no error object carries nothing to report and no way
      // to tell a guest fault from the host's, so it is left alone rather than
      // turned into an invented failure.
      else if (r) loop.raiseUncaught(r);
    });
  }
  // Route user-facing timers through our event loop so ordering is Node-correct
  // and callbacks fire even while a server is running (the old host timers never
  // fired - the synchronous accept loop starved them).
  globalThis.setTimeout = loop.setTimeout;
  globalThis.clearTimeout = loop.clearTimeout;
  globalThis.setInterval = loop.setInterval;
  globalThis.clearInterval = loop.clearInterval;
  globalThis.setImmediate = loop.setImmediate;
  globalThis.clearImmediate = loop.clearImmediate;
  // Browser (no host async_hooks) only: now that our timer globals are in place,
  // let AsyncLocalStorage propagate context across the scheduling primitives React's
  // App Router uses (then/queueMicrotask/setImmediate/setTimeout). Must run AFTER the
  // reassignments above and BEFORE any framework code so React captures the wrapped
  // primitives (it caches `scheduleMicrotask = queueMicrotask` at module eval).
  asyncHooks.__ocInstallContextPropagation?.();
  // Phase 2 #9 (internal, temporary): a blocking fetch into the VFS, serviced by
  // the kernel's Fetcher Worker. Returns { status, ok, contentType, size, path,
  // cached }; read `path` with fs for the bytes. This is the low-level primitive
  // the npm client (#10) will build on; it'll get a proper wrapper then.
  globalThis.__ocfetch = (url, opts) => syscalls.fetch(String(url), opts);

  // A blocking read of stdin, for an interpreter that cannot turn this event
  // loop while it waits. Returns a string, or null at end of input.
  //
  // Deliberately a separate door from process.stdin rather than an option on it.
  // Everything else here reads stdin as a flowing stream and must keep doing so:
  // a Node program that parked its thread on a keystroke would stop serving its
  // sockets, firing its timers and reaping its children, all of which are things
  // its stdin handler might be waiting for. The one caller is Pyodide's stdin
  // callback (builtins/python.js), which is a synchronous C-level read with no
  // loop of its own to turn.
  globalThis.__ocReadStdin = () => {
    const bytes = syscalls.readStdin();
    // Zero bytes is end of input, as a read(2) of zero is. An empty line is not
    // zero bytes: it is a newline. A cooked terminal turns Enter's \r into \n here
    // too (see icrnl above).
    if (!bytes || !bytes.length) return null;
    const text = new TextDecoder().decode(bytes);
    return process.stdin && process.stdin.isTTY && !process.stdin.isRaw ? text.replace(/\r/g, "\n") : text;
  };

  // "I took that signal, dealt with it, and I am staying." Stands the force-kill
  // window down (Kernel#handleSignalHandled) for a guest that catches a signal
  // and legitimately goes back to what it was doing.
  //
  // It was already wired to the Python runtime, whose REPL turns a Ctrl-C into a
  // KeyboardInterrupt and returns to its prompt — but only as a constructor
  // option, so a guest PROGRAM had no way to make the same claim. /bin/node.js
  // and /bin/bun.js are guest programs, and their REPLs need it for exactly the
  // reason Python's does: without it, the first Ctrl-C at a prompt is answered by
  // the escalation path that exists for signal-swallowing processes.
  //
  // Still opt-in, and still not implied by "a handler ran" — see
  // packages/runtime/signals.js for why that distinction is the whole point.
  //
  // Putting it on globalThis does widen who can call it: from one runtime-owned
  // caller to any guest code in the process, an npm dependency included. So the
  // force-kill window for a CATCHABLE signal is now guest-defeatable, and a caller
  // is trusted to only stand down when it has genuinely finished handling. The two
  // paths that do not go through signal() are what keep that bounded: SIGKILL is
  // uncatchable (packages/protocol/syscall.js) and Kernel#stop cascades over the
  // subtree, so a terminal can always reclaim a process it owns.
  globalThis.__ocSignalHandled = (name) => signalStandDown(name);

  // Async, non-blocking outbound fetch (parallel downloads). Unlike __ocfetch -
  // which parks the whole worker on Atomics.wait, forcing a single process's
  // registry requests to run one-at-a-time - this hands the request to the kernel
  // and returns a Promise that resolves when the kernel posts the result back
  // ({type:'fetch-done'} -> dispatchFetch). The npm/yarn/pnpm http client
  // (lib/https.js) uses this so many packuments/tarballs download concurrently.
  // Each in-flight request refs the loop (like a libuv handle) so the process
  // stays alive until it settles. Resolves with the same metadata __ocfetch
  // returns ({ status, ok, headers, contentType, size, path, cached }).
  let fetchSeq = 1;
  const pendingFetches = new Map(); // fetchId -> { resolve, reject }
  globalThis.__ocfetchAsync = (url, opts) =>
    new Promise((resolve, reject) => {
      const fetchId = fetchSeq++;
      pendingFetches.set(fetchId, { resolve, reject });
      hostLiveness.active++;
      try {
        syscalls.fetchAsync(fetchId, String(url), opts);
      } catch (e) {
        pendingFetches.delete(fetchId);
        if (hostLiveness.active > 0) hostLiveness.active--;
        reject(e);
      }
    });
  // External delivery from the kernel: a { type:'fetch-done', fetchId, ... }
  // reply. Settle the matching pending promise inside a loop turn (nextTick), so
  // a process.exit() from the continuation is honoured and microtasks flush in a
  // controlled order - the same discipline the fork IPC / stdin deliveries use.
  const dispatchFetch = (msg) => {
    const p = msg && msg.fetchId != null ? pendingFetches.get(msg.fetchId) : undefined;
    if (!p) return;
    pendingFetches.delete(msg.fetchId);
    if (hostLiveness.active > 0) hostLiveness.active--;
    loop.nextTick(() => {
      if (msg.ok) {
        p.resolve(msg.meta);
      } else {
        const err = new Error(msg.error || "EFETCH");
        err.code = msg.error || "EFETCH";
        p.reject(err);
      }
    });
    loop.wakeNet();
  };

  // Node v26's PUBLIC core module ids - the candidate set, not the answer. It is
  // intersected with what we can actually serve (see listPublicBuiltins), so an
  // id we don't implement never reaches a caller. Internal (`internal/*`),
  // underscore-legacy (`_http_*`) and our non-core vendored extras (`semver`,
  // `@napi-rs/wasm-runtime`) are deliberately absent: neither surface below is
  // supposed to advertise them.
  const NODE_PUBLIC_CORE_IDS = [
    "assert", "assert/strict", "async_hooks", "buffer", "child_process", "cluster",
    "console", "constants", "crypto", "dgram", "diagnostics_channel", "dns",
    "dns/promises", "domain", "events", "ffi", "fs", "fs/promises", "http", "http2",
    "https", "inspector", "inspector/promises", "module", "net", "os", "path",
    "path/posix", "path/win32", "perf_hooks", "process", "punycode", "querystring",
    "readline", "readline/promises", "repl", "sqlite", "stream", "stream/consumers",
    "stream/promises", "stream/web", "string_decoder", "sys", "test",
    "test/reporters", "timers", "timers/promises", "tls", "trace_events", "tty",
    "url", "util", "util/types", "v8", "vm", "wasi", "worker_threads", "zlib",
  ];
  let publicBuiltinIds = null;
  // The ONE truthful builtin list. Both public "what can I require?" surfaces -
  // `process.binding('natives')` (read by is-core-module / builtin-modules) and
  // `Module.builtinModules` - answer from this, so they can't disagree, and it is
  // derived from what require() can genuinely serve: the eager `builtins` table
  // UNION the vendored loader's public ids. Previously the two were hardcoded
  // separately and both wrong in opposite directions - `natives` vouched for
  // dgram/domain/repl/sys (which hard-throw on require, so is-core-module sent
  // callers straight into that throw), while builtinModules listed only the eager
  // table (~20 names) and so disagreed with Module.isBuiltin, which has always
  // consulted the loader too.
  // Declared as a hoisted `function` on purpose: the process.binding shim above
  // closes over it long before this point in the file.
  function listPublicBuiltins() {
    if (publicBuiltinIds) return publicBuiltinIds;
    // A scheme-only builtin (node:sqlite) is listed WITH its prefix, as Node lists it:
    // the bare name is an npm package, and a caller that strips nothing must not be
    // told otherwise.
    publicBuiltinIds = [];
    for (const id of NODE_PUBLIC_CORE_IDS) {
      if (Object.prototype.hasOwnProperty.call(builtins, id) || nodeModules.has(id)) publicBuiltinIds.push(id);
      else if (nodeModules.has("node:" + id)) publicBuiltinIds.push("node:" + id);
    }
    return publicBuiltinIds;
  }

  const builtins = {
    fs,
    path,
    os,
    process,
    util,
    child_process,
    http,
    events: EventEmitter,
    buffer: bufferModule,
    stream,
    "stream/promises": streamPromises,
    string_decoder: stringDecoder,
    async_hooks: asyncHooks,
    net,
    timers,
    diagnostics_channel: diagnosticsChannel,
    cluster,
  };

  // Node exposes the posix/win32 path flavors as their own subpath builtins
  // (`require('node:path/posix')`). We're posix, so `path` already IS posix;
  // map both to what `path` carries (vitest's mocker requires `node:path/posix`).
  builtins["path/posix"] = path.posix || path;
  builtins["path/win32"] = path.win32 || path;
  // `sys` is Node's original name for `util` and is still the same object; it has
  // been "deprecated" since 0.x and never removed, and old packages still require
  // it. Ours used to be MODULE_NOT_FOUND, which is not a deprecation, it is an
  // absence.
  builtins.sys = util;
  // trace_events, with tracing genuinely off. `createTracing({categories})`
  // returns a real Tracing object whose enable/disable/enabled work; nothing is
  // recorded, and getEnabledCategories() says so by answering undefined — which
  // is exactly what Node answers when no category is enabled, so a caller that
  // checks before recording gets a true answer rather than a thrown one.
  //
  // dgram, domain and repl deliberately stay MODULE_NOT_FOUND. They are the
  // modules callers FEATURE-DETECT with `try { require('domain') } catch {}`, and
  // a stub that loads and then throws on use would turn a working fallback into
  // a failure further from its cause. A load-safe shim is only an improvement
  // where the surface behind it can be answered honestly.
  builtins.trace_events = {
    createTracing(options) {
      const categories = (options && options.categories) || [];
      let on = false;
      return {
        enable() { on = true; },
        disable() { on = false; },
        get enabled() { return on; },
        get categories() { return categories.join(","); },
      };
    },
    getEnabledCategories() { return undefined; },
  };

  const moduleSystem = createModuleSystem({ fs, path, builtins, process, globals, nodeModules });

  // `node --check` lives in the /bin/node.js shim, which is guest source and so cannot
  // import the loader. A global is how the runtime hands guest programs a seam it owns
  // (see __ocInstallBun, __ocSignalHandled) — and the point of routing the check
  // through the loader rather than a bare `new Function` is that it then answers about
  // the same program that would actually run: types stripped, ESM rewritten.
  globalThis.__ocCheckSyntax = (filename, source) => moduleSystem.checkSyntax(filename, source);
  // For a launcher that runs the user's entry itself and must hand a throw from
  // it to the guest's handlers with a specific origin (bun reports a synchronous
  // throw from the entry as 'unhandledRejection'; see programs/bun.js runFile).
  globalThis.__ocRaiseUncaught = (err, origin) => loop.raiseUncaught(err, origin);

  // Dynamic-import escape hatch. Libraries that ship dual ESM/CJS sometimes build
  // a dynamic import at runtime to dodge transpiler rewrites - piscina & tinypool
  // (Angular's parallel compiler, vitest's worker pool) do
  // `new Function('s', 'return import(s)')`. The Function constructor compiles that
  // in the host realm, so the inner import() escapes the sandbox and can't see our
  // VFS (it throws ERR_MODULE_NOT_FOUND against the host FS). We (a) expose a
  // loader-backed dynamic import as a global, and (b) wrap the Function
  // constructor so such bodies' import() is redirected to it.
  const vvRootRequire = moduleSystem.makeRequire("/");

  // Pre-seat `globalThis.fs` as a WRITABLE, CONFIGURABLE property pointing at the real
  // fs, BEFORE any Go/wasm toolchain loads. Multiple Go tools drive their wasm through
  // the global Go glue (`wasm_exec`), which installs an fs shim like:
  //   globalThis.fs || Object.defineProperty(globalThis, "fs", { value: nodeFs })
  // That defineProperty defaults to writable:false, configurable:false - so the FIRST
  // such tool LOCKS globalThis.fs. @astrojs/compiler (Go wasm that compiles .astro
  // files) does exactly this at import time; if it wins the race, esbuild-wasm's
  // in-process patch (esbuild-inproc-patch.js) can no longer do `globalThis.fs = __ocFs`
  // to multiplex its stdio fds - it throws "Cannot assign to read only property 'fs'"
  // and Vite's dep optimize dies. Seating a writable value here makes every tool's
  // `globalThis.fs || ...` short-circuit (never locking it) while esbuild/tsgo can still
  // reassign it for the duration of their own run. A plain assignment gives a
  // writable+configurable own data property, which is exactly what we want.
  try {
    if (!Object.getOwnPropertyDescriptor(globalThis, "fs")) {
      globalThis.fs = vvRootRequire("fs");
    }
  } catch {
    /* fs unavailable this early - tools will still install their own */
  }

  // Our transpiled ESM marks its exports object `__esModule`, for CJS that require()s it
  // (Node's require(esm) result carries the flag too). A namespace, from `import * as ns`
  // or `import()`, must not: Node's has no `__esModule`, and its Symbol.toStringTag is
  // "Module". vite-node's interop reads `__esModule` on a namespace's `default` and then
  // uses that object in place of the module, so with zod 4 (whose default export is its
  // `z` namespace) `import { z } from 'zod'` was undefined under Nuxt's SSR. Each ESM
  // module registers its exports here, and its namespace is a live view that hides the
  // flag. A locked flag or a non-extensible exports object can't be hidden by a Proxy
  // (its invariants), so those keep the exports object itself, as before.
  const esmNamespaces = new WeakMap();
  const esmNamespaceHandler = {
    get: (t, k) => (k === Symbol.toStringTag ? "Module" : k === "__esModule" ? undefined : t[k]),
    has: (t, k) => k === Symbol.toStringTag || (k !== "__esModule" && k in t),
    ownKeys: (t) => Reflect.ownKeys(t).filter((k) => k !== "__esModule"),
    getOwnPropertyDescriptor: (t, k) => (k === "__esModule" ? undefined : Reflect.getOwnPropertyDescriptor(t, k)),
  };
  globalThis.__ocMarkEsm = (exports) => {
    const flag = Object.getOwnPropertyDescriptor(exports, "__esModule");
    if (flag && flag.configurable && Object.isExtensible(exports)) {
      esmNamespaces.set(exports, new Proxy(exports, esmNamespaceHandler));
    }
  };
  globalThis.__ocEsmNamespace = (m) => (m && typeof m === "object" ? esmNamespaces.get(m) : undefined);

  globalThis.__ocImport = (spec) =>
    Promise.resolve().then(() => {
      const s = String(spec);
      // Resolve bare specifiers from the running process's cwd (the project dir),
      // NOT '/', so an escape-hatch `import('pkg')` — built via `new Function('m',
      // 'return import(m)')` to dodge transpilation, e.g. @preact/preset-vite's
      // `import('zimmerframe')` in transform-hook-names — finds the project's
      // node_modules. Absolute/relative/builtin specifiers are base-agnostic. Fall
      // back to the '/'-rooted require on a miss to preserve the original behavior.
      let m;
      try {
        m = moduleSystem.makeRequire(process.cwd() || "/")(s);
      } catch (e) {
        if (e && e.code === "MODULE_NOT_FOUND") m = vvRootRequire(s);
        else throw e;
      }
      const view = globalThis.__ocEsmNamespace(m);
      if (view) return view;
      if (m && m.__esModule) return m;
      const ns = Object.create(null);
      // Mirror Node's CJS→ESM interop: named exports are the module.exports' own
      // enumerable keys, PLUS a `default`. Crucially this must also apply when the
      // export is a FUNCTION with statics hung off it - e.g. the `module` builtin
      // is the `Module` class carrying `createRequire`/`builtinModules`/... as
      // statics, and PGlite's Emscripten glue does
      // `const { createRequire } = await import('module')` (was undefined here,
      // surfacing as "e is not a function" deep in PGlite.create()).
      if (m && (typeof m === "object" || typeof m === "function")) {
        for (const k of Object.keys(m)) ns[k] = m[k];
      }
      ns.default = m;
      return ns;
    });
  {
    const NativeFunction = globalThis.Function;
    const OcFunction = function Function(...args) {
      if (args.length) {
        const body = args[args.length - 1];
        // Only touch bodies that actually contain a dynamic import (cheap guard -
        // virtually every `new Function` body doesn't), then rewrite precisely.
        if (typeof body === "string" && body.includes("import(")) {
          const rewritten = rewriteDynamicImportToGlobal(body);
          if (rewritten != null) args = args.slice(0, -1).concat(rewritten);
        }
      }
      // Breakpoint-debugger eval seam, sync half: `new Function` bodies and
      // vm.compileFunction (which appends `//# sourceURL=<filename>`) never pass
      // the require loader either. One global read per call — the same pattern as
      // module.js's loader hook — and zero cost when no debug session is attached.
      // instrumentEvaluated self-heals to null for anything it cannot safely
      // weave, so the native build always remains the fallback. No dynamic-import
      // rewrite is needed here beyond the one above. (vm.runInThisContext and the
      // loader's own compileWrapper use INDIRECT eval, which no constructor seam
      // can reach — out of scope; the loader path is instrumented at its source.)
      const dh = globalThis.__vvDebugHook;
      if (dh && dh.instrumentEvaluated && args.length && typeof args[args.length - 1] === "string") {
        try {
          const woven = dh.instrumentEvaluated(args[args.length - 1]);
          if (typeof woven === "string" && woven.length) args = args.slice(0, -1).concat(woven);
        } catch {
          /* leave the body untouched — debugging never breaks a run */
        }
      }
      // Build via Reflect.construct so the caller's new.target is honored. This is
      // what keeps `class X extends Function {}` working: super() must produce a
      // function object whose [[Prototype]] is X.prototype (not a bare
      // Function.prototype). A plain `NativeFunction.apply(this, args)` invokes the
      // real Function as an ORDINARY function, which ignores new.target and returns a
      // fresh function with Function.prototype — so a subclass instance loses its
      // whole prototype chain. @rsbuild/core's config chain (rspack-chain) bottoms
      // out at `class extends Function` returning a Proxy; without this, every mixin
      // method vanished ("this.extend is not a function") and `rsbuild dev` died.
      return Reflect.construct(NativeFunction, args, new.target || OcFunction);
    };
    // Preserve prototype identity so `x instanceof Function` and the shared
    // Function.prototype methods (call/apply/bind) keep working. Subclassing also
    // needs OcFunction to inherit statics from the real Function (via its proto).
    OcFunction.prototype = NativeFunction.prototype;
    Object.setPrototypeOf(OcFunction, NativeFunction);
    globalThis.Function = OcFunction;
  }

  // Node's `module` builtin default export IS the Module class, with the
  // namespace helpers hung off it as statics (createRequire, builtinModules,
  // isBuiltin, runMain, ...) and a self-reference `Module.Module`. Attaching them
  // to the constructor - rather than returning a separate plain object - is what
  // lets `const { Module } = require('module')`, `require('module') === Module`,
  // and monkey-patching `Module.prototype`/`_load`/`_extensions` all behave.
  const Module = moduleSystem.Module;
  Module.Module = Module;
  Module.createRequire = Module.createRequire || ((from) => moduleSystem.makeRequire(path.dirname(typeof from === "string" ? from : "/")));
  // Node exposes `runMain` on the `module` builtin (=== Module.runMain); real
  // tools call it to hand control to another entry in-process. corepack does
  // exactly this to exec the package-manager version it just downloaded
  // (`require('module').runMain(binPath)`).
  Module.runMain = (entry) => moduleSystem.runMain(entry);
  // V8 compile-cache hooks: no-ops here (no persistent code cache in the
  // sandbox). Callers guard with `?.`/`if`, but expose them so they don't throw.
  Module.enableCompileCache = () => ({ status: 0 });
  Module.flushCompileCache = () => {};
  Module.getCompileCacheDir = () => null;
  // registerHooks/register (ESM loader hooks) - accept & ignore so tools that
  // call them at startup (tsx, ts-node/esm) don't crash; our loader is CJS-based.
  Module.register = () => undefined;
  Module.registerHooks = () => ({ deregister() {} });
  // Source-map lookups: no source-map registry in the sandbox. Return undefined
  // (Node's contract for "no map found") so callers that probe error stacks - e.g.
  // Next.js's dev overlay - get a clean miss instead of a TypeError.
  Module.findSourceMap = () => undefined;
  Module.SourceMap = class SourceMap {
    constructor(payload) { this.payload = payload; }
    findEntry() { return {}; }
  };
  builtins.module = Module;

  // `builtinModules` is the public list only (no `node:`-prefixed dupes and no
  // internal names) and comes from listPublicBuiltins() - the same truthful
  // source `process.binding('natives')` uses, so the two can never drift apart
  // and both agree with `Module.isBuiltin`.
  // Placement is load-bearing in BOTH directions: it must come AFTER
  // `builtins.module = Module` (or `module` itself is missing from the list -
  // the old snapshot sat above this line and did omit it) and BEFORE the `node:`
  // alias loop below. listPublicBuiltins() memoizes on first call, and this is
  // that call, so this is also what `process.binding('natives')` will report.
  Module.builtinModules = listPublicBuiltins().slice();

  // Support both `require('fs')` and `require('node:fs')`.
  for (const name of Object.keys(builtins)) builtins["node:" + name] = builtins[name];

  // ---- Bun runtime shim -----------------------------------------------------
  // Build the `Bun` global + `bun:*` builtin modules on top of the Node runtime.
  // The bun:* modules are registered unconditionally (only reachable via an
  // explicit `require('bun:sqlite')` etc.), added AFTER the node: alias loop so
  // they don't get spurious `node:bun:*` aliases. The `Bun` GLOBAL, however, is
  // installed lazily by the /bin/bun.js launcher through __ocInstallBun — so a
  // plain `node` process is never mistaken for Bun by libraries that branch on
  // `typeof Bun !== 'undefined'`. See packages/runtime/builtins/bun.js.
  //
  // TWO requires, deliberately. `vvRootRequire` is rooted at "/" and is right for
  // builtins, which are base-agnostic. It is WRONG for a project package: resolution
  // walks parent directories collecting node_modules (module.js nodeModulesPaths), so
  // from "/" the only candidate is /node_modules and a dependency installed into
  // <project>/node_modules is never on the path. bun:sqlite's old backend probe hit
  // exactly this — its own error message told users to `bun add @sqlite.org/sqlite-wasm`,
  // which installs somewhere the probe could not look. The second one resolves from the
  // running process's directory, the same precedent __ocImport already sets above. It is
  // a factory so it is built at the moment of use and a `process.chdir()` is honoured.
  const bunRuntime = createBunRuntime({
    process,
    Buffer,
    require: vvRootRequire,
    makeCwdRequire: () => moduleSystem.makeRequire(process.cwd() || cwd || "/"),
    // The loader's own resolver, for Bun.build's graph walk — so a bundle contains
    // what require() would have loaded here (see builtins/bun-build.js).
    resolveFrom: (specifier, fromDir) => moduleSystem.resolveFilename(specifier, fromDir),
    sqliteHost: getSqliteHost,
  });
  for (const [name, mod] of Object.entries(bunRuntime.modules)) builtins[name] = mod;

  // process.getBuiltinModule(id) (Node 22.3). Nitro 3, which Nuxt 5 runs on, reaches
  // node:fs and node:url through it. Same shape as Node's lib/internal/modules/helpers.js:
  // validate, normalize the id against the PUBLIC builtin list (BuiltinModule
  // .normalizeRequirableId), then load the builtin directly. It deliberately does not go
  // through Module._load, so a loader patched by jest or proxyquire cannot intercept it,
  // and internal ids (`internal/errors`) or bare scheme-only names (`sqlite`) answer
  // undefined. A bun process also answers `bun` and `bun:*`, as real Bun does, and Bun
  // names the argument `moduleName` in its error.
  const { validateString } = nodeModules.require("internal/validators");
  let requirableIds = null;
  process.getBuiltinModule = function getBuiltinModule(id) {
    const bun = typeof globalThis.Bun !== "undefined";
    validateString(id, bun ? "moduleName" : "id");
    if (bun && Object.prototype.hasOwnProperty.call(bunRuntime.modules, id)) return bunRuntime.modules[id];
    requirableIds ||= new Set(listPublicBuiltins());
    let name;
    if (requirableIds.has(id)) name = id;
    else if (id.startsWith("node:") && requirableIds.has(id.slice(5))) name = id.slice(5);
    else return undefined;
    return Object.prototype.hasOwnProperty.call(builtins, name) ? builtins[name] : nodeModules.require(name);
  };
  // `{ dotenv: true }` additionally performs Bun's automatic `.env` loading into
  // process.env (see builtins/bun-env.js). It is a parameter rather than part of
  // installing the global because the CLI installs Bun for reasons that are not
  // "run the user's code" — `bun --version` reads Bun.version off the global —
  // and because real Bun skips the default files for `bun run <script>` too,
  // leaving that to the `bun` the script itself starts (oven-sh/bun#9635).
  // `{ mode }` pins the file set instead of deriving it from NODE_ENV, which only
  // `bun test` needs (it chooses the `test` set before NODE_ENV is defaulted).
  globalThis.__ocInstallBun = (options) => {
    globalThis.Bun = bunRuntime.Bun;
    // Bun's execPath is the bun binary, and CLIs re-exec themselves through it
    // (`Bun.spawn([process.execPath, script, ...])` in Hamur's). Left at
    // /bin/node, the child would come up without the Bun global.
    try { process.execPath = "/bin/bun"; } catch {}
    // Bun puts `Worker` on the global; Node does not. This assignment also
    // OVERWRITES the host page's nested-Worker constructor, which is the actual
    // bug being fixed here — see builtins/bun-worker.js. In a thread, the worker
    // side of the API (self / postMessage / onmessage) goes on too.
    globalThis.Worker = bunRuntime.Worker;
    // Bun's other main-thread globals — the inert `postMessage`/`onmessage`/
    // listener trio, `reportError`, and a `navigator` that says Bun — over the
    // hole the realm sweep left where the browser's versions used to be.
    installBunRealm(globalThis, HOST_REALM);
    bunRuntime.installWorkerGlobals(globalThis);
    // HTMLRewriter is a bare global in Bun too, not a member of `Bun`, and that
    // is how every snippet reaches it: `new HTMLRewriter().on(...)`.
    globalThis.HTMLRewriter = bunRuntime.HTMLRewriter;
    if (options && options.dotenv) bunRuntime.loadDotenv(options.mode);
    return bunRuntime.Bun;
  };

  // ---- Python runtime shim (lazy Pyodide) -----------------------------------
  // Like Bun, this is installed on demand — the /bin/python.js launcher calls
  // __ocInstallPython(indexURL) to boot Pyodide (CPython/WASM) from a same-origin
  // vendored index only when a `python` process actually runs, so a plain node
  // process pays nothing. See packages/runtime/builtins/python.js.
  const pythonRuntime = createPythonRuntime({
    process,
    require: vvRootRequire,
    trackHost,
    debug: debugIsPython ? debug : null,
    // The byte CPython polls for SIGINT, over this process's own syscall SAB.
    // A worker running the interpreter cannot reach a JS signal handler, so this
    // is the only path a Ctrl-C has into a busy interpreter.
    interrupt: ctrl && ctrl.buffer ? interruptView(ctrl.buffer) : null,
    signalHandled: (name) => signalStandDown(name),
    // The name Pyodide identifies a Web Worker by — it wants
    // `self instanceof WorkerGlobalScope`, and the sweep took the constructor
    // while `self` stayed. Handed in as a value rather than read off the global,
    // because bootPyodide only puts it back for the length of one boot; see the
    // HOLD entry in realm.js and maskBootEnv in builtins/python.js.
    workerGlobalScope: HOST_REALM.held.get("WorkerGlobalScope") || null,
  });
  globalThis.__ocInstallPython = (indexUrl) => {
    // Pyodide's urllib bridge asks the realm for synchronous HTTP —
    // `hasattr(js, "XMLHttpRequest")` — and the realm sweep took XMLHttpRequest
    // away, because it is the one way out of this sandbox that never passes the
    // Fetcher Worker. Hand it back to the realm a python guest runs in, and only
    // there: a node or bun guest still has no unmetered egress. Pyodide's own
    // boot is the second caller: once it is on the worker path, asm.mjs's
    // readBinary is a synchronous XHR too.
    const xhr = HOST_REALM.held.get("XMLHttpRequest");
    if (xhr && globalThis.XMLHttpRequest === undefined) globalThis.XMLHttpRequest = xhr;
    // Pyodide boots on the web-worker path (maskBootEnv) and builds its scheduler
    // from the realm's MessageChannel: one channel, a permanent port1.onmessage,
    // never closed (pyodide.asm.mjs ensureSharedChannel). A guest channel with a
    // listener holds the loop, so that one would keep every python process alive
    // for ever. The guest here is Python; it gets the platform's constructor.
    if (messagePorts) globalThis.MessageChannel = messagePorts.NativeMessageChannel;
    return pythonRuntime.install(indexUrl);
  };

  return {
    fs,
    process,
    require: moduleSystem.makeRequire(cwd),
    /** External nudge from the kernel: a network request is queued for us. */
    wake: loop.wakeNet,
    /** Diagnostic: this process's own retention stats for the "Measure Memory"
     * per-PID breakdown. `modules` is how many files the guest module cache
     * holds (our load-once/retain-forever cache - the main runtime-side term);
     * `esbuildInproc` flags a resident esbuild Go wasm service. */
    memStats: () => ({
      modules: Object.keys(moduleSystem.cache).length,
      esbuildInproc: isEsbuildInprocActive(),
      // Bytes of the in-process esbuild Go wasm heap (0 if esbuild isn't here) -
      // attributes a concrete slice of this process's footprint.
      esbuildBytes: esbuildWasmBytes(),
      // WHY this process's loop is still alive, named handle by handle. A guest
      // that printed everything it was going to print and then never exited is
      // being ref'd by one of these, and from outside the worker every cause looks
      // identical: a pid that stays in the table. Reported alongside the memory
      // stats because they ride the same request, so `__vv.diag()` gains it for
      // free. Only the non-zero entries mean anything; all-zero means the loop is
      // NOT what is holding the process (look at a parent waiting on a child, or a
      // syscall that never got its reply).
      alive: {
        net: netLiveness.active,
        child: childLiveness.active,
        thread: threadLiveness.active,
        host: hostLiveness.active,
        watch: watchLiveness.active,
        ws: wsLiveness.active,
        sse: sseLiveness.active,
        stdin: stdinLiveness.active,
        ...loop.handleStats(),
      },
    }),
    /** External delivery from the kernel: an async child's stdout/stderr/exit
     * ({type:'child-stdout'|'child-stderr'|'child-exit', childPid, ...}). #15.
     * Fork children (child_process.fork) stream through here too; route their
     * output to the fork handlers (exit arrives separately as a thread-exit). */
    dispatchChild: (msg) => {
      const h = msg && msg.childPid != null ? forkChildren.get(msg.childPid) : undefined;
      if (h) {
        if (msg.type === "child-stdout") h.onOut(msg.chunk);
        else if (msg.type === "child-stderr") h.onErr(msg.chunk);
        return;
      }
      child_process._dispatch(msg);
    },
    /** External delivery from the kernel: a worker_thread's online/exit
     * ({type:'thread-started'|'thread-exit', reqId, ...}). #16 stage 2b. */
    dispatchThread: (msg) => dispatchThreadEvent(msg),
    /** External delivery from the File System Worker: an fs.watch change event
     * ({type:'fs-watch', watchId, event, filename}). roadmap #19 stage B. */
    dispatchWatch: (msg) => dispatchWatchEvent(msg),
    /** External delivery from the kernel: a browser preview ws tunnel message
     * ({type:'ws-open'|'ws-in'|'ws-close', connId, ...}). roadmap #19 stage C. */
    dispatchWs: (msg) => dispatchWs(msg),
    /** External delivery from the kernel: a browser preview SSE tunnel message
     * ({type:'sse-open'|'sse-close', connId, ...}). Streams text/event-stream. */
    dispatchSse: (msg) => dispatchSse(msg),
    /** External delivery from the kernel: a cross-process pipe (UNIX socket)
     * message ({type:'pipe-open'|'pipe-data'|'pipe-shutdown'|'pipe-close'|
     * 'pipe-connected', connId, ...}) for a connection this process is an endpoint
     * of. 'pipe-connected' completes a dial through the kernel's network relay. */
    dispatchPipe: (msg) => pipeBridge.dispatch && pipeBridge.dispatch(msg),
    /** External delivery from the kernel: an async fetch result
     * ({type:'fetch-done', fetchId, ok, meta|error}). Parallel downloads. */
    dispatchFetch: (msg) => dispatchFetch(msg),
    /** External delivery from the kernel: an interactive stdin chunk for THIS
     * process ({type:'stdin', chunk} - chunk null = EOF). Feeds process.stdin. */
    dispatchStdin: (msg) => dispatchStdin(msg),
    /** External delivery from the kernel: a catchable signal for THIS process
     * ({type:'signal', signal:'SIGTERM'|'SIGINT'|…}). Emitted on a loop turn. */
    dispatchSignal: (msg) => dispatchSignalEvent(msg),
    dispatchWinsize: (msg) => dispatchWinsizeEvent(msg),
    /** External delivery from the kernel: a CDP debugger command (JSON string) for
     * THIS process, delivered while it is RUNNING (paused commands ride the debug
     * SAB instead). No-op until a debug session is attached. */
    dispatchDebugCommand: (json) => {
      try {
        const cmd = typeof json === "string" ? JSON.parse(json) : json;
        // A python target has no JS backend: its debugger lives inside the
        // interpreter, and the python runtime owns the same postMessage path.
        if (__dbg) __dbg.onCommand(cmd);
        else if (debugIsPython) pythonRuntime.dispatchDebugCommand(cmd);
      } catch {
        /* malformed command — ignore */
      }
    },
    /**
     * Run an entry file like `node <entry>`, then drive the event loop until it
     * is quiescent (no pending timers/immediates/nextTicks and no open servers).
     * Async: it yields to the host so Promise microtasks and timers actually
     * fire. Resolves with the process exit code.
     */
    async run(entry) {
      // Node fires a single synchronous 'exit' event with the final code right
      // before the process goes away - tools flush buffered output/logs there
      // (npm's exit-handler). Emit it once across every exit path below. A
      // listener may itself call process.exit() (→ throws the sentinel); we're
      // already exiting, so swallow it.
      // Attach the breakpoint debugger BEFORE the entry compiles (compile() reads
      // globalThis.__vvDebugHook to weave in probes). Lazy import keeps acorn + the
      // backend out of every ordinary process.
      if (debugEnabled && !__dbg) {
        try {
          const { createDebugger } = await import("./debugger.js");
          const { makeDebugViews, readDebugCommandBlocking } = await import("../protocol/debug.js");
          const views = makeDebugViews(debug.sab);
          __dbg = createDebugger({
            send: (msg) => {
              try {
                debug.send(JSON.stringify(msg));
              } catch {
                /* transport gone */
              }
            },
            // Blocks the worker thread on the debug SAB until the kernel posts a
            // command (while paused) or `timeoutMs` elapses (the start gate).
            waitForCommand: (timeoutMs) => {
              try {
                const s = readDebugCommandBlocking(views, timeoutMs);
                return s == null ? null : JSON.parse(s);
              } catch {
                return null;
              }
            },
          });
          globalThis.__vvdbg = __dbg.__vvdbg;
          globalThis.__vvDebugHook = __dbg;
          // SSR eval seam: Vite's ModuleRunner evaluates SSR modules through
          // `new AsyncFunction(...)`, capturing the constructor from the intrinsic
          // %AsyncFunction.prototype% AT IMPORT TIME — never through the require
          // loader. Patch that constructor NOW, before the entry compiles (hence
          // before vite loads), so SSR/backend bodies reach the instrumenter and
          // their breakpoints bind. Debug-gated: nothing installs without VV_DEBUG.
          try {
            __dbg.installEvalSeam();
          } catch {
            /* seam is best-effort; the loader path still debugs */
          }
          // --inspect-brk-style gate: block until the frontend has attached and sent
          // its breakpoints, so short synchronous entries still pause. Bounded so an
          // unattended debug run proceeds after a short delay.
          try {
            __dbg.waitForStart();
          } catch {}
        } catch (e) {
          try {
            process.stderr.write("[vv-debug] failed to attach debugger: " + ((e && e.message) || e) + "\n");
          } catch {}
          __dbg = null;
        }
      }
      let exitEmitted = false;
      const finish = (code) => {
        if (!exitEmitted) {
          exitEmitted = true;
          if (process.exitCode == null) process.exitCode = code;
          try {
            process.emit("exit", code);
          } catch {
            /* a listener called process.exit() - the sentinel is expected */
          }
        }
        return code;
      };
      // Anything already holding the loop at this point is not the guest's, because
      // the guest has not run a line yet — so it must not keep the guest alive.
      //
      // We install our timers ON globalThis (setInterval above), and a Process
      // Worker's globals are shared with whatever else the host put in that worker.
      // Any of it that registers a handle registers it in the GUEST's loop, where it
      // votes on whether the guest is done. Nothing host-side has that right.
      //
      // Disowning rather than clearing: those callbacks belong to the host and should
      // keep firing, they just have no business keeping a finished guest alive.
      //
      // This is not sufficient on its own. The dev server's HMR ping — the hang this
      // was written for — is armed from an async connect AFTER the entry starts, so
      // it slips past this entirely; loop.js unrefs that one by its creation frame.
      loop.disownExistingHandles();

      // The host's own globals are visible to the guest — this worker's global
      // object is shared with whatever the page loaded into it, and in a browser
      // that is a DedicatedWorkerGlobalScope: 228 names a real Node or Bun process
      // does not have, including `importScripts`, the origin's IndexedDB and OPFS,
      // network egress that never passes the Fetcher Worker, and the kernel's own
      // message channel to this process. `fetch` and `WebSocket` are replaced
      // above; `Worker` was fixed one name at a time, which does not scale and
      // never found the rest.
      //
      //
      // One of those names is not merely inaccurate, it is a CAPABILITY, and it is
      // why this sweep is a security fix and not a tidy-up: in a browser Worker
      // `postMessage` posts to the worker's creator, which for a Process Worker is
      // the KERNEL. Guest code could post `{type:'thread-spawn'}` — or anything else
      // in the kernel's handler table — with a payload of its choosing, and five of
      // those handlers threw on a malformed message. The kernel side is guarded
      // independently (kernel.js, kernel-worker.ts), because neither half should
      // depend on the other being right.
      // Sweep them all, against a list of what a real node has (realm.js). A bun
      // guest gets Bun's extra globals when its launcher runs __ocInstallBun.
      const realmHidden = sealGuestRealm(globalThis, HOST_REALM);
      // Which names went is the first question to ask when a dependency that
      // worked yesterday cannot find a global today.
      if (process.env.VV_REALM_DEBUG) {
        process.stderr.write(
          "[realm] hid " + realmHidden.length + " host globals: " + realmHidden.join(" ") + "\n",
        );
      }
      let started;
      try {
        // Runs the entry's synchronous body now (may throw the process.exit
        // sentinel). Returns a Promise if the entry used top-level await.
        started = moduleSystem.runMain(entry);
      } catch (err) {
        if (err && err.__processExit !== undefined) return finish(err.__processExit);
        // A throw from the entry's synchronous body is an uncaught exception like
        // any other: Node gives the guest's 'uncaughtException' handler a chance
        // and, if it handles it, KEEPS RUNNING — a timer the entry armed before it
        // threw still fires. Rethrowing here skipped the handler and exited 1, so
        // `process.on('uncaughtException', log); throw x` died where Node logs.
        // With no handler, raise() prints and exits 1, as before.
        loop.raiseUncaught(err);
      }
      // A top-level-await entry evaluates to a Promise. Do NOT block on it before
      // driving the loop - its awaits may depend on timers/microtasks the loop
      // pumps, so awaiting here would deadlock. Let it settle inside drive() and
      // just surface a process.exit() sentinel or an uncaught error from it.
      // Did the entry's top-level await ever settle? Node treats a main module
      // still suspended when the loop runs dry as an error worth naming — see the
      // exit-13 branch below — and the only way to know is to watch the promise.
      let entrySettled = !(started && typeof started.then === "function");
      if (started && typeof started.then === "function") {
        started.then(
          () => {
            entrySettled = true;
          },
          () => {
            entrySettled = true;
          },
        );
        started.then(undefined, (err) => {
          if (err && err.__processExit !== undefined) {
            loop.requestExit(err.__processExit);
          } else {
            // A rejected top-level await IS an unhandled rejection, so it goes
            // through the same path as any other. Unhandled it still prints and
            // exits 1, as it did when this printed by hand; the difference is that
            // a guest hook now gets to see it first.
            loop.raiseUnhandledRejection(err, started);
          }
        });
      }
      // 'beforeExit': the loop is the only thing that can see itself run dry, so it
      // owns the timing; `process` lives here, so the emit does. A listener that
      // schedules work gets the loop going again, which is the event's whole purpose
      // (draining a pool's last jobs, flushing a logger) and why it is emitted from
      // inside drive() rather than after it.
      loop.setBeforeExitEmitter(() => {
        process.emit("beforeExit", process.exitCode == null ? 0 : process.exitCode | 0);
      });
      await loop.drive();
      let code = loop.exiting ? loop.exitCode : process.exitCode == null ? 0 : process.exitCode | 0;
      // The loop ran dry while the entry module was still suspended on a top-level
      // await that will now never resolve. Node calls this out and exits 13, and the
      // reason it bothers is that the alternative is what we used to do: exit 0, in
      // silence, having done none of the work. A test runner whose pool never
      // handshakes ends exactly here, and "0" is the one answer that cannot be
      // debugged — it looks like success. An explicit process.exit() is not this
      // case, and neither is a rejection, which reports itself.
      // `entrySettled` covers the entry the runtime ran; isMainPending() covers the
      // module the `node` shim ran on its behalf, which is the user's program.
      const stillSuspended = !entrySettled || moduleSystem.isMainPending();
      if (stillSuspended && !loop.exiting && code === 0) {
        try {
          const where = (process.argv && process.argv[1]) || entry;
          console.error(`Warning: Detected unsettled top-level await at ${where}`);
        } catch {
          /* reporting must never be the thing that fails */
        }
        code = 13;
      }
      return finish(code);
    },
  };
}
