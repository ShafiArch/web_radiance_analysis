#!/usr/bin/env python3
"""
Radiance Analysis Tool, local engine.

    python server.py              then open  http://localhost:8765

Runs YOUR Radiance installation on a fixed test room (4 x 5 x 3 m, one window
in the south wall) and times every step of two workflows:

  Point in time : gensky -> oconv -> rtrace geometry -> rpict -ab 0..N ->
                  rtrace -I workplane -> fisheye rpict -> evalglare
  Annual        : epw2wea (or a synthetic year) -> gendaymtx (sky + sun) ->
                  oconv -> rfluxmtx daylight-coefficient matrix ->
                  rcontrib direct-sun matrix -> dctimestep -> rmtxop ->
                  annual metrics (DA, cDA, UDI, sDA, ASE)

The same page works two ways. Opened from GitHub Pages it runs Radiance compiled
to WebAssembly inside the browser. With this server running it can also send the
runs to your own Radiance (choose "Local Radiance" in the page). This server also
serves the page itself, so http://localhost:8765 works offline.

Every run is written to runs/<id>/ (parameters, timings, every intermediate
file, and a results.json) so the numbers can be reproduced by hand.

Needs: Python 3.8+, numpy. Radiance on PATH (the page tells you what is missing).
Optional: an .epw weather file (drop it next to this script, or pick one in the
page); without one a clearly labelled synthetic year is used. The synthetic year
is made with the same generator as the browser engine, so runs can be compared.

Environment: RAT_PORT (default 8765), RAT_ORIGINS (extra web origins allowed to
use this server, comma separated, or * for any).
"""
import os, sys, json, time, shutil, subprocess, base64, math, datetime, traceback, io, glob, mimetypes
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
import numpy as np

PORT = int(os.environ.get("RAT_PORT", "8765"))
HERE = os.path.dirname(os.path.abspath(__file__))
RUNS = os.path.join(HERE, "runs")
os.makedirs(RUNS, exist_ok=True)
ROOM = dict(x=4.0, y=5.0, z=3.0)
NEEDED = ["oconv", "rpict", "rtrace", "rcontrib", "rfluxmtx", "gensky", "gendaymtx", "dctimestep", "rmtxop", "vwrays", "pvalue"]
OPTIONAL = ["evalglare", "epw2wea", "pfilt"]
ORIGINS = ["https://shafiarch.github.io"] + [o.strip() for o in os.environ.get("RAT_ORIGINS", "").split(",") if o.strip()]
STATIC = {"index.html", "assets", "radiance"}
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("text/javascript", ".js")

# ============================================================== plumbing
class Step:
    """One timed Radiance command (or a python step). Collected into a run log."""
    def __init__(self, log, name, group, explain=""):
        self.log, self.name, self.group, self.explain = log, name, group, explain
        self.cmd, self.ms, self.ok, self.err, self.extra = "", 0.0, True, "", {}
    def __enter__(self):
        self.t0 = time.perf_counter(); return self
    def __exit__(self, et, ev, tb):
        self.ms = (time.perf_counter() - self.t0) * 1000
        if ev is not None:
            self.ok, self.err = False, str(ev)
        self.log.append(dict(name=self.name, group=self.group, cmd=self.cmd, ms=self.ms, ok=self.ok, err=self.err,
                             explain=self.explain, **self.extra))
        return True  # swallow: the pipeline keeps going and the panel shows the error

def run(cmd, stdin=None, cwd=None, step=None, outfile=None, timeout=3600):
    """Run one command; returns stdout bytes. Records the command line on the step."""
    if step is not None:
        step.cmd = (step.cmd + "  |  " if step.cmd else "") + " ".join(cmd) + (f" > {outfile}" if outfile else "")
    with open(os.path.join(cwd, outfile), "wb") if outfile else io.BytesIO() as fo:
        p = subprocess.run(cmd, input=stdin, stdout=fo if outfile else subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd, timeout=timeout)
        if p.returncode != 0:
            raise RuntimeError(f"{' '.join(cmd)}\n{p.stderr.decode(errors='replace')[-2000:]}")
        return b"" if outfile else p.stdout

def b64(a):
    return base64.b64encode(np.ascontiguousarray(a, dtype=np.float32).tobytes()).decode()

def pvalue_floats(hdr_path, cwd):
    out = subprocess.run(["pvalue", "-h", "-H", "-df", "-o", hdr_path], capture_output=True, cwd=cwd).stdout
    return np.frombuffer(out, dtype=np.float32).reshape(-1, 3)

