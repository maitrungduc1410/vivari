// Bun's HTML imports and the page server behind them.
//
// Under Bun, `import page from "./index.html"` gives an HTMLBundle, and putting one
// in `Bun.serve({ routes })` serves the page with its `<script type="module">` and
// `<link rel="stylesheet">` bundled for the browser. In development mode Bun's dev
// server does the bundling on request and rewrites the tags to `/_bun/client/…`
// and `/_bun/asset/…`; in production it bundles once into `/chunk-<hash>.js|css`.
// Frameworks lean on that shape (Hamur's dev runner fetches its own shell route and
// copies the tags out of it), so the URL shapes and the tag placement here follow
// what bun 1.3.14 was measured to emit:
//
//   dev, hmr on:   <link rel="stylesheet" href="/_bun/asset/<16 hex>.css">
//                  <script type="module" crossorigin src="/_bun/client/<name>-<16 hex>.js" data-bun-dev-server-script></script>
//   otherwise:     <link rel="stylesheet" crossorigin href="/chunk-<hash>.css">
//                  <script type="module" crossorigin src="/chunk-<hash>.js"></script>
//
// both moved into <head>, with the original tags removed.
//
// Hot module replacement. Bun's dev server pushes changed modules over a
// WebSocket at /_bun/hmr and `import.meta.hot` is live in the page; so is it
// here. A page built in hmr mode is a bundle carrying the HMR runtime
// (./bun-hmr.js). When a file it was built from changes, the page is rebuilt
// right away, the new module definitions are diffed against the old ones, and
// the open page is sent the URL of an update chunk holding only the changed
// ones. The runtime walks up from each changed module to the nearest
// import.meta.hot.accept(); if there is none, the page reloads, which is also
// what Bun does. An edited stylesheet is swapped in place, an edited HTML file
// reloads, and a build error is printed in the page's console without touching
// it. React Fast Refresh is NOT done: Bun swaps components without an accept()
// call, and here such an edit reloads the page. That gap is said once per
// process. The client half is hmrClientLine(), prepended to each dev client
// bundle rather than injected as its own tag, because Hamur copies the page's
// tags into its own shell and an extra inline script would not come along.
//
// The bundling itself is Bun.build (./bun-build.js), so the output is that
// bundler's: it runs and computes the same thing, and it is not byte-identical to
// Bun's.

import { contentHash, HMR_BUILD } from "./bun-build.js";
import { hmrClientLine, updateChunk } from "./bun-hmr.js";

export const HMR_PATH = "/_bun/hmr";

// Prepended to every development client bundle, on the bundle's first line so
// the inline source map's line numbers stay right. Guarded so a page with two
// client scripts opens one socket.
export const LIVE_RELOAD_CLIENT = hmrClientLine(HMR_PATH);

// How many update chunks are kept for pages that are slow to fetch theirs.
const UPDATE_CHUNKS_KEPT = 20;

// One unmasked server text frame (RFC 6455 §5.2). An HMR message is small, but
// a build error carries the bundler's whole log, so the 64-bit length form is
// there too.
export function textFrame(text) {
  const payload = new TextEncoder().encode(text);
  const n = payload.length;
  const head =
    n < 126 ? [0x81, n]
    : n <= 0xffff ? [0x81, 126, n >> 8, n & 0xff]
    : [0x81, 127, 0, 0, 0, 0, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const out = new Uint8Array(head.length + payload.length);
  out.set(head, 0);
  out.set(payload, head.length);
  return out;
}

const BRAND = Symbol.for("vivari.bun.HTMLBundle");

/**
 * The value of an `.html` import. Bun's has no own keys and one prototype getter,
 * `index` (the absolute path of the file); `String(bundle)` is `[object HTMLBundle]`.
 */
export class HTMLBundle {
  constructor(index) {
    Object.defineProperty(this, BRAND, { value: String(index) });
  }
  get index() {
    return this[BRAND];
  }
  get [Symbol.toStringTag]() {
    return "HTMLBundle";
  }
}

export function isHtmlBundle(value) {
  return !!value && typeof value === "object" && typeof value[BRAND] === "string";
}

// ---- scanning ---------------------------------------------------------------

const attr = (tag, name) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
};
const hasAttr = (tag, name) => new RegExp(`\\s${name}(?=[\\s=>/])`, "i").test(tag);

/** A URL the page server owns: relative to the HTML file or root-absolute, never another origin. */
export function isLocalRef(ref) {
  return !!ref && !/^[a-z][a-z0-9+.-]*:/i.test(ref) && !ref.startsWith("//") && !ref.startsWith("#");
}

