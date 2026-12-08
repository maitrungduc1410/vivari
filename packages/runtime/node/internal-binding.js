// internalBinding — the seam Node's lib/ uses to reach its C++ core.
//
// In real Node, `internalBinding('fs')` returns the native (C++) module. In
// Vivari (Path B), THIS is where we substitute our own implementations:
// JS shims, Wasm codecs, or calls down to the Rust VFS via the sync bridge. The
// JS layer above the binding line (Node's real lib/) stays unmodified.
//
// Bindings are added as each real lib/ module comes online: 'buffer' (codecs),
// with 'fs' (Rust VFS), 'zlib', etc. to follow.

import { createBufferBinding } from "./bindings/buffer.js";
import { createFsBinding } from "./bindings/fs.js";
import { createNetBindings } from "./bindings/net.js";
import { createBlockListBindings } from "./bindings/block-list.js";
import { createHttpParserBinding } from "./bindings/http_parser.js";
import { createZlibBinding, ZLIB_CONSTANTS } from "./bindings/zlib.js";
import { createCryptoBinding } from "./bindings/crypto.js";
import { createSqliteBinding } from "./bindings/sqlite.js";
import { parseEnv } from "./bindings/dotenv.js";
import { OS_SIGNALS, OS_ERRNO, OS_PRIORITY, OS_DLOPEN, UV_UDP_REUSEADDR, FS_CONSTANTS, CRYPTO_CONSTANTS } from "./bindings/constants.js";
import { captureCallSites } from "../error-stack.js";

// Where the runtime's own modules are served from. Upstream's check skips `node:`
// frames to find the first caller that is not Node itself; here the equivalent
// is any frame that is not guest code. Guest modules always carry a `file://`
// sourceURL for their VFS path (runtime/module.js sourceUrlFor), so a frame with
// another scheme (the studio's http(s) bundle) or under this directory (the
// headless twin, which loads the runtime from the host disk) is ours.
const RUNTIME_ROOT = new URL("../", import.meta.url).href;
const NODE_MODULES = /[\\/]node_modules[\\/]/;

// Backs isInsideNodeModules(): DEP0040 (punycode) and DEP0005 (Buffer()) are only
// for code the user wrote, so they ask whether the first non-Node frame lives in
// node_modules. Our loader puts more frames between the guest and the builtin
// than Node's does, so the caller's frame limit is not applied: Node's limits
// (3 for Buffer(), 10 by default) are sized to reach the first user frame, and the
// first guest frame decides here exactly as the C++ loop breaks on it.
function isGuestCallerInNodeModules() {
  for (const site of captureCallSites(200, isGuestCallerInNodeModules)) {
    const name = String(site.getScriptNameOrSourceURL?.() || site.getFileName?.() || "");
    if (!name || name.startsWith("node:") || !name.startsWith("file://") || name.startsWith(RUNTIME_ROOT)) continue;
    return NODE_MODULES.test(name);
  }
  return false;
}

// Node's v8::PropertyFilter values used by getOwnNonIndexProperties.
const ALL_PROPERTIES = 0;
const ONLY_ENUMERABLE = 2;

function getOwnNonIndexProperties(obj, filter) {
  const isIndex = (k) => /^(?:0|[1-9]\d*)$/.test(k) && Number(k) <= 0xffffffff;
  const keep = (d) => (filter === ONLY_ENUMERABLE ? d.enumerable : true);
  const out = [];
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (isIndex(k)) continue;
    if (keep(Object.getOwnPropertyDescriptor(obj, k))) out.push(k);
  }
  for (const s of Object.getOwnPropertySymbols(obj)) {
    if (keep(Object.getOwnPropertyDescriptor(obj, s))) out.push(s);
  }
  return out;
}