def read_matrix(path):
    """Read a Radiance matrix (ascii, float or double, with header) into (rows, cols, ncomp)."""
    raw = open(path, "rb").read()
    i = raw.index(b"\n\n"); head, body = raw[:i].decode(errors="replace"), raw[i + 2:]
    meta = {}
    for ln in head.splitlines():
        if "=" in ln:
            k, v = ln.split("=", 1); meta[k.strip()] = v.strip()
    nr, nc, ncomp = int(meta["NROWS"]), int(meta["NCOLS"]), int(meta.get("NCOMP", 3))
    fmt = meta.get("FORMAT", "ascii")
    if fmt == "float": vals = np.frombuffer(body, dtype=np.float32)
    elif fmt == "double": vals = np.frombuffer(body, dtype=np.float64)
    else: vals = np.array(body.decode(errors="replace").split(), dtype=np.float64)
    return vals[: nr * nc * ncomp].reshape(nr, nc, ncomp).astype(np.float64)

# ============================================================== scene
def scene_text(p, spec_on=True):
    w = p["win"]; X, Y, Z = ROOM["x"], ROOM["y"], ROOM["z"]
    rw, rf, rc, sf = p["rw"], p["rf"], p["rc"], (p["sf"] if spec_on else 0.0)
    x0, x1, z0, z1 = w["x0"], w["x1"], w["z0"], w["z1"]
    return f"""# Radiance Analysis Tool, test room, generated {datetime.datetime.now().isoformat(timespec='seconds')}
void plastic wall 0 0 5 {rw} {rw} {rw} 0 0
void plastic floor 0 0 5 {rf} {rf} {rf} {sf} 0
void plastic ceiling 0 0 5 {rc} {rc} {rc} 0 0
void plastic ground 0 0 5 0.2 0.2 0.2 0 0
void glass win 0 0 3 {p['tvis']} {p['tvis']} {p['tvis']}

floor polygon floor 0 0 12  0 0 0  {X} 0 0  {X} {Y} 0  0 {Y} 0
ceiling polygon ceiling 0 0 12  0 0 {Z}  0 {Y} {Z}  {X} {Y} {Z}  {X} 0 {Z}
wall polygon north 0 0 12  0 {Y} 0  0 {Y} {Z}  {X} {Y} {Z}  {X} {Y} 0
wall polygon west 0 0 12  0 0 0  0 {Y} 0  0 {Y} {Z}  0 0 {Z}
wall polygon east 0 0 12  {X} 0 0  {X} 0 {Z}  {X} {Y} {Z}  {X} {Y} 0
wall polygon south_below 0 0 12  0 0 0  0 0 {z0}  {X} 0 {z0}  {X} 0 0
wall polygon south_above 0 0 12  0 0 {z1}  0 0 {Z}  {X} 0 {Z}  {X} 0 {z1}
wall polygon south_left  0 0 12  0 0 {z0}  0 0 {z1}  {x0} 0 {z1}  {x0} 0 {z0}
wall polygon south_right 0 0 12  {x1} 0 {z0}  {x1} 0 {z1}  {X} 0 {z1}  {X} 0 {z0}
win polygon window 0 0 12  {x0} 0 {z0}  {x1} 0 {z0}  {x1} 0 {z1}  {x0} 0 {z1}
ground polygon outside 0 0 12  -40 -60 0  44 -60 0  44 0 0  -40 0 0
"""

SKY_TAIL = """
skyfunc glow sky_glow 0 0 4 1 1 1 0
sky_glow source sky 0 0 4 0 0 1 180
skyfunc glow ground_glow 0 0 4 1 1 1 0
ground_glow source ground 0 0 4 0 0 -1 180
"""

def amb(p, ab):
    return ["-ab", str(ab), "-ad", str(p["ad"]), "-as", str(p["as"]), "-aa", str(p["aa"]), "-ar", str(p["ar"]), "-lw", str(p["lw"])]

def view(p, fish=False):
    if fish:
        return ["-vta", "-vp", "2", "4.5", "1.2", "-vd", "0", "-1", "0", "-vu", "0", "0", "1", "-vh", "180", "-vv", "180"]
    return ["-vtv", "-vp", "2", "4.7", "1.5", "-vd", "0", "-1", "-0.3", "-vu", "0", "0", "1", "-vh", "70", "-vv", "55"]

def sensor_grid(p):
    gx, gy = int(p["gx"]), int(p["gy"])
    pts = [((i + .5) / gx * ROOM["x"], (j + .5) / gy * ROOM["y"], p["wp"]) for j in range(gy) for i in range(gx)]
    txt = "\n".join(f"{x:.4f} {y:.4f} {z:.3f} 0 0 1" for x, y, z in pts) + "\n"
    return gx, gy, txt

def lux_of(rgb):
    return 179.0 * (0.265 * rgb[..., 0] + 0.670 * rgb[..., 1] + 0.065 * rgb[..., 2])