/**
 * The module scripts and stylesheets a page asks Bun to bundle. Inline scripts,
 * classic scripts and anything pointing at another origin are left in the page
 * as written, which is what Bun does with them too.
 */
export function scanHtml(html) {
  const scripts = [];
  const styles = [];
  const scriptRx = /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;
  let m;
  while ((m = scriptRx.exec(html))) {
    const open = m[0].slice(0, m[0].indexOf(">") + 1);
    const src = attr(open, "src");
    if ((attr(open, "type") || "").toLowerCase() !== "module" || !isLocalRef(src)) continue;
    scripts.push({ start: m.index, end: m.index + m[0].length, src });
  }
  const linkRx = /<link\b[^>]*>/gi;
  while ((m = linkRx.exec(html))) {
    const rel = (attr(m[0], "rel") || "").toLowerCase().split(/\s+/);
    const href = attr(m[0], "href");
    if (!rel.includes("stylesheet") || !isLocalRef(href)) continue;
    styles.push({ start: m.index, end: m.index + m[0].length, href });
  }
  return { scripts, styles };
}

/** Remove the bundled tags and put the replacements at the end of <head>. */
export function rewriteHtml(html, { remove, head }) {
  let out = "";
  let at = 0;
  for (const r of [...remove].sort((a, b) => a.start - b.start)) {
    out += html.slice(at, r.start);
    at = r.end;
    // Drop the indentation-and-newline the removed tag leaves behind.
    if (/^[ \t]*$/.test(out.slice(out.lastIndexOf("\n") + 1)) && html[at] === "\n") {
      out = out.slice(0, out.lastIndexOf("\n") + 1);
      at++;
    }
  }
  out += html.slice(at);
  const tags = head.join("");
  const close = out.search(/<\/head\s*>/i);
  if (close >= 0) return out.slice(0, close) + tags + out.slice(close);
  const body = out.search(/<body\b/i);
  if (body >= 0) return out.slice(0, body) + "<head>" + tags + "</head>" + out.slice(body);
  return tags + out;
}

// ---- bunfig [serve.static] -------------------------------------------------

/**
 * `[serve.static]` from the bunfig this process was started with (`bun
 * --config=…`, else ./bunfig.toml). `plugins` are module paths resolved from the
 * bunfig's directory, each default-exporting a BunPlugin; `define` is source text,
 * as in Bun.build. Read once per page server.
 */
export function readServeStatic({ fs, path, cwd, parseToml, bunfigPath }) {
  const file = bunfigPath || path.join(cwd, "bunfig.toml");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { dir: path.dirname(file), plugins: [], define: {} };
  }
  const parsed = parseToml(text) || {};
  const section = (parsed.serve && parsed.serve.static) || {};
  const plugins = Array.isArray(section.plugins) ? section.plugins.filter((p) => typeof p === "string") : [];
  const define = section.define && typeof section.define === "object" ? { ...section.define } : {};
  return { dir: path.dirname(file), plugins, define, file };
}

// ---- the page server ---------------------------------------------------------

/**
 * One per Bun.serve instance. `build` is Bun.build; `loadPlugin(spec, fromDir)`
 * returns a bunfig plugin module's export. `serve(bundle, development)` answers a
 * request for the page, `asset(pathname)` one for a file the page references.
 */
