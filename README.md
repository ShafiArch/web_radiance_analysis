# Radiance Analysis Tool

A local web tool that runs **your own Radiance installation** on a fixed test
room, shows every step of two workflows as its own panel, and records the
wall-clock time of each step so you can see where the time goes.

Two sections:

* **Point in time** — gensky → oconv → rtrace geometry (distance, normal) →
  rpict -ab 0 (direct, with and without floor specular) → rpict -ab 1 … N →
  rtrace -I workplane grid → fisheye rpict → evalglare (DGP).
* **Annual (daylight-coefficient method)** — epw2wea or a synthetic year →
  gendaymtx (sky matrix) → gendaymtx (sun matrix) → oconv → **rfluxmtx**
  (daylight-coefficient matrix, the expensive step) → rcontrib (direct-sun
  matrix, 2305 sun positions) → dctimestep → rmtxop → metrics
  (DA, cDA, UDI, sDA 300/50, ASE 1000/250) → a one-hour brute-force probe that
  estimates how long the year would take hour by hour.

A third section charts the step times for the latest run and stacks them across
all runs so settings or window sizes can be compared. Every run (parameters,
timings, every intermediate file, results.json) is saved in `runs/`.

## Requirements
* Python 3.8+ with numpy (`pip install numpy`)
* Radiance on PATH: oconv, rpict, rtrace, rcontrib, rfluxmtx, gensky,
  gendaymtx, dctimestep, rmtxop, vwrays, pvalue. Optional: evalglare, epw2wea.
  Check with `rpict -version` in a terminal. If Radiance cannot find `.cal`
  files, set RAYPATH to the Radiance `lib` folder.
* Optional: an `.epw` weather file. Put it next to `server.py` (it appears in
  the Annual settings dropdown) or type a full path. Without one the tool uses a
  **synthetic year** and says so in orange — shapes are realistic, numbers are
  not a real climate.

## Run
    python server.py
Open http://localhost:8765. Nothing leaves your computer.

## Reading the page
* Each panel: the image or numbers, **computation time**, a plain-language
  explanation, and (toggle "command lines") the exact command that produced
  it, so any panel can be reproduced by hand from the files in `runs/<id>/`.
* The × on a panel hides it; hidden panels are listed above the grid and can be
  brought back. Hidden choices persist in the browser.
* Toggles in the toolbar hide explanations, commands, times, and the
  "what this bounce added" difference images.
* Section headers collapse on click.
* Grids show the value in every cell. Lux grids use a log colour scale
  (Radiance falsecolor or a single hue); percentage grids are 0–100 %.
* Run history: click a row to reload its panels, tick rows to limit the
  comparison charts to those runs, export the table as CSV.

## Scene
Room 4 m (x) × 5 m (y) × 3 m (z). The window is in the y = 0 wall, which is
south in Radiance's convention (+Y = north), so gensky/gendaymtx put the sun on
the correct side. Camera at (2, 4.7, 1.5) looking south; fisheye view at
(2, 4.5, 1.2). Sensors: a grid at the chosen workplane height.

## Notes on the Radiance details
* rpict uses `-ps 1 -pj 0.7 -dj 0.7 -ds .05 -dt .05 -dc .75 -dr 1` plus the
  ambient settings from the sliders. Each -ab level is a separate full render
  with no shared ambient file, so the times are independent.
* rfluxmtx receiver: ground (`h=u`) + sky (`h=r<MF>`), `-I+ -c 1`.
* Direct sun for ASE: one `light` source of 0.533° per Reinhart MF:4 patch,
  `rcontrib -ab 0 -dc 1 -dt 0 -dj 0`, multiplied in numpy by
  `gendaymtx -5 0.533 -d`.
* Input/output formats: rcontrib and rfluxmtx are called with `-faf` (ascii
  sensors in, float out). `-ff` would make Radiance read the sensor list as
  binary — a silent, wrong result.
* Illuminance = 179 × (0.265 R + 0.670 G + 0.065 B); rmtxop uses
  `-c 47.4 119.9 11.6`.
* Occupied hours for the metrics: 8:00–18:00 every day.
