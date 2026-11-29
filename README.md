# Radiance Analysis

A fixed test room run through Radiance one step at a time, with every program timed by a wall
clock, so you can see where the time goes. It runs in the browser:
https://shafiarch.github.io/web_radiance_analysis/

One page, two engines:

* **This browser.** Radiance 6.1a from LBNL, compiled to WebAssembly, runs inside the page.
  Nothing to install; it works straight from GitHub Pages, also on a tablet.
* **Local Radiance.** `python server.py` runs your own Radiance installation at native speed
  and keeps every intermediate file. The same page (from GitHub Pages, or served by server.py
  at http://localhost:8765) sends the runs to it.

Both engines run the same commands and return results of the same shape, so runs from either
can be compared in the charts and the history.

## Publish

Settings, Pages, Build and deployment: Deploy from a branch, `main`, folder `/ (root)`.
No build step; `.nojekyll` makes GitHub serve the files as they are.

The page has to come from a web server (GitHub Pages, server.py, or any static server):
browsers do not load WebAssembly from a file opened from disk.

## The two workflows

* **Point in time:** gensky, oconv, rtrace geometry (distance, normal), rpict -ab 0 (direct,
  with and without floor specular), rpict -ab 1 to N, rtrace -I on the workplane grid, a
  fisheye rpict, evalglare (DGP).
* **Annual (daylight coefficient method):** epw2wea or a synthetic year, gendaymtx (sky
  matrix), gendaymtx (sun matrix), oconv, rfluxmtx (daylight coefficient matrix, the
  expensive step), rcontrib (direct sun matrix, 2305 sun positions), dctimestep, rmtxop,
  metrics (DA, cDA, UDI, sDA 300/50, ASE 1000/250), and a one hour brute force probe that
  estimates how long the year would take hour by hour.

A third section charts the step times for the latest run and stacks them across runs, so
settings, window sizes or the two engines can be compared.

## Reading the page

* Each panel: the image or numbers, the **computation time**, a plain language explanation,
  and (Show, Command lines) the exact command that produced it.
* The × on a panel hides it; hidden panels are listed above the grid and can be brought back.
* The Show buttons hide explanations, commands, times, and the "what this bounce added"
  difference images. Section headings collapse on click.
* Grids show the value in every cell. Lux grids use a log colour scale (Radiance falsecolor or
  a single hue); percentage grids are 0 to 100 %.
* Run history: click a row to show its panels, tick rows to limit the comparison charts to
  those runs, export the table as CSV or the shown run as JSON. Browser runs are kept in that
  browser (IndexedDB); local runs live in `runs/` next to server.py.
* Settings, hidden panels and a chosen weather file are remembered in the browser.
* Themes Trace, Night and Clay are shared with the other ShafiArch sites.

## Weather

Under Annual settings, choose an `.epw` (for example from climate.onebuilding.org). The browser
engine converts it with epw2wea in the page; the local engine receives it from the page, or
uses any `.epw` placed next to server.py. Without one, a **synthetic year** is used and the
page says so in orange: the shapes are realistic, the numbers are not a real climate. Both
engines make the identical synthetic year (same small random generator), so their runs can be
compared.

## Local Radiance (server.py)

Requirements:

* Python 3.8 or newer with numpy (`pip install numpy`).
* Radiance on PATH: oconv, rpict, rtrace, rcontrib, rfluxmtx, gensky, gendaymtx, dctimestep,
  rmtxop, vwrays, pvalue. Optional: evalglare, epw2wea. Check with `rpict -version`. If
  Radiance cannot find its `.cal` files, set RAYPATH to the Radiance `lib` folder.

Run `python server.py`, then either open http://localhost:8765 (the server also serves the
page), or choose **Local Radiance** on the GitHub Pages site and press Connect. The server
only listens on this computer (127.0.0.1) and only accepts runs from the GitHub Pages site and
from localhost pages; add other web addresses with the RAT_ORIGINS environment variable. If the
browser asks whether the site may connect to devices on your local network, allow it; if a
browser refuses to let the online page talk to localhost, use http://localhost:8765 instead.
Every run (parameters, timings, every intermediate file, results.json) is saved in `runs/`.

## How the browser engine works

| Part | What it does |
| --- | --- |
| `radiance/bin/*.wasm` | 11 Radiance programs built from the Radiance 6.1a source for wasm32-wasi: gensky, oconv, rtrace, rpict, vwrays, rcontrib, gendaymtx, dctimestep, rmtxop, evalglare, epw2wea (2.5 MB, loaded once) |
| `radiance/lib` | the `.cal` files they read: rayinit, skybright, reinhartb |
| `assets/radwasi.js` | a small WASI runtime: one program at a time, an in-memory file system, stdin and stdout as byte arrays |
| `assets/engine.js` | the pipeline of server.py, step for step, in a Web Worker so the page stays responsive |

