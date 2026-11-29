/* Radiance in the browser: a small WASI (preview 1) runtime with an in-memory file system.
   Only the 23 calls the Radiance programs import are implemented. One program runs at a
   time; stdin is a byte array, stdout and stderr are collected, files live in a Map. */
(function (G) {
  "use strict";

  var E = { SUCCESS: 0, ACCES: 2, BADF: 8, EXIST: 20, INVAL: 28, ISDIR: 31, NOENT: 44, NOSYS: 52, NOTDIR: 54, SPIPE: 70 };
  var FT = { UNKNOWN: 0, CHAR: 2, DIR: 3, REG: 4 };
  var ALL_RIGHTS = BigInt("0x1FFFFFFF");
  var enc = new TextEncoder(), dec = new TextDecoder();

  function ExitStatus(code) { this.code = code; }

  /* ========== the file system: normalised paths without a leading slash */
  function norm(p) {
    var out = [];
    String(p).split("/").forEach(function (s) {
      if (!s || s === ".") return;
      if (s === "..") out.pop(); else out.push(s);
    });
    return out.join("/");
  }
  function MemFS() { this.files = new Map(); this.dirs = new Set([""]); }
  MemFS.prototype.writeFile = function (path, data) {
    path = norm(path);
    var bytes = typeof data === "string" ? enc.encode(data) : new Uint8Array(data.buffer ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data);
    this.files.set(path, { data: bytes, size: bytes.length, mtime: Date.now() });
    var parts = path.split("/"); parts.pop();
    for (var i = 1; i <= parts.length; i++) this.dirs.add(parts.slice(0, i).join("/"));
  };
  MemFS.prototype.readFile = function (path) {
    var f = this.files.get(norm(path));
    return f ? f.data.subarray(0, f.size) : null;
  };
  MemFS.prototype.readText = function (path) { var b = this.readFile(path); return b ? dec.decode(b) : null; };
  MemFS.prototype.exists = function (path) { path = norm(path); return this.files.has(path) || this.dirs.has(path); };
  MemFS.prototype.size = function (path) { var f = this.files.get(norm(path)); return f ? f.size : -1; };
  MemFS.prototype.remove = function (path) { this.files.delete(norm(path)); };
  MemFS.prototype.list = function () { return Array.from(this.files.keys()).sort(); };
  MemFS.prototype.mkdir = function (path) { path = norm(path); var parts = path.split("/"); for (var i = 1; i <= parts.length; i++) this.dirs.add(parts.slice(0, i).join("/")); };

  function ensure(f, need) {
    if (need <= f.data.length) return;
    var cap = Math.max(need, f.data.length * 2, 4096), nd = new Uint8Array(cap);
    nd.set(f.data.subarray(0, f.size)); f.data = nd;
  }

  /* ========== one program run */
  function run(module, opts) {
    var fs = opts.fs, args = opts.args, env = opts.env || {};
    var stdin = opts.stdin ? (typeof opts.stdin === "string" ? enc.encode(opts.stdin) : opts.stdin) : new Uint8Array(0);
    var out = { data: new Uint8Array(1 << 16), size: 0 }, err = { data: new Uint8Array(4096), size: 0 };
    if (opts.stdoutPath) { out = { data: new Uint8Array(1 << 16), size: 0, mtime: Date.now() }; fs.files.set(norm(opts.stdoutPath), out); }
    var sink = opts.stdoutSink || null;
    var inPos = 0;
    // fd table: 0 stdin, 1 stdout, 2 stderr, 3 preopened root
    var fds = [
      { kind: "stdin" }, { kind: "stdout", buf: out, pos: 0 }, { kind: "stderr", buf: err, pos: 0 },
      { kind: "dir", path: "", pre: "/" }
    ];
    var mem = null;
    function view() { return new DataView(mem.buffer); }
    function bytes() { return new Uint8Array(mem.buffer); }
    function str(ptr, len) { return dec.decode(bytes().subarray(ptr, ptr + len)); }
    function allocFd(o) { for (var i = 4; i < fds.length; i++) if (!fds[i]) { fds[i] = o; return i; } fds.push(o); return fds.length - 1; }
    function resolve(dirfd, p) {
      var d = fds[dirfd];
      if (!d || d.kind !== "dir") return null;
      return norm((d.path ? d.path + "/" : "") + p);
    }
    function iovs(ptr, n) {
      var v = view(), a = [];
      for (var i = 0; i < n; i++) a.push([v.getUint32(ptr + i * 8, true), v.getUint32(ptr + i * 8 + 4, true)]);
      return a;
    }
    function writeTo(target, posHolder, list) {
      var b = bytes(), total = 0;
      list.forEach(function (io) {
        var src = b.subarray(io[0], io[0] + io[1]);
        ensure(target, posHolder.pos + src.length);
        target.data.set(src, posHolder.pos);
        posHolder.pos += src.length; total += src.length;
        if (posHolder.pos > target.size) target.size = posHolder.pos;
      });
      return total;
    }
    function filestat(ptr, type, size) {
      var v = view();
      for (var i = 0; i < 64; i++) v.setUint8(ptr + i, 0);
      v.setBigUint64(ptr, 1n, true);
      v.setBigUint64(ptr + 8, BigInt(Math.floor(Math.random() * 1e9)), true);
      v.setUint8(ptr + 16, type);
      v.setBigUint64(ptr + 24, 1n, true);
      v.setBigUint64(ptr + 32, BigInt(size), true);
      var t = BigInt(Date.now()) * 1000000n;
      v.setBigUint64(ptr + 40, t, true); v.setBigUint64(ptr + 48, t, true); v.setBigUint64(ptr + 56, t, true);
    }
    var t0 = (typeof performance !== "undefined" ? performance.now() : Date.now());
    var W = {
      args_sizes_get: function (pc, pb) {
        var v = view(), n = 0; args.forEach(function (a) { n += enc.encode(a).length + 1; });
        v.setUint32(pc, args.length, true); v.setUint32(pb, n, true); return 0;
      },
      args_get: function (pargv, pbuf) {
        var v = view(), b = bytes();
        args.forEach(function (a, i) { var e = enc.encode(a); v.setUint32(pargv + i * 4, pbuf, true); b.set(e, pbuf); b[pbuf + e.length] = 0; pbuf += e.length + 1; });
        return 0;
      },
      environ_sizes_get: function (pc, pb) {
        var v = view(), list = Object.keys(env).map(function (k) { return k + "=" + env[k]; }), n = 0;
        list.forEach(function (a) { n += enc.encode(a).length + 1; });
        v.setUint32(pc, list.length, true); v.setUint32(pb, n, true); return 0;
      },
      environ_get: function (penv, pbuf) {
        var v = view(), b = bytes(), list = Object.keys(env).map(function (k) { return k + "=" + env[k]; });
        list.forEach(function (a, i) { var e = enc.encode(a); v.setUint32(penv + i * 4, pbuf, true); b.set(e, pbuf); b[pbuf + e.length] = 0; pbuf += e.length + 1; });
        return 0;
      },
      clock_time_get: function (id, prec, ptr) {
        var ns;
        if (id === 0) ns = BigInt(Date.now()) * 1000000n;
        else { var ms = (typeof performance !== "undefined" ? performance.now() : Date.now()) - (id >= 2 ? t0 : 0); ns = BigInt(Math.round(ms * 1e6)); }
        view().setBigUint64(ptr, ns, true); return 0;
      },
      fd_close: function (fd) { if (fd > 3 && fds[fd]) { fds[fd] = null; return 0; } return fd <= 3 ? 0 : E.BADF; },
      fd_fdstat_get: function (fd, ptr) {
        var f = fds[fd]; if (!f) return E.BADF;
        var v = view(), type = f.kind === "dir" ? FT.DIR : f.kind === "stderr" ? FT.CHAR : FT.REG;
        v.setUint8(ptr, type); v.setUint16(ptr + 2, f.append ? 1 : 0, true);
        v.setBigUint64(ptr + 8, f.kind === "stderr" ? 0x40n : ALL_RIGHTS, true); v.setBigUint64(ptr + 16, ALL_RIGHTS, true);
        return 0;
      },
      fd_fdstat_set_flags: function (fd, flags) { var f = fds[fd]; if (!f) return E.BADF; f.append = !!(flags & 1); return 0; },
      fd_filestat_get: function (fd, ptr) {
        var f = fds[fd]; if (!f) return E.BADF;
        if (f.kind === "dir") filestat(ptr, FT.DIR, 0);
        else if (f.kind === "file") filestat(ptr, FT.REG, f.file.size);
        else if (f.kind === "stdin") filestat(ptr, FT.REG, stdin.length);
        else filestat(ptr, f.kind === "stderr" ? FT.CHAR : FT.REG, f.buf.size);
        return 0;
      },
      fd_filestat_set_size: function (fd, size) {
        var f = fds[fd]; if (!f || f.kind !== "file") return E.BADF;
        var n = Number(size); ensure(f.file, n); if (n > f.file.size) f.file.data.fill(0, f.file.size, n); f.file.size = n; return 0;
      },
      fd_pread: function (fd, piov, n, offset, pnread) {
        var f = fds[fd]; if (!f || f.kind !== "file") return E.BADF;
        var pos = Number(offset), b = bytes(), total = 0;
        iovs(piov, n).forEach(function (io) {
          var k = Math.max(0, Math.min(io[1], f.file.size - pos));
          b.set(f.file.data.subarray(pos, pos + k), io[0]); pos += k; total += k;
        });
        view().setUint32(pnread, total, true); return 0;
      },
      fd_prestat_get: function (fd, ptr) {
        var f = fds[fd]; if (!f || f.kind !== "dir" || !f.pre) return E.BADF;
        var v = view(); v.setUint8(ptr, 0); v.setUint32(ptr + 4, enc.encode(f.pre).length, true); return 0;
      },
      fd_prestat_dir_name: function (fd, ptr, len) {
        var f = fds[fd]; if (!f || !f.pre) return E.BADF;
        bytes().set(enc.encode(f.pre).subarray(0, len), ptr); return 0;
      },
      fd_read: function (fd, piov, n, pnread) {
        var f = fds[fd]; if (!f) return E.BADF;
        var b = bytes(), total = 0;
        if (f.kind === "stdin") {
          iovs(piov, n).forEach(function (io) { var k = Math.max(0, Math.min(io[1], stdin.length - inPos)); b.set(stdin.subarray(inPos, inPos + k), io[0]); inPos += k; total += k; });
        } else if (f.kind === "file") {
          iovs(piov, n).forEach(function (io) { var k = Math.max(0, Math.min(io[1], f.file.size - f.pos)); b.set(f.file.data.subarray(f.pos, f.pos + k), io[0]); f.pos += k; total += k; });
        } else if (f.kind === "dir") return E.ISDIR;
        view().setUint32(pnread, total, true); return 0;
      },
      fd_renumber: function (from, to) { if (!fds[from]) return E.BADF; fds[to] = fds[from]; fds[from] = null; return 0; },
      fd_seek: function (fd, offset, whence, pnew) {
        var f = fds[fd]; if (!f) return E.BADF;
        var off = Number(offset), size, cur;
        if (f.kind === "file") { size = f.file.size; cur = f.pos; }
        else if (f.kind === "stdin") { size = stdin.length; cur = inPos; }
        else if (f.kind === "stdout") { size = f.buf.size; cur = f.pos; }
        else return E.SPIPE;
        var np = whence === 0 ? off : whence === 1 ? cur + off : size + off;
        if (np < 0) return E.INVAL;
        if (f.kind === "file" || f.kind === "stdout") f.pos = np; else inPos = np;
        view().setBigUint64(pnew, BigInt(np), true); return 0;
      },
      fd_write: function (fd, piov, n, pnw) {
        var f = fds[fd]; if (!f) return E.BADF;
        var total;
        if (f.kind === "stdout" && sink) { total = 0; iovs(piov, n).forEach(function (io) { if (io[1]) { sink(bytes().slice(io[0], io[0] + io[1])); total += io[1]; } }); }
        else if (f.kind === "stdout" || f.kind === "stderr") total = writeTo(f.buf, f, iovs(piov, n));
        else if (f.kind === "file") { if (f.append) f.pos = f.file.size; total = writeTo(f.file, f, iovs(piov, n)); f.file.mtime = Date.now(); }
        else return E.BADF;
        view().setUint32(pnw, total, true); return 0;
      },
      path_filestat_get: function (dirfd, flags, p, len, ptr) {
        var path = resolve(dirfd, str(p, len)); if (path === null) return E.BADF;
        if (fs.dirs.has(path)) { filestat(ptr, FT.DIR, 0); return 0; }
        var file = fs.files.get(path); if (!file) return E.NOENT;
        filestat(ptr, FT.REG, file.size); return 0;
      },
      path_open: function (dirfd, dirflags, p, len, oflags, rb, ri, fdflags, pfd) {
        var path = resolve(dirfd, str(p, len)); if (path === null) return E.BADF;
        if (opts.trace) opts.trace.push(path);
        var v = view();
        if (fs.dirs.has(path)) {
          if (oflags & 8) return E.ISDIR;
          v.setUint32(pfd, allocFd({ kind: "dir", path: path }), true); return 0;
        }
        if (oflags & 2) return E.NOTDIR;
        var file = fs.files.get(path);
        if (file && (oflags & 4)) return E.EXIST;
        if (!file) {
          if (!(oflags & 1)) return E.NOENT;
          var parent = path.split("/").slice(0, -1).join("/");
          if (!fs.dirs.has(parent)) return E.NOENT;
          file = { data: new Uint8Array(4096), size: 0, mtime: Date.now() }; fs.files.set(path, file);
        }
        if (oflags & 8) file.size = 0;
        v.setUint32(pfd, allocFd({ kind: "file", file: file, pos: 0, append: !!(fdflags & 1), path: path }), true); return 0;
      },
      path_rename: function (fd1, p1, l1, fd2, p2, l2) {
        var a = resolve(fd1, str(p1, l1)), b = resolve(fd2, str(p2, l2));
        if (a === null || b === null) return E.BADF;
        var f = fs.files.get(a); if (!f) return E.NOENT;
        fs.files.delete(a); fs.files.set(b, f); return 0;
      },
      path_unlink_file: function (dirfd, p, len) {
        var path = resolve(dirfd, str(p, len)); if (path === null) return E.BADF;
        if (!fs.files.has(path)) return E.NOENT; fs.files.delete(path); return 0;
      },
      poll_oneoff: function (pin, pout, nsub, pnev) {
        var v = view();
        for (var i = 0; i < nsub; i++) {
          var o = pout + i * 32;
          v.setBigUint64(o, v.getBigUint64(pin + i * 48, true), true);
          v.setUint16(o + 8, 0, true); v.setUint8(o + 10, v.getUint8(pin + i * 48 + 8));
        }
        v.setUint32(pnev, nsub, true); return 0;
      },
      proc_exit: function (code) { throw new ExitStatus(code); }
    };
    var imports = { wasi_snapshot_preview1: W };
    var inst = new WebAssembly.Instance(module, imports);
    mem = inst.exports.memory;
    var code = 0, t1 = (typeof performance !== "undefined" ? performance.now() : Date.now());
    try { inst.exports._start(); }
    catch (e) {
      if (e instanceof ExitStatus) code = e.code;
      else { err.size = 0; var m = enc.encode(args[0] + ": crashed (" + (e && e.message ? e.message : e) + ")\n"); ensure(err, m.length); err.data.set(m); err.size = m.length; code = 134; }
    }
    var ms = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t1;
    if (opts.stdoutPath) { out.data = out.data.slice(0, out.size); }
    return { code: code, stdout: opts.stdoutPath ? null : out.data.subarray(0, out.size), stderr: dec.decode(err.data.subarray(0, err.size)), ms: ms };
  }

  G.RadWASI = { MemFS: MemFS, run: run, norm: norm };
})(typeof self !== "undefined" ? self : globalThis);
