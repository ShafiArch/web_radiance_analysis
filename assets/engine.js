/* Radiance Analysis, browser engine (a Web Worker).
   Runs the Radiance programs, compiled to WebAssembly, on the fixed test room and times
   every step of the two workflows. It is the same pipeline as server.py, step for step,
   and the results have the same shape, so the page shows both engines alike.

   Point in time : gensky, oconv, rtrace geometry, rpict -ab 0..N, rtrace -I workplane,
                   fisheye rpict, evalglare
   Annual        : epw2wea (or a synthetic year), gendaymtx (sky and sun), oconv,
                   rfluxmtx daylight coefficients (oconv + rcontrib), rcontrib direct sun,
                   matrix product, rmtxop, annual metrics, one hour done the slow way      */
"use strict";
var IS_WORKER = typeof importScripts === "function" && typeof WorkerGlobalScope !== "undefined";
if (IS_WORKER) importScripts("radwasi.js?v=1");

var BUILD = "6.1a-1";            /* raise when the programs in radiance/bin are rebuilt */
var ROOM = { x: 4.0, y: 5.0, z: 3.0 };
var PROGS = ["gensky", "oconv", "rtrace", "rpict", "vwrays", "rcontrib", "gendaymtx", "dctimestep", "rmtxop", "evalglare", "epw2wea"];
var LIBS = ["rayinit.cal", "skybright.cal", "reinhartb.cal"];
var modules = {}, libs = {}, version = "";
var dec = new TextDecoder();
var post = function () {};

function now() { return performance.now(); }
function text(b) { return b ? dec.decode(b) : ""; }
function f32(bytes, offset, count) {               /* aligned copy of little-endian floats */
  var out = new Float32Array(count);
  new Uint8Array(out.buffer).set(bytes.subarray(offset, offset + count * 4));
  return out;
}

/* ============================================================== plumbing */
function Section() {
  this.fs = new RadWASI.MemFS();
  for (var i = 0; i < LIBS.length; i++) this.fs.writeFile("lib/" + LIBS[i], libs[LIBS[i]]);
}

/* One Radiance command; returns stdout bytes. Records the command line on the step. */
function run(S, cmd, o) {
  o = o || {};
  if (o.step) o.step.cmd = (o.step.cmd ? o.step.cmd + "  |  " : "") + cmd.join(" ") + (o.outfile ? " > " + o.outfile : "");
  var mod = modules[cmd[0]];
  if (!mod) throw new Error(cmd[0] + " is not in the browser build");
  var r = RadWASI.run(mod, { fs: S.fs, args: cmd, env: { RAYPATH: ".:/lib" }, stdin: o.stdin, stdoutPath: o.outfile, stdoutSink: o.sink });
  if (r.code !== 0) throw new Error(cmd.join(" ") + "\n" + r.stderr.slice(-2000));
  return r.stdout;
}

/* A timed step. Errors are kept on the step and the pipeline carries on, as in server.py. */
function makeStepper(sec, log, imgs) {
  var sent = 0;
  return function step(name, group, explain, fn) {
    var s = { name: name, group: group, cmd: "", extra: {}, value: null };
    post({ type: "progress", sec: sec, name: name });
    var ok = true, err = "", t0 = now();
    try { fn(s); } catch (e) { ok = false; err = String(e && e.message ? e.message : e); }
    var rec = { name: name, group: group, cmd: s.cmd, ms: now() - t0, ok: ok, err: err, explain: explain };
    for (var k in s.extra) rec[k] = s.extra[k];
    log.push(rec);
    post({ type: "step", sec: sec, step: rec, imgs: imgs.slice(sent) });
    sent = imgs.length;
    return s.value;
  };
}

/* Radiance matrix (ascii, float or double, with header) */
function readMatrix(bytes) {
  var i = 0;
  while (i < bytes.length - 1 && !(bytes[i] === 10 && bytes[i + 1] === 10)) i++;
  var head = text(bytes.subarray(0, i)), meta = {};
  head.split("\n").forEach(function (ln) { var k = ln.indexOf("="); if (k > 0) meta[ln.slice(0, k).trim()] = ln.slice(k + 1).trim(); });
  var nr = +meta.NROWS, nc = +meta.NCOLS, ncomp = +(meta.NCOMP || 3), fmt = meta.FORMAT || "ascii", n = nr * nc * ncomp, body = i + 2, data;
  if (fmt === "float") data = f32(bytes, body, n);
  else if (fmt === "double") { data = new Float64Array(n); new Uint8Array(data.buffer).set(bytes.subarray(body, body + n * 8)); }
  else { data = new Float64Array(n); var t = text(bytes.subarray(body)).trim().split(/\s+/); for (var j = 0; j < n; j++) data[j] = +t[j]; }
  return { nr: nr, nc: nc, ncomp: ncomp, data: data };
}

