// internalBinding('tcp_wrap' | 'stream_wrap' | 'uv' | 'pipe_wrap' | 'cares_wrap')
// — the socket layer beneath Node's real lib/net.js (Phase 2 #7).
//
// Node's net sits on native libuv handles (TCP) that expose the "StreamBase"
// contract consumed by internal/stream_base_commons: writeBuffer/write*String/
// writev + readStart/readStop + an `onread` callback driven through a shared
// `streamBaseState` array, plus listen/connect/onconnection for servers.
//
// We implement that contract as an **in-process loopback**: a module-level
// `port -> serverHandle` registry lets a TCP handle `connect()` to a `listen()`ing
// handle in the SAME VM, producing a linked pair of endpoints whose writes appear
// as the peer's reads. This is exactly what a preview/loopback server needs; it
// runs Node's unmodified lib/net.js end-to-end.
//
// Cross-VM reachability (Phase 2 #8 stage 2): `listen()` also registers the port
// with the kernel (syscalls.listen) so external requests — the browser preview
// arriving via the Service Worker, or tests calling kernel.handleHttpRequest —
// are routed to this process. The runtime's `doNet` then replays each request
// through a real http client into this same server over the in-process loopback.
// The same-process loopback `connect()` never touches the kernel; that kernel
// registration is purely the "who owns this port" routing table.
//
// Cross-PROCESS TCP loopback: when a `connect()` targets a port that ISN'T served
// in this process, another in-VM process may own it — e.g. Nuxt/Nitro's dev
// server on :3000 reverse-proxies to its SSR worker on an ephemeral port in a
// DIFFERENT process. We reach it by riding the exact same kernel byte-relay the
// Pipe class uses for cross-process UNIX sockets, keyed by a synthetic per-port
// path (`tcpXKey`). So `listen()` also registers that key with the kernel's pipe
// listener table, and a cross-process `connect()` resolves it to a relayed
// connection whose bytes flow as `pipe-*` messages by connId (see dispatchPipe).
//
// One process === one worker, so a per-binding registry is correctly per-process.

import { isIPv4, isIPv6, parseIPv6 } from "./ip.js";
import { UV_CODES, errname, getErrorMap } from "./uv-errors.js";

