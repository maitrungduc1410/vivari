// Public type surface for @vivari/core.

import type { VivariError } from "./errors.js";

/** A message posted between the page and the kernel worker. */
export interface KernelMessage {
  type: string;
  [key: string]: unknown;
}

/** Unsubscribe handle returned by every `on(...)`-style subscription. */
export type Unsubscribe = () => void;

/** Text encodings the VFS can decode to a string. Both spellings of UTF-8 work. */
export type Encoding = "utf-8" | "utf8";

/** A page's `Document-Isolation-Policy`, or `"none"` when it sends no such header. */
export type DocumentIsolationPolicy = "isolate-and-require-corp" | "isolate-and-credentialless" | "none";

/** Options for {@link Vivari.boot}. */
/** A {@link BootOptions.commands} entry that needs more than its source. */
export interface CommandDefinition {
  /** CommonJS source of the program. */
  source: string;
  /** Replace a built-in program of the same name. Default `false`. */
  override?: boolean;
}

export interface BootOptions {
  /**
   * Whole-file lazy compression in the VFS. On by default — it cuts the file
   * system worker's memory footprint by ~70 % for a large `node_modules`. Set to
   * `false` to trade memory for a little less CPU.
   */
  compress?: boolean;
  /**
   * The dependency cache: after an install with a new lockfile, the kernel packs the
   * project's `node_modules` into OPFS (`vv-depcache/`, up to 512 MB) and restores it
   * when a later boot finds the same lockfile with no `node_modules`. On by default.
   * Set to `false` when the embedder restores `node_modules` itself: nothing is packed
   * or restored, and `vv-depcache/` is not created. A `vv-depcache/` an earlier boot
   * with the cache on left in OPFS stays where it is: turning the option off does not
   * delete it.
   */
  depCache?: boolean;
  /**
   * A dependency-cache manifest of your own, consulted before the built-in one when a
   * project has a lockfile and no `node_modules`. The shape is the one Vivari ships
   * (`vendor/depcache/index.json`): `{ "<key>": { "asset": "<url>", "bytes"?: n } }`,
   * where each key comes from {@link Vivari.exportDeps} and each asset is the
   * snapshot it returned, stored wherever you host files. Relative asset URLs resolve
   * against the manifest's URL; a relative manifest URL resolves against the page.
   * The assets must be fetchable from the page (same-origin, or CORS plus a
   * COEP-compatible `Cross-Origin-Resource-Policy`). A manifest or asset that cannot
   * be read is logged and the install runs as usual. Ignored when `depCache` is false.
   */
  depCacheManifest?: string;
  /**
   * Programs of your own to put on `/bin`, installed on every boot (`/bin` is rebuilt
   * each boot and is not persisted, so writing there yourself does not survive a
   * reload). Each maps a command name to CommonJS source, run like any `/bin`
   * program: `process.argv.slice(2)` holds its arguments. Reachable as `name` and as
   * `/bin/name` from the shell and from `child_process`.
   *
   * A name that is already a built-in (`sh`, `node`, `npm`, `grep`, ...) makes
   * `boot()` reject, because several of those carry behaviour other features depend
   * on. Pass `{ source, override: true }` to replace one on purpose.
   */
  commands?: Record<string, string | CommandDefinition>;
  /**
   * Who answers a `*.localhost` name (`app.localhost`, `my-app.localhost`) inside
   * the VM. `"vm"` (default): the VM's own loopback, like `localhost`. `"host"`: the
   * machine running the page, like any outside host, so `fetch`, `http`, `https`,
   * `tls.connect` and Python's HTTP clients reach a host dev server on
   * `https://<name>.localhost`. This is the usual way to serve a cross-origin
   * isolated page over HTTPS without DNS, and the page's own assets then live on
   * such a name.
   *
   * Plain `localhost`, `127.0.0.0/8` and `::1` stay the VM's either way: that is
   * where in-VM dev servers are reached. `"host"` reaches nothing the VM could not
   * already reach through the browser's fetch; only which names go there changes.
   */
  localhostSubdomains?: "vm" | "host";
  /**
   * URL of an OPTIONAL network relay (`ws://…` / `wss://…`). Off by default: the
   * VM's network is loopback-only and `net.connect()` to any other host is refused.
   * With a relay, an external dial becomes a TCP connection made by the relay, and
   * an in-VM `server.listen(port)` is also bound on the relay's host, so a browser
   * redirected to `http://localhost:<port>/callback` (the OAuth CLI flow), `curl`,
   * or any other client reaches the server running in the tab. The reference relay
   * is `scripts/net-relay.mjs` — a local agent bound to 127.0.0.1 that prints the
   * URL to pass here. From the guest, the relay's own machine is
   * `host.vivari.internal` (in-VM `127.0.0.1` stays the VM's loopback).
   *
   * **Trust.** The relay sees every byte of every outbound connection and can
   * open connections into any port the guest listens on. Pass only a relay you
   * (or your user) run and trust — never a value taken from the page URL or other
   * untrusted input without validating it; the studio and the basic example accept
   * `?net=` only for a loopback host for exactly this reason. The kernel accepts
   * inbound connections only on ports the relay confirmed it bound.
   */
  netRelay?: string;
  /**
   * **Opt-in** (default `false`): persist VFS file bodies through an append-only journal
   * in a dedicated worker instead of a per-file `createSyncAccessHandle → write → flush`
   * on the FS-worker thread. The FS thread then only appends to one journal handle; the
   * lane fsyncs the journal once per drain and rebuilds the per-path OPFS files
   * afterwards, so a per-file fsync is traded for **one journal fsync per drain** (the
   * speed win, measured at ~4 ms per 3 KiB file before and ~0.1 ms after). A tab crash is
   * safe either way; an OS/power loss can drop the last drain's bodies, where the direct
   * path fsynced each file. Only ONE tab
   * on the origin owns the journal (a Web Lock); every other tab — and any tab where the
   * lane cannot start (private mode, no worker support, a lane that hangs while taking
   * the lock) — falls back to the direct path. A journal left by a crashed tab is replayed
   * before the VFS restore, but the replay is guarded against newer direct-path writes:
   * a record is skipped when the mirror's index no longer lists its path or when the OPFS
   * body is newer than the record, and a boot that does not use the lane discards it.

   */
  mirrorLane?: boolean;
  /**
   * Project roots whose persisted files are NOT restored at boot. Anything under one
   * of these stays in the OPFS mirror (and in its index) but is left out of this
   * tab's VFS until the app asks for it with `bridge.restoreRoots([root])`, which
   * resolves with the number of entries replayed once they are readable. Use it when the origin holds many projects: a tab
   * then pays RAM and boot time only for the projects it opens, instead of every
   * project it *could* open. Paths outside the list restore exactly as before, and a
   * deferred path that is later written is mirrored like any other. A root is an
   * absolute VFS path and names a project directory; a trailing slash is ignored.
   */
  deferRestoreRoots?: readonly string[];
  /**
   * Leave package-manager cache bodies on OPFS at boot as well, and replay each one
   * the first time a syscall reads it. The caches are shared by every project on the
   * origin, so without this a tab carries the cache entries of projects it never
   * opens; with it, an install pays only for the tarballs it actually reads. The
   * cache's directories are still restored (so listing and stat-ing a cache directory
   * behave), and a deferred file is replayed exactly once, on demand — no hydrate call
   * is needed. Deleting one never replays it, and existence is answered from the
   * mirror's index.
   */
  deferCacheFiles?: boolean;
  /**
   * The preview Service Worker. It must be served **same-origin** at a scope that
   * covers the URLs you want proxied into the VM (default scope `/`). Pass a URL
   * string to override the default (`"/sw.js"`), or `false` to skip registration
   * entirely — do this if you don't need in-browser server previews.
   */
  serviceWorkerUrl?: string | false;
  /**
   * The `Document-Isolation-Policy` your page is served with (Chromium only), so the
   * preview Service Worker can put the same value on preview documents. A same-origin
   * preview whose policy differs from the page's lands in another agent cluster, and
   * reading its `contentWindow.location` then throws. Pass `"none"` if the page sends
   * no such header. Left unset, the Service Worker learns the value by sending a
   * `HEAD` to the page's URL (query and fragment dropped), which needs that `HEAD` to
   * answer with the same header and without a redirect. The Service Worker keeps one
   * value per origin, so every page on the origin that boots Vivari should agree.
   */
  documentIsolationPolicy?: DocumentIsolationPolicy;
  /**
   * Serve previews from a **separate origin** for isolation (mode B). When set to
   * another origin (e.g. `"https://vivari-preview.pages.dev"`), the preview
   * Service Worker + a hidden bridge document are hosted there and the kernel is
   * reached over a persistent `MessagePort` instead of the same-origin
   * `findKernelClient()` path. That origin must serve `sw.js` + `__vv-bridge.html`
   * (+ `vv-devtools/chobitsu.js` if DevTools are on) with `COEP: credentialless`,
   * `CORP: cross-origin`, and `Service-Worker-Allowed: /`. Leave unset (the
   * default) to run previews same-origin with the IDE (mode A).
   */
  previewOrigin?: string;
  /**
   * Serve **each in-VM port from its own origin** (mode C, wildcard) — e.g.
   * `<token>--5173.vivari.run` and `<token>--3000.vivari.run`. Set
   * this to the **base domain** you control (e.g. `"vivari.run"`); Vivari
   * composes `<token>--<port>.<domain>` per port with a random per-boot
   * `<token>`. This isolates IDE↔preview **and** preview↔preview and matches real
   * `localhost:<port>` web-platform semantics. Because those hosts are subdomains
   * of the same base domain as the IDE, the isolated pop-out is **gate-free**
   * (same-site) — use a *different* base domain for max cross-site isolation.
   *
   * On a base domain **dedicated** to Vivari the route is simply `*.<domain>/*`.
   * If the domain also serves other apps, set {@link previewWildcardTag} so the
   * route can stay narrow.
   *
   * Requires wildcard infra: a proxied `*` DNS record and a Cloudflare Worker on
   * `*.<domain>/*` serving `sw.js` + `__vv-bridge.html` +
   * `__vv-preview-boot.html` (+ `vv-devtools/chobitsu.js`) with `COEP:
   * credentialless`, `CORP: cross-origin`, `Service-Worker-Allowed: /`. Takes
   * precedence over {@link previewOrigin} when both are set. Leave unset for mode A/B.
   */
  previewWildcardDomain?: string;
  /**
   * Optional hostname **suffix** tag for wildcard preview origins (mode C).
   * Unset by default: hosts are `<token>--<port>.<domain>` and the Cloudflare
   * route is `*.<domain>/*`, which is what you want on a base domain dedicated to
   * Vivari. Set it (e.g. `"vv"`) when the domain **also serves other apps**: hosts
   * become `<token>--<port>-vv.<domain>` and the route `*-vv.<domain>/*` matches
   * only Vivari preview hosts. It must be a SUFFIX, not a prefix, because
   * Cloudflare routes only allow the `*` wildcard at the **start** of the hostname.
   *
   * `sw.js` and `worker/src/index.js` accept any tag without changes, but the
   * Cloudflare **route** must match whatever you pick.
   */
  previewWildcardTag?: string;
  /**
   * How **"Open in new tab"** (a preview opened as its own top-level tab) behaves.
   * Only meaningful together with {@link previewOrigin} (mode B); with previews
   * running same-origin (mode A) a pop-out is always same-origin regardless. In
   * wildcard mode (C) a pop-out always opens on the per-port origin (isolated).
   *
   * - `"same-origin"` (default): the pop-out opens on the **IDE origin** and
   *   proxies through the same-origin Service Worker. It reaches the kernel with
   *   zero friction, at the cost of not being isolated from the IDE. Best when you
   *   run your own trusted code.
   * - `"isolated"`: the pop-out opens on the **preview origin** so it can't touch
   *   IDE storage/OPFS. Because a standalone cross-site tab lives in a different
   *   browser storage partition than the editor tab, it can only auto-connect when
   *   storage is unpartitioned; otherwise it shows a one-time "connect this tab"
   *   gate (Storage Access) — the same trade-off StackBlitz makes. Prefer this when
   *   previews may run untrusted code.
   *
   * The **embedded** preview stays isolated on the preview origin in both cases.
   */
  previewPopout?: "same-origin" | "isolated";
  /** Name shown for the kernel Worker in DevTools. Default: `"Vivari Kernel"`. */
  workerName?: string;
  /**
   * Inject Vivari's in-preview DevTools backend (chobitsu + CDP) into preview
   * pages. Off by default — enable only if you self-host `/vv-devtools/chobitsu.js`
   * same-origin, otherwise every preview would 404 on that script.
   */
  devtools?: boolean;
  /**
   * How long to wait for the kernel to report `ready` before giving up, in ms.
   * Default 60 000. On expiry `boot()` rejects with `ERR_BOOT_TIMEOUT` and tears
   * down the half-built instance rather than leaving the caller pending forever.
   */
  timeout?: number;
  /** Abort the boot. The returned promise rejects with `ERR_ABORTED`. */
  signal?: AbortSignal;
}