/* Radiance RGBE picture to floats, like pvalue -h -H -df -o (top scanline first) */
function readPicture(bytes) {
  var pos = 0, exposure = 1;
  function line() { var s = pos; while (pos < bytes.length && bytes[pos] !== 10) pos++; var l = text(bytes.subarray(s, pos)); pos++; return l; }
  for (;;) { var l = line(); if (l === "" || pos >= bytes.length) break; if (/^EXPOSURE=/.test(l)) exposure *= parseFloat(l.slice(9)) || 1; }
  var res = line().trim().split(/\s+/), ny = +res[1], nx = +res[3];
  var out = new Float32Array(nx * ny * 3), scan = new Uint8Array(nx * 4);
  for (var y = 0; y < ny; y++) {
    if (nx >= 8 && nx < 32768 && bytes[pos] === 2 && bytes[pos + 1] === 2 && ((bytes[pos + 2] << 8) | bytes[pos + 3]) === nx) {
      pos += 4;
      for (var c = 0; c < 4; c++) {
        var x = 0;
        while (x < nx) {
          var n = bytes[pos++];
          if (n > 128) { n -= 128; var v = bytes[pos++]; while (n--) scan[(x++) * 4 + c] = v; }
          else while (n--) scan[(x++) * 4 + c] = bytes[pos++];
        }
      }
    } else {
      for (var x2 = 0; x2 < nx * 4; x2++) scan[x2] = bytes[pos++];
    }
    for (var k = 0; k < nx; k++) {
      var e = scan[k * 4 + 3], o = (y * nx + k) * 3;
      if (e) { var f = Math.pow(2, e - 136) / exposure; out[o] = (scan[k * 4] + 0.5) * f; out[o + 1] = (scan[k * 4 + 1] + 0.5) * f; out[o + 2] = (scan[k * 4 + 2] + 0.5) * f; }
    }
  }
  return { nx: nx, ny: ny, data: out };
}

function luxOf(r, g, b) { return 179.0 * (0.265 * r + 0.670 * g + 0.065 * b); }
function meanLux(a) { var s = 0, n = a.length / 3; for (var i = 0; i < n; i++) s += luxOf(a[i * 3], a[i * 3 + 1], a[i * 3 + 2]); return s / n; }
function clipDiff(a, b) { var o = new Float32Array(a.length); for (var i = 0; i < a.length; i++) o[i] = Math.max(0, a[i] - b[i]); return o; }

/* ============================================================== scene */
function sceneText(p, specOn) {
  var X = ROOM.x, Y = ROOM.y, Z = ROOM.z, rw = p.rw, rf = p.rf, rc = p.rc, sf = specOn ? p.sf : 0.0;
  var x0 = p.win.x0, x1 = p.win.x1, z0 = p.win.z0, z1 = p.win.z1, tv = p.tvis;
  return "# Radiance Analysis Tool, test room, generated " + new Date().toISOString().slice(0, 19) + "\n" +
    "void plastic wall 0 0 5 " + rw + " " + rw + " " + rw + " 0 0\n" +
    "void plastic floor 0 0 5 " + rf + " " + rf + " " + rf + " " + sf + " 0\n" +
    "void plastic ceiling 0 0 5 " + rc + " " + rc + " " + rc + " 0 0\n" +
    "void plastic ground 0 0 5 0.2 0.2 0.2 0 0\n" +
    "void glass win 0 0 3 " + tv + " " + tv + " " + tv + "\n\n" +
    "floor polygon floor 0 0 12  0 0 0  " + X + " 0 0  " + X + " " + Y + " 0  0 " + Y + " 0\n" +
    "ceiling polygon ceiling 0 0 12  0 0 " + Z + "  0 " + Y + " " + Z + "  " + X + " " + Y + " " + Z + "  " + X + " 0 " + Z + "\n" +
    "wall polygon north 0 0 12  0 " + Y + " 0  0 " + Y + " " + Z + "  " + X + " " + Y + " " + Z + "  " + X + " " + Y + " 0\n" +
    "wall polygon west 0 0 12  0 0 0  0 " + Y + " 0  0 " + Y + " " + Z + "  0 0 " + Z + "\n" +
    "wall polygon east 0 0 12  " + X + " 0 0  " + X + " 0 " + Z + "  " + X + " " + Y + " " + Z + "  " + X + " " + Y + " 0\n" +
    "wall polygon south_below 0 0 12  0 0 0  0 0 " + z0 + "  " + X + " 0 " + z0 + "  " + X + " 0 0\n" +
    "wall polygon south_above 0 0 12  0 0 " + z1 + "  0 0 " + Z + "  " + X + " 0 " + Z + "  " + X + " 0 " + z1 + "\n" +
    "wall polygon south_left  0 0 12  0 0 " + z0 + "  0 0 " + z1 + "  " + x0 + " 0 " + z1 + "  " + x0 + " 0 " + z0 + "\n" +
    "wall polygon south_right 0 0 12  " + x1 + " 0 " + z0 + "  " + x1 + " 0 " + z1 + "  " + X + " 0 " + z1 + "  " + X + " 0 " + z0 + "\n" +
    "win polygon window 0 0 12  " + x0 + " 0 " + z0 + "  " + x1 + " 0 " + z0 + "  " + x1 + " 0 " + z1 + "  " + x0 + " 0 " + z1 + "\n" +
    "ground polygon outside 0 0 12  -40 -60 0  44 -60 0  44 0 0  -40 0 0\n";
}

var SKY_TAIL = "\nskyfunc glow sky_glow 0 0 4 1 1 1 0\nsky_glow source sky 0 0 4 0 0 1 180\nskyfunc glow ground_glow 0 0 4 1 1 1 0\nground_glow source ground 0 0 4 0 0 -1 180\n";

function amb(p, ab) { return ["-ab", String(ab), "-ad", String(p.ad), "-as", String(p.as), "-aa", String(p.aa), "-ar", String(p.ar), "-lw", String(p.lw)]; }

function view(p, fish) {
  if (fish) return ["-vta", "-vp", "2", "4.5", "1.2", "-vd", "0", "-1", "0", "-vu", "0", "0", "1", "-vh", "180", "-vv", "180"];
  return ["-vtv", "-vp", "2", "4.7", "1.5", "-vd", "0", "-1", "-0.3", "-vu", "0", "0", "1", "-vh", "70", "-vv", "55"];
}

function sensorGrid(p) {
  var gx = p.gx, gy = p.gy, lines = [];
  for (var j = 0; j < gy; j++) for (var i = 0; i < gx; i++)
    lines.push(((i + 0.5) / gx * ROOM.x).toFixed(4) + " " + ((j + 0.5) / gy * ROOM.y).toFixed(4) + " " + p.wp.toFixed(3) + " 0 0 1");
  return { gx: gx, gy: gy, txt: lines.join("\n") + "\n" };
}

