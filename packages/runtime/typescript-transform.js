// Synchronous TypeScript / JSX -> JavaScript transform for the Bun runtime shim.
//
// Bun runs `.ts`/`.tsx`/`.jsx` files directly with zero configuration: it STRIPS
// types (it never type-checks) and lowers JSX. Vivari's module loader is
// synchronous (CommonJS `require` reads + compiles a file inline), and the
// in-process esbuild service (esbuild-inproc-patch.js) is (a) async and (b) only
// present when a project actually installed esbuild-wasm. Neither holds for a
// bare `bun run app.ts`, so this module is a SYNCHRONOUS transform with no
// dependency on the project.
//
// The work is done by Sucrase (vendored at node/vendor/sucrase.js, a real
// parser): types are removed, JSX is lowered to `React.createElement` (configurable
// pragma), every line stays where it was, and an import used only as a type is
// dropped, as TypeScript and `bun run` do. No type-checking, no decorator
// metadata, no downleveling, exactly like Bun's own loader.
//
// The token rewriter below is the FALLBACK, for what Sucrase refuses (a
// `namespace` with values, for one). It used to be the only path; see
// transpileTypeScript for why it no longer is.

import { transform as sucraseTransform } from "./node/vendor/sucrase.js";

// ---- tokenizer --------------------------------------------------------------
// Emits a flat token stream. Whitespace/comments are their own tokens (kept, so
// output stays readable and line numbers barely move). Regex-vs-divide is
// disambiguated with the standard "previous significant token" heuristic.

const KEYWORDS_BEFORE_REGEX = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw",
  "else", "yield", "await", "case", "do",
]);

function isIdentStart(c) {
  return /[A-Za-z_$]/.test(c) || c.charCodeAt(0) > 127;
}
function isIdentPart(c) {
  return /[A-Za-z0-9_$]/.test(c) || c.charCodeAt(0) > 127;
}

// Token: { type: 'id'|'punc'|'str'|'num'|'tmpl'|'regex'|'ws'|'comment', value }
function tokenize(src) {
  const toks = [];
  let i = 0;
  const n = src.length;
  // Last significant (non-ws/comment) token, for regex disambiguation.
  let lastSig = null;
  const push = (type, value) => {
    const t = { type, value };
    toks.push(t);
    if (type !== "ws" && type !== "comment") lastSig = t;
    return t;
  };
  const regexAllowed = () => {
    if (!lastSig) return true;
    if (lastSig.type === "num" || lastSig.type === "str" || lastSig.type === "tmpl" || lastSig.type === "regex") return false;
    if (lastSig.type === "id") return KEYWORDS_BEFORE_REGEX.has(lastSig.value);
    // punctuator: a regex can follow ( , = : [ ! & | ? { } ; etc. but NOT ) ] .
    const v = lastSig.value;
    if (v === ")" || v === "]" || v === "}" ) return false;
    return true;
  };

  while (i < n) {
    const c = src[i];
    // whitespace
    if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "\f" || c === "\v") {
      let j = i + 1;
      while (j < n && /\s/.test(src[j])) j++;
      push("ws", src.slice(i, j));
      i = j;
      continue;
    }
    // comments
    if (c === "/" && src[i + 1] === "/") {
      let j = i + 2;
      while (j < n && src[j] !== "\n") j++;
      push("comment", src.slice(i, j));
      i = j;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      let j = i + 2;
      while (j < n && !(src[j] === "*" && src[j + 1] === "/")) j++;
      j = Math.min(n, j + 2);
      push("comment", src.slice(i, j));
      i = j;
      continue;
    }
    // strings
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n) {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === c) { j++; break; }
        j++;
      }
      push("str", src.slice(i, j));
      i = j;
      continue;
    }
    // template literal (kept as one token incl. ${...} — nested code inside a
    // template is rare in type positions and is emitted verbatim)
    if (c === "`") {
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "`" && depth === 0) { j++; break; }
        if (src[j] === "$" && src[j + 1] === "{") { depth++; j += 2; continue; }
        if (src[j] === "}" && depth > 0) { depth--; j++; continue; }
        j++;
      }
      push("tmpl", src.slice(i, j));
      i = j;
      continue;
    }
    // regex
    if (c === "/" && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      let ok = true;
      while (j < n) {
        const d = src[j];
        if (d === "\\") { j += 2; continue; }
        if (d === "\n") { ok = false; break; }
        if (d === "[") inClass = true;
        else if (d === "]") inClass = false;
        else if (d === "/" && !inClass) { j++; break; }
        j++;
      }
      if (ok) {
        while (j < n && /[a-z]/i.test(src[j])) j++; // flags
        push("regex", src.slice(i, j));
        i = j;
        continue;
      }
    }
    // number
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1]))) {
      let j = i + 1;
      while (j < n && /[0-9a-fA-FxXoObBeE._n]/.test(src[j])) j++;
      push("num", src.slice(i, j));
      i = j;
      continue;
    }
    // identifier / keyword
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < n && isIdentPart(src[j])) j++;
      push("id", src.slice(i, j));
      i = j;
      continue;
    }
    // punctuator: match the longest known multi-char operator, else single char
    const three = src.slice(i, i + 3);
    const two = src.slice(i, i + 2);
    const MULTI3 = new Set(["===", "!==", "**=", "...", ">>>", "&&=", "||=", "??="]);
    const MULTI2 = new Set([
      "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--",
      "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<", ">>", "**",
    ]);
    if (MULTI3.has(three)) { push("punc", three); i += 3; continue; }
    if (MULTI2.has(two)) { push("punc", two); i += 2; continue; }
    push("punc", c);
    i += 1;
  }
  return toks;
}

// Index of the previous significant token, or -1. "Significant" = not ws, not a
// comment, and not a token we've logically DROPPED (marked `__d`) during the
// transform — so context checks see the emitted stream, not stripped types.
function prevSig(toks, idx) {
  for (let k = idx - 1; k >= 0; k--) {
    const t = toks[k];
    if (t.type !== "ws" && t.type !== "comment" && !t.__d) return k;
  }
  return -1;
}
function nextSig(toks, idx) {
  for (let k = idx + 1; k < toks.length; k++) {
    const t = toks[k];
    if (t.type !== "ws" && t.type !== "comment" && !t.__d) return k;
  }
  return -1;
}

// Type operators that need an operand after them, so a line break right after one
// does not end the type (`keyof\n Foo`).
const TYPE_PREFIX_KEYWORDS = new Set(["keyof", "typeof", "readonly", "unique", "infer", "is", "asserts", "extends", "new", "abstract"]);

// ---- type-expression consumption -------------------------------------------
// From a start token index (positioned at the first token of a TYPE), return the
// index just AFTER the type, balancing (), [], {}, <>. Stops at a top-level
// terminator: , ; ) ] } = (and, for return types, a body `{`).
//
// `{` and `=>` are context-sensitive, so they are NOT treated as unconditional
// depth-0 stops (that mangled object types like `p: {a: number}` and function
// types like `cb: () => void`):
//   - `{` opens an object/mapped type UNLESS the caller asked for `{` as a
//     terminator (return-type position) AND the preceding token already completes
//     a type — i.e. it is a function/method body.
//   - `=>` is part of a function type (`() => void`) when the type began with `(`;
//     otherwise it starts an arrow body and terminates the type.
function skipType(toks, start, stopExtra) {
  let i = start;
  let paren = 0, brack = 0, brace = 0, angle = 0;
  const stops = new Set([",", ";", "=>", ...(stopExtra || [])]);
  const braceIsStop = stops.delete("{"); // did the caller want `{` (a body) to stop us?
  stops.delete("=>"); // handled contextually below
  let prev = null;            // previous significant token in the type stream
  let startedWithParen = false; // type began with `(` -> a function type
  let seen = false;             // have we consumed any significant token yet?
  const endsType = (t) => t && (
    t.type === "id" || t.type === "str" || t.type === "num" ||
    (t.type === "punc" && (t.value === "}" || t.value === "]" || t.value === ")" || t.value === ">" || t.value === ">>" || t.value === ">>>"))
  );
  let lineBreak = false;        // a newline since the previous significant token
  while (i < toks.length) {
    const t = toks[i];
    if (t.type === "ws" || t.type === "comment") {
      if (seen && /[\n\r\u2028\u2029]/.test(t.value)) lineBreak = true;
      i++;
      continue;
    }
    const depth = paren + brack + brace + angle;
    // A complete type, a line break, then the start of something new: the type
    // ended at the line break. In code without semicolons `let y: string` followed
    // by `const q = 1` on the next line used to swallow `const` into the type,
    // leaving `let y\n q = 1`. TypeScript's parser stops there too: nothing
    // continues a type across a newline from an atom (it even refuses `T\n[]`).
    // A type that goes on to the next line does so with an operator (`|`, `&`,
    // `=>`, `.`) or inside brackets, and those keep going. `keyof`, `typeof` and
    // friends end a token but not a type.
    if (lineBreak && depth === 0 && endsType(prev) && !(prev.type === "id" && TYPE_PREFIX_KEYWORDS.has(prev.value)) &&
        (t.type !== "punc" || t.value === "(" || t.value === "[" || t.value === "{")) break;
    lineBreak = false;
    if (t.type === "str" || t.type === "tmpl" || t.type === "num" || t.type === "regex" || t.type === "id") { prev = t; seen = true; i++; continue; }
    const v = t.value;
    if (depth === 0 && (stops.has(v) || v === "=")) break;
    if (depth === 0 && v === "=>") { if (!startedWithParen) break; prev = t; seen = true; i++; continue; }
    if (depth === 0 && v === "{") {
      // A `{` after a complete type in a return-type position is the body; else it
      // opens an object/mapped type expression that we balance through.
      if (braceIsStop && endsType(prev)) break;
      brace++; prev = t; seen = true; i++; continue;
    }
    if (v === "(") { if (!seen) startedWithParen = true; paren++; }
    else if (v === ")") { if (paren === 0) break; paren--; }
    else if (v === "[") brack++;
    else if (v === "]") { if (brack === 0) break; brack--; }
    // A `{` nested inside `(`/`[`/`<` — `Array<{ detail: string }>`,
    // `Promise<{ a: 1 }>`, `(x: { a: 1 }) => void`. Only the depth-0 case is
    // handled above (where `{` is ambiguous with a function body), so without
    // this the counter stayed at 0, the matching `}` looked unbalanced and the
    // type ended THERE — leaving the tail (`}>;`) behind as live code.
    else if (v === "{") brace++;
    else if (v === "}") { if (brace === 0) break; brace--; }
    else if (v === "<") angle++;
    else if (v === ">") { if (angle > 0) angle--; }
    else if (v === ">>") { angle = Math.max(0, angle - 2); }
    else if (v === ">>>") { angle = Math.max(0, angle - 3); }
    prev = t; seen = true;
    i++;
  }
  return i;
}

