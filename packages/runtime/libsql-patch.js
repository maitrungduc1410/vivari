// libsql on the in-VM SQLite engine.
//
// `libsql` (the engine behind `@libsql/client`'s local `file:` and `:memory:`
// databases, and so behind drizzle's `drizzle-orm/libsql` and NuxtHub's default
// SQLite database) is a thin JavaScript layer over a native N-API addon it loads
// with `requireNative()`. There is no wasm32 build of that addon, so the require
// failed with "Neon: unsupported Linux architecture: wasm32" before any query ran.
//
// The addon's surface is small: open, exec, prepare, and step a statement. This
// rewrites libsql's `index.js` and `promise.js` at load time to take that surface
// from `libsqlNative(require("node:sqlite"))` below instead, so libsql's own
// Database and Statement classes, its SqliteError and @libsql/client run as they
// are, on the SQLite node:sqlite gives the VM (packages/runtime/node/bindings/sqlite.js).
// What needs libSQL's own engine throws an error that says so: embedded
// replicas (syncUrl), encryption, authorizer() and loadExtension().
//
// Version drift: the only anchor is the `} = requireNative();` that ends the
// destructure, the same in libsql 0.4 and 0.5. A file without it is left as it is.

const ANCHOR = "} = requireNative();";
const MARKER = "/* [Vivari] libsql on node:sqlite */";

function isLibsqlEntry(filename) {
  return /[\\/]node_modules[\\/]libsql[\\/](index|promise)\.js$/.test(String(filename));
}

/**
 * libsql's native surface (what its index.js and promise.js destructure from
 * requireNative()) on node:sqlite. Serialized into the patched file with
 * toString(), so it must not reference anything outside itself but `Buffer`.
 */