/* ============================================================== point in time */
function pointInTime(p, S, log, imgs) {
  var step = makeStepper("pit", log, imgs);
  step("gensky", "sky", "Makes the sky: a formula, not a simulation. Instant.", function (s) {
    var R = p.sun * Math.sin(p.alt * Math.PI / 180);
    var flag = { clear: "+s", intermediate: "+i", overcast: "-c", uniform: "-u" }[p.skytype];
    var cmd = ["gensky", "-ang", String(p.alt), String(p.az), flag, "-B", String(p.sky)].concat(flag === "+s" || flag === "+i" ? ["-R", R.toFixed(2)] : []);
    S.fs.writeFile("sky.rad", text(run(S, cmd, { step: s })) + SKY_TAIL);
  });
  S.fs.writeFile("scene.rad", sceneText(p, true));
  S.fs.writeFile("scene_matte.rad", sceneText(p, false));
  step("oconv", "scene", "Packs the surfaces into an octree so rays can find what they hit quickly.", function (s) {
    run(S, ["oconv", "sky.rad", "scene.rad"], { step: s, outfile: "scene.oct" });
    run(S, ["oconv", "sky.rad", "scene_matte.rad"], { step: s, outfile: "scene_matte.oct" });
    s.extra.bytes = S.fs.size("scene.oct");
  });

  var N = p.res, va = view(p);
  var dims = text(run(S, ["vwrays", "-d", "-x", String(N), "-y", String(Math.floor(N * 3 / 4))].concat(va))).trim().split(/\s+/);
  var nx = +dims[1], ny = +dims[3];
  var rays = run(S, ["vwrays", "-ff", "-x", String(nx), "-y", String(ny)].concat(va));
  [["-oL", "distance", "Nearest hit: distance", 1, "Each pixel fires one ray and reports how far it travelled. Pure geometry, no light."],
   ["-on", "normal", "Nearest hit: surface normal", 3, "Same rays, reporting which way the surface faces. Still no light."]].forEach(function (g) {
    step(g[1], "geometry", g[4], function (s) {
      var out = run(S, ["rtrace", "-ff", "-h", g[0], "scene.oct"], { stdin: rays, step: s });
      s.cmd = "vwrays -ff -x " + nx + " -y " + ny + " " + va.join(" ") + "  |  " + s.cmd;
      var a = f32(out, 0, nx * ny * g[3]), rgb = new Float32Array(nx * ny * 3), i;
      if (g[3] === 1) {
        var mx = 0; for (i = 0; i < a.length; i++) if (a[i] > mx) mx = a[i];
        mx = mx || 1;
        for (i = 0; i < a.length; i++) { var v = Math.sqrt(Math.min(1, Math.max(0, a[i] / mx))); rgb[i * 3] = rgb[i * 3 + 1] = rgb[i * 3 + 2] = v; }
      } else for (i = 0; i < a.length; i++) rgb[i] = a[i] * 0.5 + 0.5;
      imgs.push({ step: g[1], label: g[2], kind: "rgb01", data: rgb, nx: nx, ny: ny });
    });
  });

  function rpict(ab, oct, name, label, explain, extraView, nxx, nyy) {
    nxx = nxx || nx; nyy = nyy || ny;
    return step(name, "rpict", explain, function (s) {
      var cmd = ["rpict", "-x", String(nxx), "-y", String(nyy), "-ps", "1", "-pj", "0.7", "-dj", "0.7", "-ds", ".05", "-dt", ".05", "-dc", ".75", "-dr", "1"].concat(extraView || va, amb(p, ab), [oct]);
      run(S, cmd, { step: s, outfile: name + ".hdr" });
      var pic = readPicture(S.fs.readFile(name + ".hdr"));
      s.extra.mean_cd = meanLux(pic.data);
      imgs.push({ step: name, label: label, kind: "hdr", data: pic.data, nx: pic.nx, ny: pic.ny });
      s.value = pic.data;
    });
  }
  var d0m = rpict(0, "scene_matte.oct", "direct", "Direct only  (-ab 0, matte floor)", "Shadow rays to the sun only. The sky is a glow, so it gives no direct light: walls stay black.");
  var d0 = rpict(0, "scene.oct", "direct_glossy", "Direct + floor specular  (-ab 0)", "Same, but the floor is glossy: one deterministic mirror ray adds the window reflection.");
  if (d0m && d0) imgs.push({ step: "specular", label: "Specular term alone (difference of the two)", kind: "hdr", data: clipDiff(d0, d0m), nx: nx, ny: ny });
  var prev = d0;
  for (var ab = 1; ab <= p.abmax; ab++) {
    var a = rpict(ab, "scene.oct", "ab" + ab, "Ambient, " + ab + " bounce" + (ab > 1 ? "s" : "") + "  (-ab " + ab + ")",
      ab === 1 ? "Rays are sprayed over the hemisphere at each hit, and the spray repeats once per bounce. This is where the time goes." : "One more level of spraying. Watch how much the image, and the time, still change.");
    if (a && prev) imgs.push({ step: "ab" + ab + "_delta", label: "What bounce " + ab + " added", kind: "hdr", data: clipDiff(a, prev), nx: nx, ny: ny });
    prev = a || prev;
  }

  var g = sensorGrid(p);
  step("workplane", "rtrace", "rtrace -I: one ray question per sensor, asking for irradiance instead of a pixel. Same engine as rpict.", function (s) {
    var out = run(S, ["rtrace", "-h", "-I", "-w"].concat(amb(p, p.abmax), ["scene.oct"]), { stdin: g.txt, step: s });
    S.fs.writeFile("workplane.txt", out);
    var vals = text(out).trim().split("\n").map(function (l) { var v = l.trim().split(/\s+/).map(Number); return luxOf(v[0], v[1], v[2]); });
    var grid = [], sum = 0, mn = Infinity, mx = -Infinity;
    for (var j = 0; j < g.gy; j++) grid.push(vals.slice(j * g.gx, (j + 1) * g.gx));
    vals.forEach(function (v) { sum += v; if (v < mn) mn = v; if (v > mx) mx = v; });
    s.extra.mean_lux = sum / vals.length; s.extra.min_lux = mn; s.extra.max_lux = mx; s.extra.n_sensors = g.gx * g.gy;
    imgs.push({ step: "workplane", label: "Workplane illuminance at " + p.wp + " m, lux  (rtrace -I, -ab " + p.abmax + ")", kind: "grid", data: grid, nx: g.gx, ny: g.gy });
  });

  if (p.glare) {
    var fv = view(p, true);
    rpict(p.abmax, "scene.oct", "fisheye", "Fisheye luminance view for glare  (-vta 180°)", "A 180° view from a seated eye, needed by evalglare. Same cost as a normal render of the same size.", fv, p.res, p.res);
    step("evalglare", "post", "Finds bright patches in the fisheye image and computes Daylight Glare Probability. Post-processing, cheap.", function (s) {
      var out = text(run(S, ["evalglare", "-vta", "-vh", "180", "-vv", "180", "fisheye.hdr"], { step: s }));
      S.fs.writeFile("evalglare.txt", out);
      var k = out.indexOf(":"), names = k > 0 ? out.slice(0, k).split(",") : [], vals = k > 0 ? out.slice(k + 1).trim().split(/\s+/).map(Number) : [];
      if (k > 0 && vals.every(isFinite)) names.forEach(function (n, i) { if (i < vals.length) s.extra[n.trim()] = vals[i]; });
      else s.extra.raw = out.slice(0, 400);
    });
  }
}

