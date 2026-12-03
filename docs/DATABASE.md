# DATABASE.md — data rules for Job Card System

There is no database server. Data is **plain files beside `server.js`** (paths overridable by env vars, see `AGENTS.md` §8). One SQLite file (`catalog.db`) exists, and it is only a rebuildable index.

## 1. The golden rules

1. **Append, never edit.** `events.jsonl`, `master.jsonl`, `quotes.jsonl`, `pricebook.jsonl`, `packdata.jsonl`, `deliveries.jsonl` and everything under `archive/` only ever grow. A correction is a new line.
2. **One writer.** Only `server.js` writes data files. Tablets and pages send requests; they never touch files.
3. **Floor events go through `appendEvent()` only.** It assigns `seq`, stamps the server time and keeps the in-memory cache in step.
4. **Events are idempotent.** The same `eid` posted twice adds one line. Clients retry until acknowledged.
5. **`seq` is never reused**, even after an archive (`events.jsonl.meta`).
6. **State is derived**, never stored: jobs, timers, QC status and so on are folds over events.
7. **`catalog.db` holds nothing unique.** Delete it and it comes back from the log, archive and master file.
8. **Closed work is archived, never deleted.** Files are copied/linked into the vault, never moved away.
9. **A half-written last line is harmless.** Readers only consume lines ending in `\n`.
10. **No company data in git.** `.gitignore` covers it; `npm run check` fails if any is tracked.

## 2. Files

| File / dir | Format | Writers | Notes |
|---|---|---|---|
| `events.jsonl` | JSONL, append-only | `appendEvent`, `compact` (rewrite via tmp+rename) | live (open work) log |
| `events.jsonl.meta` | JSON `{last}` | `compact`/`appendEvent` | highest seq ever used |
| `archive/events-<year>.jsonl` | JSONL | `compact` | closed PCCs and old non-PCC events |
| `archive/closed-pccs.jsonl` | JSONL ledger | close/reopen | `op:'reopen'` cancels; last line per PCC wins |
| `archive/late-events.jsonl` | JSONL | `POST /api/event` | events that arrived for an already-closed PCC |
| `archive/routing-prefs.jsonl` | JSONL | parts page | newest line per part/rev wins |
| `master.jsonl` | JSONL, `t` field = kind | importer, `masterAppend` | `legacy_pcc`, `setup_note`, `part_info`, ... |
| `part-library.jsonl` | JSONL | part library | last version per ID is current. Retain every (ID, version) referenced by a quote. See the [offline PostgreSQL comparison](../commercial/README.md) for both quoting logs. |
| `quotes.jsonl` | JSONL | `quote-save`, `quote-release` | last line per `id` is current. Keep issued revisions and per-line production links. See [handoff recovery](quoting/QUOTE-BACKEND.md) |
| `pricebook.jsonl` | JSONL | importer | price history |
| `packdata.jsonl`, `deliveries.jsonl` | JSONL | pack/delivery pages | last line per key wins |
| `devices.json` | JSON (rewritten) | `/api/device` | cookie `did` to station name = role |
| `stations.json`, `thresholds.json`, `cam-factors.json`, `machine-names.json`, `po-colours.json`, `saver-content.json`, `rates.json` | JSON (rewritten) | server | settings; backed up daily |
| `machines-ref.json` | JSON | importer | **real hourly rates: never commit** |
| `catalog.db` | SQLite WAL | `catalog.js` | disposable index, `SCHEMA` constant |
| `vault/<xx>/<sha256>` + `vault/manifest.jsonl` | blobs + JSONL | `vault.js` | content-addressed, deduplicated |
| `uploads/...` | files | upload routes | working copies (drawings, ballooned, boms, library, htlogs, quote-pdf, quote-models, reports) |
| `backups/` | copies | `backupTick`, `compact` | daily, verified; 14 dailies + monthly |

## 3. Event record

