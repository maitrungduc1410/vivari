// `crypto` builtin (Phase 2 #12) — hand-written lib on top of
// internalBinding('crypto'), which is backed by the Rust/Wasm crypto codec
// (packages/crypto: RustCrypto). Node's crypto API is synchronous and
// SubtleCrypto is async-only, so the primitives live in Wasm (like zlib #11).
//
// Covered (S2): createHash (md5/sha1/sha224/256/384/512/512-256), createHmac,
// pbkdf2/pbkdf2Sync, createCipheriv/createDecipheriv for AES-CBC (128/192/256)
// and AES-GCM (128/256) incl. setAAD/getAuthTag/setAuthTag, WebCrypto-backed
// randomBytes/randomFill/randomInt/randomUUID, and a SYMMETRIC KeyObject
// (KeyObject + createSecretKey) so jsonwebtoken@9 HS256/384/512 works.
//
// Covered (S3): scrypt/scryptSync, and the asymmetric surface —
// createPrivateKey/createPublicKey (PKCS#8 'PRIVATE KEY' + SPKI 'PUBLIC KEY' +
// PKCS#1 'RSA PRIVATE/PUBLIC KEY' + SEC1 'EC PRIVATE KEY', PEM or DER),
// asymmetric KeyObjects (ec/ed25519/rsa), createSign/createVerify + one-shot
// sign/verify, RSA publicEncrypt/privateDecrypt (OAEP + PKCS1v15), and
// generateKeyPair(Sync) for 'ec' (prime256v1/secp384r1), 'ed25519' and 'rsa'.
// Unlocks ES256/384 + EdDSA + RS256/384/512 + PS256/384/512 JWTs (jsonwebtoken/
// jose native path). Covered (S3 phase 3): X509Certificate (parse fields,
// .publicKey, fingerprints, verify/checkIssued) — drives jose's importX509. The
// Rust codec does the math; this layer handles PEM<->DER + padding + the stream
// shape.
//
// NOT covered yet (throw loudly): encrypted/passphrase keys, privateEncrypt/
// publicDecrypt, DH/ECDH, JWK.

