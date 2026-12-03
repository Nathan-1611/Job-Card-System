# Commercial database rehearsal

The quote and part screens continue to use Nathan's append-only files. This directory starts the Airwave commercial backend with a PostgreSQL 16 migration and an offline comparison. It runs independently of the shop server. No Stock access, scheduler events or customer messages are involved.

## Run the fictional rehearsal

From the repository root with Node 22 and Docker available, run `node commercial/verify.js` or `npm run test:commercial`. On the Windows development PC, `node commercial/verify.js --wsl` uses Docker in Ubuntu-24.04. Docker needs the `postgres:16-alpine` image. The script uses an isolated temporary container with no external network, no published port and no mounted shop files. It removes the test container on completion.

The fixture uses the application pricing and release services. It includes two drawing revisions, a newer library version, a reissued offer, an excluded part, a pending release, a released PCC and two records requiring review. The rehearsal checks repeat imports, rollback, currency, price breaks, dates, quantities and PCC identity. It also splits ten accepted units into batches of six and four, records partial deliveries and rejects excess quantities. Those split tests roll back inside the rehearsal.

## Import a consistent snapshot

Use a separate empty commercial rehearsal database per source installation. Keep the copied files outside the repository. Start with fictional data. The SQL stream contains the full records and should stay private. Use a UTF-8 database and a PostgreSQL connection profile pointing at that database only. Keep this migration outside Stock's migration chain.

From a shell with Node and psql, apply V1 once and then import. These examples assume the local connection profile is named `quote_rehearsal`.

```sh
set -o pipefail
psql -X -v ON_ERROR_STOP=1 -1 -d service=quote_rehearsal -f commercial/migrations/V1__quotation_import.sql
node commercial/import.js /path/to/copied-logs | psql -X -v ON_ERROR_STOP=1 -d service=quote_rehearsal
```

The folder must contain complete copies of `part-library.jsonl` and `quotes.jsonl`. The importer reads both without changing either. It sends original text into PostgreSQL, where numeric values are read as decimals. Prices are never recalculated during transfer. A truncated final line stops the import. Check the exit status and the report printed after commit.

Repeat the second command on the same snapshot. Counts should agree. A later snapshot may append records. A changed or missing earlier row, conflicting issued revision, invalid accepted quantity or comparison mismatch rolls back the transaction. Rebuild a separate rehearsal database if the source history itself has changed. This importer compares the entire projection, so keep independently entered business data out of this database.

## Inspect the results

```sql
SELECT stream,line_no,reason FROM commercial.import_review ORDER BY stream,line_no;
SELECT quote_id,revision,currency FROM commercial.issued_revision ORDER BY quote_id,revision;
SELECT * FROM commercial.order_progress ORDER BY quote_id,revision,uid;
```

| Record | Meaning |
| --- | --- |
| `source_record` | Original nonblank log lines keyed by stream and physical line number. Earlier builders and unlinked records remain available for review. |
| `part_version`, `current_part` | All versions with saved calculations and drawing references, plus the highest version per part. |
| `customer` | Provisional account per source quote. Equal display names stay separate until someone verifies the customer. |
| `quote_snapshot`, `quote_line`, `price_break` | Saved revisions, ordered and excluded lines, exact part versions, proposed dates and quantity prices. Reopening a draft keeps the earlier issued revision in history. |
| `customer_order`, `order_line` | One acceptance per quote revision. Each ordered line references the chosen price break on the issued snapshot. |
| `production_release`, `delivery` | Several production batches per accepted line and several deliveries per batch. Pending quantities count against the order. Only released quantities can be delivered. |
| `order_progress` | Current accepted lines with quantities awaiting release, pending, released, delivered and outstanding. |

A nonzero review count needs investigation. When a part link or issued document is missing, the importer holds the affected quote history to avoid displaying an obsolete revision as current. An older PCC without a verified handoff remains flagged. Resolve those links before using any totals for decisions.

## Boundary of this first migration

This is a comparison database. The running screens still support one PO per quote and one release per ordered line. Delivery history, actual floor events, withdrawals, closed jobs, document bytes and staff accounts are outside this import. The database records the last handoff in the quote log. It cannot independently confirm that the floor still has the job. The split tables demonstrate allocation rules and have no production write API yet.

Next, reconcile the commercial pilot, map verified customer IDs, compare manufacturing acknowledgements and build the Java service for order and release commands. Keep a single production writer until those comparisons and rollback tests pass. See the [backend review](../docs/quoting/QUOTE-BACKEND.md).