/* ============================================================== annual */
function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    var t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/* A deterministic synthetic year: clear-sky geometry times a smooth cloud pattern.
   server.py makes the identical year (same generator), so both engines can be compared. */
function syntheticWea(lat, lonW, tz) {
  lat = lat || 47.45; lonW = lonW || 122.3; tz = tz || 120.0;
  var lines = ["place Synthetic_Seattle", "latitude " + lat, "longitude " + lonW, "time_zone 120.0", "site_elevation 100", "weather_data_file_units 1"];
  var rnd = mulberry32(7), cloud = [];
  for (var d = 0; d < 365; d++) {
    var u1 = 1 - rnd(), u2 = rnd();
    var n = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    cloud.push(Math.min(1.0, Math.max(0.05, 0.55 + 0.35 * Math.sin(d * 2 * Math.PI / 364 - 1.9) + 0.25 * n)));
  }
  var R = Math.PI / 180;
  for (var doy = 1; doy <= 365; doy++) {
    var dt = new Date(Date.UTC(2001, 0, doy)), m = dt.getUTCMonth() + 1, dd = dt.getUTCDate();
    var decl = 23.45 * R * Math.sin(360 * (284 + doy) / 365 * R);
    for (var h = 0; h < 24; h++) {
      var hr = h + 0.5, solarT = hr + (tz - lonW) / 15, ha = 15 * (solarT - 12) * R;
      var sinAlt = Math.sin(lat * R) * Math.sin(decl) + Math.cos(lat * R) * Math.cos(decl) * Math.cos(ha);
      var dni = 0, dhi = 0;
      if (sinAlt > 0.02) {
        var am = 1 / sinAlt, c = cloud[doy - 1];
        dni = 950 * Math.exp(-0.16 * am) * Math.pow(c, 2.2);
        dhi = (90 + 160 * (1 - c)) * Math.pow(sinAlt, 0.6) * (0.4 + 0.6 * sinAlt);
      }
      lines.push(m + " " + dd + " " + hr + " " + dni.toFixed(1) + " " + dhi.toFixed(1));
    }
  }
  return lines.join("\n") + "\n";
}

/* Sun light sources at the centre of every Reinhart MF:mf patch, in gendaymtx order (ground is row 0). */
function reinhartSuns(mf) {
  var alpha = 90.0 / (mf * 7 + 0.5), tnaz = [30, 30, 24, 24, 18, 12, 6], out = [], mods = [], k = 0, R = Math.PI / 180;
  for (var r = 0; r < mf * 7 + 1; r++) {
    var naz = r === mf * 7 ? 1 : mf * tnaz[Math.floor((r + 0.5) / mf)];
    var alt = r < mf * 7 ? (r + 0.5) * alpha : 90.0;
    for (var a = 0; a < naz; a++) {
      k++;
      var azi = a * 360.0 / naz;
      var dx = Math.cos(alt * R) * Math.sin(azi * R), dy = Math.cos(alt * R) * Math.cos(azi * R), dz = Math.sin(alt * R);
      if (r === mf * 7) { dx = 0; dy = 0; dz = 1; }
      out.push("void light solar" + k + " 0 0 3 1 1 1\nsolar" + k + " source sun" + k + " 0 0 4 " + dx.toFixed(6) + " " + dy.toFixed(6) + " " + dz.toFixed(6) + " 0.533");
      mods.push("solar" + k);
    }
  }
  return { suns: out.join("\n") + "\n", mods: mods.join("\n") + "\n", n: k };
}

/* Reads a float matrix from a program's stdout as it is written and keeps only the
   non-zero entries per column (the sun matrix has at most one sun patch per hour). */
