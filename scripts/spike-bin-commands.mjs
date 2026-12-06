// Spike (OFFLINE): /bin's text and file tools, and an embedder's own commands
// (BootOptions.commands), GitHub #78.
//
// /bin is rebuilt on every boot and is not persisted, so a program an embedder
// wrote there was gone after a reload, and the tools a script or an agent reaches
// for first (grep, head, wc, ...) were not there at all. This checks the new
// coreutils against expected GNU output, that an unknown flag is refused rather
// than ignored, and Kernel#installCommands: install, the refusal to shadow a
// built-in, override (including a lazy program, whose loader must not later
// write the real tool over the embedder's), and validate-before-write.
//
// Not covered here (browser only): the init message in kernel-worker.ts that
// carries BootOptions.commands to installCommands.
//
//   run:  node scripts/spike-bin-commands.mjs

import { bootSpikeKernel } from "./lib/spike-harness.mjs";

let failed = 0;
const ok = (cond, msg, got) => {
  console.log((cond ? "  ✓ " : "  ✗ ") + msg + (got !== undefined && !cond ? `  (${JSON.stringify(got)})` : ""));
  if (!cond) failed++;
};

const h = await bootSpikeKernel();
const k = h.kernel;
k.mkdirp("/w/sub");
k.writeFile("/w/a.txt", "alpha one\nBeta two\ngamma three\nalphabet\n");
k.writeFile("/w/sub/b.txt", "nothing here\nalpha deep\n");
k.writeFile("/w/n.txt", Array.from({ length: 15 }, (_, i) => "line " + (i + 1)).join("\n") + "\n");

const sh = async (cmd) => {
  const r = await Promise.race([
    k.start("sh", ["-c", cmd], { cwd: "/w", env: { PATH: "/bin", HOME: "/w" }, capture: true }),
    new Promise((resolve) => setTimeout(() => resolve({ code: "timeout", stdout: "", stderr: "" }), 15000)),
  ]);
  return { code: r.code, out: r.stdout || "", err: r.stderr || "" };
};
const expect = async (cmd, out, code = 0) => {
  const r = await sh(cmd);
  ok(r.out === out && r.code === code, `${cmd}`, { out: r.out, err: r.err, code: r.code });
};

console.log("== grep ==");
await expect("grep alpha a.txt", "alpha one\nalphabet\n");
await expect("grep -i beta a.txt", "Beta two\n");
await expect("grep -n -w alpha a.txt", "1:alpha one\n");
await expect("grep -c a a.txt", "4\n");
await expect("grep -v a a.txt", "", 1);
await expect("grep -v alpha a.txt", "Beta two\ngamma three\n");
await expect("grep -o 'al[a-z]*' a.txt", "alpha\nalphabet\n");
await expect("grep -E 'one|two' a.txt", "alpha one\nBeta two\n");
await expect("grep 'one\\|two' a.txt", "alpha one\nBeta two\n");
await expect("grep -F 'a.t' a.txt", "", 1);
await expect("grep -x alphabet a.txt", "alphabet\n");
await expect("grep -r alpha .", "a.txt:alpha one\na.txt:alphabet\nsub/b.txt:alpha deep\n");
await expect("grep -rl alpha .", "a.txt\nsub/b.txt\n");
await expect("grep -h alpha a.txt sub/b.txt", "alpha one\nalphabet\nalpha deep\n");
await expect("cat a.txt | grep gamma", "gamma three\n");
await expect("grep -q gamma a.txt", "");
await expect("grep zzz a.txt", "", 1);
let r = await sh("grep x missing.txt");
ok(r.code === 2 && /missing\.txt/.test(r.err), "a missing file is exit 2, named", r);
r = await sh("grep -P x a.txt");
ok(r.code === 2 && /-P/.test(r.err), "an unknown option is refused, not ignored", r);

