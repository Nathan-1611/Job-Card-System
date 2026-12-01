# Stage A function map — Job Card System original

**Baseline:** `Nathan-1611/Job-Card-System` `main` at `63093739ad523d2fd2009c000635ca2c15ddbbf9` (unchanged upstream on 1 December 2026).
**Branch:** `airwave/stage-a-function-map` (Airwave working copy; adds documentation, tests and device-target tooling only; no application file changed). Airwave drives this build; Nathan is consulted for shop knowledge.
**Purpose:** list every capability of the original, where it lives, what it stores and who may use it, so each later refactor step can prove it kept the behaviour. Read with [ACCEPTANCE-CHECKLIST.md](ACCEPTANCE-CHECKLIST.md).

Evidence levels used below:

- **Characterised** — exercised end to end against a real server by `tests/stage-a-chains.test.js` or Nathan's own `tests/*.test.js`.
- **Mapped** — located in source and Nathan's `AGENTS.md`/`docs/INDEX.md`; not yet exercised by a test. Mapped is not proof.

## 1. Device targets (decided 1 December 2026)

**Decision (Nicolas):** the shop floor uses tablets; the rest of the system is built for normal office PCs. Only the parts the floor needs must work on the tablets.

`scripts/browser-targets.json` classifies every page and browser script, and `npm run check` enforces it:

| Target | Devices | Files | Rule |
|---|---|---|---|
| **tablet** | Android shop tablets, Chrome 68 (some Android 4.4.4): machine stations, QC 01–04 (portrait), programming tablets | `index.html` (floor shell; Management PCs also load it), `qcentry.html`, `qcreport.html`, `awake.js`, `calendar.js`, `spec.js` | Chrome 68 rules enforced; may only load tablet/display scripts |
| **display** | 100-inch wall TV browser (engine not confirmed) | `plan.html` | Chrome 68 rules until the TV browser is confirmed (R-DEV-3) |
| **pc** | Office and programming PCs, current desktop browser | All other pages and scripts: quote, upload/release, scheduler, part history, companion, handoff, ballooning, pack, delivery, won, close-out, export, badges, comms, 3D test bench | Current browser features allowed |

Evidence: `docs/SHOP-MANUAL.txt` (tablet setup, QC tablets, "upload… not linked from any tablet", companion "on the programming PC", handoff "Chrome on a PC", `/plan` "for the 100-inch TV") and the links/scripts each page actually loads (the QC tablet profile links to `/qcentry` and `/qcreport`). The Chrome 68 rules now also catch logical assignment, `flat/flatMap`, `Object.fromEntries`, `matchAll`, `replaceAll`, `at()`, `globalThis`, `Promise.allSettled/any`, `structuredClone`, `queueMicrotask`, CSS `aspect-ratio` and `:is()/:where()`. None were in use. `tests/browser-targets.test.js` proves the guard works.

Consequence for later stages: `index.html` serves both the tablets and the Management PCs. Separating the office screens out of it (Stage B) lets them move to PC-only code, while the floor shell stays Chrome 68-safe.

## 2. Runtime shape

One Node process (`server.js`, ~10.5k lines, 155 route blocks in one ordered `if` chain) serves all pages and APIs. State is **derived** by folding the append-only event log; it is never stored separately.

| Store | Kind | Owner code | Rebuildable? |
|---|---|---|---|
| `events.jsonl` (+ `.meta`) | Append-only event log, source of truth for open work | `appendEvent`, `readAll` | No — primary data |
| `archive/events-<year>.jsonl`, `closed-pccs.jsonl`, `late-events.jsonl`, `routing-prefs.jsonl` | Append-only archive and ledgers | `compact`, `closePccs`, `reopenPcc` | No |
| `catalog.db` | SQLite index (part history, search, export) | `catalog.js` | Yes, from log + archive + master |
| `master.jsonl` | Append-only shop knowledge (Estitrack history, setup notes, part facts) | `masterAppend`, `tools/estitrack-import.js` | No |
| `quotes.jsonl`, `pricebook.jsonl`, `packdata.jsonl`, `deliveries.jsonl` | Append-only, last line per key wins | quote/pack/delivery routes | No |
| `vault/` + `vault/manifest.jsonl`, `uploads/`, `models/`, `videos/` | Content-addressed files plus working copies | `vault.js`, upload routes | Working copies re-linkable; vault is primary |
| `devices.json`, `stations.json`, `thresholds.json`, `cam-factors.json`, `machine-names.json`, `po-colours.json`, `saver-content.json`, `rates.json`, `machines-ref.json`, `heattreat.json` | Small settings, rewritten whole | server | No (backed up daily) |
| `backups/` | Daily verified copies | `backupTick`, `tools/restore.js` | — |

