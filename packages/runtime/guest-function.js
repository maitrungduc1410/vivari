// The guest's global `Function` constructor. Two jobs, both because a body built
// with `new Function(...)` (and vm.compileFunction, which goes through it) never
// passes the require loader: rewrite a dynamic `import()` to the runtime's global
// importer, and hand the body to the breakpoint debugger's eval seam when a debug
// session is attached. A module of its own so the offline debugger spike can build
// the SAME constructor the runtime installs, instead of grepping index.js for it.
import { rewriteDynamicImportToGlobal } from "./esm.js";

export function makeGuestFunction(NativeFunction) {
  const OcFunction = function Function(...args) {
    if (args.length) {
      const body = args[args.length - 1];
      // Only touch bodies that actually contain a dynamic import (cheap guard -
      // virtually every `new Function` body doesn't), then rewrite precisely.
      if (typeof body === "string" && body.includes("import(")) {
        const rewritten = rewriteDynamicImportToGlobal(body);
        if (rewritten != null) args = args.slice(0, -1).concat(rewritten);
      }
    }
    // Breakpoint-debugger eval seam, sync half: `new Function` bodies and
    // vm.compileFunction (which appends `//# sourceURL=<filename>`) never pass
    // the require loader either. One global read per call — the same pattern as
    // module.js's loader hook — and zero cost when no debug session is attached.
    // instrumentEvaluated self-heals to null for anything it cannot safely
    // weave, so the native build always remains the fallback. No dynamic-import
    // rewrite is needed here beyond the one above. (vm.runInThisContext and the
    // loader's own compileWrapper use INDIRECT eval, which no constructor seam
    // can reach — out of scope; the loader path is instrumented at its source.)
    const dh = globalThis.__vvDebugHook;
    if (dh && dh.instrumentEvaluated && args.length && typeof args[args.length - 1] === "string") {
      try {
        const woven = dh.instrumentEvaluated(args[args.length - 1]);
        if (typeof woven === "string" && woven.length) args = args.slice(0, -1).concat(woven);
      } catch {
        /* leave the body untouched — debugging never breaks a run */
      }
    }
    // Build via Reflect.construct so the caller's new.target is honored. This is
    // what keeps `class X extends Function {}` working: super() must produce a
    // function object whose [[Prototype]] is X.prototype (not a bare
    // Function.prototype). A plain `NativeFunction.apply(this, args)` invokes the
    // real Function as an ORDINARY function, which ignores new.target and returns a
    // fresh function with Function.prototype — so a subclass instance loses its
    // whole prototype chain. @rsbuild/core's config chain (rspack-chain) bottoms
    // out at `class extends Function` returning a Proxy; without this, every mixin
    // method vanished ("this.extend is not a function") and `rsbuild dev` died.
    return Reflect.construct(NativeFunction, args, new.target || OcFunction);
  };
  // Preserve prototype identity so `x instanceof Function` and the shared
  // Function.prototype methods (call/apply/bind) keep working. Subclassing also
  // needs OcFunction to inherit statics from the real Function (via its proto).
  OcFunction.prototype = NativeFunction.prototype;
  Object.setPrototypeOf(OcFunction, NativeFunction);
  return OcFunction;
}
