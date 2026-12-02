# Stock material in quoting

**Status, 2 December 2026.** Stages Q1 and Q2 of `airwave-stock-quoting-api/docs/stock-system/CLAUDE-QUOTING-STOCK-BUILD-BRIEF.md` are built into the one-page quote builder (`quote-one.html`). Q1: Stock material lookup with its own markup. Q2: price requests to Bradley sent from quoting with the quoter's own Stock account, replies beside the part, and **Use this price**. Copy-and-paste stays as the fallback.

> **Part library (later on 2 December 2026):** the same Material panel and **Request Price** are on the Part page (`part-edit.html`). There a request is linked to the library part (`P-…`), and a Bradley price used on that part stays a Bradley price when the part is pulled into a quote. Library parts are priced by rule `part-v2`, with a material markup, a routing markup and no quote margin. See [PART-LIBRARY.md](PART-LIBRARY.md). The `markup-v1` rule below still applies to quotes made in `quote-one.html`.

|                | State                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built          | Q1: Stock lookup and material panel, recorded-cost landed cost, material markup (`markup-v1`), exact server-side material values, snapshots, draft-only editing, edit-conflict check, read-only Stock client and routes. Q2: personal Stock sign-in held by the quoting server (`quoteenq.js`), durable request log (`quote-enquiries.jsonl`), send with or without an MID, safe Retry, replies per part, read receipts, server-checked **Use this price** |
| Tested         | `tests/quote-enquiry.test.js` (12 tests against a fake HTTPS Stock with fictional accounts, including a lost answer + Retry = one enquiry, also across a quoting restart), `tests/quote-stock.test.js` (6), `tests/quote-one.test.js` (4), full suite 49/49. Q2 also run against an isolated real Stock runtime with fictional accounts behind a temporary HTTPS front (see below). Browser check of the page against a fake HTTPS Stock                   |
| Deployed       | Private test copy only (`127.0.0.1:12215`)                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Staff-accepted | No                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## What Viktor sees

In each part's card, **Material** has two modes:

