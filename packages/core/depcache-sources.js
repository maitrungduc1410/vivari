// Where a prebuilt node_modules snapshot for a dep-cache key can come from.
//
// Plain JS with no imports, like manifest-report.js beside it, so the kernel
// worker and scripts/spike-dep-export.mjs run the same code. The worker cannot be
// imported from Node; only the fetching stays there.
//
// A source is one manifest, `{ "<key>": { "asset": "<url>", "bytes"?: n } }`, plus
// how to turn its asset strings into URLs. The embedder's manifest
// (BootOptions.depCacheManifest) comes before the one Vivari ships, so an embedder
// can pin a tree for a key the built-in one also lists.

/** True for a value that can be a manifest: a plain object, not an array. */
export function isManifest(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The snapshot a manifest lists for `key`, as `{ url, bytes }`, or null. A missing
 * or malformed entry, or an asset the resolver cannot turn into a URL, is null:
 * the caller then tries the next source and in the end installs normally.
 */
export function snapshotEntry(manifest, key, resolve) {
  if (!isManifest(manifest) || !Object.prototype.hasOwnProperty.call(manifest, key)) return null;
  const e = manifest[key];
  if (!e || typeof e.asset !== "string" || !e.asset) return null;
  let url;
  try {
    url = resolve(e.asset);
  } catch {
    return null;
  }
  return { url, bytes: typeof e.bytes === "number" && e.bytes > 0 ? e.bytes : undefined };
}

/**
 * The resolver for an embedder manifest: asset URLs are relative to the manifest,
 * the way a stylesheet's are relative to the stylesheet. Throws on a manifest URL
 * that is not absolute, which the SDK resolves against the page before boot.
 */
export function assetResolverFor(manifestUrl) {
  const base = new URL(manifestUrl);
  return (asset) => new URL(asset, base).href;
}

/**
 * A manifest URL fit for a log line: origin and path only. The query is where a
 * signed URL keeps its token, and a terminal is shown to whoever uses the embed.
 */
export function describeManifestUrl(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname + (u.search ? "?…" : "");
  } catch {
    return String(url);
  }
}
