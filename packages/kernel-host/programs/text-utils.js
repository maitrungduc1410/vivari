// grep, head, tail, wc, touch, cp, mv: the file and text tools a shell script or
// an agent reaches for first, which /bin did not have (GitHub #78). Each is an
// ordinary CommonJS program, installed as /bin/<name>.js like the rest of
// COREUTILS.
//
// The sources are String.raw so a regex or an escape in them reaches the program
// as written (a backslash in a plain template literal belongs to the outer
// literal first; see AGENTS.md). None of them may contain a backtick or "${".
//
// They implement the common flags of the GNU tools, not all of them. An option a
// program does not know is refused with exit 2 and its name, never ignored: a
// silently dropped `grep -P` or `tail -f` would print a plausible wrong answer.

// Shared by every program: read stdin to the end as a Buffer.
const READ_STDIN = String.raw`
function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
function bad(prog, msg) { process.stderr.write(prog + ': ' + msg + '\n'); process.exit(2); }
`;

const HEAD = String.raw`
const fs = require('fs');
const path = require('path');
${READ_STDIN}
const argv = process.argv.slice(2);
let lines = 10, bytes = null;
const files = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') { files.push(...argv.slice(i + 1)); break; }
  if (a === '-n' || a === '-c') {
    const v = argv[++i];
    if (v == null || !/^\d+$/.test(v)) bad('head', 'invalid number: ' + v);
    if (a === '-n') lines = +v; else bytes = +v;
  } else if (/^-n\d+$/.test(a)) lines = +a.slice(2);
  else if (/^-c\d+$/.test(a)) bytes = +a.slice(2);
  else if (/^--lines=\d+$/.test(a)) lines = +a.split('=')[1];
  else if (/^--bytes=\d+$/.test(a)) bytes = +a.split('=')[1];
  else if (/^-\d+$/.test(a)) lines = +a.slice(1);
  else if (a.startsWith('-') && a !== '-') bad('head', 'unknown option ' + a);
  else files.push(a);
}
function take(buf) {
  if (bytes != null) return buf.subarray(0, bytes);
  let n = 0, i = 0;
  for (; i < buf.length && n < lines; i++) if (buf[i] === 10) n++;
  return buf.subarray(0, n < lines ? buf.length : i);
}
async function main() {
  const list = files.length ? files : ['-'];
  let rc = 0;
  for (let k = 0; k < list.length; k++) {
    const f = list[k];
    let buf;
    try { buf = f === '-' ? await readStdin() : fs.readFileSync(path.resolve(process.cwd(), f)); }
    catch (e) { process.stderr.write('head: ' + f + ': ' + (e.code || e.message) + '\n'); rc = 1; continue; }
    if (list.length > 1) process.stdout.write((k ? '\n' : '') + '==> ' + (f === '-' ? 'standard input' : f) + ' <==\n');
    process.stdout.write(take(buf));
  }
  process.exit(rc);
}
main();
`;

