// The gate in front of a deferred body: what a syscall means when its path is
// still only on OPFS.
//
// WHY THIS IS A MODULE OF ITS OWN. The decisions below are the part of
// BootOptions.deferRestoreRoots / deferCacheFiles that can LOSE DATA, and they used
// to live inside fs-worker.ts — TypeScript, browser-shaped, with \`self\` and
// \`postMessage\` at module scope — so no Node spike could import them, and the only
// thing a spike could assert was a regex over the worker's source. A regex cannot
// see whether a rename materializes the subtree it is about to move. Here the gate
// is plain JS over protocol/syscall.js, installed on an FsServer by duck type
// (\`beforeRequest\`, \`afterResponse\`, \`vfs\`), so scripts/spike-opfs-scoped-restore.mjs
// drives the SHIPPED gate against the real crate and the real FsServer.
//
// THE THREE ANSWERS to "the bytes are not in the VFS yet": replay them and run the
// syscall, drop the OPFS copy instead of reading it when the caller is deleting, and
// answer existence from the index without bytes. A truncating open declines: it
// REPLACES the bytes, so replaying the old ones would be wrong, not just wasteful.

import {
  bytesToU32,
  decodeBytes,
  encodeString,
  OP_CHMOD,
  OP_EXISTS,
  OP_LINK,
  OP_LSTAT,
  OP_OPEN,
  OP_READDIR,
  OP_READ_FILE,
  OP_RENAME,
  OP_RMDIR,
  OP_STAT,
  OP_UNLINK,
  OP_UTIMES,
} from "../protocol/syscall.js";

// POSIX O_TRUNC from Node's fs.constants (the runtime passes these straight through).
const O_TRUNC = 0o1000;

// Opcodes that need the bytes: reads, metadata, hard links, a chmod/utimes that has
// to land on the real inode, and a rename (of either end).
export const OBSERVE_BYTES = new Set([
  OP_READ_FILE,
  OP_OPEN,
  OP_STAT,
  OP_LSTAT,
  OP_LINK,
  OP_RENAME,
  OP_CHMOD,
  OP_UTIMES,
]);
export const DROP_DEFERRED = new Set([OP_UNLINK, OP_RMDIR]);
export const PROBE_ONLY = new Set([OP_EXISTS]);


/**
 * Install the deferred-body gate and the READDIR name merge on an FsServer.
 *
 * @param {{beforeRequest: unknown, afterResponse: unknown, vfs?: unknown}} server
 * @param {ReturnType<typeof createOpfsPersistence>|null} persistence
 */
export function installDeferredHydration(server, persistence) {
  if (!persistence) return;

  server.beforeRequest = (req) => {
    const op = req.opcode;
    if (!OBSERVE_BYTES.has(op) && !DROP_DEFERRED.has(op) && !PROBE_ONLY.has(op)) return null;
    const path = decodeBytes(req.fields[0]);

    if (!persistence.isDeferredPath(path)) return null;

    const entry = persistence.deferredEntry(path);
    if (!entry) return null; // gone between the two calls: let the VFS answer

    if (op === OP_EXISTS) return { done: new Uint8Array([1]) };
    if (DROP_DEFERRED.has(op))
      return persistence.dropDeferred(path).then((dropped) => (dropped ? { done: new Uint8Array(0) } : null));
    if (op === OP_OPEN) {
      const oflags = bytesToU32(req.fields[1]) | 0;
      // 'w' (O_WRONLY|O_TRUNC) replaces the bytes; a read, a read+write or an
      // append needs the old ones.
      if ((oflags & 3) === 1 && (oflags & O_TRUNC) !== 0) return null;
    }
    return persistence.hydrateFile(path);
  };

  // A directory lists normally except for the bodies still deferred: merge their
  // names in, so maintenance commands (npm cache verify, pnpm store status) and
  // \`ls\` of a project whose root was just materialized see the same tree the mirror
  // holds.
  server.afterResponse = (req, bytes) => {
    if (req.opcode !== OP_READDIR || persistence.deferredCount() === 0) return null;
    const names = persistence.deferredNames(decodeBytes(req.fields[0]));
    if (!names || !names.length) return null;
    const listed = decodeBytes(bytes).split("\n").filter(Boolean);
    return encodeString([...new Set([...listed, ...names])].sort().join("\n"));
  };
}
