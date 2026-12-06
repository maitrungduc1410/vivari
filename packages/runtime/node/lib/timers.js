// timers — public builtin (Phase 2 #7).
//
// Node's lib/timers.js is a thin facade over the native timer lists. We already
// have a real event loop (packages/runtime/loop.js) installed on globalThis, so
// this module just delegates there. Delegation is done at CALL time (not load)
// because the runtime overrides the globalThis timers AFTER the module graph is
// built, so capturing them at load would grab the host's timers instead.
export default function (exports, require, module, process, internalBinding, primordials) {
  "use strict";
  // A Timeout / Immediate built by internal/timers (timers/promises makes them)
  // is cleared through that module; anything else is the loop's own handle.
  const internal = require("internal/timers");
  const clearTimer = (t) => {
    if (t instanceof internal.Timeout) internal.clearTimer(t);
    else globalThis.clearTimeout(t);
  };
  module.exports = {
    setTimeout: (...a) => globalThis.setTimeout(...a),
    clearTimeout: clearTimer,
    setInterval: (...a) => globalThis.setInterval(...a),
    clearInterval: clearTimer,
    setImmediate: (...a) => globalThis.setImmediate(...a),
    clearImmediate: (im) => {
      if (im instanceof internal.Immediate) internal.clearImmediateItem(im);
      else globalThis.clearImmediate(im);
    },
    // enroll/unenroll are legacy no-ops on our model.
    enroll: () => {},
    unenroll: () => {},
  };
}
