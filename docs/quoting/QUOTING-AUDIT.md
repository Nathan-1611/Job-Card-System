# Quoting audit — original Job Card System

**Baseline:** Nathan's `main` at `6309373` (branch `airwave/stage-a-function-map`). **Date:** 1 December 2026.
**Scope:** quoting as it works today, from the first drawing drop to "Release to floor". Nothing in the application was changed.
**Evidence:** source reading (`quote.html`, `server.js`, `upload.html`, `tools/estitrack-import.js`, `docs/SHOP-MANUAL.txt`), 8 characterisation tests in `tests/quoting-chains.test.js` (all pass against the original), and a read-only walk-through of the screens on a private test copy. Business figures from that copy are kept out of this public repository.

## 1. Who uses quoting

| Station (device name) | Can do | Enforced by |
|---|---|---|
| **Quote 1 / Quote 2** | Build and edit quotations, upload drawings/models, use history, templates, materials and the part assistant. **Can also set any status** (won, lost, back to draft) | Server (`isQuote`) |
| **Management** | Open the board and quotations read-only; mark an existing quote Sent, Accepted (with PO) or Rejected (with reason); release an accepted quote to the floor | Server: content from a Management browser is ignored, only status fields are taken |
| **Admin** | Same as Management for quotes; the normal place to release to the floor | Server (`isMonQA`/`isDesk`) |
| Machine tablets, unknown browsers | Nothing in quoting | Server (403) |

There are no personal logins: a quote records the **station name** (`by: "Quote 1"`), not the person. Quoting needs no PIN.

## 2. The workflow as built

1. **Quotations board** (`/quote`): one card per quotation with number, customer, reference, parts, date, validity bar, follow-up, value and status (DRAFT / SENT / ACCEPTED / REJECTED, EXPIRED derived from validity). Filters, search, sort, win rate. Card actions: Open, Sent, Accepted (asks for PO, optional), Rejected (fixed reasons), Back to draft, View/print, Copy as a new quote.
2. **Order page:** customer (free text), "Their RFQ / PO reference" (one shared field), valid-for days, lead time text, quote currency (30 currencies), parts on the order (drop several drawings and STEP files at once; each drawing becomes a part), status buttons, order total, and a live "things to check" list.
3. **Part builder** (one part at a time, 6 steps):
   1. **Drawing:** drop the PDF (and STEP). Part number, revision and description come from the file name or title block. Material, mass and finish come from the material box. `balloon.js` counts dimensions for inspection time. Cost raisers are detected: tight tolerances, Ra, threads, GD&T, true position, finishes, heat-treatment documents. You can mark a missed tolerance on the drawing.
   2. **Part details:** part, revision, description, order quantity, quantity breaks.
   3. **Start from:** the same part made before, similar jobs, or typical routings built from real timer history (25th/50th/75th percentile = Light/Typical/Heavy). Skipped when nothing matches or the STEP planner already gave a routing.
   4. **Routing:** editable operations (OP10, OP20…), set-up hours, run minutes (hours/minutes switch), machine and rate, outside processes (cost per part or batch, supplier), heat treatment from `heattreat.json`, finishes (outsourced ones add an outside step), patrol inspection and final-report settings, CMM for true position. Programming, material, finishing and inspection rows start in place.
   5. **Material:** stock search (`materials.json`, priced per mm) or piece cost, part length + cut allowance + waste %. The part assistant (`assist.js`) suggests billet, process, watch-outs and a rough time. The STEP planner (`step3d/quoteplan.py`) needs the Python helpers.
   6. **Price:** cost and price per quantity break, learned default margin, rounding step, per-quantity overrides, delivery estimate from the Scheduler queue + outside days + safety margin.
4. **Quotation** tab: one document for the whole order (see finding F6 for its content).
5. **Status:** draft → sent (follow-up date, default +7 days) → won (PO optional) or lost (reason); any → draft from the Quote station.
6. **Release to floor** (Management/Admin, accepted quote): `/upload?auto=<quote id>&po=<PO>` reserves PCC numbers, releases one job per part, attaches the quote's drawing and model, starts ballooning, reuses files for repeat parts and saves the quote as won with its PCC numbers. The job pack later reads the quote for material, heat treatment and finishes.

## 3. Data and storage

| Store | Content | Rule |
|---|---|---|
| `quotes.jsonl` | One JSON line per save of a whole quotation; the last line of an id is current | Append-only; id `Q-<year>-<nnnn>` allocated by the server |
| `uploads/quote-pdf/<hash>.pdf` | Customer drawing (PDF only, ≤ 100 MB), named by content hash | Stored once per file; the quote record holds the hash. The server does not link file to quote |
| `uploads/quote-models/<id>/model.step` | Customer STEP model for planning | Used again at release |
| `pricebook.jsonl` | Estitrack quotes and "sales" lines (from `estitrack-import.js prices`) | History for suggestions and the learned margin |
| `master.jsonl` | Estitrack job history with actual hours | Similar jobs, typical routings, margin |
| `machines-ref.json` | Machines, groups, hourly and set-up rates, outside suppliers | Company rates — never committed |
| `materials.json` (+ `materials-extra.json`) | Stock items priced per mm | |
| `rates.json` | Exchange rates, refreshed every 6 h from the internet | Last saved rates used offline |
| `heattreat.json`, `assist.json`, `step3d/camdata.json` | Heat-treatment procedures, assistant and planner tuning | |

