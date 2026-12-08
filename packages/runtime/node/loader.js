// The Node builtin loader — the heart of Path B.
//
// Node ships its standard library as JavaScript (lib/) that runs on top of a
// C++ core reached through `internalBinding`. We keep that JS layer UNMODIFIED
// and re-implement the layer beneath it. Each vendored module is a factory
//   function (exports, require, module, process, internalBinding, primordials)
// exactly like Node's own BuiltinLoader wraps its sources. This loader links
// them: it resolves `require('path')` / `require('internal/...')` against the
// vendored set, injects our `primordials` + `internalBinding` + the process,
// caches instances, and tolerates require cycles (returns the partial exports).
//
// Adding a real Node module later = drop the vendored file in and register it.

import { primordials } from "./primordials.js";
import { createInternalBinding } from "./internal-binding.js";

import pathFactory from "./lib/path.js";
import bufferFactory from "./lib/buffer.js";
import fsFactory from "./lib/fs.js";
import eventsFactory from "./lib/events.js";
import fixedQueueFactory from "./internal/fixed_queue.js";
import eventsSymbolsFactory from "./internal/events/symbols.js";
import utilPublicFactory from "./lib/util.js";
import constantsFactory from "./internal/constants.js";
import validatorsFactory from "./internal/validators.js";
import errorsFactory from "./internal/errors.js";
import utilFactory from "./internal/util.js";
import utilTypesFactory from "./internal/util/types.js";
import utilInspectFactory from "./internal/util/inspect.js";
import utilDebuglogFactory from "./internal/util/debuglog.js";
import utilColorsFactory from "./internal/util/colors.js";
import internalTtyFactory from "./internal/tty.js";
import utilComparisonsFactory from "./internal/util/comparisons.js";
import utilDiffFactory from "./internal/util/diff.js";
import myersDiffFactory from "./internal/assert/myers_diff.js";
import mimeFactory from "./internal/mime.js";
import traceSigintFactory from "./internal/util/trace_sigint.js";
import parseArgsFactory from "./internal/util/parse_args/parse_args.js";
import parseArgsUtilsFactory from "./internal/util/parse_args/utils.js";
import internalBufferFactory from "./internal/buffer.js";
import startupSnapshotFactory from "./internal/v8/startup_snapshot.js";
import optionsFactory from "./internal/options.js";
import fsUtilsFactory from "./internal/fs/utils.js";
import fsRimrafFactory from "./internal/fs/rimraf.js";
import fsCpFactory from "./internal/fs/cp/cp.js";
import fsCpSyncFactory from "./internal/fs/cp/cp-sync.js";
import fsReadContextFactory from "./internal/fs/read/context.js";
import fsWatchersFactory from "./internal/fs/watchers.js";
import fsRecursiveWatchFactory from "./internal/fs/recursive_watch.js";
import fsGlobFactory from "./internal/fs/glob.js";
import minimatchFactory from "./internal/deps/minimatch/index.js";
import fsStreamsFactory from "./internal/fs/streams.js";
import urlFactory from "./internal/url.js";
import blobFactory from "./internal/blob.js";
import blocklistFactory from "./internal/blocklist.js";
import socketaddressFactory from "./internal/socketaddress.js";
import jsTransferableFactory from "./internal/worker/js_transferable.js";
import fileFactory from "./internal/file.js";
import permissionFactory from "./internal/process/permission.js";
import assertFactory from "./internal/assert.js";
import assertPublicFactory from "./lib/assert.js";
import abortListenerFactory from "./internal/events/abort_listener.js";
import eventTargetFactory from "./internal/event_target.js";
import taskQueuesFactory from "./internal/process/task_queues.js";
import streamsUtilsFactory from "./internal/streams/utils.js";
import abortControllerFactory from "./internal/abort_controller.js";
import encodingFactory from "./internal/encoding.js";