/** A recursive description of files/directories to write into the VFS. */
export interface FileSystemTree {
  [name: string]: FileNode | DirectoryNode;
}

export interface FileNode {
  file: {
    /** UTF-8 text or raw bytes. */
    contents: string | Uint8Array;
  };
}

export interface DirectoryNode {
  directory: FileSystemTree;
}

/** One entry returned by {@link FileSystemAPI.readdir} with `withFileTypes`. */
export interface DirEnt {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
}

/** Metadata for one VFS entry, in the shape of a Node `fs.Stats` subset. */
export interface Stats {
  /** Size in bytes for a file; the child count for a directory. */
  size: number;
  /** Last modification time, ms since the epoch. */
  mtimeMs: number;
  /** POSIX mode bits, as recorded by the VFS. */
  mode: number;
  /** Inode id. Stable across different paths to the same entry (e.g. hard links). */
  ino: number;
  isDirectory(): boolean;
  isFile(): boolean;
}

/**
 * Why a watched path fired. Mirrors Node's `fs.watch` vocabulary: `"rename"` for a
 * directory entry appearing/disappearing/moving, `"change"` for contents edited in
 * place.
 */
export type FsChangeKind = "rename" | "change";

/** One filesystem change notification. */
export interface FsChangeEvent {
  kind: FsChangeKind;
  /** Absolute VFS path of the entry that changed. */
  path: string;
}