# ============================================================== point in time
def point_in_time(p, d, log, imgs):
    X, Y = ROOM["x"], ROOM["y"]
    with Step(log, "gensky", "sky", "Makes the sky: a formula, not a simulation. Instant.") as s:
        R = p["sun"] * math.sin(math.radians(p["alt"]))
        flag = {"clear": "+s", "intermediate": "+i", "overcast": "-c", "uniform": "-u"}[p["skytype"]]
        cmd = ["gensky", "-ang", str(p["alt"]), str(p["az"]), flag, "-B", str(p["sky"])] + (["-R", f"{R:.2f}"] if flag in ("+s", "+i") else [])
        sky = run(cmd, cwd=d, step=s).decode() + SKY_TAIL
        open(os.path.join(d, "sky.rad"), "w").write(sky)
    open(os.path.join(d, "scene.rad"), "w").write(scene_text(p, True))
    open(os.path.join(d, "scene_matte.rad"), "w").write(scene_text(p, False))
    with Step(log, "oconv", "scene", "Packs the surfaces into an octree so rays can find what they hit quickly.") as s:
        run(["oconv", "sky.rad", "scene.rad"], cwd=d, step=s, outfile="scene.oct")
        run(["oconv", "sky.rad", "scene_matte.rad"], cwd=d, step=s, outfile="scene_matte.oct")
        s.extra["bytes"] = os.path.getsize(os.path.join(d, "scene.oct"))

    N = int(p["res"]); va = view(p)
    dims = run(["vwrays", "-d", "-x", str(N), "-y", str(int(N * 3 / 4))] + va, cwd=d).split()
    nx, ny = int(dims[1]), int(dims[3])
    rays = run(["vwrays", "-ff", "-x", str(nx), "-y", str(ny)] + va, cwd=d)
    for opt, name, label, nc, exp in (("-oL", "distance", "Nearest hit: distance", 1, "Each pixel fires one ray and reports how far it travelled. Pure geometry, no light."),
                                      ("-on", "normal", "Nearest hit: surface normal", 3, "Same rays, reporting which way the surface faces. Still no light.")):
        with Step(log, name, "geometry", exp) as s:
            out = run(["rtrace", "-ff", "-h", opt, "scene.oct"], stdin=rays, cwd=d, step=s)
            s.cmd = f"vwrays -ff -x {nx} -y {ny} {' '.join(va)}  |  " + s.cmd
            a = np.frombuffer(out, dtype=np.float32).reshape(ny, nx, nc)
            a = np.repeat(np.sqrt(np.clip(a / (a.max() or 1), 0, 1)), 3, axis=2) if nc == 1 else a * 0.5 + 0.5
            imgs.append(dict(step=name, label=label, kind="rgb01", data=b64(a), nx=nx, ny=ny))

    def rpict(ab, oct, name, label, explain, extra_view=None, nxx=nx, nyy=ny):
        with Step(log, name, "rpict", explain) as s:
            cmd = ["rpict", "-x", str(nxx), "-y", str(nyy), "-ps", "1", "-pj", "0.7", "-dj", "0.7", "-ds", ".05", "-dt", ".05", "-dc", ".75", "-dr", "1"] + (extra_view or va) + amb(p, ab) + [oct]
            run(cmd, cwd=d, step=s, outfile=f"{name}.hdr")
            a = pvalue_floats(f"{name}.hdr", d).reshape(nyy, nxx, 3)
            s.extra["mean_cd"] = float(lux_of(a).mean())
            imgs.append(dict(step=name, label=label, kind="hdr", data=b64(a), nx=nxx, ny=nyy))
            return a
    d0m = rpict(0, "scene_matte.oct", "direct", "Direct only  (-ab 0, matte floor)", "Shadow rays to the sun only. The sky is a glow, so it gives no direct light: walls stay black.")
    d0 = rpict(0, "scene.oct", "direct_glossy", "Direct + floor specular  (-ab 0)", "Same, but the floor is glossy: one deterministic mirror ray adds the window reflection.")
    if d0m is not None and d0 is not None:
        imgs.append(dict(step="specular", label="Specular term alone (difference of the two)", kind="hdr", data=b64(np.clip(d0 - d0m, 0, None)), nx=nx, ny=ny))
    prev = d0
    for ab in range(1, int(p["abmax"]) + 1):
        a = rpict(ab, "scene.oct", f"ab{ab}", f"Ambient, {ab} bounce{'s' if ab > 1 else ''}  (-ab {ab})",
                  "Rays are sprayed over the hemisphere at each hit, and the spray repeats once per bounce. This is where the time goes." if ab == 1 else "One more level of spraying. Watch how much the image, and the time, still change.")
        if a is not None and prev is not None:
            imgs.append(dict(step=f"ab{ab}_delta", label=f"What bounce {ab} added", kind="hdr", data=b64(np.clip(a - prev, 0, None)), nx=nx, ny=ny))
        prev = a if a is not None else prev

    gx, gy, pts = sensor_grid(p)
    with Step(log, "workplane", "rtrace", "rtrace -I: one ray question per sensor, asking for irradiance instead of a pixel. Same engine as rpict.") as s:
        out = run(["rtrace", "-h", "-I", "-w"] + amb(p, p["abmax"]) + ["scene.oct"], stdin=pts.encode(), cwd=d, step=s)
        open(os.path.join(d, "workplane.txt"), "wb").write(out)
        v = np.array([[float(x) for x in ln.split()] for ln in out.decode().strip().splitlines()])
        lux = lux_of(v).reshape(gy, gx)
        s.extra.update(mean_lux=float(lux.mean()), min_lux=float(lux.min()), max_lux=float(lux.max()), n_sensors=gx * gy)
        imgs.append(dict(step="workplane", label=f"Workplane illuminance at {p['wp']} m, lux  (rtrace -I, -ab {p['abmax']})", kind="grid", data=lux.tolist(), nx=gx, ny=gy))

    if p["glare"]:
        fn = int(p["res"]); fv = view(p, True)
        rpict(int(p["abmax"]), "scene.oct", "fisheye", "Fisheye luminance view for glare  (-vta 180°)", "A 180° view from a seated eye, needed by evalglare. Same cost as a normal render of the same size.", extra_view=fv, nxx=fn, nyy=fn)
        if shutil.which("evalglare"):
            with Step(log, "evalglare", "post", "Finds bright patches in the fisheye image and computes Daylight Glare Probability. Post-processing, cheap.") as s:
                out = run(["evalglare", "-vta", "-vh", "180", "-vv", "180", "fisheye.hdr"], cwd=d, step=s).decode()
                open(os.path.join(d, "evalglare.txt"), "w").write(out)
                try:
                    names, vals = out.split(":", 1); vals = [float(v) for v in vals.split()]
                    s.extra.update({k.strip(): v for k, v in zip(names.split(","), vals)})
                except ValueError:
                    s.extra["raw"] = out[:400]

