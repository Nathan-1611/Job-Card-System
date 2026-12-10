# Job tracker: developer handover

## Read this first

This guide explains what was built in the job tracker (the machine-shop timing, quoting and ERP system for Ti-TaMED), **why** each piece exists, **how data moves** through it, and **what to change** if the back end is replaced or extended. It is written for the developer and for any AI agent he uses. Nathan is on leave; this page is the hand-over.

- **Every screenshot is from a test copy with fictional data** (ACME, Cape Optics, PCC 25846...). Nothing here is customer data.
- Short rule of thumb: **the floor writes events, everything else is derived from them.** If you remember only one thing, remember that.
- Existing detail you should read next, in this order: `AGENTS.md` (whole system, rules), `docs/DATABASE.md` (data rulebook), `docs/INDEX.md` (every route and function with line numbers), `docs/stage-a/FUNCTION-MAP.md` (Nicolas, what each capability does and its test evidence), `docs/QR-CODES.md`, `docs/quoting/QUOTE-BACKEND.md`.
- This guide does not replace those. It is the **map and the story** that connects them.


## What is where right now (branches)

| Branch / place | What it holds | On GitHub? |
|---|---|---|
| `main` | Nathan's v1.0 code plus one small change: Prettier pinned to 3.8.5 so the style check stays green. Still contains the 3D PDF feature. | Yes |
| `airwave/stage-a-function-map` | Nicolas: function map, characterisation tests, one-page quoting, part library, Stock lookup, commercial import (PostgreSQL rehearsal). | Yes |
| `feature/balloon-quick-editor` | Quick balloon page, editor quick mode, v0.99 balloon rules (size, no balloons on notes/title block/tables), delete with undo. | Yes |
| `feature/pack-qr-code`, `feature/qr-badges-titavend` | QR code on the job pack cover, printed employee QR badges, tablets read `EMP:`, TiTaVEND tool store (separate program). | Yes |
| `feature/titavend-badge-lookup` | TiTaVEND asks the job tracker who a scanned badge belongs to (`/api/badge?emp=`). | **No, local** |
| `integrated-local` | Everything above merged together as a proof it fits (68 of 68 tests pass). Test bed only. | **No, local** |
| local `main` (14 commits ahead) | Older 3D PDF history, then its removal. | **No, local** |

> **Warning.** The pack-cover QR code and the badge QR codes are **not** in the live shop install or in `main`. They exist only on the `feature/qr-*` branches and in `integrated-local`. Until a branch is merged and an update is made, the printed cover has no QR code.

