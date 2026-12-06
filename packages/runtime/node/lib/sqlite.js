// VENDORED VERBATIM from Node.js v26.14.0 — lib/sqlite.js
// Source: https://github.com/nodejs/node/blob/v26.14.0/lib/sqlite.js
// Wrapped as a builtin factory. Runs unmodified over our internalBinding layer (Path B).
// Do not edit the body. Regenerate with: node scripts/vendor-node-lib.mjs
export default function (exports, require, module, process, internalBinding, primordials) {
'use strict';

const { Database, Statement, Session, constants, backup } =
  internalBinding('sqlite');

module.exports = {
  Database,
  // DEP0210: Documentation-only deprecation, kept for backward
  // compatibility with the class's pre-rename name.
  DatabaseSync: Database,
  Statement,
  // DEP0211: Documentation-only deprecation, kept for backward
  // compatibility with the class's pre-rename name.
  StatementSync: Statement,
  Session,
  constants,
  backup,
};
}