# ============================================================== annual
def mulberry32(seed):
    """Small portable random generator; the browser engine uses the same one."""
    a = seed & 0xFFFFFFFF
    def rnd():
        nonlocal a
        a = (a + 0x6D2B79F5) & 0xFFFFFFFF
        t = ((a ^ (a >> 15)) * (a | 1)) & 0xFFFFFFFF
        t = ((t + (((t ^ (t >> 7)) * (t | 61)) & 0xFFFFFFFF)) & 0xFFFFFFFF) ^ t
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0
    return rnd

def synthetic_wea(d, lat=47.45, lon_w=122.3, tz=120.0):
    """A deterministic synthetic year: clear-sky geometry times a smooth cloud pattern. Labelled synthetic everywhere.
    Same generator and numbers as the browser engine (assets/engine.js), so both engines see the same year."""
    lines = ["place Synthetic_Seattle", f"latitude {lat}", f"longitude {lon_w}", f"time_zone {tz}", "site_elevation 100", "weather_data_file_units 1"]
    rnd = mulberry32(7)
    cloud = []
    for dd in range(365):
        u1 = 1 - rnd(); u2 = rnd()
        n = math.sqrt(-2 * math.log(u1)) * math.cos(2 * math.pi * u2)
        cloud.append(min(1.0, max(0.05, 0.55 + 0.35 * math.sin(dd * 2 * math.pi / 364 - 1.9) + 0.25 * n)))  # 1 = clear
    R = math.pi / 180
    for doy in range(1, 366):
        m, dday = datetime.date.fromordinal(datetime.date(2001, 1, 1).toordinal() + doy - 1).timetuple()[1:3]
        decl = 23.45 * R * math.sin(360 * (284 + doy) / 365 * R)
        for h in range(24):
            hr = h + 0.5
            solar_t = hr + (tz - lon_w) / 15
            ha = 15 * (solar_t - 12) * R
            sin_alt = math.sin(lat * R) * math.sin(decl) + math.cos(lat * R) * math.cos(decl) * math.cos(ha)
            if sin_alt <= 0.02:
                dni, dhi = 0.0, 0.0
            else:
                am = 1 / sin_alt
                c = cloud[doy - 1]
                dni = 950 * math.exp(-0.16 * am) * math.pow(c, 2.2)
                dhi = (90 + 160 * (1 - c)) * math.pow(sin_alt, 0.6) * (0.4 + 0.6 * sin_alt)
            lines.append(f"{m} {dday} {hr} {dni:.1f} {dhi:.1f}")
    open(os.path.join(d, "weather.wea"), "w").write("\n".join(lines) + "\n")