export function libsqlNative(sqlite) {
  const BASE = ["SQLITE_OK", "SQLITE_ERROR", "SQLITE_INTERNAL", "SQLITE_PERM", "SQLITE_ABORT", "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_NOMEM", "SQLITE_READONLY", "SQLITE_INTERRUPT", "SQLITE_IOERR", "SQLITE_CORRUPT", "SQLITE_NOTFOUND", "SQLITE_FULL", "SQLITE_CANTOPEN", "SQLITE_PROTOCOL", "SQLITE_EMPTY", "SQLITE_SCHEMA", "SQLITE_TOOBIG", "SQLITE_CONSTRAINT", "SQLITE_MISMATCH", "SQLITE_MISUSE", "SQLITE_NOLFS", "SQLITE_AUTH", "SQLITE_FORMAT", "SQLITE_RANGE", "SQLITE_NOTADB", "SQLITE_NOTICE", "SQLITE_WARNING"];
  const EXTENDED = { 275: "SQLITE_CONSTRAINT_CHECK", 531: "SQLITE_CONSTRAINT_COMMITHOOK", 787: "SQLITE_CONSTRAINT_FOREIGNKEY", 1043: "SQLITE_CONSTRAINT_FUNCTION", 1299: "SQLITE_CONSTRAINT_NOTNULL", 1555: "SQLITE_CONSTRAINT_PRIMARYKEY", 1811: "SQLITE_CONSTRAINT_TRIGGER", 2067: "SQLITE_CONSTRAINT_UNIQUE", 2323: "SQLITE_CONSTRAINT_VTAB", 2579: "SQLITE_CONSTRAINT_ROWID", 517: "SQLITE_BUSY_SNAPSHOT", 262: "SQLITE_LOCKED_SHAREDCACHE", 1032: "SQLITE_READONLY_DBMOVED" };
  // libsql's convertError() turns an error carrying libsqlError into its SqliteError(message, code, rawCode).
  function libsqlError(message, rawCode) {
    const err = new Error(message);
    err.libsqlError = true;
    err.rawCode = rawCode;
    err.code = EXTENDED[rawCode] || BASE[rawCode & 0xff] || "SQLITE_ERROR";
    return err;
  }
  function call(fn) {
    try {
      return fn();
    } catch (err) {
      if (err && err.code === "ERR_SQLITE_ERROR") throw libsqlError(err.message, err.errcode);
      throw err;
    }
  }
  function unsupported(what) {
    return libsqlError(what + " needs libSQL's native engine, and in Vivari libsql runs on node:sqlite's SQLite.", 1);
  }
  function toSql(value) {
    if (typeof value === "boolean") return value ? 1 : 0;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    return value;
  }
  // libsql returns BLOBs as Buffers (@libsql/client checks for one), node:sqlite as Uint8Arrays.
  function fromSql(value) {
    return value instanceof Uint8Array && !Buffer.isBuffer(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : value;
  }
  function convertRow(row) {
    if (row == null) return row;
    if (Array.isArray(row)) return row.map(fromSql);
    const out = {};
    for (const key of Object.keys(row)) out[key] = fromSql(row[key]);
    return out;
  }
  // libsql passes an object of named parameters or an array of positional ones.
  function bind(params) {
    if (Array.isArray(params)) return params.map(toSql);
    if (params && typeof params === "object" && !ArrayBuffer.isView(params) && !(params instanceof ArrayBuffer)) {
      const named = {};
      for (const key of Object.keys(params)) named[key] = toSql(params[key]);
      return [named];
    }
    return [toSql(params)];
  }
  function rows(stmt, params) {
    return { rows: call(() => stmt.all(...bind(params))), index: 0 };
  }
  const native = {
    databaseOpen(path, authToken, encryptionCipher, encryptionKey, timeout) {
      if (encryptionKey) throw unsupported("An encrypted database");
      const db = call(() => new sqlite.DatabaseSync(path, {
        timeout: Math.round(timeout || 0),
        // SQLite's own defaults, which libSQL keeps and node:sqlite changes.
        enableForeignKeyConstraints: false,
        enableDoubleQuotedStringLiterals: true,
      }));
      return { db, safeIntegers: false };
    },
    databaseOpenWithSync() {
      throw unsupported("An embedded replica (syncUrl)");
    },
    databaseOpenWithRpcSync() {
      throw unsupported("An embedded replica (syncUrl)");
    },
    databaseInTransaction(handle) {
      return handle.db.isOpen && handle.db.isTransaction;
    },
    databaseInterrupt() {},
    databaseClose() {
      if (this.db.isOpen) this.db.close();
    },
    databaseSyncSync() {
      throw unsupported("sync()");
    },
    databaseSyncUntilSync() {
      throw unsupported("syncUntil()");
    },
    databaseExecSync(sql) {
      call(() => this.db.exec(sql));
    },
    databasePrepareSync(sql) {
      const stmt = call(() => this.db.prepare(sql));
      stmt.setReadBigInts(this.safeIntegers);
      return { stmt, reader: stmt.columns().length > 0 };
    },
    databaseDefaultSafeIntegers(toggle) {
      this.safeIntegers = toggle;
    },
    databaseAuthorizer() {
      throw unsupported("authorizer()");
    },
    databaseLoadExtension() {
      throw unsupported("loadExtension()");
    },
    databaseMaxWriteReplicationIndex() {
      return undefined;
    },
    statementRaw(raw) {
      // @libsql/client calls raw() to learn whether a statement returns rows, as libsql's addon throws here too.
      if (!this.reader) throw new TypeError("The raw() method is only for statements that return data");
      this.stmt.setReturnArrays(raw);
    },
    statementIsReader() {
      return this.reader;
    },
    statementGet(params) {
      return convertRow(call(() => this.stmt.get(...bind(params))));
    },
    statementRun(params) {
      const info = call(() => this.stmt.run(...bind(params)));
      return { changes: Number(info.changes), lastInsertRowid: info.lastInsertRowid };
    },
    statementRowsSync(params) {
      return rows(this.stmt, params);
    },
    rowsNext(out) {
      for (let i = 0; i < out.length; i++) out[i] = convertRow(this.rows[this.index++]);
    },
    statementInterrupt() {},
    statementColumns() {
      return this.stmt.columns().map(({ column, database, name, table, type }) => ({ column, database, name, table, type }));
    },
    statementSafeIntegers(toggle) {
      this.stmt.setReadBigInts(toggle);
    },
  };
  // promise.js takes the same surface with its blocking calls as promises.
  const later = (fn) => function (...args) {
    try {
      return Promise.resolve(fn.apply(this, args));
    } catch (err) {
      return Promise.reject(err);
    }
  };
  native.databaseSyncAsync = later(native.databaseSyncSync);
  native.databaseSyncUntilAsync = later(native.databaseSyncUntilSync);
  native.databaseExecAsync = later(native.databaseExecSync);
  native.databasePrepareAsync = later(native.databasePrepareSync);
  native.statementRowsAsync = later(native.statementRowsSync);
  return native;
}

/** libsql's index.js or promise.js with its native surface on node:sqlite, or null for any other file. */
export function maybePatchLibsqlNative(source, filename) {
  if (!isLibsqlEntry(filename) || typeof source !== "string" || source.includes(MARKER)) return null;
  if (source.indexOf(ANCHOR) < 0 || source.indexOf(ANCHOR) !== source.lastIndexOf(ANCHOR)) return null;
  return source.replace(ANCHOR, () => "} = " + MARKER + " (" + libsqlNative.toString() + ")(require(\"node:sqlite\"));");
}
