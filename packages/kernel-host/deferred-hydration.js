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

// POSIX O_TRUNC / O_CREAT from Node's fs.constants (the runtime passes these through).
const O_TRUNC = 0o1000;
const O_CREAT = 0o100;

// Opcodes that need the bytes: reads, metadata, hard links, a chmod/utimes that has
// to land on the real inode, and a rename (of either end).
export const OBSERVE_BYTES = new Set([
  OP_READ_FILE,
  OP_OPEN,
  OP_READLINK,
  OP_STAT,
  OP_LSTAT,
  OP_LINK,
  OP_RENAME,
  OP_CHMOD,
  OP_UTIMES,
]);
export const DROP_DEFERRED = new Set([OP_UNLINK, OP_RMDIR]);
export const PROBE_ONLY = new Set([OP_EXISTS]);

// Opcodes that CREATE an entry, and which request field names the path being created
// (OP_SYMLINK is (target, linkpath), OP_LINK is (existing, newpath)). They need no bytes
// of their own, but they do need their DIRECTORY to exist: a deferred subtree has no
// inodes, so the VFS answered ENOENT for a path the index says exists. OP_LINK is the odd
// one — the existing entry it links also has to be replayed, and it is in OBSERVE_BYTES.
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

// The DEEPEST deferred ancestor of `path` (the entry itself excluded), or null. A creating
// syscall has to materialize the part of the chain the index knows about — and ONLY that
// part: an intermediate directory that genuinely is not in the index must still answer
// ENOENT, which is what a plain parent check would get wrong for a deferred grandparent.
function deferredDirFor(persistence, path) {
  let dir = parentOf(path);
  while (dir !== "/") {
    if (persistence.isDeferredPath(dir)) return dir;
    dir = parentOf(dir);
  }
  return persistence.isDeferredPath("/") ? "/" : null;
}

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
      if (persistence.isDeferredPath(destParent)) work.push(persistence.hydrateFile(destParent));
      // Resolve first, THEN dispatch (FsServer.settle re-enters with the decision).
      return work.length ? Promise.all(work).then(() => null) : null;
    }

    // O_WRONLY|O_TRUNC replaces the bytes, so they must never be replayed — but the
    // ENTRY it replaces still has to exist, and so does its directory.
    const oflags = op === OP_OPEN ? bytesToU32(req.fields[1]) | 0 : 0;
    const truncates =
      op === OP_OPEN && (oflags & 3) === 1 /* O_WRONLY */ && (oflags & O_TRUNC) !== 0;

    // ---- syscalls that CREATE an entry --------------------------------------
    // A deferred subtree has no inodes in this tab, so the VFS used to answer ENOENT
    // for a path the index says exists: a write of a NEW file inside a deferred
    // project, a mkdir, a symlink, a hard link, and the truncating open that replaces
    // an existing body. None of them needs its own bytes replayed, but all of them need
    // a directory. Materialize the DEEPEST deferred ancestor rather than the immediate
    // parent: for "mkdir -p /P/a/b" the parent is not in the index at all, while /P is
    // what is missing, and materializing only that ancestor keeps ENOENT for an
    // intermediate directory that genuinely does not exist.
    if (truncates || CREATES.has(op)) {
      const created = truncates ? path : decodeBytes(req.fields[CREATES.get(op)]);
      // The entry already exists, in the index: mkdir/symlink/link must answer EEXIST
      // instead of inventing an inode beside the deferred one.
      if (op !== OP_WRITE_FILE && op !== OP_OPEN && persistence.isDeferredPath(created))
        return { error: errno("EEXIST") };
      const dir = deferredDirFor(persistence, created);
      const work = [];
      if (dir) work.push(persistence.hydrateFile(dir));
      // OP_LINK reads the entry it links, so replay that body in the same round trip.
      if (op === OP_LINK && persistence.isDeferredPath(path)) work.push(persistence.hydrateFile(path));
      // A truncating open WITHOUT O_CREAT needs the entry itself to exist: the replay hands
      // it to open(2), which then truncates it, so the discarded bytes cost one read.
      if (truncates && (oflags & O_CREAT) === 0 && persistence.isDeferredPath(path))
        work.push(persistence.hydrateFile(path));
      if (work.length) return Promise.all(work).then(() => null);
      // Nothing to replay: the directory is already in the VFS, and a truncating open must
      // not replay the bytes it replaces (OP_OPEN's own onWrite() re-mirrors the file).
      if (op !== OP_LINK) return null;
      // ...OP_LINK still needs the entry it links: fall through to the replay below.
    }

    if (!persistence.isDeferredPath(path)) {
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
      // The old answer here dropped whatever the path named, so rmdir on a deferred
      // project deleted the project.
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

    // Everything below replays the entry's own bytes, which only the opcodes in
    // OBSERVE_BYTES need. A creating opcode that arrived here has no body to replay.
    if (!OBSERVE_BYTES.has(op)) return null;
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
