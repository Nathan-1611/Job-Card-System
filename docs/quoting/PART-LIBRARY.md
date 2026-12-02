# Part library and customer quotes

`part-library.html` (list) · `part-edit.html` (Part page) · `quote-new.html` (customer quote) · `partcalc.js` (pricing) · `partlib.js` (store and routes)

**Status, 2 December 2026.** Built locally and checked against a scratch copy with fictional data. Nothing committed or deployed; no staff acceptance.

|                | State                                                                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built          | Part library with server-side pricing, Part page (drawing, auto-ballooning, critical dimensions, material, routing, cost breakdown), stripped-back quote page with an always-visible quotation preview, release through the existing route |
| Tested         | `tests/part-library.test.js` (7 tests), full suite 61/61, `npm run check`, Prettier. Browser check of every flow on a scratch server (127.0.0.1:12230), with the fake Stock and the isolated acceptance Stock                               |
| Deployed       | No                                                                                                                                                                                                                                          |
| Staff-accepted | No                                                                                                                                                                                                                                          |

## Decisions (Nicolas, 2 December 2026)

- Parts are made once, in a part library. A quote pulls parts in with their price; it does not price them.
- Markups are on cost: price = cost × (1 + markup %). The resulting margin is shown, not entered.
- Material and routing each have their own markup. Coatings and extras (bought-in) are charged at cost.
- A quote has no margin of its own: it only converts currency (rate and buffer) and rounds.
- When a library part changes, a **draft** quote offers **Update** on that line. Sent and accepted quotes never change.

## The flow

1. **Part library** (`/part-library`, from **Part library** on the quotations board): one row per part with a small drawing preview, part number and revision, name, material cost, routing cost, total cost, price with margin, and ready / needs. Search by number or name. Click a row to open the part.
   - **+ Create part** opens an empty Part page.
   - **Drop drawings here**: each PDF becomes a part. Number, revision and name come from the file name, as before. Several drawings at once is how one quote gets several parts.
   - **Paste a client list…**: one part per line or table row.
   - Tick parts and press **QUOTE selected** for one quote with all of them.
2. **Part page** (`/part-edit?id=P-…`). Everything is on one page, top to bottom:
   - **Part number, Rev, Name, Quantity** in large type. The quantity (or several, comma-separated: `1, 10, 25`) is what the part is priced at and what a quote starts with.
   - **Drawing**: drop or choose a PDF. The preview opens the drawing full screen. **Auto balloon** there numbers every dimension (the same `balloon.js` engine and rules as order intake) and suggests the critical ones (★). Click a star to change it, then **Save critical dimensions**. **Esc** or **← Back to part** returns.
   - **Material**: **From stock** (Stock lookup, Use, Request Price to Bradley, as in [STOCK-LINK.md](STOCK-LINK.md)) or **Enter by hand** (per ft + freight, or our cost per mm, × material per part). Then the material markup.
   - **Routing**, shown without a button. Times are in **minutes**. Each box takes `12`, `2.5`, `2,5`, `1/2`, `1 1/2`, `1h30` or `90s`. Add a step, move it, remove it. Then the **routing markup %**.
   - **Routing cost per part at different batch sizes**: 1, 5, 10, 20, 50 and 100 by default. Any size can be typed (for example 34). These sizes only show how set-up is shared across a batch; the quantities at the top are the definitive ones. A short explanation of how batch prices are worked out sits under the table.
   - **Bought-in**: coatings per part, tools/jigs/extras per part or per batch, at cost.
   - **Cost breakdown** per quantity: material (cost and selling), routing (cost and selling), bought-in, cost, price, total and margin. The two markups can be changed here too; they are the same fields as in Material and Routing.
   - **Save** (Ctrl+S) and **QUOTE**, which saves and opens a new quote with this part.