const TAIL = String.raw`
const fs = require('fs');
const path = require('path');
${READ_STDIN}
const argv = process.argv.slice(2);
let count = 10, fromStart = false, unit = 'lines';
const files = [];
function setCount(v, u) {
  if (v == null || !/^\+?\d+$/.test(v)) bad('tail', 'invalid number: ' + v);
  fromStart = v.startsWith('+'); count = +v.replace('+', ''); unit = u;
}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') { files.push(...argv.slice(i + 1)); break; }
  if (a === '-f' || a === '-F' || a === '--follow' || a.startsWith('--follow=')) {
    bad('tail', a + ' is not supported here: following a file needs an inotify watch this tail does not hold. Use fs.watch from a script instead.');
  }
  if (a === '-n' || a === '-c') setCount(argv[++i], a === '-n' ? 'lines' : 'bytes');
  else if (/^-n\+?\d+$/.test(a)) setCount(a.slice(2), 'lines');
  else if (/^-c\+?\d+$/.test(a)) setCount(a.slice(2), 'bytes');
  else if (/^--lines=\+?\d+$/.test(a)) setCount(a.split('=')[1], 'lines');
  else if (/^--bytes=\+?\d+$/.test(a)) setCount(a.split('=')[1], 'bytes');
  else if (/^-\d+$/.test(a)) setCount(a.slice(1), 'lines');
  else if (a.startsWith('-') && a !== '-') bad('tail', 'unknown option ' + a);
  else files.push(a);
}
function take(buf) {
  if (unit === 'bytes') return fromStart ? buf.subarray(Math.max(0, count - 1)) : buf.subarray(Math.max(0, buf.length - count));
  if (fromStart) {
    let n = 1, i = 0;
    for (; i < buf.length && n < count; i++) if (buf[i] === 10) n++;
    return buf.subarray(i);
  }
  if (count === 0) return buf.subarray(buf.length);
  // Walk back from the end; a final newline does not start an empty last line.
  let end = buf.length, n = 0, i = end - 1;
  if (i >= 0 && buf[i] === 10) i--;
  for (; i >= 0; i--) if (buf[i] === 10 && ++n === count) break;
  return buf.subarray(i + 1);
}
async function main() {
  const list = files.length ? files : ['-'];
  let rc = 0;
  for (let k = 0; k < list.length; k++) {
    const f = list[k];
    let buf;
    try { buf = f === '-' ? await readStdin() : fs.readFileSync(path.resolve(process.cwd(), f)); }
    catch (e) { process.stderr.write('tail: ' + f + ': ' + (e.code || e.message) + '\n'); rc = 1; continue; }
    if (list.length > 1) process.stdout.write((k ? '\n' : '') + '==> ' + (f === '-' ? 'standard input' : f) + ' <==\n');
    process.stdout.write(take(buf));
  }
  process.exit(rc);
}
main();
`;

const WC = String.raw`
const fs = require('fs');
const path = require('path');
${READ_STDIN}
const argv = process.argv.slice(2);
const want = { l: false, w: false, m: false, c: false };
const files = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') { files.push(...argv.slice(i + 1)); break; }
  const long = { '--lines': 'l', '--words': 'w', '--chars': 'm', '--bytes': 'c' }[a];
  if (long) { want[long] = true; continue; }
  if (/^-[lwmc]+$/.test(a)) { for (const ch of a.slice(1)) want[ch] = true; continue; }
  if (a.startsWith('-') && a !== '-') bad('wc', 'unknown option ' + a);
  files.push(a);
}
if (!want.l && !want.w && !want.m && !want.c) { want.l = want.w = want.c = true; }
const order = ['l', 'w', 'm', 'c'].filter((k) => want[k]);
function count(buf) {
  let l = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) l++;
  const text = buf.toString('utf8');
  const w = (text.match(/\S+/g) || []).length;
  return { l, w, m: Array.from(text).length, c: buf.length };
}
async function main() {
  const list = files.length ? files : ['-'];
  const rows = [];
  const total = { l: 0, w: 0, m: 0, c: 0 };
  let rc = 0;
  for (const f of list) {
    let buf;
    try { buf = f === '-' ? await readStdin() : fs.readFileSync(path.resolve(process.cwd(), f)); }
    catch (e) { process.stderr.write('wc: ' + f + ': ' + (e.code === 'EISDIR' ? 'Is a directory' : (e.code || e.message)) + '\n'); rc = 1; continue; }
    const r = count(buf);
    for (const k of order) total[k] += r[k];
    rows.push([r, files.length ? f : '']);
  }
  if (list.length > 1) rows.push([total, 'total']);
  // GNU pads every column to one width unless a single number is printed alone.
  const alone = order.length === 1 && rows.length === 1;
  const width = alone ? 0 : Math.max(1, ...rows.map(([r]) => Math.max(...order.map((k) => String(r[k]).length))), list.includes('-') ? 7 : 0);
  for (const [r, name] of rows) {
    const cols = order.map((k) => String(r[k]).padStart(width));
    process.stdout.write(cols.join(' ') + (name ? ' ' + name : '') + '\n');
  }
  process.exit(rc);
}
main();
`;

