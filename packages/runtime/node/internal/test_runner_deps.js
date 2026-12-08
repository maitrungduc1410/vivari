// The internals node:test reaches that the VM does not otherwise serve.
//
// lib/internal/test_runner/* is vendored verbatim. These are the modules it requires
// that belong to parts of Node this runtime does not have (the ESM loader's hooks,
// the inspector, watch mode, the child-process runner's wire format) or that we keep
// in another shape (readline, console, assert). Each one answers only what the test
// runner asks of it, and says so when a caller reaches for the part that is missing,
// rather than handing back something that looks like it worked.
//
// What runs: test()/describe()/it() and their hooks, the reporters, mock functions
// and timers, snapshots, run in the process that calls them. What does not: `node
// --test` and run() spawn a child per file and speak to it over a serialized stream,
// and coverage needs V8's profiler; neither exists here.

function notImplemented(require, what) {
  const { codes } = require("internal/errors");
  return new codes.ERR_METHOD_NOT_IMPLEMENTED(what);
}

// internal/readline/interface: the runner reads a child's output through it. Our
// readline module is the one Interface there is.
export function readlineInterfaceFactory(exports, require, module) {
  module.exports = { Interface: require("readline").Interface };
}

// internal/error_serdes: carries an error from a child test process to its parent,
// and the v8-serializer reporter uses it. Node packs it with v8.serialize; the shape
// the runner needs back is an Error with its name, message, stack, code and cause.
export function errorSerdesFactory(exports, require, module) {
  const { Buffer } = require("buffer");
  function serializeError(error) {
    const plain = {};
    if (error !== null && (typeof error === "object" || typeof error === "function")) {
      for (const key of ["name", "message", "stack", "code"]) {
        if (error[key] !== undefined) plain[key] = error[key];
      }
      if (error.cause !== undefined) plain.cause = serializeError(error.cause).toString("utf8");
      plain.isError = error instanceof Error;
    } else {
      plain.value = error;
    }
    return Buffer.from(JSON.stringify(plain), "utf8");
  }
  function deserializeError(buf) {
    const plain = JSON.parse(Buffer.from(buf).toString("utf8"));
    if (!plain.isError) return "value" in plain ? plain.value : plain;
    const err = new Error(plain.message);
    for (const key of ["name", "stack", "code"]) {
      if (plain[key] !== undefined) Object.defineProperty(err, key, { value: plain[key], writable: true, configurable: true });
    }
    if (plain.cause !== undefined) err.cause = deserializeError(Buffer.from(plain.cause, "utf8"));
    return err;
  }
  module.exports = { serializeError, deserializeError };
}

// internal/watch_mode/files_watcher: only `--test --watch` builds one.
export function filesWatcherFactory(exports, require, module) {
  class FilesWatcher {
    constructor() {
      throw notImplemented(require, "node:test watch mode");
    }
  }
  module.exports = { FilesWatcher };
}

// internal/console/global: the process's console.
export function consoleGlobalFactory(exports, require, module) {
  module.exports = globalThis.console;
}

// internal/modules/esm/loader: the runner imports custom reporters, --import modules
// and global setup files through the cascaded loader. Here an import is a require
// from the parent URL, shaped as a namespace, which is what __ocImport does for a
// dynamic import() in guest code.
export function esmLoaderFactory(exports, require, module) {
  const loader = {
    import(specifier, parentURL) {
      return Promise.resolve().then(() => {
        const { createRequire } = require("module");
        const base = parentURL || require("url").pathToFileURL(process.cwd() + "/").href;
        const m = createRequire(base)(String(specifier));
        if (m && m.__esModule) return m;
        const ns = Object.create(null);
        if (m && (typeof m === "object" || typeof m === "function")) {
          for (const k of Object.keys(m)) ns[k] = m[k];
        }
        ns.default = m;
        return ns;
      });
    },
    register() {
      throw notImplemented(require, "module.register() for node:test module mocks");
    },
  };
  module.exports = { getOrInitializeCascadedLoader: () => loader };
}

// internal/util/inspector: there is no inspector, so no child is ever started with one.
export function utilInspectorFactory(exports, require, module) {
  module.exports = {
    getInspectPort: () => 9229,
    isUsingInspector: () => false,
    isInspectorMessage: () => false,
  };
}

// internal/process/pre_execution: `--require`/`--import` preloads for a child test
// process. The VM's node CLI has already run this process's preloads.
export function preExecutionFactory(exports, require, module) {
  module.exports = { loadPreloadModules() {} };
}

// internal/assert/utils: innerOk is assert.ok's body, which the test context's
// t.assert.ok calls as innerOk(fn, ...args) (Node 26's signature). Node builds the
// default message from the call's source text; ours leaves it to AssertionError,
// as our assert.ok does.
export function assertUtilsFactory(exports, require, module) {
  function innerOk(fn, ...args) {
    if (args[0]) return;
    let message;
    if (args.length === 0) message = "No value argument passed to `assert.ok()`";
    else if (args.length > 1 && args[1] != null) {
      if (args[1] instanceof Error) throw args[1];
      message = args.length > 2 ? require("util").format(...args.slice(1)) : args[1];
    }
    const { AssertionError } = require("assert");
    throw new AssertionError({ actual: args[0], expected: true, message, operator: "==", stackStartFn: fn });
  }
  module.exports = { innerOk };
}

// internal/modules/cjs/loader: mock.module() patches Module's loading statics.
export function cjsLoaderFactory(exports, require, module) {
  module.exports = { Module: require("module") };
}
