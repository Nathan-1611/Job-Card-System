# AGENTS.md — Job Card System (read this first)

This file is for an AI coding agent (or a new developer) who must understand the whole system before changing it.
It explains **what every file is, how the data is stored, which rules must never be broken, and how the pieces tie together.**
`docs/INDEX.md` is the machine-made lookup table (every route with its role checks, every function with its line number). `docs/DATABASE.md` is the full data rulebook.
`docs/SHOP-MANUAL.txt` is the long operator/shop manual (what each screen does for the people on the floor).

> If you change anything that writes data, read **Section 3 (Database rules)** and run `npm test` before you finish.

---

## 1. What this is

A shop-floor timing, ERP and quoting system for a machining job shop (Ti-TaMED, Cape Town), replacing a FoxPro system (Estitrack).

* **Operators** on Android tablets (Chrome 68) start/stop timers per operation of a **PCC** (a "process control card": one job = one part quantity for one PO), count good parts and scrap, do first-article, QC measurements and sign-offs.
* **Programmers** pick PCCs, attach 3D models/videos/setup notes to operations, mark critical dimensions.
* **QC** measures dimensions (ballooned on the drawing), releases first-off and finals; the server builds a branded 3D PDF inspection report.
* **Management / Admin** quote, release orders to the floor, schedule machines, close jobs off into part history, print job packs and delivery notes.
* **Quote station** builds quotations (CAM planner estimates machine time from the customer's STEP model).

Design constraints (these shape every decision):

1. **Zero dependencies.** `server.js` uses only Node built-ins (`http`, `fs`, `crypto`, `child_process`, `node:sqlite`). Browser code uses no framework and no build step (vendored `pdf.js`/`pdf-lib` live in `vendor/`). Only dev tooling (`prettier`) is an npm dependency. **Do not add runtime dependencies.**
2. **Chrome 68 on the tablets.** Browser code must be ES5-ish: no `?.`, no `??`, no CSS `inset`, no logical assignment. `npm run check` enforces this.
3. **Plain-text, append-only data** that a person can read in a text editor in 30 years. SQLite (`catalog.db`) is only a rebuildable index.
4. **Survives a bad day:** power cuts, tablets offline for hours, a 35-tablet shop on one dual-core PC (i3-6100, 8 GB). Reads are cached; writes are single-line appends.
5. The **program folder is also the data folder** (data files sit beside `server.js`). Existing installs rely on this: *do not move data paths* without a migration (see `docs/ROADMAP.md`).

Run it: `npm run setup && npm start` → http://localhost:3000 (settings PIN `1234`, Node ≥ 22.13).

---

## 2. Architecture in one picture

```
 Android tablets (index.html)          Management/Admin/Quote PCs (index.html shell + iframes of quote.html, schedule.html, parts.html ...)
        |  GET /api/events?after=<seq>  (every ~3 s, tiny incremental answers)     |  fetch/XHR /api/...
        |  POST /api/event  (one event per user action, retried until acknowledged)|
        v                                                                          v
  +--------------------------------------------- server.js (single Node process) ---------------------------------------------+
  |  request handler  --> role checks (cookie `did` -> devices.json -> station name)  --> route                               |
  |  EVENT LOG  events.jsonl  (append-only)  -> CACHE {ev, byPcc, bySt, eids, last}  -> derived views (jobs, flow, QC, ...)    |
  |  catalog.js  catalog.db (SQLite index, rebuildable)  -> part history / search / export                                    |
  |  vault.js    vault/<aa>/<sha256> + manifest.jsonl     -> one stored copy of every drawing/model/BOM/log                   |
  |  other append-only stores: master.jsonl, quotes.jsonl, pricebook.jsonl, packdata.jsonl, deliveries.jsonl, archive/*        |
  |  child processes: step3d/*.py (3D PDF, CAM quote planner) via child_process, ffmpeg (video shrink)                          |
  +---------------------------------------------------------------------------------------------------------------------------+
```

**Everything the floor does is an event.** State (jobs, who is running what, QC status…) is *derived* by folding events; it is never stored separately. This is the single most important idea in the codebase.

### Request → response (server.js)

1. `http.createServer` handler (bottom of `server.js`) parses `url`/`q` and walks a long chain of `if (url === '/...')` blocks in order. There is no router object; **order matters** (first match returns).
2. Role helpers decide access (Section 5). `JOB_OPEN_UPLOAD=1` makes them all return true (tests/dev only).
3. Reads call derived-state functions that use `readAll()` (incremental log read) and caches (`jobsCache`, answer cache with ETag/gzip, `mcTry` for the shared first-load of the whole log).
4. Writes call `appendEvent()` (events) or one of the append helpers (`masterAppend`, `fs.appendFileSync(QFILE…)`, `ledger()`), never rewrite a data file in place (exceptions listed in Section 3.8).

---

## 3. DATABASE RULES (the part you must not break)

Full detail and examples: `docs/DATABASE.md`. The rules, in priority order:

### 3.1 The event log is the source of truth
* File: `events.jsonl` (override `JOBLOG`). One JSON object per line. Fields: `eid` (client-generated unique id), `seq` (server-assigned, strictly increasing), `serverTime` (server clock, ms), `clientTime`/`lateBy` (offline delay), `station` (machine id e.g. `M05`, `L02`, `PM01`, `QC1`), `byName`, `type`, `pcc`, `pn`, `rev`, `opNo`, `d` (type-specific payload).
* **The ONLY way to add a line is `appendEvent(o)`** (it re-reads, sets `seq = CACHE.last + 1`, appends one line, re-reads). Never `fs.appendFileSync(LOG, …)` anywhere else.
* **Never edit or delete a line.** Corrections are *new events* (e.g. `recheck`, `cycle_set`, `job_withdraw`). The server, not the tablet, stamps `serverTime` and `seq` (`POST /api/event` deletes any client `seq`).
* **Idempotent writes:** a retry with an `eid` already in `CACHE.eids` returns `{ok:true,dup:true}` and adds nothing. Clients must generate a stable `eid` and retry until they get `ok`.
* **`serial_set` once per PCC:** a second one is ignored (`{ignored:'serial already set'}`).
* **Only whole lines are read.** `readAll()` reads only new bytes and ignores a trailing line without `\n` until it is completed (power-cut safety).
* **`events.jsonl.meta`** stores `{last}` = highest `seq` ever used, so `seq` is **never reused** after an archive compaction.
* Station names are canonicalised on read (`canonSt`/`cz`: `Lathe 09`→`L09`, `WC 4`→`WC04`, `HT 01`→`HT-01`). Keep using machine ids in new code.

### 3.2 Only open work lives in the live log; closed work is archived, never deleted
* Closing a PCC (`closePccs` via `POST /api/closeout/close`, Management + PIN unlock) calls `compact()`: (1) **append** the PCC's events to `archive/events-<year>.jsonl`, (2) copy the whole live log to `backups/events-before-close-<stamp>.jsonl`, (3) write the shrunken live log to `events.jsonl.tmp` and **rename** over `events.jsonl` (atomic), (4) write `.meta`. Order matters: the archive is written first.
* `archive/closed-pccs.jsonl` is the **ledger** (`op:'reopen'` lines undo a close; last line per PCC wins). Reopening a PCC (`reopenPcc`) moves its events back.
* **Late events** for a closed PCC (tablet was offline) go to `archive/late-events.jsonl` and **do not reopen** the job.
* Events with no PCC (shift start/end, breaks) are archived after `NONPCC_DAYS = 90`, except `device_set` and `badge_set`.
* `archive/routing-prefs.jsonl`: default/alternate routing per part revision — append-only, **newest line wins**.

### 3.3 `catalog.db` is an index, not a store
* SQLite (`node:sqlite`, Node ≥ 22.13), built by `catalog.js` from the live log + archive + `master.jsonl` legacy lines. Tables: `parts`, `pccs`, `ops`, `segs`, `serials`, `notes`, `meta`, FTS5 `find` (trigram). WAL mode.
* **Nothing may exist only in catalog.db.** Deleting `catalog.db*` must lose nothing: it is rebuilt at start-up when `PRAGMA user_version` ≠ `SCHEMA` (drop + recreate + re-ingest) or with `node server.js --rebuild-catalog`.
* **Changing the schema = bump `SCHEMA` in `catalog.js`** and edit `DDL`. No migrations.
* Without Node 22.13+ the shop floor still runs; only part history/search/export are off (`CAT.ok()` false) — guard new catalog uses with `CAT.ok()`.
* Test accounts: PCCs starting `TEST-` or PO `TEST` are flagged `is_test`.

### 3.4 `master.jsonl` = shop knowledge, append-only, one JSON per line, discriminated by `t`
* `legacy_pcc` — an imported Estitrack order (`tools/estitrack-import.js history`): pcc, po, cust, pn, rev, part, qty, ordered, required, status (`C` closed, `O` open, `V` void skipped), qty_made, `ops[]` (n, planned_mc, mc, est/act hours, good, scrap, first/last date). Feeds part history and the Estitrack pilot release. A PCC that has floor events is **never overwritten** by a legacy line.
* `setup_note` — programmer notes per part/rev/op (`POST /api/setup-note`, written by `masterAppend`). `part_info` — part facts. `quote`/`sale` lines from the price import also live in `pricebook.jsonl`.
* `--fresh` import rewrites the file but **first copies it to `master.before-fresh-<date>.jsonl`** and carries over every non-`legacy_pcc` line.
* Never edit a line by hand; add a newer line. Readers re-read when the file's mtime changes (`legLoad`, `masterKnow`).

### 3.5 Other stores
| File | Kind | Rule |
|---|---|---|
| `quotes.jsonl` | append-only | **last line of an `id` is the current quote** (`qAll()`); ids are `Q-<year>-<nnnn>`; `quote-save` always appends the whole record |
| `pricebook.jsonl` | append-only | price history lines `t:'quote'|'sale'` from the import |
| `packdata.jsonl`, `deliveries.jsonl` | append-only | pack and delivery-note data, last line per key wins |
| `devices.json` | small JSON, rewritten | `{ <did cookie>: {did, machine, ip, updated} }` — registered tablets/PCs; **the role of every request comes from here** |
| `stations.json`, `thresholds.json`, `cam-factors.json`, `machine-names.json`, `po-colours.json`, `saver-content.json`, `rates.json` | small settings JSON, rewritten whole | single writer = the server; backed up daily |
| `machines-ref.json` | config (import of Estitrack MACH_TYP) | **contains company hourly rates: never commit** (`examples/machines-ref.example.json` has fake ones; `npm run setup` copies it) |
| `heattreat.json` | config | heat treatment procedure catalogue |

### 3.6 Files (the vault)
* `vault.js` keeps every drawing, ballooned drawing (`_FO`), BOM, 3D model, video, heat-treatment log and quote drawing **once**: `vault/<2-char>/<sha256>`; `vault/manifest.jsonl` has `file` lines (hash, size, ext) and `link` lines (hash→kind/pn/rev/pcc/op/name). A hard link is used where the filesystem allows (no extra disk), else a copy.
* The working copies stay where the code expects them (`uploads/drawings/<pcc>.pdf`, `uploads/ballooned/…`, `uploads/boms/…`, `uploads/library/<pn>__<rev>/…`, `models/`, `videos/`, `uploads/htlogs/…`, `uploads/quote-pdf/<id>.pdf`, `uploads/quote-models/<id>/model.step`). A sweep (start-up + hourly, one file at a time, low priority) hashes anything new into the vault.
* **Nothing is deleted when a PCC closes.** Hand-off copies, never moves. Repeat orders get the earlier PCC's files through `POST /api/inherit` (hard links), so "upload once at quoting, never again".
* Thumbnails/critical dimensions/page pictures: `uploads/drawings/<pcc>/p#.jpg`, `t.jpg`; critical-dimension data via `/api/crit`.

### 3.7 Backups
* `backupTick()` (daily) copies the live log to `backups/events-<day>.jsonl` and **verifies the copy** (every line parses, `seq` rises, not behind the live log) → `backups/backup-status.json`. Also copies devices, stations, archive, quotes, master, vault manifest. 14 dailies kept, then the 1st of each month forever. `JOBBACKUP` should point to **another drive**.
* `tools/restore.js` checks/restores a backup (**stop the server first**). `tools/clean-test-data.js` moves test data into `_old-data/<date>/` (never deletes).

### 3.8 Rewrite rules (the only places a data file is replaced)
`compact()` (tmp + rename), small settings JSON files, `master.jsonl --fresh` (with backup copy), `catalog.db` rebuild. Anything else that rewrites `events.jsonl`, `master.jsonl`, `quotes.jsonl`, the archive or the vault manifest is a bug.

### 3.9 Time, ids, keys
* All timestamps are epoch **milliseconds** (server clock); dates as `YYYY-MM-DD` text. Working calendar in `calendar.js` (Mon 06:30 → Fri 13:00, SA public holidays).
* Part keys: `CAT.key(pn)` = upper-case, whitespace collapsed; revision key `CAT.revKey` (`''`/`-` → `-`). Vault/quote matching uses `pnKey` (alphanumerics only).
* PCC = string (`"25846"`, legacy ids can be odd like `".F.1110"`). `TEST-…` = test PCC.

---

## 4. Event types (the vocabulary of the log)

`job_release` (d.job = the released job incl. route[] and `legacy:1` for Estitrack pilot), `job_withdraw`, `gen_tol` (general tolerance for a PCC: d.gen = m|f|c|none|<mm>; newest wins, read by `recFor`; default = in-house ±0.1 mm, `JOB_GENTOL`), `timer_start`/`timer_stop`-style segments (`timer_start`, `break_start`, `break_end`), `count` (good parts), `scrap`, `op_complete`, `shift_start`/`shift_end`, `serial_set`, `qc_request`/`qc_claim`/`qc_meas`/`qc_tick`/`qc_all`/`qc_ready`/`qc_release` (d.kind `pre`|`finals`), `fa_sent` (first article), `prog_pick`/`prog_drop`/`prog_start`/`prog_stop`/`prog_done`, `op_alloc`/`op_share`/`op_unshare`, `issue_ticket`/`ticket_resolve`, `note`/`recheck`, `docs_set`/`pack_set` (close-out checklist), `cycle_set`, `cam_est`, `sched_order`, `sign`, `device_set`/`badge_set`, `sim_off`, `tick`/`tick_all`. The folding logic lives in `server.js` (`jobOf`, `summarise`, `eff`, `buildFlow0`, `closeState`) and `catalog.js` (`extract`). When you add a type: (1) the tablet posts it, (2) fold it where state is derived, (3) decide whether `catalog.js` should index it, (4) add a test.

---

## 5. Roles and permissions

There are no user accounts. **A device registers once** (`/devices`, settings PIN) and gets a cookie `did`; `devices.json` maps it to a station name; the **name prefix is the role**:

| Name starts with | Helper | Can |
|---|---|---|
| `Management` | `isMonitor` | everything; releases PCCs, closes off, quotation status, pilot release |
| `Admin` | `isAdmin` | like Management for order/pack/delivery work (`isDesk` = Management or Admin) |
| `Supervisor` | `isSup` | live overview, scheduler, **Balloon check** (may replace a ballooned drawing and edit critical dimensions) |
| `Quote` | `isQuote` | build quotes (not change status); read-only scheduler and part history |
| `Monitor` | (wall display) | live overview only (not Management: `isMonitor` matches only names starting `manage`) |
| `PM…`/`PT…`/`PW…`/`Prog…` | `isProg` | Companion page: models/videos/notes/critical dimensions/hand-off |
| machine ids (`M05`, `L02`, `WC04`, `HT-01`, `QC1`…) | — | operator tablets: post events for their own station |

Extra lock: **Management PIN** (`JOB_MGMT_PIN`, default = settings PIN) via cookie `msess` for badges, close-out, part history, time export, screen messages (`unlocked(req)`, 5 wrong tries → 5 min IP lockout, `JOB_LOCK_MIN` idle minutes). Management **Quotations** is view-only (Sent / Accepted / Rejected) and enforced **server-side** in `quote-save`.

`JOB_OPEN_UPLOAD=1` opens all role checks (dev/test only; **never in production**).

---

## 6. File-by-file guide

### 6.1 Server and shared modules (repo root)

| File | What it is / how it ties in |
|---|---|
| `server.js` (~10k lines) | The whole backend. Sections (search these banners): event log & cache (`readAll`, `appendEvent`) → catalogue + backups (`catStart`, `backupTick`) → quotes/price book/materials (`qAll`, `pbLoad`, `rateMap`) → legacy/Estitrack pilot (`legLoad`, `legPilot`, `legJob`) → vault + master (`vaultResolve`, `masterAppend`) → close-off (`compact`, `closePccs`, `loadLedger`) → scheduler/allocation → uploads, library, hand-off, ballooned drawings → QC/measurement + 3D PDF queue (`R3D`, `S3D`, `PYTHON`) → request handler (the big `if (url === …)` chain) → listen. |
| `catalog.js` | SQLite part-history index (`init`, `ingest`, `legacyIngest`, `part`, `search`, `extract`, `pccMap`, `key`, `revKey`, `stats`, `isFresh`, `ok`). Pure function of the log. |
| `vault.js` | Hash-named file store + manifest (`put`, `sweep`, `list`, `find`, `verify`, `stats`). |
| `quotemodel.js` | Server side of the quote CAM planner: runs `step3d/quoteplan.py` on an uploaded STEP (`POST /api/quote-model`), stores under `uploads/quote-models/<id>/`. |
| `rates.js` | Exchange-rate fetch/store (`rates.json`), refreshed every 6 h; `tools/update-rates.js` is the cron/Task Scheduler variant. |
| `calendar.js` | Working calendar + SA holidays; **shared by browser and server**. |
| `spec.js` | Parses expected size/tolerance from a ballooned dimension's text (ISO 2768 general tolerances) and checks measured values; **same file runs in browser and server** (the server re-checks every QC value). |
| `assist.js` | Quote "Part assistant": billet size, machining approach, rough times from STEP/size; config in `CFG` (override with `assist.json`); runs in browser and node. |
| `ui.css` | Shared styling. `logo.png`, `po-colours.json`, `saver-default.json` branding/defaults. |
| `heattreat.json` | Heat-treatment procedures (used by quote and PCC pack). |
| `vendor/` | `pdf.min.mjs`, `pdf.worker.min.mjs`, `pdf-lib.min.js` (+ licences). Served at `/vendor/…`. Do not edit. |

### 6.2 Browser pages (one `.html` = style + markup + one script; each has a PAGE comment on top)

| Page | Role / purpose | Main endpoints |
|---|---|---|
| `index.html` | **The shell.** Operator tablet screens (timers, counts, FA, QC, heat treat, packing), Management/Supervisor/Admin/Quote screens (tabs host other pages in an iframe `#schslot`), Estitrack pilot card (`legCard`), `VER` string (read by the server: `pageVer`). The biggest file; state object `S`, `render()`. | `/api/event(s)`, `/api/jobs`, `/api/flow`, `/api/crit`, `/api/htlog`, `/api/legacy*`, `/api/monitor`, `/api/status` … |
| `quote.html` | Quote builder + quotations board. `RO` flag = Management/Admin view-only; "Release to floor" on Accepted quotes. | `/api/quote-*`, `/api/materials`, `/api/analyse` |
| `upload.html` | **Release worker.** `?auto=<quoteId>&po=` creates PCCs from an accepted quote (drawing/STEP come from the quote, repeats via `/api/inherit`), runs ballooning, saves quote as won with PCCs. `?bench=1` = TEMPORARY test bench. | `/api/job`, `/api/pcc-next`, `/api/upload`, `/api/inherit`, `/api/quote-*`, `/api/balloonlib*` |
| `schedule.html` | Scheduler: machine allocation, capacity, due dates. | `/api/sched`, `/api/pcc`, `/api/signer` |
| `plan.html` | Production plan view/sheet. | `/api/plansheet`, `/api/monitor` |
| `parts.html` | Part history (search, PCC history, routing prefs, setup notes, vault files). PIN-locked. | `/api/part*`, `/api/setup-note`, `/api/export` |
| `companion.html` | Programming page: models (STL) and videos per operation, critical dimensions (drag onto operations; double-click inspects), CAM factor, read-only part history, setup notes. | `/api/prog`, `/api/crit`, `/api/upload`, `/api/lib/*` |
| `balloon-edit.html` | Balloon editor (add/move/delete/renumber, ★ critical, save/print). | `/api/ballooned`, `/api/balloonrules`, `/api/upload`, `/api/crit` |
| `balloon-check.html` | Supervisor/Management search of a PCC → editor → print. | `/api/ballooned`, `/api/jobs`, `/api/crit` |
| `qcentry.html`, `qcreport.html` | QC size entry per balloon/serial; printable final inspection report. | `/api/meas`, `/api/report3d`, `/api/jobs` |
| `pack.html`, `delivery.html`, `won.html` | Job pack, delivery notes, "Orders on the floor". | `/api/pack`, `/api/delivery`, `/api/won` |
| `closeout.html` | Close-off of finished PCCs (finals + docs + pack ready → archive). PIN-locked. | `/api/closeout*` |
| `handoff.html` | Programmer pulls drawing/ballooned/models for a PCC (copies, never moves). | `/api/handoff*` |
| `export.html` | Time export (hours per PCC/op/operator). PIN-locked. | `/api/export` |
| `badges.html`, `comms.html` | Operator badges (RFID cards, and printed employee QR badges `EMP:<number>`); screen messages / screen-saver content. | `/api/badges`, `/api/badge?uid=`/`?emp=`, `/api/saver-*` |
| `test3d.html` | 3D PDF test bench (STEP → 3D PDF helper). | `/api/t3d/*` |

### 6.3 Browser scripts (shared, served by the server)

`balloon.js` — drawing ballooning engine: pdf.js reads outlines/lines/text, groups dimension glyphs, places balloons in white space, rewrites the PDF as `<name>_FO.pdf` with pdf-lib; `Balloon.run(bytes, pdfjs, PDFLib, progress)`. Runs **in the browser on a Management PC** (not the server). `camplan.js` — quote add-on that calls the planner after a STEP drop and fills routing/stock. `stlview.js` — plain-WebGL STL viewer (tablet, part history, companion). `methodview.js` — method overview of a part revision (ops, model, video, drawing pages, notes). `awake.js` — keep-screen-on + screen saver (per device, `localStorage awakeCfg`). `gear.js` — settings wheel on standalone pages.

`qrcode.js` — offline QR generator (SVG), ES5, also `require`-able in Node: `QR.svg`, `QR.matrix`, `QR.jobText`/`QR.parseJob` (job card `PCC:<pcc>;PO:<po>` on the pack cover), `QR.empText`/`QR.parseEmp` (employee badge `EMP:<number>`). The payloads are a **contract with TiTaVEND**: see `docs/QR-CODES.md` before changing them. Served at `/qrcode.js` (404 at once if missing: the pack loads it parser-blocking).

### 6.4 `step3d/` (Python helpers, called by the server through `child_process`)

`step2pdf3d.py` (STEP → 3D PDF + live HTML viewer, dimension table), `batchreport.py` (batch inspection PDF: matrix per serial, CMM appendix), `jt_report.py` (the tracker's entry point: files + measured results of one PCC → `uploads/reports/<PCC>/`), `quoteplan.py` + `camdata.json` (STEP → rough machining plan and times; calibration data), `check_helpers.py` (`--missing` prints what pip still needs), `requirements.txt` (cadquery-ocp, numpy, pymeshlab, reportlab, pypdf, pdfplumber, pillow; **Python 3.10–3.12**). The Python env lives **outside** the program folder (`%ProgramData%\JobTrackerHelpers\venv` / `~/.jobtracker-helpers/venv`, `JOB_HELPERS`); the server finds it in `PYTHON` resolution order: `JOB_PYTHON` → helpers venv → `step3d/venv` → system python. Jobs: when a PCC's finals are accepted the 3D PDF is queued (`R3D`), built one at a time, checked, retried on failure (`R3DRETRY`), state in `uploads/reports/<PCC>/status.json`.

### 6.4b `titavend/` (a SEPARATE program: the tool store)

TiTaVEND (tool vending / stock / orders / tooling budget, rebuilt from the TitaVend Excel workbook) lives here only to keep the code in one place. It is **Python (standard library) + SQLite**, has its own server (`titavend/server.py`, port 8080), its own Windows installer and its own README. It shares **no data and no code** with the job tracker: the only link is the PCC, read from the job card QR, plus the employee badge QR. Its database, tool pictures and backups live in `titavend/data/` on the server PC and are never committed. The job tracker's rules (Chrome 68, zero npm runtime deps) do not apply to it; its own rules are at the top of `titavend/server.py` and `titavend/db.py` (append-only stock ledger, all-or-nothing transactions).

### 6.5 `tools/` (run by a person, never by the server)

`estitrack-import.js` (**read-only** on the Estitrack DATA copy: `machines`, `history` [`--fresh`], quotes/prices; never reads EMPLOYEE.DBF or q_cust.dbf), `dbf-scan.js` (FoxPro .DBF reader/scanner), `restore.js`, `clean-test-data.js`, `update-rates.js`, `loadtest.js` (35 tablets + monitors simulation; `--quote`). `.bat`/`.sh` wrappers in the root (`INSTALL-HELPERS`, `IMPORT-ESTITRACK-*`, `GO-LIVE-ESTITRACK`, `CLEAN-TEST-DATA`).

### 6.6 Dev tooling

`scripts/check.js` (syntax, Chrome-68 rules, no company data tracked), `scripts/setup.js`, `scripts/gen-docs.js` (→ `docs/INDEX.md`), `tests/` (`node --test`: real server in a temp dir; `db-rules.test.js`, `roles.test.js`), `.github/workflows/ci.yml`.

---

## 7. Key flows (how pieces tie together)

**Quote → floor.** Quote station builds a quote (`quote.html`; drawing PDF → `POST /api/quote-pdf`, STEP → `POST /api/quote-model` → planner → routing). Management marks Sent/Accepted (server enforces who may). On an Accepted quote: *Release to floor* → `upload.html?auto=<id>&po=<PO>`: `POST /api/pcc-next` (PCC number), `POST /api/job` (appends `job_release`), uploads the quote's drawing + STEP to the PCC (`/api/upload`), pages + ballooning (`balloon.js`), then `POST /api/quote-save` status `won` with PCC numbers. Repeat part: `/api/inherit` hard-links the earlier PCC's files.

**Estitrack pilot.** `tools/estitrack-import.js history <DATA> [--fresh]` → `master.jsonl` `legacy_pcc` lines. `legPilot(days)` offers open orders (status ≠ C/V, qty_made < qty, has floor ops, recent activity) → `POST /api/legacy/pilot?on=1&days=N&only=<pccs>` appends `job_release` with `legacy:1`. **Hours = remaining** (`legOpHours`: planned − booked, finished ops dropped).

**Shop floor.** Tablet posts events; server folds them; Monitor/Scheduler poll `/api/monitor`, `/api/sched`, `/api/flow`. Programmer picks → Companion. QC: `qc_request` → `qc_claim` → `qc_meas` (server re-checks with `spec.js`) → `qc_release` kind `finals` → 3D PDF queued.

**Close-off.** Finals + docs + pack ticked → `POST /api/closeout/close` → `compact()` → archive + ledger → `catalog.db` (part history).

**Part history / repeat order.** `catalog.js` answers `/api/part*`; `vault.list(pn, rev)` returns every file ever kept for the part; setup notes come from `master.jsonl`.

---

## 8. Environment variables (all optional)

`PORT` (3000) · `SETUP_PIN` (1234) · `JOB_MGMT_PIN` · `JOB_LOCK_MIN` (20) · data locations: `JOBLOG`, `JOBMASTER`, `JOBCATALOG`, `JOBBACKUP`, `JOBARCHIVE`, `JOBUPLOADS`, `JOBVAULT`, `JOBMODELS`, `JOBVIDEOS`, `JOBDEVICES`, `JOBSTATIONS`, `JOBPRICEBOOK`, `JOBRATES`, `JOBCAM`, `JOBNAMES`, `JOBMACHREF`, `JOBPOCOL`, `JOBSAVER`, `JOBPACK`, `JOBDELIV`, `JOB_PLAN_DIR` · helpers: `JOB_HELPERS`, `JOB_PYTHON`, `JOB_STEP3D_DIR`, `JOBFFMPEG`, `QUOTEPLAN`, `JOB_3DPDF_DIR`, `JOB_3DPDF_TIMEOUT_MIN` · test/dev: `JOB_OPEN_UPLOAD`, `JOB_NO_SAMPLES`, `JOB_ONE_TABLET`/`--one-tablet`, `JOB_KEEP_ORIGINALS`, `JOB_PLAN_HOURS`. Flags: `--rebuild-catalog`.

---

## 9. Working rules for an agent

1. **Read the section of `server.js` you change** and the matching rule in Section 3. Search by banner comment or function name (`docs/INDEX.md` gives line numbers).
2. **Writes:** use `appendEvent` for floor events; append-only helpers for the other stores. Cap input lengths (`slice(0, n)`) like the existing routes. Validate roles server-side, never only in the page.
3. **Browser code:** ES5 style, no `?.`/`??`/`inset`; escape every inserted string with the page's `esc()`; tablets are slow — avoid polling storms (use the `after=<seq>` pattern).
4. **Server load:** a request must not re-read/re-parse the whole log. Use `CACHE`, `jobsCache`, the answer cache, incremental builders. Long work goes to child processes or low-priority chains (`setImmediate`).
5. **Never put company data in git** (`.gitignore` lists it; `npm run check` fails if tracked). No customer names, rates or drawings in tests or fixtures.
6. After changing code: `npm run format`, `npm run check`, `npm test`; if you add a route run `npm run docs`; update `docs/SHOP-MANUAL.txt`/release notes for user-visible changes.
7. A feature that must survive on live data needs an upgrade path: old `events.jsonl` lines, `master.jsonl` formats and `devices.json` must keep working (add tolerant readers, never require a migration).

## 10. Known gaps (see `docs/ROADMAP.md`)

Planner untested on real STEP files; Windows installer untested; real Estitrack import being validated on live data; tablet setup-notes screen at set-up time, inventory, Xero, financial summary, packing list/invoice, certificate wording, supervisor sign-off, patrol/first-off templates are not built. `server.js` and `index.html` are large single files (see the refactor plan).