## 3. Capability areas (proposed Stage B module boundaries)

Each row is a candidate module. "Roles" uses Nathan's device-name roles: Management (`isMonitor`), Admin, Desk (= Management or Admin), Supervisor, Quote, Programmer (`PM/PT/PW/Prog`), machine tablets (`M05`, `L02`, `WC04`, `HT-01`, `QC1`…), Monitor wall display. "PIN" = Management PIN session.

| # | Area | Pages / scripts | Main routes | Events written | Roles | Evidence |
|---|---|---|---|---|---|---|
| A1 | **Job release & amendment** | `upload.html` (release worker), `index.html` legacy card | `POST /api/job` (+`?withdraw=1`), `/api/pcc-next`, `/api/legacy`, `POST /api/legacy/pilot` | `job_release`, `job_withdraw` | Desk (release/withdraw); Management (Estitrack pilot) | Characterised: release, validation, amendment, withdraw, role gate |
| A2 | **Floor execution** | `index.html` (operator profile), `awake.js` | `POST /api/event`, `GET /api/events`, `/api/jobs`, `/api/flow`, `/api/prio`, `/api/serial` | `shift_start/end`, `pcc_start`, `timer_start/stop` (`k` setup/fa/running), `sign`, `fa_sent`, `count` (±n), `scrap`, `op_complete`, `pcc_complete`, `ppc`, `tick`, `tick_all`, `recheck`, `serial_set`, `break_start/end`, `issue_ticket`, `note` | Any device on the network (no server check — R-SEC-1) | Characterised: shift→start→setup sign→FA→counts→scrap→complete, correction count, retry de-duplication |
| A3 | **Inspection (QC)** | `index.html` (QC profile), `qcentry.html`, `qcreport.html`, `spec.js` | `/api/qcqueue`, `/api/qcevents`, `/api/meas`, `/api/meas-export`, `POST /api/gentol`, `/api/report3d`, `/api/crit` | `qc_request`, `qc_claim`, `qc_tick`, `qc_recheck`, `qc_meas` (server re-checks with `spec.js`), `qc_all`, `qc_ready`, `qc_release` (`kind` pre/finals/ar), `gen_tol` | QC stations; finals trigger 3D PDF queue | Characterised: scrap review → disposition → nonconformance register; QC request → finals → close-out finals; general tolerance (Nathan test). Mapped: measurement entry, first-off (`pre`) → finishing → finals staging, 3D PDF build |
| A4 | **Planning & scheduling** | `schedule.html`, `plan.html`, `calendar.js` | `/api/sched`, `/api/alloc`, `/api/pcc`, `/api/signer`, `/api/plansheet`, `/api/machines`, `/api/machinelist`, `/api/thresholds`, `POST /api/share` | `op_alloc`, `op_share`, `op_unshare`, `sched_order`, `sched_signoff`, `sim_off` | Management/Supervisor edit; Quote read-only | Mapped only |
| A5 | **Programming / preparation** | `companion.html`, `handoff.html`, `methodview.js`, `stlview.js` | `/api/prog`, `/api/progshift`, `/api/handoff`, `POST /api/handoff-done`, `POST /api/setup-note`, `/api/setup-notes`, `/api/cam`, `/models/*` | `prog_pick`, `prog_drop`, `prog_start`, `prog_stop`, `prog_done`, `file_handoff`, `cam_est`, `cam_factor`, `cycle_set`; `setup_note` in `master.jsonl` | Programmer, Management | Mapped only |
| A6 | **Quoting** | `quote.html`, `camplan.js`, `assist.js`, `quotemodel.js`, `rates.js` | `/api/quote-*` (init/load/list/get/save/templates/similar/match/suggest/role/model/pdf), `/api/materials`, `/api/analyse`, `/api/library` | `quotes.jsonl` lines (not events) | Quote builds; Management/Admin set Sent/Accepted/Rejected (server-enforced in `quote-save`) | Characterised by Nathan's tests: append-only quotes, role on status. Mapped: quote → release to floor |
| A7 | **Drawings, ballooning & documents** | `balloon.js`, `balloon-edit.html`, `balloon-check.html`, `upload.html` | `/api/upload`, `/api/uploads`, `/api/ballooned`, `/api/balloonrules`, `/api/balloonlib*`, `POST /api/inherit`, `/api/zip`, `/files/*`, `/vault/*`, `/api/lib/*` | `file_upload` | Desk, Supervisor (balloon check) | Vault de-duplication characterised (Nathan test). Rest mapped |
| A8 | **Pack, delivery & orders on floor** | `pack.html`, `delivery.html`, `won.html` | `/api/pack`, `/api/delivery`, `/api/won` | `packdata.jsonl`, `deliveries.jsonl` lines | Desk | Mapped only |
| A9 | **Close-out & part history** | `closeout.html`, `parts.html`, `export.html` | `/api/closeout*`, `/api/part*`, `/api/catalog`, `/api/export` | `docs_set`, `pack_set`, `pcc_closed`, `pcc_reopened`; archive ledgers | Management + PIN | Characterised: gate (finals+docs+pack), close→archive→ledger, reopen, late events (Nathan test), catalogue rebuild (Nathan test). Mapped: part history search, routing prefs, time export |
| A10 | **Devices, stations, people & badges** | `index.html` settings, `badges.html` | `/devices`, `/api/device`, `/api/stations`, `/api/names`, `/api/badge(s)`, `/api/unlock`, `/api/lock`, `/api/pincheck`, `POST /api/reset` | `device_set`, `badge_set`, `station_added`, `station_named` | Settings PIN; Management + PIN for badges | Role from device characterised (release, close, quote status, server stats). Mapped: registration, badges, PIN lockout |
| A11 | **Monitoring & wall display** | `index.html` monitor profile, `plan.html`, `comms.html`, `awake.js` | `/api/monitor`, `/api/serverstats`, `/api/backupstatus`, `/api/tickets`, `/api/saver*` | `ticket_resolve` | Management / Monitor | `/api/monitor` counts characterised. Rest mapped |
| A12 | **Integration adapters & helpers** | `tools/estitrack-import.js`, `tools/dbf-scan.js`, `rates.js`, `step3d/*.py`, ffmpeg | `/api/t3d/*`, `/api/report3d`, `/api/quote-model` | — | Admin tooling / background | Mapped only; Python/ffmpeg helpers are optional at runtime |
| A13 | **Persistence & recovery** | `server.js` log core, `catalog.js`, `vault.js`, `tools/restore.js`, `tools/clean-test-data.js` | `/api/version`, `/api/time`, `/api/events` | — | — | Characterised by Nathan's `db-rules.test.js` (append-only, seq never reused, half-line safety, archive, catalogue rebuild, master/quotes append-only, vault) |