function sparseMatrixSink(onEntry) {
  var head = [], inHead = true, ncols = 0, ncomp = 3, nrows = 0, carry = new Uint8Array(0), fi = 0, trip = [0, 0, 0];
  var st = {
    write: function (chunk) {
      var b = chunk;
      if (inHead) {
        var all = head.length ? concat(head.concat([b])) : b, i = 0;
        while (i < all.length - 1 && !(all[i] === 10 && all[i + 1] === 10)) i++;
        if (i >= all.length - 1) { head = [all]; return; }
        var meta = {}; text(all.subarray(0, i)).split("\n").forEach(function (ln) { var k = ln.indexOf("="); if (k > 0) meta[ln.slice(0, k).trim()] = ln.slice(k + 1).trim(); });
        nrows = +meta.NROWS; ncols = +meta.NCOLS; ncomp = +(meta.NCOMP || 3); st.nrows = nrows; st.ncols = ncols;
        inHead = false; head = []; b = all.subarray(i + 2);
      }
      if (carry.length) { b = concat([carry, b]); carry = new Uint8Array(0); }
      var nf = Math.floor(b.length / 4);
      if (b.byteOffset % 4) b = b.slice(0);
      var fa = new Float32Array(b.buffer, b.byteOffset, nf), q = 0;
      while (q < nf) {
        if (fa[q] === 0 && fi % ncomp === 0 && q + ncomp <= nf && fa[q + 1] === 0 && fa[q + 2] === 0) { q += ncomp; fi += ncomp; continue; }
        var comp = fi % ncomp;
        trip[comp] = fa[q];
        if (comp === ncomp - 1 && (trip[0] || trip[1] || trip[2])) {
          var cell = Math.floor(fi / ncomp);
          onEntry(Math.floor(cell / ncols), cell % ncols, trip[0], trip[1], trip[2]);
        }
        fi++; q++;
      }
      if (b.length > nf * 4) carry = b.slice(nf * 4);
    }
  };
  return st;
}
function concat(list) {
  var n = 0; list.forEach(function (a) { n += a.length; });
  var o = new Uint8Array(n), p = 0; list.forEach(function (a) { o.set(a, p); p += a.length; });
  return o;
}