// stream (Phase 2 #6): Node's real lib/stream.js + internal/streams/* verbatim.
import streamFactory from "./lib/stream.js";
import streamConsumersFactory from "./lib/stream/consumers.js";
import streamPromisesFactory from "./lib/stream/promises.js";
import streamsLegacyFactory from "./internal/streams/legacy.js";
import streamsDestroyFactory from "./internal/streams/destroy.js";
import streamsStateFactory from "./internal/streams/state.js";
import streamsFromFactory from "./internal/streams/from.js";
import streamsEndOfStreamFactory from "./internal/streams/end-of-stream.js";
import streamsAddAbortSignalFactory from "./internal/streams/add-abort-signal.js";
import streamsReadableFactory from "./internal/streams/readable.js";
import streamsWritableFactory from "./internal/streams/writable.js";
import streamsDuplexFactory from "./internal/streams/duplex.js";
import streamsDuplexifyFactory from "./internal/streams/duplexify.js";
import streamsTransformFactory from "./internal/streams/transform.js";
import streamsPassthroughFactory from "./internal/streams/passthrough.js";
import streamsPipelineFactory from "./internal/streams/pipeline.js";
import streamsComposeFactory from "./internal/streams/compose.js";
import streamsOperatorsFactory from "./internal/streams/operators.js";
import streamsDuplexpairFactory from "./internal/streams/duplexpair.js";
import webstreamsAdaptersFactory from "./internal/webstreams/adapters.js";
import readlineUtilsFactory from "./internal/readline/utils.js";
import readlineEmitKeypressEventsFactory from "./internal/readline/emitKeypressEvents.js";
import stringDecoderFactory from "./lib/string_decoder.js";
import asyncHooksFactory from "./lib/async_hooks.js";

// net (Phase 2 #7): Node's real lib/net.js + internal/{net,stream_base_commons}
// over the tcp_wrap/stream_wrap loopback binding, plus small support shims.
import netFactory from "./lib/net.js";
import internalNetFactory from "./internal/net.js";
import streamBaseCommonsFactory from "./internal/stream_base_commons.js";
import internalAsyncHooksFactory from "./internal/async_hooks.js";
import alsRunScopeFactory from "./internal/async_local_storage/run_scope.js";
import internalTimersFactory from "./internal/timers.js";
import perfObserveFactory from "./internal/perf/observe.js";
import timersFactory from "./lib/timers.js";
import diagnosticsChannelFactory from "./lib/diagnostics_channel.js";
import clusterFactory from "./lib/cluster.js";
import ttyFactory from "./lib/tty.js";
import cryptoFactory from "./lib/crypto.js";
import zlibFactory from "./lib/zlib.js";
import urlPublicFactory from "./lib/url.js";
import querystringFactory from "./lib/querystring.js";
import internalQuerystringFactory from "./internal/querystring.js";

// http (Phase 2 #8): Node's real lib/http.js + _http_* on stream + net + the
// pure-JS internalBinding('http_parser'), plus small support shims/stubs.
import httpFactory from "./lib/http.js";
import httpCommonFactory from "./lib/_http_common.js";
import httpIncomingFactory from "./lib/_http_incoming.js";
import httpOutgoingFactory from "./lib/_http_outgoing.js";
import httpServerFactory from "./lib/_http_server.js";
import httpClientFactory from "./lib/_http_client.js";
import httpAgentFactory from "./lib/_http_agent.js";
import internalHttpFactory from "./internal/http.js";
import freelistFactory from "./internal/freelist.js";
// Node 26 moved the http implementation from lib/_http_*.js into internal/http/*;
// the public _http_* ids are one-line re-exports of these.
import internalHttpAgentFactory from "./internal/http/agent.js";
import internalHttpClientFactory from "./internal/http/client.js";
import internalHttpCommonFactory from "./internal/http/common.js";
import internalHttpIncomingFactory from "./internal/http/incoming.js";
import internalHttpOutgoingFactory from "./internal/http/outgoing.js";
import internalHttpServerFactory from "./internal/http/server.js";
import asyncContextFrameFactory from "./internal/async_context_frame.js";
import traceEventsFactory from "./internal/trace_events.js";
import utilDebounceFactory from "./internal/util/debounce.js";
import utilThrottleFactory from "./internal/util/throttle.js";
// internal/zip backs zlib's zip-archive API (Node 26). zlib.js requires the
// index at load time, so all of it is registered; it is pure JS over
// internalBinding('zlib') / ('buffer').
import zipFactory from "./internal/zip.js";
import zipArchiveFactory from "./internal/zip/archive.js";
import zipBinaryFactory from "./internal/zip/binary.js";
import zipBufferFactory from "./internal/zip/buffer.js";
import zipCompressionFactory from "./internal/zip/compression.js";
import zipConstantsFactory from "./internal/zip/constants.js";
import zipContentSizeFactory from "./internal/zip/content-size.js";
import zipDosFactory from "./internal/zip/dos.js";
import zipEntryFactory from "./internal/zip/entry.js";
import zipExtraFieldsFactory from "./internal/zip/extra-fields.js";
import zipFileFactory from "./internal/zip/file.js";
import zipFsUtilFactory from "./internal/zip/fs-util.js";
import zipHeaderBuildersFactory from "./internal/zip/header-builders.js";
import zipHeadersFactory from "./internal/zip/headers.js";
import httpsFactory from "./lib/https.js";
import fetchTransportFactory from "./internal/fetch-transport.js";
import httpEgressFactory from "./internal/http-egress.js";
import fetchLoopbackFactory from "./internal/fetch-loopback.js";
import tlsHttpEgressFactory from "./internal/tls-http-egress.js";
import tlsFactory from "./lib/tls.js";
import undiciFactory from "./internal/deps/undici/undici.js";