## 4. Action chains (action → validation → persisted effect → next eligible action → reporting effect)

"Where validated" matters for the rewrite: a rule enforced only in the tablet page is not enforced by the server today.

| Chain | Action | Validation (where) | Persisted effect | Next eligible action | Reporting effect | Evidence |
|---|---|---|---|---|---|---|
| C1 Release | Desk posts job | Server `cleanJob`: PCC charset, part no., integer qty 1–100000 (fractions rounded), due date, 1–30 ops, unique op numbers, work centre ∈ Mill/Lathe/Wire/Heat treat, hours 0–1000, machine belongs to work centre | One `job_release` (station `RELEASE`, server time/seq); route sorted by op number | Floor can start ops; scheduler can allocate | `/api/jobs` (≤3 s cache), close-out list (by PO), monitor | `stage-a-chains` release + validation |
| C2 Amend | Desk re-releases same PCC | Same as C1; no check that a release exists, no reason | Second `job_release`; **latest wins** for every reader | As C1 | Floor sees new route/qty | `stage-a-chains` amendment (OBSERVED, R-AMD-1) |
| C3 Withdraw | Desk `?withdraw=1` | Desk role only | `job_withdraw` | — | Leaves `/api/jobs` within ~3 s | `stage-a-chains` withdraw |
| C4 Execute op | Operator: shift → start → setup timer → setup sign → FA timer → FA sent → run timer → counts → op complete | **Tablet only:** route readiness gate, batch checklist ticks before counting, counting only while run timer on, count clamped to batch qty, auto `op_complete` at batch qty. **Server:** de-duplicates `eid`, stamps time, rejects nothing else | Events appended; `checkCycle` runs on positive counts | Next op; QC request on last op | `/api/flow` made/scrap per station, `/api/monitor`, PCC report | `stage-a-chains` floor execution (OBSERVED R-QTY-2) |
| C5 Correct count | Operator posts negative `count` | Tablet clamps at 0; server accepts | New event (no edit) | — | Flow `made` drops; catalogue `good` clamped at 0 | `stage-a-chains` |
| C6 Scrap & review | Operator scraps a part | Tablet modal (optional serial) | `scrap` event; **each event = one part** (`d.qty` carries the batch qty, not scrapped qty — R-QTY-4) | QC review item (`kind 'ar'`) appears | QC queue; after `qc_release kind 'ar'` with cat/cause/action → nonconformance register | `stage-a-chains` scrap review |
| C7 Finals | Last op → `qc_request` → `qc_claim` → measurements → `qc_release kind 'finals'` | Tablet/QC page; server re-checks `qc_meas` against `spec.js` | Events; 3D PDF queued 3 s after finals | Close-out docs/pack ticks | Close-out `finals` (who/when) | `stage-a-chains` finals (claim/release only; measurement path mapped) |
| C8 Close-out | Manager ticks docs + pack, closes | Server: Management + PIN, name required, finals+docs+pack unless `force`+reason; **`TEST-` PCCs bypass** (R-CLS-1); refuses if catalogue down | `pcc_closed`, archive append, backup copy, atomic log rewrite, ledger line | Reopen; late tablet events go to `late-events.jsonl` | Leaves floor; enters part history | `stage-a-chains` gate + reopen; Nathan `db-rules` CLOSE-OFF |
| C9 Quote → floor | Quote builds; Management marks Accepted; Release to floor | Server enforces who may change status | `quotes.jsonl` lines; then C1 via `upload.html?auto=` with files and ballooning; quote saved as won with PCCs | Floor | Quote board, orders on floor | Mapped (Nathan test covers quote append/status role only) |
| C10 Schedule | Supervisor/Management allocate machines, order, sign off | Server role checks | `op_alloc`, `sched_order`, `sched_signoff`, `op_share` | Allocation overrides released machine in `/api/jobs` | Scheduler board, plan | Mapped |
| C11 Programming | Programmer picks PCC, attaches models/videos/notes, hands off | Programmer role | `prog_*`, `file_handoff`, `setup_note` (master) | Operator sees setup material | Companion, part history | Mapped |
| C12 Repeat order | Release a known part | Desk | `/api/inherit` hard-links earlier PCC files | Skip re-upload | Part history | Mapped |
| C13 Estitrack pilot | Management pulls open Estitrack orders | Management | `job_release` with `legacy:1`, hours = remaining | Floor | Legacy card | Mapped |

