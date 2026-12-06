// internal/options — shim (Phase 2 #8).
//
// Node reads CLI/runtime flags through getOptionValue. We have no flag parser, so
// return Node's defaults for the options the vendored lib/ queries.
export default function (exports, require, module, process, internalBinding, primordials) {
  "use strict";

  const DEFAULTS = {
    "--insecure-http-parser": false,
    "--max-http-header-size": 16384,
    "--http-parser": "llhttp",
    "--pending-deprecation": false,
    "--throw-deprecation": false,
    "--no-deprecation": false,
    "--trace-deprecation": false,
    // Node 26 defaults this ON and keeps AsyncLocalStorage in V8's continuation-
    // preserved embedder data. The runtime tracks async context itself
    // (internal/async_hooks over the host's PromiseHook, or the sync-scope
    // polyfill), so the frame machinery stays in its inactive form here.
    "--async-context-frame": false,
    // Readable.prototype[Stream.toAsyncStreamable] and the internal/streams/iter
    // tree are behind this flag in Node 26; the tree is not vendored.
    "--experimental-stream-iter": false,
    // Node 24+ http agents can read HTTP_PROXY/NO_PROXY under this flag. Egress
    // here goes through the Fetcher Worker, never a proxy agent.
    "--use-env-proxy": false,
  };

  function getOptionValue(name) {
    return Object.prototype.hasOwnProperty.call(DEFAULTS, name) ? DEFAULTS[name] : undefined;
  }

  function getEmbedderOptions() {
    return { __proto__: null };
  }

  module.exports = { getOptionValue, getEmbedderOptions };
}
