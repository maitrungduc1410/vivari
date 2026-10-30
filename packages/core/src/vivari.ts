// The Vivari WebContainer instance — the SDK's main entry point.
//
//   import { Vivari } from "@vivari/core";
//   const vivari = await Vivari.boot();
//   await vivari.mount(tree);
//   const install = await vivari.spawn("npm", ["install"]);
//   await install.exit;
//   vivari.on("server-ready", (port, url) => (iframe.src = url));
//   await vivari.spawn("npm", ["run", "dev"]);

import { KernelBridge, TEARDOWN_MESSAGE, isCrossOriginIsolated } from "./bridge.js";
import { VivariError, VivariFsError, isFsErrorCode, toErrorCode } from "./errors.js";
import { FileSystemAPI, type FSWatcher } from "./fs.js";
import { mountTree } from "./mount.js";
import { VivariProcess } from "./process.js";
import type {
  BootOptions,
  ExportOptions,
  ExportResult,
  ExportedFile,
  FileSystemTree,
  KernelMessage,
  ListenerOptions,
  MountOptions,
  RestoreOptions,
  RestoreResult,
  SnapshotOptions,
  SpawnOptions,
  Unsubscribe,
  VivariEventMap,
  VivariListener,
  DepsOptions,
  EnsureDepsResult,
  ExportDepsResult,
} from "./types.js";

const DEFAULT_BOOT_TIMEOUT = 60_000;

// A failed snapshot/restore reply → the error the caller sees. A filesystem code
// keeps its path; anything else is ERR_UNKNOWN with the kernel's message.
function replyError(m: KernelMessage, syscall: string, path: string): VivariError {
  const code = toErrorCode(m.code);
  const message = (m.error as string) || `${syscall} failed: ${path}`;
  return isFsErrorCode(code) ? new VivariFsError(code, syscall, path, message) : new VivariError(code, message);
}

// Listeners are stored with their argument tuple erased. `never` as the rest type
// makes every VivariListener assignable here (contravariance), so this is the one
// place the per-event tuples are widened — the public on/off/once/emit signatures
// stay exact.
type AnyListener = (...args: never) => void;

export class Vivari {
  /** Async filesystem access to the VFS. */
  readonly fs: FileSystemAPI;
  /**
   * The low-level message bridge to the kernel worker.
   *
   * **Unstable — not covered by semver.** The kernel message vocabulary changes
   * with the runtime and nothing here is typed beyond `KernelMessage`. Use it to
   * build something this class cannot express yet (the studio IDE does), and
   * expect to fix up call sites on any release.
   */
  readonly internal: KernelBridge;

  private execSeq = 1;
  private readonly listeners = new Map<string, Set<AnyListener>>();
  private torndown = false;
  private fsChangeWatch: FSWatcher | null = null;

  private constructor(bridge: KernelBridge) {
    this.internal = bridge;
    this.fs = new FileSystemAPI(bridge);

    bridge.on("listen", (m: KernelMessage) => {
      const port = m.port as number;
      // Re-assert kernel-host ownership with the SW right before the preview
      // iframe loads, so an embedded (iframed) Vivari — or one whose SW was
      // revived and lost its in-memory host set — still gets preview HTTP routed
      // to this client instead of the top-level host document.
      bridge.announceKernelHost();
      this.emit("port", port, "open", bridge.previewUrlFor(port));
    });
    // The kernel only sends this once the port has actually answered a request,
    // which is why it — and not `listen` — drives `server-ready`.
    bridge.on("serving", (m: KernelMessage) => {
      const port = m.port as number;
      this.emit("server-ready", port, bridge.previewUrlFor(port));
    });
    bridge.on("connection", (m: KernelMessage) => {
      this.emit("connection", {
        port: m.port as number,
        remotePort: m.remotePort as number,
        pid: m.pid as number,
        remotePid: m.remotePid as number,
        remoteAncestors: m.remoteAncestors as number[],
      });
    });
    bridge.on("port-close", (m: KernelMessage) => {
      const port = m.port as number;
      this.emit("port", port, "close", bridge.previewUrlFor(port));
    });
    bridge.on("error", (m: KernelMessage) => {
      this.emit("error", new VivariError("ERR_WORKER", (m.message as string) || "kernel error"));
    });
  }

