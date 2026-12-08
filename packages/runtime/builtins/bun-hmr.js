// Hot module replacement for Bun.serve's HTML routes: `import.meta.hot`.
//
// Bun's dev server replaces a changed module in the open page without a reload
// when something above it accepts the update. The API, read off bun-types'
// devserver.d.ts (1.4.5) since the docs and the binary agree on it:
//
//   accept()               self-accepting: the module re-runs and its importers
//                          are patched (they see the new exports)
//   accept(cb)             self-accepting: the module re-runs and cb gets the new
//                          module; importers are NOT patched
//   accept(spec|specs, cb) accepts a dependency: it re-runs and cb gets it (for an
//                          array, the updated one and undefined for the rest)
//   data                   survives replacement; writing to it self-accepts
//   dispose(cb)            runs before the module is replaced or detached, gets
//                          `data`, may return a promise (all run in parallel)
//   decline()              a no-op, as in Bun
//   prune(cb)              registered and never called, as in Bun
//   on/off(event, cb)      bun:beforeUpdate, bun:afterUpdate, bun:beforeFullReload,
//                          bun:beforePrune, bun:error, bun:ws:connect,
//                          bun:ws:disconnect; `vite:` works in place of `bun:`
//
// A change with no accepting module above it reloads the page, which is also
// what Bun does.
//
// How it is built here. Bun.build's output is already a registry of module
// factories (see ./bun-build.js), so a page bundle built for HMR carries
// HMR_RUNTIME next to that registry and passes each factory a `__vv_hot` that
// `import.meta.hot` is defined to. Every ESM module in such a bundle is compiled
// with live bindings (an import reads its source module's exports object when
// used, not once at load), so re-running a module INTO ITS OLD EXPORTS OBJECT is
// what patches its importers. When a file changes, the page server rebuilds,
// diffs the definitions module by module, and sends the page the URL of an
// update chunk (updateChunk below) that hands the changed definitions to the
// runtime.
//
// Both halves are strings, like the bundle prelude they join: they run in the
// page, not here, and Function.prototype.toString of a function that a bundler
// has been through can name helpers the page does not have.
//
// React Fast Refresh rides on this. A module bun-refresh.js has compiled calls
// refreshReg/refreshSig/refreshAccept on its import.meta.hot; when it exports
// only React components it is treated as accepting itself (a "refresh
// boundary"), and after such an update the vendored react-refresh runtime that
// installRefresh() put in the page re-renders with the new components, keeping
// their state unless their hooks changed. That is Bun's behaviour: no accept()
// needed in a component file.