console.log("== head / tail ==");
await expect("head -n 2 n.txt", "line 1\nline 2\n");
await expect("head -3 n.txt", "line 1\nline 2\nline 3\n");
await expect("head -c 6 n.txt", "line 1");
await expect("tail -n 2 n.txt", "line 14\nline 15\n");
await expect("tail -n +14 n.txt", "line 14\nline 15\n");
await expect("cat n.txt | tail -1", "line 15\n");
await expect("head -n 1 a.txt sub/b.txt", "==> a.txt <==\nalpha one\n\n==> sub/b.txt <==\nnothing here\n");
r = await sh("tail -f n.txt");
ok(r.code === 2 && /not supported/.test(r.err), "tail -f is refused with a reason", r);

console.log("== wc ==");
await expect("wc -l n.txt", "15 n.txt\n");
await expect("wc -w a.txt", "7 a.txt\n");
await expect("wc a.txt", " 4  7 40 a.txt\n");
await expect("cat a.txt | wc -l", "4\n");
await expect("wc -l a.txt n.txt", " 4 a.txt\n15 n.txt\n19 total\n");

console.log("== touch / cp / mv ==");
await expect("touch t.txt && cat t.txt && echo ok", "ok\n");
await expect("cp a.txt c.txt && cat c.txt | head -1", "alpha one\n");
await expect("cp -r sub sub2 && cat sub2/b.txt | tail -1", "alpha deep\n");
r = await sh("cp sub nope");
ok(r.code === 1 && /-r not specified/.test(r.err), "cp of a directory without -r is refused", r);
await expect("mv c.txt sub/ && cat sub/c.txt | wc -l", "4\n");
ok(!k.isFile("/w/c.txt"), "mv removed the source");

console.log("== installCommands ==");
const installed = k.installCommands({
  hello: "console.log('hello ' + process.argv.slice(2).join(' '))",
  "my-tool": { source: "console.log('tool')" },
});
ok(JSON.stringify(installed) === '["hello","my-tool"]', "returns what it installed", installed);
await expect("hello world", "hello world\n");
await expect("/bin/hello x", "hello x\n");
await expect("my-tool | wc -l", "1\n");

let threw = null;
try {
  k.installCommands({ ok1: "1", grep: "console.log('mine')" });
} catch (e) {
  threw = e.message;
}
ok(/"grep" is already a built-in/.test(threw || ""), "shadowing a built-in is refused", threw);
ok(!k.isFile("/bin/ok1.js"), "and nothing from the refused set was written");
await expect("grep -c alpha a.txt", "2\n");

for (const bad of ["a/b", "x.js", "", " sp"]) {
  let e = null;
  try {
    k.installCommands({ [bad]: "1" });
  } catch (err) {
    e = err;
  }
  ok(e instanceof TypeError, `the name ${JSON.stringify(bad)} is refused`);
}

k.installCommands({ ls: { source: "console.log('my ls')", override: true } });
await expect("ls", "my ls\n");

// A lazy program: overriding it must drop its loader, or the first spawn would
// download the real tool over the embedder's.
let loads = 0;
k.registerLazyProgram(["lazytool", "lazytwin"], async () => {
  loads++;
  k.writeFile("/bin/lazytool.js", "console.log('real lazytool')");
  k.writeFile("/bin/lazytwin.js", "console.log('real lazytwin')");
});
threw = null;
try {
  k.installCommands({ lazytool: "console.log('x')" });
} catch (e) {
  threw = e.message;
}
ok(/already a built-in/.test(threw || ""), "a lazy program counts as a built-in", threw);
k.installCommands({ lazytool: { source: "console.log('my lazytool')", override: true } });
await expect("lazytool", "my lazytool\n");
ok(loads === 0, "the overridden lazy program's loader did not run", loads);
// Its twin still loads on demand, and that load must not undo the override.
await expect("lazytwin", "real lazytwin\n");
ok(loads === 1, "the twin loaded", loads);
await expect("lazytool", "my lazytool\n");

console.log(failed ? `\nFAIL: ${failed} check(s)` : "\nPASS: /bin text tools and embedder commands");
process.exit(failed ? 1 : 0);