export function createHtmlPages({ build, fs, path, cwd, bunfig, loadPlugin, warn }) {
  const assets = new Map(); // pathname -> { body, type }
  const pages = new Map(); // mode + index -> { html, inputs: Map<file, mtimeMs>, urls }
  let staticConfig = null;
  // HMR: the sockets of pages that are open, and one watcher per input file of a
  // page built in hmr mode. Watchers are unref'd: the server is what keeps the
  // process alive, and stop() closes both.
  const clients = new Set();
  const watchers = new Map(); // file -> FSWatcher
  const updates = []; // update chunk URLs, oldest first
  let changeTimer = null;
  let rebuilding = Promise.resolve();
  const broadcast = (message) => {
    const frame = textFrame(JSON.stringify(message));
    for (const socket of clients) {
      try { socket.write(frame); } catch {}
    }
  };
  // An editor's save is often several events (truncate, write, rename); one
  // rebuild for the burst, and rebuilds one at a time.
  const scheduleRebuild = () => {
    if (changeTimer) clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
      changeTimer = null;
      rebuilding = rebuilding.then(rebuildHotPages, () => {});
    }, 30);
    if (changeTimer && typeof changeTimer.unref === "function") changeTimer.unref();
  };
  const watchInputs = (inputs) => {
    if (typeof fs.watch !== "function") return;
    for (const file of inputs.keys()) {
      if (watchers.has(file)) continue;
      try {
        const w = fs.watch(file, scheduleRebuild);
        if (typeof w.unref === "function") w.unref();
        w.on("error", () => { try { w.close(); } catch {} watchers.delete(file); });
        watchers.set(file, w);
      } catch {
        // A file that is gone by now is reported by the rebuild, not here.
      }
    }
  };
  const addUpdate = (url, body) => {
    assets.set(url, { body, type: "text/javascript;charset=utf-8" });
    updates.push(url);
    while (updates.length > UPDATE_CHUNKS_KEPT) assets.delete(updates.shift());
  };
  const rel = (file) => (file.startsWith("/") ? path.relative(cwd, file) : file);

  // Rebuild every hmr page that is out of date and tell the open pages what
  // changed. What the page has is the previous build; what it gets is the
  // difference between that and this one, so a page that is open across several
  // edits is sent each of them in order.
  async function rebuildHotPages() {
    for (const [key, page] of [...pages]) {
      if (!page.hmr || fresh(page)) continue;
      let next;
      try {
        next = await bundlePage(page.index, true, true);
      } catch (e) {
        // The page keeps running what it has. The next request for it rebuilds
        // and fails again, which is where the error is answered with a 500.
        const message = String((e && e.message) || e);
        console.error("[Bun] " + message);
        broadcast({ type: "error", message });
        continue;
      }
      for (const url of page.urls) if (!next.urls.includes(url)) assets.delete(url);
      pages.set(key, next);
      watchInputs(next.inputs);
      let reload = next.inputs.get(page.index) !== page.inputs.get(page.index) || next.scripts.length !== page.scripts.length;
      const sends = [];
      for (let i = 0; !reload && i < next.scripts.length; i++) {
        const before = page.scripts[i];
        const after = next.scripts[i];
        if (before.entry !== after.entry) { reload = true; break; }
        const changed = after.list.filter((d) => before.defs.get(d.id) !== d.text);
        if (!changed.length) continue;
        const files = changed.map((d) => rel(d.file || d.id));
        const body = updateChunk({ entry: after.entry, defs: changed.map((d) => d.text), files });
        const url = `/_bun/hmr-update/${contentHash(body)}.js`;
        addUpdate(url, body);
        sends.push({ type: "update", entry: after.entry, url, files });
      }
      if (reload) {
        broadcast({ type: "reload" });
        continue;
      }
      for (const m of sends) broadcast(m);
      if (page.cssUrl && next.cssUrl && page.cssUrl !== next.cssUrl) broadcast({ type: "css", from: page.cssUrl, to: next.cssUrl });
    }
  }

  function serveStatic() {
    if (staticConfig) return staticConfig;
    const plugins = [];
    for (const spec of bunfig.plugins) {
      const mod = loadPlugin(spec, bunfig.dir);
      const plugin = mod && mod.default && typeof mod.default.setup === "function" ? mod.default : mod;
      if (!plugin || typeof plugin.setup !== "function") {
        throw new TypeError(`[serve.static] plugin ${JSON.stringify(spec)} in ${bunfig.file} does not export a plugin with a setup() function`);
      }
      plugins.push(plugin);
    }
    staticConfig = { plugins, define: bunfig.define };
    return staticConfig;
  }

  const mtime = (file) => {
    try {
      return fs.statSync(file).mtimeMs;
    } catch {
      return -1;
    }
  };
  const fresh = (page) => {
    for (const [file, t] of page.inputs) if (mtime(file) !== t) return false;
    return true;
  };

  async function bundlePage(index, development, hmr) {
    const html = fs.readFileSync(index, "utf8");
    const dir = path.dirname(index);
    const { scripts, styles } = scanHtml(html);
    const inputs = new Map([[index, mtime(index)]]);
    const head = [];
    const { plugins, define } = serveStatic();
    const resolveRef = (ref) => (ref.startsWith("/") ? path.join(cwd, ref) : path.resolve(dir, ref));
    const cssTexts = [];
    const urls = [];
    const hot = development && hmr;
    const hotScripts = [];

    for (const s of styles) {
      const file = resolveRef(s.href);
      inputs.set(file, mtime(file));
      cssTexts.push(fs.readFileSync(file, "utf8"));
    }

    for (const s of scripts) {
      const entry = resolveRef(s.src);
      const result = await build({
        entrypoints: [entry],
        target: "browser",
        format: "esm",
        sourcemap: development ? "inline" : "none",
        define: {
          "process.env.NODE_ENV": JSON.stringify(development ? "development" : "production"),
          "import.meta.hot": hot ? "__vv_hot" : "undefined",
          ...define,
        },
        plugins,
        metafile: true,
        throw: false,
        ...(hot ? { [HMR_BUILD]: true } : {}),
      });
      if (!result.success) {
        const text = result.logs.filter((l) => l.level === "error").map((l) => l.message).join("\n");
        const err = new Error(`Bundling ${path.basename(index)} failed:\n${text}`);
        err.logs = result.logs;
        throw err;
      }
      for (const key of Object.keys(result.metafile.inputs)) {
        if (key.includes(":") && !key.startsWith("/")) continue; // a plugin's virtual module
        const file = path.resolve(cwd, key);
        inputs.set(file, mtime(file));
      }
      const js = result.outputs.find((o) => o.kind === "entry-point");
      const css = result.outputs.find((o) => o.kind === "asset" && o.loader === "css");
      const code = (hot ? LIVE_RELOAD_CLIENT : "") + (await js.text());
      if (hot) {
        const info = js[HMR_BUILD];
        hotScripts.push({ entry: info.entry, defs: info.defs, byId: new Map(info.defs.map((d) => [d.id, d.text])) });
      }
      if (css) cssTexts.push(await css.text());
      const base = path.basename(entry).replace(/\.[^.]+$/, "");
      const url = development && hmr ? `/_bun/client/${base}-${js.hash}.js` : `/chunk-${js.hash.slice(0, 8)}.js`;
      assets.set(url, { body: code, type: "text/javascript;charset=utf-8" });
      urls.push(url);
      head.push(
        development && hmr
          ? `<script type="module" crossorigin src="${url}" data-bun-dev-server-script></script>`
          : `<script type="module" crossorigin src="${url}"></script>`,
      );
    }

    let cssUrl = null;
    if (cssTexts.length) {
      const text = cssTexts.join("\n");
      const hash = contentHash(text);
      const url = development && hmr ? `/_bun/asset/${hash}.css` : `/chunk-${hash.slice(0, 8)}.css`;
      cssUrl = url;
      assets.set(url, { body: text, type: "text/css;charset=utf-8" });
      urls.push(url);
      head.unshift(development && hmr ? `<link rel="stylesheet" href="${url}">` : `<link rel="stylesheet" crossorigin href="${url}">`);
    }

    return {
      html: rewriteHtml(html, { remove: [...scripts, ...styles], head }),
      inputs,
      urls,
      index,
      hmr: hot,
      cssUrl,
      // Per module script: the bundle's entry module and its definitions, which
      // the next rebuild is diffed against.
      scripts: hotScripts.map((h) => ({ entry: h.entry, defs: h.byId, list: h.defs })),
    };
  }

  return {
    async serve(bundle, { development, hmr }) {
      if (development && hmr) {
        warn(
          "html-hmr",
          "Bun.serve: hot module replacement works through import.meta.hot, but React Fast Refresh is not " +
            "implemented in the Vivari shim, so an edit with no import.meta.hot.accept() above it reloads the page.",
        );
      }
      const index = bundle.index;
      // Keyed by mode too: the dev and production pages of one file have
      // different URLs, and two servers in one process may use both.
      const key = (development ? (hmr ? "hmr" : "dev") : "prod") + "\0" + index;
      let page = pages.get(key);
      if (!page || (development && !fresh(page))) {
        const next = await bundlePage(index, development, hmr);
        // A rebuilt page's old files are unreachable from its new HTML; keeping
        // them would grow the map by one bundle per save for the whole session.
        if (page) for (const url of page.urls) if (!next.urls.includes(url)) assets.delete(url);
        page = next;
        pages.set(key, page);
        if (page.hmr) watchInputs(page.inputs);
      }
      return new Response(page.html, { headers: { "content-type": "text/html;charset=utf-8" } });
    },
    // A page's socket on HMR_PATH, after the handshake. Inbound frames are only
    // ever a close (the page never sends anything else), answered by ending.
    addClient(socket) {
      clients.add(socket);
      const drop = () => clients.delete(socket);
      socket.on("data", (d) => {
        if (d && d.length && (d[0] & 0x0f) === 0x8) {
          try { socket.end(Uint8Array.of(0x88, 0)); } catch {}
          drop();
        }
      });
      socket.on("close", drop);
      socket.on("error", () => { drop(); try { socket.destroy(); } catch {} });
    },
    close() {
      if (changeTimer) clearTimeout(changeTimer);
      for (const w of watchers.values()) { try { w.close(); } catch {} }
      watchers.clear();
      for (const socket of clients) { try { socket.destroy(); } catch {} }
      clients.clear();
    },
    asset(pathname) {
      const hit = assets.get(pathname);
      if (!hit) return null;
      return new Response(hit.body, { headers: { "content-type": hit.type } });
    },
  };
}
