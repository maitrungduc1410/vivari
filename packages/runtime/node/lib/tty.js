// Minimal `tty` builtin. `isatty(fd)` answers what the process's own std stream
// says: stdin is a TTY when somebody can type at it, stdout and stderr when they
// write to the terminal (see asTerminal in builtins/process.js).
//
// ReadStream and WriteStream are real streams, as in Node (where they are
// net.Sockets). They used to be plain objects, which was enough for `instanceof`
// and `new tty.WriteStream(fd).columns`, and not for a caller that uses one as a
// stream: @clack/core (under consola's prompt, under Nuxt's telemetry question)
// builds `new tty.WriteStream(0)`, overrides `_write` and pipes stdin into it, so
// `pipe` died on `dest.on is not a function` and every request to `nuxt dev`
// answered 500.
//
// Factory signature matches the vendored Node loader:
//   function (exports, require, module, process, internalBinding, primordials)

export default function (exports, require, module, process) {
  const { Readable, Writable } = require("stream");

  const stdStream = (fd) => process && [process.stdin, process.stdout, process.stderr][fd];

  function isatty(fd) {
    const s = stdStream(fd);
    return !!(s && s.isTTY);
  }

  class ReadStream extends Readable {
    constructor(fd, options) {
      super(options);
      this.fd = fd;
      this.isRaw = false;
      this.isTTY = isatty(fd);
    }
    // Nothing reads the descriptor itself: a program that wants keystrokes reads
    // process.stdin, which is the stream the kernel feeds.
    _read() {}
    setRawMode(mode) {
      this.isRaw = !!mode;
      return this;
    }
  }

  class WriteStream extends Writable {
    constructor(fd, options) {
      super(options);
      this.fd = fd;
      this.isTTY = isatty(fd);
    }
    // Bytes go where the process's own stream for that descriptor goes, so a
    // WriteStream(1) prints like process.stdout. A descriptor with no std stream
    // behind it has nowhere to write, and the bytes are dropped.
    _write(chunk, encoding, cb) {
      const target = this.fd === 1 || this.fd === 2 ? stdStream(this.fd) : null;
      if (target && typeof target.write === "function") target.write(chunk);
      cb();
    }
    // The size the process's own std stream carries (the terminal it was spawned
    // into, kept current by a resize), so `new tty.WriteStream(1).columns` and
    // `process.stdout.columns` cannot disagree.
    get columns() {
      const s = this.fd === 2 ? stdStream(2) : stdStream(1);
      return (s && s.columns) || 80;
    }
    get rows() {
      const s = this.fd === 2 ? stdStream(2) : stdStream(1);
      return (s && s.rows) || 24;
    }
    getColorDepth(env) {
      const s = stdStream(1);
      return s && typeof s.getColorDepth === "function" ? s.getColorDepth(env) : 1;
    }
    hasColors(count, env) {
      const s = stdStream(1);
      return s && typeof s.hasColors === "function" ? s.hasColors(count, env) : false;
    }
    getWindowSize() {
      return [this.columns, this.rows];
    }
    // Drawing writes the escape sequence through this stream, as Node's does.
    clearLine(dir, cb) {
      return require("readline").clearLine(this, dir, cb);
    }
    clearScreenDown(cb) {
      return require("readline").clearScreenDown(this, cb);
    }
    cursorTo(x, y, cb) {
      return require("readline").cursorTo(this, x, y, cb);
    }
    moveCursor(dx, dy, cb) {
      return require("readline").moveCursor(this, dx, dy, cb);
    }
  }

  module.exports = { isatty, ReadStream, WriteStream };
}