/** A TCP connection between two processes in the VM. */
export interface ConnectionEvent {
  /** The port the server accepted the connection on. */
  port: number;
  /**
   * The server's `socket.remotePort`. No other connection reported by this event has
   * it while this one is open, so `remotePort` identifies the connection here.
   *
   * It is NOT unique among every socket in the VM: a connection a process makes to
   * itself is numbered by that process from a lower range and never reaches this
   * event, and a connection relayed in from outside carries its real peer's port.
   * The pair (`remoteAddress`, `remotePort`) is what a server can treat as unique,
   * as on a real host.
   */
  remotePort: number;
  /** The server process. */
  pid: number;
  /** The client process. */
  remotePid: number;
  /**
   * The client's parent, its parent's parent, and so on, nearest first.
   *
   * Only ancestors still running: the walk stops at the first one that has already
   * exited, so the chain may be shorter than the real one. `[]` means the client's
   * parent is gone, not that it had none.
   */
  remoteAncestors: number[];
}

/** Options for {@link FileSystemAPI.watch}. */
export interface WatchOptions {
  /**
   * Also report changes below `path`. Default `true` — the kernel reports the exact
   * path that changed, so a non-recursive watch is a prefix filter on top.
   */
  recursive?: boolean;
  /** Stop watching when the signal aborts. Equivalent to calling `close()`. */
  signal?: AbortSignal;
}