// `http` = the vendored module + the outbound-egress seam. lib/http.js is Node
// verbatim ("do not edit the body") and its client path ends at
// net.createConnection, which our loopback-only net cannot use to reach an
// outside host. So once the vendored factory has built the module,
// internal/http-egress.js wraps request/get IN PLACE: a destination the virtual
// network itself would refuse goes over the same fetch-backed transport https
// uses, everything else calls the untouched vendored function. createServer and
// every loopback client are unaffected — they never enter the wrapper.
const httpWithEgressFactory = (exports, require, module, process, internalBinding, primordials) => {
  httpFactory(exports, require, module, process, internalBinding, primordials);
  require("internal/http-egress").install(module.exports);
};

// Compatibility fill-ins (consolidation): commonly-required builtins that used to
// throw. dns is loopback-aware (unblocks vendored net.js hostname connect);
// punycode is vendored verbatim; the rest are small, faithful implementations.
import dnsFactory from "./lib/dns.js";
import punycodeFactory from "./lib/punycode.js";
import timersPromisesFactory from "./lib/timers/promises.js";
import consoleFactory from "./lib/console.js";
import constantsFactory2 from "./lib/constants.js";
import readlineFactory from "./lib/readline.js";
import fsPromisesFactory from "./lib/fs/promises.js";
import perfHooksFactory from "./lib/perf_hooks.js";
import v8Factory from "./lib/v8.js";
import sqliteFactory from "./lib/sqlite.js";
import vmFactory from "./lib/vm.js";
import fastUtf8StreamFactory from "./internal/streams/fast-utf8-stream.js";
import fsDirFactory from "./internal/fs/dir.js";
import http2Factory from "./lib/http2.js";
// Bridge so the vendored fs.js `fs.promises` getter (require('internal/fs/promises')
// .exports) resolves to the same pragmatic promises API as require('fs/promises').
const internalFsPromisesFactory = (exports, require, module) => {
  module.exports = { exports: require("fs/promises") };
};

// `inspector` / `inspector/promises` — inert stub (no V8 inspector in-sandbox).
const inspectorFactory = (exports, require, module, process) => {
  const EventEmitter = require("events");
  class Session extends EventEmitter {
    connect() {}
    connectToMainThread() {}
    disconnect() {}
    post(method, params, callback) {
      const cb = typeof params === "function" ? params : callback;
      if (typeof cb === "function") {
        const err = new Error("The inspector is not available");
        err.code = "ERR_INSPECTOR_NOT_AVAILABLE";
        process.nextTick(() => cb(err));
      }
    }
  }
  module.exports = {
    Session,
    Network: { requestWillBeSent() {}, responseReceived() {}, loadingFinished() {}, loadingFailed() {}, dataReceived() {} },
    console: globalThis.console,
    open() {},
    close() {},
    url() {
      return undefined;
    },
    waitForDebugger() {},
  };
};

// WASI preview1 runtime (Phase 2 #16 stage 1): run wasm32-wasi commands over
// our VFS via require('wasi').
import wasiFactory from "./lib/wasi.js";
// worker_threads shim (Phase 2 #16 stage 2a): lets napi-rs wasm wrappers load.
import workerThreadsFactory from "./lib/worker_threads.js";

// Vendored third-party (not a Node core module): real node-semver, used by the
// npm program (Phase 2 #10 stage 2). Lazy — only instantiated when required.
import semverFactory from "./vendor/semver.js";
// Vendored @napi-rs/wasm-runtime (Phase 2 #16 stage 2a): the emnapi host that
// runs N-API addons compiled to wasm32-wasi. Lazy — only when an addon needs it.
import napiWasmRuntimeFactory from "./vendor/napi-wasm-runtime.js";