// Decide whether a `<` at index `i` opens a GENERIC (type args / type params)
// rather than a less-than comparison. Heuristic: preceding significant token is
// an identifier / `)` / `>` (call target, chained generic, or after params), and
// the `<...>` region balances and is followed by `(` `` ` `` or (for decls) an id.
function isGenericOpen(toks, i) {
  const p = prevSig(toks, i);
  if (p < 0) return false;
  const pt = toks[p];
  if (!(pt.type === "id" || (pt.type === "punc" && (pt.value === ")" || pt.value === ">")))) return false;
  // scan to matching close, allowing nested <>
  let depth = 0;
  let brace = 0;   // inside an object TYPE within the type args
  let prev = null; // previous significant token, to place a legal `{`
  for (let k = i; k < toks.length; k++) {
    const t = toks[k];
    if (t.type === "ws" || t.type === "comment") continue;
    const v = t.value;
    // Inside an object type — `Map<string, { v: number }>` — nothing is
    // suspicious, so only balance and move on. A `;` between members is legal
    // there (`{ a: 1; b: 2 }`) and a string is a legal literal type.
    if (brace > 0) {
      if (t.type === "punc") {
        if (v === "{") brace++;
        else if (v === "}") brace--;
      }
      prev = t;
      if (k - i > 400) return false;
      continue;
    }
    if (t.type === "punc") {
      if (v === "<") depth++;
      else if (v === ">") { depth--; if (depth === 0) { return true; } }
      else if (v === ">>") { depth -= 2; if (depth <= 0) return true; }
      else if (v === ">>>") { depth -= 3; if (depth <= 0) return true; }
      // An object type is only an object type where a TYPE may begin. Rejecting
      // every `{` (as this did) threw away `db.query<{ n: number }>(…)` and
      // `new Map<string, { v: number }>()`, so the args were left in place as
      // live `<`/`>` comparisons. Accepting every `{` would instead swallow
      // `if (a < b) { … }`, so the position is what decides.
      else if (v === "{" && prev && prev.type === "punc" && TYPE_MAY_START_AFTER.has(prev.value)) brace = 1;
      // Anything clearly not type-ish inside kills the guess.
      else if (v === ";" || v === "{" || v === "&&" || v === "||" || v === "==" || v === "===") return false;
    }
    if (t.type === "str" || t.type === "tmpl" || t.type === "regex") return false;
    prev = t;
    if (k - i > 400) return false; // runaway guard
  }
  return false;
}

// Punctuation after which a type may begin, so a following `{` opens an object
// type rather than a block: `<{…}>`, `, {…}`, `: {…}`, `| {…}`, `& {…}`, `(…)`.
const TYPE_MAY_START_AFTER = new Set(["<", ",", ":", "|", "&", "(", "=>", "["]);

// Token that may precede the `<` of a GENERIC ARROW (see isGenericArrowOpen).
// These are the positions where an expression may begin.
const EXPR_START_PUNC = new Set([
  "=", "(", ",", "[", ":", ";", "{", "}", "=>", "?", "!", "&&", "||", "??",
  "+", "-", "*", "/", "%", "==", "!=", "===", "!==", "...", "+=", "-=",
]);
const EXPR_START_KEYWORDS = new Set([...KEYWORDS_BEFORE_REGEX, "default"]);

// Decide whether a `<` at index `i` opens the type PARAMETERS of a generic arrow
// function (`<T>(x: T): T => x`). isGenericOpen cannot see these: it requires the
// previous token to be an identifier / `)` / `>`, but a generic arrow starts an
// EXPRESSION, so what precedes it is `=`, `(`, `,`, `return`, … Only `async <T>(…)`
// happened to be caught, because `async` is an identifier.
//
// Plain JS cannot begin an expression with `<`, so requiring a balanced `<...>`
// followed by a parameter list that leads to `=>` (directly, or after a `: T`
// return annotation) is enough to tell this apart from a comparison. `.tsx`/`.jsx`
// sources have JSX lowered before stripTypes runs, so no JSX ambiguity remains.
function isGenericArrowOpen(toks, i) {
  const p = prevSig(toks, i);
  if (p >= 0) {
    const pt = toks[p];
    const okPunc = pt.type === "punc" && EXPR_START_PUNC.has(pt.value);
    const okKeyword = pt.type === "id" && EXPR_START_KEYWORDS.has(pt.value);
    if (!okPunc && !okKeyword) return false;
  }
  // 1) balanced `<...>`, containing nothing that is clearly not a type.
  let depth = 0;
  let k = i;
  for (; k < toks.length; k++) {
    const t = toks[k];
    if (t.type === "ws" || t.type === "comment") continue;
    if (t.type === "str" || t.type === "tmpl" || t.type === "regex") return false;
    if (t.type === "punc") {
      const v = t.value;
      if (v === "<") depth++;
      else if (v === ">") { depth--; if (depth === 0) { k++; break; } }
      else if (v === ">>") { depth -= 2; if (depth <= 0) { k++; break; } }
      else if (v === ">>>") { depth -= 3; if (depth <= 0) { k++; break; } }
      else if (v === ";" || v === "{" || v === "=>" || v === "&&" || v === "||") return false;
    }
    if (k - i > 400) return false; // runaway guard
  }
  if (depth > 0) return false;
  // 2) the type parameters must be followed by a parameter list.
  const open = nextSig(toks, k - 1);
  if (open < 0 || toks[open].type !== "punc" || toks[open].value !== "(") return false;
  // 3) …whose matching `)` is followed by `=>`, or by a `: T` return type.
  let pdepth = 0;
  for (let j = open; j < toks.length; j++) {
    const t = toks[j];
    if (t.type !== "punc") continue;
    if (t.value === "(") pdepth++;
    else if (t.value === ")") {
      pdepth--;
      if (pdepth === 0) {
        const after = nextSig(toks, j);
        if (after < 0 || toks[after].type !== "punc") return false;
        return toks[after].value === "=>" || toks[after].value === ":";
      }
    }
    if (j - open > 4000) return false; // runaway guard
  }
  return false;
}

// ---- main transform ---------------------------------------------------------

const MEMBER_MODIFIERS = new Set(["public", "private", "protected", "readonly", "abstract", "override", "declare"]);

