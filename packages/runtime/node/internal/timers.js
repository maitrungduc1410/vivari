// internal/timers — minimal shim (Phase 2 #7).
//
// NOT verbatim: Node's internal/timers.js (~700 lines) is a native-timer-driven
// linked-list of timeout lists. Vivari already has a real event loop
// (packages/runtime/loop.js) exposed via globalThis timers, so we map the small
// surface the vendored modules use (internal/stream_base_commons, net.js) onto
// it. Socket timeouts therefore work via our loop's setTimeout.
export default function (exports, require, module, process, internalBinding, primordials) {
  "use strict";

  const { validateNumber } = require("internal/validators");

  // Symbol under which a stream/socket hides its active timeout handle.
  const kTimeout = Symbol("timeout");
  const kRefed = Symbol("refed");

  const TIMEOUT_MAX = 2 ** 31 - 1;

  // Mirrors timers.enroll()'s validation.
  function getTimerDuration(msecs, name) {
    validateNumber(msecs, name);
    if (msecs < 0 || !Number.isFinite(msecs)) {
      const err = new RangeError(
        `The value of "${name}" is out of range. It must be a non-negative finite number. Received ${msecs}`,
      );
      err.code = "ERR_OUT_OF_RANGE";
      throw err;
    }
    if (msecs > TIMEOUT_MAX) return TIMEOUT_MAX;
    return msecs;
  }

  // An unref'd timeout: it fires, but does not by itself keep the loop alive.
  function setUnrefTimeout(callback, after, ...args) {
    const t = globalThis.setTimeout(callback, after, ...args);
    if (t && typeof t.unref === "function") t.unref();
    return t;
  }

  // Node's Timeout / Immediate, as lib/timers/promises.js builds them:
  //
  //   const t = new Timeout(cb, after, args, isRepeat, isRefed);
  //   insert(t, t._idleTimeout);
  //   clearTimeout(t);              // lib/timers, also reads t._destroyed
  //
  // Upstream links them into native timer lists. Ours carry Node's own fields
  // (`_idleTimeout`, `_repeat`, `_destroyed`, `[kRefed]`) and, once inserted,
  // a real handle on the runtime's loop in `_handle`. `insert` is the arming
  // step, so a Timeout that is never inserted never fires, as upstream.
  // Read the loop's timers at CALL time: the runtime installs them on
  // globalThis after this module graph is built.
  const kHandle = Symbol("handle");
  let warnedNegativeNumber = false;
  let warnedNotNumber = false;

  class Timeout {
    constructor(callback, after, args, isRepeat, isRefed) {
      if (after === undefined) {
        after = 1;
      } else {
        after *= 1; // Coalesce to number or NaN
      }
      if (!(after >= 1 && after <= TIMEOUT_MAX)) {
        if (after > TIMEOUT_MAX) {
          process.emitWarning(`${after} does not fit into a 32-bit signed integer.` +
            "\nTimeout duration was set to 1.", "TimeoutOverflowWarning");
        } else if (after < 0 && !warnedNegativeNumber) {
          warnedNegativeNumber = true;
          process.emitWarning(`${after} is a negative number.` +
            "\nTimeout duration was set to 1.", "TimeoutNegativeWarning");
        } else if (Number.isNaN(after) && !warnedNotNumber) {
          warnedNotNumber = true;
          process.emitWarning(`${after} is not a number.` +
            "\nTimeout duration was set to 1.", "TimeoutNaNWarning");
        }
        after = 1;
      }
      this._idleTimeout = after;
      this._onTimeout = callback;
      this._timerArgs = args;
      this._repeat = isRepeat ? after : null;
      this._destroyed = false;
      this[kRefed] = !!isRefed;
      this[kHandle] = null;
    }
    ref() {
      this[kRefed] = true;
      if (this[kHandle]) this[kHandle].ref();
      return this;
    }
    unref() {
      this[kRefed] = false;
      if (this[kHandle]) this[kHandle].unref();
      return this;
    }
    hasRef() {
      return this[kRefed];
    }
    refresh() {
      if (this[kHandle] && !this._destroyed) this[kHandle].refresh();
      return this;
    }
    close() {
      clearTimer(this);
      return this;
    }
  }

  // Arm a Timeout on the loop. `msecs` is upstream's list key; it is always the
  // Timeout's own `_idleTimeout`, which is what the handle uses.
  function insert(item, msecs) {
    if (!(item instanceof Timeout) || item._destroyed || item[kHandle]) return;
    const fire = () => {
      if (item._repeat === null) item._destroyed = true;
      const args = item._timerArgs;
      if (args === undefined) item._onTimeout();
      else item._onTimeout(...args);
    };
    const handle = item._repeat === null
      ? globalThis.setTimeout(fire, msecs)
      : globalThis.setInterval(fire, msecs);
    if (!item[kRefed] && handle && typeof handle.unref === "function") handle.unref();
    item[kHandle] = handle;
  }

  function clearTimer(item) {
    if (item._destroyed) return;
    item._destroyed = true;
    if (item[kHandle]) globalThis.clearTimeout(item[kHandle]);
  }

  // Upstream queues an Immediate from its constructor; so does this.
  class Immediate {
    constructor(callback, args) {
      this._onImmediate = callback;
      this._argv = args;
      this._destroyed = false;
      this[kRefed] = true;
      this[kHandle] = globalThis.setImmediate(() => {
        this._destroyed = true;
        if (args === undefined) callback();
        else callback(...args);
      });
    }
    ref() {
      this[kRefed] = true;
      if (this[kHandle] && typeof this[kHandle].ref === "function") this[kHandle].ref();
      return this;
    }
    unref() {
      this[kRefed] = false;
      if (this[kHandle] && typeof this[kHandle].unref === "function") this[kHandle].unref();
      return this;
    }
    hasRef() {
      return this[kRefed];
    }
  }

  function clearImmediateItem(item) {
    if (item._destroyed) return;
    item._destroyed = true;
    globalThis.clearImmediate(item[kHandle]);
  }

  // The list helpers net.js touches on a socket's timeout handle: re-arming
  // that handle is all "move to the back of the list" means on our loop.
  const active = (item) => {
    if (item && item[kTimeout] && typeof item[kTimeout].refresh === "function") {
      item[kTimeout].refresh();
    }
    return item;
  };
  const unrefActive = active;

  module.exports = {
    kTimeout,
    kRefed,
    TIMEOUT_MAX,
    getTimerDuration,
    setUnrefTimeout,
    // Upstream recycles `timer` when it has already fired and been destroyed,
    // to save an allocation; otherwise it makes a fresh unref'd timeout. A fresh
    // one is always correct, and an expired loop timer cannot be re-armed here.
    reuseOrCreateUnrefTimeout: (timer, callback, after, arg) => setUnrefTimeout(callback, after, arg),
    Timeout,
    Immediate,
    insert,
    // lib/timers' clear* hand these back here; not upstream exports.
    clearTimer,
    clearImmediateItem,
    active,
    unrefActive,
  };
}