// node:test, vendored verbatim, and the internals it reaches that the VM keeps in
// another shape (internal/test_runner_deps.js says which and why).
import testFactory from "./lib/test.js";
import testReportersFactory from "./lib/test/reporters.js";
import priorityQueueFactory from "./internal/priority_queue.js";
import trAssertFactory from "./internal/test_runner/assert.js";
import trCoverageFactory from "./internal/test_runner/coverage.js";
import trHarnessFactory from "./internal/test_runner/harness.js";
import trMockLoaderFactory from "./internal/test_runner/mock/loader.js";
import trMockFactory from "./internal/test_runner/mock/mock.js";
import trMockTimersFactory from "./internal/test_runner/mock/mock_timers.js";
import trReporterDotFactory from "./internal/test_runner/reporter/dot.js";
import trReporterJunitFactory from "./internal/test_runner/reporter/junit.js";
import trReporterLcovFactory from "./internal/test_runner/reporter/lcov.js";
import trReporterRerunFactory from "./internal/test_runner/reporter/rerun.js";
import trReporterSpecFactory from "./internal/test_runner/reporter/spec.js";
import trReporterTapFactory from "./internal/test_runner/reporter/tap.js";
import trReporterUtilsFactory from "./internal/test_runner/reporter/utils.js";
import trReporterV8SerializerFactory from "./internal/test_runner/reporter/v8-serializer.js";
import trRunnerFactory from "./internal/test_runner/runner.js";
import trSnapshotFactory from "./internal/test_runner/snapshot.js";
import trTagFilterFactory from "./internal/test_runner/tag_filter.js";
import trTestFactory from "./internal/test_runner/test.js";
import trTestsStreamFactory from "./internal/test_runner/tests_stream.js";
import trUtilsFactory from "./internal/test_runner/utils.js";
import {
  readlineInterfaceFactory,
  errorSerdesFactory,
  filesWatcherFactory,
  consoleGlobalFactory,
  esmLoaderFactory,
  utilInspectorFactory,
  preExecutionFactory,
  assertUtilsFactory,
  cjsLoaderFactory,
} from "./internal/test_runner_deps.js";