The renders, the geometry images and evalglare match native Radiance 6.1a exactly; rtrace -I
and rcontrib differ only by Monte Carlo noise, as two native runs do. A run with the default
settings takes about 19 s in Chrome, against about 16 s for native Radiance on the same
machine, with each program on one core.

Three things differ from server.py, and the panels say so:

* rfluxmtx is a driver that starts oconv and rcontrib as separate processes. Browsers cannot
  start processes, so the page runs those two commands directly, with the arguments rfluxmtx
  itself uses (taken from `rfluxmtx -v`).
* The sun matrix is made one month at a time (12 gendaymtx runs) and read as it streams, so
  the browser never holds the full 240 MB matrix. The result is the same.
* Pictures are decoded in JavaScript instead of with pvalue, and the direct sun product is a
  sparse JavaScript loop instead of numpy (one sun patch per hour).

In the browser the sky subdivision for the DC matrix stops at MF 2: MF 3 and 4 make sky
matrices of 130 to 240 MB. Use Local Radiance for those.

## Scene

Room 4 m (x) × 5 m (y) × 3 m (z). The window is in the y = 0 wall, which is south in
Radiance's convention (+Y = north), so gensky and gendaymtx put the sun on the correct side.
Camera at (2, 4.7, 1.5) looking south; fisheye view at (2, 4.5, 1.2). Sensors: a grid at the
chosen workplane height. The drawing at the top of the page shows the room from the north,
with the window, the sensors, the camera, the sun and the patch the sun throws on the floor.

## Notes on the Radiance details

* rpict uses `-ps 1 -pj 0.7 -dj 0.7 -ds .05 -dt .05 -dc .75 -dr 1` plus the ambient settings
  from the sliders. Each -ab level is a separate full render with no shared ambient file, so
  the times are independent.
* The glass slider is the Radiance glass transmissivity (0.88 gives about 0.81 transmittance
  at normal incidence).
* rfluxmtx receiver: ground (`h=u`) + sky (`h=r<MF>`), `-I+ -c 1`.
* Direct sun for ASE: one `light` source of 0.533° per Reinhart MF:4 patch,
  `rcontrib -ab 0 -dc 1 -dt 0 -dj 0`, multiplied by `gendaymtx -5 0.533 -d`.
* DA, cDA, UDI and the mean lux come from the sky matrix made with `gendaymtx -s`, so they
  leave the sun out; ASE uses the direct sun only.
* Input and output formats: rcontrib and rfluxmtx are called with `-faf` (ascii sensors in,
  float out). `-ff` would make Radiance read the sensor list as binary: a silent, wrong result.
* Illuminance = 179 × (0.265 R + 0.670 G + 0.065 B); rmtxop uses `-c 47.4 119.9 11.6`.
* Occupied hours for the metrics: 8:00 to 18:00 every day.

## Rebuilding the browser Radiance

`radiance/build/build.sh` downloads the Radiance source (the LBNL mirror on GitHub), applies
`radiance-wasm.patch` (five small portability changes: no AVX2 flags, optional OpenGL and
threads in CMake, one function signature in oconv, no file limit call in dctimestep), fills
the missing POSIX calls with `wasi_compat.c`, and builds the 11 programs with the zig C
compiler (installed with pip). It reproduces the shipped files byte for byte. Set RAD_REF to
build another Radiance version, then raise BUILD at the top of `assets/engine.js`.

## What is where

| What | Where |
| --- | --- |
| The page | `index.html`, `assets/site.css`, `assets/app.js` |
| The browser engine | `assets/engine.js`, `assets/radwasi.js`, `radiance/` |
| The local engine | `server.py` (also serves the page) |
| Radiance licence | `radiance/LICENSE.txt` |
| Rebuilding Radiance for the browser | `radiance/build/` |

## Licence

Radiance is © The Regents of the University of California, through Lawrence Berkeley National
Laboratory, under the Radiance Software License 2.0 (`radiance/LICENSE.txt`), which has to stay
with the WebAssembly files.

## Rules

- No em dashes or en dashes in text, code comments or docs.
- Commits are authored and committed as Shafiul Islam
  (`145989139+ShafiArch@users.noreply.github.com`), with no co-author lines.
- Whenever a `.css` or `.js` file changes, raise `?v=N` on its tag in `index.html` (and on the
  worker in `assets/app.js` and `importScripts` in `assets/engine.js`).