function annual(p, S, log, imgs, epw) {
  var step = makeStepper("annual", log, imgs);
  var g = sensorGrid(p), ns = g.gx * g.gy;
  S.fs.writeFile("sensors.pts", g.txt);
  step("weather", "sky", "Turns a weather file into one line per hour: direct-normal and diffuse-horizontal irradiance.", function (s) {
    if (epw && epw.text) {
      S.fs.writeFile("weather.epw", epw.text);
      run(S, ["epw2wea", "weather.epw", "weather.wea"], { step: s });
      s.extra.source = epw.name || "weather.epw";
    } else {
      S.fs.writeFile("weather.wea", syntheticWea());
      s.cmd = "javascript: synthetic clear-sky × cloud model (no EPW given)";
      s.extra.source = "SYNTHETIC year (not real weather)";
    }
  });
  var wea = S.fs.readText("weather.wea") || "";
  step("gendaymtx_sky", "sky", "Builds the sky matrix: brightness of each of " + (p.mf * p.mf * 144 + 1) + " sky patches for every hour of the year. A formula per hour, fast.", function (s) {
    run(S, ["gendaymtx", "-m", String(p.mf), "-of", "-O0", "-s", "weather.wea"], { step: s, outfile: "sky.smx" });
  });

  /* the sun matrix, one month at a time so the browser never holds the full dense matrix */
  var sunCols = [], nh = 0;
  step("gendaymtx_sun", "sky", "Same, but only the sun, placed into fine patches so direct sun can be tracked separately (for ASE).", function (s) {
    var lines = wea.split("\n"), headN = 6, header = lines.slice(0, headN).join("\n") + "\n", byMonth = {};
    lines.slice(headN).forEach(function (l) { var m = l.trim().split(/\s+/)[0]; if (l.trim()) (byMonth[m] = byMonth[m] || []).push(l); });
    var months = Object.keys(byMonth).sort(function (a, b) { return a - b; }), col0 = 0, first = "";
    months.forEach(function (m) {
      var name = "weather_" + ("0" + m).slice(-2) + ".wea";
      S.fs.writeFile(name, header + byMonth[m].join("\n") + "\n");
      var sink = sparseMatrixSink(function (row, col, r, gg, b) { (sunCols[col0 + col] = sunCols[col0 + col] || []).push([row, r, gg, b]); });
      var cmd = ["gendaymtx", "-m", String(p.mfsun), "-of", "-5", "0.533", "-d", "-O0", name];
      if (!first) first = cmd.join(" ");
      run(S, cmd, { sink: sink.write });
      col0 += sink.ncols || 0;
      S.fs.remove(name);
    });
    nh = col0;
    s.cmd = first.replace(/weather_\d\d\.wea/, "weather_MM.wea") + " > sun.smx   (run once per month, " + months.length + " times, so the browser keeps memory low)";
  });

  S.fs.writeFile("scene.rad", sceneText(p, true));
  var suns = reinhartSuns(p.mfsun);
  S.fs.writeFile("suns.rad", suns.suns); S.fs.writeFile("suns.mod", suns.mods);
  S.fs.writeFile("skyrecv.rad", "#@rfluxmtx h=u u=Y\nvoid glow groundglow 0 0 4 1 1 1 0\ngroundglow source ground 0 0 4 0 0 -1 180\n#@rfluxmtx h=r" + p.mf + " u=Y\nvoid glow skyglow 0 0 4 1 1 1 0\nskyglow source sky 0 0 4 0 0 1 180\n");
  step("oconv", "scene", "Octree for the scene with the sun sources (no sky; the sky is the receiver in rfluxmtx).", function (s) {
    run(S, ["oconv", "suns.rad", "scene.rad"], { step: s, outfile: "scene_suns.oct" });
  });

  var npatch = p.mf * p.mf * 144 + 1;
  step("rfluxmtx_dc", "rcontrib", "THE expensive step. For each of " + ns + " sensors, rays are sprayed and bounced and each is tagged by which of the " + npatch + " sky patches it finally reaches. Result: a " + ns + " × " + (npatch + 1) + " daylight-coefficient matrix. Done once per geometry, reused for every hour.", function (s) {
    run(S, ["oconv", "-f", "scene.rad", "skyrecv.rad"], { step: s, outfile: "rflux.oct" });
    run(S, ["rcontrib", "-fo+", "-ab", String(p.abmax), "-ad", String(p.ad_dc), "-lw", String(p.lw_dc), "-I+", "-y", String(ns), "-faf", "-c", "1",
      "-bn", "1", "-b", "0", "-m", "groundglow", "-f", "reinhartb.cal", "-p", "MF=" + p.mf + ",rNx=0,rNy=0,rNz=-1,Ux=0,Uy=1,Uz=0,RHS=+1", "-bn", "Nrbins", "-b", "rbin", "-m", "skyglow", "rflux.oct"],
      { stdin: g.txt, step: s, outfile: "dc.mtx" });
    s.cmd = "rfluxmtx -I+ -y " + ns + " -faf -ab " + p.abmax + " -ad " + p.ad_dc + " -lw " + p.lw_dc + " -c 1 - skyrecv.rad scene.rad > dc.mtx   runs:  " + s.cmd;
    var DC = readMatrix(S.fs.readFile("dc.mtx")), dcl = new Float32Array(DC.nr * DC.nc);
    for (var i = 0; i < dcl.length; i++) dcl[i] = luxOf(DC.data[i * 3], DC.data[i * 3 + 1], DC.data[i * 3 + 2]);
    s.extra.rows = DC.nr; s.extra.cols = DC.nc; s.extra.rays_est = ns * p.ad_dc;
    imgs.push({ step: "rfluxmtx_dc", label: "Daylight-coefficient matrix  (" + ns + " sensors × " + DC.nc + " patches, incl. ground)", kind: "matrix", data: dcl, nx: DC.nc, ny: DC.nr });
  });
  var DS = step("rcontrib_sun", "rcontrib", "Direct sun only: " + suns.n + " small sun sources, -ab 0, one shadow ray each per sensor. Fast but many sources.", function (s) {
    run(S, ["rcontrib", "-I+", "-y", String(ns), "-faf", "-ab", "0", "-dc", "1", "-dt", "0", "-dj", "0", "-M", "suns.mod", "scene_suns.oct"], { stdin: g.txt, step: s, outfile: "dcsun.mtx" });
    var M = readMatrix(S.fs.readFile("dcsun.mtx"));
    s.extra.rows = M.nr; s.extra.cols = M.nc; s.value = M;
  });

  step("dctimestep", "matrix", "Multiplies the coefficient matrix by the sky matrix: (sensors × patches) · (patches × 8760 hours). Linear algebra, no rays.", function (s) {
    run(S, ["dctimestep", "dc.mtx", "sky.smx"], { step: s, outfile: "annual_rgb.mtx" });
  });
  var E = step("rmtxop", "matrix", "Converts RGB irradiance to illuminance (lux) and writes plain numbers.", function (s) {
    run(S, ["rmtxop", "-ff", "-c", "47.4", "119.9", "11.6", "annual_rgb.mtx"], { step: s, outfile: "annual_lux.mtx" });
    var M = readMatrix(S.fs.readFile("annual_lux.mtx"));
    s.extra.rows = M.nr; s.extra.cols = M.nc; s.value = M;
    S.fs.remove("annual_rgb.mtx");
  });
  var Esun = step("sun_timestep", "matrix", "Same multiply for the direct-sun part, done in javascript: (sensors × suns) · (suns × 8760). The sun matrix has one patch per hour, so only that column of the sun coefficients is used.", function (s) {
    if (!DS) throw new Error("no direct-sun coefficients");
    var H = nh || (E ? E.nc : 8760), out = new Float32Array(ns * H), nsun = DS.nc;
    for (var h = 0; h < H; h++) {
      var list = sunCols[h]; if (!list) continue;
      for (var q = 0; q < list.length; q++) {
        var k = list[q][0] - 1; if (k < 0 || k >= nsun) continue;
        var r = list[q][1], gg = list[q][2], b = list[q][3];
        for (var i = 0; i < ns; i++) {
          var o = (i * nsun + k) * 3;
          out[i * H + h] += 179 * (0.265 * DS.data[o] * r + 0.670 * DS.data[o + 1] * gg + 0.065 * DS.data[o + 2] * b);
        }
      }
    }
    s.cmd = "javascript: Esun = 179 · (0.265 R + 0.670 G + 0.065 B) of dcsun · sun.smx";
    s.extra.rows = ns; s.extra.cols = H; s.value = { nr: ns, nc: H, data: out };
  });

  var SKY = null;
  step("metrics", "post", "Counts hours: DA = share of occupied hours above 300 lux; UDI = share in 100 to 3000 lux; sDA = share of floor with DA ≥ 50 %; ASE = share of floor with > 250 h of direct sun above 1000 lux. DA, UDI and mean lux use the sky matrix (gendaymtx -s, sun excluded); ASE uses the direct sun.", function (s) {
    if (!E) throw new Error("no annual illuminance");
    var H = E.nc, occ = new Uint8Array(H), nocc = 0, h, i;
    for (h = 0; h < H; h++) { var hod = h % 24; occ[h] = hod >= 8 && hod < 18 ? 1 : 0; nocc += occ[h]; }
    var DA = [], cDA = [], UA = [], US = [], UE = [], ASEh = [], ML = [];
    for (i = 0; i < ns; i++) {
      var a = 0, c = 0, ua = 0, us = 0, ue = 0, ase = 0, sum = 0;
      for (h = 0; h < H; h++) {
        if (!occ[h]) continue;
        var v = E.data[i * H + h];
        if (v >= 300) a++;
        c += Math.min(1, Math.max(0, v / 300));
        if (v >= 100 && v < 3000) ua++;
        if (v < 100) us++;
        if (v >= 3000) ue++;
        sum += v;
        if (Esun && Esun.data[i * H + h] > 1000) ase++;
      }
      DA.push(a / nocc * 100); cDA.push(c / nocc * 100); UA.push(ua / nocc * 100); US.push(us / nocc * 100); UE.push(ue / nocc * 100); ASEh.push(ase); ML.push(sum / nocc);
    }
    function mean(x) { return x.reduce(function (t, y) { return t + y; }, 0) / x.length; }
    var sDA = DA.filter(function (x) { return x >= 50; }).length / ns * 100, ASE = ASEh.filter(function (x) { return x > 250; }).length / ns * 100;
    s.extra.sDA_300_50 = sDA; s.extra.ASE_1000_250 = ASE; s.extra.mean_DA = mean(DA); s.extra.mean_UDI = mean(UA); s.extra.occupied_hours = nocc; s.extra.mean_lux_occupied = mean(ML);
    function grid(arr) { var o = []; for (var j = 0; j < g.gy; j++) o.push(arr.slice(j * g.gx, (j + 1) * g.gx)); return o; }
    [["DA", DA, "Daylight autonomy, % of occupied hours ≥ 300 lux"], ["cDA", cDA, "Continuous daylight autonomy, %"],
     ["UDI", UA, "Useful daylight illuminance 100 to 3000 lux, %"], ["UDI_low", US, "UDI too dark (< 100 lux), %"],
     ["UDI_high", UE, "UDI too bright (≥ 3000 lux), %"], ["ASE", ASEh, "Hours of direct sun > 1000 lux"],
     ["meanlux", ML, "Mean illuminance over occupied hours, lux"]].forEach(function (m) {
      imgs.push({ step: "metrics", key: m[0], label: m[2], kind: "grid", data: grid(m[1]), nx: g.gx, ny: g.gy });
    });
    var days = Math.floor(H / 24), tm = new Float32Array(24 * days);
    for (var d = 0; d < days; d++) for (var hh = 0; hh < 24; hh++) { var t = 0; for (i = 0; i < ns; i++) t += E.data[i * H + d * 24 + hh]; tm[hh * days + d] = t / ns; }
    imgs.push({ step: "metrics", key: "temporal", label: "Room-average illuminance through the year (day × hour), lux", kind: "matrix", data: tm, nx: days, ny: 24 });
    SKY = readMatrix(S.fs.readFile("sky.smx"));
    var noon = new Float32Array(SKY.nr * days);
    for (var r = 0; r < SKY.nr; r++) for (d = 0; d < days; d++) { var o = (r * SKY.nc + d * 24 + 12) * 3; noon[r * days + d] = (SKY.data[o] + SKY.data[o + 1] + SKY.data[o + 2]) / 3; }
    imgs.push({ step: "gendaymtx_sky", key: "sky_noon", label: "Sky matrix at 12:30 each day (patch × day), radiance", kind: "matrix", data: noon, nx: days, ny: SKY.nr });
  });

  step("brute_force_probe", "reference", "Reference: ONE hour done the slow way (gensky + rtrace -I on the same sensors). Multiply by the daylit hours of the year to see why the matrix method exists.", function (s) {
    S.fs.writeFile("sky1.rad", text(run(S, ["gensky", "6", "21", "12", "+s"])) + SKY_TAIL);
    run(S, ["oconv", "sky1.rad", "scene.rad"], { step: s, outfile: "scene_1h.oct" });
    var t0 = now();
    run(S, ["rtrace", "-h", "-I", "-w"].concat(amb(p, p.abmax), ["scene_1h.oct"]), { stdin: g.txt, step: s });
    var one = now() - t0;
    if (!SKY) SKY = readMatrix(S.fs.readFile("sky.smx"));
    var daylit = 0;
    for (var h = 0; h < SKY.nc; h++) { var t = 0; for (var r = 0; r < SKY.nr && !t; r++) { var o = (r * SKY.nc + h) * 3; t = SKY.data[o] + SKY.data[o + 1] + SKY.data[o + 2]; } if (t > 0) daylit++; }
    s.extra.one_hour_ms = one; s.extra.daylit_hours = daylit; s.extra.estimated_hour_by_hour_s = one * daylit / 1000;
  });
}

