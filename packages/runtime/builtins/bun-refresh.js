// React Fast Refresh for Bun.serve's development pages: the source half.
//
// Bun's dev server swaps an edited React component in the open page and keeps
// its state, with no import.meta.hot.accept() in the user's code. It does that
// the way every React toolchain does: the react-refresh runtime is in the page
// (vendored here as node/vendor/react-refresh-runtime.js), and each component
// module is compiled to tell it two things:
//
//   $RefreshReg$(type, id)  this function or class is the component called `id`
//                           in this file, so the next version with the same id
//                           replaces it in place
//   $RefreshSig$()          a signature: the list of hooks a component calls, so
//                           an edit that changes them remounts instead of
//                           handing old state to a different hook order
//
// and the module ends by asking to be a refresh boundary. bun-hmr.js's runtime
// takes it from there: a module whose exports are all components accepts its own
// update, and react-refresh re-renders what used it.
//
// This file is the transform, which is react-refresh/babel's rules on an acorn
// AST rather than a Babel one. It runs on plain ECMAScript (after the TS/JSX
// strip, before the ESM pass) and inserts text without adding a line, so source
// maps and stack traces still point at the line the user wrote: the setup goes
// on the first line, a signature call goes right after a body's `{`, a wrap
// stays on its line, and registrations go after the last line.
//
// What is a component, as react-refresh/babel decides it: a top-level function
// or class whose name starts with a capital letter, a top-level `const X = ` of
// a function, an arrow, or memo()/forwardRef() around one, and (in a .jsx/.tsx
// file) an anonymous default-exported function, arrow or memo()/forwardRef().
// A hook is a function named use + capital letter. Only the top level is looked
// at, as there.

const BUILTIN_HOOKS = new Set([
  "useState", "useReducer", "useEffect", "useLayoutEffect", "useInsertionEffect", "useMemo", "useCallback",
  "useRef", "useContext", "useImperativeHandle", "useDebugValue", "useId", "useDeferredValue", "useTransition",
  "useSyncExternalStore", "useOptimistic", "useActionState", "useFormStatus", "use",
]);
const HOC = new Set(["memo", "forwardRef"]);

