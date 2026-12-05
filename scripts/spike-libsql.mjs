// Spike (NETWORK): `@libsql/client` with a local file: database, and drizzle on it,
// in-VM. libsql's native addon has no wasm32 build, so packages/runtime/libsql-patch.js
// gives libsql node:sqlite's SQLite instead; without it the first import failed with
// "Neon: unsupported Linux architecture: wasm32". This is the stack NuxtHub's default
// SQLite database (`hub: { db: 'sqlite' }`) runs on in `nuxt dev`.
// Gates: install ok, then one process that writes and reads through @libsql/client,
// drizzle-orm/libsql and libsql's promise API, and a second that reads the file back.
//   run (Node 22+):  node scripts/spike-libsql.mjs   (needs vendored npm — see spike-harness)
import fs from "node:fs";
import { bootSpikeKernel, writeProject, npmInstall, defaultEnv } from "./lib/spike-harness.mjs";

const DIR = "/libsql";
const h = await bootSpikeKernel();
const ENGINE = "/usr/lib/vivari/sqlite3.wasm";
h.kernel.mkdirp("/usr/lib/vivari");
await h.kernel.fs.writeLarge(ENGINE, new Uint8Array(fs.readFileSync(new URL("../packages/runtime/vendor/sqlite/sqlite3.wasm", import.meta.url))));
const env = { ...defaultEnv(DIR), VV_SQLITE_WASM_PATH: ENGINE };

writeProject(h.kernel, DIR, {
  "package.json": JSON.stringify({
    name: "libsql-demo",
    private: true,
    type: "module",
    dependencies: { "@libsql/client": "^0.18.0", "drizzle-orm": "^0.45.0" },
  }, null, 2),
  "write.mjs": `import { createClient } from '@libsql/client'
import { drizzle } from 'drizzle-orm/libsql'
import { sqliteTable, integer, text } from 'drizzle-orm/sqlite-core'
import { eq } from 'drizzle-orm'
import { createRequire } from 'node:module'

const out = {}
const client = createClient({ url: 'file:/libsql/todos.db' })
await client.execute('create table todos (id integer primary key autoincrement, title text not null unique, completed integer not null default 0, data blob)')
const ins = await client.execute({ sql: 'insert into todos (title, data) values (?, ?)', args: ['a', new Uint8Array([1, 2, 3]).buffer] })
out.inserted = [ins.rowsAffected, String(ins.lastInsertRowid)]
const named = await client.execute({ sql: 'insert into todos (title) values (:t) returning id, title', args: { t: 'b' } })
out.returning = [named.columns, named.rows[0].id, named.rows[0].title]
const sel = await client.execute('select title, data from todos order by id')
out.selected = [sel.rows.length, sel.rows[0][0], [...new Uint8Array(sel.rows[0].data)]]
try { await client.execute({ sql: 'insert into todos (title) values (?)', args: ['a'] }) } catch (e) { out.unique = [e.code, e.extendedCode] }
try { await client.execute('select 1 from nope') } catch (e) { out.missing = [e.code, /no such table/.test(e.message)] }
const tx = await client.transaction('write')
await tx.execute("insert into todos (title) values ('rolled back')")
await tx.rollback()
await client.batch(["insert into todos (title) values ('c')", "update todos set completed = 1 where title = 'c'"], 'write')
out.count = (await client.execute('select count(*) as n from todos')).rows[0].n

const todos = sqliteTable('todos', { id: integer().primaryKey({ autoIncrement: true }), title: text().notNull(), completed: integer({ mode: 'boolean' }).notNull().default(false) })
const db = drizzle({ connection: { url: 'file:/libsql/todos.db' } })
const [row] = await db.insert(todos).values({ title: 'd' }).returning()
await db.update(todos).set({ completed: true }).where(eq(todos.id, row.id))
out.drizzle = (await db.select().from(todos).where(eq(todos.completed, true))).map((t) => t.title)

const Database = createRequire(import.meta.url)('libsql/promise')
const pdb = new Database(':memory:')
const stmt = await pdb.prepare('select ? + 1 as n')
out.promise = (await stmt.get(41)).n
try { new (createRequire(import.meta.url)('libsql'))('/libsql/r.db', { syncUrl: 'libsql://example.turso.io' }) } catch (e) { out.replica = /needs libSQL's native engine/.test(e.message) }
console.log('WRITE:' + JSON.stringify(out))
`,
  "read.mjs": `import { createClient } from '@libsql/client'
const rows = (await createClient({ url: 'file:/libsql/todos.db' }).execute('select title from todos order by id')).rows
console.log('READ:' + JSON.stringify(rows.map((r) => r.title)))
`,
});

const inst = await npmInstall(h, { dir: DIR, env });
if (inst.code !== 0) process.exit(1);

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`  ${ok ? "✓" : "✗"} ${label}  ->  ${JSON.stringify(got)}`);
  if (!ok) {
    failed++;
    console.log(`      expected ${JSON.stringify(want)}`);
  }
}
async function run(script, tag) {
  const r = await h.kernel.start("node", [script], { cwd: DIR, env, capture: true });
  const text = (r.stdout || "") + (r.stderr || "");
  const m = text.match(new RegExp(tag + ":(.*)"));
  if (r.code !== 0 || !m) console.log(`  ${script} exit=${r.code}\n${text.slice(-2500)}`);
  return m ? JSON.parse(m[1]) : {};
}

console.log("\n== node write.mjs ==");
const w = await run("write.mjs", "WRITE");
check("insert", w.inserted, [1, "1"]);
check("insert … returning, named args", w.returning, [["id", "title"], 2, "b"]);
check("select, BLOB back as bytes", w.selected, [2, "a", [1, 2, 3]]);
check("UNIQUE violation", w.unique, ["SQLITE_CONSTRAINT", "SQLITE_CONSTRAINT_UNIQUE"]);
check("missing table", w.missing, ["SQLITE_ERROR", true]);
check("rollback and batch", w.count, 3);
check("drizzle-orm/libsql", w.drizzle, ["c", "d"]);
check("libsql/promise", w.promise, 42);
check("embedded replica refused", w.replica, true);

console.log("\n== node read.mjs (a second process, the same file) ==");
check("rows persisted", (await run("read.mjs", "READ")), ["a", "b", "c", "d"]);

console.log("\nRESULT: " + (failed === 0 ? "PASS — @libsql/client runs on node:sqlite's SQLite" : `FAIL — ${failed} check(s)`));
process.exit(failed === 0 ? 0 : 1);
