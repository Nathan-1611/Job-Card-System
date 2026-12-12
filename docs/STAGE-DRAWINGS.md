# Stage drawings (first-off checklist at the machine)

Page: `/stage?pcc=<PCC>` (add `&op=20` to open on an operation, `&mode=prog|mach|qc`, `&idle=120` seconds before the tablet locks).
Chrome 68 safe (registered as `tablet` in `scripts/browser-targets.json`). It uses the page pictures made at upload time, so it needs no PDF library.

## What it does

- **Programmer** (`mode=prog`): every balloon from the drawing is a small grey ring. Pick an operation, tap rings (or Box select) to give them to it. Saved per part + revision.
  A ring nobody owns stays grey and is counted ("94 of 98 given").
- **Machine** (`mode=mach`): opens on its operation; other operations are faded. A slide-out pane lists the operation's dimensions with the allowed size,
  a large read-back, a band gauge and an on-screen pad. A **physical USB numpad** works the same way: digits, `.`, `-`, Enter, Backspace.
  Values are drafts until a **badge** accepts them. A ticked dimension leaves the drawing ("show done" brings it back). After the last one: sign-off with a finger signature + badge.
- **Lock**: idle (default 120 s) or the Lock button covers the screen. Timers are not touched; a badge unlocks. Drafts survive.
- **QC overview** (`mode=qc`): progress per operation, who owns nothing, flagged entries, chain check, readiness.

## Setup notes and threading data on the drawing
Programming drops note boxes (`+ Note`) and threading boxes (`+ Threading data`) onto the drawing. Threading data comes from ThreadPal/Excel outside this system: copy the rows and paste into the box (tab-separated rows show as a table). Boxes can be dragged and resized, tagged to an operation or left for all operations, and are never numbered.
Saved per part + revision in `uploads/stage/<part>__<rev>-notes.json`. A new revision starts with the notes of the newest earlier revision (banner says so) and keeps its own copy after the first change.
- `GET /api/stage/notes?pcc=` returns `{notes, from, rev}`. `POST` takes `{put:{id,pg,fx,fy,w,kind,op,text}}` and/or `{del:id}`; programming, Supervisor and Management stations only.
- The machine screen shows only the notes for its operation (and the all-operations ones).
- `PDF with notes` / `PDF, Op N only` build the clean original drawing PDF with the boxes written on it, in the browser with `vendor/pdf-lib.min.js`, from `/files/drawings/<PCC>.pdf`. No balloons. Assumes unrotated pages.
- View toggles `balloons` and `notes` hide either layer.

## Several people programming the same drawing
Each change is a small patch (`POST /api/stage {set:{"12":"20"}}`, `{star:{"12":true}}`) merged into what is saved at that moment, so the turning programmer and the milling programmer never overwrite each other.
The screen re-reads the server every 8 s (not while changes are waiting to be saved) and shows who gave each dimension to its operation (ring tooltip, QC list).
A programmer who is also the machinist (wire cut, a simple turning job) can leave dimensions to the machine view.

## Critical star and balloon editing on the same screen
`★ Critical` toggles the star on a ring (saved in `uploads/crit/`, so the existing critical-dimension screens see it). Starred dimensions follow the operation they were given to.
`Edit balloons` opens `/balloon-edit` (programming stations may now open it and save: `/balloon-edit` and the `replace=1` ballooned upload allow `isProg`).
Assignments are by balloon number and are remapped by `/api/crit` `remap` when the editor deletes/renumbers, so no assignment is lost. Back in the browser the stage screen reloads itself.

## Rules enforced on the server (not the tablet)

- A commit needs an active badge (`/api/badge` registry). Name, emp no., machine and **server time** are written with every value.
- Value checked against `spec.js` tolerance. Out of tolerance or far from nominal needs an explicit confirm (never blocked, always flagged for QC).
- Entries are append-only events (`stage_meas`, `stage_sign`). Every event carries `d.h = sha256(prev.h | type | eid | time | core)` so a quietly edited log line breaks the chain.
  `/api/stage` re-walks the chain on every read and reports `chain.ok`. A correction is a new event; the old one stays in `hist`.
- `VERY FAST` flag: 5+ entries accepted in one go with < 2.5 s each.

## Endpoints

- `GET /api/stage?pcc=` : ops (from the PCC routing), items (balloon list with parsed spec), assign, recs, signs, chain, page count.
- `POST /api/stage?pcc=` `{assign:{"20":[1,2,3]}}` : programming / Supervisor / Management stations only.
- `POST /api/stage/commit?pcc=` `{uid, op, entries:[{no,val|ok,confirm,confirmOut,ms}]}`
- `POST /api/stage/sign?pcc=` `{uid, op, png}` ; `GET /api/stage?pcc=&sig=20` returns the signature.
- Assignments follow a balloon renumbering: `/api/crit` POST with `remap` also remaps `uploads/stage/<pn>__<rev>.json`.

## Data

`uploads/stage/<part>__<rev>.json` = `{assign:{opNo:[balloonNo,...]}}` ; dimension list and positions come from `uploads/crit/` (saved by the balloon editor).
Operation `999` = "Final inspection only".

## Demo data

`JOB_STAGE_DEMO=1 node server.js` creates PCC `TST-100` (MK2 compensator, 7 page pictures, 95 balloons, a pre-assignment for 3 operations)
and test badges `AABBCC01` Sipho, `AABBCC02` Thandi, `AABBCC03` Pieter. Nothing happens if TST-100 exists.

## spec.js change

Stacked limits ("173.40 173.36", "205.670 205.641 h6 205.67", "12 X Ø5 H7 5.012 5.000") are now read as limits before the fit / general tolerance (before, "173.40 173.36" was checked against ±0.5).

## Not built yet

Job timers integration (they live in `index.html`), a QC "acknowledge flag" action, instrument (gauge) capture, signature display on the QC page, auto-suggesting operations from the method plan.
