# One-page quote builder (`quote-one.html`)

> **2 December 2026, later the same day:** new quotes are now made from the part library on `/quote-new`. See [PART-LIBRARY.md](PART-LIBRARY.md). The board's **+ New quote** opens `/quote-new`. This builder still opens, prints and copies quotes made before. A library quote opened here is sent on to `/quote-new`. The statements below describe this builder and stay as its record.

## Quotation usability update · 2 December 2026

Local implementation; no live deployment or staff acceptance performed.

- Pricing settings fold away; rand quotes hide exchange inputs. The parts overview keeps part, description, quantity breaks, visible missing information and price. Revision, finish and drawing controls are in the selected part, with previous/next navigation.
- Missing required inputs show **Price incomplete**, including in the customer preview. **Before issuing** lists missing information. Drafts can still be saved. Sent/accepted transitions require readiness; older ignored price overrides need an explicit review confirmation.
- Save failures remain visible and do not announce a successful status transition. Status changes preserve the prior state if saving fails.
- Manual material retains its legacy margin calculation by default, with an explicit separate-markup option. Feet/freight conversion is optional detail. Existing stock markup calculations are unchanged. Extras default to per part; tools/jigs may instead be charged once per batch. Coating/extra inputs name their currency, and rate overrides expand inside routing rows.
- Acceptance selects included parts and an explicit quoted quantity per part. Release confirms those selections; the handoff refuses missing quantities, skips excluded parts and links returned PCCs by stable part UID.
- `quoteissue.js` stores a structured issued customer document with a revision number in the existing append-only quote record. Status changes preserve issued prices and commercial content; reopening a draft and reissuing creates the next revision. Earlier versions remain in `quotes.jsonl`. Legacy quotes without a snapshot show a warning. Whole-quote calculation is still browser-based; this is not a replacement for server-side calculation of all totals.
- Customer-only **Print / Save PDF** hides editing controls, repeats table headings, marks drafts and explains alternative quantity breaks. Customer amounts are captured at two decimal places, with line totals based on the displayed unit price.
- Neutral dark surfaces, larger sentence-case labels, quieter inputs, responsive fields, keyboard focus containment and background scroll locking in drawers.

Validation: local syntax/compatibility checks and isolated fictional-data regression tests; browser fixture checks cover desktop/720px overflow, drawers, failed-save feedback and print visibility. No real inventory, inbox or staff workflow used.

**Status, 1 December 2026:** built and tested against the original backend. Opened from the quotations board (`/quote`): **+ New quote**, **Open**, **View / print** and **Copy as a new quote** now go to `/quote-one`. The board itself, its Sent / Accepted / Rejected buttons and release to floor are unchanged. The previous six-step builder code is still in `quote.html` but no longer reached from the board. Flow agreed with Nicolas from the prototype `docs/quoting/one-page-quote-prototype.html`.

## The flow

1. **Customer and enquiry:** customer, their job / RFQ no., required date, customer PO (filled in on acceptance), valid for (days).
2. **Pricing:** margin %, rounding, quote currency, exchange rate and buffer. The forex logic is unchanged: costs stay in rand; customer price = rand ÷ (rate × (1 − buffer%)); the rate is kept with the quote.
3. **Parts list:** one row per part with drawing, part number, rev, description, **quantities** (several allowed: `20, 50`), finish, status and price. Three ways in, which combine:
   - **Drop several drawings at once:** each PDF becomes a part. Part number, rev and description are filled from the file name only (shop pattern `086002-10-MK2_HEAT_SINK_SUPPORT.pdf`); nothing is read from inside the PDF.
   - **Paste the client's list** from their email: a copied table with a header row (Part, Rev, Qty, Description, Finish, Material, any order), or lines like `027887-5 Main Body Lower x 10`. The preview is shown before adding.
   - **+ Add a part** by hand.
   A drawing dropped after pasting goes onto the line with the same part number; otherwise it starts a new line. Each line has **replace / add** for its own drawing.
4. **Part card** (Open on a line): material calc (material, material size, part size, bought-in currency, per 1 ft + freight % → per 1 m → per 1 mm, or a typed per 1 mm; mm per part → material cost), coatings, unit tools/jigs/extras, the **Routing** button, the price per quantity and the promised dispatch date.
5. **Routing drawer:** the original routing rules (op numbers, machines and rates from `machines-ref.json`, set-up and run rates, no set-up on programming / material / heat treatment / outside work, heat treatment per furnace load from `heattreat.json`, outside cost per part or per batch, add / move / remove). New parts start with Programming, Material, Finishing and Inspection; added steps go before Finishing / Inspection.
6. **Status and release:** Quote station: Mark as sent, Accepted (PO optional), Rejected (reason), Back to draft. Management / Admin: Sent, Accepted, Rejected (status only, server-enforced) and **Release to floor** with the customer PO (the same `/upload?embed=1&auto=…` release as before).
7. **Customer quotation:** customer, their ref, required date, quote no. and date, valid until, then Part # / Rev / Qty / Description / Finish / Unit price / Total price / Promised dispatch, one row per quantity, prices excluding VAT.

## Removed on purpose

The Drawing step and "What the drawing gave us" (title-block reading, tolerance and cost-raiser detection, dimension counts), the "Start from" step (similar jobs, typical routings), inspection priced from the drawing (always off; enter inspection as a routing step), per-quantity price/margin overrides, the learned default margin (starts at 35%), STEP model planning, the part assistant, and the finishes / patrol / final-report cards (their saved values are kept untouched in the record).

## Record compatibility

`toRecord()` saves this page's fields **plus** the fields other code reads: part 1 copied to the top level; per part `qtys`, `orderQty` (the quantity when exactly one is asked, else 0), `showBreaks`, `ops`, `mat.mode/desc/costPerMm (rand)/partLen`, `margin`, `round`, `qc.on = false`, `draw`; per quote `value`, `summary` (part 1 prices with working days to the dispatch date, used as the due date at release), `done`, `nParts`. Quotes saved by the previous builder open here: a single-part quote becomes one part; material `(length + allowance) × cost/mm × (1 + waste)` or `piece × (1 + waste)` is carried over without changing its cost.

Tested in `tests/quote-one.test.js`: pricing, material calc, forex, heat treatment and per-batch outside work; file-name and email-list parsing; opening previous-builder quotes; and a saved two-part quote read back by the board, quote matching and the release routing.

## Still open

- Materials: the Stock-System link (Stages Q1 and Q2) is built — see [STOCK-LINK.md](STOCK-LINK.md). New parts start with material **From stock** (own markup); **Enter by hand** keeps the calculation described above. **Request Price** sends a price request to Bradley with the quoter's own Stock account, shows his replies beside the part and offers **Use this price**; **Copy the request** remains as the fallback. Sent/accepted/rejected quotes are now read-only until moved back to draft, and stale saves are refused.
- Backend: full quote totals remain browser-calculated and the 200 KB record limit still applies. Stock material is recomputed on the server; the one-page builder has edit-conflict checks and issued document snapshots. The original audit predates these changes.
- Before acceptance, a part with several quoted quantities has no single order quantity, so the board may show 0. Acceptance now requires selecting the ordered quantity; release never silently chooses the first break for a one-page quote.
- Release to floor still keeps only machining and heat-treat steps (audit F1).