/* ============================================================== run manager */
var LIMITS = { mf: 2, mfsun: 6 };   /* memory: a sky matrix with MF 3 or 4 is 130 to 240 MB; use Local Radiance for those */

function normalize(p) {
  var q = { wx: 2, wz: 0.9, ww: 1.6, wh: 1.4, sky: 100, sun: 600, alt: 35, az: -25, skytype: "clear",
    rw: 0.6, rf: 0.3, rc: 0.8, sf: 0.08, tvis: 0.88,
    res: 160, abmax: 3, ad: 512, as: 128, aa: 0.15, ar: 64, lw: 1e-3, glare: true,
    gx: 8, gy: 10, wp: 0.8, mf: 1, mfsun: 4, ad_dc: 512, lw_dc: 1e-4, epw: "", label: "",
    do_pit: true, do_annual: true };
  Object.keys(q).forEach(function (k) { if (p && p[k] !== undefined && p[k] !== null) q[k] = p[k]; });
  ["wx", "wz", "ww", "wh", "sky", "sun", "alt", "az", "rw", "rf", "rc", "sf", "tvis", "aa", "lw", "wp", "lw_dc"].forEach(function (k) { q[k] = parseFloat(q[k]); });
  ["res", "abmax", "ad", "as", "ar", "gx", "gy", "mf", "mfsun", "ad_dc"].forEach(function (k) { q[k] = parseInt(q[k], 10); });
  q.glare = !!q.glare; q.do_pit = !!q.do_pit; q.do_annual = !!q.do_annual;
  q.mf = Math.max(1, Math.min(LIMITS.mf, q.mf)); q.mfsun = Math.max(1, Math.min(LIMITS.mfsun, q.mfsun));
  q.win = { x0: Math.max(0.02, q.wx - q.ww / 2), x1: Math.min(ROOM.x - 0.02, q.wx + q.ww / 2), z0: Math.max(0.02, q.wz), z1: Math.min(ROOM.z - 0.05, q.wz + q.wh) };
  q.win_area = (q.win.x1 - q.win.x0) * (q.win.z1 - q.win.z0);
  q.wwr = q.win_area / (ROOM.x * ROOM.z);
  return q;
}

