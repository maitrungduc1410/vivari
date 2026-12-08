// internal/util — minimal, compatible subset (grows per adopted module).
//
// NOT vendored verbatim: Node's real internal/util.js is large and pulls
// internal/util/types, internalBinding('util'), the encodings table, etc. We
// provide only what the currently-vendored lib/ modules destructure.
//   path   → { isWindows, getLazy }
//   buffer → { customInspectSymbol, lazyDOMException, normalizeEncoding,
//              kIsEncodingSymbol, defineLazyProperties, encodingsMap, deprecate }
//
// Authored as a builtin factory so the loader treats it like any other module.

export default function (exports, require, module, process, internalBinding, primordials) {
  "use strict";

  const isWindows = process.platform === "win32";

  // Memoize a value on first access (used for lazy internal requires).
  function getLazy(initializer) {
    let value;
    let initialized = false;
    return () => {
      if (initialized === false) {
        value = initializer();
        initialized = true;
      }
      return value;
    };
  }

  const customInspectSymbol = Symbol.for("nodejs.util.inspect.custom");
  const kIsEncodingSymbol = Symbol("kIsEncoding");

  // Canonical encoding names. Buffer indexes this by name and hands the value to
  // internalBinding('buffer'); since we own both ends, the value is just the name.
  const encodingsMap = {
    __proto__: null,
    ascii: "ascii",
    utf8: "utf8",
    "utf-8": "utf8",
    utf16le: "utf16le",
    "utf-16le": "utf16le",
    ucs2: "utf16le",
    "ucs-2": "utf16le",
    base64: "base64",
    base64url: "base64url",
    latin1: "latin1",
    binary: "latin1",
    hex: "hex",
    buffer: "buffer",
  };

  function normalizeEncoding(enc) {
    if (enc == null || enc === "utf8" || enc === "utf-8") return "utf8";
    const low = ("" + enc).toLowerCase();
    const mapped = encodingsMap[low];
    if (mapped) return mapped === "buffer" ? undefined : mapped;
    return undefined;
  }

  // `id` is a module id whose named export `key` becomes the property, or (Node
  // 26) a map from each key to a module id whose WHOLE exports are the value —
  // lib/stream.js uses that form for Duplex/Transform/PassThrough/compose. Same
  // contract as node_util.cc's DefineLazyProperties.
  function defineLazyProperties(target, id, keys, enumerable = true) {
    for (const key of keys) {
      let cached;
      let loaded = false;
      Object.defineProperty(target, key, {
        configurable: true,
        enumerable,
        get() {
          if (!loaded) {
            cached = typeof id === "string" ? require(id)[key] : require(id[key]);
            loaded = true;
          }
          return cached;
        },
        set(value) {
          Object.defineProperty(target, key, {
            value,
            writable: true,
            enumerable,
            configurable: true,
          });
        },
      });
    }
  }

  function deprecate(fn, msg, code) {
    let warned = false;
    function deprecated(...args) {
      if (!warned) {
        warned = true;
        if (typeof process.emitWarning === "function") {
          try {
            process.emitWarning(msg, "DeprecationWarning", code);
          } catch {
            /* ignore */
          }
        }
      }
      return Reflect.apply(fn, this, args);
    }
    return deprecated;
  }

  function lazyDOMException(message, name) {
    if (typeof DOMException === "function") return new DOMException(message, name);
    const err = new Error(message);
    err.name = name;
    return err;
  }

  const isMacOS = process.platform === "darwin";

  // Frozen empty object used as a default option bag (Node's kEmptyObject).
  const kEmptyObject = Object.freeze({ __proto__: null });

  // Wrap so the underlying fn runs at most once; later calls return the first
  // result. Used by internal/fs/utils.getDirents to guard its callback.
  function once(callback) {
    let called = false;
    let value;
    return function (...args) {
      if (!called) {
        called = true;
        value = Reflect.apply(callback, this, args);
      }
      return value;
    };
  }

  // Define a data property, replacing any accessor already there (used by the
  // lazy atime/mtime/... getters on Stats to memoize the Date on first access).
  function setOwnProperty(obj, key, value) {
    Object.defineProperty(obj, key, {
      __proto__: null,
      configurable: true,
      enumerable: true,
      writable: true,
      value,
    });
    return value;
  }

  const customPromisifyArgs = Symbol("customPromisifyArgs");
  const kCustomPromisifiedSymbol = Symbol.for("nodejs.util.promisify.custom");

  // Faithful port of util.promisify: honours a pre-attached custom impl
  // (fn[promisify.custom]) and multi-value callbacks named via customPromisifyArgs.
  function promisify(original) {
    if (typeof original !== "function") {
      throw new TypeError('The "original" argument must be of type function');
    }
    if (original[kCustomPromisifiedSymbol]) {
      const fn = original[kCustomPromisifiedSymbol];
      if (typeof fn !== "function") {
        throw new TypeError("The [util.promisify.custom] property must be of type function");
      }
      return fn;
    }
    const argumentNames = original[customPromisifyArgs];
    function fn(...args) {
      return new Promise((resolve, reject) => {
        Reflect.apply(original, this, [
          ...args,
          (err, ...values) => {
            if (err) return reject(err);
            if (argumentNames !== undefined && values.length > 1) {
              const obj = {};
              for (let i = 0; i < argumentNames.length; i++) obj[argumentNames[i]] = values[i];
              resolve(obj);
            } else {
              resolve(values[0]);
            }
          },
        ]);
      });
    }
    Object.setPrototypeOf(fn, Object.getPrototypeOf(original));
    Object.defineProperty(fn, kCustomPromisifiedSymbol, {
      value: fn,
      enumerable: false,
      writable: false,
      configurable: true,
    });
    return Object.defineProperties(fn, Object.getOwnPropertyDescriptors(original));
  }
  promisify.custom = kCustomPromisifiedSymbol;

  // Remove one element in place, shifting the tail down (Node's spliceOne).
  function spliceOne(list, index) {
    for (; index + 1 < list.length; index++) list[index] = list[index + 1];
    list.pop();
  }

  // We don't carry libuv's system-error table; expose Node's shape with inert
  // values (these are only reached by util.getSystemError* helpers).
  const getSystemErrorMap = () => new Map();
  const getSystemErrorName = (err) => `Unknown system error ${err}`;
  const getSystemErrorMessage = (err) => `Unknown system error ${err}`;
  const convertProcessSignalToExitCode = () => 128;

  const SideEffectFreeRegExpPrototypeExec = (regexp, string) =>
    RegExp.prototype.exec.call(regexp, string);

  // net.js uses this only for fd-backed sockets (net.Socket({ fd })). Our TCP
  // path never calls it; return the TCP type as a safe default if it ever does.
  const guessHandleType = () => "TCP";

  // Node sets a stable, non-enumerable name on dynamically-created functions.
  const assignFunctionName = (name, fn) => {
    Object.defineProperty(fn, "name", { value: name, configurable: true });
    return fn;
  };

  // Node warns when a zlib/etc. class is called without `new`, then constructs it
  // anyway. We keep the construct-anyway behaviour (deprecation notice omitted).
  const deprecateInstantiation = (ctor, _code, ...args) => new ctor(...args);

  // Real Node's `sleep` is internalBinding('util').sleep — a blocking sleep. We
  // have no such binding, so busy-wait: the only caller is internal/fs/rimraf's
  // SYNC retry loop, which runs only after an EBUSY/EPERM-class failure and only
  // when the caller opted into retries (fs.rmSync defaults to maxRetries: 0).
  const sleep = (msec) => {
    const end = Date.now() + msec;
    while (Date.now() < end);
  };

  // Once per feature, as upstream (Node 26's zlib zip API calls it).
  const experimentalWarnings = new Set();
  function emitExperimentalWarning(feature, messagePrefix, code, ctor) {
    if (experimentalWarnings.has(feature)) return;
    experimentalWarnings.add(feature);
    let msg = `${feature} is an experimental feature and might change at any time`;
    if (messagePrefix) msg = messagePrefix + msg;
    process.emitWarning(msg, "ExperimentalWarning", code, ctor);
  }

  // Upstream's WeakReference: a WeakRef that holds its target strongly while
  // incRef'd. diagnostics_channel keeps channels in a map of these so a channel
  // with subscribers cannot be collected.
  class WeakReference {
    #weak = null;
    // eslint-disable-next-line no-unused-private-class-members
    #strong = null;
    #refCount = 0;
    constructor(object) {
      this.#weak = new WeakRef(object);
    }
    incRef() {
      this.#refCount++;
      if (this.#refCount === 1) {
        const derefed = this.#weak.deref();
        if (derefed !== undefined) this.#strong = derefed;
      }
      return this.#refCount;
    }
    decRef() {
      this.#refCount--;
      if (this.#refCount === 0) this.#strong = null;
      return this.#refCount;
    }
    get() {
      return this.#weak.deref();
    }
  }

  // Node 26: returns a checker that warns once when `key` is set in an options bag.
  function deprecateProperty(key, msg, code) {
    let warned = false;
    return function (options) {
      if (!warned && options != null && key in options) {
        warned = true;
        process.emitWarning(msg, "DeprecationWarning", code);
      }
    };
  }

  function isError(e) {
    return (
      e instanceof Error ||
      (e !== null && typeof e === "object" && Object.prototype.toString.call(e) === "[object Error]")
    );
  }

  // V8 CallSite objects, laid out as upstream's: [vm context, getStructuredStack,
  // caller, caller's caller]. Upstream's first frame is a vm.runInContext script,
  // which has no equivalent here, so a null stands in for it.
  function getStructuredStack() {
    const saved = Error.prepareStackTrace;
    const savedLimit = Error.stackTraceLimit;
    try {
      Error.prepareStackTrace = (_e, trace) => trace;
      Error.stackTraceLimit = Infinity;
      const holder = {};
      Error.captureStackTrace(holder);
      const stack = holder.stack;
      return Array.isArray(stack) ? [null, ...stack] : [];
    } finally {
      Error.prepareStackTrace = saved;
      Error.stackTraceLimit = savedLimit;
    }
  }

  // There is no inspector here, so coverage takes upstream's no-inspector branch.
  function setupCoverageHooks() {
    process.emitWarning("The inspector is disabled, coverage could not be collected", "Warning");
    return "";
  }

  module.exports = {
    deprecateProperty,
    isError,
    getStructuredStack,
    setupCoverageHooks,
    WeakReference,
    emitExperimentalWarning,
    isWindows,
    isMacOS,
    getLazy,
    guessHandleType,
    assignFunctionName,
    deprecateInstantiation,
    sleep,
    customInspectSymbol,
    kIsEncodingSymbol,
    kEmptyObject,
    encodingsMap,
    normalizeEncoding,
    defineLazyProperties,
    deprecate,
    lazyDOMException,
    once,
    setOwnProperty,
    customPromisifyArgs,
    promisify,
    spliceOne,
    getSystemErrorMap,
    getSystemErrorName,
    getSystemErrorMessage,
    convertProcessSignalToExitCode,
    SideEffectFreeRegExpPrototypeExec,
  };
}
