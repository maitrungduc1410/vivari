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
// THE FOUR ANSWERS to "the bytes are not in the VFS yet":
//
//   * replay them and run the syscall (\`hydrateFile\`, or \`hydrateSubtree\` when the
//     syscall moves a whole directory);
//   * drop the OPFS copy instead of reading it, when the caller is deleting it;
//   * answer from the index, without bytes: existence, a directory listing, and
//     rmdir's emptiness;
//   * decline, so the opcode runs immediately — a truncating open replaces the
//     bytes, so replaying the old ones would be wrong, not just wasteful.
//
// The last two are the ones a regex could never check, and the reason rmdir and
// readdir are answered here rather than by the VFS: a deferred subtree has no
// inodes, and a cache directory whose file bodies are deferred has inodes that
// look EMPTY. Both would silently succeed in the VFS and lose the bodies behind it.

import {
  bytesToU32,
  decodeBytes,
  encodeString,
  OP_CHMOD,
  OP_EXISTS,
  OP_LINK,
  OP_LSTAT,
  OP_MKDIR,
  OP_OPEN,
  OP_READDIR,
  OP_READLINK,
  OP_READ_FILE,
  OP_RENAME,
  OP_RMDIR,
  OP_STAT,
  OP_SYMLINK,
  OP_UNLINK,
  OP_UTIMES,
  OP_WRITE_FILE,
} from "../protocol/syscall.js";

// POSIX O_TRUNC from Node's fs.constants (the runtime passes these straight through).
const O_TRUNC = 0o1000;
const O_EXCL = 0o200;

// Opcodes that need the bytes: reads, metadata, hard links, a chmod/utimes that has
// to land on the real inode, and a rename (of either end).
export const OBSERVE_BYTES = new Set([
  OP_READ_FILE,
  OP_OPEN,
  OP_STAT,
  OP_LSTAT,
  OP_READLINK,
  OP_LINK,
  OP_RENAME,
  OP_CHMOD,
  OP_UTIMES,
]);
export const DROP_DEFERRED = new Set([OP_UNLINK, OP_RMDIR]);
export const PROBE_ONLY = new Set([OP_EXISTS]);
// Opcodes that CREATE a name, and the request field that names it. The new name's
// parent may be a deferred directory with no inode yet, so without the gate they all
// failed ENOENT inside a project that was not opened yet (a write, a non-recursive
// mkdir, a symlink, a hard link's new name). OP_OPEN is handled with its flags below.
export const CREATES = new Map([
  [OP_WRITE_FILE, 0],
  [OP_MKDIR, 0],
  [OP_SYMLINK, 1],
  [OP_LINK, 1],
]);

// An errno in the shape the syscall client turns into err.code: fs-client.js sets
// \`code\` to the response string, and bindings/fs.js labels a bare POSIX token.
const errno = (code) => Object.assign(new Error(code), { code });
const parentOf = (p) => {
  const i = p.lastIndexOf("/");
  return i > 0 ? p.slice(0, i) : "/";
};

/**
 * Install the deferred-body gate and the READDIR name merge on an FsServer.
 *
 * @param {{beforeRequest: unknown, afterResponse: unknown, vfs?: unknown}} server
 * @param {ReturnType<typeof createOpfsPersistence>|null} persistence
 */