def reinhart_suns(mf):
    """Sun light sources at the centre of every Reinhart MF:mf patch, in gendaymtx bin order (ground is row 0)."""
    alpha = 90.0 / (mf * 7 + .5)
    tnaz = [30, 30, 24, 24, 18, 12, 6]
    out, mods = [], []
    k = 0
    for r in range(mf * 7 + 1):
        naz = 1 if r == mf * 7 else mf * tnaz[int((r + .5) // mf)]
        alt = (r + .5) * alpha if r < mf * 7 else 90.0
        for a in range(naz):
            k += 1
            azi = a * 360.0 / naz
            dx = math.cos(math.radians(alt)) * math.sin(math.radians(azi)); dy = math.cos(math.radians(alt)) * math.cos(math.radians(azi)); dz = math.sin(math.radians(alt))
            if r == mf * 7: dx, dy, dz = 0, 0, 1
            out.append(f"void light solar{k} 0 0 3 1 1 1\nsolar{k} source sun{k} 0 0 4 {dx:.6f} {dy:.6f} {dz:.6f} 0.533")
            mods.append(f"solar{k}")
    return "\n".join(out) + "\n", "\n".join(mods) + "\n", k

def annual(p, d, log, imgs):
    gx, gy, pts = sensor_grid(p); ns = gx * gy
    open(os.path.join(d, "sensors.pts"), "w").write(pts)
    # ---- weather
    epw = p.get("epw", "").strip()
    with Step(log, "weather", "sky", "Turns a weather file into one line per hour: direct-normal and diffuse-horizontal irradiance.") as s:
        if epw and os.path.isfile(epw) and shutil.which("epw2wea"):
            run(["epw2wea", epw, "weather.wea"], cwd=d, step=s); s.extra["source"] = p.get("epw_name") or os.path.basename(epw)
        else:
            synthetic_wea(d); s.cmd = "python: synthetic clear-sky × cloud model (no EPW given)"; s.extra["source"] = "SYNTHETIC year (not real weather)"
    with Step(log, "gendaymtx_sky", "sky", f"Builds the sky matrix: brightness of each of {p['mf']*p['mf']*144+1} sky patches for every hour of the year. A formula per hour, fast.") as s:
        run(["gendaymtx", "-m", str(p["mf"]), "-of", "-O0", "-s", "weather.wea"], cwd=d, step=s, outfile="sky.smx")
    with Step(log, "gendaymtx_sun", "sky", "Same, but only the sun, placed into fine patches so direct sun can be tracked separately (for ASE).") as s:
        run(["gendaymtx", "-m", str(p["mfsun"]), "-of", "-5", "0.533", "-d", "-O0", "weather.wea"], cwd=d, step=s, outfile="sun.smx")
    # ---- scene
    open(os.path.join(d, "scene.rad"), "w").write(scene_text(p, True))
    suns, mods, nsun = reinhart_suns(int(p["mfsun"]))
    open(os.path.join(d, "suns.rad"), "w").write(suns); open(os.path.join(d, "suns.mod"), "w").write(mods)
    open(os.path.join(d, "skyrecv.rad"), "w").write(f"""#@rfluxmtx h=u u=Y
void glow groundglow 0 0 4 1 1 1 0
groundglow source ground 0 0 4 0 0 -1 180
#@rfluxmtx h=r{p['mf']} u=Y
void glow skyglow 0 0 4 1 1 1 0
skyglow source sky 0 0 4 0 0 1 180
""")
    with Step(log, "oconv", "scene", "Octree for the scene with the sun sources (no sky; the sky is the receiver in rfluxmtx).") as s:
        run(["oconv", "suns.rad", "scene.rad"], cwd=d, step=s, outfile="scene_suns.oct")
    # ---- daylight coefficient matrix (the big one)
    npatch = p["mf"] * p["mf"] * 144 + 1
    with Step(log, "rfluxmtx_dc", "rcontrib", f"THE expensive step. For each of {ns} sensors, rays are sprayed and bounced and each is tagged by which of the {npatch} sky patches it finally reaches. Result: a {ns} × {npatch+1} daylight-coefficient matrix. Done once per geometry, reused for every hour.") as s:
        run(["rfluxmtx", "-I+", "-y", str(ns), "-faf", "-ab", str(p["abmax"]), "-ad", str(p["ad_dc"]), "-lw", str(p["lw_dc"]), "-c", "1", "-", "skyrecv.rad", "scene.rad"],
            stdin=pts.encode(), cwd=d, step=s, outfile="dc.mtx")
        DC = read_matrix(os.path.join(d, "dc.mtx"))          # ns x (npatch+1) x 3
        s.extra.update(rows=int(DC.shape[0]), cols=int(DC.shape[1]), rays_est=ns * int(p["ad_dc"]))
        dcl = lux_of(DC)                                        # lux per unit sky-patch radiance (coefficient)
        imgs.append(dict(step="rfluxmtx_dc", label=f"Daylight-coefficient matrix  ({ns} sensors × {dcl.shape[1]} patches, incl. ground)", kind="matrix", data=b64(dcl), nx=int(dcl.shape[1]), ny=int(dcl.shape[0])))
    with Step(log, "rcontrib_sun", "rcontrib", f"Direct sun only: {nsun} small sun sources, -ab 0, one shadow ray each per sensor. Fast but many sources.") as s:
        run(["rcontrib", "-I+", "-y", str(ns), "-faf", "-ab", "0", "-dc", "1", "-dt", "0", "-dj", "0", "-M", "suns.mod", "scene_suns.oct"],
            stdin=pts.encode(), cwd=d, step=s, outfile="dcsun.mtx")
        DS = read_matrix(os.path.join(d, "dcsun.mtx"))        # ns x nsun x 3
        s.extra.update(rows=int(DS.shape[0]), cols=int(DS.shape[1]))
    # ---- time steps
    with Step(log, "dctimestep", "matrix", "Multiplies the coefficient matrix by the sky matrix: (sensors × patches) · (patches × 8760 hours). Linear algebra, no rays.") as s:
        run(["dctimestep", "dc.mtx", "sky.smx"], cwd=d, step=s, outfile="annual_rgb.mtx")
    with Step(log, "rmtxop", "matrix", "Converts RGB irradiance to illuminance (lux) and writes plain numbers.") as s:
        run(["rmtxop", "-ff", "-c", "47.4", "119.9", "11.6", "annual_rgb.mtx"], cwd=d, step=s, outfile="annual_lux.mtx")
        E = read_matrix(os.path.join(d, "annual_lux.mtx"))[:, :, 0]   # ns x 8760
        s.extra.update(rows=int(E.shape[0]), cols=int(E.shape[1]))
    with Step(log, "sun_timestep", "matrix", "Same multiply for the direct-sun part, done in numpy: (sensors × suns) · (suns × 8760).") as s:
        SM = read_matrix(os.path.join(d, "sun.smx"))            # (nsun+1) x 8760 x 3, row 0 = ground
        Esun = 179 * (0.265 * DS[:, :, 0] @ SM[1:, :, 0] + 0.670 * DS[:, :, 1] @ SM[1:, :, 1] + 0.065 * DS[:, :, 2] @ SM[1:, :, 2])
        s.cmd = "python: Esun = 179 · (0.265 R + 0.670 G + 0.065 B) of dcsun · sun.smx"
        s.extra.update(rows=int(Esun.shape[0]), cols=int(Esun.shape[1]))
    # ---- metrics
    with Step(log, "metrics", "post", "Counts hours: DA = share of occupied hours above 300 lux; UDI = share in 100 to 3000 lux; sDA = share of floor with DA ≥ 50 %; ASE = share of floor with > 250 h of direct sun above 1000 lux. DA, UDI and mean lux use the sky matrix (gendaymtx -s, sun excluded); ASE uses the direct sun.") as s:
        H = E.shape[1]
        hours = np.arange(H); hod = hours % 24
        occ = (hod >= 8) & (hod < 18)
        Eo = E[:, occ]
        DA = (Eo >= 300).mean(1) * 100
        cDA = np.clip(Eo / 300, 0, 1).mean(1) * 100
        UDI_a = ((Eo >= 100) & (Eo < 3000)).mean(1) * 100
        UDI_s = (Eo < 100).mean(1) * 100
        UDI_e = (Eo >= 3000).mean(1) * 100
        ASEh = (Esun[:, occ] > 1000).sum(1)
        sDA = float((DA >= 50).mean() * 100); ASE = float((ASEh > 250).mean() * 100)
        mean_lux = Eo.mean(1)
        s.extra.update(sDA_300_50=sDA, ASE_1000_250=ASE, mean_DA=float(DA.mean()), mean_UDI=float(UDI_a.mean()), occupied_hours=int(occ.sum()),
                       mean_lux_occupied=float(mean_lux.mean()))
        for key, arr, lab in (("DA", DA, "Daylight autonomy, % of occupied hours ≥ 300 lux"), ("cDA", cDA, "Continuous daylight autonomy, %"),
                              ("UDI", UDI_a, "Useful daylight illuminance 100 to 3000 lux, %"), ("UDI_low", UDI_s, "UDI too dark (< 100 lux), %"),
                              ("UDI_high", UDI_e, "UDI too bright (≥ 3000 lux), %"), ("ASE", ASEh.astype(float), "Hours of direct sun > 1000 lux"),
                              ("meanlux", mean_lux, "Mean illuminance over occupied hours, lux")):
            imgs.append(dict(step="metrics", key=key, label=lab, kind="grid", data=arr.reshape(gy, gx).tolist(), nx=gx, ny=gy))
        days = H // 24
        # temporal map: room-average illuminance, day x hour
        imgs.append(dict(step="metrics", key="temporal", label="Room-average illuminance through the year (day × hour), lux", kind="matrix",
                         data=b64(E.mean(0)[: days * 24].reshape(days, 24).T), nx=days, ny=24))
        # sky matrix snapshot: patch brightness at 12:30 each day
        SKY = read_matrix(os.path.join(d, "sky.smx"))
        noon = SKY[:, 12:days * 24:24, :].mean(2)              # patches x days at 12:30
        imgs.append(dict(step="gendaymtx_sky", key="sky_noon", label="Sky matrix at 12:30 each day (patch × day), radiance", kind="matrix", data=b64(noon), nx=days, ny=int(noon.shape[0])))
        np.save(os.path.join(d, "annual_lux.npy"), E.astype(np.float32)); np.save(os.path.join(d, "annual_sun_lux.npy"), Esun.astype(np.float32))
    # ---- what hour-by-hour would cost
    with Step(log, "brute_force_probe", "reference", "Reference: ONE hour done the slow way (gensky + rtrace -I on the same sensors). Multiply by the daylit hours of the year to see why the matrix method exists.") as s:
        sky = run(["gensky", "6", "21", "12", "+s"], cwd=d).decode() + SKY_TAIL
        open(os.path.join(d, "sky1.rad"), "w").write(sky)
        run(["oconv", "sky1.rad", "scene.rad"], cwd=d, step=s, outfile="scene_1h.oct")
        t0 = time.perf_counter()
        run(["rtrace", "-h", "-I", "-w"] + amb(p, p["abmax"]) + ["scene_1h.oct"], stdin=pts.encode(), cwd=d, step=s)
        one = (time.perf_counter() - t0) * 1000
        daylit = int((SKY.sum((0, 2)) > 0).sum())
        s.extra.update(one_hour_ms=one, daylit_hours=daylit, estimated_hour_by_hour_s=one * daylit / 1000)

# ============================================================== run manager
def normalize(p):
    q = dict(wx=2, wz=0.9, ww=1.6, wh=1.4, sky=100, sun=600, alt=35, az=-25, skytype="clear",
             rw=0.6, rf=0.3, rc=0.8, sf=0.08, tvis=0.88,
             res=160, abmax=3, ad=512, **{"as": 128}, aa=0.15, ar=64, lw=1e-3, glare=True,
             gx=8, gy=10, wp=0.8, mf=1, mfsun=4, ad_dc=512, lw_dc=1e-4, epw="", label="",
             do_pit=True, do_annual=True)
    q.update({k: v for k, v in p.items() if k in q})
    for k in ("wx", "wz", "ww", "wh", "sky", "sun", "alt", "az", "rw", "rf", "rc", "sf", "tvis", "aa", "lw", "wp", "lw_dc"):
        q[k] = float(q[k])
    for k in ("res", "abmax", "ad", "as", "ar", "gx", "gy", "mf", "mfsun", "ad_dc"):
        q[k] = int(q[k])
    q["win"] = dict(x0=max(0.02, q["wx"] - q["ww"] / 2), x1=min(ROOM["x"] - 0.02, q["wx"] + q["ww"] / 2),
                    z0=max(0.02, q["wz"]), z1=min(ROOM["z"] - 0.05, q["wz"] + q["wh"]))
    q["win_area"] = (q["win"]["x1"] - q["win"]["x0"]) * (q["win"]["z1"] - q["win"]["z0"])
    q["wwr"] = q["win_area"] / (ROOM["x"] * ROOM["z"])
    return q

def radiance_version():
    try: return subprocess.run(["rpict", "-version"], capture_output=True, text=True).stdout.strip()
    except OSError: return ""

def do_run(p, epw_text=None, epw_name=""):
    rid = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    while os.path.exists(os.path.join(RUNS, rid)): rid += "b"
    d = os.path.join(RUNS, rid); os.makedirs(d, exist_ok=True)
    if epw_text:                                   # a weather file sent by the page
        name = os.path.basename(epw_name or "weather.epw") or "weather.epw"
        path = os.path.join(d, "upload_" + name)
        open(path, "w", encoding="utf-8", errors="replace").write(epw_text)
        p["epw"], p["epw_name"] = path, name
    out = dict(id=rid, engine="local", params=p, started=datetime.datetime.now().isoformat(timespec="seconds"), pit=dict(steps=[], imgs=[]), annual=dict(steps=[], imgs=[]),
               machine=dict(platform=sys.platform, cpu_count=os.cpu_count(), radiance=radiance_version()))
    t0 = time.perf_counter()
    if p["do_pit"]:
        pd = os.path.join(d, "pit"); os.makedirs(pd, exist_ok=True)
        try: point_in_time(p, pd, out["pit"]["steps"], out["pit"]["imgs"])
        except Exception as ex: out["pit"]["error"] = traceback.format_exc()[-1500:]
    if p["do_annual"]:
        ad = os.path.join(d, "annual"); os.makedirs(ad, exist_ok=True)
        try: annual(p, ad, out["annual"]["steps"], out["annual"]["imgs"])
        except Exception as ex: out["annual"]["error"] = traceback.format_exc()[-1500:]
    out["total_ms"] = (time.perf_counter() - t0) * 1000
    out["pit"]["total_ms"] = sum(s["ms"] for s in out["pit"]["steps"]); out["annual"]["total_ms"] = sum(s["ms"] for s in out["annual"]["steps"])
    weather = next((s.get("source", "") for s in out["annual"]["steps"] if s["name"] == "weather"), "")
    out["weather"] = weather
    with open(os.path.join(d, "results.json"), "w") as f:
        json.dump(out, f)
    # light index entry (no images) for the history table
    idx = dict(id=rid, engine="local", label=p["label"], started=out["started"], total_ms=out["total_ms"], weather=weather,
               params={k: p[k] for k in ("wx", "wz", "ww", "wh", "wwr", "skytype", "sun", "alt", "az", "rw", "rf", "res", "abmax", "ad", "aa", "ar", "gx", "gy", "mf", "mfsun", "ad_dc")},
               pit=[{k: s[k] for k in ("name", "group", "ms", "ok")} for s in out["pit"]["steps"]],
               annual=[{k: s[k] for k in ("name", "group", "ms", "ok")} for s in out["annual"]["steps"]],
               summary={**{k: v for s in out["pit"]["steps"] if s["name"] in ("workplane", "evalglare") for k, v in s.items() if k in ("mean_lux", "dgp")},
                        **{k: v for s in out["annual"]["steps"] if s["name"] in ("metrics", "brute_force_probe") for k, v in s.items() if k in ("sDA_300_50", "ASE_1000_250", "mean_DA", "mean_UDI", "estimated_hour_by_hour_s")}})
    with open(os.path.join(d, "index.json"), "w") as f:
        json.dump(idx, f)
    out["index"] = idx
    return out

def history():
    items = []
    for f in sorted(glob.glob(os.path.join(RUNS, "*", "index.json"))):
        try:
            it = json.load(open(f)); it.setdefault("engine", "local"); items.append(it)
        except Exception: pass
    return items

# ============================================================== http
def origin_ok(origin):
    if not origin: return False
    if "*" in ORIGINS or origin in ORIGINS: return True
    for host in ("http://localhost", "http://127.0.0.1", "http://[::1]"):
        if origin == host or origin.startswith(host + ":"): return True
    return False

class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _cors(self):
        origin = self.headers.get("Origin", "")
        if origin_ok(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "600")
    def _send(self, body, ctype="application/json", code=200):
        self.send_response(code); self.send_header("Content-Type", ctype); self.send_header("Content-Length", str(len(body))); self._cors(); self.end_headers(); self.wfile.write(body)
    def _json(self, obj, code=200): self._send(json.dumps(obj).encode(), code=code)
    def do_OPTIONS(self):
        self.send_response(204); self._cors(); self.send_header("Content-Length", "0"); self.end_headers()
    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/status":
            miss = [c for c in NEEDED if shutil.which(c) is None]; opt = [c for c in OPTIONAL if shutil.which(c) is None]
            ver = radiance_version() if not miss else ""
            epws = [os.path.basename(f) for f in glob.glob(os.path.join(HERE, "*.epw"))]
            self._json(dict(ok=not miss, engine="local", missing=miss, optional_missing=opt, version=ver, cpu=os.cpu_count(), epw_files=epws, runs_dir=RUNS))
        elif path == "/history":
            self._json(history())
        elif path.startswith("/run/"):
            rid = os.path.basename(path)
            f = os.path.join(RUNS, rid, "results.json")
            if os.path.isfile(f): self._send(open(f, "rb").read())
            else: self._json(dict(ok=False, error="no such run"), 404)
        else:                                          # the page itself
            rel = "index.html" if path in ("/", "") else path.lstrip("/")
            full = os.path.normpath(os.path.join(HERE, rel))
            inside = full.startswith(HERE + os.sep) and os.path.relpath(full, HERE).split(os.sep)[0] in STATIC
            if inside and os.path.isfile(full):
                ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
                if ctype.startswith("text/") or ctype.endswith("javascript"): ctype += "; charset=utf-8"
                self._send(open(full, "rb").read(), ctype)
            else:
                self.send_response(404); self._cors(); self.send_header("Content-Length", "0"); self.end_headers()
    def do_POST(self):
        origin = self.headers.get("Origin", "")
        if origin and not origin_ok(origin):           # only the page's own origins may run simulations
            return self._json(dict(ok=False, error="origin not allowed: " + origin), 403)
        n = int(self.headers.get("Content-Length", 0)); body = json.loads(self.rfile.read(n) or b"{}")
        try:
            if self.path == "/run":
                epw_text, epw_name = body.pop("epw_text", None), body.pop("epw_name", "")
                p = normalize(body)
                if p["epw"] and not os.path.isabs(p["epw"]): p["epw"] = os.path.join(HERE, os.path.basename(p["epw"]))
                self._json(do_run(p, epw_text, epw_name))
            elif self.path == "/delete":
                shutil.rmtree(os.path.join(RUNS, os.path.basename(body["id"])), ignore_errors=True); self._json(dict(ok=True))
            else: self.send_response(404); self._cors(); self.send_header("Content-Length", "0"); self.end_headers()
        except Exception:
            self._json(dict(ok=False, error=traceback.format_exc()[-2000:]), 500)

if __name__ == "__main__":
    miss = [c for c in NEEDED if shutil.which(c) is None]
    if miss: print("Radiance commands not found on PATH:", ", ".join(miss))
    print(f"Radiance Analysis Tool: open http://localhost:{PORT}   (runs are saved in {RUNS})")
    ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