export function createNetBindings({ process, liveness, syscalls, netServers, pipeBridge, queueClose, localhostSubdomains = "vm" } = {}) {
  const nextTick = (fn, ...args) => process.nextTick(fn, ...args);
  // A handle's close callback must NOT run on the nextTick queue.
  //
  // In libuv it is a close-phase callback, which is a later phase of the loop, and
  // lib/net.js depends on that gap: `Socket.prototype._destroy` calls
  // `handle.close(cb2)` and then `cb(exception)` synchronously, leaving the stream
  // to emit `error` on a tick of its own. Scheduling cb2 with nextTick queued it
  // BEFORE that one, so a socket emitted `close` and then `error` — the reverse of
  // every other Node.
  //
  // For a plain `net.connect` that inversion is invisible: the test listens for
  // both events and only reads the code. It is `lib/http.js` that cannot survive
  // it. `socketCloseListener` treats a close with no error yet recorded as the
  // server hanging up, so a refused connection reported `ECONNRESET: socket hang
  // up` and then, a phase later, the real `ECONNREFUSED` — two `error` events on
  // one request, the first one wrong.
  //
  // The loop now HAS a close phase (see queueClose in runtime/loop.js), so that is
  // the first choice. setImmediate is the fallback and remains correct: it is the
  // check phase rather than the close phase (libuv runs close callbacks just after
  // it), but the property lib/net.js relies on is only that the tick queue drains
  // first. It matters that the last resort is not nextTick — two probes build the
  // module graph with no loop to hand us, and a fallback that reinstated the tick
  // would bring the bug back silently in the one configuration nothing gates.
  const closePhase =
    typeof queueClose === "function"
      ? queueClose
      : typeof setImmediate === "function"
        ? (fn) => setImmediate(fn)
        : (fn) => nextTick(fn);
  const buf = () => globalThis.Buffer; // real Buffer is installed before sockets run

  // Event-loop liveness: a listening server or an open connected socket keeps the
  // process alive (libuv "active handles"). We reflect that into the loop's
  // isAlive via a shared counter so a real net.Server behaves like Node's — the
  // loop stays up between requests and exits once servers/sockets close.
  const live = liveness || { active: 0 };
  // Node's names for these handles, which process.getActiveResourcesInfo() reports
  // from `live.types` (runtime/index.js countResource).
  const resourceName = (h) =>
    h instanceof TCP
      ? h.type === TCPConstants.SERVER ? "TCPServerWrap" : "TCPSocketWrap"
      : h.type === PipeConstants.SERVER ? "PipeServerWrap" : "PipeWrap";
  const recount = (h) => {
    const on = !!h._live && h._refed && !h._closed;
    if (on === h._counted) return;
    h._counted = on;
    live.active += on ? 1 : -1;
    const types = live.types || (live.types = new Map());
    const name = resourceName(h);
    const n = (types.get(name) || 0) + (on ? 1 : -1);
    if (n > 0) types.set(name, n);
    else types.delete(name);
  };

  // ---- uv: error constants (Linux errno-negated, matching libuv) ------------
  // The table itself lives in ./uv-errors.js, shared with the fs binding.
  const uv = { ...UV_CODES, errname, getErrorMap };

  // ---- stream_wrap: the shared read/write scratch state ----------------------
  const kReadBytesOrError = 0;
  const kArrayBufferOffset = 1;
  const kBytesWritten = 2;
  const kLastWriteWasAsync = 3;
  // Node 26: the error of a write that failed after being queued. Loopback
  // writes never fail that way, so it stays 0.
  const kLastWriteErr = 4;
  const streamBaseState = [0, 0, 0, 0, 0]; // indexable like Node's AliasedArray

  // Request wrappers: plain carriers whose props net/stream_base_commons set.
  class WriteWrap {}
  class ShutdownWrap {}

  const stream_wrap = {
    WriteWrap,
    ShutdownWrap,
    streamBaseState,
    kReadBytesOrError,
    kArrayBufferOffset,
    kBytesWritten,
    kLastWriteWasAsync,
    kLastWriteErr,
  };

  // ---- tcp_wrap: the loopback TCP handle ------------------------------------
  const TCPConstants = { SOCKET: 0, SERVER: 1, UV_TCP_IPV6ONLY: 1, UV_TCP_REUSEPORT: 2 };
  const listeners = new Map(); // port -> server TCP handle
  // Below the kernel's CROSS_PROCESS_PORT_MIN-MAX (49152-65535), so a
  // connection made inside this process never shares a port with one that
  // came through the kernel.
  //
  // This range is IANA's "registered" range, not its "dynamic" one (49152+), and
  // `listen(0)` draws from it too — so an ephemeral LISTENER can now sit on a port
  // some service has a registered name for (33060 is mysqlx, 32768 is filenet-tms),
  // and an app that binds 0 and later binds that number explicitly gets EADDRINUSE
  // from itself. Linux's own default ephemeral range starts at 32768 and has the
  // same overlap, so this matches the host rather than IANA; the ordering below
  // 49152 is what buys the guarantee above, and that is worth more here.
  const IN_PROCESS_PORT_MIN = 32768;
  const IN_PROCESS_PORT_MAX = 49151;
  let ephemeral = IN_PROCESS_PORT_MIN - 1;
  const allocPort = () => {
    do {
      ephemeral = ephemeral >= IN_PROCESS_PORT_MAX ? IN_PROCESS_PORT_MIN : ephemeral + 1;
    } while (listeners.has(ephemeral));
    return ephemeral;
  };
  // Synthetic pipe path a TCP port is advertised under for CROSS-PROCESS dials.
  // The NUL prefix keeps it out of the real socket-path namespace (tools bind
  // `/tmp/*.sock`), so it can never collide with a genuine UNIX socket.
  const tcpXKey = (port) => "\u0000oc-tcp:" + (port >>> 0);
  // The kernel's synthetic path for an EXTERNAL dial through its optional network
  // relay (kernel.js EGRESS_PREFIX). Port first: the host may itself contain ':'.
  const egressKey = (host, port) => "\u0000oc-egress:" + (port >>> 0) + ":" + host;

  // Whether `twin` may listen on the port `holder` serves, as a real host allows: once
  // per address family. A `::` bind without ipv6Only is dual-stack, so it holds the
  // IPv4 side of the port as well.
  const otherFamily = (holder, twin) => {
    if (!holder || holder._closed || holder._family === twin._family) return false;
    if (holder._twin && !holder._twin._closed) return false;
    const v6 = holder._family === "IPv6" ? holder : twin;
    return v6._localAddress !== "::" || v6._ipv6Only;
  };

  // ---- who is a legitimate connect() destination? ---------------------------
  // The virtual network is loopback-only: `listen()` registers a PORT, and
  // connect() finds a server by port. That is correct for every in-VM dial, but
  // it used to be the ONLY thing connect() looked at — and lib/dns.js resolves
  // every hostname to 127.0.0.1 (deliberately, so `net.connect(p,'localhost')`
  // works), so `net.connect(3000, 'api.example.com')` arrived here as
  // "127.0.0.1":3000 and was quietly served by whatever in-VM dev server owned
  // :3000. Connecting successfully to the WRONG machine is the worst outcome
  // available: the caller gets a 200 from the wrong service and the mistake
  // surfaces nowhere near its cause. So the destination is now checked, and
  // anything genuinely external fails instead of being retargeted.
  const isLoopbackAddress = (addr) => {
    if (!addr) return true; // no address → lib/net.js's 'localhost' default
    const a = String(addr).toLowerCase();
    if (a.startsWith("::ffff:")) return isLoopbackAddress(a.slice(7)); // v4-mapped
    // 0.0.0.0 / :: are the unspecified addresses; connecting to them means
    // "this host" (and servers commonly bind there, then dial themselves).
    return a === "::1" || a === "::" || a === "0.0.0.0" || /^127\./.test(a);
  };
  // Which rule makes `host` this machine, or null when none does. The rule is
  // returned rather than a boolean so an error can name it: "is inside the VM"
  // alone sent an embedder (#80) checking certificates on a host server the VM
  // never dialled.
  //
  // `*.localhost` is the VM's by default, and the host's under
  // BootOptions.localhostSubdomains = "host". Nothing in the VM listens on such a
  // name (listen() takes a port, and frameworks print plain `localhost`), while a
  // host dev server on https://<name>.localhost is a common way to get a secure
  // context without DNS. Plain `localhost` and the loopback literals stay the VM's
  // in both modes: that is where every in-VM dev server is reached.
  const subdomainsAreLocal = localhostSubdomains !== "host";
  const localRule = (host) => {
    const h = String(host).toLowerCase().replace(/\.$/, "");
    if (h === "" || h === "localhost") return "localhost";
    if (h.endsWith(".localhost")) return subdomainsAreLocal ? "*.localhost" : null;
    // "vivari" mirrors builtins/os.js's hostname() — a program that dials
    // os.hostname() is dialling itself.
    if (h === "vivari") return "os.hostname()";
    // lib/net.js only populates `_host` when the host wasn't already an IP, so
    // this shouldn't trigger — but a caller reaching the binding directly can
    // still put a literal here, and a loopback literal is a loopback literal.
    return isLoopbackAddress(h) ? "a loopback address" : null;
  };
  const isLocalHostname = (host) => localRule(host) !== null;
  // For error messages: why `host` is the VM's, and, when the *.localhost rule is
  // the reason, how an embedder sends those names to the host instead.
  const explainLocalDestination = Object.assign(
    (host) => {
      const rule = localRule(host);
      return rule ? `${host} is inside the VM (it matches ${rule})` : `${host} is inside the VM`;
    },
    {
      hint: (host) =>
        localRule(host) === "*.localhost"
          ? ` If ${host} is a server on the host machine, boot Vivari with localhostSubdomains: "host" ` +
            `so *.localhost names go to the host instead.`
          : "",
    },
  );
  // The hostname the caller actually asked for, or null when it dialled an IP.
  // lib/net.js runs dns.lookup FIRST and hands connect() the resolved address,
  // stashing the original on the Socket as `_host` (null for an IP literal) and
  // the Socket on the handle under `owner_symbol`. That symbol is minted in
  // internal/async_hooks.js, which the bindings layer has no way to require, so
  // it is found by description — once, then cached.
  let ownerSymbol = null;
  const requestedHost = (handle) => {
    let sym = ownerSymbol;
    // Re-probe (rather than caching a miss) when the cached symbol isn't on this
    // handle: a bare TCP handle driven without a net.Socket has no owner at all,
    // and caching that miss would blind every later connect().
    if (!sym || handle[sym] === undefined) {
      sym = Object.getOwnPropertySymbols(handle).find((s) => s.description === "owner_symbol");
      if (!sym) return null;
      ownerSymbol = sym;
    }
    const socket = handle[sym];
    const host = socket && socket._host;
    return typeof host === "string" && host ? host : null;
  };

  const EOF = Symbol("EOF");

  const deliver = (handle) => {
    // Pump queued inbound chunks into the stream while it wants to read.
    while (handle.reading && handle._inbox.length && !handle._closed) {
      const item = handle._inbox[0];
      if (item === EOF || item.uvError) {
        handle._inbox.shift();
        streamBaseState[kReadBytesOrError] = item === EOF ? UV_CODES.UV_EOF : item.uvError;
        if (handle.onread) handle.onread.call(handle, undefined);
        return; // no more data after EOF or a read error
      }
      handle._inbox.shift();
      handle.bytesRead += item.byteLength;
      // A relay-backed endpoint tells the kernel each chunk has been taken in, which
      // is what lets the relay send more (relay→VM flow control, net-relay.js).
      // Handed over here, not on arrival: a guest that stops reading stops this
      // loop (readStop at the stream's highWaterMark), and so stops the relay.
      if (handle._ackReads && handle._xproc && pipeBridge && pipeBridge.postRaw) {
        pipeBridge.postRaw({ type: "pipe-read", connId: handle._connId, n: 1 });
      }
      streamBaseState[kReadBytesOrError] = item.byteLength;
      streamBaseState[kArrayBufferOffset] = item.byteOffset;
      // onStreamRead builds new FastBuffer(arrayBuffer, offset, nread); it may
      // set handle.reading = false (backpressure) which stops this loop.
      if (handle.onread) handle.onread.call(handle, item.buffer);
    }
  };

  const schedulePump = (handle) => {
    if (handle._pumpScheduled || handle._closed) return;
    handle._pumpScheduled = true;
    nextTick(() => {
      handle._pumpScheduled = false;
      deliver(handle);
    });
  };

  const enqueueToPeer = (peer, chunk) => {
    if (!peer || peer._closed) return;
    peer._inbox.push(chunk);
    schedulePump(peer);
  };

  const doWrite = (handle, req, bytes) => {
    // bytes: Uint8Array/Buffer view. Copy (caller may reuse it) and hand to peer.
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    streamBaseState[kBytesWritten] = copy.byteLength;
    streamBaseState[kLastWriteWasAsync] = 0; // loopback writes complete sync
    // Cross-process pipe endpoint: the peer lives in another process, so relay the
    // bytes through the kernel (postMessage) instead of the in-process inbox.
    if (handle._xproc) {
      if (pipeBridge && pipeBridge.postRaw && !handle._closed) {
        pipeBridge.postRaw({ type: "pipe-data", connId: handle._connId, chunk: copy });
      }
      return 0;
    }
    if (handle._peer && !handle._peer._closed) enqueueToPeer(handle._peer, copy);
    return 0;
  };

  class TCP {
    constructor(type) {
      this.type = type;
      this.reading = false;
      this.onread = null;
      this.onconnection = null;
      this._peer = null;
      this._inbox = [];
      this._closed = false;
      this._pumpScheduled = false;
      this._refed = true; // sockets/servers are ref'd by default (like libuv)
      this._live = false; // becomes true once listening or connected
      this._counted = false;
      this._kernelPort = null; // port registered with the kernel (servers only)
      this._kernelPipe = null; // synthetic pipe key for cross-process dials (servers)
      this._xproc = false; // true once this endpoint bridges to another process
      this._connId = 0; // kernel-assigned id of the cross-process connection
      this._pendingConnect = null; // { req, host } while a relayed dial awaits the relay
      this._ackReads = false; // relay-backed: ack each delivered chunk (pipe-read)
      this._localAddress = "0.0.0.0";
      this._localPort = 0;
      this._remoteAddress = "";
      this._remotePort = 0;
      this._family = "IPv4";
      this._ipv6Only = false;
      this._twin = null; // a server on this port in the other address family (see listen)
      this.bytesRead = 0;
      this.writeQueueSize = 0;
    }

    bind(address, port) {
      this._localAddress = address;
      this._localPort = port >>> 0;
      return 0;
    }
    bind6(address, port, flags) {
      this._family = "IPv6";
      this._ipv6Only = ((flags >>> 0) & TCPConstants.UV_TCP_IPV6ONLY) !== 0;
      return this.bind(address, port);
    }

    listen(/* backlog */) {
      const wasEphemeral = this._localPort === 0;
      if (!wasEphemeral && listeners.has(this._localPort)) {
        // A real host lets one port be bound once per address family: 127.0.0.1 and ::1
        // are different sockets. devframe (Nuxt DevTools) listens on `localhost` and then
        // binds that port on the other loopback address too, and failed here with
        // EADDRINUSE. The virtual network finds a server by port alone, so the second
        // handle is accepted without registering: every dial to the port keeps reaching
        // the first one, which is what such a twin forwards its traffic to anyway.
        const holder = listeners.get(this._localPort);
        if (!otherFamily(holder, this)) return UV_CODES.UV_EADDRINUSE;
        holder._twin = this;
        this._live = true;
        recount(this);
        return 0;
      }
      if (wasEphemeral) this._localPort = allocPort();
      const rc = this._register(wasEphemeral);
      if (rc) return rc;

      listeners.set(this._localPort, this);
      this._live = true;
      recount(this);
      return 0;
    }

    // Register the port with the kernel so external requests (Service Worker /
    // kernel.handleHttpRequest) route to this process. A cross-process conflict
    // on an ephemeral port can retry a fresh one; an explicit port fails like
    // libuv with EADDRINUSE. Also used to hand a port to a loopback twin when the
    // server holding it closes (see close).
    _register(wasEphemeral) {
      if (syscalls && syscalls.listen) {
        let attempts = 0;
        for (;;) {
          try {
            syscalls.listen(this._localPort);
            break;
          } catch {
            if (wasEphemeral && attempts++ < 64) {
              this._localPort = allocPort();
              continue;
            }
            return UV_CODES.UV_EADDRINUSE;
          }
        }
        this._kernelPort = this._localPort;
        if (netServers) netServers.count++;

        // Also advertise this port for CROSS-PROCESS in-VM dials via the pipe
        // relay (e.g. Nitro's :3000 proxying to its SSR worker's port in another
        // process). Same-process connect() still short-circuits via `listeners`;
        // this only matters when the dialer lives in a different worker. Best
        // effort — if it fails, external (browser) routing is unaffected.
        if (pipeBridge && pipeBridge.postRaw && syscalls && syscalls.pipeListen) {
          const key = tcpXKey(this._localPort);
          try {
            syscalls.pipeListen(key);
            pipeServers.set(key, this);
            this._kernelPipe = key;
          } catch {
            /* another process already relays this port; keep serving locally */
          }
        }
      }
      return 0;
    }

    connect(req, address, port) {
      const p = port >>> 0;
      // Reject a destination that isn't this machine BEFORE looking at the port,
      // so an external target can never be retargeted onto an in-VM server that
      // happens to share the port number. Judged on the hostname when there was
      // one (dns.lookup has already flattened it to 127.0.0.1 by now) and on the
      // literal address otherwise.
      const host = requestedHost(this);
      const unreachable = host === null
        ? (isLoopbackAddress(address) ? 0 : UV_CODES.UV_EHOSTUNREACH)
        : (isLocalHostname(host) ? 0 : UV_CODES.UV_ENOTFOUND);
      if (unreachable) {
        this._remoteAddress = address;
        this._remotePort = p;
        // An external destination is refused UNLESS the kernel has a network relay
        // configured (BootOptions.netRelay): then the dial rides the same
        // cross-process pipe relay as an in-VM connect, with the relay on the far
        // end doing the real TCP. The kernel answers ENOENT when no relay is set,
        // so the refusal below is exactly what happens today by default.
        if (pipeBridge && pipeBridge.postRaw && syscalls && syscalls.pipeConnect) {
          let connId = 0;
          try {
            connId = syscalls.pipeConnect(egressKey(host !== null ? host : address, p)).connId | 0;
          } catch {
            connId = 0;
          }
          if (connId > 0) {
            this._localAddress = "127.0.0.1";
            this._localPort = allocPort();
            this._xproc = true;
            this._connId = connId;
            // Not connected until the relay says so: `pipe-connected` completes the
            // dial with the real peer address, a `pipe-close` first fails it with
            // the error Node would give (see dispatchPipe). Live meanwhile, so the
            // loop waits for the answer; no peer address until there is a peer.
            this._remotePort = 0;
            this._pendingConnect = { req, host };
            xpipeConns.set(connId, this);
            this._live = true;
            recount(this);
            return 0;
          }
        }
        // afterConnect builds the error from req.address; point it at what the
        // caller actually asked for, or the message would name 127.0.0.1 and
        // hide the very mistake we're reporting.
        if (host !== null) req.address = host;
        nextTick(() => req.oncomplete(unreachable, this, req, false, false));
        return 0;
      }
      const server = listeners.get(p);
      this._remoteAddress = address;
      this._remotePort = p;
      this._localAddress = "127.0.0.1";
      if (!server || server._closed) {
        // Not served in THIS process — a different in-VM process may own the
        // port. Dial it through the kernel pipe relay (same transport as UNIX
        // sockets), keyed by the port's synthetic path; bytes then flow as
        // relayed `pipe-*` messages by connId. Falls back to ECONNREFUSED when
        // nobody in the VM is listening, matching libuv.
        let refused = 0;
        if (pipeBridge && pipeBridge.postRaw && syscalls && syscalls.pipeConnect) {
          let reply = null;
          try {
            reply = syscalls.pipeConnect(tcpXKey(p));
          } catch (err) {
            // ENOENT is the kernel's "nobody holds this port", which libuv reports
            // for a dial as ECONNREFUSED — the fallback below, and the common case.
            // EADDRNOTAVAIL is a different failure: the server IS listening and the
            // kernel ran out of client ports. Flattening that into "connection
            // refused" would send the caller looking for a server that is there.
            if (err && err.code === "EADDRNOTAVAIL") refused = UV_CODES.UV_EADDRNOTAVAIL;
          }
          const connId = reply ? reply.connId | 0 : 0;
          if (connId > 0) {
            this._xproc = true;
            this._connId = connId;
            // The kernel picks the client port for a cross-process dial, so the
            // server's remotePort for this connection is this socket's localPort.
            this._localPort = reply.localPort;
            xpipeConns.set(connId, this);
            nextTick(() => {
              this._live = true;
              recount(this);
              req.oncomplete(0, this, req, true, true);
            });
            return 0;
          }
        }
        const errno = refused || UV_CODES.UV_ECONNREFUSED;
        nextTick(() => req.oncomplete(errno, this, req, false, false));
        return 0;
      }
      this._localPort = allocPort();
      // Build the server-side peer endpoint and link the two.
      const peer = new TCP(TCPConstants.SOCKET);
      peer._localAddress = address;
      peer._localPort = port >>> 0;
      peer._remoteAddress = "127.0.0.1";
      peer._remotePort = this._localPort;
      this._peer = peer;
      peer._peer = this;
      nextTick(() => {
        if (server._closed) {
          req.oncomplete(UV_CODES.UV_ECONNREFUSED, this, req, false, false);
          return;
        }
        // Both endpoints are now open connections → keep the loop alive.
        this._live = true;
        recount(this);
        peer._live = true;
        recount(peer);
        server.onconnection(0, peer); // server wraps peer in a net.Socket
        req.oncomplete(0, this, req, true, true); // client is connected
      });
      return 0;
    }
    connect6(req, address, port) {
      return this.connect(req, address, port);
    }

    readStart() {
      this.reading = true;
      schedulePump(this);
      return 0;
    }
    readStop() {
      this.reading = false;
      return 0;
    }

    writeBuffer(req, data) {
      return doWrite(this, req, data);
    }
    writeLatin1String(req, str) {
      return doWrite(this, req, buf().from(str, "latin1"));
    }
    writeUtf8String(req, str) {
      return doWrite(this, req, buf().from(str, "utf8"));
    }
    writeAsciiString(req, str) {
      return doWrite(this, req, buf().from(str, "ascii"));
    }
    writeUcs2String(req, str) {
      return doWrite(this, req, buf().from(str, "ucs2"));
    }
    writev(req, chunks, allBuffers) {
      const parts = [];
      if (allBuffers) {
        for (let i = 0; i < chunks.length; i++) parts.push(chunks[i]);
      } else {
        for (let i = 0; i < chunks.length; i += 2) {
          const chunk = chunks[i];
          const enc = chunks[i + 1];
          parts.push(typeof chunk === "string" ? buf().from(chunk, enc) : chunk);
        }
      }
      const merged = buf().concat(parts.map((p) => (buf().isBuffer(p) ? p : buf().from(p))));
      return doWrite(this, req, merged);
    }

    shutdown(req) {
      // Half-close: signal EOF to the peer's read side (cross-process or local).
      if (this._xproc) {
        if (pipeBridge && pipeBridge.postRaw) pipeBridge.postRaw({ type: "pipe-shutdown", connId: this._connId });
      } else if (this._peer && !this._peer._closed) {
        enqueueToPeer(this._peer, EOF);
      }
      nextTick(() => req.oncomplete(0));
      return 0;
    }

    close(cb) {
      if (!this._closed) {
        this._closed = true;
        recount(this); // drop from liveness
        if (this.type === TCPConstants.SERVER) {
          // Only if this handle is the one serving the port. A second listen() on a taken
          // port returns EADDRINUSE without registering, and Node then closes that handle,
          // so an unguarded delete drops the real server out of the map. The pipeServers
          // cleanup below already guards the same way.
          const wasHolder = listeners.get(this._localPort) === this;
          if (wasHolder) listeners.delete(this._localPort);
          const holder = listeners.get(this._localPort);
          if (holder && holder._twin === this) holder._twin = null;
          if (this._kernelPort != null && syscalls && syscalls.closeServer) {
            try {
              syscalls.closeServer(this._kernelPort);
            } catch {
              /* kernel gone */
            }
            this._kernelPort = null;
            if (netServers) netServers.count--;
          }
          // Tear down the cross-process advertisement for this port too.
          if (this._kernelPipe != null) {
            if (pipeServers.get(this._kernelPipe) === this) pipeServers.delete(this._kernelPipe);
            if (syscalls && syscalls.pipeCloseServer) {
              try {
                syscalls.pipeCloseServer(this._kernelPipe);
              } catch {
                /* kernel gone */
              }
            }
            this._kernelPipe = null;
          }
          // The loopback twin now serves the port on its own, as its socket would on a
          // real host: hand it the registration this server just gave up, so a dial
          // still reaches it instead of failing with ECONNREFUSED.
          const twin = this._twin;
          this._twin = null;
          if (wasHolder && twin && !twin._closed && !listeners.has(this._localPort)) {
            if (twin._register(false) === 0) listeners.set(twin._localPort, twin);
          }
        }
        // A cross-process client/accepted endpoint: tell the far side it closed.
        if (this._xproc) {
          if (pipeBridge && pipeBridge.postRaw) pipeBridge.postRaw({ type: "pipe-close", connId: this._connId });
          xpipeConns.delete(this._connId);
        }
        if (this._peer && !this._peer._closed) enqueueToPeer(this._peer, EOF);
      }
      if (typeof cb === "function") closePhase(cb);
    }

    getsockname(out) {
      out.address = this._localAddress;
      out.port = this._localPort;
      out.family = this._family;
      return 0;
    }
    getpeername(out) {
      if (!this._remotePort) return UV_CODES.UV_ENOTCONN;
      out.address = this._remoteAddress;
      out.port = this._remotePort;
      out.family = this._family;
      return 0;
    }

    setNoDelay() {
      return 0;
    }
    setKeepAlive() {
      return 0;
    }
    ref() {
      this._refed = true;
      recount(this);
    }
    unref() {
      this._refed = false;
      recount(this);
    }
    hasRef() {
      return this._refed;
    }
    getAsyncId() {
      return 1;
    }
  }

  class TCPConnectWrap {}

  // `isLocalDestination` is the SAME function object connect() judges a dial with
  // (isLocalHostname handles a bare IP literal by delegating to
  // isLoopbackAddress, so one entry point covers both shapes). It is exported so
  // internal/http-egress.js can ask the virtual network "would you serve this
  // destination?" instead of pattern-matching hostnames of its own: a request
  // that egresses over the Fetcher Worker is then exactly one connect() would
  // have refused, and the two decisions cannot drift apart.
  //
  // Note what is deliberately NOT exported: the `listeners` port registry. Which
  // ports we serve is a routing table for loopback dials, not an answer to "is
  // this destination this machine" — a public host on a port we happen to serve
  // is still a public host (retargeting it onto the in-VM server is the bug this
  // predicate exists to prevent), and a loopback port nobody serves is still
  // loopback and must still get ECONNREFUSED.
  // `localDestinationRule` answers the same question with the rule that matched,
  // for error messages; it never disagrees with isLocalDestination.
  const tcp_wrap = {
    TCP,
    TCPConnectWrap,
    constants: TCPConstants,
    isLocalDestination: isLocalHostname,
    localDestinationRule: localRule,
    explainLocalDestination,
  };

  // ---- pipe_wrap: in-process UNIX-domain-socket / named-pipe loopback --------
  // Node's lib/net.js drives a pipe server as `new Pipe(SERVER); bind(path);
  // listen(backlog)` and a client as `new Pipe(SOCKET); connect(req, path)`.
  // We back both with the SAME StreamBase loopback the TCP handle uses, keyed by
  // socket path instead of port. One process === one binding instance, so a
  // server and the client that dials it (both in this process) find each other
  // through `pipeServers`. This is exactly what Nuxt's dev server needs:
  // @nuxt/vite-builder runs vite-node over a UNIX socket (`*.sock` / abstract
  // `\0…`), listening and connecting within the same dev process.
  const PipeConstants = { SOCKET: 0, SERVER: 1, IPC: 2 };
  const pipeServers = new Map(); // path -> server Pipe handle
  // Cross-process pipe endpoints in THIS process, keyed by the kernel's connId.
  // Both the client (that dialed another process) and the server-side endpoint
  // (accepted from a `pipe-open`) live here; kernel-relayed pipe messages find
  // their endpoint by connId. See dispatchPipe below.
  const xpipeConns = new Map(); // connId -> local Pipe endpoint

  // A real bind() leaves a socket file at the path, and tools act on it as soon as
  // listen() returns: @nuxt/vite-builder chmods its vite-node `nuxt.sock` to 0600
  // and, when that throws ENOENT, closes the server, so its SSR worker's dial then
  // fails with ENOENT too. The VFS has no socket file type, so stand an empty file
  // in for it. Abstract (`\0…`) and Windows (`\\.\pipe\…`) names have no file.
  // Returns the path it created, or null (no fs, a name with no file, a file
  // already there, or a missing directory, which keeps listen() succeeding as it
  // did before rather than failing like a real bind would).
  function createSocketFile(path) {
    if (!path || path[0] === "\0" || /^[\\/][\\/][.?][\\/]pipe[\\/]/i.test(path)) return null;
    if (!syscalls || !syscalls.writeFile || !syscalls.exists) return null;
    // The VFS takes absolute paths only; resolve a relative one as libuv would.
    let file = path;
    if (!file.startsWith("/")) {
      const cwd = (process && process.cwd && process.cwd()) || "/";
      file = (cwd.endsWith("/") ? cwd : cwd + "/") + file;
    }
    try {
      if (syscalls.exists(file)) return null;
      syscalls.writeFile(file, new Uint8Array(0));
      return file;
    } catch {
      return null;
    }
  }

  class Pipe {
    constructor(type) {
      this.type = type;
      this.reading = false;
      this.onread = null;
      this.onconnection = null;
      this._peer = null;
      this._inbox = [];
      this._closed = false;
      this._pumpScheduled = false;
      this._refed = true;
      this._live = false;
      this._counted = false;
      this._pipePath = null;
      this._remotePath = "";
      this._kernelPipe = null; // socket path registered with the kernel (servers)
      this._sockFile = null; // the placeholder file listen() created at the path (servers)
      this._xproc = false; // true once this endpoint bridges to another process
      this._connId = 0; // kernel-assigned id of the cross-process connection
      this.bytesRead = 0;
      this.writeQueueSize = 0;
    }

    bind(path) {
      this._pipePath = String(path);
      return 0;
    }

    listen(/* backlog */) {
      if (this._pipePath == null) return UV_CODES.UV_EINVAL;
      if (pipeServers.has(this._pipePath)) return UV_CODES.UV_EADDRINUSE;
      // Also register the socket path with the kernel so a Pipe.connect() in
      // ANOTHER process can reach this server (e.g. Nuxt/Nitro's dev worker <->
      // the main process, or vite-node's module socket). A cross-process conflict
      // fails like libuv with EADDRINUSE.
      if (pipeBridge && pipeBridge.postRaw && syscalls && syscalls.pipeListen) {
        try {
          syscalls.pipeListen(this._pipePath);
          this._kernelPipe = this._pipePath;
        } catch {
          return UV_CODES.UV_EADDRINUSE;
        }
      }
      this._sockFile = createSocketFile(this._pipePath);
      pipeServers.set(this._pipePath, this);
      this._live = true;
      recount(this);
      return 0;
    }

    connect(req, path) {
      const target = String(path);
      this._pipePath = "";
      this._remotePath = target;
      const server = pipeServers.get(target);
      if (server && !server._closed) {
        // Same-process loopback: link a fresh server-side endpoint to this one.
        const peer = new Pipe(PipeConstants.SOCKET);
        peer._pipePath = target;
        peer._remotePath = target;
        this._peer = peer;
        peer._peer = this;
        nextTick(() => {
          if (server._closed) {
            req.oncomplete(UV_CODES.UV_ECONNREFUSED, this, req, false, false);
            return;
          }
          this._live = true;
          recount(this);
          peer._live = true;
          recount(peer);
          server.onconnection(0, peer);
          req.oncomplete(0, this, req, true, true);
        });
        return 0;
      }
      // Not in this process — try a cross-process connect through the kernel. The
      // server (in another process) will get a `pipe-open` and accept; bytes then
      // flow both ways as relayed `pipe-data` messages, keyed by connId.
      if (pipeBridge && pipeBridge.postRaw && syscalls && syscalls.pipeConnect) {
        let connId = 0;
        try {
          connId = syscalls.pipeConnect(target).connId | 0;
        } catch {
          connId = 0; // ENOENT — no process listening on that path
        }
        if (connId > 0) {
          this._xproc = true;
          this._connId = connId;
          xpipeConns.set(connId, this);
          nextTick(() => {
            this._live = true;
            recount(this);
            req.oncomplete(0, this, req, true, true);
          });
          return 0;
        }
      }
      // No such socket file → libuv reports ENOENT for a missing pipe.
      nextTick(() => req.oncomplete(UV_CODES.UV_ENOENT, this, req, false, false));
      return 0;
    }

    readStart() {
      this.reading = true;
      schedulePump(this);
      return 0;
    }
    readStop() {
      this.reading = false;
      return 0;
    }

    writeBuffer(req, data) {
      return doWrite(this, req, data);
    }
    writeLatin1String(req, str) {
      return doWrite(this, req, buf().from(str, "latin1"));
    }
    writeUtf8String(req, str) {
      return doWrite(this, req, buf().from(str, "utf8"));
    }
    writeAsciiString(req, str) {
      return doWrite(this, req, buf().from(str, "ascii"));
    }
    writeUcs2String(req, str) {
      return doWrite(this, req, buf().from(str, "ucs2"));
    }
    writev(req, chunks, allBuffers) {
      const parts = [];
      if (allBuffers) {
        for (let i = 0; i < chunks.length; i++) parts.push(chunks[i]);
      } else {
        for (let i = 0; i < chunks.length; i += 2) {
          const chunk = chunks[i];
          const enc = chunks[i + 1];
          parts.push(typeof chunk === "string" ? buf().from(chunk, enc) : chunk);
        }
      }
      const merged = buf().concat(parts.map((p) => (buf().isBuffer(p) ? p : buf().from(p))));
      return doWrite(this, req, merged);
    }

    shutdown(req) {
      // Half-close: signal EOF to the peer's read side (cross-process or local).
      if (this._xproc) {
        if (pipeBridge && pipeBridge.postRaw) pipeBridge.postRaw({ type: "pipe-shutdown", connId: this._connId });
      } else if (this._peer && !this._peer._closed) {
        enqueueToPeer(this._peer, EOF);
      }
      nextTick(() => req.oncomplete(0));
      return 0;
    }

    close(cb) {
      if (!this._closed) {
        this._closed = true;
        recount(this);
        if (this.type === PipeConstants.SERVER && this._pipePath != null) {
          if (pipeServers.get(this._pipePath) === this) pipeServers.delete(this._pipePath);
          if (this._kernelPipe != null && syscalls && syscalls.pipeCloseServer) {
            try {
              syscalls.pipeCloseServer(this._kernelPipe);
            } catch {
              /* kernel gone */
            }
            this._kernelPipe = null;
          }
          if (this._sockFile != null) {
            // libuv unlinks the socket file it bound when the server closes.
            try {
              syscalls.unlink(this._sockFile);
            } catch {
              /* already removed, e.g. with its directory */
            }
            this._sockFile = null;
          }
        }
        if (this._xproc) {
          if (pipeBridge && pipeBridge.postRaw) pipeBridge.postRaw({ type: "pipe-close", connId: this._connId });
          xpipeConns.delete(this._connId);
        } else if (this._peer && !this._peer._closed) {
          enqueueToPeer(this._peer, EOF);
        }
      }
      if (typeof cb === "function") closePhase(cb);
    }

    // A pipe's "name" is its filesystem path; net.Server.address() surfaces it.
    getsockname(out) {
      out.address = this._pipePath || "";
      return 0;
    }
    getpeername(out) {
      if (!this._remotePath) return UV_CODES.UV_ENOTCONN;
      out.address = this._remotePath;
      return 0;
    }

    setNoDelay() {
      return 0;
    }
    setKeepAlive() {
      return 0;
    }
    ref() {
      this._refed = true;
      recount(this);
    }
    unref() {
      this._refed = false;
      recount(this);
    }
    hasRef() {
      return this._refed;
    }
    getAsyncId() {
      return 1;
    }
    fchmod() {
      return 0;
    }
    setPendingInstances() {
      return 0;
    }
  }
  class PipeConnectWrap {}
  const pipe_wrap = {
    Pipe,
    PipeConnectWrap,
    constants: PipeConstants,
  };

  // Route a kernel-relayed cross-process pipe message into the right local
  // endpoint. `pipe-open` means a client in another process dialed a server we
  // host: build the server-side endpoint and hand it to the listening server as a
  // connection. `pipe-data`/`pipe-shutdown`/`pipe-close` feed the peer's bytes /
  // EOF into the matching endpoint's read side. Wired to the loop via pipeBridge.
  function dispatchPipe(msg) {
    if (!msg) return;
    const connId = msg.connId | 0;
    if (msg.type === "pipe-open") {
      const server = pipeServers.get(String(msg.path));
      if (!server || server._closed) {
        // Server vanished between listen and connect — tell the client it closed.
        if (pipeBridge && pipeBridge.postRaw) pipeBridge.postRaw({ type: "pipe-close", connId });
        return;
      }
      // Give the accepted endpoint the SAME handle type as its server, so a TCP
      // server (a port advertised via tcpXKey) accepts a TCP socket — identical
      // to its same-process loopback — and a Pipe server accepts a Pipe.
      const peer =
        server instanceof TCP ? new TCP(TCPConstants.SOCKET) : new Pipe(PipeConstants.SOCKET);
      peer._xproc = true;
      peer._connId = connId;
      peer._ackReads = msg.ackReads === true;
      if (peer instanceof Pipe) peer._remotePath = String(msg.path);
      else {
        // The kernel sends the peer "ip:port": the real one for a connection relayed
        // in from outside the VM (kernel net relay), loopback and the client port it
        // picked for an in-VM cross-process dial.
        const m = typeof msg.remote === "string" ? /^(.*):(\d+)$/.exec(msg.remote) : null;
        peer._remoteAddress = m ? m[1].replace(/^\[|\]$/g, "") : "127.0.0.1";
        if (m) peer._remotePort = Number(m[2]);
        peer._localAddress = "127.0.0.1";
        peer._localPort = server._localPort;
      }
      xpipeConns.set(connId, peer);
      peer._live = true;
      recount(peer);
      // Accept on a fresh turn so onconnection runs in loop context (Node wraps
      // `peer` in a net.Socket and calls readStart, draining any buffered inbox).
      nextTick(() => {
        if (server._closed || peer._closed) return;
        server.onconnection(0, peer);
      });
      if (pipeBridge && pipeBridge.wake) pipeBridge.wake();
      return;
    }
    const ep = xpipeConns.get(connId);
    if (!ep) return;
    const pending = ep._pendingConnect;
    if (pending && (msg.type === "pipe-connected" || msg.type === "pipe-close")) {
      ep._pendingConnect = null;
      const { req, host } = pending;
      if (msg.type === "pipe-connected") {
        ep._ackReads = msg.ackReads === true;
        const m = typeof msg.remote === "string" ? /^(.*):(\d+)$/.exec(msg.remote) : null;
        if (m) {
          ep._remoteAddress = m[1].replace(/^\[|\]$/g, "");
          ep._remotePort = Number(m[2]);
          ep._family = ep._remoteAddress.includes(":") ? "IPv6" : "IPv4";
        } else {
          ep._remotePort = req.port >>> 0;
        }
        nextTick(() => req.oncomplete(0, ep, req, true, true));
      } else {
        xpipeConns.delete(connId);
        ep._xproc = false; // the kernel already dropped the connection
        ep._live = false;
        recount(ep);
        const status = UV_CODES["UV_" + msg.error] || UV_CODES.UV_ECONNREFUSED;
        // Name what the relay actually tried when it said, else what the caller
        // asked for — never the 127.0.0.1 in-VM DNS flattened the name to.
        if (msg.address) req.address = String(msg.address);
        else if (host !== null) req.address = host;
        nextTick(() => req.oncomplete(status, ep, req, false, false));
      }
      if (pipeBridge && pipeBridge.wake) pipeBridge.wake();
      return;
    }
    if (msg.type === "pipe-data") {
      let chunk = msg.chunk;
      if (chunk && !(chunk instanceof Uint8Array)) chunk = new Uint8Array(chunk);
      if (chunk && chunk.byteLength) enqueueToPeer(ep, chunk);
    } else if (msg.type === "pipe-shutdown") {
      ep._inbox.push(EOF);
      schedulePump(ep);
    } else if (msg.type === "pipe-close") {
      // A relayed connection that died (rather than closed) reads as that error,
      // the way libuv reports a reset: 'error' ECONNRESET, then 'close'.
      const status = msg.error ? UV_CODES["UV_" + msg.error] : 0;
      ep._inbox.push(status ? { uvError: status } : EOF);
      schedulePump(ep);
      xpipeConns.delete(connId);
    }
    if (pipeBridge && pipeBridge.wake) pipeBridge.wake();
  }
  if (pipeBridge) pipeBridge.dispatch = dispatchPipe;

  // ---- cares_wrap: DNS binding. Real name resolution is deferred (loopback
  // connects by IPv4 literal), but the address helpers below must be real:
  // lib/net.js calls convertIpv6StringToBuffer() while computing a server's
  // listen address (isIpv6LinkLocal), e.g. when a name resolves to `::1` — a
  // throwing stub crashes `server.listen()` (this is on Vite's dev-server path).
  // The parsers live in ./ip.js because internalBinding('block_list') needs the same
  // ones, and two IPv6 parsers that disagree about an edge case would be worse than
  // either being wrong.
  const convertIpv6StringToBuffer = parseIPv6;

  const cares_wrap = {
    convertIpv6StringToBuffer,
    isIP: (s) => (isIPv4(s) ? 4 : isIPv6(s) ? 6 : 0),
    isIPv4,
    isIPv6,
  };

  return { tcp_wrap, stream_wrap, uv, pipe_wrap, cares_wrap };
}