function pad(n) { return ("0" + n).slice(-2); }
function stamp(d) { return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "-" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()); }
function isoLocal(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); }

function indexEntry(out) {
  var p = out.params, summary = {};
  out.pit.steps.forEach(function (s) { if (s.name === "workplane" || s.name === "evalglare") ["mean_lux", "dgp"].forEach(function (k) { if (s[k] !== undefined) summary[k] = s[k]; }); });
  out.annual.steps.forEach(function (s) { if (s.name === "metrics" || s.name === "brute_force_probe") ["sDA_300_50", "ASE_1000_250", "mean_DA", "mean_UDI", "estimated_hour_by_hour_s"].forEach(function (k) { if (s[k] !== undefined) summary[k] = s[k]; }); });
  var keep = {};
  ["wx", "wz", "ww", "wh", "wwr", "skytype", "sun", "alt", "az", "rw", "rf", "res", "abmax", "ad", "aa", "ar", "gx", "gy", "mf", "mfsun", "ad_dc"].forEach(function (k) { keep[k] = p[k]; });
  function light(s) { return { name: s.name, group: s.group, ms: s.ms, ok: s.ok }; }
  return { id: out.id, engine: out.engine, label: p.label, started: out.started, total_ms: out.total_ms, params: keep,
    pit: out.pit.steps.map(light), annual: out.annual.steps.map(light), summary: summary, weather: out.weather || "" };
}

function doRun(p, epw) {
  var d = new Date();
  var out = { id: stamp(d), engine: "browser", params: p, started: isoLocal(d), pit: { steps: [], imgs: [] }, annual: { steps: [], imgs: [] },
    machine: { platform: "browser, WebAssembly", cpu_count: (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 1, radiance: version + " (wasm32)" } };
  var t0 = now();
  if (p.do_pit) {
    try { pointInTime(p, new Section(), out.pit.steps, out.pit.imgs); }
    catch (e) { out.pit.error = String(e && e.stack ? e.stack : e).slice(-1500); }
  }
  if (p.do_annual) {
    try { annual(p, new Section(), out.annual.steps, out.annual.imgs, epw); }
    catch (e) { out.annual.error = String(e && e.stack ? e.stack : e).slice(-1500); }
    var w = out.annual.steps.filter(function (s) { return s.name === "weather"; })[0];
    if (w) out.weather = w.source || "";
  }
  out.total_ms = now() - t0;
  out.pit.total_ms = out.pit.steps.reduce(function (a, s) { return a + s.ms; }, 0);
  out.annual.total_ms = out.annual.steps.reduce(function (a, s) { return a + s.ms; }, 0);
  out.index = indexEntry(out);
  return out;
}

/* ============================================================== loading */
function load(base, fetcher) {
  var bytes = 0;
  return Promise.all(PROGS.map(function (name) {
    return fetcher(base + "bin/" + name + ".wasm?v=" + BUILD, "bin").then(function (buf) { bytes += buf.byteLength; return WebAssembly.compile(buf); }).then(function (m) { modules[name] = m; });
  }).concat(LIBS.map(function (name) {
    return fetcher(base + "lib/" + name + "?v=" + BUILD, "lib").then(function (buf) { bytes += buf.byteLength; libs[name] = new Uint8Array(buf); });
  }))).then(function () {
    var S = new Section();
    version = text(run(S, ["rpict", "-version"])).trim();
    return { version: version, bytes: bytes };
  });
}

if (IS_WORKER) {
  post = function (m) { self.postMessage(m); };
  self.onmessage = function (ev) {
    var m = ev.data || {};
    if (m.type === "init") {
      load(m.base || "../radiance/", function (url) {
        return fetch(url).then(function (r) { if (!r.ok) throw new Error(url + ": HTTP " + r.status); return r.arrayBuffer(); });
      }).then(function (info) { post({ type: "ready", version: info.version, bytes: info.bytes, limits: LIMITS }); },
        function (e) { post({ type: "error", message: String(e && e.message ? e.message : e) }); });
    } else if (m.type === "run") {
      try {
        var p = normalize(m.params || {});
        var out = doRun(p, m.epw || null);
        post({ type: "done", result: out });
      } catch (e) { post({ type: "failed", message: String(e && e.stack ? e.stack : e) }); }
    }
  };
} else if (typeof module !== "undefined") {
  module.exports = { load: load, normalize: normalize, doRun: doRun, syntheticWea: syntheticWea, reinhartSuns: reinhartSuns, readMatrix: readMatrix, readPicture: readPicture, setPost: function (f) { post = f; }, LIMITS: LIMITS };
}