export default function (exports, require, module, process, internalBinding) {
  const { Buffer } = require("buffer");
  const binding = internalBinding("crypto");

  // --- byte helpers -------------------------------------------------------
  function toBytes(data, inputEncoding) {
    if (data == null) return new Uint8Array(0);
    if (typeof data === "string") return new Uint8Array(Buffer.from(data, inputEncoding || "utf8"));
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return new Uint8Array(Buffer.from(data));
  }
  function concat(chunks) {
    let n = 0;
    for (const c of chunks) n += c.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }
  function encodeOut(bytes, encoding) {
    if (!encoding || encoding === "buffer") return Buffer.from(bytes);
    return Buffer.from(bytes).toString(encoding);
  }

  // --- KeyObject (secret only) --------------------------------------------
  // Minimal `crypto.KeyObject` + `createSecretKey`. This exists so libraries
  // that route key material through Node's KeyObject API work with our
  // HMAC-backed algorithms — chiefly jsonwebtoken@9, whose sign()/verify() do
  // `secret instanceof KeyObject`, convert raw secrets via createSecretKey()
  // (falling back from createPrivateKey/createPublicKey), and require
  // `key.type === 'secret'` before HS* dispatch. jwa (jws' engine) also gates
  // KeyObject support on `typeof crypto.createPublicKey === 'function'` and
  // then feeds the KeyObject straight into `crypto.createHmac(...)`.
  //
  // Only symmetric (secret) keys are real here. createPrivateKey/createPublicKey
  // are callable stubs that THROW — that is deliberate and load-bearing:
  // jsonwebtoken tries them first and falls back to createSecretKey on throw, so
  // a raw HMAC secret becomes a secret KeyObject; and an asymmetric PEM ends up
  // as a secret key that fails the later `type === 'private'/'public'` check with
  // a clear "must be an asymmetric key" error (RS/ES/PS stay unsupported).
  const kKeyObjectBrand = Symbol.for("vivari.crypto.KeyObject");
  const kKeyMaterial = Symbol("kKeyMaterial");

  class KeyObject {
    constructor(type) {
      if (type !== "secret" && type !== "public" && type !== "private") {
        throw new TypeError(`Invalid KeyObject type: ${type}`);
      }
      this._type = type;
      Object.defineProperty(this, kKeyObjectBrand, { value: true });
    }
    get type() {
      return this._type;
    }
  }

  class SecretKeyObject extends KeyObject {
    constructor(bytes) {
      super("secret");
      this[kKeyMaterial] = bytes;
    }
    get symmetricKeySize() {
      return this[kKeyMaterial].length;
    }
    get asymmetricKeyType() {
      return undefined;
    }
    export(options) {
      const buf = Buffer.from(this[kKeyMaterial]);
      if (options && options.format === "jwk") {
        return { kty: "oct", k: buf.toString("base64url") };
      }
      return buf;
    }
  }

  function createSecretKey(key, encoding) {
    const bytes =
      typeof key === "string" ? new Uint8Array(Buffer.from(key, encoding || "utf8")) : toBytes(key);
    return new SecretKeyObject(bytes);
  }

  // Accept a raw secret (string/Buffer/TypedArray) OR a secret KeyObject in the
  // key position of HMAC/cipher and return its raw bytes.
  function keyToBytes(key, inputEncoding) {
    if (key != null && typeof key === "object" && key[kKeyObjectBrand]) {
      if (key.type !== "secret") {
        throw new TypeError("Vivari crypto: expected a secret KeyObject for symmetric operations");
      }
      return key[kKeyMaterial];
    }
    return toBytes(key, inputEncoding);
  }

  // --- Hash / Hmac (one-shot over the binding, buffered in JS) -------------
  // Real Node's Hash/Hmac ARE streams (Transform), so idiomatic code pipes bytes
  // *into* them and then calls .digest() — e.g. corepack does
  // `hash = stream.pipe(createHash(algo))` on a package-manager tarball download,
  // then `hash.digest('hex')`. So Hash/Hmac extend the vendored `Writable`: piped
  // chunks land in `_write` -> update(), and digest() finalises the buffer as
  // before. Built lazily so requiring `crypto` never forces `stream` at boot.
  let _classes = null;
  function classes() {
    if (_classes) return _classes;
    const { Writable } = require("stream");

    class Hash extends Writable {
      constructor(algo, options) {
        super(options);
        this._algo = algo;
        this._chunks = [];
        this._done = false;
      }
      _write(chunk, _enc, cb) {
        try {
          this._chunks.push(toBytes(chunk));
          cb();
        } catch (e) {
          cb(e);
        }
      }
      update(data, inputEncoding) {
        if (this._done) throw new Error("Digest already called");
        this._chunks.push(toBytes(data, inputEncoding));
        return this;
      }
      digest(encoding) {
        if (this._done) throw new Error("Digest already called");
        this._done = true;
        return encodeOut(binding.digest(this._algo, concat(this._chunks)), encoding);
      }
      copy() {
        const h = new Hash(this._algo);
        h._chunks = this._chunks.slice();
        return h;
      }
    }

    class Hmac extends Writable {
      constructor(algo, key, options) {
        super(options);
        this._algo = algo;
        this._key = keyToBytes(key);
        this._chunks = [];
        this._done = false;
      }
      _write(chunk, _enc, cb) {
        try {
          this._chunks.push(toBytes(chunk));
          cb();
        } catch (e) {
          cb(e);
        }
      }
      update(data, inputEncoding) {
        if (this._done) throw new Error("Digest already called");
        this._chunks.push(toBytes(data, inputEncoding));
        return this;
      }
      digest(encoding) {
        if (this._done) throw new Error("Digest already called");
        this._done = true;
        return encodeOut(binding.hmac(this._algo, this._key, concat(this._chunks)), encoding);
      }
    }

    // Sign/Verify are Writable streams too (Node's are), so `stream.pipe(sign)`
    // then `sign.sign(key)` works. Buffered like Hash, signed one-shot in Wasm.
    class Sign extends Writable {
      constructor(algorithm, options) {
        super(options);
        this._algo = algorithm;
        this._chunks = [];
      }
      _write(chunk, enc, cb) {
        try {
          this._chunks.push(toBytes(chunk, enc));
          cb();
        } catch (e) {
          cb(e);
        }
      }
      update(data, inputEncoding) {
        this._chunks.push(toBytes(data, inputEncoding));
        return this;
      }
      sign(privateKey, outputEncoding) {
        const sig = doSign(resolveSignKey(privateKey, "private"), this._algo, concat(this._chunks));
        return outputEncoding ? Buffer.from(sig).toString(outputEncoding) : Buffer.from(sig);
      }
    }

    class Verify extends Writable {
      constructor(algorithm, options) {
        super(options);
        this._algo = algorithm;
        this._chunks = [];
      }
      _write(chunk, enc, cb) {
        try {
          this._chunks.push(toBytes(chunk, enc));
          cb();
        } catch (e) {
          cb(e);
        }
      }
      update(data, inputEncoding) {
        this._chunks.push(toBytes(data, inputEncoding));
        return this;
      }
      verify(key, signature, signatureEncoding) {
        const sig =
          typeof signature === "string"
            ? new Uint8Array(Buffer.from(signature, signatureEncoding || "hex"))
            : toBytes(signature);
        return doVerify(resolveSignKey(key, "public"), this._algo, concat(this._chunks), sig);
      }
    }

    _classes = { Hash, Hmac, Sign, Verify };
    return _classes;
  }

  // --- AES ciphers --------------------------------------------------------
  // Node's Cipheriv/Decipheriv stream; our codec is one-shot, so update()
  // buffers and final() does the work (Buffer.concat([c.update(x), c.final()])
  // yields the full result). GCM appends/consumes a 16-byte auth tag.
  function parseAlgo(algorithm) {
    const parts = String(algorithm).toLowerCase().split("-");
    if (parts[0] !== "aes" || parts.length < 3) {
      throw new Error(`Vivari crypto: unsupported cipher '${algorithm}' (only aes-<128|192|256>-<cbc|gcm>)`);
    }
    const mode = parts[2];
    if (mode !== "cbc" && mode !== "gcm") {
      throw new Error(`Vivari crypto: unsupported cipher mode '${mode}' (only cbc, gcm)`);
    }
    return { mode };
  }

  class Cipheriv {
    constructor(algorithm, key, iv) {
      this._mode = parseAlgo(algorithm).mode;
      this._key = keyToBytes(key);
      this._iv = toBytes(iv);
      this._chunks = [];
      this._aad = null;
      this._authTag = null;
      this._autoPad = true;
      this._done = false;
    }
    setAutoPadding(v = true) {
      if (this._mode === "cbc" && !v) {
        throw new Error("Vivari crypto: cipher.setAutoPadding(false) is not supported");
      }
      return this;
    }
    setAAD(buffer) {
      this._aad = toBytes(buffer);
      return this;
    }
    update(data, inputEncoding, outputEncoding) {
      this._chunks.push(toBytes(data, inputEncoding));
      return outputEncoding ? "" : Buffer.alloc(0);
    }
    final(outputEncoding) {
      if (this._done) throw new Error("Cipher final already called");
      this._done = true;
      const pt = concat(this._chunks);
      let out;
      if (this._mode === "gcm") {
        const ctTag = this._aesGcm(pt);
        this._authTag = Buffer.from(ctTag.subarray(ctTag.length - 16));
        out = ctTag.subarray(0, ctTag.length - 16);
      } else {
        out = binding.aesCbcEncrypt(this._key, this._iv, pt);
      }
      return encodeOut(out, outputEncoding);
    }
    _aesGcm(pt) {
      return binding.aesGcmEncrypt(this._key, this._iv, this._aad, pt);
    }
    getAuthTag() {
      if (this._mode !== "gcm") throw new Error("getAuthTag is only valid for GCM");
      if (!this._authTag) throw new Error("getAuthTag can only be called after final()");
      return this._authTag;
    }
  }

  class Decipheriv {
    constructor(algorithm, key, iv) {
      this._mode = parseAlgo(algorithm).mode;
      this._key = keyToBytes(key);
      this._iv = toBytes(iv);
      this._chunks = [];
      this._aad = null;
      this._authTag = null;
      this._done = false;
    }
    setAutoPadding(v = true) {
      if (this._mode === "cbc" && !v) {
        throw new Error("Vivari crypto: decipher.setAutoPadding(false) is not supported");
      }
      return this;
    }
    setAAD(buffer) {
      this._aad = toBytes(buffer);
      return this;
    }
    setAuthTag(buffer) {
      this._authTag = toBytes(buffer);
      return this;
    }
    update(data, inputEncoding, outputEncoding) {
      this._chunks.push(toBytes(data, inputEncoding));
      return outputEncoding ? "" : Buffer.alloc(0);
    }
    final(outputEncoding) {
      if (this._done) throw new Error("Decipher final already called");
      this._done = true;
      const ct = concat(this._chunks);
      let out;
      if (this._mode === "gcm") {
        if (!this._authTag) throw new Error("Decipher (GCM) requires setAuthTag() before final()");
        out = binding.aesGcmDecrypt(this._key, this._iv, this._aad, concat([ct, this._authTag]));
      } else {
        out = binding.aesCbcDecrypt(this._key, this._iv, ct);
      }
      return encodeOut(out, outputEncoding);
    }
  }

  // --- PBKDF2 -------------------------------------------------------------
  function pbkdf2Sync(password, salt, iterations, keylen, digest = "sha1") {
    return Buffer.from(binding.pbkdf2(digest, toBytes(password), toBytes(salt), iterations, keylen));
  }
  function pbkdf2(password, salt, iterations, keylen, digest, callback) {
    if (typeof digest === "function") {
      callback = digest;
      digest = "sha1";
    }
    let out = null;
    let err = null;
    try {
      out = pbkdf2Sync(password, salt, iterations, keylen, digest);
    } catch (e) {
      err = e;
    }
    queueMicrotask(() => (err ? callback(err) : callback(null, out)));
  }

  // --- randomness (WebCrypto-backed, synchronous) -------------------------
  const webcrypto = globalThis.crypto;
  // Node's randomFillSync fills a view on a SharedArrayBuffer; WebCrypto's
  // getRandomValues refuses one, as Node's own does. Emscripten's pthread builds
  // (sharp's wasm32 one) fill random bytes straight into their shared Wasm memory
  // with randomFillSync, and Rust's hash maps seed themselves from it, so the refusal
  // became a panic in resvg: a shared view is filled through a scratch buffer.
  const isShared = (b) => typeof SharedArrayBuffer === "function" && b instanceof SharedArrayBuffer;
  function fillRandom(view) {
    const u8 = view instanceof Uint8Array ? view : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const shared = isShared(u8.buffer);
    for (let off = 0; off < u8.length; off += 65536) {
      const chunk = u8.subarray(off, Math.min(off + 65536, u8.length));
      if (shared) chunk.set(webcrypto.getRandomValues(new Uint8Array(chunk.length)));
      else webcrypto.getRandomValues(chunk);
    }
    return view;
  }
  function randomBytes(size, cb) {
    const buf = Buffer.alloc(size);
    fillRandom(buf);
    if (typeof cb === "function") {
      queueMicrotask(() => cb(null, buf));
      return undefined;
    }
    return buf;
  }
  function randomFillSync(buf, offset = 0, size) {
    const len = size == null ? buf.length - offset : size;
    fillRandom(buf.subarray ? buf.subarray(offset, offset + len) : new Uint8Array(buf.buffer, buf.byteOffset + offset, len));
    return buf;
  }
  function randomFill(buf, offset, size, cb) {
    if (typeof offset === "function") { cb = offset; offset = 0; size = buf.length; }
    else if (typeof size === "function") { cb = size; size = buf.length - offset; }
    randomFillSync(buf, offset, size);
    queueMicrotask(() => cb(null, buf));
  }
  function randomInt(min, max, cb) {
    if (max === undefined) { max = min; min = 0; }
    const range = max - min;
    const val = min + Math.floor((fillRandom(new Uint32Array(1))[0] / 4294967296) * range);
    if (typeof cb === "function") { queueMicrotask(() => cb(null, val)); return undefined; }
    return val;
  }
  function randomUUID() {
    if (webcrypto && typeof webcrypto.randomUUID === "function") return webcrypto.randomUUID();
    const b = randomBytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = b.toString("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  // --- S3: asymmetric KeyObjects + PEM<->DER ------------------------------
  // Keys cross into the Wasm codec as PKCS#8 DER (private) / SPKI DER (public);
  // this layer parses/emits the PEM envelope and tracks type + curve for the
  // Node-facing KeyObject surface (asymmetricKeyType / asymmetricKeyDetails).
  function pemToDer(pem) {
    const m = /-----BEGIN ([A-Z0-9 ]+?)-----([\s\S]*?)-----END \1-----/.exec(pem);
    if (!m) return null;
    const b64 = m[2].replace(/[^A-Za-z0-9+/=]/g, "");
    return { label: m[1], der: new Uint8Array(Buffer.from(b64, "base64")) };
  }
  function derToPem(der, label) {
    const b64 = Buffer.from(der).toString("base64");
    const lines = b64.match(/.{1,64}/g) || [""];
    return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
  }

  // The JWK members Node insists on, per key type, in the order it checks them
  // (internal/crypto/keys.js). Anything absent is an ERR_INVALID_ARG_TYPE naming
  // the field — including RSA's dp/dq/qi, which RFC 7518 calls optional and Node
  // requires anyway.
  function requireJwkFields(jwk, isPrivate) {
    const need =
      jwk.kty === "OKP"
        ? ["crv", "x", ...(isPrivate ? ["d"] : [])]
        : jwk.kty === "EC"
          ? ["crv", "x", "y", ...(isPrivate ? ["d"] : [])]
          : jwk.kty === "RSA"
            ? ["n", "e", ...(isPrivate ? ["d", "p", "q", "dp", "dq", "qi"] : [])]
            : null;
    if (!need) {
      const err = new TypeError(`The property 'key.kty' must be one of: 'RSA', 'EC', 'OKP'. Received ${jwk.kty}`);
      err.code = "ERR_INVALID_ARG_VALUE";
      throw err;
    }
    for (const f of need) {
      if (typeof jwk[f] !== "string") {
        const err = new TypeError(
          `The "key.${f}" property must be of type string. Received ${jwk[f] === undefined ? "undefined" : typeof jwk[f]}`,
        );
        err.code = "ERR_INVALID_ARG_TYPE";
        throw err;
      }
    }
  }

  // Pull a PKCS#8/SPKI DER out of any accepted key input; `isPrivate` records
  // which envelope it came from (PEM label wins; DER falls back to `want`).
  function extractKeyDer(input, want) {
    let keyData = input;
    let format = "pem";
    const isOpts =
      input &&
      typeof input === "object" &&
      typeof input !== "string" &&
      !Buffer.isBuffer(input) &&
      !ArrayBuffer.isView(input) &&
      !(input instanceof ArrayBuffer) &&
      "key" in input;
    if (isOpts) {
      if (input.passphrase != null) {
        throw new Error("Vivari crypto: encrypted/passphrase-protected keys are not supported yet");
      }
      keyData = input.key;
      format = input.format || "pem";
    }
    if (typeof keyData === "string") format = "pem";
    if (format === "pem") {
      const pemStr = typeof keyData === "string" ? keyData : Buffer.from(toBytes(keyData)).toString("utf8");
      const parsed = pemToDer(pemStr);
      if (!parsed) throw new Error("Vivari crypto: could not parse PEM key");
      if (parsed.label === "PRIVATE KEY") return { der: parsed.der, isPrivate: true };
      if (parsed.label === "PUBLIC KEY") return { der: parsed.der, isPrivate: false };
      // Traditional RSA PEMs (PKCS#1); normalized to PKCS#8/SPKI by createPrivate/PublicKey.
      if (parsed.label === "RSA PRIVATE KEY") return { der: parsed.der, isPrivate: true };
      if (parsed.label === "RSA PUBLIC KEY") return { der: parsed.der, isPrivate: false };
      // Traditional SEC1 EC private key; normalized to PKCS#8 by createPrivateKey.
      if (parsed.label === "EC PRIVATE KEY") return { der: parsed.der, isPrivate: true };
      // An X.509 certificate: like Node, createPublicKey extracts its SPKI. This is
      // how jose's importX509 obtains a public key (createPublicKey(certPem)).
      if (parsed.label === "CERTIFICATE") {
        if (want === "private") throw new Error("Vivari crypto: a certificate has no private key");
        return { der: binding.x509Parse(parsed.der).spkiDer, isPrivate: false };
      }
      if (parsed.label === "ENCRYPTED PRIVATE KEY") {
        throw new Error("Vivari crypto: encrypted PKCS#8 keys are not supported yet");
      }
      throw new Error(
        `Vivari crypto: unsupported PEM key '${parsed.label}' (PKCS#8 'PRIVATE KEY' / SPKI 'PUBLIC KEY' / PKCS#1 'RSA PRIVATE/PUBLIC KEY' / SEC1 'EC PRIVATE KEY' / X.509 'CERTIFICATE')`,
      );
    }
    if (format === "der") return { der: toBytes(keyData), isPrivate: want === "private" };
    // A JWK comes in as a plain object, not bytes: this is how a key arrives from
    // a JWKS endpoint, and jose's importJWK routes through createPublicKey with
    // format 'jwk'. A `d` is what makes it private, exactly as RFC 7517 has it.
    if (format === "jwk") {
      const jwk = keyData;
      if (!jwk || typeof jwk !== "object") throw new Error("Vivari crypto: a jwk key must be an object");
      // What is being asked for decides, not what the JWK carries: Node's
      // createPublicKey(privateJwk) hands back the PUBLIC key rather than
      // refusing, the same way it does for a private PEM.
      const isPrivate = want === "private";
      // Node validates the members each kty needs, in this order, and reports a
      // missing one as a plain argument-type error naming the field. Callers
      // (jose, and anything reading a JWKS) branch on that code, so it is part
      // of the contract, not decoration.
      requireJwkFields(jwk, isPrivate);
      const raw = (v) => (v === undefined ? undefined : new Uint8Array(Buffer.from(String(v), "base64url")));
      if (isPrivate) {
        return {
          der: binding.jwkPrivateToDer(jwk.kty, jwk.crv, {
            d: raw(jwk.d),
            n: raw(jwk.n),
            e: raw(jwk.e),
            p: raw(jwk.p),
            q: raw(jwk.q),
          }),
          isPrivate: true,
        };
      }
      const isRsa = jwk.kty === "RSA";
      return {
        der: binding.jwkPublicToDer(jwk.kty, jwk.crv, raw(isRsa ? jwk.n : jwk.x), raw(isRsa ? jwk.e : jwk.y)),
        isPrivate: false,
      };
    }
    throw new Error(`Vivari crypto: unsupported key format '${format}'`);
  }

  // OpenSSL's curve names (what asymmetricKeyDetails reports) → the JOSE registry
  // names a JWK must carry. The two vocabularies disagree for exactly these
  // curves, and a JWK with `crv: "prime256v1"` is not a JWK anyone will accept.
  const JWK_CURVES = { prime256v1: "P-256", secp384r1: "P-384", secp521r1: "P-521" };

  class AsymmetricKeyObject extends KeyObject {
    constructor(type, der, descriptor) {
      super(type);
      this[kKeyMaterial] = der;
      // descriptor: "ed25519" | "ec:prime256v1" | "ec:secp384r1" | "rsa:<bits>"
      const [kt, detail] = String(descriptor).split(":");
      this._asymmetricKeyType = kt;
      if (kt === "rsa") {
        this._details = detail ? { modulusLength: Number(detail) } : {};
      } else {
        this._details = detail ? { namedCurve: detail } : {};
      }
    }
    get asymmetricKeyType() {
      return this._asymmetricKeyType;
    }
    get asymmetricKeyDetails() {
      return { ...this._details };
    }
    export(options = {}) {
      const format = options.format || "pem";
      // JWK (RFC 7517). `kty` and `crv` come from what this object already knows;
      // the numbers come from the codec, which holds the parsed key — see
      // jwk_public_fields in packages/crypto. This is the export jose reaches for
      // when a caller hands it a KeyObject and it needs a JWKS entry, and the
      // shape has to be exact: a JWK is matched field by field by whoever
      // consumes it.
      if (format === "jwk") {
        const der = this[kKeyMaterial];
        const priv = this._type === "private";
        const fields = priv ? binding.jwkPrivate(der) : binding.jwkPublic(der);
        const kty = this._asymmetricKeyType === "rsa" ? "RSA" : this._asymmetricKeyType === "ed25519" ? "OKP" : "EC";
        const crv =
          kty === "OKP" ? "Ed25519" : kty === "EC" ? JWK_CURVES[this._details.namedCurve] : undefined;
        return crv ? { kty, crv, ...fields } : { kty, ...fields };
      }
      const der = this[kKeyMaterial];
      if (format === "der") return Buffer.from(der);
      if (options.type && options.type !== "pkcs8" && options.type !== "spki") {
        throw new Error(`Vivari crypto: key export type '${options.type}' is not supported yet (pkcs8/spki only)`);
      }
      return derToPem(der, this._type === "private" ? "PRIVATE KEY" : "PUBLIC KEY");
    }
  }

  function unwrapKeyObjectOpts(input) {
    if (
      input &&
      typeof input === "object" &&
      !input[kKeyObjectBrand] &&
      "key" in input &&
      input.key &&
      input.key[kKeyObjectBrand]
    ) {
      return input.key;
    }
    return input;
  }

  function createPrivateKey(input) {
    input = unwrapKeyObjectOpts(input);
    if (input && typeof input === "object" && input[kKeyObjectBrand]) {
      if (input.type === "private") return input;
      throw new Error("Vivari crypto: createPrivateKey requires a private key");
    }
    const { der, isPrivate } = extractKeyDer(input, "private");
    if (!isPrivate) throw new Error("Vivari crypto: expected a private key, got a public key");
    const norm = binding.normalizePrivate(der);
    return new AsymmetricKeyObject("private", norm, binding.inspectPrivate(norm));
  }

  function createPublicKey(input) {
    input = unwrapKeyObjectOpts(input);
    if (input && typeof input === "object" && input[kKeyObjectBrand]) {
      if (input.type === "public") return input;
      if (input.type === "private") {
        const spki = binding.publicFromPrivate(input[kKeyMaterial]);
        return new AsymmetricKeyObject("public", spki, binding.inspectPublic(spki));
      }
      throw new Error("Vivari crypto: cannot derive a public key from a secret key");
    }
    const { der, isPrivate } = extractKeyDer(input, "public");
    if (isPrivate) {
      const spki = binding.publicFromPrivate(der);
      return new AsymmetricKeyObject("public", spki, binding.inspectPublic(spki));
    }
    const norm = binding.normalizePublic(der);
    return new AsymmetricKeyObject("public", norm, binding.inspectPublic(norm));
  }

  // crypto.constants, from the one table (internalBinding('constants').crypto),
  // which is where Node reads it too. This was a local copy of the seven RSA
  // padding/salt values the signer below honours — right for the signer, and the
  // other 49 names a caller might read came back undefined.
  const RSA_CONSTANTS = internalBinding("constants").crypto;
  // defaultCipherList is a lib-level value on Node, not part of the internal
  // table: it starts as the core list and is what --tls-cipher-list would replace.
  // Keeping it here rather than in the table is what keeps the deprecated
  // `constants` module's key set equal to Node's, which aggregates only the table.
  const CRYPTO_CONSTANTS = { ...RSA_CONSTANTS, defaultCipherList: RSA_CONSTANTS.defaultCoreCipherList };

  // A `{ key, ... }` options object (vs a bare KeyObject / PEM / DER buffer).
  function isKeyOptions(x) {
    return (
      x &&
      typeof x === "object" &&
      typeof x !== "string" &&
      !x[kKeyObjectBrand] &&
      !Buffer.isBuffer(x) &&
      !ArrayBuffer.isView(x) &&
      !(x instanceof ArrayBuffer) &&
      "key" in x
    );
  }

  // OpenSSL-style algorithm names ('RSA-SHA256', 'sha256', 'SHA256') -> digest.
  // Ignored for Ed25519 (algorithm is null/undefined there).
  function normalizeSignAlgo(algo) {
    if (!algo) return "";
    return String(algo).toLowerCase().replace(/^rsa-/, "");
  }

  // Resolve a key argument (KeyObject | PEM | DER | { key, dsaEncoding, padding,
  // saltLength }) to its DER + type + the ECDSA/RSA signature preferences.
  function resolveSignKey(key, want) {
    let dsaEncoding, padding, saltLength;
    if (isKeyOptions(key)) {
      dsaEncoding = key.dsaEncoding;
      padding = key.padding;
      saltLength = key.saltLength;
    }
    const ko = want === "private" ? createPrivateKey(key) : createPublicKey(key);
    return { der: ko[kKeyMaterial], keyType: ko.asymmetricKeyType, dsaEncoding, padding, saltLength };
  }

  // Route to RSA (RS*/PS*) vs EC/Ed25519 based on the key's type.
  function doSign(resolved, algorithm, data) {
    const { der, keyType, dsaEncoding, padding, saltLength } = resolved;
    const digestAlgo = normalizeSignAlgo(algorithm);
    if (keyType === "rsa") {
      const pss = padding === RSA_CONSTANTS.RSA_PKCS1_PSS_PADDING;
      return binding.rsaSign(der, digestAlgo, data, pss, saltLength == null ? -1 : saltLength | 0);
    }
    return binding.asymSign(der, digestAlgo, data, dsaEncoding === "ieee-p1363");
  }
  function doVerify(resolved, algorithm, data, sig) {
    const { der, keyType, dsaEncoding, padding, saltLength } = resolved;
    const digestAlgo = normalizeSignAlgo(algorithm);
    if (keyType === "rsa") {
      const pss = padding === RSA_CONSTANTS.RSA_PKCS1_PSS_PADDING;
      return binding.rsaVerify(der, digestAlgo, data, sig, pss, saltLength == null ? -1 : saltLength | 0);
    }
    return binding.asymVerify(der, digestAlgo, data, sig, dsaEncoding === "ieee-p1363");
  }

  // --- S3: one-shot sign / verify (crypto.sign / crypto.verify) -----------
  function sign(algorithm, data, key, callback) {
    const sig = Buffer.from(doSign(resolveSignKey(key, "private"), algorithm, toBytes(data)));
    if (typeof callback === "function") {
      queueMicrotask(() => callback(null, sig));
      return undefined;
    }
    return sig;
  }
  function verify(algorithm, data, key, signature, callback) {
    const ok = doVerify(resolveSignKey(key, "public"), algorithm, toBytes(data), toBytes(signature));
    if (typeof callback === "function") {
      queueMicrotask(() => callback(null, ok));
      return undefined;
    }
    return ok;
  }

  // --- S3: scrypt ---------------------------------------------------------
  const SCRYPT_DEFAULTS = { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };
  function scryptSync(password, salt, keylen, options = {}) {
    const N = options.N ?? options.cost ?? SCRYPT_DEFAULTS.N;
    const r = options.r ?? options.blockSize ?? SCRYPT_DEFAULTS.r;
    const p = options.p ?? options.parallelization ?? SCRYPT_DEFAULTS.p;
    const maxmem = options.maxmem ?? SCRYPT_DEFAULTS.maxmem;
    if (128 * N * r > maxmem) {
      throw new Error("Vivari crypto: scrypt: memory limit exceeded (raise `maxmem`)");
    }
    return Buffer.from(binding.scrypt(toBytes(password), toBytes(salt), N, r, p, keylen));
  }
  function scrypt(password, salt, keylen, options, callback) {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    let out = null;
    let err = null;
    try {
      out = scryptSync(password, salt, keylen, options);
    } catch (e) {
      err = e;
    }
    queueMicrotask(() => (err ? callback(err) : callback(null, out)));
  }

  // --- HKDF (RFC 5869) ----------------------------------------------------
  // Extract-then-expand over the HMAC we already have. Written here rather than
  // in the Rust codec because that is all HKDF is — two loops around HMAC — and
  // a second implementation of the same primitive is a second thing to keep
  // right. The callers that want it (jose, iron-webcrypto/@hapi/iron, WebAuthn
  // and session libraries deriving a key per purpose from one secret) reach for
  // hkdfSync directly, and it was simply absent: `crypto.hkdfSync is not a
  // function`, which reads as "this Node is too old" rather than "this runtime
  // has a gap".
  function hkdfSync(digest, ikm, salt, info, keylen) {
    const hashLen = binding.digest(digest, new Uint8Array(0)).length;
    const max = 255 * hashLen;
    if (!Number.isInteger(keylen) || keylen < 0) {
      const err = new RangeError(
        `The value of "length" is out of range. It must be >= 0 && <= ${max}. Received ${keylen}`,
      );
      err.code = "ERR_OUT_OF_RANGE";
      throw err;
    }
    // Node's two refusals at the edges, and neither is the RangeError the shape
    // of this argument suggests — both were checked against the real thing.
    // Past 255·HashLen the expand loop runs out of counter (RFC 5869 §2.3), and
    // Node reports that as an invalid key length; a zero length fails further
    // down, in the derive itself, as a bare Error.
    if (keylen > max) {
      const err = new Error("Invalid key length");
      err.code = "ERR_CRYPTO_INVALID_KEYLEN";
      throw err;
    }
    if (keylen === 0) throw new Error("Deriving bits failed");
    const keyBytes = ikm && ikm[kKeyObjectBrand] ? ikm[kKeyMaterial] : toBytes(ikm);
    // A zero-length salt means "a string of HashLen zeros" (RFC 5869 §2.2), which
    // is not the same as no salt and is what every interop test uses.
    const saltBytes = toBytes(salt);
    const prk = binding.hmac(digest, saltBytes.length ? saltBytes : new Uint8Array(hashLen), keyBytes);
    const infoBytes = toBytes(info);
    const out = new Uint8Array(keylen);
    let prev = new Uint8Array(0);
    for (let i = 1, off = 0; off < keylen; i++) {
      const block = new Uint8Array(prev.length + infoBytes.length + 1);
      block.set(prev, 0);
      block.set(infoBytes, prev.length);
      block[block.length - 1] = i;
      prev = binding.hmac(digest, prk, block);
      out.set(prev.subarray(0, Math.min(prev.length, keylen - off)), off);
      off += prev.length;
    }
    // Node hands back an ArrayBuffer here, not a Buffer — unusually for this API
    // family, and callers do `new Uint8Array(result)` on the strength of it.
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  }
  function hkdf(digest, ikm, salt, info, keylen, callback) {
    let out = null;
    let err = null;
    try {
      out = hkdfSync(digest, ikm, salt, info, keylen);
    } catch (e) {
      err = e;
    }
    queueMicrotask(() => (err ? callback(err) : callback(null, out)));
  }

  // --- S3: generateKeyPair (ec / ed25519) ---------------------------------
  function encodeGeneratedKey(keyObj, encoding) {
    return encoding ? keyObj.export(encoding) : keyObj;
  }
  function generateKeyPairSync(type, options = {}) {
    const kp = binding.generateKeyPair(type, options);
    const priv = new AsymmetricKeyObject("private", kp.privateDer, binding.inspectPrivate(kp.privateDer));
    const pub = new AsymmetricKeyObject("public", kp.publicDer, binding.inspectPublic(kp.publicDer));
    return {
      publicKey: encodeGeneratedKey(pub, options.publicKeyEncoding),
      privateKey: encodeGeneratedKey(priv, options.privateKeyEncoding),
    };
  }
  function generateKeyPair(type, options, callback) {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    let res = null;
    let err = null;
    try {
      res = generateKeyPairSync(type, options);
    } catch (e) {
      err = e;
    }
    queueMicrotask(() => (err ? callback(err) : callback(null, res.publicKey, res.privateKey)));
  }

  // --- S3 phase 2: RSA encrypt/decrypt (publicEncrypt / privateDecrypt) -----
  // Node default padding is RSA_PKCS1_OAEP_PADDING with oaepHash 'sha1'; passing
  // RSA_PKCS1_PADDING selects RSAES-PKCS1-v1_5.
  function rsaCipherKey(keyLike, want) {
    let padding = RSA_CONSTANTS.RSA_PKCS1_OAEP_PADDING;
    let oaepHash = "sha1";
    if (isKeyOptions(keyLike)) {
      if (keyLike.padding != null) padding = keyLike.padding;
      if (keyLike.oaepHash) oaepHash = keyLike.oaepHash;
      if (keyLike.oaepLabel != null) throw new Error("Vivari crypto: oaepLabel is not supported yet");
    }
    if (padding !== RSA_CONSTANTS.RSA_PKCS1_OAEP_PADDING && padding !== RSA_CONSTANTS.RSA_PKCS1_PADDING) {
      throw new Error("Vivari crypto: only RSA_PKCS1_OAEP_PADDING and RSA_PKCS1_PADDING are supported");
    }
    const ko = want === "public" ? createPublicKey(keyLike) : createPrivateKey(keyLike);
    if (ko.asymmetricKeyType !== "rsa") {
      throw new Error(`Vivari crypto: publicEncrypt/privateDecrypt require an RSA key (got ${ko.asymmetricKeyType})`);
    }
    return { der: ko[kKeyMaterial], oaep: padding === RSA_CONSTANTS.RSA_PKCS1_OAEP_PADDING, oaepHash };
  }
  function publicEncrypt(keyLike, buffer) {
    const { der, oaep, oaepHash } = rsaCipherKey(keyLike, "public");
    return Buffer.from(binding.rsaEncrypt(der, toBytes(buffer), oaep, oaepHash));
  }
  function privateDecrypt(keyLike, buffer) {
    const { der, oaep, oaepHash } = rsaCipherKey(keyLike, "private");
    return Buffer.from(binding.rsaDecrypt(der, toBytes(buffer), oaep, oaepHash));
  }

  // --- S3 phase 3: X.509 (new X509Certificate(...)) --------------------------
  const kX509Der = Symbol("kX509Der");
  const kX509Info = Symbol("kX509Info");
  const kX509Spki = Symbol("kX509Spki");

  // OID -> OpenSSL short name for RDN rendering (Node's subject/issuer strings).
  const RDN_SHORT = {
    "2.5.4.3": "CN",
    "2.5.4.6": "C",
    "2.5.4.7": "L",
    "2.5.4.8": "ST",
    "2.5.4.9": "street",
    "2.5.4.10": "O",
    "2.5.4.11": "OU",
    "2.5.4.5": "serialNumber",
    "2.5.4.4": "SN",
    "2.5.4.42": "GN",
    "1.2.840.113549.1.9.1": "emailAddress",
    "0.9.2342.19200300.100.1.25": "DC",
    "0.9.2342.19200300.100.1.1": "UID",
  };
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const formatName = (rdns) => rdns.map((r) => `${RDN_SHORT[r.oid] || r.oid}=${r.value}`).join("\n");
  // OpenSSL/Node validFrom/validTo format: e.g. "Sep  1 00:00:00 2024 GMT".
  const opensslTime = (sec) => {
    const d = new Date(sec * 1000);
    const day = String(d.getUTCDate()).padStart(2, " ");
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mm = String(d.getUTCMinutes()).padStart(2, "0");
    const ss = String(d.getUTCSeconds()).padStart(2, "0");
    return `${MONTHS[d.getUTCMonth()]} ${day} ${hh}:${mm}:${ss} ${d.getUTCFullYear()} GMT`;
  };
  const shaHex = (algo, bytes) => {
    const h = new (classes().Hash)(algo);
    h.update(Buffer.from(bytes));
    return h.digest("hex");
  };
  const fpFmt = (hex) => hex.toUpperCase().match(/../g).join(":");

  class X509Certificate {
    constructor(input) {
      const asStr =
        typeof input === "string"
          ? input
          : input && (Buffer.isBuffer(input) || ArrayBuffer.isView(input) || input instanceof ArrayBuffer)
            ? Buffer.from(toBytes(input)).toString("latin1")
            : null;
      if (asStr === null) {
        throw new Error("Vivari crypto: X509Certificate requires a PEM string or DER Buffer");
      }
      let der;
      if (asStr.includes("-----BEGIN")) {
        const parsed = pemToDer(asStr);
        if (!parsed || parsed.label !== "CERTIFICATE") {
          throw new Error("Vivari crypto: X509Certificate expects a 'CERTIFICATE' PEM");
        }
        der = parsed.der;
      } else {
        der = toBytes(input);
      }
      this[kX509Der] = der;
      const { json, spkiDer } = binding.x509Parse(der);
      this[kX509Info] = JSON.parse(json);
      this[kX509Spki] = spkiDer;
    }
    get raw() {
      return Buffer.from(this[kX509Der]);
    }
    get subject() {
      return formatName(this[kX509Info].subject);
    }
    get issuer() {
      return formatName(this[kX509Info].issuer);
    }
    get subjectAltName() {
      const san = this[kX509Info].subjectAltName;
      if (!san || san.length === 0) return undefined;
      return san.map((e) => `${e.kind}:${e.value}`).join(", ");
    }
    get serialNumber() {
      return this[kX509Info].serialNumber;
    }
    get validFrom() {
      return opensslTime(this[kX509Info].notBefore);
    }
    get validTo() {
      return opensslTime(this[kX509Info].notAfter);
    }
    get validFromDate() {
      return new Date(this[kX509Info].notBefore * 1000);
    }
    get validToDate() {
      return new Date(this[kX509Info].notAfter * 1000);
    }
    get keyUsage() {
      const ku = this[kX509Info].keyUsage;
      return ku && ku.length ? ku.slice() : undefined;
    }
    get ca() {
      return !!this[kX509Info].ca;
    }
    get fingerprint() {
      return fpFmt(shaHex("sha1", this[kX509Der]));
    }
    get fingerprint256() {
      return fpFmt(shaHex("sha256", this[kX509Der]));
    }
    get fingerprint512() {
      return fpFmt(shaHex("sha512", this[kX509Der]));
    }
    get publicKey() {
      return createPublicKey({ key: Buffer.from(this[kX509Spki]), format: "der", type: "spki" });
    }
    toString() {
      return derToPem(this[kX509Der], "CERTIFICATE");
    }
    toJSON() {
      return this.toString();
    }
    // Verify this cert's signature with `publicKey` (the issuer's key; the cert's
    // own key for a self-signed cert).
    verify(publicKey) {
      const pub = createPublicKey(publicKey);
      return binding.x509Verify(this[kX509Der], pub[kKeyMaterial]);
    }
    // True when `other` issued this cert: issuer/subject names line up AND this
    // cert's signature verifies under other's public key.
    checkIssued(other) {
      if (!(other instanceof X509Certificate)) {
        throw new Error("Vivari crypto: checkIssued expects an X509Certificate");
      }
      if (this.issuer !== other.subject) return false;
      return this.verify(other.publicKey);
    }
  }

  const notSupported = (name) => () => {
    throw new Error(`Vivari crypto: ${name} is not supported yet`);
  };

  // --- timingSafeEqual -----------------------------------------------------
  // This one has to EXIST, not just be correct. Auth code routinely writes
  // `crypto.timingSafeEqual ? crypto.timingSafeEqual(a, b) : a === b` — so while
  // it was missing here, every such call site silently degraded a token/HMAC
  // comparison to `===` and reintroduced exactly the timing leak the call was
  // there to prevent. Nothing threw; the check just quietly got weaker.
  //
  // Node's contract, followed exactly: ArrayBuffer / TypedArray / DataView only
  // (strings are rejected — `toBytes` is deliberately NOT used here, since
  // encoding a string is itself input-dependent work and accepting one would
  // paper over the caller's bug), equal byte lengths required, boolean result.
  function timingSafeEqualBytes(value, name) {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    const err = new TypeError(
      `The "${name}" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView. ` +
        `Received ${value === null ? "null" : typeof value}`,
    );
    err.code = "ERR_INVALID_ARG_TYPE";
    throw err;
  }
  function timingSafeEqual(buf1, buf2) {
    const a = timingSafeEqualBytes(buf1, "buf1");
    const b = timingSafeEqualBytes(buf2, "buf2");
    if (a.length !== b.length) {
      const err = new RangeError("Input buffers must have the same byte length");
      err.code = "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH";
      throw err;
    }
    // One pass over the whole buffer: no early exit and no data-dependent
    // branch, so the work done depends only on the length — which the throw
    // above already makes public. (JS can't promise instruction-level constant
    // time the way the C++ original can; branch-free accumulation is the
    // strongest guarantee available at this layer, and it is the one every
    // JS implementation of this primitive makes.)
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  module.exports = {
    createHash: (algo, options) => new (classes().Hash)(algo, options),
    createHmac: (algo, key, options) => new (classes().Hmac)(algo, key, options),
    // One-shot hash (Node 20.12+/21.7+). Vite's dep optimizer uses it for the
    // lockfile/dep hash. Default output is 'hex' (not a Buffer, unlike digest()).
    hash: (algorithm, data, outputEncoding) =>
      encodeOut(binding.digest(algorithm, toBytes(data)), outputEncoding || "hex"),
    createCipheriv: (algorithm, key, iv) => new Cipheriv(algorithm, key, iv),
    createDecipheriv: (algorithm, key, iv) => new Decipheriv(algorithm, key, iv),
    get Hash() {
      return classes().Hash;
    },
    get Hmac() {
      return classes().Hmac;
    },
    Cipheriv,
    Decipheriv,
    pbkdf2,
    pbkdf2Sync,
    hkdf,
    hkdfSync,
    randomBytes,
    randomFill,
    randomFillSync,
    randomInt,
    randomUUID,
    timingSafeEqual,
    getRandomValues: (arr) => webcrypto.getRandomValues(arr),
    getHashes: () => binding.getHashes(),
    getCiphers: () => ["aes-128-cbc", "aes-192-cbc", "aes-256-cbc", "aes-128-gcm", "aes-256-gcm"],
    // EMPTY, on purpose, until createECDH exists. getCurves is how libraries decide
    // whether to hand a curve to native ECDH (openpgp builds its whole native-curve
    // table from it at import time, which is how pnpm 11 died on its absence), so
    // listing prime256v1 here would send them straight into createECDH's throw. An
    // empty list sends them to their pure-JS fallbacks, which work. EC keygen and
    // ECDSA sign/verify do not consult it and are unaffected.
    getCurves: () => [],
    constants: { ...CRYPTO_CONSTANTS },  // a copy: callers must not mutate the table
    webcrypto,
    // Key material. Secret (symmetric) via createSecretKey; asymmetric (ec/
    // ed25519) via createPrivateKey/createPublicKey. Note: createPrivateKey still
    // THROWS on a raw secret (it isn't parseable PEM/DER), so jsonwebtoken's HS*
    // fallback to createSecretKey is preserved.
    KeyObject,
    createSecretKey,
    createPrivateKey,
    createPublicKey,
    // S3: elliptic asymmetric sign/verify + scrypt + keygen (Rust/Wasm backed).
    createSign: (algorithm, options) => new (classes().Sign)(algorithm, options),
    createVerify: (algorithm, options) => new (classes().Verify)(algorithm, options),
    sign,
    verify,
    generateKeyPair,
    generateKeyPairSync,
    scrypt,
    scryptSync,
    // S3 phase 2: RSA encryption (OAEP + PKCS1v15).
    publicEncrypt,
    privateDecrypt,
    // S3 phase 3: X.509 certificate parsing + verify.
    X509Certificate,
    // Still genuinely unsupported (later phases): raw RSA + DH/ECDH.
    privateEncrypt: notSupported("privateEncrypt"),
    publicDecrypt: notSupported("publicDecrypt"),
    createDiffieHellman: notSupported("createDiffieHellman"),
    createECDH: notSupported("createECDH"),
  };
}