// The per-bundle runtime. Called as HMR_RUNTIME(defs, cache, load, entry), where
// `load(id, exportsObject?)` runs a module's factory and caches it. Returns the
// object `globalThis.__vvBunHmr[entry]` points at.
export const HMR_RUNTIME = String.raw`(function (defs, cache, load, entry) {
  var g = typeof globalThis !== "undefined" ? globalThis : self;
  var records = Object.create(null);
  var listeners = [];
  var eventName = function (name) {
    name = String(name);
    return name.indexOf("vite:") === 0 ? "bun:" + name.slice(5) : name;
  };
  var emit = function (name, payload) {
    name = eventName(name);
    listeners.slice().forEach(function (l) {
      if (l.event !== name) return;
      try { l.cb(payload); } catch (e) { console.error(e); }
    });
  };
  var dropListeners = function (id) {
    listeners = listeners.filter(function (l) { return l.id !== id; });
  };
  var fileOf = function (id) { return (defs[id] && defs[id].file) || id; };
  // React's refresh runtime, once installRefresh() has put it in the page. One
  // per page, shared by every bundle in it, as React's devtools hook is.
  var refresh = function () { return g.__vvReactRefresh || null; };
  // A module whose exports are all React components takes its own update, and
  // React re-renders what used them; anything else it exports would need its
  // importers to run again, so a module with one is not a boundary.
  var isBoundary = function (ex) {
    var rr = refresh();
    if (!rr || !ex || (typeof ex !== "object" && typeof ex !== "function")) return false;
    var keys = Object.keys(ex).filter(function (k) { return k !== "__esModule"; });
    if (!keys.length) return false;
    return keys.every(function (k) {
      var v;
      try { v = ex[k]; } catch (e) { return false; }
      return !!(rr.getFamilyByType(v) || rr.isLikelyComponentType(v));
    });
  };
  // A module's import.meta.hot. Called each time the module is (re)evaluated, so
  // what the previous instance registered is gone and only data carries over.
  var hot = function (id) {
    var r = records[id] || (records[id] = { data: {} });
    r.self = false;
    r.selfCb = null;
    r.refresh = false;
    r.deps = [];
    r.dispose = [];
    dropListeners(id);
    var data = new Proxy(r.data, {
      set: function (t, k, v) { t[k] = v; r.self = true; return true; },
      defineProperty: function (t, k, d) { Object.defineProperty(t, k, d); r.self = true; return true; },
    });
    return {
      get data() { return data; },
      accept: function (arg, cb) {
        if (arg === undefined) { r.self = true; return; }
        if (typeof arg === "function") { r.self = true; r.selfCb = arg; return; }
        if (typeof cb !== "function") throw new TypeError("import.meta.hot.accept(" + JSON.stringify(arg) + ", callback): the callback must be a function");
        var many = Array.isArray(arg);
        var ids = (many ? arg : [arg]).map(function (spec) {
          var to = defs[id] && defs[id].deps[spec];
          if (to === undefined) throw new Error("import.meta.hot.accept(" + JSON.stringify(spec) + "): " + fileOf(id) + " does not import " + JSON.stringify(spec));
          return to;
        });
        r.deps.push({ ids: ids, many: many, cb: cb });
      },
      dispose: function (cb) {
        if (typeof cb !== "function") throw new TypeError("import.meta.hot.dispose(callback): the callback must be a function");
        r.dispose.push(cb);
      },
      decline: function () {},
      // What a module compiled by bun-refresh.js calls. Not part of Bun's API.
      refreshReg: function (type, name) {
        var rr = refresh();
        if (rr) rr.register(type, fileOf(id) + " " + name);
        return type;
      },
      refreshSig: function () {
        var rr = refresh();
        return rr ? rr.createSignatureFunctionForTransform() : function (type) { return type; };
      },
      refreshAccept: function () { r.refresh = true; },
      prune: function () {},
      on: function (event, cb) {
        if (typeof cb !== "function") throw new TypeError("import.meta.hot.on(event, callback): the callback must be a function");
        listeners.push({ id: id, event: eventName(event), cb: cb });
      },
      off: function (event, cb) {
        var e = eventName(event);
        listeners = listeners.filter(function (l) { return !(l.id === id && l.event === e && l.cb === cb); });
      },
    };
  };
  // Importers of a module, among the modules that are running.
  var importersOf = function (x) {
    var out = [];
    Object.keys(cache).forEach(function (id) {
      var d = defs[id];
      if (!d) return;
      for (var s in d.deps) if (d.deps[s] === x) { out.push(id); return; }
    });
    return out;
  };
  var disposeAll = function (ids) {
    var waits = [];
    ids.forEach(function (id) {
      var r = records[id];
      if (!r) return;
      r.dispose.forEach(function (cb) {
        waits.push(Promise.resolve().then(function () { return cb(r.data); }).catch(function (e) { console.error(e); }));
      });
    });
    return Promise.all(waits);
  };
  // An ES module's exports object, emptied so the next run can fill it again.
  // Anything else (a module.exports someone replaced) is not reused.
  var reusable = function (ex) {
    if (!ex || typeof ex !== "object") return undefined;
    var proto = Object.getPrototypeOf(ex);
    if (proto !== Object.prototype && proto !== null) return undefined;
    Object.getOwnPropertyNames(ex).forEach(function (k) { try { delete ex[k]; } catch (e) {} });
    return ex;
  };

  var apply = function (next, files) {
    var changed = Object.keys(next);
    var invalid = Object.create(null);
    var bounds = [];
    var seenBound = Object.create(null);
    var reload = null;
    var bound = function (key, b) { if (!seenBound[key]) { seenBound[key] = 1; bounds.push(b); } };
    var walk = function (x, seen) {
      if (seen[x]) return;
      seen[x] = 1;
      invalid[x] = 1;
      var r = records[x];
      if (r && r.self) { bound("self\0" + x, { kind: "self", id: x, cb: r.selfCb }); return; }
      if (r && r.refresh && cache[x] && isBoundary(cache[x].exports)) { bound("self\0" + x, { kind: "self", id: x, cb: null, refresh: true }); return; }
      var imps = importersOf(x);
      if (!imps.length) { if (reload == null) reload = fileOf(x); return; }
      imps.forEach(function (p) {
        var rp = records[p];
        var acc = rp ? rp.deps.filter(function (d) { return d.ids.indexOf(x) >= 0; }) : [];
        if (acc.length) acc.forEach(function (d, i) { bound("dep\0" + p + "\0" + x + "\0" + i, { kind: "dep", id: p, dep: x, acc: d }); });
        else walk(p, seen);
      });
    };
    // A module that never ran has nothing to replace: its new definition is
    // simply what runs if something asks for it later.
    changed.forEach(function (id) { if (cache[id]) walk(id, Object.create(null)); });

    if (reload != null) {
      emit("bun:beforeFullReload");
      return Promise.resolve({ reload: reload, updated: [], errors: [] });
    }
    var ids = Object.keys(invalid);
    if (ids.length) emit("bun:beforeUpdate");
    return disposeAll(ids).then(function () {
      changed.forEach(function (id) { defs[id] = next[id]; });
      var old = Object.create(null);
      ids.forEach(function (id) { if (cache[id]) old[id] = cache[id].exports; delete cache[id]; });
      var errors = [];
      var fail = function (e) { errors.push(e); console.error("[Bun] hot update failed:", e); emit("bun:error", e); };
      bounds.forEach(function (b) {
        if (b.kind === "self") {
          var mod;
          try {
            mod = cache[b.id] ? cache[b.id].exports : load(b.id, b.cb ? undefined : reusable(old[b.id]));
          } catch (e) { fail(e); if (b.cb) b.cb(undefined); return; }
          if (b.cb) { try { b.cb(mod); } catch (e) { fail(e); } }
          return;
        }
        var dep;
        try { dep = cache[b.dep] ? cache[b.dep].exports : load(b.dep); } catch (e) { fail(e); dep = undefined; }
        try {
          b.acc.cb(b.acc.many ? b.acc.ids.map(function (i) { return i === b.dep ? dep : undefined; }) : dep);
        } catch (e) { fail(e); }
      });
      // A Fast Refresh boundary that no longer exports only components (a
      // constant was added, say) has importers that would keep the old value,
      // so the page reloads, as it does under Vite and Bun.
      var lost = bounds.filter(function (b) { return b.refresh && cache[b.id] && !isBoundary(cache[b.id].exports); })[0];
      if (lost) {
        emit("bun:beforeFullReload");
        return { reload: fileOf(lost.id), updated: [], errors: errors };
      }
      if (refresh() && bounds.some(function (b) { return b.refresh; })) {
        try { refresh().performReactRefresh(); } catch (e) { fail(e); }
      }
      // Modules nothing reaches any more are detached: their dispose callbacks
      // run, as Bun's types say they do "after the module is detached".
      var reach = Object.create(null);
      var stack = [entry];
      while (stack.length) {
        var id = stack.pop();
        if (reach[id] || !cache[id]) continue;
        reach[id] = 1;
        var d = defs[id];
        if (d) for (var s in d.deps) stack.push(d.deps[s]);
      }
      var pruned = Object.keys(cache).filter(function (id) { return !reach[id]; });
      var after = Promise.resolve();
      if (cache[entry] && pruned.length) {
        emit("bun:beforePrune");
        after = disposeAll(pruned).then(function () {
          pruned.forEach(function (id) { delete cache[id]; delete records[id]; dropListeners(id); });
        });
      }
      return after.then(function () {
        if (ids.length) emit("bun:afterUpdate");
        return { reload: null, updated: ids.map(fileOf), errors: errors };
      });
    });
  };

  var api = {
    hot: hot,
    apply: apply,
    emit: emit,
    // Evaluates the vendored react-refresh runtime (a CommonJS body) and hooks
    // it into the page before react-dom loads, which is when React looks for it.
    installRefresh: function (body) {
      if (g.__vvReactRefresh) return;
      var rr = {};
      body(rr, { env: { NODE_ENV: "development" } });
      if (typeof rr.injectIntoGlobalHook !== "function") return;
      rr.injectIntoGlobalHook(g);
      g.__vvReactRefresh = rr;
    },
    update: function (next, files) {
      return apply(next, files).then(function (r) {
        if (r.reload != null) {
          console.info("[Bun] reloading: " + r.reload + " changed and no import.meta.hot.accept() above it takes the update");
          if (typeof location !== "undefined") location.reload();
        } else if (r.updated.length) {
          console.info("[Bun] hot updated " + (files && files.length ? files.join(", ") : r.updated.join(", ")));
        }
        return r;
      });
    },
  };
  (g.__vvBunHmr || (g.__vvBunHmr = Object.create(null)))[entry] = api;
  return api;
})`;