/** Options accepted by the read/write methods on {@link FileSystemAPI}. */
export interface FsOperationOptions {
  signal?: AbortSignal;
}

/** Options for {@link FileSystemAPI.flush}. */
export interface FlushOptions extends FsOperationOptions {
  /**
   * Also wait for package-manager cache files (npm/yarn/pnpm/corepack). Default
   * `false`: after a cold install these can take minutes to drain.
   */
  includeCache?: boolean;
}

/** What {@link FileSystemAPI.flush} put on disk. */
export interface FlushResult {
  /** `false` when this instance has no persistence: nothing survives a reload. */
  persisted: boolean;
  /** Files written to OPFS while the flush ran. */
  files: number;
  /** Bytes of those files. */
  bytes: number;
  /** Cache files still queued (left for later unless `includeCache` was set). */
  cachePending: number;
}

/** Options for {@link Vivari.mount}. */
export interface MountOptions {
  /** Directory to write the tree into. Default `"/"`. */
  mountPoint?: string;
  signal?: AbortSignal;
}

/** Options for {@link Vivari.export}. */
export interface ExportOptions {
  /**
   * Directory names to skip anywhere in the tree, on top of the always-excluded
   * `node_modules` and `.git`.
   */
  exclude?: string[];
  signal?: AbortSignal;
}

/** One file in an {@link ExportResult}, with a path relative to the exported root. */
export interface ExportedFile {
  path: string;
  contents: Uint8Array;
}

/** The result of {@link Vivari.export}. */
export interface ExportResult {
  files: ExportedFile[];
  /**
   * True when the walk hit the kernel's file-count or total-byte cap and stopped
   * early, so `files` is a prefix of the tree rather than all of it.
   */
  truncated: boolean;
}

/** Options for {@link Vivari.snapshot}. */
export interface SnapshotOptions {
  /**
   * Entry names to leave out, matched at any depth (`[".git", "dist"]`). Nothing
   * is excluded by default: `node_modules` is usually the reason to snapshot.
   */
  exclude?: string[];
  signal?: AbortSignal;
}

