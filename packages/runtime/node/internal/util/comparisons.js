// internal/util/comparisons — isDeepStrictEqual (compact).
//
// lib/util.js lazily pulls isDeepStrictEqual from here for util.isDeepStrictEqual.
// Node's real file also handles boxed primitives, typed arrays and Symbol keys;
// this covers the common object/array/Map/Set/Date/RegExp graph structurally.

export default function (exports, require, module, process, internalBinding, primordials) {
  "use strict";

  // `skipPrototype` (Node 26, util.isDeepStrictEqual's third argument) compares
  // structure only, ignoring [[Prototype]].
  function isDeepStrictEqual(a, b, skipPrototype = false) {
    return equal(a, b, new Map(), skipPrototype);
  }

  function equal(a, b, seen, skipPrototype = false) {
    if (Object.is(a, b)) return true;
    if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
    if (!skipPrototype && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;

    const s = seen.get(a);
    if (s !== undefined) return s === b;
    seen.set(a, b);

    if (a instanceof Date) return a.getTime() === b.getTime();
    if (a instanceof RegExp) return a.source === b.source && a.flags === b.flags;

    if (ArrayBuffer.isView(a) && !(a instanceof DataView)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    }

    if (a instanceof Map) {
      if (a.size !== b.size) return false;
      for (const [k, v] of a) {
        if (!b.has(k) || !equal(v, b.get(k), seen, skipPrototype)) return false;
      }
      return true;
    }
    if (a instanceof Set) {
      if (a.size !== b.size) return false;
      for (const v of a) if (!b.has(v)) return false;
      return true;
    }

    const ka = Reflect.ownKeys(a).filter((k) => enumerable(a, k));
    const kb = Reflect.ownKeys(b).filter((k) => enumerable(b, k));
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.propertyIsEnumerable.call(b, k)) return false;
      if (!equal(a[k], b[k], seen, skipPrototype)) return false;
    }
    return true;
  }

  const enumerable = (obj, key) => Object.prototype.propertyIsEnumerable.call(obj, key);

  // util.isPartialDeepStrictEqual(actual, expected) / assert.partialDeepStrictEqual:
  // `expected` is a subset of `actual`. Objects: every own enumerable key of
  // expected matches; arrays: expected's elements appear in actual in order;
  // Map: every expected key present with a matching value; Set: every expected
  // member has a match. Leaves are compared strictly, as isDeepStrictEqual does.
  function isPartialStrictEqual(actual, expected) {
    return partial(actual, expected, new Map());
  }

  function partial(a, e, seen) {
    if (Object.is(a, e)) return true;
    if (typeof a !== "object" || typeof e !== "object" || a === null || e === null) return false;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(e)) return false;
    const s = seen.get(e);
    if (s !== undefined) return s === a;
    seen.set(e, a);
    if (e instanceof Date || e instanceof RegExp || ArrayBuffer.isView(e)) return equal(a, e, new Map());
    if (Array.isArray(e)) {
      let i = 0;
      for (const want of e) {
        while (i < a.length && !partial(a[i], want, new Map(seen))) i++;
        if (i === a.length) return false;
        i++;
      }
      return true;
    }
    if (e instanceof Map) {
      for (const [k, v] of e) if (!a.has(k) || !partial(a.get(k), v, seen)) return false;
      return true;
    }
    if (e instanceof Set) {
      for (const want of e) {
        if (a.has(want)) continue;
        let found = false;
        for (const have of a) if (partial(have, want, new Map(seen))) { found = true; break; }
        if (!found) return false;
      }
      return true;
    }
    for (const k of Reflect.ownKeys(e)) {
      if (!Object.prototype.propertyIsEnumerable.call(e, k)) continue;
      if (!Object.prototype.propertyIsEnumerable.call(a, k)) return false;
      if (!partial(a[k], e[k], seen)) return false;
    }
    return true;
  }

  module.exports = { isDeepStrictEqual, isDeepEqual: isDeepStrictEqual, isPartialStrictEqual };
}
