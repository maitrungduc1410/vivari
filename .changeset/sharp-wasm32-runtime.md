---
"@vivari/core": patch
---

sharp's wasm32 build runs: `sharp(input).resize(…).webp().toBuffer()` works in the VM, so @nuxt/image's IPX can resize images. Three things it reads off the runtime were not there. `process.report.getReport()` exists, with a header that names glibc 2.35, the C library detect-libc's `familySync()` reads (sharp looked for a binary named `linuxnull-wasm32`). `fs.fstatSync()` on fds 0-2 reports a terminal or a pipe and `fs.writeSync(1|2)` writes to stdout and stderr, instead of `EBADF`, which stopped Emscripten's runtime before the module initialized ("sharp.libvipsVersion is not a function"). And `crypto.randomFillSync()` fills a view on a `SharedArrayBuffer`, as Node's does: Emscripten pthread builds fill random bytes straight into their shared Wasm memory, and WebCrypto's refusal made resvg panic on every SVG.