// The page's half: one WebSocket per page on HMR_PATH, and what each message
// means. Prepended to every development client bundle ON ITS FIRST LINE so the
// inline source map's line numbers hold, which is why this is one line. Called
// with the script's own URL (import.meta.url), because an update chunk lives
// beside it and the preview may serve both under a path prefix. The socket URL
// is root-relative on purpose: under the preview a prefix-less WebSocket URL is
// tunnelled to the page's own port.
//
// `globalThis.__vvBunHmrImport` replaces import() when set. It is the seam the
// offline spike drives this through, since a vm context has no module loader.
// A page usually names its script root-absolute ("/_bun/client/…"), so under the
// preview's /preview/<port>/ path the script URL has lost the prefix the page was
// served under; the client puts it back rather than leave the chunk request to
// the Service Worker's guess about which port asked. And whatever stops an
// update from being applied (an unloadable chunk, a page with no runtime) falls
// back to a full reload, Bun's own answer when no accept() takes an update: a
// page that silently keeps the old code cannot be told apart from broken HMR.
// No // comments inside the source below: hmrClientLine joins it onto one line.
export const HMR_CLIENT_SOURCE = String.raw`function (scriptUrl, hmrPath) {
  var g = globalThis;
  if (typeof WebSocket !== "function" || typeof location === "undefined" || g.__vvBunLiveReload) return;
  g.__vvBunLiveReload = 1;
  var base = String(scriptUrl).replace(/\/_bun\/client\/[^\/?#]*([?#].*)?$/, "");
  var pre = /^\/preview\/\d+(?=\/|$)/.exec(location.pathname || "");
  if (pre && /^[a-z]+:\/\/[^\/]+$/i.test(base)) base += pre[0];
  var fallback = function (why) {
    console.warn("[Bun] reloading: " + why);
    all("bun:beforeFullReload");
    location.reload();
  };
  var all = function (name, payload) {
    var h = g.__vvBunHmr || {};
    Object.keys(h).forEach(function (k) { try { h[k].emit(name, payload); } catch (e) {} });
  };
  var load = function (url) { return g.__vvBunHmrImport ? g.__vvBunHmrImport(url) : import(url); };
  var queue = Promise.resolve();
  var ws = new WebSocket((location.protocol === "https:" ? "wss:" : "ws:") + "//" + location.host + hmrPath);
  ws.onopen = function () { all("bun:ws:connect"); };
  ws.onclose = function () { all("bun:ws:disconnect"); };
  ws.onmessage = function (e) {
    var m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    if (!m || typeof m !== "object") return;
    if (m.type === "reload") { all("bun:beforeFullReload"); location.reload(); return; }
    if (m.type === "update") {
      if (!g.__vvBunHmr || !g.__vvBunHmr[m.entry]) {
        if (!g.__vvBunHmr || !Object.keys(g.__vvBunHmr).length) fallback("this page has no hot-update runtime for " + m.entry);
        return;
      }
      queue = queue.then(function () { return load(base + m.url); }).catch(function (err) {
        console.error("[Bun] hot update failed:", err);
        all("bun:error", err);
        fallback("the update chunk " + m.url + " could not be loaded");
      });
      return;
    }
    if (m.type === "css" && typeof document !== "undefined") {
      var links = document.querySelectorAll('link[rel~="stylesheet"]');
      for (var i = 0; i < links.length; i++) {
        var href = links[i].getAttribute("href") || "";
        if (href.slice(-m.from.length) === m.from) links[i].setAttribute("href", href.slice(0, href.length - m.from.length) + m.to);
      }
      return;
    }
    if (m.type === "error") { console.error("[Bun] " + m.message); all("bun:error", m); }
  };
}`;

/** HMR_CLIENT_SOURCE as one line, called. `import.meta.url` is the page script's. */
export function hmrClientLine(hmrPath) {
  return "(" + HMR_CLIENT_SOURCE.replace(/\s*\n\s*/g, " ") + ")(import.meta.url," + JSON.stringify(hmrPath) + ");";
}

/**
 * The script an open page imports to take an update: the changed module
 * definitions, exactly as the bundle defines them, handed to the runtime of the
 * bundle they belong to. An IIFE so its names stay its own.
 */
export function updateChunk({ entry, defs, files }) {
  return [
    "(function () {",
    "var __vv_next = Object.create(null);",
    "function __vv_def(id, deps, file, dir, fn) { __vv_next[id] = { deps: deps, file: file, dir: dir, fn: fn }; }",
    ...defs,
    `var __vv_rt = globalThis.__vvBunHmr && globalThis.__vvBunHmr[${JSON.stringify(entry)}];`,
    `if (__vv_rt) __vv_rt.update(__vv_next, ${JSON.stringify(files)});`,
    "})();",
    "",
  ].join("\n");
}