// name -> factory. Public builtins (e.g. "path") and internals ("internal/...")
// live in the same table, just like Node's builtin id space.
const FACTORIES = {
  path: pathFactory,
  buffer: bufferFactory,
  fs: fsFactory,
  events: eventsFactory,
  util: utilPublicFactory,
  "util/types": utilTypesFactory,
  "internal/constants": constantsFactory,
  "internal/validators": validatorsFactory,
  "internal/errors": errorsFactory,
  "internal/util": utilFactory,
  "internal/util/types": utilTypesFactory,
  "internal/util/inspect": utilInspectFactory,
  "internal/util/debuglog": utilDebuglogFactory,
  "internal/util/colors": utilColorsFactory,
  "internal/tty": internalTtyFactory,
  "internal/util/comparisons": utilComparisonsFactory,
  // lib/util.js exposes these through defineLazyProperties, so merely READING
  // util.MIMEType / util.diff (or spreading `util`) used to throw.
  "internal/util/diff": utilDiffFactory,
  "internal/assert/myers_diff": myersDiffFactory,
  "internal/mime": mimeFactory,
  "internal/util/trace_sigint": traceSigintFactory,
  "internal/util/parse_args/parse_args": parseArgsFactory,
  "internal/util/parse_args/utils": parseArgsUtilsFactory,
  "internal/buffer": internalBufferFactory,
  "internal/v8/startup_snapshot": startupSnapshotFactory,
  "internal/options": optionsFactory,
  "internal/fs/utils": fsUtilsFactory,
  "internal/fs/rimraf": fsRimrafFactory,
  // lib/fs.js's lazyLoadCp() requires BOTH, on the async path too, so fs.cp
  // needs cp-sync registered even though cpSyncFn itself is not implemented.
  "internal/fs/cp/cp": fsCpFactory,
  "internal/fs/cp/cp-sync": fsCpSyncFactory,
  "internal/fs/read/context": fsReadContextFactory,
  "internal/fs/watchers": fsWatchersFactory,
  // On linux lib/fs.js routes EVERY `fs.watch(p, { recursive: true })` to this
  // JS watcher (its native branch is macOS/Windows only).
  "internal/fs/recursive_watch": fsRecursiveWatchFactory,
  // fs.glob / fs.globSync / path.matchesGlob. Node itself bundles minimatch for
  // this and reaches it through the same builtin id.
  "internal/fs/glob": fsGlobFactory,
  "internal/deps/minimatch/index": minimatchFactory,
  "internal/fs/streams": fsStreamsFactory,
  "internal/url": urlFactory,
  "internal/blob": blobFactory,
  // net.BlockList / net.SocketAddress. Registered so that ENUMERATING `net` stops
  // throwing on its lazy getters, which was the last instance of the trap AGENTS.md
  // documents for `fs`.
  "internal/blocklist": blocklistFactory,
  "internal/socketaddress": socketaddressFactory,
  "internal/worker/js_transferable": jsTransferableFactory,
  "internal/file": fileFactory,
  "internal/process/permission": permissionFactory,
  "internal/assert": assertFactory,
  assert: assertPublicFactory,
  // `assert/strict` is the strict-mode variant the public module exposes as `.strict`.
  "assert/strict": (exports, require, module) => {
    module.exports = require("assert").strict;
  },
  "internal/events/abort_listener": abortListenerFactory,
  // Both are lazily required by `events.on(emitter, name)` (the async-iterator
  // API) the first time it runs — never at import time, so a missing one only
  // surfaces when a consumer actually iterates events.
  "internal/fixed_queue": fixedQueueFactory,
  "internal/events/symbols": eventsSymbolsFactory,
  "internal/event_target": eventTargetFactory,
  "internal/process/task_queues": taskQueuesFactory,
  "internal/streams/utils": streamsUtilsFactory,
  "internal/abort_controller": abortControllerFactory,
  "internal/encoding": encodingFactory,
  stream: streamFactory,
  "stream/consumers": streamConsumersFactory,
  "stream/promises": streamPromisesFactory,
  // `stream/web` = the WHATWG streams, which the host realm provides as globals.
  // @edge-runtime/primitives (pulled by Next.js) does `require('stream/web')`.
  "stream/web": (exports, require, module) => {
    const g = globalThis;
    const pick = {};
    for (const name of [
      "ReadableStream", "ReadableStreamDefaultReader", "ReadableStreamBYOBReader",
      "ReadableStreamDefaultController", "ReadableByteStreamController", "ReadableStreamBYOBRequest",
      "WritableStream", "WritableStreamDefaultWriter", "WritableStreamDefaultController",
      "TransformStream", "TransformStreamDefaultController",
      "ByteLengthQueuingStrategy", "CountQueuingStrategy",
      "TextEncoderStream", "TextDecoderStream", "CompressionStream", "DecompressionStream",
    ]) {
      if (typeof g[name] !== "undefined") pick[name] = g[name];
    }
    module.exports = pick;
  },
  "internal/streams/legacy": streamsLegacyFactory,
  "internal/streams/destroy": streamsDestroyFactory,
  "internal/streams/state": streamsStateFactory,
  "internal/streams/from": streamsFromFactory,
  "internal/streams/end-of-stream": streamsEndOfStreamFactory,
  "internal/streams/add-abort-signal": streamsAddAbortSignalFactory,
  "internal/streams/readable": streamsReadableFactory,
  "internal/streams/writable": streamsWritableFactory,
  "internal/streams/duplex": streamsDuplexFactory,
  "internal/streams/duplexify": streamsDuplexifyFactory,
  "internal/streams/transform": streamsTransformFactory,
  "internal/streams/passthrough": streamsPassthroughFactory,
  "internal/streams/pipeline": streamsPipelineFactory,
  "internal/streams/compose": streamsComposeFactory,
  "internal/streams/operators": streamsOperatorsFactory,
  "internal/streams/duplexpair": streamsDuplexpairFactory,
  "internal/webstreams/adapters": webstreamsAdaptersFactory,
  "internal/readline/utils": readlineUtilsFactory,
  "internal/readline/emitKeypressEvents": readlineEmitKeypressEventsFactory,
  string_decoder: stringDecoderFactory,
  async_hooks: asyncHooksFactory,
  net: netFactory,
  "internal/net": internalNetFactory,
  "internal/stream_base_commons": streamBaseCommonsFactory,
  "internal/async_hooks": internalAsyncHooksFactory,
  "internal/async_local_storage/run_scope": alsRunScopeFactory,
  "internal/timers": internalTimersFactory,
  "internal/perf/observe": perfObserveFactory,
  timers: timersFactory,
  diagnostics_channel: diagnosticsChannelFactory,
  cluster: clusterFactory,
  tty: ttyFactory,
  crypto: cryptoFactory,
  zlib: zlibFactory,
  url: urlPublicFactory,
  querystring: querystringFactory,
  "internal/querystring": internalQuerystringFactory,
  http: httpWithEgressFactory,
  _http_common: httpCommonFactory,
  _http_incoming: httpIncomingFactory,
  _http_outgoing: httpOutgoingFactory,
  _http_server: httpServerFactory,
  _http_client: httpClientFactory,
  _http_agent: httpAgentFactory,
  "internal/http": internalHttpFactory,
  "internal/freelist": freelistFactory,
  "internal/http/agent": internalHttpAgentFactory,
  "internal/http/client": internalHttpClientFactory,
  "internal/http/common": internalHttpCommonFactory,
  "internal/http/incoming": internalHttpIncomingFactory,
  "internal/http/outgoing": internalHttpOutgoingFactory,
  "internal/http/server": internalHttpServerFactory,
  "internal/async_context_frame": asyncContextFrameFactory,
  "internal/trace_events": traceEventsFactory,
  "internal/util/debounce": utilDebounceFactory,
  "internal/util/throttle": utilThrottleFactory,
  "internal/zip": zipFactory,
  "internal/zip/archive": zipArchiveFactory,
  "internal/zip/binary": zipBinaryFactory,
  "internal/zip/buffer": zipBufferFactory,
  "internal/zip/compression": zipCompressionFactory,
  "internal/zip/constants": zipConstantsFactory,
  "internal/zip/content-size": zipContentSizeFactory,
  "internal/zip/dos": zipDosFactory,
  "internal/zip/entry": zipEntryFactory,
  "internal/zip/extra-fields": zipExtraFieldsFactory,
  "internal/zip/file": zipFileFactory,
  "internal/zip/fs-util": zipFsUtilFactory,
  "internal/zip/header-builders": zipHeaderBuildersFactory,
  "internal/zip/headers": zipHeadersFactory,
  https: httpsFactory,
  // The fetch-backed client transport (shared by https and http's egress path)
  // and the router that decides which http requests take it.
  "internal/fetch-transport": fetchTransportFactory,
  "internal/http-egress": httpEgressFactory,
  // The guest global fetch()'s in-VM half (runtime/index.js routes to it).
  "internal/fetch-loopback": fetchLoopbackFactory,
  // tls.connect to an outside host, for HTTP/1.1 clients that dial themselves.
  "internal/tls-http-egress": tlsHttpEgressFactory,
  tls: tlsFactory,
  "internal/deps/undici/undici": undiciFactory,
  dns: dnsFactory,
  // `dns/promises` is the same promise API dns.js already exposes as `.promises`.
  "dns/promises": (exports, require, module) => {
    module.exports = require("dns").promises;
  },
  // `inspector` — there is no V8 inspector in this sandbox, so this is an inert
  // stub. Real tools require it defensively (Next.js reads `inspector.url()` /
  // `inspector.console`); the debugging surface is simply unavailable.
  inspector: inspectorFactory,
  "inspector/promises": inspectorFactory,
  punycode: punycodeFactory,
  "timers/promises": timersPromisesFactory,
  console: consoleFactory,
  constants: constantsFactory2,
  readline: readlineFactory,
  "readline/promises": readlineFactory,
  "fs/promises": fsPromisesFactory,
  "internal/fs/promises": internalFsPromisesFactory,
  perf_hooks: perfHooksFactory,
  v8: v8Factory,
  vm: vmFactory,
  "internal/streams/fast-utf8-stream": fastUtf8StreamFactory,
  "internal/fs/dir": fsDirFactory,
  http2: http2Factory,
  wasi: wasiFactory,
  worker_threads: workerThreadsFactory,
  sqlite: sqliteFactory,
  // node:test (prefix-only, like sqlite).
  test: testFactory,
  "test/reporters": testReportersFactory,
  "internal/priority_queue": priorityQueueFactory,
  "internal/test_runner/assert": trAssertFactory,
  "internal/test_runner/coverage": trCoverageFactory,
  "internal/test_runner/harness": trHarnessFactory,
  "internal/test_runner/mock/loader": trMockLoaderFactory,
  "internal/test_runner/mock/mock": trMockFactory,
  "internal/test_runner/mock/mock_timers": trMockTimersFactory,
  "internal/test_runner/reporter/dot": trReporterDotFactory,
  "internal/test_runner/reporter/junit": trReporterJunitFactory,
  "internal/test_runner/reporter/lcov": trReporterLcovFactory,
  "internal/test_runner/reporter/rerun": trReporterRerunFactory,
  "internal/test_runner/reporter/spec": trReporterSpecFactory,
  "internal/test_runner/reporter/tap": trReporterTapFactory,
  "internal/test_runner/reporter/utils": trReporterUtilsFactory,
  "internal/test_runner/reporter/v8-serializer": trReporterV8SerializerFactory,
  "internal/test_runner/runner": trRunnerFactory,
  "internal/test_runner/snapshot": trSnapshotFactory,
  "internal/test_runner/tag_filter": trTagFilterFactory,
  "internal/test_runner/test": trTestFactory,
  "internal/test_runner/tests_stream": trTestsStreamFactory,
  "internal/test_runner/utils": trUtilsFactory,
  "internal/readline/interface": readlineInterfaceFactory,
  "internal/error_serdes": errorSerdesFactory,
  "internal/watch_mode/files_watcher": filesWatcherFactory,
  "internal/console/global": consoleGlobalFactory,
  "internal/modules/esm/loader": esmLoaderFactory,
  "internal/util/inspector": utilInspectorFactory,
  "internal/process/pre_execution": preExecutionFactory,
  "internal/assert/utils": assertUtilsFactory,
  "internal/modules/cjs/loader": cjsLoaderFactory,
  semver: semverFactory,
  "@napi-rs/wasm-runtime": napiWasmRuntimeFactory,
};