const TOUCH = String.raw`
const fs = require('fs');
const path = require('path');
${READ_STDIN}
const argv = process.argv.slice(2);
let create = true;
const files = [];
for (const a of argv) {
  if (a === '-c' || a === '--no-create') create = false;
  else if (a.startsWith('-') && a !== '-') bad('touch', 'unknown option ' + a);
  else files.push(a);
}
if (!files.length) bad('touch', 'missing file operand');
let rc = 0;
const now = new Date();
for (const f of files) {
  const p = path.resolve(process.cwd(), f);
  try {
    if (fs.existsSync(p)) fs.utimesSync(p, now, now);
    else if (create) fs.closeSync(fs.openSync(p, 'a'));
  } catch (e) {
    process.stderr.write('touch: ' + f + ': ' + (e.code || e.message) + '\n');
    rc = 1;
  }
}
process.exit(rc);
`;

const CP = String.raw`
const fs = require('fs');
const path = require('path');
${READ_STDIN}
const argv = process.argv.slice(2);
let recursive = false, noClobber = false;
const ops = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') { ops.push(...argv.slice(i + 1)); break; }
  if (a === '--recursive') { recursive = true; continue; }
  if (a === '--no-clobber') { noClobber = true; continue; }
  if (a === '--force') continue;
  if (/^-[rRfnpa]+$/.test(a)) {
    for (const ch of a.slice(1)) {
      if (ch === 'r' || ch === 'R' || ch === 'a') recursive = true;
      else if (ch === 'n') noClobber = true;
    }
    continue;
  }
  if (a.startsWith('-')) bad('cp', 'unknown option ' + a);
  ops.push(a);
}
if (ops.length < 2) bad('cp', ops.length ? "missing destination file operand after '" + ops[0] + "'" : 'missing file operand');
const dest = path.resolve(process.cwd(), ops[ops.length - 1]);
const srcs = ops.slice(0, -1);
let destIsDir = false;
try { destIsDir = fs.statSync(dest).isDirectory(); } catch {}
if (srcs.length > 1 && !destIsDir) bad('cp', "target '" + ops[ops.length - 1] + "' is not a directory");
let rc = 0;
for (const s of srcs) {
  const src = path.resolve(process.cwd(), s);
  try {
    const st = fs.statSync(src);
    if (st.isDirectory() && !recursive) { process.stderr.write("cp: -r not specified; omitting directory '" + s + "'\n"); rc = 1; continue; }
    const target = destIsDir ? path.join(dest, path.basename(src)) : dest;
    if (noClobber && fs.existsSync(target)) continue;
    fs.cpSync(src, target, { recursive: st.isDirectory(), force: true });
  } catch (e) {
    process.stderr.write('cp: ' + s + ': ' + (e.code || e.message) + '\n');
    rc = 1;
  }
}
process.exit(rc);
`;

const MV = String.raw`
const fs = require('fs');
const path = require('path');
${READ_STDIN}
const argv = process.argv.slice(2);
let noClobber = false;
const ops = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') { ops.push(...argv.slice(i + 1)); break; }
  if (a === '--no-clobber') { noClobber = true; continue; }
  if (a === '--force') continue;
  if (/^-[fn]+$/.test(a)) { if (a.includes('n')) noClobber = true; continue; }
  if (a.startsWith('-')) bad('mv', 'unknown option ' + a);
  ops.push(a);
}
if (ops.length < 2) bad('mv', ops.length ? "missing destination file operand after '" + ops[0] + "'" : 'missing file operand');
const dest = path.resolve(process.cwd(), ops[ops.length - 1]);
const srcs = ops.slice(0, -1);
let destIsDir = false;
try { destIsDir = fs.statSync(dest).isDirectory(); } catch {}
if (srcs.length > 1 && !destIsDir) bad('mv', "target '" + ops[ops.length - 1] + "' is not a directory");
let rc = 0;
for (const s of srcs) {
  const src = path.resolve(process.cwd(), s);
  const target = destIsDir ? path.join(dest, path.basename(src)) : dest;
  try {
    if (noClobber && fs.existsSync(target)) continue;
    fs.renameSync(src, target);
  } catch (e) {
    process.stderr.write('mv: ' + s + ': ' + (e.code || e.message) + '\n');
    rc = 1;
  }
}
process.exit(rc);
`;