- **From stock** (new parts): MID box (exact, leading zeros kept, Enter or **Find**), a description/size search, separate **Material class** and **Actual source** filters, and lists: **Recent in this quote**, **Recently used on quotes (all stations)**, **Search results**. Columns: MID, material, size, batch, available, unit cost, status, **Use**, and ▸ for every other field Stock returns. Several pieces with one MID are all listed; nothing is picked silently. "Stock could not be checked" is shown differently from "No available stock found".
  - **Use** refreshes the piece by its UUID first, then keeps a snapshot (MID, batch, heat, description, size, category, form, both classifications, on hand, checked out, valuation, version, retrieval time). The search then folds away so the chosen piece and its sum are what shows; **Find another piece** opens it again (**Remove** also opens it).
  - Three fields, in the order of the sum: **Our cost per mm** (or m, g, kg: the unit Stock prices the piece in; saved as the landed cost), **Material per part**, **Material markup %**.
  - **Our cost** starts at Stock's recorded unit cost ("Source: Stock recorded cost"). Typing another figure changes it for this quote only and asks **Why this cost?**; **Use the Stock cost again** restores it.
  - **Material per part** in mm or m (per-mm stock) or g or kg (per-gram stock). Grams and millimetres are never converted into each other.
  - **Material markup %** is required.
  - Under the fields, the whole sum on one line, for example: _Per part: R 0,15 per mm (Stock recorded cost) × 100 mm = **R 15,00** cost → + 20% markup = **R 18,00** selling_ (numbers written like the rest of the quote's money). A foreign-currency cost shows its rate (_USD 12,50 per m at R 18,50 per USD = R 231,25 per m × 0,25 m (250 mm) = R 57,81 cost …_). When something is missing, the line says what to enter instead.
  - Per quantity: material needed, on this piece, shortfall, cost and selling.
  - Zero recorded cost (written off) must be ticked on purpose or replaced; an unknown cost must be entered. A piece that is no longer available stays as a reference but the part is not "ready".
  - Reopening a part refreshes its piece and shows what changed since it was chosen (MID, availability, recorded cost, on hand), with **Use the current stock details**. A quote-specific landed cost is kept.
  - Choosing a piece never reserves it.
- **Enter by hand**: the per-ft / per-mm material calculation as before, priced inside the quote margin. Parts saved before the stock link open in this mode and keep their price.

### Request Price (Bradley)

**Request Price** on a part's Material opens a panel on the right:

1. **Sign in with your own Stock account** (username, password, and the Stock access password when the quoting server reaches Stock through the browser-access gate). The password goes to Stock once and is not kept. The sign-in belongs to this browser, ends after 30 idle minutes, on **Sign out of Stock**, or when the quoting server restarts. Stock's own limit applies: 5 sign-ins per account and 30 per address in 15 minutes, and every quoter signs in from the quoting server's address.
2. The request is prefilled: **MID** (blank when the material is not in stock), **Material** (grade, shape, size), **Price per** mm / metre / gram, **Quote reference**, **Question**. With an MID, Stock links the request to that piece, and the MID must match exactly one current piece. Without one, Stock keeps the material description.
3. **Send to Bradley** saves the quote first if needed (requests are linked to the saved quote and to this part). The request goes in your name to **Stock-System → Price enquiries**, where Bradley answers it as he does today.
4. If the answer from Stock is lost (time-out, connection dropped), the request shows **delivery not confirmed** with **Retry**. Retry sends the same request id, so Stock never makes a second enquiry, also after the quoting server restarts. A request Stock refuses (for example an MID that is not one current piece) shows **refused by Stock** with Stock's reason. Fix it and send a new request.
5. **Requests for this part** lists every request linked to the part: what was asked, when, waiting or answered, and each reply with price, currency, unit, valid-until date (or "no expiry date given"), who and when, and the note. The latest reply of each request also shows **in the part's material panel** ("Price requests to Bradley"). Both check again every 20 s while open and the tab is in view. Stock is told a reply was read only once it has been on screen for the person who asked. Another quoter sees that a request exists, but not its replies: Stock shows a thread only to the person who sent it.
6. **Use this price** (draft quotes only): the quoting server reads that reply from Stock again (the price never comes from the browser), records the approval, and the page puts it on the part as **Our cost** (the landed cost) and saves. An expired reply asks **Expired: use it anyway?** first. The source line then reads "Bradley's reply #n (date, name): R x per mm, valid until …". The material markup is added **once**, on top of this cost, by the same rule as a Stock cost.
7. **Copy the request** still copies the text for Stock-System → Price enquiries, for when sending is not set up or not possible. Bradley's price is then typed as **Our cost** with its reason.

Typing over a used price, or changing its unit, turns it into a quote-specific cost ("Why this cost?"), and the reply link is dropped. **Copy as a new quote** keeps the price as a quote-specific cost with the reply named in the reason, because a reply belongs to the quote it was asked for.

## Pricing rule

For a part with material **from stock** (`pricing: "markup-v1"`):

```text
material cost / part    = material per part x our cost (landed cost) per unit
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

| Setting                                             | Meaning                                                                                   |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `STOCK_API_BASE`                                    | Stock origin. Plain HTTP only to `127.0.0.1` / `localhost`; anything else must be HTTPS   |
| `STOCK_API_KEY_FILE`                                | File holding the quoting integration key (Stock provisions it; sent as `X-Stock-Api-Key`) |
| `STOCK_GATEWAY_USER`, `STOCK_GATEWAY_PASSWORD_FILE` | Only when going through the public HTTPS password gate                                    |
| `STOCK_API_TIMEOUT_MS`                              | Default 8000                                                                              |
| `JOB_HOST`                                          | Optional listen address, e.g. `127.0.0.1`                                                 |

Price enquiries (stage Q2) have their own settings, below. Without `STOCK_API_BASE` the builder says Stock is not connected and quoting works by hand. Routes: `GET /api/quote-stock/status | pieces | pieces/<uuid> | recent` (Quote, Management, Admin; read-only; no URL proxy). The key never reaches the browser; redirects are not followed; non-JSON answers are refused.

**Test copy launch:** the container runs with `--network host` (so `127.0.0.1:12205` is Stock), `JOB_HOST=127.0.0.1`, `STOCK_API_BASE=http://127.0.0.1:12205` and the key mounted read-only at `/run/secrets/stock-quoting-key` from Stock's private integration folder. See the runtime's `launch-receipt.json`.

## Price enquiries (stage Q2): how it works

- **`quoteenq.js`** holds each person's Stock session **in memory** on the quoting server: Stock's session cookie and form (CSRF) token per browser, tied to the quote station's cookie, with a 30-minute idle end. The browser only gets its own `qss` cookie (HttpOnly, SameSite=Strict). Calls go only to Stock's own routes (`/auth/csrf`, `/auth/login`, `/auth/session`, `/auth/logout`, `/api/stock/price-enquiries…`). HTTPS only, certificate verification on, no redirects followed, JSON answers only. The read-only inventory key is never used for these calls.
- **Durable request log `quote-enquiries.jsonl`** (append-only, kept in the daily backup as `quote-enquiries-<day>.jsonl`): `prepare` (written _before_ sending: request id, sender, station, quote id, part uid, the exact request), `sent` (Stock's enquiry id), `failed` (code, reason), `use` (the approved landed cost read from Stock). No passwords, cookies or tokens are written.
- **Routes** (Quote station only. Writes need the page's `X-Quote-Stock: 1` header and a same-site Origin): `GET /api/quote-stock/connection`, `POST …/connect`, `POST …/disconnect`, `GET …/enquiries?quoteId&partUid`, `POST …/enquiries` (new, or `{retry: requestId}`), `POST …/enquiries/<id>/read`, `POST …/enquiries/<id>/use`.
- **On every quote save** a landed cost marked as Bradley's reply must be unchanged from the saved version, or match a `use` approval for the same quote, part and reply. Otherwise it is saved as a quote-specific cost. The reply details and the exchange-rate snapshot are always taken from the server's copy.

**Saved per part when a reply is used:** `material.landed = {unitCost (Stock's exact decimal string), currency, basis (MM / M / G), source: "BRADLEY_REPLY", reason, reply: {enquiryId, replyId, sequence, unitPrice, currency, priceBasis, validUntil, createdAt, by, note}, fx, acceptedExpired, changedAt, changedBy}`. For a foreign-currency reply, `fx = {currency, zarPerUnit, source, ratesAt}` is the rate when the price was used (the quote's own rate when it quotes in that currency, else `rates.json`). Later rate changes do not move a used price.

### Configuration (no secrets here)

| Setting                    | Meaning                                                                                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STOCK_SESSION_BASE`       | Stock's HTTPS origin for personal sign-ins. Plain HTTP is refused: Stock's session cookie is Secure                                                                        |
| `STOCK_SESSION_GATE`       | `per-user` when that origin is behind the browser-access password gate. Each person then also enters their access password, which is kept in memory only for their session |
| `STOCK_SESSION_CA_FILE`    | Optional extra certificate authority for a private or test HTTPS route (verification stays on)                                                                             |
| `STOCK_SESSION_TIMEOUT_MS` | Default 10000                                                                                                                                                              |
| `JOBQUOTEENQ`              | Request log file (default `quote-enquiries.jsonl` beside the program)                                                                                                      |

Without `STOCK_SESSION_BASE` the panel says sending is not set up and offers **Copy the request**.

### Exchange checked against an isolated real Stock

On 2 December 2026, against the synthetic Stock acceptance runtime: fictional accounts `quoting-viewer` (STOCK_USER) and `quoting-keeper` (STOCK_KEEPER), fictional pieces, mail off. A temporary local HTTPS front stood in for Stock's HTTPS route. Never against the live Stock or Bradley's inbox. The receipt lists each check. Covered: sign-in through quoting, send with and without an MID, the keeper's own inbox, a held-back answer + Retry = one enquiry (also across a quoting restart), keeper replies, reply beside the right part, read receipt, owner-only threads, Use this price with reference / currency / unit / validity saved, markup once, USD per metre with a rate snapshot, sign out, no inventory key on personal calls, no password in any file or log. Finding: Stock returns prices with six decimals (`"0.150000"`), kept as given.

## Not done (next)

1. **Live route for personal sign-ins.** The quoting server must reach Stock over HTTPS: the public route through the access gate (`STOCK_SESSION_GATE=per-user`, each quoter's own access password) or a private HTTPS route. It is configured only where that route is reachable. No request has been sent to Bradley's real inbox from quoting.
2. **Personal recents** ("Recently used in my quotes") can now build on the personal sign-in; not built.
3. Quote-level reply status on the quotations board (e.g. "Bradley replied") is not shown; replies show in the part card and the Request Price panel.
4. Batch-mode material requirements; per-quantity price overrides from the previous builder (`adj`) are kept in old records but not applied.
5. Exact decimals for the whole quote total (today only the material block is exact on the server).
