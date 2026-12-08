// Vendor Node's own lib/*.js into packages/runtime/node, verbatim.
//
//   node scripts/vendor-node-lib.mjs                 # refresh every MANIFEST file from NODE_TAG
//   node scripts/vendor-node-lib.mjs --check         # exit 1 if a vendored body differs from upstream
//   node scripts/vendor-node-lib.mjs --src <dir>     # read a local nodejs/node checkout instead of GitHub
//   node scripts/vendor-node-lib.mjs --only <path>   # one file (repeatable), path as in MANIFEST
//
// Each vendored file is upstream's source, byte for byte, inside the builtin
// factory wrapper the loader expects:
//
//   <header comments>
//   export default function (exports, require, module, process, internalBinding, primordials) {
//   <upstream file>
//   }
//
// Only the body is owned by upstream. The header is ours: a refresh keeps it and
// only rewrites the version it names, so a file's notes survive an upgrade. A new
// file gets the standard header below.
//
// MANIFEST lists the files that are VERBATIM. A file that carries a `VIVARI
// DELTA` (buffer.js, emitKeypressEvents.js, fs/cp/cp-sync.js) is deliberately absent: refreshing it
// means re-applying the delta by hand against the new upstream body.
//
// Downloads go to node_modules/.cache/vivari-node-lib/<tag>/ and are reused.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const NODE_TAG = "v26.14.0";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const OUT = path.join(ROOT, "packages", "runtime", "node");
const CACHE = path.join(ROOT, "node_modules", ".cache", "vivari-node-lib", NODE_TAG);

const WRAPPER = "export default function (exports, require, module, process, internalBinding, primordials) {";

// Our path under packages/runtime/node -> upstream path in nodejs/node. Paths
// under `internal/` map to `lib/internal/`, under `lib/` to `lib/`; the bundled
// deps (minimatch) are named explicitly.
export const MANIFEST = [
  // public modules
  "lib/_http_agent.js",
  "lib/_http_client.js",
  "lib/_http_common.js",
  "lib/_http_incoming.js",
  "lib/_http_outgoing.js",
  "lib/_http_server.js",
  "lib/events.js",
  "lib/fs.js",
  "lib/http.js",
  "lib/net.js",
  "lib/constants.js",
  "lib/diagnostics_channel.js",
  "lib/path.js",
  "lib/punycode.js",
  "lib/querystring.js",
  "lib/sqlite.js",
  "lib/test.js",
  "lib/test/reporters.js",
  "lib/stream.js",
  "lib/stream/consumers.js",
  "lib/stream/promises.js",
  "lib/timers/promises.js",
  "lib/util.js",
  "lib/zlib.js",
  // internals
  "internal/assert.js",
  "internal/assert/myers_diff.js",
  "internal/async_context_frame.js",
  "internal/async_local_storage/run_scope.js",
  "internal/blocklist.js",
  "internal/buffer.js",
  "internal/constants.js",
  "internal/events/abort_listener.js",
  "internal/events/symbols.js",
  "internal/fixed_queue.js",
  "internal/freelist.js",
  "internal/fs/cp/cp.js",
  "internal/fs/glob.js",
  "internal/fs/read/context.js",
  "internal/fs/recursive_watch.js",
  "internal/fs/rimraf.js",
  "internal/fs/utils.js",
  "internal/http.js",
  "internal/http/agent.js",
  "internal/http/client.js",
  "internal/http/common.js",
  "internal/http/incoming.js",
  "internal/http/outgoing.js",
  "internal/http/server.js",
  "internal/mime.js",
  "internal/net.js",
  "internal/querystring.js",
  "internal/readline/utils.js",
  "internal/socketaddress.js",
  "internal/priority_queue.js",
  "internal/stream_base_commons.js",
  "internal/trace_events.js",
  "internal/tty.js",
  "internal/test_runner/assert.js",
  "internal/test_runner/coverage.js",
  "internal/test_runner/harness.js",
  "internal/test_runner/mock/loader.js",
  "internal/test_runner/mock/mock.js",
  "internal/test_runner/mock/mock_timers.js",
  "internal/test_runner/reporter/dot.js",
  "internal/test_runner/reporter/junit.js",
  "internal/test_runner/reporter/lcov.js",
  "internal/test_runner/reporter/rerun.js",
  "internal/test_runner/reporter/spec.js",
  "internal/test_runner/reporter/tap.js",
  "internal/test_runner/reporter/utils.js",
  "internal/test_runner/reporter/v8-serializer.js",
  "internal/test_runner/runner.js",
  "internal/test_runner/snapshot.js",
  "internal/test_runner/tag_filter.js",
  "internal/test_runner/test.js",
  "internal/test_runner/tests_stream.js",
  "internal/test_runner/utils.js",
  "internal/streams/add-abort-signal.js",
  "internal/streams/compose.js",
  "internal/streams/destroy.js",
  "internal/streams/duplex.js",
  "internal/streams/duplexify.js",
  "internal/streams/duplexpair.js",
  "internal/streams/end-of-stream.js",
  "internal/streams/fast-utf8-stream.js",
  "internal/streams/from.js",
  "internal/streams/legacy.js",
  "internal/streams/operators.js",
  "internal/streams/passthrough.js",
  "internal/streams/pipeline.js",
  "internal/streams/readable.js",
  "internal/streams/state.js",
  "internal/streams/transform.js",
  "internal/streams/utils.js",
  "internal/streams/writable.js",
  "internal/util/colors.js",
  "internal/util/debounce.js",
  "internal/util/diff.js",
  "internal/util/parse_args/parse_args.js",
  "internal/util/parse_args/utils.js",
  "internal/util/throttle.js",
  "internal/zip.js",
  "internal/zip/archive.js",
  "internal/zip/binary.js",
  "internal/zip/buffer.js",
  "internal/zip/compression.js",
  "internal/zip/constants.js",
  "internal/zip/content-size.js",
  "internal/zip/dos.js",
  "internal/zip/entry.js",
  "internal/zip/extra-fields.js",
  "internal/zip/file.js",
  "internal/zip/fs-util.js",
  "internal/zip/header-builders.js",
  "internal/zip/headers.js",
  // bundled deps
  ["internal/deps/minimatch/index.js", "deps/minimatch/index.js"],
].map((e) => (Array.isArray(e) ? { ours: e[0], upstream: e[1] } : { ours: e, upstream: upstreamPath(e) }));