```json
{"eid":"m1x9-k3","seq":18231,"station":"M05","byName":"Sipho",
 "serverTime":1760000000000,"clientTime":1759999990000,"lateBy":10000,
 "type":"count","pcc":"25846","pn":"ABC-123","rev":"B","opNo":20,
 "d":{"good":4}}
```

* `eid` — client-made unique id (idempotency key). `seq` — server only; any client-sent `seq` is discarded.
* `serverTime` is authoritative for ordering and reporting; `clientTime`/`lateBy` show how long the tablet was offline.
* `d` carries the type-specific payload. Unknown types are stored and ignored by folds (forward compatible).
* Station names are normalised on read (`canonSt`): keep new code using machine ids such as `M05`, `L02`, `WC04`, `HT-01`.

## 4. Lifecycle of a job's data

1. **Release** — `job_release` appended (from `upload.html` auto-release, the old upload desk, or the Estitrack pilot with `legacy:1`).
2. **Floor** — timers, counts, scrap, QC, notes, programmer events are appended.
3. **Close-off** — `compact()`:
   1. append the PCC's events to `archive/events-<year>.jsonl`;
   2. copy the whole live log to `backups/events-before-close-<stamp>.jsonl`;
   3. write the shrunk log to `events.jsonl.tmp`, rename over `events.jsonl`;
   4. update `.meta`, append to `archive/closed-pccs.jsonl`.
   The archive is written **first**, so a crash never loses data (worst case: duplicates, which `eid` de-duplication tolerates).
4. **After close** — late events go to `archive/late-events.jsonl`; the job is not reopened. Reopen = ledger `op:'reopen'` and the events are moved back.
5. **History** — `catalog.db` serves part history from the archive and the live log.

## 5. catalog.db

* Tables: `parts`, `pccs`, `ops`, `segs`, `serials`, `notes`, `meta`, FTS5 `find`.
* **To change the schema**: edit `DDL` in `catalog.js` and bump `SCHEMA`. At start-up a different `PRAGMA user_version` drops and rebuilds everything. No migration code is written or wanted.
* Rebuild manually: `node server.js --rebuild-catalog`.
* Requires `node:sqlite` (Node 22.13+). Guard every new use with `CAT.ok()`; the floor must keep working without it.
* Test data: PCC starting `TEST-` or PO `TEST` is flagged `is_test` and hidden from history.

## 6. Adding to the data model (checklist)

New event type:
1. choose a snake_case `type` and a small `d` payload; keep lengths capped (`slice`);
2. post it from the page with a stable `eid`;
3. fold it where state is derived (`server.js`: `jobOf`, `summarise`, `buildFlow0`, `closeState`, ...) — old logs without it must still work;
4. index it in `catalog.js` `extract` only if history needs it (bump `SCHEMA`);
5. add a test to `tests/db-rules.test.js`.

New append-only store: add a path env var, a loader that tolerates a missing file and bad lines, a `last line wins` or full-fold rule, a backup entry in `backupTick`, a `.gitignore` entry, and document it here.

Changing an existing record shape: **never**. Add new optional fields; readers must accept the old shape forever.

## 7. Operations

* Backups: `backups/backup-status.json` shows last verified copy; point `JOBBACKUP` to another drive.
* Restore: stop the server, `node tools/restore.js` (check first, then restore).
* Clean test data: `tools/clean-test-data.js` moves test data into `_old-data/<date>/` (never deletes).
* Estitrack import: `node tools/estitrack-import.js history <DATA> [--fresh]` — reads a *copy* of the FoxPro DATA folder; `--fresh` backs up `master.jsonl` first and keeps non-legacy lines.

## 8. What the tests prove

`npm test` starts a real server on a temp copy and checks: duplicate `eid`, seq monotonic across restart, a half-written last line, close-off (archive, ledger, `.meta`, late events), catalog rebuild equals live state, master append-only, quote last-wins, vault dedupe. If you touch storage code and these fail, stop and fix before anything else.
