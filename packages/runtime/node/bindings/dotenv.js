// node --env-file / util.parseEnv's parser: a JS port of Node's Dotenv::ParseContent
// (src/node_dotenv.cc at v26.14.0, the version this tree vendors under node/lib/).
//
// WHY THIS FILE EXISTS. lib/util.js does `return binding.parseEnv(content)`, and the
// binding table had no `parseEnv`, so `util.parseEnv` was a function that threw
// "binding.parseEnv is not a function" the moment it was called. Nitro v3's c12 does
// `let _parseEnv = nodeUtil.parseEnv`, falls back to the `dotenv` package only when that
// value is FALSY, and therefore handed the throw to the dev server: a Vite 8 + nitro/vite
// project with a `.env` never printed its URL. In a bundled IDE the message names the
// minified binding (`oe.parseEnv is not a function`), not this file, which is what made
// the report point at the consumer.
//
// NOT A "DOTENV FORMAT" IMPLEMENTATION. dotenv has no specification, only implementations
// that disagree, and every consumer of ours compares us to NODE. So this follows the C++
// line by line, including the parts that read like bugs:
//   - ${VAR} is NOT expanded (Node does not expand; the literal text lands in the value);
//   - a backslash escape exists only for \\n, and only inside double quotes (\" is not
//     an escape: the value ends at the first `);
//   - a line with no `=` is DROPPED silently, not an error;
//   - keys are never validated (A-B and "A B" are keys);
//   - a BOM is not stripped, so it becomes part of the first key;
//   - the returned object is built from a std::map upstream, so its enumeration order is
//     the byte-sorted key order rather than the file's.
//
// The result is a NULL-PROTOTYPE object, as Node's is, so `__proto__=x` is an ordinary
// own key (`{ __proto__: "x" }`) and cannot pollute anything.

/**
 * Parse the content of a `.env` file, the way `util.parseEnv` and `node --env-file` do.
 * @param {string} content
 * @returns {Record<string, string>}
 */
export function parseEnv(content) {
  // CRLF: Node removes every \r before it looks at anything, so a \r inside a quoted
  // value disappears too. trim_spaces' set is space/tab/newline only, hence the
  // dedicated helpers instead of String.prototype.trim.
  let src = content.replace(/\r/g, "");
  src = trimSpaces(src);

  const store = new Map();
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    // Blank line, or a comment: only a `#` at the START of the trimmed line is a
    // comment. `A=#b` is a value (and parses to "").
    if (ch === "\n" || ch === "#") {
      i = endOfLine(src, i) + 1;
      continue;
    }

    // Find the first `=` or newline, whichever comes first.
    let eq = i;
    while (eq < src.length && src[eq] !== "=" && src[eq] !== "\n") eq++;

    if (eq >= src.length || src[eq] === "\n") {
      // No `=` on this line: the line is DROPPED (Node does not report it), and the
      // scan resumes after the newline. A bare `KEY` at EOF ends the loop.
      if (eq >= src.length) break;
      i = skipSpaces(src, eq + 1);
      continue;
    }

    const rawKey = trimSpaces(src.slice(i, eq));
    i = eq + 1;

    // `KEY=` — an empty value, either at EOF or immediately before a newline.
    if (i >= src.length || src[i] === "\n") {
      store.set(rawKey, "");
      continue;
    }

    // Node trims the value region BEFORE it validates the key, and a region that trims
    // to nothing counts as `KEY=`. Order matters: `=   ` is an empty key (skipped),
    // while `KEY=   ` is `""`.
    i = skipSpaces(src, i);
    if (rawKey === "") continue;
    let key = rawKey;
    if (key.startsWith("export ")) key = trimSpaces(key.slice(7));
    if (i >= src.length) {
      store.set(key, "");
      break;
    }

    const quote = src[i];

    // Double quotes are the only quoted form with an escape, and it is \n only. The
    // closing quote is searched for anywhere in the rest of the FILE, so a double-quoted
    // value may span lines.
    if (quote === '"') {
      const close = src.indexOf('"', i + 1);
      if (close !== -1) {
        store.set(key, src.slice(i + 1, close).replace(/\\n/g, "\n"));
        i = endOfLine(src, close + 1) + 1;
        continue;
      }
      // No closing quote: fall through to the generic branch, which takes the line.
    }

    if (quote === "'" || quote === '"' || quote === "`") {
      const close = src.indexOf(quote, i + 1);
      if (close === -1) {
        // Unterminated: the value is the rest of the LINE, opening quote included
        // (`A="oops` is `"oops`), and the next line still parses.
        const end = endOfLine(src, i);
        store.set(key, src.slice(i, end));
        // Node takes this through its unquoted path, which trims what follows (see below).
        i = skipSpaces(src, end);
        continue;
      }
      store.set(key, src.slice(i + 1, close));
      i = endOfLine(src, close + 1) + 1;
      continue;
    }

    // Unquoted: to the end of the line, cut at the FIRST `#` (no space required), then
    // trimmed. `A=a#b` is `a`; `A=#b` is `""`.
    {
      const end = endOfLine(src, i);
      let value = src.slice(i, end);
      const hash = value.indexOf("#");
      if (hash !== -1) value = value.slice(0, hash);
      store.set(key, trimSpaces(value));
      // Node trims the remaining content after an unquoted value (the quoted branches do
      // not), so leading whitespace on the next line is skipped and an indented `#` line
      // is a comment. After a quoted value the same line is a key named `#...`.
      i = skipSpaces(src, end);
    }
  }

  // Upstream this object comes out of a std::map<std::string>, so it is enumerated in
  // UTF-8 BYTE order, not in file order. That is code point order, which is not what
  // Array#sort gives: it compares UTF-16 code units, and puts an astral character
  // (a surrogate pair, 0xD800+) before U+E000-U+FFFF where UTF-8 puts it after.
  const out = Object.create(null);
  for (const k of [...store.keys()].sort(compareCodePoints)) {
    out[k] = store.get(k);
  }
  return out;
}

function compareCodePoints(a, b) {
  const x = [...a];
  const y = [...b];
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) {
    const d = x[i].codePointAt(0) - y[i].codePointAt(0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** Node's trim_spaces: space, tab and newline — never \r (removed up front). */
function trimSpaces(s) {
  let a = 0;
  let b = s.length;
  while (a < b && isSpace(s[a])) a++;
  while (b > a && isSpace(s[b - 1])) b--;
  return a === 0 && b === s.length ? s : s.slice(a, b);
}

function skipSpaces(s, i) {
  while (i < s.length && isSpace(s[i])) i++;
  return i;
}

function isSpace(c) {
  return c === " " || c === "\t" || c === "\n";
}

/** Index of the newline ending the line at `i`, or s.length. */
function endOfLine(s, i) {
  const nl = s.indexOf("\n", i);
  return nl === -1 ? s.length : nl;
}
