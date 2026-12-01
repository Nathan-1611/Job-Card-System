# Stage A acceptance checklist — original vs candidate

**Original:** `6309373` (Nathan's `main`). **Candidate:** empty until a refactor step exists; each later step fills its column with its own commit and test run.
**Rule:** an area may only be refactored after its chain is **Characterised** here. A candidate passes a row only when the same test passes unchanged against the candidate (or a changed assertion is backed by a decision recorded under "Open rules").

## Baseline evidence (1 December 2026)

| Check | Result on original `6309373` |
|---|---|
| `npm run check` (syntax, Chrome 68 rules, no company data) | Pass — also with the device-target rules (tablet/display files only) |
| `npm test` — Nathan's 9 tests | 9/9 pass |
| `npm test` — with the 8 Stage A chain tests and 2 device-target tests | 19/19 pass, 0 skipped |
| `npm run format:check` | Failed on `server.js` with Prettier 3.9.0+ (`^3.3.0` resolved to 3.10.1). **Passes after pinning Prettier to exactly 3.8.5** (3.6.2–3.8.5 all match the original formatting) — R-TOOL-1 resolved |
| Runtime used | Node 24.20.0 in WSL Ubuntu-24.04 (`package.json` requires ≥ 22.13; CI uses 22) |
| Data used | Only temp folders created by `tests/helpers.js`; fictional PCCs/PO/customer/people. No real Job Card data, no Stock-System access |

Run: `npm run check && npm test` (or only the chains: `node --test tests/stage-a-chains.test.js`).

## Checklist

| ID | Behaviour that must survive | Original | Candidate |
|---|---|---|---|
| K-01 | Valid release appends exactly one `job_release`, station `RELEASE`, server time + seq | ✔ characterised | — |
| K-02 | Route sorted by operation number; the same work centre may repeat as separate steps | ✔ | — |
| K-03 | Planned hours = sum of route hours; weekday derived from due date | ✔ | — |
| K-04 | Nine release validation messages refuse bad input and append nothing | ✔ | — |
| K-05 | Re-release of a PCC: latest release wins, earlier release kept in log | ✔ (OBSERVED, R-AMD-1) | — |
| K-06 | Withdraw is a new event; job leaves the floor list | ✔ | — |
| K-07 | Floor chain shift → start → setup sign → FA → run → counts → scrap → complete produces per-station made/scrap in flow and monitor | ✔ | — |
| K-08 | Negative count is a new correction event that lowers the good count | ✔ | — |
| K-09 | Retried event with the same `eid` is acknowledged as duplicate and not stored twice | ✔ (also Nathan test) | — |
| K-10 | Each scrap event opens one QC review item keyed by the scrap event, carrying the serial | ✔ | — |
| K-11 | QC disposition (`qc_release kind 'ar'`) removes the item and records cat/cause/action/inspector in the nonconformance register | ✔ | — |
| K-12 | QC request on the last operation is visible to inspection; finals release records who/when on close-out | ✔ | — |
| K-13 | Finals alone do not make a PCC ready; finals + documents + pack do | ✔ | — |
| K-14 | Close needs a name; non-test PCC missing items is refused with the list of what is missing | ✔ | — |
| K-15 | Close moves history out of the live log into archive + ledger; reopen moves it back | ✔ (+ Nathan CLOSE-OFF test) | — |
| K-16 | Late events for a closed PCC are kept and do not reopen it | ✔ Nathan test | — |
| K-17 | Release/close need a Management (Desk) device; machine tablet and unknown browser refused | ✔ | — |
| K-18 | Quote status changes only from Management; Quote station cannot | ✔ Nathan test | — |
| K-19 | Event log append-only; seq never reused across restart/archive; half-written line waits | ✔ Nathan tests | — |
| K-20 | `catalog.db` fully rebuildable from log + archive + master | ✔ Nathan test | — |
| K-21 | Vault stores one copy per content hash; every use is a manifest link | ✔ Nathan test | — |
| K-22 | General tolerance per PCC: newest wins, bad input refused, specs follow it | ✔ Nathan test | — |
| K-23 | Tablet pages (`index.html`, `qcentry.html`, `qcreport.html`) and the wall display (`plan.html`) pass the Chrome 68 rules, load only tablet-safe scripts and need no build step | ✔ `npm run check` + `tests/browser-targets.test.js` | — |
| K-23b | Every page and browser script is classified tablet / display / pc in `scripts/browser-targets.json` | ✔ | — |
| K-24 … | Scheduler, programmer/companion, quote → floor release, ballooning/uploads/inherit, pack/delivery, part history/export, badges/devices/PIN, breaks/tickets, serials, first-off staging, measurement spec re-check, 3D PDF queue, Estitrack pilot, backup/restore | **Not yet characterised** — next Stage A batches | — |

## Open rules (named decisions, not to be "fixed" silently)

| ID | Observation in the original | Why it matters | Decided by (input from) |
|---|---|---|---|
| R-SEC-1 | `POST /api/event` has **no device/role check**, and `station` comes from the request body. Any browser on the shop network can post any event type (QC finals, sign-off, counts) as any station | Biggest integrity gap before connecting to Airwave identity or Stock | Nicolas (input: Nathan, IT) |
| R-SEC-2 | `docs/INDEX.md` role column is empty for many routes; some are PIN-guarded inside (e.g. `/api/reset`), others may be open (`/api/upload`, `/files/*`, `/vault/*`, `/api/stations`) | Each must be verified individually before the refactor relies on it | Nicolas (engineering check) |
| R-ID-1 | No user accounts: role = registered device name prefix; operators identified by badge/name; release `byName` can be empty | Airwave identity is app-scoped accounts; mapping devices ↔ people is a design decision | Nicolas (input: Nathan, IT) |
| R-AMD-1 | Re-releasing a PCC silently replaces route/qty for everyone; no amendment reason or approval; old release only in the log | Running work could change under an operator | Nicolas (input: Nathan, production owner) |
| R-QTY-1 | Quantity is whole pieces; fractions are rounded, not refused | Fine for pieces; record it as a rule | Nicolas (input: Nathan) |
| R-QTY-2 | Route order, batch quantity, checklist-before-count and run-timer-before-count are enforced **only in the tablet page**. The server accepted an op started out of order and `op_complete` at 9 good + 1 scrap of 10 | A rewrite must re-implement these deliberately (server-side or same client rules) | Nicolas (input: Nathan, production owner) |
| R-QTY-3 | "Good" differs by screen: flow/monitor = per-station count per op; close-out/part history = count at the **last** route op, clamped at 0 | One named definition per metric | Nicolas (input: Nathan) |
| R-QTY-4 | Each `scrap` event counts as one part; its `d.qty` holds the **batch** quantity, not the scrapped quantity | Easy to misread in reports/integration | Nicolas (input: Nathan) |
| R-WC-1 | Work centres fixed to Mill, Lathe, Wire, Heat treat; inspection/outside processing are not route steps | Airwave routes may need more step types | Nicolas (input: Nathan, production owner) |
| R-CLS-1 | `TEST-` PCCs bypass the close-out gate; `force` + reason bypasses it for any PCC | Keep, but name who may force | Nicolas |
| R-CACHE-1 | `/api/jobs` and `/api/flow` answers can be up to ~3 s stale after a change | Acceptable for polling tablets; tests must poll, not expect instant change | Nicolas (engineering) |
| R-DEV-1 | **Resolved 1 Dec 2026 (Nicolas):** the floor uses tablets; everything else is built for office PCs. Only floor parts must work on tablets. Enforced by `scripts/browser-targets.json` + `npm run check` | — | — |
| R-DEV-2 | Tablet pages already use CSS `gap` in places. Chrome 68 supports `gap` only in grid layout, not flexbox, so some spacing may silently collapse on the tablets today | Cosmetic; confirm on a real tablet before restyling floor screens | Nicolas (tablet check) |
| R-DEV-3 | Wall TV (`plan.html`) browser engine unknown; kept on the Chrome 68 rule | If the TV runs a current browser, `plan.html` can move to `pc` | Nicolas |
| R-TOOL-1 | **Resolved 1 Dec 2026:** `^3.3.0` resolved to 3.10.1, and Prettier 3.9.0+ formats one `if` in `server.js` differently, failing `format:check` and CI. `package.json` now pins `prettier` to exactly `3.8.5`. Upgrade only deliberately, with a reformat commit | — | Nicolas |
| R-DOC-1 | `docs/INDEX.md` is stale (says `server.js` 10,424 lines; file has 10,487) | Regenerate with `npm run docs` in a tooling commit | Nicolas |

Related wider questions already prepared for process owners: `airwave-manufacturing-plan/NATHAN-WORKFLOW-QUESTIONS-2026-12-01.html` (26 questions).

## How this branch is maintained

- **Airwave (Nicolas) drives this build; Nathan's review is not required.** Nathan is consulted for shop-floor knowledge on the open rules.
- Branch `airwave/stage-a-function-map` from `6309373`. Stage A adds `docs/stage-a/*`, `tests/stage-a-chains.test.js`, `tests/browser-targets.test.js` and the device-target tooling (`scripts/browser-targets.json`, `scripts/check.js`); **no application file changes**.
- Each later stage gets its own branch and pull request. A pull request merges only when `npm run check && npm test` (and CI) are green and its checklist rows still pass.