**Quote record (main fields):** `id, status, saved, by, cust, ref, validDays, lead, ccy, fxRate, fxBuf, notes, followUp, sent, po, pcc, lostWhy, value, summary, done, nParts, parts[]`. Each part has `pn, rev, desc, orderQty, qtys[], showBreaks, ops[], mat{}, margin, adj{}, round, qc{}, factors[], draw{}, fin{}, patrol{}, rec{}, unit, leadMargin, auto{}`. Part 1 is also copied to the top level when saved.

## 4. Pricing logic (`quote.html` `calc`, `leadFor`, `fxEach`)

For each part and quantity *n*:

```
cost/part = Σ(set-up h × set-up rate)/n            (not for programming, stores, heat treat, outside: noSetup())
          + Σ(run min/60 × rate) × (1 + Σ drawing factor %)
          + outside processes (per part, or per batch / n)
          + heat treatment (cycle h × loads × oven rate) / n
          + material: (part length + allowance) × cost/mm × (1 + waste%)   or   piece cost × (1 + waste%)
          + inspection (when priced from the drawing): first-article and final-inspection minutes per dimension × inspection rate,
            plus measuring at the machine for critical dimensions
price/part = cost / (1 − margin%), rounded up to the rounding step   (or a typed price / margin for that quantity)
```

- The default margin is learned shop-wide from history: median of (1 − actual timer cost ÷ invoiced value).
- **Delivery** = when the least-loaded machine of each needed capability is free (current Scheduler queue) + the job's own hours on the shop calendar + outside-process days (default 5) + safety margin (default 25%, minimum 2 working days). Nothing is reserved.
- **Currency:** everything is costed in rand. The foreign price = rand ÷ (rate × (1 − buffer%)). The rate is captured when the currency is chosen and saved with the quote; a quote with rate 0 uses the live rate.
- All arithmetic runs in the browser with JavaScript numbers. The server stores whatever totals the browser sends.

## 5. Server routes used by quoting

| Route | Who | Purpose |
|---|---|---|
| `GET /quote` | Quote, Management, Admin | The quote page (Management/Admin read-only) |
| `GET /api/quote-role` | any | `{edit, view}` for the page |
| `GET /api/quote-init` | Quote, Management, Admin | Machines with rates, learned margin, material count, FX rates, heat treatments |
| `GET /api/quote-load` | Quote, Management, Admin | Hours queued per machine (for delivery) |
| `GET /api/quote-templates`, `/api/quote-similar`, `/api/quote-suggest`, `/api/materials` | Quote | History-based routings, similar jobs, price suggestion, stock search |
| `GET /api/quote-list`, `/api/quote-get` | Quote, Management, Admin | Board (newest 500) and one quote |
| `POST /api/quote-save` | Quote: whole record. Management/Admin: status only (`sent/won/lost` + PO/reason) | Append a version; refuses only a completely empty quote |
| `POST/GET /api/quote-pdf` | Quote uploads; Management/Admin read | Customer drawing by hash |
| `/api/quote-model*` | Quote | STEP upload and planning (`quotemodel.js`) |
| `GET /api/quote-match`, `/api/library` | Quote, Management, Admin | Find the quote and library files for a part number (release, job pack) |
| `GET /api/pcc-next`, `POST /api/job`, `POST /api/inherit`, `/api/upload` | Management, Admin | Release to floor |

## 6. Findings

Severity: **High** = can give a wrong price, wrong job or lost data; **Medium** = control, traceability or robustness gap; **Low/Info** = note for the rebuild.

