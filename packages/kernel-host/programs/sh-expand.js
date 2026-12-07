// The word half of the VM's `sh`: the lexer, and the expansions a word goes through
// when its command runs (parameter expansion, command substitution, field splitting,
// pathname expansion, quote removal). Interpolated into `sh` in coreutils.js.
//
// Why the lexer moved here too: expansion needs to know what was quoted, and the old
// lexer stripped quotes as it read them, so by the time a word reached a command
// there was no telling "$X" from $X or '*' from *. Words now stay RAW (quotes and
// all) until their command is about to run, which is also when POSIX expands them:
// `X=1; echo $X` must see the X the previous command set.
//
// Which features, and in what order, came from measuring real scripts (roadmap.md,
// "How often real scripts hit those gaps"): globbing, $(...), then $VAR covered
// 99.4% of 14,001 published package.json scripts. Not here yet: $((...)) (kept
// literal, as before), ~, compound commands, here-documents.
//
// String.raw, like programs/text-utils.js, so a regex or an escape reaches the
// program as written. It may not contain a backtick or a dollar followed by an
// opening brace; BQ below stands in for the backtick.

export const SH_EXPAND = String.raw`
const BQ = String.fromCharCode(96);
const NAME_START = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_]/;

// Index of the quote that closes the one at i (or s.length when unterminated).
function skipQuoted(s, i) {
  const q = s[i];
  if (q === "'") { const j = s.indexOf("'", i + 1); return j < 0 ? s.length : j; }
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\') { j++; continue; }
    if (s[j] === q) return j;
    if (q === '"' && s[j] === '$' && (s[j + 1] === '(' || s[j + 1] === '{')) j = skipDollar(s, j);
    else if (q === '"' && s[j] === BQ) j = skipQuoted(s, j);
  }
  return s.length;
}

// s[i] is '$' followed by '(' or '{': index of the matching close.
function skipDollar(s, i) {
  const open = s[i + 1], close = open === '(' ? ')' : '}';
  let depth = 0;
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') { j++; continue; }
    if (c === "'" || c === '"' || c === BQ) { j = skipQuoted(s, j); continue; }
    if (c === open) depth++;
    else if (c === close && --depth === 0) return j;
  }
  return s.length;
}

// Quote-aware lexer. Emits word tokens with their quoting INTACT (expansion happens
// later, at run time) and operator tokens for sequencing (; && ||), pipes (|) and
// redirects ([n]< [n]> [n]>> [n]>& [n]<&, the fd an optional single digit written
// directly before the operator; the target is the next word). A '#' starts a
// comment only at the start of a word, so "a # b" and a#b are not comments.
function lex(s) {
  const toks = [];
  let cur = '', has = false;
  const flush = () => { if (has) { toks.push({ t: 'word', v: cur }); cur = ''; has = false; } };
  const op = (v) => toks.push({ t: 'op', v: v });
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'" || c === '"' || c === BQ) { const j = skipQuoted(s, i); cur += s.slice(i, j + 1); has = true; i = j; continue; }
    if (c === '\\') { cur += s.slice(i, i + 2); has = true; i++; continue; }
    if (c === '$' && (s[i + 1] === '(' || s[i + 1] === '{')) { const j = skipDollar(s, i); cur += s.slice(i, j + 1); has = true; i = j; continue; }
    if (c === '#' && !has) break;
    if (/\s/.test(c)) { flush(); continue; }
    if (c === '>' || c === '<') {
      // A single digit directly before the operator is its fd (2>f, 3<f); with a
      // space between, it is an ordinary argument (echo 2 >f).
      const fd = (has && /^[0-9]$/.test(cur)) ? cur : null;
      if (fd) { cur = ''; has = false; } else flush();
      let v = c;
      if (c === '>' && s[i + 1] === '>') { v = '>>'; i++; }
      else if (s[i + 1] === '&') { v += '&'; i++; }
      else if (c === '>' && s[i + 1] === '|') i++;
      op((fd || '') + v); continue;
    }
    if (c === '|') { flush(); if (s[i + 1] === '|') { op('||'); i += 1; } else op('|'); continue; }
    if (c === '&' && s[i + 1] === '&') { flush(); op('&&'); i += 1; continue; }
    if (c === ';') { flush(); op(';'); continue; }
    cur += c; has = true;
  }
  flush();
  return toks;
}

// Shell parameters. Variables live in process.env (every assignment here is
// exported, as it always was); these are the rest.
const shParams = { arg0: 'sh', positional: [], status: 0 };

function paramValue(name) {
  if (name === '?') return String(shParams.status);
  if (name === '#') return String(shParams.positional.length);
  if (name === '$') return String(process.pid);
  if (name === '0') return shParams.arg0;
  if (/^[1-9][0-9]*$/.test(name)) return shParams.positional[Number(name) - 1];
  if (name === '@' || name === '*') return shParams.positional.join(' ');
  if (name === '!' || name === '-') return '';
  return process.env[name];
}

// $(...) and backticks: run the text in a child sh and take its stdout, minus
// trailing newlines. The child gets our positional parameters, so $1 inside works.
function commandSubst(text) {
  const cp = require('child_process');
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = cp.spawn('sh', ['-c', text, shParams.arg0].concat(shParams.positional), {
        cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'inherit'], vvRelayStdin: false,
      });
    } catch (e) { resolve(''); return; }
    child.stdout.on('data', (d) => { out += String(d); });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(out.replace(/\n+$/, '')));
  });
}

// A backtick body: a backslash before $, a backtick or a backslash is removed.
function unBacktick(s) { return s.replace(/\\([$\\]|\x60)/g, '$1'); }

// The text of a word expanded and quote-removed, with no splitting or globbing:
// assignment values, redirect targets, and the word in a dollar-brace default.
async function expandString(raw) {
  const pieces = await expandPieces(raw);
  let s = '';
  for (const p of pieces) if (p.c !== undefined) s += p.c;
  return s;
}

// s[i] === '$'. Returns { end, value } (value undefined for an unset parameter, or
// a { literal } when the dollar is not an expansion), and for "$@" { all: true }.
async function dollar(s, i) {
  const n = s[i + 1];
  if (n === '(') {
    if (s[i + 2] === '(') { const end = skipDollar(s, i); return { end, literal: s.slice(i, end + 1) }; }
    const end = skipDollar(s, i);
    return { end, value: await commandSubst(s.slice(i + 2, end)) };
  }
  if (n === '{') {
    const end = skipDollar(s, i);
    return { end, value: await braceParam(s.slice(i + 2, end)) };
  }
  if (n !== undefined && NAME_START.test(n)) {
    let j = i + 1;
    while (j < s.length && NAME_CHAR.test(s[j])) j++;
    return { end: j - 1, value: paramValue(s.slice(i + 1, j)) };
  }
  if (n !== undefined && /[0-9?#$@*!-]/.test(n)) return { end: i + 1, value: paramValue(n), all: n === '@' };
  return { end: i, literal: '$' };
}

// The body of a dollar-brace expansion: NAME, #NAME, or NAME followed by one of
// :- - := = :+ + :? ? and a word.
async function braceParam(body) {
  if (body[0] === '#' && body.length > 1) { const v = paramValue(body.slice(1)); return String((v || '').length); }
  const m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[?#$@*!-])(:?[-=+?])?([\s\S]*)$/.exec(body);
  if (!m) throw new Error(body + ': bad substitution');
  const name = m[1], op = m[2], word = m[3];
  const v = paramValue(name);
  if (!op) return v;
  const colon = op[0] === ':';
  const unset = v === undefined || (colon && v === '');
  const kind = op[op.length - 1];
  if (kind === '-') return unset ? await expandString(word) : v;
  if (kind === '=') {
    if (!unset) return v;
    const w = await expandString(word);
    process.env[name] = w;
    return w;
  }
  if (kind === '+') return unset ? '' : await expandString(word);
  if (unset) throw new Error(name + ': ' + (word ? await expandString(word) : 'parameter null or not set'));
  return v;
}

// A word as a list of characters, each marked q (quoted: never split or globbed)
// and x (produced by an unquoted expansion: subject to field splitting), plus
// { brk } where "$@" separates fields and { keep } where a quote was seen, which is
// what keeps "" as an (empty) argument.
async function expandPieces(raw) {
  const out = [];
  const push = (str, q, x) => { for (const c of str) out.push({ c: c, q: q, x: x }); };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "'") {
      const j = skipQuoted(raw, i);
      out.push({ keep: true });
      push(raw.slice(i + 1, j), true, false);
      i = j;
    } else if (c === '"') {
      const j = skipQuoted(raw, i);
      out.push({ keep: true });
      for (let k = i + 1; k < j; k++) {
        const d = raw[k];
        if (d === '\\' && k + 1 < j && /[$"\\\n]/.test(raw[k + 1]) || d === '\\' && raw[k + 1] === BQ) {
          if (raw[k + 1] !== '\n') push(raw[k + 1], true, false);
          k++;
        } else if (d === '$') {
          const r = await dollar(raw, k);
          if (r.all) {
            shParams.positional.forEach((p, idx) => { if (idx) out.push({ brk: true }); out.push({ keep: true }); push(p, true, false); });
            if (!shParams.positional.length) out.push({ dropQuoted: true });
          } else push(r.literal !== undefined ? r.literal : (r.value || ''), true, false);
          k = r.end;
        } else if (d === BQ) {
          const e = skipQuoted(raw, k);
          push(await commandSubst(unBacktick(raw.slice(k + 1, e))), true, false);
          k = e;
        } else push(d, true, false);
      }
      i = j;
    } else if (c === '\\') {
      if (raw[i + 1] !== undefined && raw[i + 1] !== '\n') push(raw[i + 1], true, false);
      i++;
    } else if (c === '$') {
      const r = await dollar(raw, i);
      if (r.literal !== undefined) push(r.literal, false, false);
      else push(r.value || '', false, true);
      i = r.end;
    } else if (c === BQ) {
      const e = skipQuoted(raw, i);
      push(await commandSubst(unBacktick(raw.slice(i + 1, e))), false, true);
      i = e;
    } else push(c, false, false);
  }
  return out;
}

// Pathname expansion of one field. Returns the sorted matches, or null when the
// field has no unquoted wildcard or nothing matches (the word then stays as is).
function glob(chars) {
  if (!chars.some((p) => !p.q && (p.c === '*' || p.c === '?' || p.c === '['))) return null;
  const fs = require('fs');
  const path = require('path');
  const segs = [[]];
  for (const p of chars) { if (p.c === '/') segs.push([]); else segs[segs.length - 1].push(p); }
  const absolute = segs[0].length === 0 && chars[0].c === '/';
  const toRegex = (seg) => {
    let re = '';
    for (let k = 0; k < seg.length; k++) {
      const p = seg[k];
      if (!p.q && p.c === '*') re += '[^/]*';
      else if (!p.q && p.c === '?') re += '[^/]';
      else if (!p.q && p.c === '[') {
        let e = k + 1;
        if (seg[e] && (seg[e].c === '!' || seg[e].c === '^')) e++;
        if (seg[e] && seg[e].c === ']') e++;
        while (e < seg.length && seg[e].c !== ']') e++;
        if (e >= seg.length) { re += '\\['; continue; }
        let body = seg.slice(k + 1, e).map((x) => x.c).join('');
        if (body[0] === '!' || body[0] === '^') body = '^' + body.slice(1);
        re += '[' + body.replace(/\\/g, '\\\\') + ']';
        k = e;
      } else re += p.c.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
    }
    return new RegExp('^' + re + '$');
  };
  const literal = (seg) => seg.map((p) => p.c).join('');
  const wild = (seg) => seg.some((p) => !p.q && (p.c === '*' || p.c === '?' || p.c === '['));
  let found = [absolute ? '/' : ''];
  const start = absolute ? 1 : 0;
  for (let s = start; s < segs.length; s++) {
    const seg = segs[s];
    const last = s === segs.length - 1;
    const next = [];
    for (const base of found) {
      const dir = path.resolve(process.cwd(), base || '.');
      if (!wild(seg)) {
        const name = literal(seg);
        const p = base + name + (last ? '' : '/');
        if (last ? fs.existsSync(path.resolve(process.cwd(), base + name)) : true) next.push(p);
        continue;
      }
      let names;
      try { names = fs.readdirSync(dir); } catch (e) { continue; }
      const re = toRegex(seg);
      const dotOk = seg[0] && seg[0].c === '.';
      for (const name of names.slice().sort()) {
        if (name[0] === '.' && !dotOk) continue;
        if (!re.test(name)) continue;
        if (!last) {
          try { if (!fs.statSync(path.join(dir, name)).isDirectory()) continue; } catch (e) { continue; }
          next.push(base + name + '/');
        } else next.push(base + name);
      }
    }
    found = next;
    if (!found.length) return null;
  }
  return found.length ? found : null;
}

// A raw word to the fields it becomes: expansion, field splitting on IFS
// whitespace (only of unquoted expansion results), pathname expansion, quote removal.
async function expandWord(raw) {
  const pieces = await expandPieces(raw);
  const ifs = process.env.IFS === undefined ? ' \t\n' : process.env.IFS;
  const fields = [];
  let cur = [], keep = false;
  const end = () => { if (cur.length || keep) fields.push(cur); cur = []; keep = false; };
  let dropped = false;
  for (const p of pieces) {
    if (p.brk) { end(); keep = true; continue; }
    if (p.keep) { keep = true; continue; }
    if (p.dropQuoted) { dropped = true; continue; }
    if (p.x && !p.q && ifs.indexOf(p.c) >= 0) { if (cur.length || keep) end(); continue; }
    cur.push(p);
  }
  if (cur.length || (keep && !(dropped && !cur.length))) fields.push(cur);
  const out = [];
  for (const f of fields) {
    const g = glob(f);
    if (g) out.push.apply(out, g);
    else out.push(f.map((p) => p.c).join(''));
  }
  return out;
}

// A stage's raw words to { assign, argv, redirs }: leading NAME=value words are
// assignments (their values expanded but not split or globbed), the rest are
// expanded into argv, and redirect targets are expanded to one string.
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
async function expandStage(stage) {
  const assign = {};
  let i = 0;
  while (i < stage.argv.length && ASSIGN.test(stage.argv[i])) {
    const w = stage.argv[i];
    const eq = w.indexOf('=');
    assign[w.slice(0, eq)] = await expandString(w.slice(eq + 1));
    i++;
  }
  const argv = [];
  for (const w of stage.argv.slice(i)) argv.push.apply(argv, await expandWord(w));
  const redirs = [];
  for (const r of stage.redirs) redirs.push(r.file == null ? r : Object.assign({}, r, { file: await expandString(r.file) }));
  return { assign: assign, argv: argv, redirs: redirs };
}
`;