export function createInternalBinding({ syscalls, process, netLiveness, netServers, codec, cryptoCodec, hostAsyncHooks, pipeBridge, queueClose, sqliteHost, localhostSubdomains } = {}) {
  // net (Phase 2 #7/#8): tcp_wrap/stream_wrap/uv/pipe_wrap/cares_wrap for the
  // in-process loopback beneath Node's real lib/net.js. Needs process.nextTick.
  // `syscalls` lets listen() register the port with the kernel (external routing,
  // stage 2); `netServers` counts kernel-registered listeners for `doNet`;
  // `pipeBridge` carries cross-process UNIX-socket AND TCP traffic through the
  // kernel (Nitro's :3000 proxying to its SSR worker's port in another process).
  const net = createNetBindings({ process, liveness: netLiveness, syscalls, netServers, pipeBridge, queueClose, localhostSubdomains });
  // http_parser (Phase 2 #8): real llhttp-in-Wasm with a pure-JS fallback. When
  // the Wasm backend is live, advertise it via process.versions.llhttp (as real
  // Node does), which also lets guest code / spikes confirm the backend.
  const httpParserBinding = createHttpParserBinding();
  if (
    httpParserBinding.backend === "wasm" &&
    httpParserBinding.llhttpVersion &&
    process &&
    process.versions &&
    process.versions.llhttp == null
  ) {
    process.versions.llhttp = String(httpParserBinding.llhttpVersion);
  }
  const REALM_SYMBOLS = {
    owner_symbol: Symbol("owner_symbol"),
    async_id_symbol: Symbol("async_id_symbol"),
    trigger_async_id_symbol: Symbol("trigger_async_id_symbol"),
  };

  // Stores named by an async context frame (see async_context_frame below).
  const frameStores = new Set();
  class FrameSnapshot extends Map {
    disable(store) {
      this.delete(store);
    }
  }
  const bindings = {
    buffer: createBufferBinding(),
    // 'fs' needs the sync-bridge syscalls (to reach the Rust VFS) and process
    // (to defer async callbacks onto nextTick).
    fs: syscalls ? createFsBinding({ sys: syscalls, process }) : undefined,
    tcp_wrap: net.tcp_wrap,
    stream_wrap: net.stream_wrap,
    uv: net.uv,
    pipe_wrap: net.pipe_wrap,
    cares_wrap: net.cares_wrap,
    // net.BlockList / net.SocketAddress. C++ in Node, so the vendored
    // internal/blocklist.js and internal/socketaddress.js are the real bodies and
    // only this half is ours.
    block_list: createBlockListBindings(),
    // http_parser (Phase 2 #8): real llhttp (Wasm) beneath lib/http, JS fallback.
    http_parser: httpParserBinding,
    // zlib (Phase 2 #11): Node's real lib/zlib.js over the Rust/Wasm codec.
    // crc32/constants work without the codec; the stream handle needs `codec`.
    zlib: createZlibBinding({ makeZStream: codec || null, process }),
    // crypto (Phase 2 #12): our lib/crypto.js over the Rust/Wasm crypto codec.
    // digest md5/sha1/sha256 fall back to pure-JS when the codec is absent.
    crypto: createCryptoBinding({ codec: cryptoCodec || null }),
    // async_hooks_host: when this runtime runs on a real Node worker (headless /
    // Node twin), the host exposes genuine async-context tracking (PromiseHook).
    // internal/async_hooks delegates AsyncLocalStorage to it so context survives
    // across awaits — required by Next.js App Router (RSC workStore). Null in the
    // browser realm, where the sync-scope polyfill is used instead.
    async_hooks_host: hostAsyncHooks || null,
    // diagnostics_channel's two native halves. `errors` reports a subscriber's
    // throw as uncaught: every call site is already inside a nextTick, so a throw
    // here reaches the loop's uncaught path exactly as Node's native call does.
    errors: {
      triggerUncaughtException: (err) => {
        throw err;
      },
      // node:test sets process.exitCode from these (src/node_exit_code.h).
      exitCodes: { kNoFailure: 0, kGenericUserError: 1 },
    },
    // Node keeps per-channel subscriber counts in a buffer C++ reads, so native
    // code can skip publishing to a channel nobody listens on. There is no native
    // publisher here, so no channel is ever linked and the counts are only ever
    // written by lib/diagnostics_channel.js itself.
    diagnostics_channel: {
      subscribers: [],
      linkNativeChannel: () => {},
      notifyChannelActive: () => {},
      notifyChannelInactive: () => {},
    },
    // trace_events: inert — internal/http records HTTP trace spans through it.
    trace_events: {
      getCategoryEnabledBuffer: () => new Uint8Array(1),
      isTraceCategoryEnabled: () => false,
      trace: () => {},
      usePerfetto: false,
    },
    // Node 26's internal/async_context_frame keeps a frame (a Map of
    // AsyncLocalStorage -> value) in V8's continuation-preserved embedder data,
    // and AsyncLocalStorage reads it. Our AsyncLocalStorage is the runtime's own
    // (internal/async_hooks), which keeps its value itself, so the frame is
    // bridged onto it instead: reading the frame snapshots every store a frame
    // has named, and installing one enterWith()s each of them. node:test is the
    // caller that needs this: Test#runInAsyncScope installs a frame naming the
    // test as testStorage's value, which is how an it() inside a describe()
    // finds its parent.
    async_context_frame: {
      getContinuationPreservedEmbedderData() {
        let frame;
        for (const store of frameStores) {
          const value = store.getStore();
          if (value === undefined) continue;
          frame ??= new FrameSnapshot();
          frame.set(store, value);
        }
        return frame;
      },
      setContinuationPreservedEmbedderData(frame) {
        if (frame) for (const store of frame.keys()) frameStores.add(store);
        for (const store of frameStores) store.enterWith(frame ? frame.get(store) : undefined);
      },
    },
    // The libuv loop clock, in ms. internal/util/throttle (util.throttle) is the
    // only reader; it compares values against each other, never against Date.
    timers: {
      getLibuvNow: () => Math.floor(globalThis.performance ? globalThis.performance.now() : Date.now()),
    },
    util: {
      constants: { ALL_PROPERTIES, ONLY_ENUMERABLE },
      // Upstream flags the promise so it never counts as an unhandled rejection;
      // attaching a no-op rejection handler has the same observable effect.
      markPromiseAsHandled: (promise) => {
        if (promise && typeof promise.then === "function") promise.then(undefined, () => {});
      },
      getOwnNonIndexProperties,
      isInsideNodeModules: () => isGuestCallerInNodeModules(),
      // Backs util.parseEnv, and therefore every .env loader that asks Node for it.
      // lib/util.js validates the argument and calls straight through; the parser is a
      // port of Node's own Dotenv::ParseContent (bindings/dotenv.js), not a dotenv-format
      // interpretation, because consumers compare us to Node.
      parseEnv,
      // Backs util.getCallSites(). Upstream this reads V8's stack directly; the
      // same information is reachable from here through the structured-stack API
      // that Error.prepareStackTrace exposes, which is the same V8 CallSite the
      // native version formats. Callers are loggers and error reporters wanting
      // the frame that called THEM, so the answer has to be the caller's frame,
      // not ours: the capture starts above getCallSites itself.
      //
      // The Error.prepareStackTrace dance that used to be written out here is now
      // captureCallSites (runtime/error-stack.js), because on SpiderMonkey it
      // silently returned nonsense: `target.stack` came back a STRING, `.slice`
      // gave characters, and `s.getFunctionName()` threw inside a function whose
      // whole job is to survive being called from an error reporter. The helper
      // validates the shape it got and parses the engine's own stack text when
      // there is no real CallSite to be had.
      //
      // scriptId is V8-internal and not reachable from JS; it is reported as the
      // empty string rather than a fabricated number, because a caller keying a
      // cache on it would be keying on a lie.
      getCallSites: (frameCount) =>
        captureCallSites(frameCount, bindings.util.getCallSites).map((s) => ({
          functionName: s.getFunctionName() || "",
          scriptId: "",
          scriptName: s.getScriptNameOrSourceURL() || s.getFileName() || "",
          lineNumber: s.getLineNumber() || 0,
          columnNumber: s.getColumnNumber() || 0,
          column: s.getColumnNumber() || 0,
        })),
      // node:test records where each test() was called. Node answers
      // [line, column, scriptName] for the caller of the function that called this,
      // or undefined when there is no such frame.
      getCallerLocation() {
        const sites = captureCallSites(2, bindings.util.getCallerLocation);
        const site = sites[1];
        if (!site) return undefined;
        const name = site.getScriptNameOrSourceURL() || site.getFileName();
        if (!name) return undefined;
        return [site.getLineNumber(), site.getColumnNumber(), name];
      },
      privateSymbols: {
        untransferable_object_private_symbol: Symbol("untransferable_object"),
      },
    },
    // node:test's TAP reporter prints a Date through types.isDate.
    types: {
      isDate(value) {
        try {
          Date.prototype.getTime.call(value);
          return true;
        } catch {
          return false;
        }
      },
    },
    // hasIntl=false keeps Buffer.transcode / ICU paths dormant (no icu binding).
    config: { hasIntl: false },
    // Minted per realm and read by internal/async_hooks, which used to mint them
    // itself. The identity has to be shared: lib/zlib.js and bindings/net.js both
    // find a handle's owner through the same symbol, and the vendored
    // internal/blocklist.js reaches for it through this binding.
    symbols: REALM_SYMBOLS,
    constants: {
      os: { signals: OS_SIGNALS, errno: OS_ERRNO, priority: OS_PRIORITY, dlopen: OS_DLOPEN, UV_UDP_REUSEADDR },
      fs: FS_CONSTANTS,
      crypto: CRYPTO_CONSTANTS,
      zlib: ZLIB_CONSTANTS,
    },
  };
  // sqlite: node:sqlite over the wasm SQLite bun:sqlite also uses. A getter, so a
  // process that never requires node:sqlite never builds it; the engine itself loads
  // later still, on the first database opened. `sqliteHost` is a factory for the same
  // reason (index.js builds the host after this binding table exists).
  let sqliteBinding = null;
  Object.defineProperty(bindings, "sqlite", {
    enumerable: true,
    get() {
      if (!sqliteBinding) {
        if (typeof sqliteHost !== "function") {
          throw new Error("Vivari: internalBinding('sqlite') needs a SQLite host, and this runtime was built without one");
        }
        sqliteBinding = createSqliteBinding(sqliteHost);
      }
      return sqliteBinding;
    },
  });

  return function internalBinding(name) {
    if (Object.prototype.hasOwnProperty.call(bindings, name)) return bindings[name];
    throw new Error(`Vivari: internalBinding('${name}') is not implemented yet`);
  };
}