## 5. Event vocabulary observed in source

Written by tablet (`act()` in `index.html`): `op_complete`, `break_start`, `timer_start`, `timer_stop`, `sign`, `shift_start`, `shift_end`, `scrap`, `pcc_start`, `pcc_complete`, `break_end`, `tick`, `tick_all`, `serial_set`, `recheck`, `qc_tick`, `qc_request`, `qc_recheck`, `qc_claim`, `ppc`, `note`, `issue_ticket`, `fa_sent`, `count`; plus `qc_release`, `qc_ready`, `qc_all`, `prog_*`, `ticket_resolve`, `sim_off` from other tablet profiles.
Written by the server: `job_release`, `job_withdraw`, `pcc_closed`, `pcc_reopened`, `file_upload`, `cycle_set`, `device_set`, `op_share`/`op_unshare`, `badge_set`, `op_alloc`, `sched_order`, `sched_signoff`, `gen_tol`, `qc_meas`, `file_handoff`, `cam_factor`, `cam_est`, `station_named`, `station_added`, `docs_set`, `pack_set`.
Nathan's `AGENTS.md` §4 says: when adding a type, (1) post it, (2) fold it where state is derived, (3) decide on catalogue indexing, (4) add a test.

## 6. What Stage A has not yet covered

Not yet characterised by tests: scheduler (C10), programmer/companion (C11), quote → floor release worker (C9 beyond status rules), ballooning/uploads/inherit (A7, C12), pack/delivery/won (A8), part history search/export (A9), badges/device registration/PIN lockout (A10), breaks/issue tickets, serial allocation, first-off `pre` → finishing → finals staging, measurement entry and spec re-check, 3D PDF queue, Estitrack pilot, backup/restore tool. These are the next Stage A test batches; each must be characterised before its area is refactored.