![The job pack cover with the QR code top left (from the combi](images/pack-cover-qr.jpg)

*The job pack cover with the QR code top left (from the combined local build, fictional PCC 25846 / PO 4500123). It holds `PCC:25846;PO:4500123`.*


## The system in one picture

**Diagram: The system in one picture**

```mermaid
flowchart LR
  T["Machine tablets<br/>index.html (Chrome 68)"]
  M["Management / Quote PCs<br/>index.html, quote, schedule"]
  P["Programming PCs<br/>companion.html"]
  S["server.js<br/>one Node process, no framework<br/>roles + routes + folding"]
  E["events.jsonl<br/>the floor truth (append-only)"]
  K["master, quotes, pricebook,<br/>part-library (.jsonl)"]
  V["vault/, uploads/, models/<br/>files by SHA-256"]
  C["catalog.db (SQLite)<br/>rebuildable index"]
  H["step3d/*.py, ffmpeg<br/>child processes"]
  TV["TiTaVEND (separate program)<br/>reads QR codes only"]
  T -->|POST /api/event| S
  M -->|/api/...| S
  P -->|/api/prog, /api/crit| S
  S -->|appendEvent| E
  S -->|append| K
  S -->|put / sweep| V
  E -->|ingest| C
  S -->|spawn (low priority)| H
  TV -->|GET /api/badge?emp=| S
```

Edges (text form): Machine tablets -> server.js [POST /api/event]; Management / Quote PCs -> server.js [/api/...]; Programming PCs -> server.js [/api/prog, /api/crit]; server.js -> events.jsonl [appendEvent]; server.js -> master, quotes, pricebook, [append]; server.js -> vault/, uploads/, models/ [put / sweep]; events.jsonl -> catalog.db (SQLite) [ingest]; server.js -> step3d/*.py, ffmpeg [spawn (low priority)]; TiTaVEND (separate program) -> server.js [GET /api/badge?emp=]

One Node process serves every page and every API. Tablets and PCs are just browsers. There is no framework, no build step and no runtime npm dependency, on purpose (the shop PC is a dual-core i3 running ~35 tablets).

| Constraint | Why it exists | Where enforced |
|---|---|---|
| Zero runtime dependencies | Must run for decades with only Node installed; nothing to patch. | `package.json` (only Prettier is a dev tool) |
| Chrome 68 on machine tablets | Old Android tablets. No `?.`, `??`, CSS `inset`, `flatMap` in tablet code. | `npm run check`, `scripts/browser-targets.json` |
| Plain-text append-only data | A person can read it in 30 years; backups are file copies. | `docs/DATABASE.md`, `tests/db-rules.test.js` |
| Survive a bad day | Power cuts, tablets offline for hours. | Idempotent events, whole-line reads, atomic rename |
| Program folder = data folder | Existing installs rely on it. Do not move data paths without a migration. | `docs/ROADMAP.md` |


## How it was built, step by step

This is the order the pieces were created and the reason for each one. Each step names its main files so an agent can find it.

1. **Event log and tablets (the core).** Tablets post one small event per action (start/stop timer, count, scrap, sign-off). Server appends it, state is derived. Why: offline-safe, auditable, no merge conflicts. Files: `server.js` (`appendEvent`, `readAll`), `index.html`.
2. **Device registry and roles.** No user accounts. A device registers once; its cookie maps to a station name and the name prefix is the role (`M05` operator, `Management...`, `Supervisor...`, `Quote...`, `Prog...`). Files: `devices.json`, role helpers in `server.js`.
3. **Monitor, scheduler, production plan.** Management sees the floor live, allocates operations to machines, watches due dates. Files: `schedule.html`, `plan.html`, `/api/monitor`, `/api/sched`, `calendar.js`.
4. **First article and QC.** Setup sign-offs, first-article checklist, QC claims a PCC and measures each ballooned dimension; the server re-checks every value against the tolerance. Files: `qcentry.html`, `qcreport.html`, `spec.js`.
5. **Quoting.** Quote builder with Part assistant and CAM planner (STEP model to rough setups/times). Files: `quote.html`, `assist.js`, `camplan.js`, `quotemodel.js`, `step3d/quoteplan.py`.
6. **Release to floor and ballooning.** Accepted quote plus customer PO becomes PCCs; the drawing is ballooned in the browser and the balloons become the QC checklist. Files: `upload.html`, `balloon.js`, `balloon-edit.html`.
7. **Programming (Companion).** Programmers attach models, videos, setup notes and critical dimensions per operation. Files: `companion.html`, `stlview.js`, `methodview.js`.
8. **Files, part history, close-off, backups.** Every file kept once by hash; closed PCCs move to an archive; SQLite index gives part history and repeat orders. Files: `vault.js`, `catalog.js`, `closeout.html`, `backupTick()`.
9. **Estitrack import.** Read-only import of the old FoxPro history so repeat orders and open orders carry over. Files: `tools/estitrack-import.js`, `tools/dbf-scan.js`.
10. **Paperwork.** Job pack and routing cover, first-off docs, heat treatment, delivery note, certificate of conformance. Files: `pack.html`, `delivery.html`, `heattreat.json`.
11. **Comms and screen saver.** Screen messages, "did you know" facts, safety notices on idle tablets. Files: `comms.html`, `awake.js`, `saver-default.json`.
12. **QR codes and badges.** QR on the job pack cover and printed employee QR badges; the tablets and TiTaVEND read them. Files: `qrcode.js`, `pack.html`, `badges.html`, `docs/QR-CODES.md`.
13. **RFID dock (hardware design).** A board beside each tablet reads 13.56 MHz badges and types the tag number as a Bluetooth keyboard; the server maps tag to person. Status: design only, nothing built. See the Claude Project docs `claude/RFID-DOCK-design-v0.2.md` and `rfid-dock/` (kept in the Project, not in this repository).
14. **Quote rework (Nicolas).** One-page quote builder, part library, server-side pricing, Stock material lookup, per-line release, PostgreSQL commercial rehearsal. Files: `quote-one.html`, `part-library.html`, `libraryquote.js`, `quotehandoff.js`, `quotestock.js`, `commercial/`.


## 1. Setting up a device (roles)

Open `/devices` on a tablet or PC, enter the settings PIN, and choose the machine or desk name. The server stores `{did cookie -> station}` in `devices.json`. From then on every request carries the cookie and the **name prefix decides what that device may do**. All checks are server-side.

![Tablet set-up: register which machine this tablet is (test d](images/tablet-setup.jpg)

*Tablet set-up: register which machine this tablet is (test data). This writes `devices.json`.*

| Name starts with | Role | Helper in `server.js` |
|---|---|---|
| `Management` | Everything; releases PCCs, closes off, quotation status | `isMonitor` |
| `Admin` | Order, pack, delivery work | `isAdmin`, `isDesk` |
| `Supervisor` | Live overview, scheduler, Balloon check | `isSup` |
| `Quote` | Builds quotes, read-only scheduler/part history | `isQuote` |
| `Monitor` | Wall display, read only | (display) |
| `PM..` `PT..` `PW..` `Prog..` | Programming Companion page | `isProg` |
| `M05`, `L02`, `WC04`, `HT-01`, `QC1`... | Operator tablets for that station | (station events) |

> **Note.** Sensitive desks (badges, close-out, part history, time export, screen messages) also need the **Management PIN** (cookie `msess`). `JOB_OPEN_UPLOAD=1` switches every check off: tests only, never in production.


## 2. Quoting

**Why:** a quote must be fast to build and its numbers must flow into the job, so nobody re-types routing or material. **What it does:** the quote station builds a quote in steps (part, similar past job, routing, material, price, quotation). The Part assistant suggests billet size, approach and rough time; the CAM planner reads a STEP model and proposes setups and cycle times. Quotes are saved as whole records appended to `quotes.jsonl` (the **last line of an id is the current quote**).

![Step 1: part and customer. Quantity breaks are typed here.](images/quote-1-part.jpg)

*Step 1: part and customer. Quantity breaks are typed here.*

![Step 2: start from a similar past job. Routing and times are](images/quote-2-similar.jpg)

*Step 2: start from a similar past job. Routing and times are copied from history (`/api/quote-similar`).*

![Step 3: routing. One line per operation with machine/work-ce](images/quote-3-routing.jpg)

*Step 3: routing. One line per operation with machine/work-centre and hours.*

![Step 4: material. Stock size, cost per kg, markup.](images/quote-4-material.jpg)

*Step 4: material. Stock size, cost per kg, markup.*

![Step 5: price per quantity break, profit slider, what is inc](images/quote-5-price.jpg)

*Step 5: price per quantity break, profit slider, what is included.*

![Step 6: the printable quotation (price per quantity, deliver](images/quote-6-quotation.jpg)

*Step 6: the printable quotation (price per quantity, delivery time, validity).*

![Quote helper: suggested price from past sales with a table o](images/part-assistant.jpg)

*Quote helper: suggested price from past sales with a table of earlier prices.*

![Part assistant demo from the first build: billet, approach, ](images/part-assistant-demo.jpg)

*Part assistant demo from the first build: billet, approach, watch-outs, rough time.*

![The quotations board: Draft / Sent / Accepted / Rejected. Ma](images/quotes-board.jpg)

*The quotations board: Draft / Sent / Accepted / Rejected. Management sees it view-only; status changes are enforced on the server in `quote-save`.*

| Piece | File | Rule worth knowing |
|---|---|---|
| Quote builder | `quote.html` (original), `quote-one.html` (one-page, Nicolas) | Saves with `POST /api/quote-save`; whole record appended |
| Part assistant | `assist.js`, `step3d/jt_report.py --analyse` | Runs in browser and Node; constants in `CFG` are placeholders to calibrate |
| CAM planner | `quotemodel.js`, `camplan.js`, `step3d/quoteplan.py`, `camdata.json` | Python 3.10-3.12 helper, low priority; not tested on real STEP files yet |
| Part library | `partlib.js`, `part-library.jsonl`, `part-library.html`, `part-edit.html` | A library part describes how to make and price; each accepted line owns qty, date, PCC |
| Server pricing | `libraryquote.js`, `partcalc.js`, `quotemat.js` | The browser can no longer supply saved prices |
| Stock lookup | `quotestock.js`, `docs/quoting/STOCK-LINK.md` | Read-only Stock client; snapshots of the chosen piece |


## 3. Releasing an order to the floor

**Why:** upload files **once** (at quoting) and never again. On an Accepted quotation the order desk types the customer PO and presses **Release to floor**. `upload.html?auto=<quoteId>&po=<PO>` is the worker: it asks for the next PCC number (`/api/pcc-next`), appends a `job_release` event (`/api/job`), takes the drawing and STEP model from the quote, balloons the drawing, and saves the quote as won with its PCCs. A repeat part takes every file of the earlier order through `/api/inherit` (hard links).

![Release an order to the floor (older Order desk page).](images/release-floor.jpg)

*Release an order to the floor (older Order desk page).*

![Releasing a quotation: per-line status, PO and confirmed dat](images/releasing.jpg)

*Releasing a quotation: per-line status, PO and confirmed date (test data).*

> **Note.** In the newer per-line flow (`docs/quoting/QUOTE-BACKEND.md`) each accepted line is released separately with `POST /api/quote-release`. The server saves a pending request first, so retrying the same line reuses its PCC and event id: **no duplicate jobs**.

> **Warning.** Ballooning runs in the browser. Keep the release page open until it says Done.


## 4. Ballooning (drawing to inspection checklist)

**Why:** QC measures against numbered dimensions on the drawing. Doing that by hand takes a long time; the engine finds every dimension and places a numbered balloon, and a person fixes the few mistakes.

**Diagram: Ballooning pipeline (runs in the browser, server stores the result)**

```mermaid
flowchart LR
  p["Drawing PDF<br/>(quote or quick page)"]
  r["pdf.js reads lines,<br/>outlines, text"]
  g["group dimensions; skip NOTES,<br/>title block, tables"]
  pl["place in white space<br/>(R = 0.75 x median)"]
  w["pdf-lib writes<br/><name>_FO.pdf (layer FO)"]
  e["balloon-edit.html<br/>add, move, delete, undo, star"]
  ru["/api/balloonrules<br/>learned rules"]
  sv["Save: /api/upload, /api/crit<br/>(kept in vault)"]
  p --> r
  r --> g
  g --> pl
  pl --> w
  w -->|human fixes| e
  ru -->|read| g
  e -->|learn| ru
  e -->|save| sv
```

Edges (text form): Drawing PDF -> pdf.js reads lines,; pdf.js reads lines, -> group dimensions; skip NOTES,; group dimensions; skip NOTES, -> place in white space; place in white space -> pdf-lib writes; pdf-lib writes -> balloon-edit.html [human fixes]; /api/balloonrules -> group dimensions; skip NOTES, [read]; balloon-edit.html -> /api/balloonrules [learn]; balloon-edit.html -> Save: /api/upload, /api/crit [save]

![The engine output on a plain test drawing: balloons are anno](images/balloon-engine.jpg)

*The engine output on a plain test drawing: balloons are annotations on a layer called FO.*

![A real-style drawing after ballooning (test file).](images/balloon-result.jpg)

*A real-style drawing after ballooning (test file).*

- **Engine:** `balloon.js` exposes `Balloon.run(bytes, pdfjs, PDFLib, progress, opt)`. It runs in the browser, not on the server. Output is `<name>_FO.pdf`.
- **Rules (v0.99 behaviour, restored):** balloon radius `R = 0.75 x median dimension size`; **no balloons** on NOTES blocks, numbered note lines, the title block, the revision table or other tables; learned rules come from `/api/balloonrules`.
- **Editor:** `balloon-edit.html` adds, moves, deletes (an X per measurement with Undo/Redo), renumbers, and marks a dimension critical with a star. Pan and Ctrl+wheel zoom. Save writes the ballooned PDF and the critical dimensions (`/api/upload`, `/api/crit`).
- **Quick page:** `balloon-quick.html` is for any PC. Drop drawing PDFs, get a ballooned PDF and a CSV. It saves **nothing** on the server. "Edit balloons" opens the same editor in quick mode (`?quick=<id>`): the editor reads and returns the PDF through `window.opener.balQuickGet/balQuickSave`. Details: `docs/BALLOONING-quick-and-editor.md` (on branch `feature/balloon-quick-editor`).
- **Balloon check:** Supervisor/Management search a PCC, open the editor, fix and print (`balloon-check.html`).

![The balloon editor: list on the right, click selects and scr](images/balloon-editor.jpg)

*The balloon editor: list on the right, click selects and scrolls to the balloon.*

![The editor opened from the quick page on the stand-in test d](images/balloon-quick-ed.jpg)

*The editor opened from the quick page on the stand-in test drawing.*

![Balloon check: find a PCC, then Check / fix.](images/balloon-check.jpg)

*Balloon check: find a PCC, then Check / fix.*


## 5. On the machine: the operator tablet

**Why:** the shop needs real hours per operation and per operator without paperwork. The operator signs in with a badge, runs the setup checklist, starts the timer, counts good parts and scrap, and reports issues. Every tap is one event (see "How data moves").

![Setup checklist for operation OP20; sign off all items, then](images/op-setup.jpg)

*Setup checklist for operation OP20; sign off all items, then start the setup timer.*

![A batch is running: count good parts and scrap, stop the bat](images/op-running.jpg)

*A batch is running: count good parts and scrap, stop the batch timer.*

![An issue reported to programming blocks the machine until it](images/op-issue.jpg)

*An issue reported to programming blocks the machine until it is resolved.*

![First-article inspection: checks before the first part is re](images/first-article.jpg)

*First-article inspection: checks before the first part is released.*

- Events involved: `timer_start`, `break_start/end`, `count`, `scrap`, `op_complete`, `qc_request`, `qc_claim`, `qc_meas`, `qc_release`, issue/ticket events (full list: `AGENTS.md` section 4).
- Tablets poll `GET /api/events?after=<seq>` about every 3 seconds. Answers are tiny and cached (ETag + gzip). Never make a tablet re-read the whole log.


## 6. Quality control

**Why:** one trusted measurement per ballooned dimension, checked against the tolerance on the drawing. QC claims a PCC, enters sizes one dimension at a time per serial, and the **server re-checks every value** with `spec.js` (the same file also runs in the browser). Finals are released only when all dimensions are in.

![QC queue and the next operation on the part.](images/qc-queue.jpg)

*QC queue and the next operation on the part.*

![Size entry for balloon 2 of the part: allowed range, serial,](images/qc-size.jpg)

*Size entry for balloon 2 of the part: allowed range, serial, number pad.*

![A value that does not fit the balloon gets a "right dimensio](images/qc-warn.jpg)

*A value that does not fit the balloon gets a "right dimension?" warning before it is saved.*

![Final inspection report (print).](images/qc-report.jpg)

*Final inspection report (print).*

> **Note.** General tolerance defaults to in-house +/-0.1 mm (`JOB_GENTOL`); it can be read from the title block or set per PCC with a `gen_tol` event (newest wins). Recorded values are re-checked whenever the tolerance changes.


## 7. Programming (Companion)

**Why:** the programmer must see what is coming, attach the program, 3D model, video and setup notes per operation, and mark critical dimensions. Moving an already-programmed operation records the old machine so the programmer is told to re-post. Programmers see **no prices**.

![Programming PC: milling machines on the floor and PCCs waiti](images/prog-floor.jpg)

*Programming PC: milling machines on the floor and PCCs waiting for programming.*

![Machine status tiles (setup, first article, running, standin](images/prog-machines.jpg)

*Machine status tiles (setup, first article, running, standing, lunch).*

- Files: `companion.html`, `stlview.js` (STL viewer), `methodview.js` (method overview per part revision), `/api/prog`, `/api/crit`, `/api/setup-note` (written to `master.jsonl`).
- Hand-off: `handoff.html` copies drawing/ballooned/models for a PCC to a USB folder (copies, never moves).


## 8. Management: monitor, scheduler, plan

![Management overview: hours, on-time delivery, utilisation, s](images/mgmt-overview.jpg)

*Management overview: hours, on-time delivery, utilisation, scrap, orders and their operations.*

![The wall monitor / production control view.](images/monitor-wall.jpg)

*The wall monitor / production control view.*

![Scheduler: operations as bars on machines, colour by order, ](images/scheduler.jpg)

*Scheduler: operations as bars on machines, colour by order, drag to reassign (needs the right sign-off).*

![Week view of the scheduler.](images/scheduler-week.jpg)

*Week view of the scheduler.*

- Each operation's machine is the **latest `op_alloc` event**. The quote's machine is a guess until programming commits.
- Scheduler changes need management plus the head of each discipline touched (badge sign-off; `/api/signer`).
- Working calendar (Mon 06:30 to Fri 13:00, SA holidays) is `calendar.js`, shared by browser and server.


## 9. Part history, files and repeat orders

**Why:** a repeat order must start with everything from last time: drawing, balloons, models, videos, setup notes, hours actually taken. `catalog.js` answers searches from a SQLite index that is rebuilt from the logs; `vault.js` keeps every file once by SHA-256.

![Part history: find a part, a customer or an old job.](images/part-history.jpg)

*Part history: find a part, a customer or an old job.*

![One part: PCCs, hours per operation, setup notes, files kept](images/part-detail.jpg)

*One part: PCCs, hours per operation, setup notes, files kept for it.*

- `catalog.db` is **disposable**. Delete it and it is rebuilt at start-up (or `node server.js --rebuild-catalog`). Change its schema by bumping `SCHEMA` in `catalog.js`; there are no migrations.
- Nothing is deleted when a PCC closes. `archive/closed-pccs.jsonl` is the ledger (a `reopen` line undoes a close).

**Diagram: Where data lives and what may be rewritten**

```mermaid
flowchart LR
  l["LIVE open work<br/>events.jsonl"]
  a["ARCHIVE closed work<br/>archive/*.jsonl"]
  m["KNOWLEDGE<br/>master.jsonl, quotes.jsonl,<br/>part-library.jsonl"]
  f["FILES<br/>vault/ (hash) + uploads/"]
  i["INDEX (disposable)<br/>catalog.db"]
  s["SETTINGS (rewritten whole)<br/>devices.json, stations.json ..."]
  b["BACKUPS<br/>backups/ (another drive)"]
  l -->|compact() on close| a
  l -->|ingest| i
  a -->|ingest| i
  m -->|legacy + notes| i
  l -->|daily, verified| b
  f -->|manifest| b
```

Edges (text form): LIVE open work -> ARCHIVE closed work [compact() on close]; LIVE open work -> INDEX (disposable) [ingest]; ARCHIVE closed work -> INDEX (disposable) [ingest]; KNOWLEDGE -> INDEX (disposable) [legacy + notes]; LIVE open work -> BACKUPS [daily, verified]; FILES -> BACKUPS [manifest]

**Diagram: Life of an order: quote to archive**

```mermaid
flowchart LR
  q["Quote builder<br/>quote-one / quote.html"]
  qs["quotes.jsonl<br/>last line of an id wins"]
  ac["Management marks<br/>Accepted + enters PO"]
  rl["POST /api/quote-release<br/>(upload.html worker)"]
  jr["job_release event<br/>PCC created"]
  bl["Drawing ballooned<br/>in the browser (balloon.js)"]
  pg["Programmer: models, video,<br/>setup notes, critical dims"]
  fl["Floor: timers, counts,<br/>first article, QC"]
  qc["QC releases finals<br/>(spec.js re-checks)"]
  co["Close-off (Management + PIN)<br/>compact()"]
  ar["archive/events-YYYY.jsonl<br/>+ ledger"]
  ct["catalog.db<br/>part history / repeat orders"]
  q -->|quote-save| qs
  qs --> ac
  ac --> rl
  rl -->|appendEvent| jr
  jr --> bl
  bl --> pg
  pg --> fl
  fl --> qc
  qc --> co
  co -->|archive first| ar
  ar -->|ingest| ct
```

Edges (text form): Quote builder -> quotes.jsonl [quote-save]; quotes.jsonl -> Management marks; Management marks -> POST /api/quote-release; POST /api/quote-release -> job_release event [appendEvent]; job_release event -> Drawing ballooned; Drawing ballooned -> Programmer: models, video,; Programmer: models, video, -> Floor: timers, counts,; Floor: timers, counts, -> QC releases finals; QC releases finals -> Close-off (Management + PIN); Close-off (Management + PIN) -> archive/events-YYYY.jsonl [archive first]; archive/events-YYYY.jsonl -> catalog.db [ingest]


## 10. Close-off and backups

- Closing a PCC (`POST /api/closeout/close`, Management + PIN) calls `compact()`: **append to the archive first**, copy the live log to `backups/`, write the shrunken live log to a temp file and **rename** it over `events.jsonl`, then write the meta file.
- Late events for a closed PCC (tablet was offline) go to `archive/late-events.jsonl` and do not reopen the job.
- `backupTick()` runs daily: copies and **verifies** every line. Point `JOBBACKUP` at another drive. `tools/restore.js` checks and restores (stop the server first).


## 11. Paperwork

![Routing cover of the job pack (older print, before the QR wa](images/pack-cover.jpg)

*Routing cover of the job pack (older print, before the QR was added).*

![Heat treatment station with its furnace-log tab.](images/heat-treat.jpg)

*Heat treatment station with its furnace-log tab.*

![Delivery note.](images/delivery.jpg)

*Delivery note.*

![Certificate of conformance.](images/coc.jpg)

*Certificate of conformance.*

Pack data and delivery data are append-only (`packdata.jsonl`, `deliveries.jsonl`, last line per key wins). Heat treatment procedures are in `heattreat.json`. Wording of certificates is still to be confirmed (see "Open items").


## 12. Screen messages and screen saver

![Management writes notices and facts shown on idle tablets.](images/comms.jpg)

*Management writes notices and facts shown on idle tablets.*

![A safety notice on the idle screen.](images/saver.jpg)

*A safety notice on the idle screen.*


## 13. QR codes and badges

**Diagram: QR codes and badges (the contract with TiTaVEND and the tablets)**

```mermaid
flowchart LR
  pk["pack.html cover<br/>QR PCC:<pcc>;PO:<po>"]
  bd["badges.html<br/>QR EMP:<number>"]
  qj["qrcode.js<br/>offline generator"]
  sv["server.js<br/>GET /api/badge?emp=<br/>badgeState() registry"]
  tab["Machine tablets<br/>badgeWho() in index.html"]
  tv["TiTaVEND (Python)<br/>reads PCC + EMP"]
  qj -->|draws| pk
  qj -->|draws| bd
  tab -->|who is EMP:1042?| sv
  tv -->|who is EMP:1042?| sv
```

Edges (text form): qrcode.js -> pack.html cover [draws]; qrcode.js -> badges.html [draws]; Machine tablets -> server.js [who is EMP:1042?]; TiTaVEND (Python) -> server.js [who is EMP:1042?]

The job tracker **makes** the codes; TiTaVEND and the tablets **read** them. `qrcode.js` is an offline generator (ES5, no library). The two payloads are a **contract**: change them only with a version.

| Code | Text | Made by | Read by |
|---|---|---|---|
| Job card | `PCC:<pcc>;PO:<po>` | `pack.html` cover | TiTaVEND |
| Employee badge | `EMP:<employee number>` | `badges.html` | Tablets (`badgeWho`), TiTaVEND |

- Sample codes made by the real generator: `PCC:25846;PO:4500123` and `EMP:1042` (images below).
- Readers accept 1 to 3 non-alphanumeric characters between label and value, because keyboard-wedge scanners on another layout change `:` and `;`.
- A printed `EMP:` code is **not a secret**. On tablets it never carries a sign-off role; in TiTaVEND it may only book out and look up tools.
- TiTaVEND asks `GET /api/badge?emp=<n>` (local branch `feature/titavend-badge-lookup`); unknown or switched-off badges are refused; if the tracker is unreachable it falls back to its own employee numbers.

![Real job-card QR: PCC:25846;PO:4500123 (made with qrcode.js,](images/qr-job.png)

*Real job-card QR: PCC:25846;PO:4500123 (made with qrcode.js, level Q).*

![Real badge QR: EMP:1042.](images/qr-emp.png)

*Real badge QR: EMP:1042.*


## 14. Tools we created along the way

| Tool | What it does | Run by |
|---|---|---|
| `tools/estitrack-import.js` | Read-only import of the Estitrack (FoxPro) history, machines, quotes, prices into `master.jsonl`. Never reads EMPLOYEE.DBF or q_cust.dbf. | a person |
| `tools/dbf-scan.js` | FoxPro .DBF reader/scanner | a person |
| `tools/restore.js` | Check or restore a backup (server stopped) | a person |
| `tools/clean-test-data.js` | Moves test data to `_old-data/<date>/` (never deletes) | a person |
| `tools/loadtest.js` | Simulates 35 tablets + monitors (use on a copy) | a person |
| `tools/update-rates.js` | Exchange rates (also fetched every 6 h by `rates.js`) | scheduler |
| `step3d/*.py` | STEP reader, quote planner, part assistant (child processes) | server |
| `INSTALL-HELPERS.bat` / `.sh` | Installs Python helpers outside the program folder, ffmpeg | a person |
| `GO-LIVE-ESTITRACK.bat` | Test data aside, fresh Estitrack import | a person |
| `commercial/` (`import.js`, `verify.js`) | PostgreSQL rehearsal import of `quotes.jsonl` + `part-library.jsonl` copies | Nicolas |
| `scripts/check.js`, `scripts/gen-docs.js` | Style/browser rules; regenerates `docs/INDEX.md` | CI / developer |
| `titavend/` | Separate tool store program (Python + SQLite, own installer) | stores PCs |
| `rfid-dock/` (in the Claude Project) | RFID dock board design files (not built) | hardware |


## How data moves (the write path)

**Diagram: One tablet action: how a piece of data is written and read back**

```mermaid
flowchart LR
  a["Operator taps<br/>'Start timer'"]
  b["Page builds event<br/>{eid, type, pcc, opNo, d}"]
  c["POST /api/event<br/>retried until ok"]
  d["Role check<br/>cookie did -> devices.json"]
  e["appendEvent()<br/>stamps seq + serverTime"]
  f["events.jsonl<br/>one new line"]
  g["CACHE fold<br/>(jobs, flow, QC, monitor)"]
  h["GET /api/events?after=seq<br/>every ~3 s"]
  a --> b
  b --> c
  c --> d
  d -->|allowed| e
  e -->|one line| f
  f -->|incremental read| g
  g -->|tiny answer| h
  h -->|screen redraws| a
```

Edges (text form): Operator taps -> Page builds event; Page builds event -> POST /api/event; POST /api/event -> Role check; Role check -> appendEvent() [allowed]; appendEvent() -> events.jsonl [one line]; events.jsonl -> CACHE fold [incremental read]; CACHE fold -> GET /api/events?after=seq [tiny answer]; GET /api/events?after=seq -> Operator taps [screen redraws]

1. The page builds an event with a **client-generated `eid`** and posts it. If the network fails it keeps retrying the same `eid`.
2. The server checks the role, then `appendEvent(o)` re-reads the log, sets `seq = last + 1`, stamps `serverTime`, appends **one line**, and re-reads. Any client-sent `seq` is ignored.
3. A repeated `eid` returns `{ok:true,dup:true}` and adds nothing (this is what makes retries safe).
4. Readers fold the log into views (jobs, flow, QC, monitor). Views are rebuilt **incrementally** and cached; a request must never re-parse the whole log.
5. Only complete lines are read (a half-written last line is ignored until finished), so a power cut never corrupts state.

```
{"eid":"M05-1733000000123-7","seq":48213,"serverTime":1733000000456,"clientTime":1733000000123,"lateBy":0,
 "station":"M05","byName":"Sam","type":"timer_start","pcc":"25846","pn":"T-1","rev":"A","opNo":10,"d":{}}
```

(The line above is an illustrative event, not a real one.)


## If you change the back end: the seams

**Diagram: Where the new back end can attach (the seams)**

```mermaid
flowchart LR
  ui["Pages<br/>(unchanged)"]
  ro["Role helpers<br/>isMonitor, isDesk, isSup,<br/>isProg, isQuote"]
  ev["appendEvent, readAll, CACHE<br/>(floor events)"]
  qu["qAll, quote-save, quote-release<br/>libraryquote, quotehandoff"]
  f["vault.js + upload routes"]
  ca["catalog.js<br/>(SQLite index)"]
  ev2["events.jsonl + archive"]
  q2["quotes.jsonl, part-library.jsonl"]
  pg["PostgreSQL commercial<br/>commercial/ (rehearsal)"]
  st["Stock service<br/>quotestock.js (read-only)"]
  ui --> ro
  ui --> ev
  ui --> qu
  ui --> f
  ev --> ev2
  qu --> q2
  q2 -->|copy + import| pg
  qu -->|material lookup| st
  ev2 --> ca
```

Edges (text form): Pages -> Role helpers; Pages -> appendEvent, readAll, CACHE; Pages -> qAll, quote-save, quote-release; Pages -> vault.js + upload routes; appendEvent, readAll, CACHE -> events.jsonl + archive; qAll, quote-save, quote-release -> quotes.jsonl, part-library.jsonl; quotes.jsonl, part-library.jsonl -> PostgreSQL commercial [copy + import]; qAll, quote-save, quote-release -> Stock service [material lookup]; events.jsonl + archive -> catalog.js

| If you replace or extend... | Look at | Contract you must keep | Tests that guard it |
|---|---|---|---|
| Floor event storage | `appendEvent`, `readAll`, `CACHE`, `compact` | Single writer; strictly rising `seq` never reused (`events.jsonl.meta`); idempotent `eid`; `serial_set` once per PCC; only whole lines; archive before shrink; no edits or deletes | `tests/db-rules.test.js`, `tests/stage-a-chains.test.js` |
| Quotes and the part library | `qAll`, `/api/quote-save`, `libraryquote.js`, `quotehandoff.js`, `partlib.js` | Whole record appended; last line of an id wins; server computes prices; base version checked on save; release is per accepted line and idempotent | `tests/quote-*.test.js`, `tests/part-library.test.js` |
| Part history / search | `catalog.js` | Pure function of log + archive + `master.jsonl`; must be rebuildable; guard use with `CAT.ok()` | `tests/db-rules.test.js` |
| Files | `vault.js`, upload routes | Hash-named, written once, manifest has `file` and `link` lines; working copies stay where the code expects them | `tests/db-rules.test.js` |
| Roles | helpers in `server.js`, `devices.json` | Role comes from the device cookie plus name prefix, checked server-side; Management PIN for sensitive desks | `tests/roles.test.js` |
| Badges / QR | `badgeState`, `badgeByEmp`, `/api/badge` | `EMP:` and `PCC:` payload formats; printed badge never carries a sign-off role | `tests/qrcode.test.js` |
| Commercial data in PostgreSQL | `commercial/` + `docs/quoting/QUOTE-BACKEND.md` | Import reads copies, never changes the source logs; prices are not recalculated on transfer; repeat import gives the same counts | `npm run test:commercial` |
| Stock material | `quotestock.js`, `docs/quoting/STOCK-LINK.md` | Read-only; a chosen piece is stored as a snapshot | `tests/quote-stock.test.js`, `tests/quote-enquiry.test.js` |

> **Note.** The machine-shop side (events, tablets, QC, scheduler) can keep running unchanged on the files while the commercial side moves to PostgreSQL. That is how the repository is arranged today: the app still writes the original logs and `commercial/` rehearses the import. The decision on a full move is the developer's.


## Brief for an AI agent (copy this into the task)

```
You are changing the job-card-system (Node, zero runtime dependencies, Chrome 68 tablets).
1. Read AGENTS.md, docs/DATABASE.md and docs/INDEX.md first. Search server.js by banner comment or function name.
2. Floor data is an append-only event log. Add lines only through appendEvent(). Never edit or delete a line; correct with a new event.
3. Writes must be idempotent (client eid) and server-stamped (seq, serverTime). Validate roles on the server, never only in the page.
4. Browser code for tablets: ES5 style. No ?. ?? inset flatMap. Every page and browser script must be listed in
   scripts/browser-targets.json (tablet / display / pc). Run: npm run format && npm run check && npm test.
5. catalog.db is disposable. Nothing may exist only there. Bump SCHEMA in catalog.js instead of migrating.
6. Keep old data readable: old events.jsonl / master.jsonl / devices.json lines must still work (tolerant readers).
7. Never commit company data (rates, machines-ref.json, drawings, customer names). npm run check fails if tracked.
8. Do not change the QR payload formats (PCC:<pcc>;PO:<po>, EMP:<n>) without versioning them (docs/QR-CODES.md).
9. If you add a route run npm run docs; update docs/SHOP-MANUAL.txt for user-visible changes.
10. To replicate a feature elsewhere: read its row in AGENTS.md section 6, its tests in tests/, then copy the event types it writes.
```


## Run it and test it

```
npm run setup && npm start     # http://localhost:3000, settings PIN 1234, Node 22.13 or newer
npm run format:check && npm run check && npm test    # style, rules, tests (68 pass on the combined local build)
node server.js --rebuild-catalog     # rebuild the SQLite index from the logs
```

- Tests start a **real server in a temp folder**, so they cover routes and data rules end to end.
- CI is `.github/workflows/ci.yml` (install, check, format check, test). Prettier is pinned to 3.8.5; newer 3.9+ formats one `if` in `server.js` differently.


## Open items and honest limits

- **Not tested on real data:** the Estitrack import, real STEP files in the CAM planner, the Windows helper installer, TiTaVEND on real hardware, the new ballooning rules on real customer drawings.
- **Not built:** setup notes on the tablet at set-up time, inventory, Xero, financial summaries, packing list/invoice, certificate wording, supervisor sign-off, patrol/first-off templates, RFID dock hardware (`docs/ROADMAP.md`).
- **Temporary:** Admin "Test bench" (`/upload?bench=1`) must be removed before real roll-out.
- **Structural debt:** `server.js` (~10k lines, one ordered `if` chain) and `index.html` are single large files; a staged split is in `docs/ROADMAP.md`.
- **Decisions waiting for Nathan:** whether the 3D PDF feature stays; whether the QR/badge branches are merged and shipped to the live shop.
- Screenshots show test data. Some pre-date later changes (for example the pack cover image before the QR was added).


## Glossary

| Term | Meaning |
|---|---|
| PCC | Process control card: one job (a quantity of one part for one PO). Shown as a number such as 25846 |
| PO | Customer purchase order number |
| Event | One line in `events.jsonl`: something that happened on the floor |
| Fold | Compute current state by replaying events |
| FO / `_FO.pdf` | First-off ballooned drawing; balloons live on a layer called FO |
| Balloon | A numbered circle on a drawing for one dimension to be inspected |
| Critical dimension | A balloon marked with a star; always inspected |
| Vault | Hash-named file store with a manifest |
| Estitrack | The old FoxPro system being replaced |
| TiTaVEND | Separate tool store / tool vending program |
| Station | A machine tablet or desk; its name decides its role |
| Seam | A place where a new back end can attach without touching the pages |