export function installDeferredHydration(server, persistence) {
  if (!persistence) return;

  // What a syscall that creates `dest` must replay first. `replacesFile`: a write that
  // replaces a deferred FILE's bytes needs only the parent, never the old body.
  function prepareCreate(dest, replacesFile) {
    const work = [];
    const entry = persistence.isDeferredPath(dest) ? persistence.deferredEntry(dest) : null;
    if (entry && !(replacesFile && entry.k === "file")) {
      work.push(persistence.hydrateFile(dest)); // hydrateFile mkdirps the parent too
    } else if (persistence.isDeferredPath(parentOf(dest))) {
      work.push(persistence.hydrateFile(parentOf(dest)));
    }
    return work;
  }

  server.beforeRequest = (req) => {
    const op = req.opcode;
    const isRename = op === OP_RENAME;
    if (
      !isRename &&
      op !== OP_READDIR &&
      !OBSERVE_BYTES.has(op) &&
      !DROP_DEFERRED.has(op) &&
      !PROBE_ONLY.has(op) &&
      !CREATES.has(op)
    )
      return null;
    const path = decodeBytes(req.fields[0]);

    // A creating syscall needs the new name's PARENT to exist in the VFS. When the
    // name itself is deferred, replaying it lets the VFS give the real answer for an
    // existing name (EEXIST for mkdir/symlink/link, EISDIR for a write over a
    // directory); a plain write over a deferred FILE replaces the bytes, so only the
    // parent is needed and the old body is never read. A hard link's SOURCE still has
    // to be replayed too, which is why OP_LINK also stays in OBSERVE_BYTES.
    if (CREATES.has(op)) {
      const dest = decodeBytes(req.fields[CREATES.get(op)]);
      const work = prepareCreate(dest, op === OP_WRITE_FILE);
      if (op === OP_LINK && persistence.isDeferredPath(path)) work.push(persistence.hydrateFile(path));
      return work.length ? Promise.all(work).then(() => null) : null;
    }

    // A rename needs BOTH ends materialized. The source: OP_RENAME used to hydrate
    // only the directory entry itself, so moving a deferred project moved an empty
    // directory and onRename's onDelete() then dropped the subtree it never carried.
    // The destination's parent: it can be an OPFS-only directory too, and a rename
    // into it would have failed ENOENT on a path the index says exists.
    if (isRename) {
      const to = decodeBytes(req.fields[1]);
      const destParent = parentOf(to);
      const work = [];
      if (persistence.isDeferredPath(path)) work.push(persistence.hydrateSubtree(path));
      // A destination that is itself deferred has to be real too, or the VFS sees no
      // target: a rename over a deferred non-empty directory would succeed instead of
      // failing ENOTEMPTY, and the target's deferred children would later be merged
      // into the directory that replaced it.
      if (persistence.isDeferredPath(to)) work.push(persistence.hydrateSubtree(to));
      else if (persistence.isDeferredPath(destParent)) work.push(persistence.hydrateFile(destParent));
      // Resolve first, THEN dispatch (FsServer.settle re-enters with the decision).
      return work.length ? Promise.all(work).then(() => null) : null;
    }

    if (!persistence.isDeferredPath(path)) {
      // An open that may create the file (O_CREAT) needs the parent like any other
      // creating syscall. Without O_CREAT the missing parent is a real ENOENT.
      if (op === OP_OPEN && persistence.isDeferredPath(parentOf(path))) {
        return persistence.hydrateFile(parentOf(path)).then(() => null);
      }
      // Not deferred itself — but a directory whose FILE bodies are deferred has no
      // entries for them in the VFS, so rmdir(2) would see an empty directory, succeed,
      // and the drain would then delete bodies the index still lists. POSIX says
      // ENOTEMPTY, and only the index knows it.
      if (op === OP_RMDIR) {
        const names = persistence.deferredNames(path);
        if (names && names.length) return { error: errno("ENOTEMPTY") };
      }
      return null;
    }

    const entry = persistence.deferredEntry(path);
    if (!entry) return null; // gone between the two calls: let the VFS answer

    if (op === OP_EXISTS) return { done: new Uint8Array([1]) };

    if (op === OP_UNLINK) {
      // unlink(2) on a directory is EISDIR; dropping it would delete a subtree the
      // caller never asked to remove.
      if (entry.k === "dir") return { error: errno("EISDIR") };
      return persistence.dropDeferred(path).then((dropped) => (dropped ? { done: new Uint8Array(0) } : null));
    }

    if (op === OP_RMDIR) {
      // OP_RMDIR carries no recursive flag: rmdir(2) removes an EMPTY directory,
      // and a deferred directory is empty iff the index records nothing under it.
      // The old answer here dropped whatever the path named, so \`rmdir\` on a
      // deferred project deleted the project.
      if (entry.k !== "dir") return { error: errno("ENOTDIR") };
      const names = persistence.deferredNames(path);
      if (names && names.length) return { error: errno("ENOTEMPTY") };
      return persistence.dropDeferred(path).then((dropped) => (dropped ? { done: new Uint8Array(0) } : null));
    }

    if (op === OP_READDIR) {
      // Reading a deferred directory used to return ENOENT, because the gate did not
      // cover OP_READDIR and the inode had never been created. Materialize the INODE
      // only: the listing is the VFS's (children replayed so far) merged with the names
      // still deferred, so opening a project's root does not pay for the project.
      if (entry.k !== "dir") return { error: errno("ENOTDIR") };
      return persistence.hydrateFile(path);
    }

    if (op === OP_OPEN) {
      const oflags = bytesToU32(req.fields[1]) | 0;
      // 'w' (O_WRONLY|O_TRUNC) replaces the bytes of a FILE, so the old ones are not
      // read — but the parent still has to exist, and 'wx' (O_EXCL) must see the file
      // to fail EEXIST. A read, a read+write or an append needs the old bytes.
      if (entry.k === "file" && (oflags & 3) === 1 && (oflags & O_TRUNC) !== 0 && (oflags & O_EXCL) === 0) {
        const work = prepareCreate(path, true);
        return work.length ? Promise.all(work).then(() => null) : null;
      }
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
