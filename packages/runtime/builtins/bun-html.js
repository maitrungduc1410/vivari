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
// Live reload, not module replacement. Bun's dev server pushes updated modules
// over a WebSocket at /_bun/hmr and `import.meta.hot` is live in the page. Here
// the same socket carries one message: when a file a page was built from
// changes, every connected page reloads, and the reload rebuilds the page.
// `import.meta.hot` stays `undefined`, which is what Bun's own production bundle
// gives code that guards it, so state in the page is lost on each edit. That gap
// is said once per process. The client half is LIVE_RELOAD_CLIENT, prepended to
// each dev client bundle rather than injected as its own tag, because Hamur
// copies the page's tags into its own shell and an extra inline script would
// not come along.
//
// The bundling itself is Bun.build (./bun-build.js), so the output is that
// bundler's: it runs and computes the same thing, and it is not byte-identical to
// Bun's.

import { contentHash } from "./bun-build.js";

export const HMR_PATH = "/_bun/hmr";

// Prepended to every development client bundle, on the bundle's first line so
// the inline source map's line numbers stay right. Guarded so a page with two
// client scripts opens one socket. The URL is root-relative on purpose: under
// the preview a prefix-less WebSocket URL is tunnelled to the page's own port.
export const LIVE_RELOAD_CLIENT =
  "(()=>{if(typeof WebSocket!=='function'||typeof location==='undefined'||globalThis.__vvBunLiveReload)return;" +
  "globalThis.__vvBunLiveReload=1;" +
  "const ws=new WebSocket((location.protocol==='https:'?'wss:':'ws:')+'//'+location.host+'" + HMR_PATH + "');" +
  "ws.onmessage=(e)=>{try{if(JSON.parse(e.data).type==='reload')location.reload();}catch{}};})();";

// One unmasked server text frame (RFC 6455 §5.2). Live-reload messages are a
// few bytes, so the 16-bit length form is the largest this needs.
export function textFrame(text) {
  const payload = new TextEncoder().encode(text);
  if (payload.length > 0xffff) throw new RangeError("live-reload frame too large");
  const head = payload.length < 126 ? [0x81, payload.length] : [0x81, 126, payload.length >> 8, payload.length & 0xff];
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
  // Live reload: the sockets of pages that are open, and one watcher per input
  // file of a page built in hmr mode. Watchers are unref'd: the server is what
  // keeps the process alive, and stop() closes both.
  const clients = new Set();
  const watchers = new Map(); // file -> FSWatcher
  let reloadTimer = null;
  const broadcastReload = () => {
    reloadTimer = null;
    const frame = textFrame(JSON.stringify({ type: "reload" }));
    for (const socket of clients) {
      try { socket.write(frame); } catch {}
    }
  };
  // An editor's save is often several events (truncate, write, rename); one
  // reload for the burst.
  const scheduleReload = () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(broadcastReload, 30);
    if (reloadTimer && typeof reloadTimer.unref === "function") reloadTimer.unref();
  };
  const watchInputs = (inputs) => {
    if (typeof fs.watch !== "function") return;
    for (const file of inputs.keys()) {
      if (watchers.has(file)) continue;
      try {
        const w = fs.watch(file, scheduleReload);
        if (typeof w.unref === "function") w.unref();
        w.on("error", () => { try { w.close(); } catch {} watchers.delete(file); });
        watchers.set(file, w);
      } catch {
        // A file that is gone by now is reported by the rebuild, not here.
      }
    }
  };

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
          "import.meta.hot": "undefined",
          ...define,
        },
        plugins,
        metafile: true,
        throw: false,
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
      const code = (development && hmr ? LIVE_RELOAD_CLIENT : "") + (await js.text());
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

    if (cssTexts.length) {
      const text = cssTexts.join("\n");
      const hash = contentHash(text);
      const url = development && hmr ? `/_bun/asset/${hash}.css` : `/chunk-${hash.slice(0, 8)}.css`;
      assets.set(url, { body: text, type: "text/css;charset=utf-8" });
      urls.push(url);
      head.unshift(development && hmr ? `<link rel="stylesheet" href="${url}">` : `<link rel="stylesheet" crossorigin href="${url}">`);
    }

    return { html: rewriteHtml(html, { remove: [...scripts, ...styles], head }), inputs, urls };
  }

  return {
    async serve(bundle, { development, hmr }) {
      if (development && hmr) {
        warn(
          "html-hmr",
          "Bun.serve: hot module replacement is live reload in the Vivari shim. When a file an HTML route imports " +
            "changes, the open page reloads and is rebuilt; module state is not kept and import.meta.hot is undefined.",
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
        if (development && hmr) watchInputs(page.inputs);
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
      if (reloadTimer) clearTimeout(reloadTimer);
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