const isComponentName = (name) => typeof name === "string" && /^[A-Z]/.test(name);
const isHookName = (name) => typeof name === "string" && /^use[A-Z0-9]/.test(name);
const isFn = (n) => n && (n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression");

// memo(fn), forwardRef(fn), React.memo(fn), memo(forwardRef(fn)): the function
// at the bottom, or null when the call is not one of those.
function hocInner(node) {
  if (!node || node.type !== "CallExpression") return null;
  const c = node.callee;
  const name = c.type === "Identifier" ? c.name : c.type === "MemberExpression" && !c.computed ? c.property.name : null;
  if (!HOC.has(name)) return null;
  const arg = node.arguments[0];
  if (isFn(arg)) return arg;
  return hocInner(arg);
}

/**
 * The transformed source, or null when there is nothing to do (no component
 * and no hook at the top level) or the source does not parse as a module.
 * `Parser` is acorn's, injected so this costs nothing until HMR asks for it.
 */
export function refreshTransform(code, { Parser, jsx = false } = {}) {
  let ast;
  try {
    ast = Parser.parse(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, allowAwaitOutsideFunction: true });
  } catch {
    return null;
  }
  const src = (n) => code.slice(n.start, n.end);
  // An insertion opens or closes something at a nesting depth (1 a
  // registration, 2 a signature wrap, 3 a signature call inside a concise
  // body), which is what orders two insertions at one position.
  const edits = []; // { at, text, depth, close }
  const tail = [];
  const sigs = [];
  const insert = (at, text, depth = 3, close = false) => edits.push({ at, text, depth, close });

  // The hook calls a function makes itself, in order: the signature key and the
  // custom hooks it depends on. Nested functions are someone else's.
  const hooksOf = (fn) => {
    const keys = [];
    const custom = [];
    const visit = (node, declId) => {
      if (!node || typeof node.type !== "string") return;
      if (node !== fn && (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression" ||
        node.type === "FunctionDeclaration" || node.type === "ClassDeclaration" || node.type === "ClassExpression")) return;
      if (node.type === "CallExpression") {
        const c = node.callee;
        const name = c.type === "Identifier" ? c.name : c.type === "MemberExpression" && !c.computed ? c.property.name : null;
        if (name && (isHookName(name) || name === "use")) {
          let key = name + "{" + (declId ? src(declId) : "") + "}";
          if (name === "useState" && node.arguments.length) key += "(" + src(node.arguments[0]) + ")";
          keys.push(key);
          if (!BUILTIN_HOOKS.has(name)) custom.push(src(c));
        }
      }
      for (const k of Object.keys(node)) {
        if (k === "type" || k === "start" || k === "end") continue;
        const v = node[k];
        if (node.type === "VariableDeclarator" && k === "init") { visit(v, node.id); continue; }
        if (Array.isArray(v)) v.forEach((x) => visit(x, null));
        else if (v && typeof v.type === "string") visit(v, null);
      }
    };
    visit(fn.body, null);
    return { keys, custom };
  };

  // Gives `fn` a signature if it calls hooks. Returns the signature's name, or
  // null. The call that records which type it belongs to is the caller's.
  const signature = (fn) => {
    const { keys, custom } = hooksOf(fn);
    if (!keys.length) return null;
    const name = "__vv_s" + sigs.length;
    sigs.push(name);
    if (fn.body.type === "BlockStatement") insert(fn.body.start + 1, name + "();");
    else {
      insert(fn.body.start, "(" + name + "(), ", 3);
      insert(fn.body.end, ")", 3, true);
    }
    let args = JSON.stringify(keys.join("\n"));
    if (custom.length) args += ", false, function () { return [" + custom.join(", ") + "]; }";
    return { name, args };
  };
  // `expr` becomes `sig(expr, key…)`, on the lines it already spans.
  const wrap = (node, sig) => {
    insert(node.start, sig.name + "(", 2);
    insert(node.end, ", " + sig.args + ")", 2, true);
  };

  const regs = [];
  const handleFunctionDeclaration = (d) => {
    const name = d.id && d.id.name;
    if (!isComponentName(name) && !isHookName(name)) return;
    const sig = signature(d);
    if (sig) tail.push(sig.name + "(" + name + ", " + sig.args + ");");
    if (isComponentName(name)) regs.push(name);
  };
  const handleVariableDeclaration = (decl) => {
    for (const v of decl.declarations) {
      if (!v.id || v.id.type !== "Identifier" || !v.init) continue;
      const name = v.id.name;
      if (!isComponentName(name) && !isHookName(name)) continue;
      const fn = isFn(v.init) ? v.init : isComponentName(name) ? hocInner(v.init) : null;
      if (!fn) continue;
      const sig = signature(fn);
      if (sig) wrap(fn, sig);
      if (isComponentName(name)) regs.push(name);
    }
  };

  for (const stmt of ast.body) {
    let d = stmt;
    if (stmt.type === "ExportNamedDeclaration") {
      if (!stmt.declaration) continue;
      d = stmt.declaration;
    } else if (stmt.type === "ExportDefaultDeclaration") {
      d = stmt.declaration;
      const anonymous =
        (d.type === "FunctionDeclaration" && !d.id) || d.type === "ArrowFunctionExpression" ||
        d.type === "FunctionExpression" || hocInner(d);
      if (anonymous) {
        if (!jsx) continue;
        // `export default function () {}` turns from a declaration into the
        // expression it already was everywhere but in hoisting, so it can be
        // wrapped. A named default function is handled as a declaration.
        const fn = d.type === "FunctionDeclaration" || isFn(d) ? d : hocInner(d);
        const sig = signature(fn);
        if (sig) wrap(fn, sig);
        insert(d.start, "$RefreshReg$(", 1);
        insert(d.end, ', "default")', 1, true);
        continue;
      }
    }
    if (d.type === "FunctionDeclaration") handleFunctionDeclaration(d);
    else if (d.type === "ClassDeclaration" && d.id && isComponentName(d.id.name)) regs.push(d.id.name);
    else if (d.type === "VariableDeclaration") handleVariableDeclaration(d);
  }

  const registers = edits.some((e) => e.text.startsWith("$RefreshReg$(")) || regs.length;
  if (!registers && !sigs.length) return null;
  for (const name of regs) tail.push("$RefreshReg$(" + name + ", " + JSON.stringify(name) + ");");
  if (registers) tail.push("__vv_hot.refreshAccept();");

  // At one position the text reads closings before openings, an inner closing
  // before an outer one and an outer opening before an inner one. Applied from
  // the end, so each insertion lands left of the ones already made there.
  const rank = (e) => (e.close ? -e.depth : 10 + e.depth);
  edits.sort((a, b) => b.at - a.at || rank(b) - rank(a));
  let out = code;
  for (const e of edits) out = out.slice(0, e.at) + e.text + out.slice(e.at);
  const setup =
    "var $RefreshReg$ = __vv_hot.refreshReg, $RefreshSig$ = __vv_hot.refreshSig" +
    sigs.map((s) => ", " + s + " = $RefreshSig$()").join("") + ";";
  // On the first line, or at the start of the second when the first is a
  // hashbang, which is a comment to its end.
  if (out.startsWith("#!")) {
    const nl = out.indexOf("\n");
    out = nl < 0 ? out + "\n" + setup : out.slice(0, nl + 1) + setup + out.slice(nl + 1);
  } else out = setup + out;
  return out + "\n" + tail.join("\n") + "\n";
}