| # | Sev. | Finding | Evidence |
|---|---|---|---|
| F1 | High | **Release keeps only machining and heat-treat steps.** Programming, material/saw, finishing, inspection/CMM and every outside process from the quote are dropped from the job's floor routing. Op numbers are replaced by 10, 20, 30. Hours become one total (set-up + run × qty). A zero-hour step becomes 0.1 h. The job's due date is the quote's lead-time estimate or 14 working days, not a date from the customer PO | test `RELEASE routing`; `upload.html` `routeOf`, `wd(14)` |
| F2 | High | **The server trusts the browser.** The whole quote record (prices, totals, value, summary) is stored as sent. Negative values, nonsense quantities and unknown currencies are accepted | test `QUOTE validation`; `server.js` `/api/quote-save` |
| F3 | High | **Price history mixes quotes with sales.** `estitrack-import.js prices` turns every `sord_det` line into a `sale`, including lines of Estitrack quotation documents (`sord.SO_ISQUOTE`). It labels the sales-order number as the invoice number, because Estitrack holds no invoice numbers. "Invoiced price" suggestions and the learned margin are affected | `tools/estitrack-import.js` `prices()`; figures in the private real-data note |
| F4 | Medium | **No edit conflict check.** Two people editing the same quote: the last save silently wins | test `QUOTE edit` |
| F5 | Medium | **Status control.** The Quote station can mark its own quote won, or move a won quote back to draft and clear its PO, without Management. No reason is required for changes other than lost | test `QUOTE roles: OBSERVED…` |
| F6 | Medium | **What was sent is not kept.** The quotation is rebuilt every time it is shown: it prints today's date, "valid for N days" (no expiry date), and delivery days from the current Scheduler queue. There is no stored issued copy or revision, no letterhead, no customer address/contact, and no terms | `quote.html` quotation block (~line 2718), `leadFor` |
| F7 | Medium | **Customer and PO are free text.** No customer master, code, address or contact; the same customer can be spelt differently. The customer's RFQ and PO share one `ref` field at quoting; the PO is only captured, optionally, when the quote is accepted | test `QUOTE roles`; order page |
| F8 | Medium | **Release is not atomic.** Several browser requests: reserve PCCs → release each job → upload files → mark won. Closing the page part-way can leave jobs released while the quote is not marked won, or reserved numbers unused | `upload.html` `autoRun`, `autoDone` |
| F9 | Medium | **200 KB request limit.** A larger quote (many parts, long notes, marked tolerances) has its connection dropped and is not saved | test `QUOTE validation`; `server.js` `readBody` |
| F10 | Low | Money arithmetic in browser floating point; value rounded to whole rand on save | `quote.html` `calc`, `save` |
| F11 | Low | No personal identity: saved by station name; quoting needs no PIN | tests |
| F12 | Low | Hard-coded fallbacks: inspection rate 365/h when no INSP machine; margin ≥ 95% makes price = cost; the set-up exemption list is by machine code (`noSetup`) | `quote.html` `calc`, `noSetup` |
| F13 | Low | `quote-init` sends machine hourly rates to view-only Management/Admin browsers | test `QUOTE access` |
| F14 | Info | Drawings are kept per quote by content hash; the server does not record which quote or part a drawing belongs to. They join the part library only at release | `/api/quote-pdf` |
| F15 | Info | STEP planning and model reading need Python helpers; without them the routing is built by hand (the page says so) | `quotemodel.js`, manual |
| F16 | Info | Estitrack quotations are not on the board. Estitrack history is used only as price reference, similar jobs and typical routings | `pricebook.jsonl` vs `quotes.jsonl` |
| F17 | Info | Every quote read re-reads the whole `quotes.jsonl`; fine at today's size | `qAll()` |

## 7. Functionality that must survive the rebuild

Drawing reading (file-name and title-block parsing, material/mass/finish, dimension count, cost-raiser detection, marked tolerances); STEP planning; typical routings from real timer history; same-part and similar-job history; part assistant; routing editor (op numbers, hours/minutes switch, set-up rules, heat-treatment catalogue, finishes → outside steps with suppliers, patrol and final-report settings, CMM for true position); material search, allowance and waste; inspection pricing from the drawing; the price build-up with learned margin, rounding, quantity breaks, order quantity and per-quantity overrides; currency with buffer; delivery from the Scheduler load; the "things to check" list; multi-part orders; the quotation preview; the board (filters, follow-ups, expiry, win rate, value, copy as new); the status flow with PO and lost reasons; release to floor with drawing/model attachment and repeat-part file inheritance; job-pack data taken from the quote.

## 8. Against the first slice requested (customer name, PO, part drawing)

- **Customer name** exists only as free text. A customer master is needed: Estitrack's has codes, addresses, terms and currency — import without its portal logins and credit fields.
- **PO** is captured only at acceptance and is optional; at quoting, RFQ and PO share one field.
- **Part drawing** upload works (PDF, stored once by hash, read for part data and inspection). It is tied to the quote, not to the part + revision, until release. Estitrack's existing drawing library (per part + revision) is not connected.

## 9. Test coverage

Characterised: save/numbering/stamping, append-only edits and last-save-wins, empty-quote refusal and missing validation, the 200 KB cut-off, Management/Admin status-only rules, the Quote station's unrestricted status, access by station type, PDF storage by hash, release routing conversion. **Not yet characterised:** browser-side pricing (`calc`, `leadFor`, currency), drawing reading, templates/similar/suggest outputs, the full release chain in a browser, and the quotation document. These need browser or extracted-function tests before the quoting code is refactored.
