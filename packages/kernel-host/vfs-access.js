// The VFS facade the OPFS mirror (opfs-persistence.js) and the dependency cache
// read current state through: one entry, one walk, and the three mutations a replay
// performs. It is deliberately a plain JS module over the wasm VFS surface rather
// than a method on the FS worker, because the mirror's replay — `restore()`,
// `hydrate()` and the deferred paths — has to be drivable from a Node spike against
// the real crate, and a spike cannot import a browser worker entry.
//
// Extracted verbatim from packages/core/src/workers/fs-worker.ts.

export function buildAccess(vfs) {
  return {
    // Current truth for one path (following nothing: lstat, so symlinks report
    // as symlinks). Returns null if the path is gone.
    read(path) {
      let m;
      try {
        m = JSON.parse(vfs.lstat(path));
      } catch {
        return null;
      }
      if (m.kind === "dir") return { kind: "dir", mode: m.mode };
      if (m.kind === "symlink") return { kind: "symlink", mode: m.mode, target: vfs.readlink(path) };
      return { kind: "file", mode: m.mode, bytes: vfs.read_file(path) };
    },
    // Every path under `path` (inclusive), used to re-mirror a renamed subtree.
    walk(path) {
      const out = [];
      const rec = (p) => {
        let m;
        try {
          m = JSON.parse(vfs.lstat(p));
        } catch {
          return;
        }
        out.push(p);
        if (m.kind === "dir") {
          let kids = [];
          try {
            kids = vfs.readdir(p);
          } catch {
            /* not a dir anymore */
          }
          for (const k of kids) rec(p === "/" ? "/" + k : p + "/" + k);
        }
      };
      rec(path);
      return out;
    },
    mkdirp(path) {
      try {
        vfs.mkdir(path, true);
      } catch {
        /* exists */
      }
    },
    writeFile(path, bytes) {
      try {
        vfs.write_file(path, bytes);
      } catch {
        /* parent missing / restore race — skip */
      }
    },
    symlink(target, path) {
      try {
        vfs.symlink(target, path);
      } catch {
        /* exists */
      }
    },
    // Re-apply a mode the OPFS manifest recorded. Recreating a file through
    // write_file gives it the create-time default (0o644), so a mode the user
    // changed was dropped on reload — a `chmod +x` script came back
    // non-executable and the next access(X_OK) threw EACCES while stat() said
    // 0o644. Nothing read the field, so it went unnoticed until access() began
    // enforcing a real execute bit. Symlinks are skipped by the caller: chmod(2)
    // on a link is a no-op, and following it would retarget the change.
    chmod(path, mode) {
      try {
        vfs.set_mode(path, mode, false);
      } catch {
        /* gone, or a VFS build without set_mode */
      }
    },
  };
}