function stripTypes(src) {
  const toks = tokenize(src);
  let out = "";

  // ---- line preservation ----------------------------------------------------
  // Stripping types must not MOVE the code that follows. A stack frame carries a
  // line number, so a transform that deletes four lines of `interface` makes every
  // frame below it point four lines too high — and once the loader names the real
  // file (see the sourceURL wrapper in module.js) a wrong line is worse than an
  // anonymous one, because it looks authoritative. Node's own type stripper
  // (--experimental-strip-types) keeps positions for exactly this reason.
  //
  // The accounting is GLOBAL rather than per-deletion: `nlUpTo[k]` is how many
  // newlines the source has before token k, `emittedNl` is how many the output has
  // so far, and every drop tops the difference up. Doing it globally is what makes
  // it self-correcting — the `enum` case emits generated code (with newlines of its
  // own) BEFORE dropping the source it replaces, and a per-deletion counter would
  // double-count those. It also cannot overshoot: the top-up only ever adds when
  // the output is behind.
  const N_TOKS = toks.length;
  const nlUpTo = new Int32Array(N_TOKS + 1);
  for (let k = 0; k < N_TOKS; k++) {
    const v = toks[k].value;
    let c = 0;
    for (let p = 0; p < v.length; p++) if (v.charCodeAt(p) === 10) c++;
    nlUpTo[k + 1] = nlUpTo[k] + c;
  }
  let emittedNl = 0;
  const emit = (s) => {
    out += s;
    for (let p = 0; p < s.length; p++) if (s.charCodeAt(p) === 10) emittedNl++;
  };
  // Bring the output up to the source's line count as of token `k`. Newlines are
  // whitespace everywhere a type can appear, so this is always syntactically inert:
  // `const x: Array<\n number\n> = 1` becomes `const x\n\n = 1`, and `=` still
  // continues the declaration across them (no ASI, because `const x` alone cannot
  // end a statement).
  const catchUpTo = (k) => {
    const want = nlUpTo[k];
    if (emittedNl < want) emit("\n".repeat(want - emittedNl));
  };

  // A tiny stack tracking whether we're directly inside a class body, so we can
  // handle member modifiers + parameter properties + field annotations.
  let i = 0;
  const N = toks.length;

  // ---- TS parameter-property synthesis state --------------------------------
  // `constructor(private x, public y)` must ALSO emit `this.x = x; this.y = y;`
  // at the top of the constructor body. We track paren depth, whether we're in a
  // constructor's parameter list, and the collected property names.
  let parenDepth = 0;
  let ctorPending = false;   // saw `constructor`, waiting for its `(`
  let inCtorParams = false;  // currently between a constructor's `(` and `)`
  let ctorParenLevel = -1;   // paren depth at which the ctor param list opened
  let ctorProps = [];        // param-property names seen in the current ctor
  let awaitCtorBody = false; // params closed, waiting to inject at the body `{`
  const recordCtorProp = (fromIdx) => {
    // From a stripped modifier, walk forward past any further modifiers to the
    // parameter identifier and record it (deduped).
    let k = nextSig(toks, fromIdx);
    while (k >= 0 && toks[k].type === "id" && MEMBER_MODIFIERS.has(toks[k].value)) k = nextSig(toks, k);
    if (k >= 0 && toks[k].type === "id" && !ctorProps.includes(toks[k].value)) ctorProps.push(toks[k].value);
  };

  // Helper: emit a token verbatim.
  const raw = (t) => { emit(t.value); };

  // Mark tokens [a, b) as DROPPED so backward context scans (prevSig/nextSig/
  // enclosingContext) ignore them, then return b (the new cursor). This is how a
  // stripped `!`/type/modifier stops fooling the "what came before" heuristics.
  const drop = (a, b) => {
    for (let k = a; k < b; k++) toks[k].__d = true;
    catchUpTo(b);
    return b;
  };
  // Drop the token at `k` plus the run of trailing ws/comments after it. Always
  // advances at least one token (so a modifier/`?`/`!` can't loop forever).
  const dropTok = (k) => {
    let j = k + 1;
    while (j < N && (toks[j].type === "ws" || toks[j].type === "comment")) j++;
    return drop(k, j);
  };

  while (i < N) {
    const t = toks[i];

    if (t.type === "ws" || t.type === "comment" || t.type === "str" || t.type === "tmpl" || t.type === "num" || t.type === "regex") {
      raw(t);
      i++;
      continue;
    }

    if (t.type === "id") {
      const kw = t.value;
      const p = prevSig(toks, i);
      const atStmtStart = p < 0 || (toks[p].type === "punc" && (toks[p].value === ";" || toks[p].value === "{" || toks[p].value === "}")) ||
        (toks[p].type === "id" && (toks[p].value === "export" || toks[p].value === "default"));

      // import type ... / export type ...  (statement form)
      if ((kw === "import" || kw === "export")) {
        const nx = nextSig(toks, i);
        if (nx >= 0 && toks[nx].type === "id" && toks[nx].value === "type") {
          const nx2 = nextSig(toks, nx);
          // `export type {` or `import type {` / `import type X` -> drop whole statement.
          // But NOT `export type` used as `export type X = ...` (also dropped) — both are type-only.
          // Guard against `import typeof` (flow) — treat `type` followed by ident/brace/star.
          if (nx2 >= 0 && (toks[nx2].value === "{" || toks[nx2].value === "*" || toks[nx2].type === "id")) {
            // `export type X = …` is an alias, which ends where its type does;
            // moduleStatementEnd() is for `export type { … } from "m"` clauses.
            const aliasHere = kw === "export" && isTypeAlias(toks, nx);
            i = drop(i, aliasHere ? typeAliasEnd(toks, nx) : moduleStatementEnd(toks, nx2));
            continue;
          }
        }

        // A module clause is not an expression, so nothing in it is a cast: the
        // `as` in `import * as ns from "m"` and `export { a, b as c }` is a
        // RENAME. The `as` rule below would eat it — turning the first into
        // `import * ;` and silently dropping the rename in the second, which
        // hands the importer `undefined` while the program still exits 0. Copy
        // the whole declaration through untouched instead.
        //
        // Only the forms that are unambiguously a clause: `import` unless it is
        // the `import(…)` expression or `import.meta`, and `export` only before
        // `{` or `*`. `export default …` and `export const x = y as T` are
        // ordinary code and still need stripping.
        const isImportDecl = kw === "import" && nx >= 0 && !(toks[nx].type === "punc" && (toks[nx].value === "(" || toks[nx].value === "."));
        const isExportClause = kw === "export" && nx >= 0 && toks[nx].type === "punc" && (toks[nx].value === "{" || toks[nx].value === "*");
        if (isImportDecl || isExportClause) {
          // The one thing in a clause that is a type: an inline `type` specifier,
          // `import { a, type B, type C as D } from "m"` / `export { type E }`.
          // Each goes with its trailing comma; a list left empty stays (`import {}
          // from "m"` still loads the module, which is what TypeScript emits).
          const end = moduleStatementEnd(toks, nx);
          let depth = 0;
          let k = i;
          while (k < end) {
            const x = toks[k];
            if (x.type === "punc" && x.value === "{") depth++;
            else if (x.type === "punc" && x.value === "}") depth--;
            else if (depth === 1 && x.type === "id" && x.value === "type" && isInlineTypeSpecifier(toks, k)) {
              let j = k;
              while (j < end && !(toks[j].type === "punc" && (toks[j].value === "," || toks[j].value === "}"))) j++;
              if (j < end && toks[j].value === ",") j++;
              while (j < end && toks[j].type === "ws") j++;
              k = drop(k, j);
              continue;
            }
            emit(x.value);
            k++;
          }
          i = end;
          continue;
        }
      }

      // A line break also starts a statement for the declarations below that are
      // never JavaScript: `interface I`, `type X =`, `enum E`. Without it, in code
      // with no semicolons, `const a = f()` followed by `type X = string` kept the
      // alias as code. `declare` and `namespace`/`module` are ordinary identifiers
      // too often to be trusted on a line break alone.
      const afterLineBreak = p >= 0 && (kw === "interface" || kw === "type" || kw === "enum") && (() => {
        for (let k = p + 1; k < i; k++) if (/[\n\r\u2028\u2029]/.test(toks[k].value)) return true;
        return false;
      })();
      // interface / (top-level) type alias / declare  -> remove declaration
      if (atStmtStart || afterLineBreak || (toks[p] && toks[p].type === "id" && (toks[p].value === "export" || toks[p].value === "default"))) {
        if (kw === "interface") { i = drop(i, skipInterface(toks, i)); trimDanglingExport(); continue; }
        if (kw === "type" && isTypeAlias(toks, i)) { i = drop(i, typeAliasEnd(toks, i)); trimDanglingExport(); continue; }
        if (kw === "declare") { i = drop(i, skipDeclare(toks, i)); continue; }
        if (kw === "namespace" || kw === "module") {
          // `declare`-free ambient namespace with a body: drop it (best-effort).
          // Guard against the identifier `module` (`module.exports = …`) / a call
          // `module(x)`: only a real declaration has `namespace/module <Name|"str"> {`.
          const nx = nextSig(toks, i);
          const isDecl = nx >= 0 && (toks[nx].type === "id" || toks[nx].type === "str");
          if (isDecl) {
            const body = findNamespaceBody(toks, i);
            if (body >= 0) { i = drop(i, body); trimDanglingExport(); continue; }
          }
        }
        if (kw === "enum" || (kw === "const" && isConstEnum(toks, i))) {
          const lowered = lowerEnum(toks, i);
          if (lowered) { emit(lowered.code); i = drop(i, lowered.next); continue; }
        }
      }

      // `abstract class` -> `class`
      if (kw === "abstract") {
        const nx = nextSig(toks, i);
        if (nx >= 0 && toks[nx].type === "id" && toks[nx].value === "class") {
          i = dropTok(i); // drop `abstract` + following ws
          continue;
        }
      }

      // `as` / `satisfies` cast: drop the keyword and the following type. The type
      // may be an object type (`as { x: number }`) so we do NOT stop at `{`.
      if (kw === "as" || kw === "satisfies") {
        // Only when it follows an EXPRESSION. The comment here always said so, but
        // the test was `p >= 0` — true for any token at all, including a `.`. So a
        // property or method that happens to be named `as` or `satisfies` was read
        // as a cast and the call was eaten with the "type":
        //
        //   semver.satisfies("1.2.3", "^1.0.0")   ->   semver.
        //
        // which is not a corner case: `satisfies` is the name of Bun's own semver
        // API, and `.as` is common in query builders. A keyword that starts an
        // expression (`return`, `typeof`, `new`, …) is excluded too, so
        // `return satisfies` is a value, not a cast.
        const pt = p >= 0 ? toks[p] : null;
        const followsExpression =
          !!pt &&
          ((pt.type === "id" && !KEYWORDS_BEFORE_REGEX.has(pt.value)) ||
            pt.type === "str" ||
            pt.type === "num" ||
            pt.type === "tmpl" ||
            (pt.type === "punc" && (pt.value === ")" || pt.value === "]" || pt.value === "}")));
        if (followsExpression) {
          const end = skipType(toks, nextSig(toks, i));
          i = drop(i, end);
          continue;
        }
      }

      // class ... implements X, Y  -> drop the implements clause (keep extends).
      if (kw === "implements") {
        // drop until `{`
        let k = nextSig(toks, i);
        while (k < N && !(toks[k].type === "punc" && toks[k].value === "{")) k++;
        i = drop(i, k);
        continue;
      }

      // Member modifiers inside a class body / constructor params: drop the word.
      // Inside a constructor's parameter list a modifier ALSO declares a property.
      if (MEMBER_MODIFIERS.has(kw) && isBeforeMember(toks, i)) {
        if (inCtorParams && parenDepth === ctorParenLevel + 1) recordCtorProp(i);
        i = dropTok(i);
        continue;
      }

      // `constructor` — arm parameter-property capture for its `(` … `)`.
      if (kw === "constructor") {
        const nx = nextSig(toks, i);
        if (nx >= 0 && toks[nx].type === "punc" && toks[nx].value === "(") {
          ctorPending = true;
          ctorProps = [];
        }
      }

      // A function/method/class name followed by `<...>` type PARAMETERS.
      raw(t);
      i++;
      // generic type parameters right after a name/keyword like function/class or method name
      continue;
    }

    // punctuators
    if (t.type === "punc") {
      const v = t.value;

      // Generic open `<` — type args (call site), type params (decl site), or the
      // type params of a generic arrow function in expression position.
      if (v === "<" && (isGenericOpen(toks, i) || isGenericArrowOpen(toks, i))) {
        const close = skipAngle(toks, i);
        i = drop(i, close);
        continue;
      }

      // Optional marker `?` in `name?:` / `name?)` / `name?,` (params, fields).
      if (v === "?") {
        const nx = nextSig(toks, i);
        if (nx >= 0 && toks[nx].type === "punc" && (toks[nx].value === ":" || toks[nx].value === ")" || toks[nx].value === "," || toks[nx].value === ";")) {
          // `x?: T` -> the `:` branch below strips the type; here just drop `?`.
          // But keep ternary `a ? b : c`: guard that prev is an id/)/] (a binding),
          // and that this isn't an expression `?`. If followed by `:` we still must
          // ensure it's an annotation, not a conditional — handled by colon logic.
          if (toks[nx].value === ")" || toks[nx].value === "," || toks[nx].value === ";") {
            i = dropTok(i); // pure optional param/field marker
            continue;
          }
          // `?:` optional-with-annotation — drop `?`, let `:` be handled next loop.
          i = dropTok(i);
          continue;
        }
      }

      // Non-null assertion postfix `!` : `foo!.bar`, `foo!)`, `foo!;`, `foo!,`.
      if (v === "!") {
        const nx = nextSig(toks, i);
        const pp = prevSig(toks, i);
        const prevIsValue = pp >= 0 && (toks[pp].type === "id" || toks[pp].type === "str" || toks[pp].type === "num" || toks[pp].type === "tmpl" ||
          (toks[pp].type === "punc" && (toks[pp].value === ")" || toks[pp].value === "]")));
        const nextTok = nx >= 0 ? toks[nx] : null;
        const nextOk = nextTok && (
          (nextTok.type === "punc" && ["." , ")", "]", "}", ";", ",", "?.", "=", "==", "===", "!=", "!==", ":", "&&", "||", "??", "+", "-", "*", "/", ">", "<", ">=", "<="].includes(nextTok.value)) ||
          nextTok == null
        );
        // A `!` after a value with a line break before the next token is postfix
        // too, whatever comes next (`const first = argv[0]!` then a new
        // statement, in code written without semicolons, #74). Prefix `!` there
        // is not JavaScript: `a !b` on one line is a syntax error, and ASI only
        // splits at a newline BEFORE the offending token, not after it. Keywords
        // are excluded because `return !` / `typeof !` are prefix negations.
        const prevIsKeyword = pp >= 0 && toks[pp].type === "id" && KEYWORDS_BEFORE_REGEX.has(toks[pp].value);
        let lineEnds = false;
        for (let k = i + 1; k < (nx < 0 ? N : nx); k++) {
          if (!toks[k].__d && /[\n\r\u2028\u2029]/.test(toks[k].value)) { lineEnds = true; break; }
        }
        // Distinguish from `!expr` negation (prev not a value) and `!=`/`!==`
        // (already tokenized as one punct, so `!` alone here).
        if (prevIsValue && !prevIsKeyword && (nextOk || nx < 0 || lineEnds)) {
          // Only the `!` itself: dropTok would also eat a comment after it.
          i = drop(i, i + 1);
          continue;
        }
      }

      // Type annotation colon: `: T` in a binding/param/return position. We only
      // strip when this `:` is NOT an object-literal key or a ternary branch.
      if (v === ":" && isAnnotationColon(toks, i)) {
        const end = skipType(toks, nextSig(toks, i), ["{", ")", "]", "}"]);
        i = drop(i, end);
        continue;
      }

      // Track paren depth + constructor param list boundaries + body injection.
      if (v === "(") {
        parenDepth++;
        if (ctorPending) { inCtorParams = true; ctorParenLevel = parenDepth - 1; ctorPending = false; }
      } else if (v === ")") {
        if (inCtorParams && parenDepth === ctorParenLevel + 1) {
          inCtorParams = false;
          if (ctorProps.length) awaitCtorBody = true;
        }
        parenDepth--;
      } else if (v === "{" && awaitCtorBody) {
        awaitCtorBody = false;
        raw(t); // emit the `{`
        emit(" " + ctorProps.map((nm) => `this.${nm} = ${nm};`).join(" ") + " ");
        ctorProps = [];
        i++;
        continue;
      }

      raw(t);
      i++;
      continue;
    }

    raw(t);
    i++;
  }
  // A deletion that ran to the end of the file (a trailing `export type`) leaves the
  // output short, which matters for a stack frame in a module that is required after
  // this one only in that it keeps the file's line count honest.
  catchUpTo(N_TOKS);
  return out;

  // ---- inner helpers (closures over toks/N) ---------------------------------

  function skipAngle(tk, start) {
    // start at `<`; return index just after matching `>` (handles >> >>>)
    let depth = 0;
    let k = start;
    for (; k < N; k++) {
      const x = tk[k];
      if (x.type === "ws" || x.type === "comment") continue;
      if (x.type !== "punc") continue;
      if (x.value === "<") depth++;
      else if (x.value === ">") { depth--; if (depth === 0) return k + 1; }
      else if (x.value === ">>") { depth -= 2; if (depth <= 0) return k + 1; }
      else if (x.value === ">>>") { depth -= 3; if (depth <= 0) return k + 1; }
    }
    return k;
  }

  function isTypeAlias(tk, idx) {
    // `type Name<...> = ...` : after `type` comes an identifier then `<` or `=`.
    const a = nextSig(tk, idx);
    if (a < 0 || tk[a].type !== "id") return false;
    const b = nextSig(tk, a);
    if (b < 0) return false;
    return tk[b].type === "punc" && (tk[b].value === "=" || tk[b].value === "<");
  }

  function isConstEnum(tk, idx) {
    const a = nextSig(tk, idx);
    return a >= 0 && tk[a].type === "id" && tk[a].value === "enum";
  }

  function skipInterface(tk, idx) {
    // idx at `interface`; skip name + optional generics + extends, then a { } block.
    let k = nextSig(tk, idx);
    while (k < N && !(tk[k].type === "punc" && tk[k].value === "{")) k++;
    if (k >= N) return N;
    // balance braces
    let depth = 0;
    for (; k < N; k++) {
      if (tk[k].type === "punc") {
        if (tk[k].value === "{") depth++;
        else if (tk[k].value === "}") { depth--; if (depth === 0) { k++; break; } }
      }
    }
    // If preceded by `export`, we already emitted `export` — turn it into nothing
    // by trimming a dangling `export`. Simpler: callers ensure export is emitted
    // then this leaves `export ` + removed body -> `export ;`? Avoid that: back
    // out a trailing `export` we may have emitted.
    trimDanglingExport();
    return k;
  }

  function skipDeclare(tk, idx) {
    // `declare` can prefix var/let/const/function/class/namespace/module/global.
    // Drop the whole following declaration/statement or block.
    let k = nextSig(tk, idx);
    if (k < 0) return N;
    const kw = tk[k].type === "id" ? tk[k].value : "";
    if (kw === "global" || kw === "namespace" || kw === "module") {
      const body = findNamespaceBody(tk, k);
      trimDanglingExport();
      return body >= 0 ? body : dropStatement(tk, idx);
    }
    trimDanglingExport();
    // class/function with a body -> drop the block; var/type -> drop to `;`.
    return dropStatement(tk, idx);
  }

  function findNamespaceBody(tk, idx) {
    let k = idx;
    while (k < N && !(tk[k].type === "punc" && tk[k].value === "{")) {
      if (tk[k].type === "punc" && tk[k].value === ";") return k + 1;
      k++;
    }
    if (k >= N) return -1;
    let depth = 0;
    for (; k < N; k++) {
      if (tk[k].type === "punc") {
        if (tk[k].value === "{") depth++;
        else if (tk[k].value === "}") { depth--; if (depth === 0) return k + 1; }
      }
    }
    return N;
  }

  // Where `type Name<…> = T` ends. dropStatement() looks for a `;` or a balanced
  // block, so without semicolons `type X = string` ran to the end of the file and
  // took every statement after it along, and `type X = { a: 1 } | B` stopped at
  // the `}` and left `| B` behind as code. The right side is a type, so skipType()
  // decides where it ends, including at a line break before the next statement.
  function typeAliasEnd(tk, idx) {
    const name = nextSig(tk, idx);
    let k = nextSig(tk, name);
    if (tk[k].value === "<") k = nextSig(tk, skipAngle(tk, k) - 1);
    if (k < 0 || tk[k].value !== "=") return dropStatement(tk, idx);
    const start = nextSig(tk, k);
    if (start < 0) return N;
    const end = skipType(tk, start, []);
    return end < N && tk[end].value === ";" ? end + 1 : end;
  }
  function dropStatement(tk, idx) {
    // Drop tokens from idx until a top-level `;` or a balanced block `{...}` ends
    // the statement, or a newline-terminated declaration without a body.
    let k = idx;
    let brace = 0, paren = 0, brack = 0, angle = 0;
    let sawBody = false;
    for (; k < N; k++) {
      const x = tk[k];
      if (x.type === "ws" || x.type === "comment" || x.type === "str" || x.type === "tmpl" || x.type === "regex" || x.type === "num") continue;
      if (x.type === "punc") {
        const depth = brace + paren + brack + angle;
        if (x.value === "{") { brace++; sawBody = true; }
        else if (x.value === "}") { brace--; if (brace === 0 && sawBody && paren === 0 && brack === 0) { return k + 1; } }
        else if (x.value === "(") paren++;
        else if (x.value === ")") paren--;
        else if (x.value === "[") brack++;
        else if (x.value === "]") brack--;
        else if (x.value === "<") angle++;
        else if (x.value === ">") { if (angle > 0) angle--; }
        else if (x.value === ";" && depth === 0) return k + 1;
      }
    }
    return N;
  }

  // Where an `import`/`export` DECLARATION ends. dropStatement() cannot answer
  // this: its rule is "a balanced {…} ends the statement", which is right for an
  // interface or enum BODY but wrong for a module clause, where the braces are a
  // specifier list and the statement continues to `from "m"`. Stopping at `}`
  // strands ` from "m";`, which is a syntax error rather than a removed type.
  //
  // `head` is the first token of the clause, which decides the shape:
  //   "m"        — a side-effect import; ends at the specifier itself
  //   { A, B }   — a specifier list; ends at `}`, then optional `from "m"`, `;`
  //   X | * as X — ends at `from "m"`, or at `;` for an `export type X = …`
  // `type` directly inside a module clause's braces, read as a modifier: it is
  // preceded by `{` or `,` and followed by the specifier's name. `import { type }`
  // and `import { type as t }` name a binding called `type`, and stay.
  function isInlineTypeSpecifier(tk, k) {
    const p = prevSig(tk, k);
    if (p < 0 || tk[p].type !== "punc" || (tk[p].value !== "{" && tk[p].value !== ",")) return false;
    const n = nextSig(tk, k);
    if (n < 0) return false;
    if (tk[n].type === "str") return true;
    if (tk[n].type !== "id") return false;
    if (tk[n].value !== "as") return true;
    // `type as as x` is a type-only rename of a binding called `as`.
    const n2 = nextSig(tk, n);
    return n2 >= 0 && tk[n2].type === "id" && tk[n2].value === "as";
  }

  function moduleStatementEnd(tk, head) {
    const eat = (k) => {
      // an optional `from "spec"`, an optional import-attributes block (`with {
      // type: "json" }`, or the older `assert`), then an optional `;`. Every
      // lookahead can run off the end — `import "m"` as the last line of a file
      // has none of them. The attributes are part of the statement: left outside
      // it, their `type: "json"` was read as an annotation and cut to `type`.
      let j = k;
      const f = nextSig(tk, k - 1);
      if (f >= 0 && tk[f].type === "id" && tk[f].value === "from") {
        const s = nextSig(tk, f);
        j = s >= 0 && tk[s].type === "str" ? s + 1 : f + 1;
      }
      const w = nextSig(tk, j - 1);
      if (w >= 0 && tk[w].type === "id" && (tk[w].value === "with" || tk[w].value === "assert")) {
        const ob = nextSig(tk, w);
        if (ob >= 0 && tk[ob].type === "punc" && tk[ob].value === "{") {
          let d = 0;
          for (let m = ob; m < N; m++) {
            if (tk[m].type !== "punc") continue;
            if (tk[m].value === "{") d++;
            else if (tk[m].value === "}" && --d === 0) { j = m + 1; break; }
          }
        }
      }
      const semi = nextSig(tk, j - 1);
      return semi >= 0 && tk[semi].type === "punc" && tk[semi].value === ";" ? semi + 1 : j;
    };

    // `import "m"` has no clause and no `from`, so the searches below would run
    // past it to the next `;` in the file and swallow whatever is in between.
    if (tk[head].type === "str") return eat(head + 1);

    if (tk[head].type === "punc" && tk[head].value === "{") {
      let brace = 0;
      for (let k = head; k < N; k++) {
        const x = tk[k];
        if (x.type !== "punc") continue;
        if (x.value === "{") brace++;
        else if (x.value === "}" && --brace === 0) return eat(k + 1);
      }
      return N;
    }

    // No clause braces: scan for `from` (an import) or `;` (a type alias). A
    // `from` nested inside a type body — `type X = { from: string }` — is not a
    // terminator, so brace depth still has to be tracked.
    let brace = 0;
    for (let k = head; k < N; k++) {
      const x = tk[k];
      if (x.type === "punc") {
        if (x.value === "{") brace++;
        else if (x.value === "}") brace--;
        else if (x.value === ";" && brace === 0) return k + 1;
        continue;
      }
      if (brace === 0 && x.type === "id" && x.value === "from") return eat(k);
    }
    return N;
  }

  function isBeforeMember(tk, idx) {
    // A class-member modifier is followed by another modifier, an identifier, `#`,
    // `[` (computed), `readonly`, or `constructor`/get/set. Heuristic: previous
    // significant token is `{` `;` `}` or another modifier, and next is id/#/[.
    const p = prevSig(tk, idx);
    const nx = nextSig(tk, idx);
    if (nx < 0) return false;
    const nextOk = (tk[nx].type === "id") || (tk[nx].type === "punc" && (tk[nx].value === "#" || tk[nx].value === "[" || tk[nx].value === "*"));
    if (!nextOk) return false;
    if (p < 0) return false;
    const pv = tk[p];
    return (pv.type === "punc" && (pv.value === "{" || pv.value === ";" || pv.value === "}" || pv.value === "(" || pv.value === ",")) ||
      (pv.type === "id" && MEMBER_MODIFIERS.has(pv.value)) ||
      (pv.type === "id" && (pv.value === "static"));
  }

  function isAnnotationColon(tk, idx) {
    // True when `:` at idx introduces a TYPE (param/var/return/field), false for
    // object-literal keys and ternary `?:`.
    const p = prevSig(tk, idx);
    if (p < 0) return false;
    const pv = tk[p];
    // After an identifier or `)` (return type) or `]`/`?`(handled) — candidates.
    const prevIsBindingName = pv.type === "id" && !RESERVED_VALUE.has(pv.value);
    const prevIsParenClose = pv.type === "punc" && pv.value === ")";
    const prevIsBracketClose = pv.type === "punc" && pv.value === "]"; // computed field or index sig
    const prevIsBraceClose = pv.type === "punc" && pv.value === "}"; // destructured binding pattern
    if (!(prevIsBindingName || prevIsParenClose || prevIsBracketClose || prevIsBraceClose)) return false;

    // A `:` after `}` is a type annotation only when the `}` closes a destructuring
    // pattern in a BINDING position — `({ a }: T)` param or `const { a }: T = …`. An
    // object literal `}` followed by `:` (e.g. a ternary `cond ? {…} : x`) is not.
    if (prevIsBraceClose) return isDestructurePatternClose(tk, p);

    // Distinguish object literal `{ key: value }` and ternary `cond ? a : b`.
    // Walk back to see the enclosing context of this `:`.
    const ctx = enclosingContext(tk, idx);
    // Ternary alternate (`cond ? a : b`) and switch/labels are never annotations,
    // regardless of what encloses them.
    if (ctx === "ternary" || ctx === "case") return false;
    // A `:` DIRECTLY after `)` is a return-type annotation in every remaining
    // position — including a method/arrow inside an object literal
    // (`Bun.serve({ fetch(req): Response { … } })`). The object-literal bail below
    // must NOT swallow it, or the `: Response` survives and the module fails to
    // parse. Ternary/case were already excluded above.
    if (prevIsParenClose) return true;
    if (ctx === "object") return false; // property VALUE in an object literal
    return true;
  }

  // Given the index of a `}`, decide whether it closes a destructuring pattern in
  // a binding position (function parameter or `const/let/var`), i.e. its matching
  // `{` is preceded by `(`, `,`, `[`, or a declaration keyword. Used to strip the
  // annotation in `({ a }: T)` / `const { a }: T = …` without touching object
  // literals used as values.
  function isDestructurePatternClose(tk, closeIdx) {
    let depth = 0;
    for (let k = closeIdx; k >= 0; k--) {
      const x = tk[k];
      if (x.__d || x.type !== "punc") continue;
      if (x.value === "}") depth++;
      else if (x.value === "{") {
        depth--;
        if (depth === 0) {
          const pb = prevSig(tk, k);
          if (pb < 0) return false;
          const pbt = tk[pb];
          if (pbt.type === "punc" && (pbt.value === "(" || pbt.value === "," || pbt.value === "[")) return true;
          if (pbt.type === "id" && (pbt.value === "const" || pbt.value === "let" || pbt.value === "var")) return true;
          return false;
        }
      }
    }
    return false;
  }

  function enclosingContext(tk, idx) {
    // Scan backward tracking bracket depth to classify what `{`/`?`/`case` most
    // immediately governs this `:`.
    let paren = 0, brack = 0, brace = 0, angle = 0;
    for (let k = idx - 1; k >= 0; k--) {
      const x = tk[k];
      if (x.__d) continue;
      if (x.type === "ws" || x.type === "comment" || x.type === "str" || x.type === "tmpl" || x.type === "num" || x.type === "regex") continue;
      if (x.type === "id") {
        if ((paren === 0 && brack === 0 && brace === 0) && (x.value === "case")) return "case";
        continue;
      }
      if (x.type !== "punc") continue;
      const v = x.value;
      if (v === ")") paren++;
      else if (v === "(") { if (paren === 0) return "params"; paren--; }
      else if (v === "]") brack++;
      else if (v === "[") { if (brack === 0) return "index"; brack--; }
      else if (v === "}") brace++;
      else if (v === "{") {
        if (brace === 0) {
          // Is this `{` an object literal or a block? If the token before `{` is
          // `=` `(` `,` `[` `return` `:` `?` `||` `&&` etc -> object literal.
          //
          // `=>` is deliberately NOT in that list. A `{` directly after an arrow
          // is the arrow's BODY, always — returning an object literal from a
          // concise arrow requires parenthesising it (`() => ({ a: 1 })`), which
          // puts a `(` before the `{` instead. Treating `=> {` as an object made
          // every annotation inside an arrow body look like a property value, so
          // `describe("x", () => { let c: Cart; })` kept its `: Cart` and the file
          // failed to parse — while the same declaration inside a `function` body
          // or a bare block stripped fine. Arrow callbacks being where most
          // modern code lives, this was the common case, not the corner.
          const pb = prevSig(tk, k);
          if (pb >= 0) {
            const pbt = tk[pb];
            // A `{` right after `const`/`let`/`var` is a destructuring PATTERN,
            // whose `key: name` is a rename with the same shape as an object
            // literal's `key: value`, never an annotation. Read as a block, it
            // turned `const { argv: child } = …` into `const { argv } = …` (#74).
            // (A pattern after `(` or `,` was already caught by the list below.)
            const objBefore = (pbt.type === "punc" && ["=", "(", ",", "[", ":", "?", "||", "&&", "??"].includes(pbt.value)) ||
              (pbt.type === "id" && (pbt.value === "return" || pbt.value === "const" || pbt.value === "let" || pbt.value === "var"));
            return objBefore ? "object" : "block";
          }
          return "block";
        }
        brace--;
      }
      else if (v === "?" && paren === 0 && brack === 0 && brace === 0 && angle === 0) return "ternary";
      else if (v === "<") { if (angle > 0) angle--; }
      else if (v === ">") angle++;
      else if ((v === ";" || v === "{" ) && paren === 0 && brack === 0 && brace === 0) return "stmt";
    }
    return "stmt";
  }

  function trimDanglingExport() {
    // If `out` ends with `export ` (optionally with default) after we removed a
    // type-only construct, strip that dangling keyword so we don't emit
    // `export ;`. Only trims trailing `export`/`default` + whitespace.
    out = out.replace(/(?:^|[\s;{}])export\s*$/,(m)=> m.replace(/export\s*$/, ""))
             .replace(/(?:^|[\s;{}])export\s+default\s*$/,(m)=> m.replace(/export\s+default\s*$/, ""));
  }

  function lowerEnum(tk, idx) {
    // idx at `enum` or `const`(const enum). Parse `enum Name { A, B = 2, C = 'x' }`
    // into a runtime object with numeric auto-increment + reverse mapping.
    let k = idx;
    if (tk[k].value === "const") k = nextSig(tk, k); // skip `const`
    // k at `enum`
    const nameIdx = nextSig(tk, k);
    if (nameIdx < 0 || tk[nameIdx].type !== "id") return null;
    const name = tk[nameIdx].value;
    let b = nextSig(tk, nameIdx);
    if (b < 0 || tk[b].value !== "{") return null;
    // collect members until matching }
    let depth = 0;
    let j = b;
    const memberToks = [];
    for (; j < N; j++) {
      const x = tk[j];
      if (x.type === "punc" && x.value === "{") { depth++; if (depth === 1) continue; }
      if (x.type === "punc" && x.value === "}") { depth--; if (depth === 0) { j++; break; } }
      memberToks.push(x);
    }
    // split members on top-level commas
    const members = [];
    let cur = [];
    let d2 = 0;
    for (const x of memberToks) {
      if (x.type === "punc" && (x.value === "(" || x.value === "[" || x.value === "{")) d2++;
      if (x.type === "punc" && (x.value === ")" || x.value === "]" || x.value === "}")) d2--;
      if (x.type === "punc" && x.value === "," && d2 === 0) { members.push(cur); cur = []; continue; }
      cur.push(x);
    }
    if (cur.some((x) => x.type !== "ws" && x.type !== "comment")) members.push(cur);

    let auto = 0;
    const lines = [];
    for (const m of members) {
      const sig = m.filter((x) => x.type !== "ws" && x.type !== "comment");
      if (!sig.length) continue;
      const key = sig[0].value.replace(/^['"]|['"]$/g, "");
      const eq = sig.findIndex((x) => x.type === "punc" && x.value === "=");
      if (eq >= 0) {
        const valToks = sig.slice(eq + 1);
        const valStr = valToks.map((x) => x.value).join("");
        const asNum = Number(valStr);
        if (!Number.isNaN(asNum) && /^-?[0-9]/.test(valStr.trim())) {
          lines.push(`${name}[${name}[${JSON.stringify(key)}] = ${valStr}] = ${JSON.stringify(key)};`);
          auto = asNum + 1;
        } else {
          // string / expression member: no reverse mapping
          lines.push(`${name}[${JSON.stringify(key)}] = ${valStr};`);
        }
      } else {
        lines.push(`${name}[${name}[${JSON.stringify(key)}] = ${auto}] = ${JSON.stringify(key)};`);
        auto++;
      }
    }
    // Was it exported? peek if `out` currently ends with export — keep it.
    const code = `var ${name}; (function (${name}) { ${lines.join(" ")} })(${name} || (${name} = {}));`;
    return { code, next: j };
  }
}

// Identifiers that are NOT binding names (so `word :` isn't a type annotation).
const RESERVED_VALUE = new Set([
  "return", "case", "default", "typeof", "instanceof", "in", "of", "new", "void",
  "delete", "throw", "yield", "await", "else", "do", "true", "false", "null",
  "this", "super",
]);

// ---- JSX (very small, pragma-based) ----------------------------------------
// We reuse a minimal JSX lowering that only handles the common shapes. For
// non-trivial JSX a real toolchain remains the recommended path.
function transformJsx(src, opts) {
  const pragma = (opts && opts.jsxPragma) || "React.createElement";
  const fragment = (opts && opts.jsxFragment) || "React.Fragment";
  // Delegate to a compact recursive-descent JSX parser.
  return lowerJsx(src, pragma, fragment);
}

// Minimal JSX lowering. Handles elements, self-closing tags, attributes (string,
// {expr}, boolean), spread attributes, children (text, {expr}, nested elements),
// and fragments <>...</>. Not a full parser; documented best-effort.
function lowerJsx(src, pragma, fragment) {
  let i = 0;
  const n = src.length;
  let out = "";

  // ---- line preservation ----------------------------------------------------
  // Lowering turns an element that spanned eight lines into one call on one line,
  // so without this every line BELOW a JSX block moves up by the height of the
  // block — and .tsx files are mostly JSX, which made the drift large (3486 lines
  // across this repo's own studio components). Same reasoning as stripTypes: a
  // named file with a wrong line is worse than an anonymous one.
  //
  // Newlines are put back at the END of each lowered element, which is the one spot
  // that is unconditionally safe. The element is an EXPRESSION, so whatever follows
  // it either continues that expression (`,` `)` `]` an operator) or ends the
  // statement — and a line break in front of either is inert. It cannot introduce an
  // ASI hazard, because the newlines being restored were already inside the span
  // that just collapsed.
  //
  // What this buys: the element's FIRST line is exact, and every line after the
  // element is exact. What it does not: a position strictly INSIDE a multi-line
  // element resolves to the element's own first line, unless it sits in an
  // expression container (`{...}`), whose text is copied verbatim and so keeps its
  // own newlines. Getting the interior exact needs the newline budget threaded
  // through attribute and child assembly; this is the 90% at a fraction of the risk.
  const nlBefore = new Int32Array(n + 1);
  for (let k = 0; k < n; k++) nlBefore[k + 1] = nlBefore[k] + (src.charCodeAt(k) === 10 ? 1 : 0);
  let emittedNl = 0;
  const countNl = (s) => {
    let c = 0;
    for (let p = 0; p < s.length; p++) if (s.charCodeAt(p) === 10) c++;
    return c;
  };
  // Every append to `out` goes through this so the running count stays true.
  const add = (s) => { out += s; emittedNl += countNl(s); };
  const catchUp = () => {
    const want = nlBefore[i > n ? n : i];
    if (emittedNl < want) add("\n".repeat(want - emittedNl));
  };

  function peek() { return src[i]; }
  function skipTrivia() {
    while (i < n) {
      if (/\s/.test(src[i])) { i++; continue; }
      if (src[i] === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
      if (src[i] === "/" && src[i + 1] === "*") { i += 2; while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++; i += 2; continue; }
      break;
    }
  }

  // Scan a balanced JS expression until an unbalanced `}` (for {expr}) — copies
  // strings/templates/regex/nested braces.
  //
  // Comments are copied as UNITS, and that is not cosmetic: without it an
  // apostrophe inside one opened a string that never closed. A contraction in a
  // comment is ordinary English, so
  //
  //   <A className={cn(
  //     // the library's own state
  //     "a"
  //   )} />
  //
  // read `'s own state…` as a string literal, swallowed the rest of the file into
  // this expression, and then handed all of it back to transformJsxInner — which
  // re-scanned the same tail at every level and HUNG. Any .tsx with "don't" or
  // "it's" in a comment inside a JSX expression container hit it; the shadcn/ui
  // components in this repo's own studio do.
  function readExprUntilBrace() {
    let depth = 0;
    let s = "";
    while (i < n) {
      const c = src[i];
      if (c === "/" && src[i + 1] === "/") {
        while (i < n && src[i] !== "\n") { s += src[i]; i++; }
        continue;
      }
      if (c === "/" && src[i + 1] === "*") {
        s += "/*"; i += 2;
        while (i < n && !(src[i] === "*" && src[i + 1] === "/")) { s += src[i]; i++; }
        s += "*/"; i += 2;
        continue;
      }
      if (c === "{") { depth++; s += c; i++; continue; }
      if (c === "}") { if (depth === 0) { i++; break; } depth--; s += c; i++; continue; }
      if (c === '"' || c === "'" || c === "`") { s += readString(c); continue; }
      s += c; i++;
    }
    return transformJsxInner(s);
  }
  function readString(q) {
    let s = src[i]; i++;
    let depth = 0;
    while (i < n) {
      const c = src[i];
      if (c === "\\") { s += c + (src[i + 1] || ""); i += 2; continue; }
      if (q === "`" && c === "$" && src[i + 1] === "{") { depth++; s += "${"; i += 2; continue; }
      if (q === "`" && c === "}" && depth > 0) { depth--; s += c; i++; continue; }
      s += c;
      i++;
      if (c === q && (q !== "`" || depth === 0)) break;
    }
    return s;
  }

  function isTagStart() {
    // `<` followed by identifier, `>` (fragment) — and previous non-space is an
    // expression-start position. We keep this simple: any `<` that begins a tag
    // name char or `>` starts JSX here.
    if (src[i] !== "<") return false;
    const c = src[i + 1];
    return c === ">" || /[A-Za-z]/.test(c) || c === "_" || c === "$";
  }

  function parseElement() {
    // assumes src[i] === '<'
    i++; // consume <
    if (src[i] === ">") { // fragment
      i++;
      const kids = parseChildren();
      // expect </>
      skipClose();
      return `${pragma}(${fragment}, null${kids})`;
    }
    // tag name (supports dotted + namespaced)
    let name = "";
    while (i < n && /[A-Za-z0-9_$.\-:]/.test(src[i])) { name += src[i]; i++; }
    const tag = /^[a-z]/.test(name) ? JSON.stringify(name) : name;
    // attributes
    const props = [];
    for (;;) {
      skipTrivia();
      if (src[i] === "/" && src[i + 1] === ">") { i += 2; return `${pragma}(${tag}, ${propsObj(props)})`; }
      if (src[i] === ">") { i++; break; }
      if (src[i] === "{" ) { // spread {...x}
        i++; skipTrivia();
        if (src[i] === "." && src[i + 1] === "." && src[i + 2] === ".") { i += 3; const e = readExprUntilBrace(); props.push({ spread: e }); continue; }
        const e = readExprUntilBrace(); props.push({ spread: e }); continue;
      }
      // attr name
      let an = "";
      while (i < n && /[A-Za-z0-9_$\-:]/.test(src[i])) { an += src[i]; i++; }
      if (!an) { i++; continue; }
      skipTrivia();
      if (src[i] === "=") {
        i++; skipTrivia();
        if (src[i] === "{") { i++; const e = readExprUntilBrace(); props.push({ k: an, v: e }); }
        else if (src[i] === '"' || src[i] === "'") { const s = readString(src[i]); props.push({ k: an, v: s }); }
        else { props.push({ k: an, v: "true" }); }
      } else {
        props.push({ k: an, v: "true" });
      }
    }
    const kids = parseChildren();
    skipClose();
    return `${pragma}(${tag}, ${propsObj(props)}${kids})`;
  }

  function propsObj(props) {
    if (!props.length) return "null";
    const parts = [];
    for (const p of props) {
      if (p.spread) { parts.push(`...(${p.spread})`); continue; }
      const key = /^[A-Za-z_$][\w$]*$/.test(p.k) ? p.k : JSON.stringify(p.k);
      parts.push(`${key}: ${p.v}`);
    }
    return `{ ${parts.join(", ")} }`;
  }

  function parseChildren() {
    let kids = "";
    let text = "";
    const flushText = () => {
      const t = text.replace(/\s+/g, " ").trim();
      if (t) kids += `, ${JSON.stringify(t)}`;
      text = "";
    };
    while (i < n) {
      if (src[i] === "<" && src[i + 1] === "/") { flushText(); break; }
      if (src[i] === "<" && isTagStart()) { flushText(); kids += `, ${parseElement()}`; continue; }
      if (src[i] === "{") { flushText(); i++; const e = readExprUntilBrace(); if (e.trim()) kids += `, ${e}`; continue; }
      text += src[i]; i++;
    }
    return kids;
  }

  function skipClose() {
    // consume `</name>` or `</>`
    if (src[i] === "<" && src[i + 1] === "/") {
      i += 2;
      while (i < n && src[i] !== ">") i++;
      i++;
    }
  }

  // Top-level: walk tokens, entering JSX at expression positions.
  function transformJsxInner(s) {
    const save = { i, n: n, src };
    // recurse with a fresh scanner over `s`
    return lowerJsx(s, pragma, fragment);
  }

  // Simple driver: copy code, and whenever a JSX element begins in an expression
  // position, lower it.
  let prevNonSpace = "";
  while (i < n) {
    const c = src[i];
    if (c === '"' || c === "'" || c === "`") { add(readString(c)); prevNonSpace = c; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") { add(src[i]); i++; } continue; }
    if (c === "/" && src[i + 1] === "*") { add("/*"); i += 2; while (i < n && !(src[i] === "*" && src[i + 1] === "/")) { add(src[i]); i++; } add("*/"); i += 2; continue; }
    if (c === "<" && isTagStart() && jsxAllowed(prevNonSpace)) {
      add(parseElement());
      // `i` now sits just past the element's closing `>`, so this restores exactly
      // the lines the element occupied.
      catchUp();
      prevNonSpace = ")";
      continue;
    }
    add(c);
    if (!/\s/.test(c)) prevNonSpace = c;
    i++;
  }
  return out;
}

// JSX may begin where an expression may begin: after `(`, `,`, `=`, `=>`, `return`,
// `?`, `:`, `[`, `{`, `&&`, `||`, `??`, `;`, or at the very start.
function jsxAllowed(prev) {
  if (prev === "") return true;
  return ["(", ",", "=", ">", "?", ":", "[", "{", "&", "|", ";", "}"].includes(prev) || prev === "return";
}

// The token rewriter above, used only when Sucrase refuses a file (see below).
function legacyTranspile(source, filename, opts) {
  const isTsx = /\.(tsx|jsx)$/i.test(filename || "");
  const isJsxOnly = /\.jsx$/i.test(filename || "");
  let out = source;
  // JSX first (so the type stripper sees plain JS), unless it's a `.ts` (no JSX).
  if (isTsx) out = transformJsx(out, opts);
  // Type-strip everything except `.jsx` (which is JS + JSX, no TS types).
  if (!isJsxOnly) out = stripTypes(out);
  return out;
}

// A class field whose name is a contextual keyword, with its annotation gone,
// can join the next line: `set: AuthzSet` + newline + `#event: E` strips to
// `set` + newline + `#event`, which JavaScript reads as a setter called
// `#event`. TypeScript's own parser ends the field at the type, so a `;` is what
// the source meant. Sucrase keeps every line in place, so the source line at the
// same index says whether this was such a field.
const FIELD_KEYWORD_LINE = /^\s*(?:static\s+)?(?:get|set|static|async|accessor)\s*$/;
const FIELD_KEYWORD_SOURCE = /^\s*(?:(?:public|private|protected|readonly|declare|override|static|abstract)\s+)*(?:get|set|static|async|accessor)\s*[?!]?\s*:/;
function endKeywordFields(source, out) {
  if (!/\b(?:get|set|static|async|accessor)\s*[?!]?\s*:/.test(source)) return out;
  const src = source.split("\n");
  const dst = out.split("\n");
  if (src.length !== dst.length) return out;
  let changed = false;
  for (let k = 0; k < dst.length; k++) {
    if (FIELD_KEYWORD_LINE.test(dst[k]) && FIELD_KEYWORD_SOURCE.test(src[k])) {
      dst[k] = dst[k].replace(/\s*$/, ";");
      changed = true;
    }
  }
  return changed ? dst.join("\n") : out;
}

/**
 * Transpile a TS/TSX/JSX source string to plain JS, synchronously.
 *
 * The work is done by Sucrase, a real parser (vendored, see node/vendor/
 * sucrase.js). It replaced the token rewriter in this file as the first choice
 * after Hamur's ~900 files found a dozen more positions the rewriter read wrong:
 * nothing inside a template's `${}` was stripped, `a < b ? x : a > b` read as
 * type arguments, `readonly` after a line break, `this:` parameters, inline
 * `type` specifiers. Sucrase keeps every line where it was, so stack frames
 * still point at the source, and it does what TypeScript and Bun do with an
 * import used only as a type: it removes it.
 *
 * The rewriter stays as the fallback for what Sucrase refuses outright (a
 * `namespace` with values, for one), where it used to be the only path.
 * @param {string} source
 * @param {string} filename  used only to pick the mode by extension
 * `keepUnusedImports` is for `Bun.Transpiler`, which measured against bun
 * 1.3.14 keeps every value import, used or not, while `bun run` drops the ones
 * used only as types (TypeScript's rule, and what the loader needs so an
 * import from a types-only package does not go looking for it).
 * @param {{ jsxPragma?: string, jsxFragment?: string, keepUnusedImports?: boolean,
 *   jsxRuntime?: "classic" | "automatic", jsxImportSource?: string, jsxDev?: boolean, jsxPragmas?: boolean }} [opts]
 * @returns {string}
 */
export function transpileTypeScript(source, filename, opts) {
  const isTsx = /\.(tsx|jsx)$/i.test(filename || "");
  const isJsxOnly = /\.jsx$/i.test(filename || "");
  const jsx = resolveJsx(isTsx && !(opts && opts.jsxPragmas === false) ? readJsxPragmas(source) : null, opts);
  const transforms = isJsxOnly ? ["jsx"] : isTsx ? ["typescript", "jsx"] : ["typescript"];
  let code;
  try {
    code = sucraseTransform(source, {
      transforms,
      // Leave modern syntax alone; the engine underneath runs it.
      disableESTransforms: true,
      // Classic JSX with the project's pragma unless the caller asked for the
      // automatic runtime (see jsxOptionsFromTsconfig). `production` picks
      // `jsx` from <source>/jsx-runtime over `jsxDEV` from jsx-dev-runtime, and
      // in classic mode keeps Sucrase from adding `__self`/`__source` props.
      jsxRuntime: jsx.runtime,
      jsxImportSource: jsx.importSource,
      jsxPragma: jsx.pragma,
      jsxFragmentPragma: jsx.fragment,
      production: !(jsx.runtime === "automatic" && opts && opts.jsxDev),
      keepUnusedImports: !!(opts && opts.keepUnusedImports),
      filePath: filename,
    }).code;
  } catch {
    return legacyTranspile(source, filename, opts);
  }
  return isJsxOnly ? code : endKeywordFields(source, code);
}

/**
 * The per-file JSX comment pragmas, read the way Bun reads them (measured on
 * 1.3.14 with `bun build` and `Bun.Transpiler`):
 *
 * - `@jsxImportSource pkg` picks the package for the AUTOMATIC runtime only. It
 *   does not switch a classic file (`"jsx": "react"`) to automatic.
 * - `@jsxRuntime classic|automatic` switches the runtime for this file.
 * - `@jsx h` / `@jsxFrag F` are the classic factory and fragment, and are
 *   ignored under the automatic runtime (so `@jsx h` alone does nothing in a
 *   default Bun project).
 * - A pragma counts in any comment, `//` or block, anywhere in the file, and
 *   several may share one comment. Text inside a string does not count.
 *
 * Returns null when the file has none, which is the common case and costs one
 * indexOf. The scan is a lexer over strings, templates, regex literals and
 * comments, not a parser; a regex it misreads can hide or invent a pragma.
 * @param {string} source
 * @returns {{ importSource?: string, runtime?: string, jsx?: string, jsxFrag?: string } | null}
 */
export function readJsxPragmas(source) {
  if (typeof source !== "string" || source.indexOf("@jsx") < 0) return null;
  const found = {};
  let any = false;
  const take = (text) => {
    const re = /@(jsxImportSource|jsxRuntime|jsxFrag|jsx)\s+([^\s*]+)/g;
    let m;
    while ((m = re.exec(text))) {
      const key = m[1] === "jsxImportSource" ? "importSource" : m[1] === "jsxRuntime" ? "runtime" : m[1];
      if (found[key] === undefined) { found[key] = m[2]; any = true; }
    }
  };
  const n = source.length;
  const braces = []; // for each open `${`, the brace depth it started at
  let depth = 0;
  let prev = ""; // last significant code character, for the regex-or-divide guess
  let i = 0;
  const skipTemplate = () => {
    // at the char after a backtick or a closing `}` of `${}`; stop after the
    // closing backtick, or after `${` (entering code)
    while (i < n) {
      const c = source[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "`") { i++; return; }
      if (c === "$" && source[i + 1] === "{") { i += 2; braces.push(depth); depth++; return; }
      i++;
    }
  };
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (c === "/" && d === "/") {
      const end = source.indexOf("\n", i);
      take(source.slice(i + 2, end < 0 ? n : end));
      i = end < 0 ? n : end;
      continue;
    }
    if (c === "/" && d === "*") {
      const end = source.indexOf("*/", i + 2);
      take(source.slice(i + 2, end < 0 ? n : end));
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      i++;
      while (i < n && source[i] !== c && source[i] !== "\n") i += source[i] === "\\" ? 2 : 1;
      i++;
      prev = c;
      continue;
    }
    if (c === "`") { i++; skipTemplate(); prev = "`"; continue; }
    if (c === "{") { depth++; i++; prev = c; continue; }
    if (c === "}") {
      depth--;
      i++;
      if (braces.length && braces[braces.length - 1] === depth) { braces.pop(); skipTemplate(); prev = "`"; }
      else prev = c;
      continue;
    }
    if (c === "/" && (prev === "" || "(,=:[!&|?{};+-*%<>~^".includes(prev))) {
      // a regex literal: skip to its closing slash, minding classes and escapes
      i++;
      let cls = false;
      while (i < n && source[i] !== "\n") {
        const r = source[i];
        if (r === "\\") { i += 2; continue; }
        if (r === "[") cls = true;
        else if (r === "]") cls = false;
        else if (r === "/" && !cls) break;
        i++;
      }
      i++;
      prev = "/";
      continue;
    }
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  return any ? found : null;
}

// The pragmas over the caller's options. Exported shape of the result is the
// four Sucrase JSX options.
function resolveJsx(pragmas, opts) {
  const o = opts || {};
  const p = pragmas || {};
  let runtime = o.jsxRuntime === "automatic" ? "automatic" : "classic";
  if (p.runtime === "classic" || p.runtime === "automatic") runtime = p.runtime;
  return {
    runtime,
    importSource: p.importSource || o.jsxImportSource || "react",
    pragma: p.jsx || o.jsxPragma || "React.createElement",
    fragment: p.jsxFrag || o.jsxFragment || "React.Fragment",
  };
}

/** Parse tsconfig text, which is JSONC: comments and trailing commas allowed. */
export function parseJsonc(raw) {
  try { return JSON.parse(raw); } catch {}
  const stripped = String(raw)
    .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, str) => str || "")
    .replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(stripped);
}

/**
 * JSX options for transpileTypeScript from a tsconfig's `compilerOptions`, the
 * way the runtime running the file reads them. The two disagree on the default,
 * and both were measured:
 *
 * - Bun (1.3.14, `bun run` and `bun build` alike) uses the AUTOMATIC runtime
 *   unless `jsx` is exactly `"react"`, with no tsconfig at all, and for
 *   `"preserve"` too. Outside production it emits `jsxDEV` from
 *   `<jsxImportSource>/jsx-dev-runtime` even for `"react-jsx"`. So a `.tsx`
 *   that never imports React is normal Bun code, and lowering it to
 *   `React.createElement` throws `React is not defined` in the page.
 * - Node tooling (tsx, esbuild) is classic unless `jsx` asks for
 *   `"react-jsx"`/`"react-jsxdev"`, which is what this loader always did.
 *
 * `jsxFactory`/`jsxFragmentFactory` apply to the classic runtime only.
 * @param {Record<string, any> | null | undefined} co  compilerOptions (may be absent)
 * @param {{ bun?: boolean, production?: boolean }} env
 */
export function jsxOptionsFromTsconfig(co, { bun = false, production = false } = {}) {
  const c = co || {};
  const mode = typeof c.jsx === "string" ? c.jsx.toLowerCase() : "";
  const automatic = bun ? mode !== "react" : mode === "react-jsx" || mode === "react-jsxdev";
  // Every field is filled in whichever runtime wins, because a `@jsxRuntime`
  // pragma can switch a single file to the other one.
  return {
    jsxRuntime: automatic ? "automatic" : "classic",
    jsxImportSource: c.jsxImportSource || "react",
    jsxDev: bun ? !production : mode === "react-jsxdev",
    jsxPragma: c.jsxFactory || "React.createElement",
    jsxFragment: c.jsxFragmentFactory || "React.Fragment",
  };
}

/**
 * The `compilerOptions` that govern `dir`: the nearest tsconfig.json walking
 * up, as TypeScript and Bun pick it, with a relative `extends` chain merged in
 * (child wins). tsconfig is JSONC, so comments and trailing commas are
 * tolerated. Returns null when no tsconfig is found. `host` is
 * `{ readFile(path) -> string, isFile(path) -> boolean, dirname, join }`.
 */
export function findTsconfigCompilerOptions(dir, host) {
  const parse = parseJsonc;
  const load = (file, depth) => {
    let json;
    try { json = parse(host.readFile(file)); } catch { return {}; }
    let base = {};
    const ext = json && json.extends;
    if (depth < 8 && typeof ext === "string" && (ext.startsWith("./") || ext.startsWith("../"))) {
      let target = host.join(host.dirname(file), ext);
      if (!target.endsWith(".json")) target += ".json";
      if (host.isFile(target)) base = load(target, depth + 1);
    }
    return { ...base, ...((json && json.compilerOptions) || {}) };
  };
  let d = dir;
  for (;;) {
    const tc = host.join(d, "tsconfig.json");
    if (host.isFile(tc)) return load(tc, 0);
    const parent = host.dirname(d);
    if (parent === d) return null;
    d = parent;
  }
}

/**
 * Return the transpiled JS if `filename` is a TS/JSX module that needs it, else
 * null (so the loader leaves plain JS/JSON untouched). Mirrors the shape of
 * maybePatchEsbuildInProcess / transpileEsm used elsewhere in the loader.
 *
 * Every `.ts` goes through the transform now. The old gate (`looksLikeTs`) let a
 * file through raw when it saw no TypeScript, and missed TypeScript it did not
 * know to look for (#74 was a file whose only TypeScript was a postfix `!`). A
 * parser has nothing to gain from guessing first.
 */
export function maybeTranspileTypeScript(source, filename, opts) {
  if (typeof source !== "string") return null;
  if (!/\.(ts|mts|cts|tsx|jsx)$/i.test(filename || "")) return null;
  try {
    return transpileTypeScript(source, filename, opts);
  } catch {
    // Never make things worse: on a transform bug, fall back to the raw source
    // (a genuine syntax error then surfaces at compile time, as it would anyway).
    return null;
  }
}
