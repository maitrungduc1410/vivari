// Spike (OFFLINE, Wasm-free): a restored tree keeps the permission bits the
// manifest recorded, instead of coming back with the create-time default.
//
// WHY THIS EXISTS. The OPFS mirror records each entry's mode in `manifest.json`,
// and restore() replays every entry by recreating it — `access.mkdirp` for a dir,
// `access.writeFile` for a file, `access.symlink` for a link. Those calls apply the
// create-time default (0o755 / 0o644 / 0o777), so a mode the user changed was
// silently dropped on reload. That went unnoticed for as long as nothing consumed
// the field.
//
// It stopped being cosmetic when access(X_OK) started enforcing a genuine execute
// bit (packages/runtime/node/bindings/fs.js). From then on `chmod(f, 0o755)` plus a
// reload left stat() reporting 0o644, and the next `access(f, X_OK)` threw EACCES on
// a file the user had deliberately made executable — two answers to one question.
// The manifest held the right mode the whole time; restore simply never applied it.
//
// HOW IT IS GATED. Two "tabs" over one shared fake OPFS (scripts/lib/fake-opfs.mjs):
// the first writes and chmods, the second boots from the mirror and reports what it
// got. The fake VFS mirrors the facade the browser's buildAccess provides, so a
// missing `chmod` there fails here rather than in a browser.
//
//   run:  node scripts/spike-opfs-mode.mjs

import { createOpfsPersistence } from "../packages/kernel-host/opfs-persistence.js";
import { fakeOpfs, fakeLocks, fakeVfs, bytes, text } from "./lib/fake-opfs.mjs";

let failed = 0;
const ok = (cond, msg) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg);
  if (!cond) failed++;
};

const originalNavigator = globalThis.navigator;

// One origin: a shared OPFS, and Web Locks unless a case asks for an engine without.
function origin({ locks = true, ...opfs } = {}) {
  const storage = fakeOpfs(opfs);
  const lockManager = locks ? fakeLocks() : undefined;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: lockManager ? { storage, locks: lockManager } : { storage },
  });
  return { storage };
}

// A tab boots: a fresh VFS, restored from whatever the origin holds.
async function openTab() {
  const vfs = fakeVfs();
  const p = await createOpfsPersistence({ access: vfs });
  await p.restore();
  const write = (path, body) => {
    vfs.writeFile(path, bytes(body));
    p.onWrite(path);
  };
  // What the browser facade's chmod() does to the real VFS, against the fake one.
  const chmod = (path, mode) => {
    vfs.chmod(path, mode);
    p.onWrite(path);
  };
  const mkdir = (path) => {
    vfs.mkdirp(path);
    p.onWrite(path);
  };
  const link = (target, path) => {
    vfs.symlink(target, path);
    p.onWrite(path);
  };
  return { vfs, p, write, mkdir, chmod, link };
}

const modeOf = (vfs, path) => {
  const e = vfs.read(path);
  return e ? e.mode & 0o777 : null;
};

try {
  console.log("== a restored file keeps the mode the manifest recorded ==");
  {
    const { storage } = origin();

    // Tab 1: create a script and make it executable, the way an unpacked archive
    // or a build script's own chmod leaves it.
    const a = await openTab();
    a.write("/app/deploy.sh", "#!/bin/sh\necho hi\n");
    a.chmod("/app/deploy.sh", 0o755);
    await a.p.flush();

    const index = new Map(JSON.parse(text(storage.readRaw("vv-vfs", "manifest.json"))));
    const recorded = index.get("/app/deploy.sh");
    ok(recorded && (recorded.m & 0o777) === 0o755, "the manifest records mode 0o755 for the script");

    // Tab 2: reload. The bytes come back; the mode has to come back with them.
    const b = await openTab();
    const after = b.vfs.read("/app/deploy.sh");
    ok(after && text(after.bytes) === "#!/bin/sh\necho hi\n", "the file's bytes survive the reload");
    ok(modeOf(b.vfs, "/app/deploy.sh") === 0o755, "…and so does its 0o755 mode (0o644 before the fix)");
    ok((modeOf(b.vfs, "/app/deploy.sh") & 0o111) !== 0, "…so the execute bit is set and access(X_OK) can pass");
  }

  console.log("\n== a non-executable file is not accidentally made executable ==");
  {
    origin();
    const a = await openTab();
    a.write("/app/index.js", "module.exports = 1;\n");
    await a.p.flush();

    const b = await openTab();
    ok(modeOf(b.vfs, "/app/index.js") === 0o644, "a plain file restores as 0o644, not 0o755");
    ok((modeOf(b.vfs, "/app/index.js") & 0o111) === 0, "…and stays non-executable");
  }

  console.log("\n== a mode other than 0o755 round-trips verbatim ==");
  {
    const { storage } = origin();
    const a = await openTab();
    a.write("/app/build.sh", "#!/bin/sh\n");
    a.chmod("/app/build.sh", 0o700);
    await a.p.flush();

    const index = new Map(JSON.parse(text(storage.readRaw("vv-vfs", "manifest.json"))));
    ok((index.get("/app/build.sh").m & 0o777) === 0o700, "the manifest keeps a group/other-less mode verbatim");

    const b = await openTab();
    ok(modeOf(b.vfs, "/app/build.sh") === 0o700, "0o700 survives restore");
  }

  console.log("\n== a directory's mode is reapplied too ==");
  {
    origin();
    const a = await openTab();
    a.write("/app/bin/tool.sh", "#!/bin/sh\n");
    // mkdir enqueues the directory itself, the way FsServer forwards a successful
    // mkdir — that is how a dir (not just the file inside it) reaches the manifest.
    a.mkdir("/app/bin");
    a.chmod("/app/bin", 0o750);
    await a.p.flush();

    const b = await openTab();
    ok(modeOf(b.vfs, "/app/bin") === 0o750, "a chmodded directory restores as 0o750, not 0o755");
  }

  console.log("\n== a symlink is not chmodded (chmod(2) on a link is a no-op) ==");
  {
    origin();
    const a = await openTab();
    a.write("/app/real.sh", "#!/bin/sh\n");
    a.chmod("/app/real.sh", 0o755);
    a.link("/app/real.sh", "/app/link.sh");
    await a.p.flush();

    const b = await openTab();
    const link = b.vfs.read("/app/link.sh");
    ok(link && link.kind === "symlink", "the link restores as a link, not a file");
    ok(link && link.target === "/app/real.sh", "…pointing at the original leaf");
    ok(
      modeOf(b.vfs, "/app/real.sh") === 0o755,
      "…and the target keeps its own execute bit rather than the link's",
    );
  }
} finally {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
}

console.log(
  "\nRESULT: " +
    (failed
      ? `FAIL (${failed})`
      : "PASS: restore reapplies the manifest's permission bits, so access(X_OK) agrees with stat()"),
);
process.exit(failed ? 1 : 0);