const strip = (name) => (name.startsWith("node:") ? name.slice(5) : name);

// Builtins Node serves ONLY under the `node:` scheme. The bare names are ordinary npm
// packages (`sqlite` is a popular one; Node 26 added `ffi`), so resolving them to the builtin would shadow
// a dependency the project installed. Module.isBuiltin('sqlite') is false on Node too.
export const PREFIX_ONLY = new Set(["sqlite", "sea", "test", "test/reporters", "ffi"]);
const served = (name) => {
  const id = strip(name);
  if (!Object.prototype.hasOwnProperty.call(FACTORIES, id)) return false;
  return !PREFIX_ONLY.has(id) || name.startsWith("node:");
};

export function createNodeModules({ hostBuiltin, process, syscalls, netLiveness, netServers, codec, cryptoCodec, hostAsyncHooks, pipeBridge, queueClose, sqliteHost, localhostSubdomains }) {
  const internalBinding = createInternalBinding({ syscalls, process, netLiveness, netServers, codec, cryptoCodec, hostAsyncHooks, pipeBridge, queueClose, sqliteHost, localhostSubdomains });
  const modules = new Map(); // id -> module object (kept for cycle resolution)

  function nodeRequire(name) {
    const id = strip(name);
    const existing = modules.get(id);
    if (existing) return existing.exports; // done, or partial during a cycle
    const factory = FACTORIES[id];
    if (!factory) {
      // A builtin the runtime builds itself (os, child_process, module) rather than
      // vendoring. Node's lib/ requires them by the same ids.
      const host = hostBuiltin && hostBuiltin(id);
      if (host !== undefined) return host;
      throw new Error(`Vivari: no vendored Node builtin '${id}'`);
    }
    const module = { exports: {} };
    modules.set(id, module); // register BEFORE running so cycles see the partial
    try {
      factory(module.exports, nodeRequire, module, process, internalBinding, primordials);
    } catch (e) {
      // A factory that threw left a half-initialised module in the cache, so the
      // NEXT require handed back its empty `exports` instead of re-throwing —
      // turning a loud module-level failure into a silent `{}`. Concretely: the
      // first read of `util.MIMEType` threw, every read after it returned
      // undefined, and the caller died much later with "not a constructor".
      // Evict, so the real error is reported every time.
      modules.delete(id);
      throw e;
    }
    return module.exports;
  }

  return {
    require: nodeRequire,
    /** True if `name` is served by the vendored Node lib (public ids only). */
    has: served,
    /** The internalBinding seam — exposed so the legacy `process.binding(name)`
     *  shim (index.js) can delegate to the same bindings (e.g. constants). */
    internalBinding,
  };
}
