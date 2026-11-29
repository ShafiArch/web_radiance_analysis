/* Radiance Analysis: the page. Settings, the room drawing, the two engines (Radiance compiled
   to WebAssembly in a Web Worker, or your own Radiance through server.py), the panels, the
   charts and the run history. Browser runs are kept in this browser (IndexedDB). */
(function () {
  "use strict";
  var root = document.documentElement;
  function $(id) { return document.getElementById(id); }
  function q(s) { return document.querySelector(s); }
  function qa(s) { return [].slice.call(document.querySelectorAll(s)); }
  function el(tag, cls, txt) { var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
  function store(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} }
  function load(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  var fmtms = function (ms) { return ms >= 60000 ? (ms / 60000).toFixed(1) + " min" : ms >= 1000 ? (ms / 1000).toFixed(2) + " s" : ms.toFixed(1) + " ms"; };
  var fmtn = function (v) { return v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1) + "k" : (Math.abs(v) < 10 ? v.toFixed(1) : Math.round(v)).toString(); };
  var fmtint = function (v) { return Math.round(v).toLocaleString("en-US"); };
  var NONE = "·";

  function toast(msg) {
    var t = el("div", "toast", msg); document.body.appendChild(t);
    setTimeout(function () { t.classList.add("out"); }, 2600); setTimeout(function () { t.remove(); }, 3200);
  }

  /* ------------------------------------------------------------ themes */
  var tb = qa(".themes button");
  function markTheme() { tb.forEach(function (b) { b.setAttribute("aria-pressed", b.dataset.theme === root.dataset.theme ? "true" : "false"); }); }
  tb.forEach(function (b) {
    b.onclick = function () { root.dataset.theme = b.dataset.theme; markTheme(); store("site-theme", b.dataset.theme); redrawAll(); };
  });
  markTheme();

  /* ------------------------------------------------------------ settings */
  var IDS = ["wx", "wz", "ww", "wh", "tvis", "rw", "rf", "rc", "sf", "sky", "sun", "alt", "az", "res", "abmax", "ad", "as", "aa", "ar", "gx", "gy", "wp", "mf", "mfsun", "ad_dc"];
  var SKEY = "rat-settings-v1", P = {};
  var defaults = {};
  IDS.forEach(function (id) { defaults[id] = $(id).value; });
  function saveSettings() {
    var s = {}; IDS.forEach(function (id) { s[id] = $(id).value; });
    s.skytype = $("skytype").value; s.glare = $("glare").checked; s.do_pit = $("do_pit").checked; s.do_annual = $("do_annual").checked;
    s.show = qa("[data-show]").filter(function (b) { return b.getAttribute("aria-pressed") === "true"; }).map(function (b) { return b.dataset.show; });
    s.cmap = cmap(); s.exp = $("exp").value; s.engine = engineKind; s.localurl = $("localurl").value; s.epw = $("epw").value;
    store(SKEY, JSON.stringify(s));
  }
  function restoreSettings() {
    var s = null; try { s = JSON.parse(load(SKEY) || "null"); } catch (e) {}
    if (!s) return;
    IDS.forEach(function (id) { if (s[id] != null) $(id).value = s[id]; });
    if (s.skytype) $("skytype").value = s.skytype;
    ["glare", "do_pit", "do_annual"].forEach(function (k) { if (typeof s[k] === "boolean") $(k).checked = s[k]; });
    if (s.show) qa("[data-show]").forEach(function (b) { var on = s.show.indexOf(b.dataset.show) >= 0; b.setAttribute("aria-pressed", on ? "true" : "false"); document.body.classList.toggle(b.dataset.show, on); });
    if (s.cmap) qa("[data-cmap]").forEach(function (b) { b.setAttribute("aria-pressed", b.dataset.cmap === s.cmap ? "true" : "false"); });
    if (s.exp != null) { $("exp").value = s.exp; $("expv").textContent = s.exp; }
    if (s.localurl) $("localurl").value = s.localurl;
    if (s.engine) hadEngineChoice = true;
    if (s.engine === "local") engineKind = "local";
    savedEpw = s.epw || "";
  }
  function readParams() {
    IDS.forEach(function (id) { P[id] = parseFloat($(id).value); $(id + "v").textContent = $(id).value; });
    P.skytype = $("skytype").value; P.glare = $("glare").checked; P.do_pit = $("do_pit").checked; P.do_annual = $("do_annual").checked;
    P.label = $("label").value.trim();
    var x0 = Math.max(0.02, P.wx - P.ww / 2), x1 = Math.min(3.98, P.wx + P.ww / 2), z0 = Math.max(0.02, P.wz), z1 = Math.min(2.95, P.wz + P.wh);
    var area = Math.max(0, x1 - x0) * Math.max(0, z1 - z0);
    q("[data-wwr]").textContent = "Window " + (x1 - x0).toFixed(2) + " × " + (z1 - z0).toFixed(2) + " m, " + Math.round(area / 12 * 100) + " % of the south wall.";
    drawScene();
  }

  /* ------------------------------------------------------------ the room drawing */
  /* Seen from the north, above, looking south: the window wall is at the back, the sun comes
     from behind it and the patch it throws lands on the floor, as in the renders. */
  function drawScene() {
    var box = q("[data-scene]"); if (!box) return;
    var K = 0.62, TH = 32 * Math.PI / 180, ck = Math.cos(TH) * K, sk = Math.sin(TH) * K;
    function pr(x, y, z) { var d = 5 - y; return [(4 - x) + d * ck, -z - d * sk]; }
    var R = Math.PI / 180, alt = P.alt * R, az = P.az * R;
    var d = [-Math.sin(az) * Math.cos(alt), -Math.cos(az) * Math.cos(alt), Math.sin(alt)];
    var x0 = Math.max(0.02, P.wx - P.ww / 2), x1 = Math.min(3.98, P.wx + P.ww / 2), z0 = Math.max(0.02, P.wz), z1 = Math.min(2.95, P.wz + P.wh);
    var hasSun = (P.skytype === "clear" || P.skytype === "intermediate") && P.sun > 0 && d[1] < -0.01;
    var pts = [], parts = [];
    function f(v) { return v.toFixed(3); }
    function poly(list, cls) { parts.push('<polygon class="' + cls + '" points="' + list.map(function (p) { var a = pr(p[0], p[1], p[2]); pts.push(a); return f(a[0]) + "," + f(a[1]); }).join(" ") + '"/>'); }
    function line(a, b, cls) { var p = pr(a[0], a[1], a[2]), r = pr(b[0], b[1], b[2]); pts.push(p, r); parts.push('<line class="' + cls + '" x1="' + f(p[0]) + '" y1="' + f(p[1]) + '" x2="' + f(r[0]) + '" y2="' + f(r[1]) + '"/>'); }
    function dot(p, r, cls) { var a = pr(p[0], p[1], p[2]); pts.push(a); parts.push('<circle class="' + cls + '" cx="' + f(a[0]) + '" cy="' + f(a[1]) + '" r="' + r + '"/>'); }
    poly([[0, 0, 0], [4, 0, 0], [4, 5, 0], [0, 5, 0]], "face");
    poly([[0, 0, 0], [4, 0, 0], [4, 0, 3], [0, 0, 3]], "face");
    var patch = null;
    if (hasSun && d[2] > 0.01) {
      patch = [[x0, z0], [x1, z0], [x1, z1], [x0, z1]].map(function (w) { var t = w[1] / d[2]; return [Math.min(4, Math.max(0, w[0] - t * d[0])), Math.min(5, Math.max(0, -t * d[1])), 0]; });
      poly(patch, "win");
    }
    /* far (south) wall and the side edges solid, near (north) wall edges faint: we look through it */
    line([0, 0, 0], [4, 0, 0], "ln"); line([4, 0, 0], [4, 0, 3], "ln"); line([4, 0, 3], [0, 0, 3], "ln"); line([0, 0, 3], [0, 0, 0], "ln");
    line([0, 0, 0], [0, 5, 0], "ln"); line([4, 0, 0], [4, 5, 0], "ln"); line([0, 0, 3], [0, 5, 3], "ln"); line([4, 0, 3], [4, 5, 3], "ln");
    line([0, 5, 0], [4, 5, 0], "hid"); line([0, 5, 0], [0, 5, 3], "hid"); line([4, 5, 0], [4, 5, 3], "hid"); line([0, 5, 3], [4, 5, 3], "hid");
    poly([[x0, 0, z0], [x1, 0, z0], [x1, 0, z1], [x0, 0, z1]], "win");
    var gx = Math.round(P.gx), gy = Math.round(P.gy);
    for (var j = 0; j < gy; j++) for (var i = 0; i < gx; i++) dot([(i + 0.5) / gx * 4, (j + 0.5) / gy * 5, P.wp], 0.03, "pt");
    if (hasSun) {
      var wc = [(x0 + x1) / 2, 0, (z0 + z1) / 2], L = 2.4, s0 = [wc[0] + d[0] * L, wc[1] + d[1] * L, wc[2] + d[2] * L];
      line(s0, wc, "sun");
      if (patch) { var pc = [(patch[0][0] + patch[2][0]) / 2, (patch[0][1] + patch[2][1]) / 2, 0]; line(wc, pc, "sun"); }
      dot(s0, 0.13, "sundot");
    }
    line([2, 4.7, 1.5], [2, 3.95, 1.27], "ln"); dot([2, 4.7, 1.5], 0.075, "cam");
    var sl = pr(3.75, 0, 3), nl = pr(2, 5.25, 0), el2 = pr(4.3, 2.5, 0), wl = pr(-0.3, 2.5, 0);
    parts.push('<text x="' + f(sl[0]) + '" y="' + f(sl[1] - 0.12) + '" font-size="0.25" text-anchor="middle">S</text>' +
      '<text x="' + f(nl[0]) + '" y="' + f(nl[1] + 0.34) + '" font-size="0.25" text-anchor="middle">N</text>' +
      '<text x="' + f(el2[0] - 0.08) + '" y="' + f(el2[1] + 0.32) + '" font-size="0.25" text-anchor="end">E</text>' +
      '<text x="' + f(wl[0] + 0.08) + '" y="' + f(wl[1] + 0.32) + '" font-size="0.25" text-anchor="start">W</text>');
    var mx = Infinity, Mx = -Infinity, my = Infinity, My = -Infinity;
    pts.forEach(function (p) { mx = Math.min(mx, p[0]); Mx = Math.max(Mx, p[0]); my = Math.min(my, p[1]); My = Math.max(My, p[1]); });
    mx = Math.min(mx, 0.5 * (mx + Mx) - 3.6); Mx = Math.max(Mx, 0.5 * (mx + Mx) + 3.6);
    var pad = 0.4; mx -= pad; my -= pad; Mx += pad; My += pad + 0.45;
    box.innerHTML = '<svg viewBox="' + f(mx) + " " + f(my) + " " + f(Mx - mx) + " " + f(My - my) + '" role="img" aria-label="The test room seen from the north: window in the south wall, sensors at the workplane, the camera, and the sun">' + parts.join("") + "</svg>" +
      '<div class="cap">Room 4 × 5 × 3 m seen from the north · ' + gx * gy + " sensors at " + P.wp.toFixed(2) + " m" + (hasSun ? " · sun " + Math.round(P.alt) + "° up, " + Math.abs(Math.round(P.az)) + "° " + (P.az < 0 ? "east" : "west") + " of south" : " · no sun") + "</div>";
  }

  /* ------------------------------------------------------------ colour */
  function cssv(n) { return getComputedStyle(root).getPropertyValue(n).trim(); }
  var GROUPS = ["sky", "scene", "geometry", "rpict", "rtrace", "post", "rcontrib", "matrix", "reference"];
  var GNAME = { sky: "sky (formula)", scene: "scene (oconv)", geometry: "geometry rays", rpict: "rpict (image)", rtrace: "rtrace (sensors)", post: "post-processing", rcontrib: "rcontrib / rfluxmtx (matrix of rays)", matrix: "matrix algebra", reference: "reference probe" };
  function gcol(g) { return cssv("--c-" + g) || "#888"; }
  var RAD = [[27, 21, 96], [28, 95, 179], [32, 160, 138], [200, 198, 38], [224, 101, 31], [164, 19, 28]];
  function hexes(list) { return list.map(function (h) { return [1, 3, 5].map(function (i) { return parseInt(h.slice(i, i + 2), 16); }); }); }
  var SEQ = {   /* one hue, the accent, light to dark (dark to light on Night) */
    trace: hexes(["#fbeee8", "#f3cfc1", "#e7a990", "#d88063", "#c4512f", "#9a3c21", "#682613"]),
    clay: hexes(["#f7ebe3", "#ebcab9", "#dba48b", "#c77b5f", "#a8482a", "#81361f", "#572312"]),
    night: hexes(["#24100a", "#4a1d10", "#7a2d17", "#b5441f", "#ff6a3d", "#ff9d77", "#ffd5c4"])
  };
  function seq() { return SEQ[root.dataset.theme] || SEQ.trace; }
  function ramp(t, stops) { var f = Math.min(0.9999, Math.max(0, t)) * (stops.length - 1), k = Math.floor(f), u = f - k; return [0, 1, 2].map(function (c) { return Math.round(stops[k][c] * (1 - u) + stops[k + 1][c] * u); }); }
  function cmap() { var b = q('[data-cmap][aria-pressed="true"]'); return b ? b.dataset.cmap : "rad"; }
  function luxcol(t) { return ramp(t, cmap() === "rad" ? RAD : seq()); }
  function seqcol(t) { return ramp(t, seq()); }
  function grad(stops) { return "linear-gradient(90deg," + stops.map(function (c) { return "rgb(" + c + ")"; }).join(",") + ")"; }
  function tone(v) { var s = v * Math.pow(2, parseFloat($("exp").value)) / 20; return 255 * Math.pow(Math.min(1, Math.max(0, s / (1 + s) * 1.6)), 1 / 2.2); }
  function decode(d) {
    if (d instanceof Float32Array) return d;
    if (Array.isArray(d)) return Float32Array.from(d);
    var bin = atob(d), buf = new ArrayBuffer(bin.length), u8 = new Uint8Array(buf);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new Float32Array(buf);
  }

  /* ------------------------------------------------------------ tooltip */
  var tipEl = $("tip");
  function tip(e, html) { tipEl.style.display = "block"; tipEl.innerHTML = html; var x = e.clientX + 14, y = e.clientY + 14, w = tipEl.offsetWidth, h = tipEl.offsetHeight; if (x + w > innerWidth - 8) x = e.clientX - w - 14; if (y + h > innerHeight - 8) y = e.clientY - h - 14; tipEl.style.left = x + "px"; tipEl.style.top = y + "px"; }
  function hideTip() { tipEl.style.display = "none"; }
  function nb(s) { return String(s).replace(/(^|[\s(])-(\w)/g, "$1\u2011$2"); }
  function escx(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }

  /* ------------------------------------------------------------ panels */
  var EXPL = { DA: "Daylight autonomy: of the occupied hours (8 to 18), how many had at least 300 lux at this sensor from the sky.", cDA: "Like DA, but an hour at 150 lux counts as half an hour instead of zero.", UDI: "Share of occupied hours in the comfortable band 100 to 3000 lux.", UDI_low: "Share of occupied hours below 100 lux: too dark.", UDI_high: "Share of occupied hours at 3000 lux or more: probably glare or overheating.", ASE: "Hours in which direct sun alone gave more than 1000 lux here. LM-83 flags a sensor above 250 h.", meanlux: "Plain average of daylight illuminance over occupied hours.", temporal: "Each column is one day, each row one hour: the whole year of room-average illuminance in one picture.", sky_noon: "One column per day: the brightness of every sky patch at 12:30. This is what multiplies the coefficient matrix." };
  var hiddenPanels = []; try { hiddenPanels = JSON.parse(load("rat_hidden") || "[]"); } catch (e) {}
  function hidePanel(sec, key, node) { if (hiddenPanels.indexOf(key) < 0) hiddenPanels.push(key); store("rat_hidden", JSON.stringify(hiddenPanels)); node.classList.add("hidden"); hiddenList(sec); }

  function panel(sec, img, step, num) {
    var key = sec + ":" + img.step + (img.key ? ":" + img.key : "");
    var node = el("div", "vp" + (/_delta$|^specular$/.test(img.step) ? " delta" : "")); node.dataset.key = key;
    if (hiddenPanels.indexOf(key) >= 0) node.classList.add("hidden");
    var pic = el("div", "pic"), cv = el("canvas"); cv.setAttribute("role", "img"); cv.setAttribute("aria-label", img.label);
    var x = el("button", "x", "×"); x.type = "button"; x.title = "Hide this panel"; x.setAttribute("aria-label", "Hide " + img.label);
    x.onclick = function () { hidePanel(sec, key, node); };
    pic.appendChild(cv); pic.appendChild(x); node.appendChild(pic);
    var meta = el("div", "meta"), cap = el("div", "cap");
    meta.appendChild(el("span", "n", String(num).padStart(2, "0")));
    cap.appendChild(el("h3", null, nb(img.label)));
    var time = el("div", "time");
    if (step) {
      var dot = el("span", "dot"); dot.style.background = gcol(step.group); time.appendChild(dot);
      time.appendChild(document.createTextNode("computation time ")); time.appendChild(el("b", null, fmtms(step.ms)));
      if (!step.ok) time.appendChild(el("span", "err", " · failed"));
    } else time.textContent = "derived from the panels before it, no extra Radiance time";
    cap.appendChild(time);
    var vals = el("div", "vals"); cap.appendChild(vals);
    var leg = el("div", "legend"); leg.style.display = "none"; leg.appendChild(el("span", "lo")); leg.appendChild(el("div", "bar")); leg.appendChild(el("span", "hi")); cap.appendChild(leg);
    if (step) {
      cap.appendChild(el("div", "exp", img.key && EXPL[img.key] ? EXPL[img.key] : step.explain));
      cap.appendChild(el("div", "cmd", step.cmd));
      if (!step.ok) cap.appendChild(el("div", "err", step.err));
    }
    meta.appendChild(cap); node.appendChild(meta);
    node._img = img; node._cv = cv; node._cap = cap;
    drawPanel(node);
    return node;
  }

  function textPanel(sec, s, num) {
    var key = sec + ":" + s.name, node = el("div", "vp textonly"); node.dataset.key = key;
    if (hiddenPanels.indexOf(key) >= 0) node.classList.add("hidden");
    var card = el("div", "card"); card.style.setProperty("--k", gcol(s.group));
    var meta = el("div", "meta"); meta.style.marginTop = "0";
    meta.appendChild(el("span", "n", String(num).padStart(2, "0")));
    var cap = el("div", "cap");
    cap.appendChild(el("h3", null, s.name));
    var time = el("div", "time"), dot = el("span", "dot"); dot.style.background = gcol(s.group); time.appendChild(dot);
    time.appendChild(document.createTextNode("computation time ")); time.appendChild(el("b", null, fmtms(s.ms)));
    if (!s.ok) time.appendChild(el("span", "err", " · failed"));
    cap.appendChild(time);
    var ex = Object.keys(s).filter(function (k) { return ["name", "group", "cmd", "ms", "ok", "err", "explain"].indexOf(k) < 0; })
      .map(function (k) { var v = s[k]; return k + ": " + (typeof v === "number" ? (Math.abs(v) < 1 ? v.toFixed(3) : fmtn(v)) : v); }).join(" · ");
    if (ex) cap.appendChild(el("div", "vals", ex));
    cap.appendChild(el("div", "exp", s.explain));
    cap.appendChild(el("div", "cmd", s.cmd));
    if (!s.ok) cap.appendChild(el("div", "err", s.err));
    meta.appendChild(cap); card.appendChild(meta); node.appendChild(card);
    var x = el("button", "x", "×"); x.type = "button"; x.title = "Hide this panel"; x.style.top = "0"; x.style.right = "0"; x.style.background = "var(--shade)"; x.style.color = "var(--ink)";
    x.onclick = function () { hidePanel(sec, key, node); }; node.appendChild(x);
    return node;
  }

  function drawPanel(node) {
    var img = node._img, cv = node._cv, ctx = cv.getContext("2d"), vals = node._cap.querySelector(".vals"), leg = node._cap.querySelector(".legend");
    cv.classList.toggle("sq", img.nx === img.ny && img.kind !== "grid");
    if (img.kind === "grid") {
      var nx = img.nx, ny = img.ny, C = 48; cv.width = nx * C; cv.height = ny * C; cv.classList.add("smooth"); cv.style.aspectRatio = nx + "/" + ny;
      var mx = 0, mn = 1e30, sum = 0; img.data.forEach(function (r) { r.forEach(function (v) { mx = Math.max(mx, v); mn = Math.min(mn, v); sum += v; }); });
      var isPct = /%/.test(img.label), isHours = /^Hours/.test(img.label), isLux = !isPct && !isHours && /lux/i.test(img.label);
      var tOf = function (v) { return isLux ? (mx > 10 ? Math.log10(Math.max(v, 10) / 10) / Math.log10(Math.max(mx, 11) / 10) : 0) : isPct ? v / 100 : (mx > 0 ? v / mx : 0); };
      ctx.font = "600 " + Math.round(C * 0.3) + "px Archivo, system-ui, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.lineJoin = "round";
      for (var j = 0; j < ny; j++) for (var i = 0; i < nx; i++) {
        var v = img.data[j][i], c = isLux ? luxcol(tOf(v)) : seqcol(tOf(v)), x = i * C, y = (ny - 1 - j) * C;
        ctx.fillStyle = "rgb(" + c + ")"; ctx.fillRect(x, y, C, C);
        ctx.strokeStyle = "rgba(0,0,0,.28)"; ctx.lineWidth = 1; ctx.strokeRect(x + 0.5, y + 0.5, C - 1, C - 1);
        var txt = fmtn(v); ctx.lineWidth = 3; ctx.strokeStyle = "rgba(0,0,0,.55)"; ctx.strokeText(txt, x + C / 2, y + C / 2); ctx.fillStyle = "#fff"; ctx.fillText(txt, x + C / 2, y + C / 2);
      }
      var unit = isLux ? " lux" : isPct ? " %" : isHours ? " h" : "";
      vals.textContent = nx + " × " + ny + " sensors · min " + fmtn(mn) + " · mean " + fmtn(sum / (nx * ny)) + " · max " + fmtn(mx) + unit + " · window wall at the bottom";
      leg.style.display = "flex"; leg.querySelector(".lo").textContent = isLux ? "10 lux" : isPct ? "0 %" : "0"; leg.querySelector(".hi").textContent = isLux ? fmtn(mx) + " lux (log)" : isPct ? "100 %" : fmtn(mx) + unit;
      leg.querySelector(".bar").style.background = grad(isLux && cmap() === "rad" ? RAD : seq());
      cv.onmousemove = function (e) { var r = cv.getBoundingClientRect(), i = Math.floor((e.clientX - r.left) / r.width * nx), j = ny - 1 - Math.floor((e.clientY - r.top) / r.height * ny); if (img.data[j] && img.data[j][i] !== undefined) tip(e, "<b>" + fmtn(img.data[j][i]) + unit + "</b> · sensor x" + (i + 1) + " y" + (j + 1)); };
      cv.onmouseleave = hideTip; return;
    }
    var arr = img._f || (img._f = decode(img.data)), w = img.nx, h = img.ny; cv.width = w; cv.height = h;
    var id = ctx.createImageData(w, h), k;
    if (img.kind === "matrix") {
      cv.classList.add("smooth"); cv.style.aspectRatio = Math.max(1.2, Math.min(4, w / h)) + "/1";
      var mx2 = 0, mn2 = 1e30; for (k = 0; k < arr.length; k++) { if (arr[k] > mx2) mx2 = arr[k]; if (arr[k] < mn2) mn2 = arr[k]; }
      var lg = mx2 > 0 && mx2 / Math.max(mn2, 1e-9) > 100, st = seq();
      for (var jj = 0; jj < h; jj++) for (var ii = 0; ii < w; ii++) {
        var vv = arr[jj * w + ii], tt = lg ? (Math.log10(Math.max(vv, mx2 / 1e4)) - Math.log10(mx2 / 1e4)) / 4 : (mx2 > 0 ? vv / mx2 : 0), cc = ramp(tt, st), o = (jj * w + ii) * 4;
        id.data[o] = cc[0]; id.data[o + 1] = cc[1]; id.data[o + 2] = cc[2]; id.data[o + 3] = 255;
      }
      ctx.putImageData(id, 0, 0);
      vals.textContent = h + " rows × " + w + " columns · max " + mx2.toPrecision(3) + (lg ? " · log colour scale" : "");
      leg.style.display = "flex"; leg.querySelector(".lo").textContent = lg ? "≤ max/10⁴" : "0"; leg.querySelector(".hi").textContent = mx2.toPrecision(3); leg.querySelector(".bar").style.background = grad(st);
      cv.onmousemove = function (e) { var r = cv.getBoundingClientRect(), i = Math.floor((e.clientX - r.left) / r.width * w), j = Math.floor((e.clientY - r.top) / r.height * h); if (i >= 0 && j >= 0 && i < w && j < h) tip(e, "<b>" + arr[j * w + i].toPrecision(4) + "</b> · row " + (j + 1) + ", column " + (i + 1)); };
      cv.onmouseleave = hideTip; return;
    }
    var lum = 0;
    for (k = 0; k < w * h; k++) {
      var o2 = k * 4;
      if (img.kind === "rgb01") { id.data[o2] = arr[k * 3] * 255; id.data[o2 + 1] = arr[k * 3 + 1] * 255; id.data[o2 + 2] = arr[k * 3 + 2] * 255; }
      else { id.data[o2] = tone(arr[k * 3]); id.data[o2 + 1] = tone(arr[k * 3 + 1]); id.data[o2 + 2] = tone(arr[k * 3 + 2]); lum += 179 * (0.265 * arr[k * 3] + 0.670 * arr[k * 3 + 1] + 0.065 * arr[k * 3 + 2]); }
      id.data[o2 + 3] = 255;
    }
    ctx.putImageData(id, 0, 0);
    if (img.kind === "hdr") {
      vals.textContent = w + " × " + h + " px · mean luminance " + fmtn(lum / (w * h)) + " cd/m²";
      cv.onmousemove = function (e) { var r = cv.getBoundingClientRect(), i = Math.floor((e.clientX - r.left) / r.width * w), j = Math.floor((e.clientY - r.top) / r.height * h), qq = (j * w + i) * 3; if (i >= 0 && j >= 0 && i < w && j < h) tip(e, "<b>" + fmtn(179 * (0.265 * arr[qq] + 0.670 * arr[qq + 1] + 0.065 * arr[qq + 2])) + " cd/m²</b>"); };
      cv.onmouseleave = hideTip;
    }
  }

  function hiddenList(sec) {
    var box = $(sec === "pit" ? "pit_hidden" : "ann_hidden"); box.innerHTML = "";
    var mine = hiddenPanels.filter(function (k) { return k.indexOf(sec + ":") === 0; });
    if (!mine.length) return;
    box.appendChild(el("span", null, "Hidden panels:"));
    mine.forEach(function (k) {
      var b = el("button", "chip", "+ " + k.split(":").slice(1).join(" ")); b.type = "button";
      b.onclick = function () { hiddenPanels = hiddenPanels.filter(function (x) { return x !== k; }); store("rat_hidden", JSON.stringify(hiddenPanels)); qa('.vp[data-key="' + k + '"]').forEach(function (n) { n.classList.remove("hidden"); }); hiddenList(sec); };
      box.appendChild(b);
    });
  }

  /* ------------------------------------------------------------ showing a run */
  var current = null;
  var SECS = [["pit", "pit_grid", "pit_err", "pit_sum"], ["annual", "ann_grid", "ann_err", "ann_sum"]];
  function renderSection(r, sec) {
    var spec = SECS.filter(function (s) { return s[0] === sec; })[0], grid = $(spec[1]); grid.innerHTML = "";
    var R = r[sec] || { steps: [], imgs: [] }, byStep = {}, num = 0;
    (R.imgs || []).forEach(function (img) { (byStep[img.step] = byStep[img.step] || []).push(img); });
    R.steps.forEach(function (s) {
      var imgs = byStep[s.name] || [];
      if (imgs.length) {
        imgs.forEach(function (img) { grid.appendChild(panel(sec, img, s, ++num)); });
        if (s.name === "direct_glossy" && byStep.specular) byStep.specular.forEach(function (img) { grid.appendChild(panel(sec, img, null, ++num)); });
        if (/^ab\d+$/.test(s.name) && byStep[s.name + "_delta"]) byStep[s.name + "_delta"].forEach(function (img) { grid.appendChild(panel(sec, img, null, ++num)); });
        return;
      }
      grid.appendChild(textPanel(sec, s, ++num));
    });
    if (!R.steps.length) grid.appendChild(el("p", "empty", r.running ? "Waiting for the first step" : sec === "pit" ? "Point in time was not part of this run." : "Annual was not part of this run."));
    $(spec[2]).textContent = R.error || "";
    $(spec[3]).textContent = R.steps.length ? R.steps.length + " steps · " + fmtms(R.steps.reduce(function (a, s) { return a + s.ms; }, 0)) + (r.running ? " so far" : "") : (r.running ? "Waiting" : "Not run");
    hiddenList(sec);
    if (sec === "annual") annualStats(r);
  }
  function annualStats(r) {
    var steps = (r.annual && r.annual.steps) || [], box = $("ann_stats"); box.innerHTML = "";
    var m = steps.filter(function (s) { return s.name === "metrics"; })[0], bf = steps.filter(function (s) { return s.name === "brute_force_probe"; })[0], w = steps.filter(function (s) { return s.name === "weather"; })[0];
    if (!m || !m.ok) return;
    var st = el("div", "stats");
    function stat(v, l) { var d = el("div", "stat"); d.appendChild(el("b", null, v)); d.appendChild(el("span", null, l)); st.appendChild(d); }
    stat(m.sDA_300_50.toFixed(0) + " %", "sDA 300/50"); stat(m.ASE_1000_250.toFixed(0) + " %", "ASE 1000/250"); stat(m.mean_DA.toFixed(0) + " %", "mean DA (sky)"); stat(m.mean_UDI.toFixed(0) + " %", "mean UDI (sky)"); stat(fmtint(m.mean_lux_occupied), "mean lux, occupied 8 to 18");
    if (bf && bf.ok) { stat(fmtms((r.annual.total_ms != null ? r.annual.total_ms : steps.reduce(function (a, s) { return a + s.ms; }, 0))), "whole annual workflow"); stat((bf.estimated_hour_by_hour_s / 60).toFixed(1) + " min", "hour by hour instead (" + bf.daylit_hours + " daylit h × " + fmtms(bf.one_hour_ms) + ")"); }
    box.appendChild(st);
    if (w && /SYNTHETIC/.test(w.source || "")) box.appendChild(el("p", "warnline", "Weather is a synthetic year: shapes are realistic, numbers are not a real climate. Choose an .epw under Annual settings for real data."));
    else if (w && w.source) box.appendChild(el("p", "histnote", "Weather: " + w.source));
  }
  function showRun(r) {
    current = r;
    renderSection(r, "pit"); renderSection(r, "annual");
    var m = r.machine || {};
    $("time_sum").textContent = (r.total_ms ? "total " + fmtms(r.total_ms) + " · " : "") + (r.engine === "local" ? "your Radiance, " : "this browser, ") + shortVersion(m.radiance) + (r.engine === "local" ? "" : " in WebAssembly") + (m.cpu_count ? " · " + m.cpu_count + " CPUs" : "");
    drawCharts();
  }

  /* ------------------------------------------------------------ charts */
  function roundBar(x, y, w, h, rr) {           /* square at the baseline, rounded at the data end */
    rr = Math.min(rr, w / 2, h / 2);
    if (w <= 0) return "";
    return "M" + x + "," + y + "h" + (w - rr) + "a" + rr + "," + rr + " 0 0 1 " + rr + "," + rr + "v" + (h - 2 * rr) + "a" + rr + "," + rr + " 0 0 1 " + (-rr) + "," + rr + "h" + (-(w - rr)) + "z";
  }
  function barChart(box, steps) {
    box.innerHTML = "";
    if (!steps || !steps.length) { box.appendChild(el("p", "none", "No data yet.")); return; }
    var W = 560, rowH = 22, L = 132, Rm = 74, H = steps.length * rowH + 30, bh = 12;
    var mx = Math.max.apply(null, steps.map(function (s) { return s.ms; }).concat([1])), top = Math.max(1, Math.ceil(Math.log10(mx * 1.05)));
    var lx = function (v) { return L + Math.max(0, Math.log10(Math.max(v, 1))) / top * (W - L - Rm); };
    var s = '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Time per step, log scale">';
    for (var e = 0; e <= top; e++) { var v = Math.pow(10, e), gx = lx(v); s += '<line class="gl" x1="' + gx + '" x2="' + gx + '" y1="2" y2="' + (H - 22) + '"/><text x="' + gx + '" y="' + (H - 7) + '" text-anchor="middle">' + fmtms(v).replace(".0 ms", " ms").replace(".00 s", " s") + "</text>"; }
    steps.forEach(function (st, i) {
      var y = 6 + i * rowH, x1 = lx(st.ms), w = Math.max(2, x1 - L);
      s += '<g class="row" tabindex="0" data-i="' + i + '"><rect class="hit" x="0" y="' + (y - 2) + '" width="' + W + '" height="' + rowH + '"/>' +
        '<text class="lab" x="' + (L - 8) + '" y="' + (y + 10) + '" text-anchor="end">' + escx(st.name) + "</text>" +
        '<path class="mk" d="' + roundBar(L, y + 1, w, bh, 4) + '" fill="' + gcol(st.group) + '"/>' +
        '<text x="' + (L + w + 6) + '" y="' + (y + 10) + '">' + fmtms(st.ms) + (st.ok === false ? " failed" : "") + "</text></g>";
    });
    s += '<line class="ax" x1="' + L + '" x2="' + L + '" y1="2" y2="' + (H - 22) + '"/></svg>';
    box.innerHTML = s;
    box.querySelectorAll("g.row").forEach(function (g) {
      var st = steps[+g.dataset.i], show = function (e) { tip(e, "<b>" + fmtms(st.ms) + "</b> · " + escx(st.name) + "<br>" + escx(GNAME[st.group] || st.group)); };
      g.onmousemove = show; g.onmouseleave = hideTip;
      g.onfocus = function () { var r = g.getBoundingClientRect(); show({ clientX: r.left + 140, clientY: r.top }); }; g.onblur = hideTip;
    });
  }
  function stackChart(box, runs, sec) {
    box.innerHTML = "";
    var rows = runs.filter(function (r) { return r[sec] && r[sec].length; });
    if (!rows.length) { box.appendChild(el("p", "none", "No runs yet.")); return; }
    var W = 560, rowH = 26, L = 132, Rm = 74, H = rows.length * rowH + 30, bh = 14;
    var tot = rows.map(function (r) { return r[sec].reduce(function (a, s) { return a + s.ms; }, 0); }), mx = Math.max.apply(null, tot.concat([1]));
    var sx = function (v) { return L + v / mx * (W - L - Rm); };
    var s = '<svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Time per run, split by step">';
    for (var k = 0; k <= 4; k++) { var v = mx * k / 4, gx = sx(v); s += '<line class="gl" x1="' + gx + '" x2="' + gx + '" y1="2" y2="' + (H - 22) + '"/><text x="' + gx + '" y="' + (H - 7) + '" text-anchor="middle">' + (k ? fmtms(v) : "0") + "</text>"; }
    rows.forEach(function (r, i) {
      var y = 6 + i * rowH, acc = 0, name = (r.label || r.id.slice(9).replace(/(\d\d)(\d\d)(\d\d)/, "$1:$2:$3")).slice(0, 16) + (r.engine === "local" ? " · local" : "");
      s += '<text class="lab" x="' + (L - 8) + '" y="' + (y + 11) + '" text-anchor="end">' + escx(name) + "</text>";
      r[sec].forEach(function (st, j) {
        var x0 = sx(acc), x1 = sx(acc + st.ms), last = j === r[sec].length - 1;
        if (x1 - x0 > 0.5) {
          var w = Math.max(1, x1 - x0 - (last ? 0 : 2));
          s += '<g class="row" tabindex="-1" data-r="' + i + '" data-s="' + j + '"><rect class="hit" x="' + x0 + '" y="' + (y - 3) + '" width="' + Math.max(3, x1 - x0) + '" height="' + rowH + '"/>' +
            (last ? '<path class="mk" d="' + roundBar(x0, y, w, bh, 4) + '" fill="' + gcol(st.group) + '"/>' : '<rect class="mk" x="' + x0 + '" y="' + y + '" width="' + w + '" height="' + bh + '" fill="' + gcol(st.group) + '"/>') + "</g>";
        }
        acc += st.ms;
      });
      s += '<text x="' + (sx(acc) + 6) + '" y="' + (y + 11) + '">' + fmtms(acc) + "</text>";
    });
    s += '<line class="ax" x1="' + L + '" x2="' + L + '" y1="2" y2="' + (H - 22) + '"/></svg>';
    box.innerHTML = s;
    box.querySelectorAll("g.row").forEach(function (g) {
      var r = rows[+g.dataset.r], st = r[sec][+g.dataset.s], t = tot[+g.dataset.r];
      g.onmousemove = function (e) { tip(e, "<b>" + fmtms(st.ms) + "</b> of " + fmtms(t) + " · " + escx(st.name) + "<br>" + escx(r.label || r.id) + " · " + escx(r.engine || "browser") + " · " + escx(GNAME[st.group] || st.group)); };
      g.onmouseleave = hideTip;
    });
  }
  function drawCharts() {
    var present = {};
    (current ? (current.pit.steps || []).concat(current.annual.steps || []) : []).forEach(function (s) { present[s.group] = 1; });
    hist.forEach(function (h) { (h.pit || []).concat(h.annual || []).forEach(function (s) { present[s.group] = 1; }); });
    var keys = $("keys"); keys.innerHTML = "";
    GROUPS.filter(function (g) { return present[g]; }).forEach(function (g) { var sp = el("span", null, GNAME[g]); sp.style.setProperty("--k", gcol(g)); keys.appendChild(sp); });
    barChart($("ch_pit"), current ? current.pit.steps : null); barChart($("ch_ann"), current ? current.annual.steps : null);
    var rows = selected.size ? hist.filter(function (h) { return selected.has(uid(h)); }) : hist.slice(-12);
    stackChart($("ch_pit_runs"), rows, "pit"); stackChart($("ch_ann_runs"), rows, "annual");
  }

  /* ------------------------------------------------------------ run history (IndexedDB for browser runs) */
  var DB = (function () {
    var dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise(function (res, rej) {
        if (!window.indexedDB) return rej(new Error("no IndexedDB"));
        var r = indexedDB.open("radiance-analysis", 1);
        r.onupgradeneeded = function () { var d = r.result; d.createObjectStore("runs", { keyPath: "id" }); d.createObjectStore("index", { keyPath: "id" }); d.createObjectStore("files"); };
        r.onsuccess = function () { res(r.result); }; r.onerror = function () { rej(r.error); };
      });
      return dbp;
    }
    function tx(store, mode, fn) { return open().then(function (d) { return new Promise(function (res, rej) { var t = d.transaction(store, mode), s = t.objectStore(store), out = fn(s); t.oncomplete = function () { res(out && out.result !== undefined ? out.result : out); }; t.onerror = function () { rej(t.error); }; t.onabort = function () { rej(t.error); }; }); }); }
    return {
      putRun: function (r) { return tx("runs", "readwrite", function (s) { return s.put(r); }).then(function () { return tx("index", "readwrite", function (s) { return s.put(r.index); }); }); },
      getRun: function (id) { return tx("runs", "readonly", function (s) { return s.get(id); }); },
      del: function (id) { return tx("runs", "readwrite", function (s) { return s.delete(id); }).then(function () { return tx("index", "readwrite", function (s) { return s.delete(id); }); }); },
      index: function () { return tx("index", "readonly", function (s) { return s.getAll(); }); },
      putFile: function (k, v) { return tx("files", "readwrite", function (s) { return s.put(v, k); }); },
      getFile: function (k) { return tx("files", "readonly", function (s) { return s.get(k); }); }
    };
  })();

  var hist = [], selected = new Set();
  function uid(h) { return (h.engine || "browser") + ":" + h.id; }
  function loadHist() {
    var parts = [DB.index().catch(function () { return []; })];
    if (local.ok) parts.push(fetch(local.url + "/history").then(function (r) { return r.json(); }).catch(function () { return []; }));
    return Promise.all(parts).then(function (lists) {
      var all = [];
      (lists[0] || []).forEach(function (h) { h.engine = "browser"; all.push(h); });
      (lists[1] || []).forEach(function (h) { h.engine = "local"; all.push(h); });
      all.sort(function (a, b) { return (a.started || a.id) < (b.started || b.id) ? -1 : 1; });
      hist = all; drawHist(); drawCharts();
    });
  }
  function drawHist() {
    var tb = $("hist").querySelector("tbody"); tb.innerHTML = "";
    hist.slice().reverse().forEach(function (h) {
      var tr = el("tr"); if (current && uid(current) === uid(h)) tr.classList.add("sel");
      var p = h.params || {}, s = h.summary || {}, ptot = (h.pit || []).reduce(function (a, x) { return a + x.ms; }, 0), atot = (h.annual || []).reduce(function (a, x) { return a + x.ms; }, 0);
      function td(txt, cls) { var c = el("td", cls, txt); tr.appendChild(c); return c; }
      var cb = el("input"); cb.type = "checkbox"; cb.checked = selected.has(uid(h)); cb.setAttribute("aria-label", "Compare run " + h.id);
      td("", "l").appendChild(cb);
      td(h.id, "l");
      td("", "l").appendChild(el("span", "eng" + (h.engine === "local" ? " local" : ""), h.engine === "local" ? "local" : "browser"));
      td(h.label || "", "l");
      td(p.wwr != null ? (p.wwr * 100).toFixed(0) + " %" : NONE); td(p.alt != null ? p.alt + "/" + p.az : NONE); td(p.abmax != null ? p.abmax : NONE); td(p.ad != null ? p.ad : NONE); td(p.aa != null ? p.aa : NONE); td(p.res != null ? p.res : NONE);
      td(p.gx ? p.gx * p.gy : NONE); td(p.mf != null ? p.mf + "/" + p.mfsun : NONE);
      td(s.mean_lux !== undefined ? fmtn(s.mean_lux) : NONE); td(s.dgp !== undefined ? s.dgp.toFixed(2) : NONE); td(s.sDA_300_50 !== undefined ? s.sDA_300_50.toFixed(0) + " %" : NONE); td(s.ASE_1000_250 !== undefined ? s.ASE_1000_250.toFixed(0) + " %" : NONE);
      td(ptot ? fmtms(ptot) : NONE); td(atot ? fmtms(atot) : NONE); td("").appendChild(el("b", null, fmtms(h.total_ms || 0))); td(s.estimated_hour_by_hour_s ? (s.estimated_hour_by_hour_s / 60).toFixed(1) + " min" : NONE);
      var del = el("button", "del", "Delete"); del.type = "button"; del.title = "Delete this run"; td("").appendChild(del);
      cb.onchange = function (e) { if (e.target.checked) selected.add(uid(h)); else selected.delete(uid(h)); drawCharts(); };
      cb.onclick = function (e) { e.stopPropagation(); };
      del.onclick = function (e) {
        e.stopPropagation(); if (!confirm("Delete run " + h.id + " (" + h.engine + ")?")) return;
        (h.engine === "local" ? fetch(local.url + "/delete", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: h.id }) }) : DB.del(h.id)).then(loadHist, function () { toast("Could not delete that run."); });
      };
      tr.onclick = function () { openRun(h); };
      tb.appendChild(tr);
    });
    var nb = hist.filter(function (h) { return h.engine !== "local"; }).length, nl = hist.length - nb;
    $("hist_sum").textContent = hist.length ? hist.length + (hist.length === 1 ? " run saved" : " runs saved") + (nl ? " (" + nb + " browser, " + nl + " local)" : "") : "No runs yet";
    $("histnote").textContent = "Browser runs are kept in this browser" + (local.ok ? "; local runs are in " + (local.status && local.status.runs_dir ? local.status.runs_dir : "runs/") + " with every intermediate file" : "") + ". Click a row to show its panels; tick rows to compare only those in the charts.";
  }
  function openRun(h) {
    var p = h.engine === "local" ? fetch(local.url + "/run/" + encodeURIComponent(h.id)).then(function (r) { return r.json(); }) : DB.getRun(h.id);
    p.then(function (r) { if (!r || r.ok === false) throw new Error("missing"); r.engine = h.engine; showRun(r); drawHist(); window.scrollTo({ top: q(".tool").offsetTop - 50, behavior: "smooth" }); },
      function () { toast(h.engine === "local" ? "That run is not on the server any more (or server.py is not running)." : "That run could not be read."); });
  }

  /* ------------------------------------------------------------ engines */
  var engineKind = "browser", worker = null, browser = { ready: false, version: "", limits: { mf: 2, mfsun: 6 }, error: "" };
  var local = { url: "http://localhost:8765", ok: false, status: null, error: "" };
  var running = null, savedEpw = "", hadEngineChoice = false;

  function shortVersion(v) { var m = /^RADIANCE\s+(\S+)/i.exec(v || ""); return m ? "Radiance " + m[1] : (v || "Radiance"); }
  function setStatus(txt, bad) { var s = q("[data-status]"); s.textContent = txt; s.classList.toggle("bad", !!bad); }
  function note(html, bad) { var n = q("[data-enginenote]"); n.innerHTML = html; n.classList.toggle("bad", !!bad); }
  function refreshEngineUI() {
    qa("[data-engine]").forEach(function (b) { b.setAttribute("aria-pressed", b.dataset.engine === engineKind ? "true" : "false"); });
    q("[data-localurl]").classList.toggle("on", engineKind === "local");
    var runBtn = $("run");
    if (engineKind === "browser") {
      if (browser.error) { note('<span class="bad">' + escx(browser.error) + "</span>", true); setStatus("Radiance could not load", true); }
      else if (browser.ready) { note("<b>" + escx(shortVersion(browser.version)) + "</b> from LBNL, compiled to WebAssembly, runs in this tab. Steps run one after another on one core."); setStatus(shortVersion(browser.version) + " in this browser"); }
      else { note("Loading the Radiance programs (about 2.5 MB, once)"); setStatus("Loading Radiance"); }
      runBtn.disabled = !browser.ready && !running;
      setLimits(browser.limits.mf, browser.limits.mfsun);
    } else {
      if (local.ok) { var st = local.status; note("<b>" + escx(shortVersion(st.version)) + "</b> on this computer through server.py, " + st.cpu + " CPUs, every intermediate file kept in runs/." + (st.optional_missing && st.optional_missing.length ? " Optional missing: " + escx(st.optional_missing.join(", ")) + "." : "")); setStatus("Local " + shortVersion(st.version)); }
      else if (local.error) { note('<span class="bad">' + local.error + "</span>", true); setStatus("Local Radiance not connected", true); }
      else { note("Start <code>python server.py</code> on this computer, then Connect."); setStatus("Local Radiance"); }
      runBtn.disabled = !local.ok && !running;
      setLimits(4, 6);
    }
    fillEpwSelect();
  }
  function setLimits(mfMax, sunMax) {
    var mf = $("mf"), ms = $("mfsun");
    mf.max = mfMax; ms.max = sunMax;
    if (+mf.value > mfMax) mf.value = mfMax;
    if (+ms.value > sunMax) ms.value = sunMax;
    q("[data-mfhint]").textContent = engineKind === "browser" ? "In the browser the sky subdivision stops at MF " + mfMax + ": MF 3 and 4 make sky matrices of 130 to 240 MB. Use Local Radiance for those." : "";
    q("[data-mfhint]").classList.toggle("warn", false);
    readParams();
  }

  function startWorker() {
    browser.ready = false; browser.error = "";
    if (location.protocol === "file:") { browser.error = "Open this page from a web server (GitHub Pages, or python server.py) to run Radiance in the browser; browsers do not load WebAssembly from files."; refreshEngineUI(); return; }
    try { worker = new Worker("assets/engine.js?v=1"); }
    catch (e) { browser.error = "This browser cannot start the Radiance worker: " + e.message; refreshEngineUI(); return; }
    worker.onmessage = onWorker;
    worker.onerror = function (e) { browser.error = "The Radiance worker stopped: " + (e.message || "unknown error"); if (running && running.kind === "browser") finishRun(null, browser.error); refreshEngineUI(); };
    worker.postMessage({ type: "init", base: "../radiance/" });
    refreshEngineUI();
  }
  function onWorker(ev) {
    var m = ev.data || {};
    if (m.type === "ready") { browser.ready = true; browser.version = m.version; if (m.limits) browser.limits = m.limits; refreshEngineUI(); }
    else if (m.type === "error") { browser.error = "Radiance could not load: " + m.message; refreshEngineUI(); }
    else if (!running || running.kind !== "browser") return;
    else if (m.type === "progress") { running.stepName = m.name; running.sec = m.sec; tick(); }
    else if (m.type === "step") {
      var R = running.partial[m.sec]; R.steps.push(m.step); (m.imgs || []).forEach(function (i) { R.imgs.push(i); });
      running.done++; renderSection(running.partial, m.sec); tick();
    }
    else if (m.type === "done") finishRun(m.result);
    else if (m.type === "failed") finishRun(null, m.message);
  }

  function connectLocal(quiet) {
    var url = $("localurl").value.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//.test(url)) url = "http://" + url;
    local.url = url; local.error = "";
    if (!quiet) note("Connecting to " + escx(url));
    return fetch(url + "/status", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (st) {
      local.status = st;
      if (!st.ok) { local.ok = false; local.error = "server.py is running, but these Radiance commands are not on PATH: " + escx(st.missing.join(", ")) + ". Add the Radiance bin folder to PATH and restart server.py."; }
      else local.ok = true;
      refreshEngineUI(); saveSettings(); return loadHist();
    }, function () {
      local.ok = false;
      local.error = quiet ? "" : "No answer from " + escx(url) + ". Start <code>python server.py</code> on this computer. If it is running, your browser may block the page from talking to it: open <a href=\"" + escx(url) + "\">" + escx(url) + "</a> instead, the server serves this page too.";
      refreshEngineUI();
    });
  }
  qa("[data-engine]").forEach(function (b) {
    b.onclick = function () {
      if (running) { toast("Wait for the current run, or stop it first."); return; }
      engineKind = b.dataset.engine; saveSettings(); refreshEngineUI();
      if (engineKind === "local" && !local.ok) connectLocal(false);
    };
  });
  q("[data-connect]").onclick = function () { connectLocal(false); };
  $("localurl").addEventListener("keydown", function (e) { if (e.key === "Enter") connectLocal(false); });

  /* ------------------------------------------------------------ weather files */
  var epwUpload = null;
  function fillEpwSelect() {
    var sel = $("epw"), keep = sel.value || savedEpw;
    sel.innerHTML = "";
    function opt(v, t) { var o = el("option", null, t); o.value = v; sel.appendChild(o); }
    opt("", "Synthetic year (no EPW)");
    if (epwUpload) opt("upload", "Chosen file: " + epwUpload.name);
    if (engineKind === "local" && local.ok && local.status && local.status.epw_files) local.status.epw_files.forEach(function (f) { opt("server:" + f, "Next to server.py: " + f); });
    sel.value = [].some.call(sel.options, function (o) { return o.value === keep; }) ? keep : "";
  }
  $("epwfile").onchange = function (e) {
    var f = e.target.files && e.target.files[0]; if (!f) return;
    var rd = new FileReader();
    rd.onload = function () {
      var txt = String(rd.result || "");
      if (!/^LOCATION,/i.test(txt.trim())) { toast("That file does not look like an EPW (it should start with LOCATION)."); return; }
      epwUpload = { name: f.name, text: txt };
      DB.putFile("epw", epwUpload).catch(function () {});
      q("[data-epwname]").textContent = f.name + " · " + (txt.length / 1e6).toFixed(1) + " MB";
      savedEpw = "upload"; fillEpwSelect(); $("epw").value = "upload"; saveSettings();
    };
    rd.readAsText(f);
  };
  $("epw").onchange = function () { savedEpw = $("epw").value; saveSettings(); };

  /* ------------------------------------------------------------ running */
  function expectedSteps(p) { var n = 0; if (p.do_pit) n += 6 + p.abmax + 1 + (p.glare ? 2 : 0); if (p.do_annual) n += 11; return Math.max(1, n); }
  function tick() {
    if (!running) return;
    var s = (performance.now() - running.t0) / 1000, pr = q("[data-progress]");
    pr.innerHTML = "";
    pr.appendChild(el("b", null, running.kind === "browser" ? (running.stepName ? "Running " + running.stepName : "Starting") : "Running on your Radiance"));
    pr.appendChild(document.createTextNode(" · " + s.toFixed(0) + " s" + (running.kind === "browser" ? " · " + running.done + " of " + running.total + " steps" : "")));
    var m = q("[data-meter]"); m.classList.add("on");
    m.firstElementChild.style.width = (running.kind === "browser" ? Math.min(100, running.done / running.total * 100) : Math.min(95, s / Math.max(5, running.estimate) * 100)) + "%";
  }
  function runSim() {
    if (running) { stopRun(); return; }
    readParams();
    if (!P.do_pit && !P.do_annual) { toast("Tick point in time, annual or both."); return; }
    var params = {}; Object.keys(P).forEach(function (k) { params[k] = P[k]; });
    var choice = $("epw").value, epw = null;
    if (choice === "upload" && epwUpload) epw = epwUpload;
    var t0 = performance.now();
    running = { kind: engineKind, t0: t0, done: 0, total: expectedSteps(params), stepName: "", estimate: estimateLocal(params),
      partial: { id: "", engine: engineKind, running: true, params: params, pit: { steps: [], imgs: [] }, annual: { steps: [], imgs: [] }, machine: {} } };
    running.timer = setInterval(tick, 500);
    var b = $("run"); b.textContent = "Stop"; b.classList.remove("primary"); b.disabled = false;
    current = running.partial;
    renderSection(running.partial, "pit"); renderSection(running.partial, "annual"); $("ann_stats").innerHTML = "";
    tick();
    if (engineKind === "browser") {
      worker.postMessage({ type: "run", params: params, epw: epw });
    } else {
      if (choice.indexOf("server:") === 0) params.epw = choice.slice(7);
      else if (epw) { params.epw_text = epw.text; params.epw_name = epw.name; }
      var ac = new AbortController(); running.abort = ac;
      fetch(local.url + "/run", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params), signal: ac.signal })
        .then(function (r) { return r.json(); })
        .then(function (r) { if (r.ok === false) throw new Error(r.error); r.engine = "local"; finishRun(r); },
          function (e) { if (e && e.name === "AbortError") return; finishRun(null, "Local run failed: " + (e && e.message ? e.message : e)); });
    }
  }
  function estimateLocal(p) { var last = hist.filter(function (h) { return h.engine === "local"; }).pop(); return last ? last.total_ms / 1000 : 20; }
  function stopRun() {
    if (!running) return;
    if (running.kind === "browser") { worker.terminate(); worker = null; startWorker(); }
    else if (running.abort) running.abort.abort();
    finishRun(null, running.kind === "browser" ? "Stopped. The finished steps stay on screen; they are not saved." : "Stopped waiting. server.py keeps going and the run will appear in the history when it is done.");
  }
  function finishRun(r, err) {
    if (!running) return;
    clearInterval(running.timer);
    var kind = running.kind, partial = running.partial; running = null;
    var b = $("run"); b.textContent = "Run simulation"; b.classList.add("primary");
    q("[data-meter]").classList.remove("on");
    var pr = q("[data-progress]"); pr.innerHTML = "";
    refreshEngineUI();
    if (!r) {
      pr.appendChild(el("span", "bad", err || "The run failed."));
      partial.running = false; current = partial; renderSection(partial, "pit"); renderSection(partial, "annual");
      return;
    }
    pr.appendChild(el("b", null, "Done in " + fmtms(r.total_ms)));
    pr.appendChild(document.createTextNode(" · saved as " + r.id + (kind === "local" ? " in runs/" : " in this browser")));
    var save = kind === "browser" ? DB.putRun(r).catch(function (e) { toast("Could not keep the run in this browser: " + (e && e.message ? e.message : e)); }) : Promise.resolve();
    showRun(r); leadNow(r);
    save.then(loadHist).then(function () { drawHist(); });
  }
  function leadNow(r) {
    var n = q("[data-now]"); if (!n) return;
    var bits = [], s = r.index ? r.index.summary : {};
    s = s || {};
    if (s.dgp !== undefined) bits.push("DGP " + s.dgp.toFixed(2));
    if (s.mean_lux !== undefined) bits.push(fmtint(s.mean_lux) + " lux on the workplane");
    if (s.sDA_300_50 !== undefined) bits.push("sDA " + s.sDA_300_50.toFixed(0) + " %");
    if (s.ASE_1000_250 !== undefined) bits.push("ASE " + s.ASE_1000_250.toFixed(0) + " %");
    n.innerHTML = ""; n.appendChild(el("b", null, "Last run " + fmtms(r.total_ms) + (r.engine === "local" ? " on your Radiance" : " in this browser")));
    n.appendChild(el("span", null, bits.join(" · ")));
  }
  $("run").onclick = runSim;

  /* ------------------------------------------------------------ wiring */
  IDS.forEach(function (id) { $(id).addEventListener("input", function () { readParams(); saveSettings(); }); });
  ["skytype", "glare", "do_pit", "do_annual"].forEach(function (id) { $(id).addEventListener("change", function () { readParams(); saveSettings(); }); });
  qa("[data-show]").forEach(function (b) {
    b.onclick = function () { var on = b.getAttribute("aria-pressed") !== "true"; b.setAttribute("aria-pressed", on ? "true" : "false"); document.body.classList.toggle(b.dataset.show, on); saveSettings(); };
  });
  qa("[data-cmap]").forEach(function (b) {
    b.onclick = function () { qa("[data-cmap]").forEach(function (o) { o.setAttribute("aria-pressed", o === b ? "true" : "false"); }); qa(".vp").forEach(function (n) { if (n._img && n._img.kind === "grid") drawPanel(n); }); saveSettings(); };
  });
  $("exp").oninput = function () { $("expv").textContent = $("exp").value; qa(".vp").forEach(function (n) { if (n._img && n._img.kind === "hdr") drawPanel(n); }); saveSettings(); };
  qa(".block > .head button").forEach(function (h) {
    h.onclick = function () { var b = h.closest(".block"); b.classList.toggle("closed"); var open = !b.classList.contains("closed"); h.setAttribute("aria-expanded", open ? "true" : "false"); h.querySelector(".tog").textContent = open ? "Collapse" : "Expand"; };
  });
  $("selall").onchange = function (e) { selected = e.target.checked ? new Set(hist.map(uid)) : new Set(); drawHist(); drawCharts(); };
  q("[data-reset]").onclick = function () {
    IDS.forEach(function (id) { $(id).value = defaults[id]; });
    $("skytype").value = "clear"; $("glare").checked = true; $("do_pit").checked = true; $("do_annual").checked = true;
    hiddenPanels = []; store("rat_hidden", "[]"); qa(".vp.hidden").forEach(function (n) { n.classList.remove("hidden"); }); hiddenList("pit"); hiddenList("annual");
    refreshEngineUI(); readParams(); saveSettings(); toast("Settings reset.");
  };
  function redrawAll() { qa(".vp").forEach(function (n) { if (n._img) drawPanel(n); }); if (current) showRun(current); else drawCharts(); drawScene(); }

  $("exportjson").onclick = function () {
    if (!current || current.running) { toast("Show a finished run first."); return; }
    var c = JSON.parse(JSON.stringify(current, function (k, v) { return v instanceof Float32Array ? "(binary omitted)" : v; }));
    ["pit", "annual"].forEach(function (s) { c[s].imgs = (c[s].imgs || []).map(function (i) { var o = {}; for (var k in i) o[k] = i[k]; if (i.kind !== "grid") o.data = "(binary omitted" + (current.engine === "local" ? ", see the runs folder" : "") + ")"; return o; }); });
    download(current.id + "_" + (current.engine || "browser") + ".json", JSON.stringify(c, null, 1), "application/json");
  };
  $("exportcsv").onclick = function () {
    if (!hist.length) { toast("No runs yet."); return; }
    var names = [];
    hist.forEach(function (h) { (h.pit || []).forEach(function (s) { if (names.indexOf("pit_" + s.name) < 0) names.push("pit_" + s.name); }); (h.annual || []).forEach(function (s) { if (names.indexOf("annual_" + s.name) < 0) names.push("annual_" + s.name); }); });
    var head = ["id", "engine", "label", "weather", "wwr", "alt", "az", "abmax", "ad", "aa", "ar", "res", "sensors", "mf", "mfsun", "ad_dc", "mean_lux", "dgp", "sDA", "ASE", "total_ms"].concat(names.map(function (n) { return n + "_ms"; }));
    var rows = hist.map(function (h) {
      var t = {}, p = h.params || {}, s = h.summary || {};
      (h.pit || []).forEach(function (x) { t["pit_" + x.name] = x.ms; }); (h.annual || []).forEach(function (x) { t["annual_" + x.name] = x.ms; });
      var cells = [h.id, h.engine, h.label || "", h.weather || "", p.wwr, p.alt, p.az, p.abmax, p.ad, p.aa, p.ar, p.res, p.gx * p.gy, p.mf, p.mfsun, p.ad_dc, s.mean_lux, s.dgp, s.sDA_300_50, s.ASE_1000_250, h.total_ms].concat(names.map(function (n) { return t[n]; }));
      return cells.map(function (v) { v = v == null ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(",");
    });
    download("radiance_timings.csv", [head.join(",")].concat(rows).join("\n"), "text/csv");
  };
  function download(name, text, type) { var a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: type })); a.download = name; document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500); }

  /* ------------------------------------------------------------ start */
  restoreSettings();
  readParams();
  DB.getFile("epw").then(function (f) { if (f && f.text) { epwUpload = f; q("[data-epwname]").textContent = f.name + " · " + (f.text.length / 1e6).toFixed(1) + " MB"; fillEpwSelect(); } }).catch(function () {});
  startWorker();
  refreshEngineUI();
  /* served by server.py itself? then the local engine is this same address */
  if (/^https?:$/.test(location.protocol) && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) {
    fetch("status", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (st) {
      if (st && st.engine === "local") { $("localurl").value = location.origin; if (!hadEngineChoice) engineKind = "local"; connectLocal(true); }
      else if (engineKind === "local") connectLocal(true);
    }).catch(function () { if (engineKind === "local") connectLocal(true); });
  } else if (engineKind === "local") connectLocal(true);
  loadHist().then(function () {
    var lastB = hist.filter(function (h) { return h.engine !== "local"; }).pop();
    if (lastB && !current) DB.getRun(lastB.id).then(function (r) { if (r && !current) { r.engine = "browser"; showRun(r); leadNow(r); drawHist(); } });
  });
  drawCharts();
})();
