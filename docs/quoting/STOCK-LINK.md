# Stock material in quoting

**Status, 2 December 2026.** Stage Q1 of `airwave-stock-quoting-api/docs/stock-system/CLAUDE-QUOTING-STOCK-BUILD-BRIEF.md` is built into the one-page quote builder (`quote-one.html`). Stage Q2 (Bradley price enquiries sent and answered from quoting) is **not built**: the button and form are visible, sending is disabled and explained.

| | State |
|---|---|
| Built | Stock lookup and material panel, recorded-cost landed cost, material markup (`markup-v1`), exact server-side material values, snapshots, draft-only editing, edit-conflict check, read-only Stock client and routes |
| Tested | `tests/quote-stock.test.js` (6 tests against a fictional fake Stock server), `tests/quote-one.test.js` (4), full suite; real read connection from the private test copy (list, exact MID, detail by UUID, unknown MID, real material panel). No quote was saved in that check |
| Deployed | Private test copy only (`127.0.0.1:12215`, `/path/to/private-test-copy`) |
| Staff-accepted | No |

## What Viktor sees

In each part's card, **Material** has two modes:

- **From stock** (new parts): MID box (exact, leading zeros kept, Enter or **Find**), a description/size search, separate **Material class** and **Actual source** filters, and lists: **Recent in this quote**, **Recently used on quotes (all stations)**, **Search results**. Columns: MID, material, size, batch, available, unit cost, status, **Use**, and ▸ for every other field Stock returns. Several pieces with one MID are all listed; nothing is picked silently. "Stock could not be checked" is shown differently from "No available stock found".
  - **Use** refreshes the piece by its UUID first, then keeps a snapshot (MID, batch, heat, description, size, category, form, both classifications, on hand, checked out, valuation, version, retrieval time).
  - **Landed cost** starts at Stock's recorded unit cost ("Source: Stock recorded cost"). Typing another figure changes it for this quote only and asks **Why this cost?**; **Use the Stock cost again** restores it.
  - **Required per part** in mm or m (per-mm stock) or g or kg (per-gram stock). Grams and millimetres are never converted into each other.
  - **Material markup %** is required. Material cost and selling per part, and per quantity: material needed, on this piece, shortfall, cost and selling.
  - Zero recorded cost (written off) must be ticked on purpose or replaced; an unknown cost must be entered. A piece that is no longer available stays as a reference but the part is not "ready".
  - Reopening a part refreshes its piece and shows what changed since it was chosen (MID, availability, recorded cost, on hand), with **Use the current stock details**. A quote-specific landed cost is kept.
  - Choosing a piece never reserves it.
- **Enter by hand**: the per-ft / per-mm material calculation as before, priced inside the quote margin. Parts saved before the stock link open in this mode and keep their price.

**Request price from Bradley** opens a prefilled request (MID or description, price basis, quote reference, question). **Copy the request** puts it on the clipboard for Stock-System → Price enquiries; Bradley's price is then typed as the landed cost with its reason. Sending directly is Stage Q2.

## Pricing rule

For a part with material **from stock** (`pricing: "markup-v1"`):

```text
material cost / part    = required per part x landed cost per unit
material selling / part = material cost x (1 + markup % / 100)
price / part            = material selling + other costs / (1 - quote margin %), rounded up as set
actual cost / part      = material cost + other costs
```

"Other costs" are routing, heat treatment, outside work, coatings and extras, as before. Example: material R30 with 20% markup plus other costs R80 at 20% margin = R36 + R100 = **R136**, actual cost R110. The same part with material entered by hand stays (R30 + R80) / 0.8 = R137.50. Forex and rounding are unchanged.

The browser shows the figures as you type. On save the server works the material values out again with exact decimals (`quotemat.js`) into `material.computed`, and stamps the piece choice and landed-cost changes with server time and the station name. Totals from the browser are not used for these.

## Saved data (per part, in `quotes.jsonl`)

`uid` (stable part id), `pricing`, and `material`: `{v:1, mode, piece:{snapshot…}, recorded:{unitCost, currency, basis, costStatus}, landed:{unitCost, currency, basis, source, reason, changedAt, changedBy}, required:{amount, unit}, markupPct, zeroConfirmed, selectedAt, selectedBy, computed:{costPerPart, sellingPerPart, perQty[], at}}`. Decimal values are strings. The finished part number `pn` and Nathan's `mat` fields keep their meaning; for stock parts `mat.mode = "piece"`, `mat.desc` names the stock material and `mat.pieceCost` is the material cost per part (the job pack reads the description). No per-mm price is invented for gram-priced stock.

Sent, accepted and rejected quotes are read-only in the builder: **Back to draft** first. A save that started from an older version of the quote is refused (`CHANGED`).

## Server configuration (no secrets here)

| Setting | Meaning |
|---|---|
| `STOCK_API_BASE` | Stock origin. Plain HTTP only to `127.0.0.1` / `localhost`; anything else must be HTTPS |
| `STOCK_API_KEY_FILE` | File holding the quoting integration key (Stock provisions it; sent as `X-Stock-Api-Key`) |
| `STOCK_GATEWAY_USER`, `STOCK_GATEWAY_PASSWORD_FILE` | Only when going through the public HTTPS password gate |
| `STOCK_API_TIMEOUT_MS` | Default 8000 |
| `JOB_HOST` | Optional listen address, e.g. `127.0.0.1` |

Without `STOCK_API_BASE` the builder says Stock is not connected and quoting works by hand. Routes: `GET /api/quote-stock/status | pieces | pieces/<uuid> | recent` (Quote, Management, Admin; read-only; no URL proxy). The key never reaches the browser; redirects are not followed; non-JSON answers are refused.

**Test copy launch:** the container runs with `--network host` (so `127.0.0.1:12205` is Stock), `JOB_HOST=127.0.0.1`, `STOCK_API_BASE=http://127.0.0.1:12205` and the key mounted read-only at `/run/secrets/stock-quoting-key` from Stock's private integration folder. See the runtime's `launch-receipt.json`.

## Not done (next)

1. **Stage Q2: price enquiries from quoting.** Needs a personal Stock sign-in on the quoting server (separate session per person, Stock's CSRF, HTTPS origin), durable request IDs and quote/part linkage, own-thread display, read receipts and **Use this price**. Decisions needed: which HTTPS route the quoting server uses to reach Stock for personal sessions (public gate with each person's gate password, or a private route), and an isolated Stock test instance with fictional accounts so tests never reach Bradley's real inbox.
2. **Personal recents** ("Recently used in my quotes") need that personal sign-in; until then the lists are "in this quote" and "on quotes (all stations)".
3. Batch-mode material requirements; per-quantity price overrides from the previous builder (`adj`) are kept in old records but not applied.
4. Exact decimals for the whole quote total (today only the material block is exact on the server).