function upstreamPath(ours) {
  return ours.startsWith("lib/") ? ours : `lib/${ours}`;
}

function newHeader(upstream) {
  return [
    `// VENDORED VERBATIM from Node.js ${NODE_TAG} — ${upstream}`,
    `// Source: https://github.com/nodejs/node/blob/${NODE_TAG}/${upstream}`,
    "// Wrapped as a builtin factory. Runs unmodified over our internalBinding layer (Path B).",
    "// Do not edit the body. Regenerate with: node scripts/vendor-node-lib.mjs",
  ].join("\n");
}

async function upstreamSource(rel, src) {
  if (src) return readFileSync(path.join(src, rel), "utf8");
  const cached = path.join(CACHE, rel);
  if (existsSync(cached)) return readFileSync(cached, "utf8");
  const url = `https://raw.githubusercontent.com/nodejs/node/${NODE_TAG}/${rel}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const text = await res.text();
  mkdirSync(path.dirname(cached), { recursive: true });
  writeFileSync(cached, text);
  return text;
}

/** Split a vendored file into its header and body, or null if it has no wrapper. */
export function splitVendored(text) {
  const i = text.indexOf(`\n${WRAPPER}\n`);
  if (i < 0) return null;
  const header = text.slice(0, i);
  let body = text.slice(i + WRAPPER.length + 2);
  body = body.replace(/\n}\n*$/, "\n");
  return { header, body };
}

function wrap(header, body) {
  return `${header}\n${WRAPPER}\n${body.endsWith("\n") ? body : `${body}\n`}}\n`;
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const srcAt = args.indexOf("--src");
  const src = srcAt >= 0 ? path.resolve(args[srcAt + 1]) : null;
  const only = new Set(args.flatMap((a, i) => (args[i - 1] === "--only" ? [a] : [])));
  const entries = only.size ? MANIFEST.filter((e) => only.has(e.ours)) : MANIFEST;

  let drift = 0;
  let wrote = 0;
  for (const { ours, upstream } of entries) {
    const body = await upstreamSource(upstream, src);
    const file = path.join(OUT, ours);
    const current = existsSync(file) ? splitVendored(readFileSync(file, "utf8")) : null;
    if (check) {
      if (!current || current.body !== (body.endsWith("\n") ? body : `${body}\n`)) {
        console.error(`drift: ${ours} is not ${NODE_TAG}'s ${upstream}`);
        drift++;
      }
      continue;
    }
    const header = current
      ? current.header.replace(/v\d+\.\d+\.\d+/g, NODE_TAG)
      : newHeader(upstream);
    const next = wrap(header, body);
    if (!existsSync(file) || readFileSync(file, "utf8") !== next) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, next);
      wrote++;
      console.log(`${current ? "updated" : "added  "} ${ours}`);
    }
  }
  if (check) {
    console.log(drift ? `${drift} of ${entries.length} files drifted from ${NODE_TAG}` : `${entries.length} files match ${NODE_TAG}`);
    process.exit(drift ? 1 : 0);
  }
  console.log(`${wrote} written, ${entries.length - wrote} already current (${NODE_TAG})`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