  /**
   * Boot a Vivari instance: spin up the kernel + workers + VFS and (unless
   * disabled) register the preview Service Worker. Requires a cross-origin
   * isolated page (COOP + COEP) so `SharedArrayBuffer` is available.
   *
   * Rejects — rather than hanging — if the page isn't isolated
   * (`ERR_NOT_ISOLATED`), the kernel worker fails to load (`ERR_WORKER`), the
   * kernel reports a boot failure (`ERR_BOOT_FAILED`), the timeout expires
   * (`ERR_BOOT_TIMEOUT`) or `options.signal` aborts (`ERR_ABORTED`).
   */
  static async boot(options: BootOptions = {}): Promise<Vivari> {
    if (!isCrossOriginIsolated()) {
      throw new VivariError(
        "ERR_NOT_ISOLATED",
        "Vivari requires a cross-origin isolated page (SharedArrayBuffer). " +
          "Serve your page with the headers `Cross-Origin-Opener-Policy: same-origin` " +
          "and `Cross-Origin-Embedder-Policy: require-corp`.",
      );
    }
    if (options.signal?.aborted) {
      throw new VivariError("ERR_ABORTED", "Vivari.boot() was aborted");
    }
    const bridge = new KernelBridge({
      workerName: options.workerName,
      previewOrigin: options.previewOrigin,
      previewWildcardDomain: options.previewWildcardDomain,
      previewWildcardTag: options.previewWildcardTag,
      previewPopout: options.previewPopout,
      documentIsolationPolicy: options.documentIsolationPolicy,
    });
    const vivari = new Vivari(bridge);

    const ready = new Promise<void>((resolve, reject) => {
      const timeoutMs = options.timeout ?? DEFAULT_BOOT_TIMEOUT;
      let settled = false;
      const finish = (err?: VivariError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        offReady();
        offError();
        offWorkerError();
        offTeardown();
        options.signal?.removeEventListener("abort", onAbort);
        if (err) {
          // Nothing usable came out of the boot, so don't leave the worker, the
          // Service Worker relay and the preview iframes behind.
          vivari.teardown();
          reject(err);
        } else {
          resolve();
        }
      };
      const onAbort = () => finish(new VivariError("ERR_ABORTED", "Vivari.boot() was aborted"));
      const timer = setTimeout(
        () =>
          finish(
            new VivariError(
              "ERR_BOOT_TIMEOUT",
              `Vivari.boot() did not complete within ${timeoutMs}ms. The kernel worker ` +
                "never reported ready — check that its chunk and the Wasm assets are served same-origin.",
            ),
          ),
        timeoutMs,
      );
      const offReady = bridge.on("ready", () => finish());
      const offError = bridge.on("error", (m: KernelMessage) =>
        finish(new VivariError("ERR_BOOT_FAILED", (m.message as string) || "kernel boot failed")),
      );
      const offWorkerError = bridge.onWorkerError((message) =>
        finish(new VivariError("ERR_WORKER", message)),
      );
      const offTeardown = bridge.on(TEARDOWN_MESSAGE, () =>
        finish(new VivariError("ERR_TORN_DOWN", "the Vivari instance was torn down while booting")),
      );
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
    // Observed synchronously: the Service Worker registration below can throw
    // before we reach the await, and an unobserved boot-timeout rejection would
    // otherwise surface as an unhandled rejection a minute later.
    const outcome = ready.then(
      () => undefined,
      (err: unknown) => err,
    );

    // The Service Worker registration is awaited before `init` so the preview
    // relay is in place.
    try {
      if (options.serviceWorkerUrl !== false) {
        await bridge.registerServiceWorker(
          typeof options.serviceWorkerUrl === "string" ? options.serviceWorkerUrl : undefined,
        );
        // Preview DevTools backend is opt-in for SDK embedders (see BootOptions.devtools):
        // it needs a same-origin /vv-devtools/chobitsu.js, which the studio hosts but a
        // bare embedder won't. The SW defaults it on (for the studio), so opt out here.
        bridge.setDevtoolsEnabled(options.devtools ?? false);
      }
      bridge.boot(options.compress ?? true, options.netRelay, options.depCache ?? true, {
        commands: options.commands,
        localhostSubdomains: options.localhostSubdomains,
        mirrorLane: options.mirrorLane,
        deferRestoreRoots: options.deferRestoreRoots,
        deferCacheFiles: options.deferCacheFiles,
        // Resolved here, against the page: the kernel worker's own base is its script URL.
        depCacheManifest: options.depCacheManifest
          ? new URL(options.depCacheManifest, globalThis.location?.href).href
          : undefined,
      });
    } catch (err) {
      // teardown() settles `ready` through the TEARDOWN_MESSAGE above, so this
      // drains rather than waiting out the timeout.
      vivari.teardown();
      await outcome;
      throw err;
    }
    const failure = await outcome;
    if (failure) throw failure;
    // `__vv.diag()` is installed by KernelBridge itself, not here — the studio builds
    // a bridge directly and never calls boot(), so hooking it here made the
    // diagnostic invisible in the one place a user actually is.
    return vivari;
  }

  /** Write a declarative file tree into the VFS, in a single batched round-trip. */
  async mount(tree: FileSystemTree, options: MountOptions = {}): Promise<void> {
    await mountTree(this.internal, tree, options.mountPoint ?? "/", options.signal);
  }

  /**
   * Read a directory tree back out of the VFS — a project snapshot for download,
   * a share link, or a hand-off to another instance. `node_modules` and `.git` are
   * always skipped.
   */
  async export(path = "/", options: ExportOptions = {}): Promise<ExportResult> {
    const m = await this.internal.request(
      "vv-read-tree",
      { root: path, exclude: options.exclude, strict: true },
      { signal: options.signal },
    );
    if (m.ok === false) {
      throw new VivariError("ERR_UNKNOWN", (m.error as string) || `export failed: ${path}`);
    }
    // The kernel's walk (shared with the studio's zip export) names the bytes
    // `bytes`; the public shape names them `contents`, like mount()'s tree.
    const files = (m.files as { path: string; bytes: Uint8Array }[] | undefined) ?? [];
    return {
      files: files.map((f): ExportedFile => ({ path: f.path, contents: f.bytes })),
      truncated: !!m.truncated,
    };
  }

  /**
   * Pack a directory, `node_modules` included, into opaque bytes that
   * {@link Vivari.restore} can unpack into this or another instance. Store them
   * (IndexedDB, Cache Storage, your own CDN) and a later session skips the install:
   * restoring is one unpack instead of a registry round-trip per package.
   *
   * The bytes are gzipped and their layout is private to Vivari. Treat them as a
   * blob; a snapshot is readable by the same or a later `@vivari/core`.
   */
  async snapshot(path = "/", options: SnapshotOptions = {}): Promise<Uint8Array> {
    const m = await this.internal.request(
      "vv-snapshot",
      { root: path, exclude: options.exclude },
      { signal: options.signal },
    );
    if (m.ok === false) throw replyError(m, "snapshot", path);
    return m.bytes as Uint8Array;
  }

  /**
   * Unpack bytes from {@link Vivari.snapshot} under `options.mountPoint` (default
   * `/`), overwriting files that exist and leaving other files alone. The bytes are
   * validated before anything is written, so damaged or foreign input rejects with
   * `EINVAL` and the filesystem is untouched.
   *
   * The buffer is transferred to the worker, not copied: after this call,
   * `snapshot` is detached and reads as empty. Pass `snapshot.slice()` to keep it.
   */
  async restore(snapshot: Uint8Array | ArrayBuffer, options: RestoreOptions = {}): Promise<RestoreResult> {
    const mountPoint = options.mountPoint ?? "/";
    const bytes = snapshot instanceof Uint8Array ? snapshot : new Uint8Array(snapshot);
    // Transfer only a buffer the view owns whole; otherwise copy the slice, so we
    // never detach bytes that belong to something else.
    const own = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
    const m = await this.internal.request(
      "vv-restore",
      { bytes: own, dir: mountPoint },
      { signal: options.signal, transfer: [own.buffer] },
    );
    if (m.ok === false) throw replyError(m, "restore", mountPoint);
    return { files: (m.files as number) | 0, entries: (m.entries as number) | 0 };
  }

  /**
   * Make sure `dir/node_modules` is there before you run anything in `dir`. If it
   * is missing, the dependency cache is tried for the project's lockfile (then
   * `package.json`), and on a miss the snapshots listed in
   * {@link BootOptions.depCacheManifest} and Vivari's own. Nothing is installed:
   * on `"missing"`, run the package manager yourself.
   *
   * With `depCache: false` the cache and the manifests are off, so this only tells
   * `"present"` from `"missing"`.
   */
  async ensureDeps(dir: string, options: DepsOptions = {}): Promise<EnsureDepsResult> {
    const m = await this.internal.request("vv-ensure-deps", { dir }, { signal: options.signal });
    if (m.ok === false) throw replyError(m, "ensureDeps", dir);
    return { status: m.present ? "present" : m.restored ? "restored" : "missing" };
  }

  /**
   * Pack `dir/node_modules` for a {@link BootOptions.depCacheManifest}, with the
   * keys a later boot will look it up under. Run it once, after an install you want
   * to pin; host `snapshot` somewhere the page can fetch and list it under each key.
   * The keys are hashes of the lockfile and `package.json` as they are on disk now,
   * so a changed lockfile needs a new export.
   */
  async exportDeps(dir: string, options: DepsOptions = {}): Promise<ExportDepsResult> {
    const m = await this.internal.request("vv-export-deps", { dir }, { signal: options.signal });
    if (m.ok === false) throw replyError(m, "exportDeps", dir);
    return {
      keys: (m.keys as string[]) ?? [],
      pm: String(m.pm || "npm"),
      snapshot: m.bytes as Uint8Array,
      files: (m.files as number) | 0,
      entries: (m.entries as number) | 0,
    };
  }

  /**
   * Run a command in the VM, streaming its stdio. Rejects with
   * `ERR_COMMAND_NOT_FOUND` if the command can't be launched, rather than handing
   * back a process that silently exits 127 with no output.
   */
  async spawn(
    command: string,
    args: string[] = [],
    options: SpawnOptions = {},
  ): Promise<VivariProcess> {
    if (options.signal?.aborted) {
      throw new VivariError("ERR_ABORTED", `${command}: aborted before launch`);
    }
    const proc = new VivariProcess(this.internal, this.execSeq++, command, args, options);
    await proc.started;
    return proc;
  }

  /**
   * Preview URL for an in-VM port (see also the `server-ready` event).
   * `pathAndQuery` addresses a path inside that server; it defaults to `/`.
   */
  previewUrl(port: number, pathAndQuery = "/"): string {
    return this.internal.previewUrlFor(port, pathAndQuery);
  }

  /**
   * Route the HMR / SSE tunnel to a preview `<iframe>`. A dev server's inbound
   * WebSocket frames arrive on the kernel and have to be delivered into the frame,
   * or Vite HMR never gets past "connecting…". Returns a detach function.
   */
  attachPreview(frame: HTMLIFrameElement): Unsubscribe {
    const relay = (type: "vv-ws" | "vv-sse") =>
      this.internal.on(type, (m: KernelMessage) => {
        const win = frame.contentWindow;
        const msg = (m as { msg?: Record<string, unknown> }).msg;
        // The frame's shim ignores frames for connIds it doesn't own, so a page
        // with several previews can attach each one without cross-talk.
        if (win && msg) win.postMessage({ ...msg, type, dir: "in" }, "*");
      });
    const offWs = relay("vv-ws");
    const offSse = relay("vv-sse");
    return () => {
      offWs();
      offSse();
    };
  }

  /** Subscribe to a lifecycle event. Returns an unsubscribe function. */
  on<E extends keyof VivariEventMap>(
    event: E,
    listener: VivariListener<E>,
    options: ListenerOptions = {},
  ): Unsubscribe {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener as AnyListener);
    this.syncFsChangeWatch();
    const off = () => {
      set.delete(listener as AnyListener);
      this.syncFsChangeWatch();
      options.signal?.removeEventListener("abort", off);
    };
    if (options.signal?.aborted) off();
    else options.signal?.addEventListener("abort", off, { once: true });
    return off;
  }

  /** Unsubscribe a listener registered with {@link on}. */
  off<E extends keyof VivariEventMap>(event: E, listener: VivariListener<E>): void {
    this.listeners.get(event)?.delete(listener as AnyListener);
    this.syncFsChangeWatch();
  }

  // "fs-change" is a root watch held only while someone listens, so an instance
  // nobody asks about pays nothing for an install's thousands of writes.
  private syncFsChangeWatch(): void {
    const want = !this.torndown && (this.listeners.get("fs-change")?.size ?? 0) > 0;
    if (want && !this.fsChangeWatch) {
      this.fsChangeWatch = this.fs.watch("/", (event) => this.emit("fs-change", event));
    } else if (!want && this.fsChangeWatch) {
      this.fsChangeWatch.close();
      this.fsChangeWatch = null;
    }
  }

  /**
   * Resolve with the next occurrence of `event`, as its listener argument tuple:
   *
   *   const [port, url] = await vivari.once("server-ready");
   *
   * Rejects with `ERR_ABORTED` if the signal aborts, and with `ERR_TORN_DOWN` if
   * the instance is torn down while waiting.
   */
  once<E extends keyof VivariEventMap>(
    event: E,
    options: ListenerOptions = {},
  ): Promise<VivariEventMap[E]> {
    return new Promise((resolve, reject) => {
      const settle = (err?: VivariError, args?: VivariEventMap[E]) => {
        off();
        offTeardown();
        options.signal?.removeEventListener("abort", onAbort);
        if (err) reject(err);
        else resolve(args as VivariEventMap[E]);
      };
      const onAbort = () => settle(new VivariError("ERR_ABORTED", `once(${event}): aborted`));
      const off = this.on(event, ((...args: VivariEventMap[E]) =>
        settle(undefined, args)) as VivariListener<E>);
      const offTeardown = this.internal.on(TEARDOWN_MESSAGE, () =>
        settle(new VivariError("ERR_TORN_DOWN", `once(${event}): the Vivari instance was torn down`)),
      );
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Has {@link teardown} been called? */
  get destroyed(): boolean {
    return this.torndown;
  }

  /**
   * Tear down the instance and free the workers/VFS it owns. Idempotent.
   *
   * Everything in flight settles rather than hanging: pending `fs` calls reject
   * with `ERR_TORN_DOWN`, running processes close their output streams and resolve
   * `exit` with `-1`, and watchers close.
   */
  teardown(): void {
    if (this.torndown) return;
    this.torndown = true;
    this.internal.destroy();
    this.listeners.clear();
    this.fsChangeWatch = null; // closed by the teardown message
  }

  private emit<E extends keyof VivariEventMap>(event: E, ...args: VivariEventMap[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    // Copied: a listener may unsubscribe itself (or others) while we iterate.
    for (const listener of [...set]) (listener as VivariListener<E>)(...args);
  }
}
