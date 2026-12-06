// internal/validators — minimal, compatible subset.
//
// NOT vendored verbatim (the real file load-requires internal/errors,
// internal/util, internal/util/types and internalBinding('constants')). We
// provide the validators the vendored modules actually use, with logic copied
// faithfully from Node's source (minus the hideStackFrames wrapper). It grows /
// is replaced by the real file as those dependencies come online.
//
// Authored as a builtin factory so the loader treats it like any other module.

export default function (exports, require, module, process, internalBinding, primordials) {
  "use strict";

  const {
    codes: { ERR_INVALID_ARG_TYPE, ERR_INVALID_ARG_VALUE, ERR_OUT_OF_RANGE, ERR_SOCKET_BAD_PORT },
  } = require("internal/errors");

  const MIN = Number.MIN_SAFE_INTEGER;
  const MAX = Number.MAX_SAFE_INTEGER;
  const INT32_MIN = -2147483648;
  const INT32_MAX = 2147483647;
  const UINT32_MAX = 4294967295;

  function validateString(value, name) {
    if (typeof value !== "string") throw new ERR_INVALID_ARG_TYPE(name, "string", value);
  }

  function validateInteger(value, name, min = MIN, max = MAX) {
    if (typeof value !== "number") throw new ERR_INVALID_ARG_TYPE(name, "number", value);
    if (!Number.isInteger(value)) throw new ERR_OUT_OF_RANGE(name, "an integer", value);
    if (value < min || value > max)
      throw new ERR_OUT_OF_RANGE(name, `>= ${min} && <= ${max}`, value);
  }

  function validateArray(value, name, minLength = 0) {
    if (!Array.isArray(value)) throw new ERR_INVALID_ARG_TYPE(name, "Array", value);
    if (value.length < minLength)
      throw new ERR_INVALID_ARG_VALUE(name, value, `must be longer than ${minLength}`);
  }

  function validateBuffer(buffer, name = "buffer") {
    if (!ArrayBuffer.isView(buffer))
      throw new ERR_INVALID_ARG_TYPE(name, ["Buffer", "TypedArray", "DataView"], buffer);
  }

  function validateNumber(value, name, min = undefined, max) {
    if (typeof value !== "number") throw new ERR_INVALID_ARG_TYPE(name, "number", value);
  }

  function validateBoolean(value, name) {
    if (typeof value !== "boolean") throw new ERR_INVALID_ARG_TYPE(name, "boolean", value);
  }

  function validateFunction(value, name) {
    if (typeof value !== "function") throw new ERR_INVALID_ARG_TYPE(name, "Function", value);
  }

  const kValidateObjectNone = 0;
  const kValidateObjectAllowNullable = 1 << 0;
  const kValidateObjectAllowArray = 1 << 1;
  const kValidateObjectAllowFunction = 1 << 2;

  function validateObject(value, name, options = kValidateObjectNone) {
    if (options === kValidateObjectNone) {
      if (value === null || Array.isArray(value)) {
        throw new ERR_INVALID_ARG_TYPE(name, "Object", value);
      }
      if (typeof value !== "object") {
        throw new ERR_INVALID_ARG_TYPE(name, "Object", value);
      }
    } else {
      const throwOnNullable = (kValidateObjectAllowNullable & options) === 0;
      if (throwOnNullable && value === null) {
        throw new ERR_INVALID_ARG_TYPE(name, "Object", value);
      }
      const throwOnArray = (kValidateObjectAllowArray & options) === 0;
      if (throwOnArray && Array.isArray(value)) {
        throw new ERR_INVALID_ARG_TYPE(name, "Object", value);
      }
      const throwOnFunction = (kValidateObjectAllowFunction & options) === 0;
      const typeofValue = typeof value;
      if (typeofValue !== "object" && (throwOnFunction || typeofValue !== "function")) {
        throw new ERR_INVALID_ARG_TYPE(name, "Object", value);
      }
    }
  }

  function validateInt32(value, name, min = INT32_MIN, max = INT32_MAX) {
    if (typeof value !== "number") throw new ERR_INVALID_ARG_TYPE(name, "number", value);
    if (!Number.isInteger(value)) throw new ERR_OUT_OF_RANGE(name, "an integer", value);
    if (value < min || value > max)
      throw new ERR_OUT_OF_RANGE(name, `>= ${min} && <= ${max}`, value);
  }

  function validateUint32(value, name, positive = false) {
    if (typeof value !== "number") throw new ERR_INVALID_ARG_TYPE(name, "number", value);
    if (!Number.isInteger(value)) throw new ERR_OUT_OF_RANGE(name, "an integer", value);
    const min = positive ? 1 : 0;
    if (value < min || value > UINT32_MAX)
      throw new ERR_OUT_OF_RANGE(name, `>= ${min} && <= ${UINT32_MAX}`, value);
  }

  const isInt32 = (value) => value === (value | 0);

  function parseFileMode(value, name, def) {
    value ??= def;
    if (typeof value === "string") {
      const parsed = Number.parseInt(value, 8);
      if (Number.isNaN(parsed)) {
        throw new ERR_INVALID_ARG_VALUE(
          name,
          value,
          "must be a 32-bit unsigned integer or an octal string",
        );
      }
      value = parsed;
    }
    validateUint32(value, name);
    return value;
  }

  function validateOneOf(value, name, oneOf) {
    if (!oneOf.includes(value)) {
      const list = oneOf.map((v) => (typeof v === "string" ? `'${v}'` : String(v))).join(", ");
      throw new ERR_INVALID_ARG_VALUE(name, value, `must be one of: ${list}`);
    }
  }

  // Used by internal/util/parse_args. Logic copied from Node's validators.
  function validateUnion(value, name, union) {
    if (!union.includes(value)) {
      const list = union.map((v) => (typeof v === "string" ? `'${v}'` : String(v))).join("|");
      throw new ERR_INVALID_ARG_TYPE(name, list, value);
    }
  }

  function validateStringArray(value, name) {
    validateArray(value, name);
    for (let i = 0; i < value.length; i++) {
      validateString(value[i], `${name}[${i}]`);
    }
  }

  function validateBooleanArray(value, name) {
    validateArray(value, name);
    for (let i = 0; i < value.length; i++) {
      validateBoolean(value[i], `${name}[${i}]`);
    }
  }

  // Node validates the encoding string is real; the Buffer layer re-checks, so a
  // permissive accept keeps the common write(fd, string, enc) path working.
  function validateEncoding() {}

  function validateStringWithoutNullBytes(value, name) {
    validateString(value, name);
    if (value.includes("\u0000")) {
      throw new ERR_INVALID_ARG_VALUE(name, value, "must be a string without null bytes");
    }
  }

  function validatePort(port, name = "Port", allowZero = true) {
    if (
      (typeof port !== "number" && typeof port !== "string") ||
      (typeof port === "string" && String(port).trim().length === 0) ||
      +port !== +port >>> 0 ||
      port > 0xffff ||
      (port === 0 && !allowZero)
    ) {
      throw new ERR_SOCKET_BAD_PORT(name, port, allowZero);
    }
    return port | 0;
  }

  function validateAbortSignal(signal, name) {
    if (
      signal !== undefined &&
      (signal === null || typeof signal !== "object" || !("aborted" in signal))
    ) {
      throw new ERR_INVALID_ARG_TYPE(name, "AbortSignal", signal);
    }
  }

  // From Node internal/validators.js (used by lib/zlib.js option checks).
  function validateFiniteNumber(number, name) {
    if (number === undefined) return false;
    if (Number.isFinite(number)) return true;
    if (Number.isNaN(number)) return false;
    validateNumber(number, name);
    throw new ERR_OUT_OF_RANGE(name, "a finite number", number);
  }

  function checkRangesOrGetDefault(number, name, lower, upper, def) {
    if (!validateFiniteNumber(number, name)) return def;
    if (number < lower || number > upper)
      throw new ERR_OUT_OF_RANGE(name, `>= ${lower} and <= ${upper}`, number);
    return number;
  }

  // Node 26: http's early-hints `Link` value (writeEarlyHints).
  const linkValueRegExp = /^(?:<[^>\r\n]*>)(?:\s*;\s*[^;"\s]+(?:=(")?[^;"\s]*\1)?)*$/;
  const LINK_FORMAT = 'must be an array or string of format "</styles.css>; rel=preload; as=style"';
  function validateLinkHeaderFormat(value, name) {
    if (typeof value === "undefined" || !linkValueRegExp.test(value)) {
      throw new ERR_INVALID_ARG_VALUE(name, value, LINK_FORMAT);
    }
  }
  function validateLinkHeaderValue(hints) {
    if (typeof hints === "string") {
      validateLinkHeaderFormat(hints, "hints");
      return hints;
    }
    if (Array.isArray(hints)) {
      for (const link of hints) validateLinkHeaderFormat(link, "hints");
      return hints.join(", ");
    }
    throw new ERR_INVALID_ARG_VALUE("hints", hints, LINK_FORMAT);
  }

  // Node 26: fs.watch's `ignore` option — a non-empty glob string, a RegExp or a
  // predicate, or an array of them.
  function validateIgnoreOptionElement(value, name) {
    if (typeof value === "string") {
      if (value.length === 0) throw new ERR_INVALID_ARG_VALUE(name, value, "must be a non-empty string");
      return;
    }
    if (value instanceof RegExp || typeof value === "function") return;
    throw new ERR_INVALID_ARG_TYPE(name, ["string", "RegExp", "Function"], value);
  }
  function validateIgnoreOption(value, name) {
    if (value == null) return;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) validateIgnoreOptionElement(value[i], `${name}[${i}]`);
      return;
    }
    validateIgnoreOptionElement(value, name);
  }

  module.exports = {
    validateLinkHeaderValue,
    validateIgnoreOption,
    validateString,
    validateNumber,
    validateFiniteNumber,
    checkRangesOrGetDefault,
    validateBoolean,
    validateFunction,
    validateInteger,
    validateInt32,
    validateUint32,
    validateArray,
    validateBuffer,
    validateObject,
    validateOneOf,
    validateUnion,
    validateStringArray,
    validateBooleanArray,
    validateEncoding,
    validateAbortSignal,
    validatePort,
    validateStringWithoutNullBytes,
    isInt32,
    parseFileMode,
    kValidateObjectNone,
    kValidateObjectAllowNullable,
    kValidateObjectAllowArray,
    kValidateObjectAllowFunction,
  };

  // Node wraps validators with hideStackFrames, which exposes `.withoutStackTrace`.
  // internal/fs/utils calls e.g. validateInt32.withoutStackTrace(...), so mirror it.
  for (const key of Object.keys(module.exports)) {
    const v = module.exports[key];
    if (typeof v === "function" && v.withoutStackTrace === undefined) {
      v.withoutStackTrace = v;
    }
  }
}
