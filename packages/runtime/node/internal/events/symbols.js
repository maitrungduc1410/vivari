// VENDORED VERBATIM from Node.js v26.14.0 — lib/internal/events/symbols.js
// Source: https://github.com/nodejs/node/blob/v26.14.0/lib/internal/events/symbols.js
// Wrapped as a builtin factory. Runs unmodified over our internalBinding layer (Path B).
// Do not edit the body. Regenerate with: node scripts/vendor-node-lib.mjs
export default function (exports, require, module, process, internalBinding, primordials) {
'use strict';

const {
  Symbol,
} = primordials;

const kFirstEventParam = Symbol('kFirstEventParam');

module.exports = {
  kFirstEventParam,
};
}