3. **Quote** (`/quote-new`). Stripped back:
   - **Client**: company (with past clients suggested), contact, email, phone, their reference, required by.
   - **Parts**: **+ Add parts** from the library. Each line has quantities (starting with the part's own), a dispatch date and its prices.
   - **Message to the client** (optional, printed).
   - Currency, rounding and validity are folded away.
   - The **quotation preview** is always visible beside the form. It shows the company logo, quotation no. and revision, date, client box, details (reference, required by, valid until, currency excl. VAT), message, then Part / Description / Qty / Unit price / Total / Dispatch, terms and the company line. **Print / PDF** prints only the quotation.
   - **Send and follow up**: Mark as sent, Accepted… (ordered quantity per part, client PO), Rejected… (reason), Back to draft. **Release to floor** (Management, after acceptance) uses the existing `/upload?embed=1&auto=…` release.

The quotations board's **+ New quote** now opens `/quote-new`. Quotes made before stay in `quote-one.html`; a library quote opened there is sent on to `/quote-new`.

## Pricing rule `part-v2` (`partcalc.js`)

Per part, at batch quantity q:

```text
material cost     = material per part × our cost per unit (Stock piece) or the by-hand per-mm calculation
material selling  = material cost × (1 + material markup % / 100)
routing cost      = set-up min × set-up rate / 60 / q + run min × run rate / 60
                    + heat treatment (furnace loads for q × (cycle + handling) × rate / q)
                    + outside work (per part, or per batch / q)
routing selling   = routing cost × (1 + routing markup % / 100)
bought-in         = coatings + tools/jigs/extras (per part, or per batch / q), at cost
price per part    = material selling + routing selling + bought-in
margin            = (price − cost) / price
```

Programming, material, heat treatment and outside work carry no set-up, as before. Set-up is shown and typed in minutes but stored in hours (`setupH`), because the floor job card reads hours. On the quote: unit price = price rounded up to the chosen step, then ÷ (rate × (1 − buffer %)) for a foreign currency.

Every library save is priced again on the server (`partlib.recompute`; Stock material exactly with `quotemat.js`). Totals sent by the browser are never used. A Bradley price must come from **Use this price** on that part; otherwise it is kept as a by-hand override (the same `quoteenq.guardSave` rule as quotes).

## Data

- `part-library.jsonl` (env `JOBPARTLIB`), append-only. The last line per id (`P-00001` …) is the current part, and every save adds a version (`v`). One part per part number + revision, case-insensitive. A save over someone else's later save is refused (`CHANGED`). A ballooned part keeps its number and revision (`KEY_LOCKED`).
- Drawings are the quote drawings (`/api/quote-pdf`). Previews: `uploads/part-thumbs/<drawing id>.jpg`.
- The ballooned drawing is stored at `uploads/ballooned-lib/<pn>__<rev>.pdf/.json` and the critical dimensions at `uploads/crit/<pn>__<rev>.json`. These are the keys the floor already uses, so release reuses them (the browser check released a part and showed "Ballooned 9 balloons" from the library without ballooning again). Replacing a ballooned drawing asks first, because balloon numbers are used by inspection records.
- A quote line is a copy of the library part (`lib: {id, v}`, and the library part's `uid`) plus its own quantities and dispatch date. The record is `builder: "one-page"`, `kind: "library"`, `pricing: "part-v2"`, with the fields the board, job pack, issuing and release read (as in [ONE-PAGE-BUILDER.md](ONE-PAGE-BUILDER.md)). Issuing freezes the customer document (`issued.document`, `quoteissue.js`).

## Routes and roles

Quote station: makes and edits parts, balloons, quotes. Management / Admin: view the library, parts and quotes; mark Sent / Accepted / Rejected and release. Machine tablets and unknown browsers: refused. All server-enforced.

`GET /part-library`, `/part-edit`, `/quote-new`; `GET /api/partlib/list?q=`, `get?id=`; `POST /api/partlib/save {part, base}`; `GET|POST /api/partlib/thumb?draw=`, `balloon?id=[&replace=1]`, `crit?id=`. `/partcalc.js` and `/quote-logo.png` are served as files.

## Limits and not done

- General tolerance (`/api/gentol`) is still set per PCC, not from the library.
- `balloon-edit.html` (moving or adding balloons by hand) works on PCCs. On the Part page you can auto-balloon, balloon again, and change critical dimensions.
- The ballooning engine also numbers notes (for example the general-tolerance note). This is unchanged engine behaviour.
- Release keeps only machining and heat-treat steps (audit F1). A part whose routing has no floor machine (for example only manual milling and finishing) is not released automatically; the release page says the routing is missing.
- The board value uses each part's first quantity, as in the one-page builder.
- Library parts cannot be deleted or archived yet.
- `quote-one.html` keeps its own copy of the Stock and price-request code for older quotes.
- `quote-logo.png` (Airwave Engineering + TiTaMED) is in the repository, which is public on GitHub, like the existing `logo.png` and company address.