/** Options for {@link Vivari.restore}. */
export interface RestoreOptions {
  /** Directory to unpack into. Defaults to `/`. Created if missing. */
  mountPoint?: string;
  signal?: AbortSignal;
}

/** What {@link Vivari.restore} wrote. */
export interface RestoreResult {
  /** Files written (directories and symlinks are not counted). */
  files: number;
  /** Every entry written: files, directories and symlinks. */
  entries: number;
}

/** Options for {@link Vivari.ensureDeps} and {@link Vivari.exportDeps}. */
export interface DepsOptions {
  signal?: AbortSignal;
}

/** What {@link Vivari.ensureDeps} found or did. */
export interface EnsureDepsResult {
  /**
   * `"present"`: `node_modules` was already there, nothing was done.
   * `"restored"`: it was restored from the dependency cache or a manifest snapshot.
   * `"missing"`: nothing matched this project's lockfile; run the install.
   */
  status: "present" | "restored" | "missing";
}

/** What {@link Vivari.exportDeps} packed. */
export interface ExportDepsResult {
  /**
   * The keys a later boot looks this project up under: the lockfile's hash first,
   * then the `package.json` one (so a copy of the project that has no lockfile yet
   * also hits). List the snapshot under each in a {@link BootOptions.depCacheManifest}.
   */
  keys: string[];
  /** The package manager the keys were computed for, read from the lockfile on disk. */
  pm: string;
  /** `node_modules`, packed. Opaque, gzipped; host it as the manifest's asset. */
  snapshot: Uint8Array;
  /** Files packed (directories and symlinks are not counted). */
  files: number;
  /** Every entry packed. */
  entries: number;
}

/** Options for {@link Vivari.spawn}. */
export interface SpawnOptions {
  /** Working directory for the process. Defaults to the VM root (or active project). */
  cwd?: string;
  /** Extra environment variables, merged over Vivari's package-manager-friendly defaults. */
  env?: Record<string, string>;
  /**
   * Kill the process when the signal aborts. An already-aborted signal makes
   * `spawn()` reject with `ERR_ABORTED` without launching anything.
   */
  signal?: AbortSignal;
  /**
   * The size of the terminal you render this process into. The process (and
   * anything it spawns) sees it as `process.stdout.columns` / `rows` from its
   * first line; change it later with {@link VivariProcess.resize}. Without it a
   * process reports 80x24.
   */
  terminal?: TerminalSize;
}

/** A terminal size in character cells. */
export interface TerminalSize {
  cols: number;
  rows: number;
}

/** Whether a port started or stopped being served inside the VM. */
export type PortKind = "open" | "close";

/**
 * The events {@link Vivari.on} can deliver, as listener argument tuples.
 *
 * - `server-ready` — a server is listening **and has answered a request**. Dev
 *   servers bind, close and rebind several times while starting, so this fires
 *   only once the port really serves; point an iframe at `url` here.
 * - `port` — the raw bind/unbind, with no serving check. Fires before
 *   `server-ready` for the same port, and again with `"close"` when it goes away.
 * - `fs-change` — something under the VFS changed, whoever changed it (the page
 *   or a process in the VM). Backed by a watch on `/` that runs only while a
 *   listener is attached. Coalesce these; a single install fires thousands.
 * - `connection` — a process opened a TCP connection to a server in another.
 *   Fires before either end can send anything, so it arrives ahead of any output
 *   the server prints about the connection.
 * - `error` — an unrecoverable kernel error.
 */
export interface VivariEventMap {
  "server-ready": [port: number, url: string];
  port: [port: number, kind: PortKind, url: string];
  "fs-change": [event: FsChangeEvent];
  connection: [event: ConnectionEvent];
  error: [error: VivariError];
}

/** The listener signature for one {@link VivariEventMap} event. */
export type VivariListener<E extends keyof VivariEventMap> = (...args: VivariEventMap[E]) => void;

/** Fired when a server inside the VM starts listening and its preview is reachable. */
export type ServerReadyListener = VivariListener<"server-ready">;

/** Fired when a port opens/closes inside the VM. */
export type PortListener = VivariListener<"port">;

/** Fired when the VFS changes. */
export type FsChangeListener = VivariListener<"fs-change">;

/** Fired when a process connects to a TCP server in another process. */
export type ConnectionListener = VivariListener<"connection">;

/** Fired on unrecoverable kernel errors. */
export type ErrorListener = VivariListener<"error">;

/** Options accepted by {@link Vivari.on} / {@link Vivari.once}. */
export interface ListenerOptions {
  /** Unsubscribe when the signal aborts. */
  signal?: AbortSignal;
}
