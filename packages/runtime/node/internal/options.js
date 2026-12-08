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
    // Node 26 defaults this ON. The runtime tracks async context itself
    // (internal/async_hooks), and internalBinding('async_context_frame') bridges
    // a frame onto those stores, so the active form works over either.
    "--async-context-frame": true,
    // Readable.prototype[Stream.toAsyncStreamable] and the internal/streams/iter
    // tree are behind this flag in Node 26; the tree is not vendored.
    "--experimental-stream-iter": false,
    // Node 24+ http agents can read HTTP_PROXY/NO_PROXY under this flag. Egress
    // here goes through the Fetcher Worker, never a proxy agent.
    "--use-env-proxy": false,
    // node:test reads these (lib/internal/test_runner). Values are what Node 26
    // reports with no flags given; the VM's `node` CLI passes none of them through.
    "--enable-source-maps": false,
    "--experimental-test-coverage": false,
    "--experimental-test-module-mocks": false,
    "--experimental-test-tag-filter": [],
    "--import": [],
    "--strip-types": true,
    "--test": false,
    "--test-concurrency": 0,
    "--test-coverage-branches": 0,
    "--test-coverage-exclude": [],
    "--test-coverage-functions": 0,
    "--test-coverage-include": [],
    "--test-coverage-include-all": false,
    "--test-coverage-lines": 0,
    "--test-forbid-only": false,
    "--test-force-exit": false,
    "--test-global-setup": "",
    "--test-isolation": "process",
    "--test-name-pattern": [],
    "--test-only": false,
    "--test-random-seed": 0,
    "--test-randomize": false,
    "--test-reporter": [],
    "--test-reporter-destination": [],
    "--test-rerun-failures": "",
    "--test-shard": "",
    "--test-skip-pattern": [],
    "--test-timeout": 0,
    "--test-update-snapshots": false,
    "--watch": false,
  };

  function getOptionValue(name) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULTS, name)) return undefined;
    const value = DEFAULTS[name];
    // A list option is a fresh array per call in Node, so a caller may push to it.
    return Array.isArray(value) ? value.slice() : value;
  }

  function getEmbedderOptions() {
    return { __proto__: null };
  }

  // The CLI flags this process was started with, as `--flag=value` strings. The
  // shim has no flag parser, so there are none to report.
  const getOptionsAsFlagsFromBinding = () => [];

  module.exports = { getOptionValue, getEmbedderOptions, getOptionsAsFlagsFromBinding };
}
