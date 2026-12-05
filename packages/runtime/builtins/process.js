// The global `process` object. `stdout`/`stderr` writes are forwarded to
// injected callbacks; `exit()` throws a sentinel that the runner turns into an
// exit code.

import { nativeAddonError } from "./bun-unsupported.js";

export function createProcess({ pid = 1, ppid = 0, argv = [], env = {}, cwd = "/", stdout, stderr, nextTick, onExit, winsize = null, outputTty = false }) {
  let _cwd = cwd || "/";
  // nextTick is owned by the event loop (loop.js): its queue drains ahead of
  // Promise microtasks each turn. Fall back to a microtask if no loop is wired.
  const scheduleTick =
    typeof nextTick === "function"
      ? (fn, ...args) => nextTick(fn, ...args)
      : (fn, ...args) => queueMicrotask(() => fn(...args));

  // A write chunk is either a string or bytes (Buffer/Uint8Array/ArrayBuffer).
  // `Uint8Array.prototype.toString()` yields "72,105" (decimal CSV), not text —
  // so byte writes (e.g. Go's wasm_exec writing to fd 1) must be decoded, not
  // stringified. Honour a string encoding arg (Node's write(chunk, encoding)).
  const decodeChunk = (chunk, encoding) => {
    if (typeof chunk === "string") return chunk;
    const enc = typeof encoding === "string" ? encoding : "utf8";
    const B = globalThis.Buffer;
    try {
      if (B) return (B.isBuffer(chunk) ? chunk : B.from(chunk.buffer || chunk)).toString(enc);
      return new TextDecoder().decode(chunk.buffer ? chunk : new Uint8Array(chunk));
    } catch {
      return String(chunk);
    }
  };

  const makeStream = (sink, fd) => ({
    // Node's std streams carry their integer fd (stdout=1, stderr=2). Go's
    // wasm_exec_node fast-path (`fd === process.stdout.fd`) routes the wasm's
    // fd-1/fd-2 writes through here; without a real `.fd` those writes are lost
    // (that's why `esbuild --version`, and the whole esbuild service, went silent).
    fd,
    // Node's Writable.write(chunk[, encoding][, callback]) invokes the callback
    // once the chunk is handled. Real tools rely on it: npm's exit-handler does
    // `stdout.write('', () => process.exit())`, so a dropped callback would hang
    // the exit (or, before the loop went idle, lose the flush). Fire it on the
    // next tick, like Node.
    write(chunk, encoding, cb) {
      const done = typeof encoding === "function" ? encoding : cb;
      sink(decodeChunk(chunk, encoding));
      if (typeof done === "function") scheduleTick(done);
      return true;
    },
    end(chunk, encoding, cb) {
      const done = typeof chunk === "function" ? chunk : typeof encoding === "function" ? encoding : cb;
      if (chunk != null && typeof chunk !== "function") sink(decodeChunk(chunk, encoding));
      if (typeof done === "function") scheduleTick(done);
    },
    isTTY: false,
    columns: 80,
    rows: 24,
    writable: true,
    destroyed: false,
    // Writes go straight to the sink (never backpressured), so nothing here ever
    // emits 'drain' or 'error', but the EventEmitter surface must EXIST: real tools
    // register listeners on stdout/stderr (e.g. yarn does
    // `process.stdout.prependListener` during bootstrap). It is a real (small)
    // emitter rather than a set of no-ops because one event does fire: 'resize',
    // when the terminal on the other end changes size (see the runtime's
    // dispatchWinsize). A TUI that listens for it has to actually hear it.
    _vvListeners: null,
    _vvAdd(event, fn, once, prepend) {
      if (typeof fn !== "function") return this;
      const map = (this._vvListeners ??= new Map());
      const list = map.get(event) || [];
      const entry = { fn, once };
      if (prepend) list.unshift(entry);
      else list.push(entry);
      map.set(event, list);
      return this;
    },
    on(event, fn) {
      return this._vvAdd(event, fn, false, false);
    },
    addListener(event, fn) {
      return this._vvAdd(event, fn, false, false);
    },
    once(event, fn) {
      return this._vvAdd(event, fn, true, false);
    },
    prependListener(event, fn) {
      return this._vvAdd(event, fn, false, true);
    },
    prependOnceListener(event, fn) {
      return this._vvAdd(event, fn, true, true);
    },
    removeListener(event, fn) {
      const list = this._vvListeners && this._vvListeners.get(event);
      if (list) {
        const i = list.findIndex((e) => e.fn === fn);
        if (i >= 0) list.splice(i, 1);
      }
      return this;
    },
    off(event, fn) {
      return this.removeListener(event, fn);
    },
    removeAllListeners(event) {
      if (!this._vvListeners) return this;
      if (event === undefined) this._vvListeners.clear();
      else this._vvListeners.delete(event);
      return this;
    },
    emit(event, ...args) {
      const list = this._vvListeners && this._vvListeners.get(event);
      if (!list || !list.length) return false;
      for (const e of list.slice()) {
        if (e.once) this.removeListener(event, e.fn);
        e.fn.apply(this, args);
      }
      return true;
    },
    listeners(event) {
      const list = this._vvListeners && this._vvListeners.get(event);
      return list ? list.map((e) => e.fn) : [];
    },
    listenerCount(event) {
      const list = this._vvListeners && this._vvListeners.get(event);
      return list ? list.length : 0;
    },
    // Node only has this on a tty.WriteStream; the size it reports is the
    // terminal's when one was given at spawn (or by a resize), else 80x24.
    getWindowSize() {
      return [this.columns, this.rows];
    },
    setMaxListeners() {
      return this;
    },
    // vitest's pool bumps the stream's max-listener count around each worker
    // (`setMaxListeners(1 + getMaxListeners())`), so this must return a number.
    getMaxListeners() {
      return 10;
    },
    setDefaultEncoding() {
      return this;
    },
    cork() {},
    uncork() {},
    destroy() {
      return this;
    },
  });

  // The terminal size this process was started with (Vivari.spawn's `terminal`,
  // inherited by children), so a TUI lays itself out for the real width on its
  // first draw rather than for 80 columns and then on the first resize.
  const sized = (stream) => {
    if (winsize && winsize.cols > 0 && winsize.rows > 0) {
      stream.columns = winsize.cols;
      stream.rows = winsize.rows;
    }
    return stream;
  };

  // stdout and stderr are a tty.WriteStream when what they write to is the terminal:
  // a program the interactive shell runs in the foreground, or one Vivari.spawn
  // was given a `terminal` for (see outputTty in kernel-host/kernel.js). Then
  // isTTY is true and the stream has tty.WriteStream's methods, which full-screen
  // programs draw with: Nuxt's dev dashboard is only shown on a TTY. A captured or
  // piped program keeps isTTY false, as on a real machine.
  const ESC = "\x1b[";
  // Node's lib/internal/tty.js getColorDepth, for the environment variables a
  // browser terminal can have: 1, 4, 8 or 24 bits.
  const colorDepth = (e = process.env) => {
    const force = e.FORCE_COLOR;
    if (force !== undefined) {
      if (force === "" || force === "1" || force === "true") return 4;
      if (force === "2") return 8;
      if (force === "3") return 24;
      return 1;
    }
    if (e.NODE_DISABLE_COLORS !== undefined || e.NO_COLOR !== undefined || e.TERM === "dumb") return 1;
    if (e.COLORTERM === "truecolor" || e.COLORTERM === "24bit") return 24;
    if (e.TERM && /-256(color)?$/i.test(e.TERM)) return 8;
    return 4;
  };
  const asTerminal = (stream) => {
    if (!outputTty) return stream;
    const draw = (data, cb) => {
      if (data) stream.write(data);
      if (typeof cb === "function") scheduleTick(cb);
      return true;
    };
    return Object.assign(stream, {
      isTTY: true,
      getColorDepth: colorDepth,
      hasColors(count = 16, e) {
        if (typeof count === "object") {
          e = count;
          count = 16;
        }
        return count <= 2 ** colorDepth(e);
      },
      cursorTo(x, y, cb) {
        if (typeof y === "function") {
          cb = y;
          y = undefined;
        }
        return draw(typeof y === "number" ? `${ESC}${y + 1};${x + 1}H` : `${ESC}${x + 1}G`, cb);
      },
      moveCursor(dx, dy, cb) {
        let data = "";
        if (dx < 0) data += `${ESC}${-dx}D`;
        else if (dx > 0) data += `${ESC}${dx}C`;
        if (dy < 0) data += `${ESC}${-dy}A`;
        else if (dy > 0) data += `${ESC}${dy}B`;
        return draw(data, cb);
      },
      clearLine(dir, cb) {
        return draw(dir < 0 ? `${ESC}1K` : dir > 0 ? `${ESC}0K` : `${ESC}2K`, cb);
      },
      clearScreenDown(cb) {
        return draw(`${ESC}0J`, cb);
      },
    });
  };

  const nowNs = () =>
    BigInt(Math.round((globalThis.performance?.now?.() ?? Date.now()) * 1e6));

  const hrtime = (prev) => {
    const ns = nowNs();
    let s = Number(ns / 1000000000n);
    let n = Number(ns % 1000000000n);
    if (prev) {
      s -= prev[0];
      n -= prev[1];
      if (n < 0) {
        s -= 1;
        n += 1e9;
      }
    }
    return [s, n];
  };
  hrtime.bigint = () => nowNs();

  const MB = 1024 * 1024;
  const memoryUsage = () => ({
    rss: 64 * MB,
    heapTotal: 32 * MB,
    heapUsed: 20 * MB,
    external: 2 * MB,
    arrayBuffers: MB,
  });
  memoryUsage.rss = () => 64 * MB;

  // CPU accounting, as close as this platform allows. Neither a browser worker
  // nor a Node worker exposes per-thread CPU time, so `user` is elapsed wall time
  // since this process started and `system` is 0 — an over-report whenever the
  // process is idle, and honest about being one.
  //
  // It reports rather than throws because of how the number is used: almost every
  // caller takes a DIFFERENCE across a span of work (`const t = cpuUsage(); …;
  // cpuUsage(t)`), and over a busy span in a single-threaded worker elapsed time
  // IS roughly the CPU time. Health endpoints and benchmark reporters (pino,
  // clinic, Nest's terminus) call it unconditionally, so the alternative is a
  // TypeError in code that only wanted to log a stat. Same trade as memoryUsage
  // above, which has reported plausible constants since it was written.
  const cpuUsage = (prev) => {
    const micros = Math.round((globalThis.performance?.now?.() ?? 0) * 1000);
    const usage = { user: micros, system: 0 };
    if (prev) return { user: usage.user - (prev.user || 0), system: usage.system - (prev.system || 0) };
    return usage;
  };

  // getrusage(2)'s shape. The two fields we can answer are answered from the two
  // measures above; the rest are counters for events this platform does not
  // count (page faults, context switches, IPC), and zero is what Node itself
  // reports for most of them on a platform that does not track them.
  const resourceUsage = () => ({
    userCPUTime: cpuUsage().user,
    systemCPUTime: 0,
    maxRSS: Math.round(memoryUsage.rss() / 1024),
    sharedMemorySize: 0,
    unsharedDataSize: 0,
    unsharedStackSize: 0,
    minorPageFault: 0,
    majorPageFault: 0,
    swappedOut: 0,
    fsRead: 0,
    fsWrite: 0,
    ipcSent: 0,
    ipcReceived: 0,
    signalsCount: 0,
    voluntaryContextSwitches: 0,
    involuntaryContextSwitches: 0,
  });

  // Worker pools (Piscina, which backs Angular's compiler, Vitest, tsup, ...) have
  // an Atomics fast-path that reads task results synchronously via
  // receiveMessageOnPort. Our cooperative worker_threads can't serve that reliably
  // (the reader parks the single event loop), so default the pool to async message
  // passing unless the project overrode it. Inherited by children via process.env.
  if (env && typeof env === "object" && env.PISCINA_DISABLE_ATOMICS == null) {
    env.PISCINA_DISABLE_ATOMICS = "1";
  }

  const process = {
    argv: ["node", ...argv],
    argv0: "node",
    // Node-level flags passed before the script (e.g. `--enable-source-maps`).
    // We never inject any, but real code reads/maps it unconditionally — vitest's
    // bundled cac chunk does `process.execArgv.map(...)` at module top level.
    execArgv: [],
    execPath: "/bin/node",
    env,
    platform: "linux",
    arch: "wasm32",
    version: "v24.18.0",
    // `webcontainer` marks this as a WebContainer-class runtime (no native
    // binaries). Tools that special-case browser sandboxes read it — notably
    // Next.js's SWC loader, which then prefers the `@next/swc-wasm-nodejs` wasm
    // build over the (unloadable) native `@next/swc-<platform>` addon.
    versions: { node: "24.18.0", vivari: "0.0.1", webcontainer: "1.0.0", v8: "0.0.0" },
    // Real tools read process.release.name (e.g. to branch node vs electron) and
    // process.exitCode as the default exit code. Keep them Node-shaped.
    release: { name: "node", sourceUrl: "", headersUrl: "", libUrl: "" },
    config: { target_defaults: {}, variables: {} },
    exitCode: undefined,
    pid,
    ppid,
    title: "node",
    cwd: () => _cwd,
    // Resolve `dir` against the current cwd and normalize (., ..) — Node's chdir
    // accepts relative paths (`cd sub`, `cd ../x`), not just absolute ones.
    chdir: (dir) => {
      if (!dir) return;
      const base = dir.startsWith("/") ? dir : (_cwd === "/" ? "" : _cwd) + "/" + dir;
      const parts = [];
      for (const c of base.split("/")) {
        if (!c || c === ".") continue;
        if (c === "..") parts.pop();
        else parts.push(c);
      }
      _cwd = "/" + parts.join("/");
    },
    exit: (code) => {
      // No argument means process.exitCode, and only THEN 0 — Node's documented
      // default, and Bun's. It used to default straight to 0, so the two-step shape
      // half of npm's CLIs use (`process.exitCode = 1` somewhere deep, a bare
      // `process.exit()` at the end) reported success for a run that had failed.
      const c = (code === undefined || code === null ? (process.exitCode == null ? 0 : process.exitCode) : code) | 0;
      // Proactively flag the loop to stop so drive() returns `c` even if the
      // throw below escapes the loop (e.g. exit() called from a Promise
      // microtask, outside the loop's runCallback try/catch). The throw still
      // unwinds the current synchronous stack, matching Node's "stop now".
      if (typeof onExit === "function") {
        try {
          onExit(c);
        } catch {
          /* ignore */
        }
      }
      const err = new Error("process.exit called");
      err.__processExit = c;
      throw err;
    },
    // Node's own entry point for loading a native addon. It did not exist here at
    // all, which matters because the packages most likely to reach it do NOT go
    // through require(): node-gyp-build, bindings and node-pre-gyp resolve the
    // .node path themselves and call process.dlopen(module, path) directly, so
    // they used to die on "process.dlopen is not a function" — true, and useless.
    // Same message the loader gives, including the substitution advice.
    dlopen: (_module, filename) => {
      throw nativeAddonError(filename);
    },
    nextTick: (fn, ...args) => scheduleTick(fn, ...args),
    hrtime,
    umask: () => 0,
    uptime: () => (globalThis.performance?.now?.() ?? 0) / 1000,
    // No V8 heap introspection in a Wasm/Worker sandbox — return plausible,
    // stable numbers. Real tools only read these for reporting (e.g. yarn's
    // ConsoleReporter peak-memory counter), not correctness.
    memoryUsage,
    cpuUsage,
    resourceUsage,
    // Node's diagnostic report, as far as it describes this process. Libraries read
    // its header to learn the C library: detect-libc's familySync() and versionSync()
    // look for `glibcVersionRuntime` (after /usr/bin/ldd, whose stub here prints no
    // "GNU C Library"), and sharp builds its binary's name from the answer. Without a
    // report that was `linuxnull-wasm32`, which no sharp package is published for.
    // 2.35 is the glibc the VM's /etc/os-release (Ubuntu 22.04) and ldd stub name.
    report: {
      compact: false,
      directory: "",
      filename: "",
      reportOnFatalError: false,
      reportOnSignal: false,
      reportOnUncaughtException: false,
      excludeNetwork: false,
      signal: "SIGUSR2",
      getReport(err) {
        const now = new Date();
        return {
          header: {
            reportVersion: 5,
            event: "JavaScript API",
            trigger: "GetReport",
            filename: null,
            dumpEventTime: now.toISOString(),
            dumpEventTimeStamp: String(now.getTime()),
            processId: pid,
            threadId: 0,
            cwd: _cwd,
            commandLine: ["node", ...argv],
            nodejsVersion: "v" + process.versions.node,
            glibcVersionRuntime: "2.35",
            glibcVersionCompiler: "2.28",
            wordSize: 32,
            arch: "wasm32",
            platform: "linux",
            componentVersions: { ...process.versions },
            release: { ...process.release },
            osName: "Linux",
            osRelease: "",
            osVersion: "",
            osMachine: "wasm32",
            cpus: [],
            networkInterfaces: [],
            host: "localhost",
          },
          javascriptStack: { message: err ? String(err) : "No stack.", stack: err && err.stack ? String(err.stack).split("\n").slice(1) : [] },
          javascriptHeap: {},
          libuv: [],
          workers: [],
          environmentVariables: { ...env },
          userLimits: {},
          sharedObjects: [],
        };
      },
      writeReport() {
        return "";
      },
    },
    stdout: asTerminal(sized(makeStream(stdout, 1))),
    stderr: asTerminal(sized(makeStream(stderr, 2))),
    stdin: { fd: 0, on() {}, once() {}, read: () => null, isTTY: false },
    // No-op event surface so libraries calling process.on(...) don't crash.
    on() {
      return process;
    },
    once() {
      return process;
    },
    off() {
      return process;
    },
    emit: () => false,
    features: {},
  };
  return process;
}