// grep: basic (default), extended (-E) and fixed (-F) patterns over files, stdin
// or a tree (-r). A basic pattern is translated to a JavaScript one: in BRE the
// grouping and repetition operators are the ESCAPED forms, so \( \) \{ \} \| \+ \?
// become operators and the bare ones become literals. Exit status is grep's: 0 if
// anything matched, 1 if nothing did, 2 on an error.
const GREP = String.raw`
const fs = require('fs');
const path = require('path');
${READ_STDIN}
const argv = process.argv.slice(2);
const o = { i: false, v: false, n: false, c: false, l: false, L: false, r: false, w: false, x: false, q: false, s: false, o: false, h: false, H: false, mode: 'G' };
const patterns = [];
const files = [];
let patternGiven = false;
const SHORT = 'ivnclLrRwxqsohHEFG';
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--') { files.push(...argv.slice(i + 1)); break; }
  if (a === '-e' || a === '--regexp') { patterns.push(argv[++i] ?? bad('grep', 'option requires an argument -- e')); patternGiven = true; continue; }
  if (a.startsWith('--regexp=')) { patterns.push(a.slice(9)); patternGiven = true; continue; }
  if (a.startsWith('-e') && a.length > 2 && !a.startsWith('--')) { patterns.push(a.slice(2)); patternGiven = true; continue; }
  const long = {
    '--ignore-case': 'i', '--invert-match': 'v', '--line-number': 'n', '--count': 'c',
    '--files-with-matches': 'l', '--files-without-match': 'L', '--recursive': 'r',
    '--word-regexp': 'w', '--line-regexp': 'x', '--quiet': 'q', '--silent': 'q',
    '--no-messages': 's', '--only-matching': 'o', '--no-filename': 'h', '--with-filename': 'H',
    '--extended-regexp': 'E', '--fixed-strings': 'F', '--basic-regexp': 'G',
  }[a];
  const flags = long ? long : (/^-[A-Za-z]+$/.test(a) ? a.slice(1) : null);
  if (flags != null) {
    for (const ch of flags) {
      if (!SHORT.includes(ch)) bad('grep', 'unknown option -' + ch + (ch === 'P' ? ' (Perl regexps are not available; -E covers most of them)' : ''));
      if (ch === 'E' || ch === 'F' || ch === 'G') o.mode = ch;
      else if (ch === 'R') o.r = true;
      else o[ch] = true;
    }
    continue;
  }
  if (a.startsWith('-') && a !== '-') bad('grep', 'unknown option ' + a);
  if (!patternGiven) { patterns.push(a); patternGiven = true; } else files.push(a);
}
if (!patternGiven) { process.stderr.write('Usage: grep [OPTION]... PATTERNS [FILE]...\n'); process.exit(2); }

const CLASSES = { alpha: 'A-Za-z', digit: '0-9', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z', space: '\\s', blank: ' \\t', punct: '!-\\/:-@\\[-\\x60{-~', xdigit: '0-9A-Fa-f' };
function posixClasses(s) { return s.replace(/\[:([a-z]+):\]/g, (m, n) => CLASSES[n] || m); }
function fromBasic(p) {
  let out = '', inBracket = false;
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (inBracket) { out += ch; if (ch === ']' && p[i - 1] !== '[' && !(p[i - 1] === '^' && p[i - 2] === '[')) inBracket = false; continue; }
    if (ch === '[') { inBracket = true; out += ch; continue; }
    if (ch === '\\' && i + 1 < p.length) {
      const nx = p[++i];
      out += '(){}|+?'.includes(nx) ? nx : '\\' + nx;
      continue;
    }
    out += '(){}|+?'.includes(ch) ? '\\' + ch : ch;
  }
  return out;
}
function compile(p) {
  let src = o.mode === 'F' ? p.replace(/[.*+?^$()[\]{}|\\/]/g, '\\$&') : posixClasses(o.mode === 'E' ? p : fromBasic(p));
  if (o.w) src = '(?<![A-Za-z0-9_])(?:' + src + ')(?![A-Za-z0-9_])';
  if (o.x) src = '^(?:' + src + ')$';
  return src;
}
let re;
try {
  const all = patterns.flatMap((p) => p.split('\n'));
  re = new RegExp(all.map(compile).join('|'), 'g' + (o.i ? 'i' : ''));
} catch (e) { bad('grep', 'invalid pattern: ' + e.message); }

function walk(p, out) {
  let st;
  try { st = fs.statSync(p); } catch (e) { if (!o.s) process.stderr.write('grep: ' + p + ': ' + (e.code === 'ENOENT' ? 'No such file or directory' : (e.code || e.message)) + '\n'); rc = 2; return; }
  if (!st.isDirectory()) { out.push(p); return; }
  for (const name of fs.readdirSync(p).sort()) {
    if (name === 'node_modules' || name === '.git') continue;
    walk(p === '.' ? name : path.join(p, name), out);
  }
}
let rc = 1;
let anyMatch = false;
async function main() {
  let inputs = files.length ? files : (o.r ? ['.'] : ['-']);
  if (o.r) { const out = []; for (const f of inputs) f === '-' ? out.push(f) : walk(f, out); inputs = out; }
  const showName = o.h ? false : (o.H || o.r || inputs.length > 1);
  for (const f of inputs) {
    let buf;
    try {
      if (f === '-') buf = await readStdin();
      else {
        const p = path.resolve(process.cwd(), f);
        if (fs.statSync(p).isDirectory()) { if (!o.s) process.stderr.write('grep: ' + f + ': Is a directory\n'); rc = 2; continue; }
        buf = fs.readFileSync(p);
      }
    } catch (e) {
      if (!o.s) process.stderr.write('grep: ' + f + ': ' + (e.code === 'ENOENT' ? 'No such file or directory' : (e.code || e.message)) + '\n');
      rc = 2; continue;
    }
    const label = f === '-' ? '(standard input)' : f;
    const binary = buf.includes(0);
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    let count = 0;
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      re.lastIndex = 0;
      const hit = re.test(lines[i]);
      if (hit === o.v) continue;
      count++;
      if (o.q || o.l || o.L || o.c || binary) continue;
      const prefix = (showName ? label + ':' : '') + (o.n ? (i + 1) + ':' : '');
      if (o.o && !o.v) {
        re.lastIndex = 0;
        for (const m of lines[i].matchAll(re)) if (m[0]) out.push(prefix + m[0]);
      } else out.push(prefix + lines[i]);
    }
    if (count) anyMatch = true;
    if (o.q) { if (anyMatch) process.exit(0); continue; }
    if (o.l) { if (count) process.stdout.write(label + '\n'); continue; }
    if (o.L) { if (!count) process.stdout.write(label + '\n'); continue; }
    if (o.c) { process.stdout.write((showName ? label + ':' : '') + count + '\n'); continue; }
    if (binary) { if (count) process.stdout.write('Binary file ' + label + ' matches\n'); continue; }
    if (out.length) process.stdout.write(out.join('\n') + '\n');
  }
  // An error outranks a match only under -q, where grep has already exited 0.
  process.exit(rc === 2 ? 2 : anyMatch ? 0 : 1);
}
main();
`;

export const TEXT_UTILS = { grep: GREP, head: HEAD, tail: TAIL, wc: WC, touch: TOUCH, cp: CP, mv: MV };
