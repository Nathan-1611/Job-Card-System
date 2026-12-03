# Quotation and production handoff review · 3 December 2026

Scope is library parts, customer quotations and the decision to release each ordered line. This is local development. The Stock service, Airwave source, private installation and public branch are unchanged by this work.

## What changed in Nathan

A library part describes how to make and price something. The same revision can be on several customer orders simultaneously. Each **accepted quote line** therefore owns its order quantity, confirmed date, production status and PCC link.

| Risk found in the original flow | Current behaviour |
| --- | --- |
| A browser could supply the saved price and issued document. Later rates or heat recipes could change an apparent price. | `libraryquote.js` resolves the exact part ID and version, rebuilds each line with shared `partcalc.js`, checks material with `quotemat.js`, and issues a server-built snapshot. New part versions capture relevant currency rates, machine classifications and heat procedures. |
| An order desk update could overwrite another change. Quantity entry silently rounded or discarded values. | Library saves check the version opened. Acceptance checks line identity and offered quantities. Both editors reject invalid quantity breaks. |
| The board counted first quantities and unselected parts after acceptance. | New accepted values use only the selected breaks. Foreign-currency board values are indicative rand equivalents. The issued currency totals govern the offer. |
| Looking up a part number or the first line could select a different revision, quantity or date. | Each release uses its accepted line, preserves the quoted dispatch date and records the confirmed date separately. Heat hours use the saved recipe, loads and handling time. |
| A partial browser release could create duplicate jobs or hide the remaining lines. | The server saves one pending request before publishing a job. Retrying the same line reuses its PCC and event identity. The board and quotation show each line, including withdrawn and closed jobs on reload. |
| Unmapped steps and missing documents could go unnoticed. | The desk must acknowledge separate work. The job records the original step order, material requirement, drawing reference and source IDs without quote costs. A line with no supported step stays blocked. |

**Operator decision.** Acceptance records what the customer ordered. Management or Admin confirms a PO and dispatch date, then releases each line independently. This puts supported work on the floor and into the existing machine queues. Scheduling time, starting work, reserving stock and sending customer mail remain separate actions. Heat treatment goes to the floor. The scheduler has Mill, Lathe and Wire boards.

### Local contract

- Save through `POST /api/quote-save` with `kind=library`, the last `saved` value as `base` for updates, commercial fields and lines with `uid`, `lib.id`, `lib.v`, quantities and dispatch. The response returns the canonical quote. A changed price preview must be reviewed. Acceptance records station, time and revision. Reopening before release creates a new revision on the next issue.
- Read `parts[].production` from quote detail or list. `ready` can still require entering a PO. Excluded lines never release. The action is `POST /api/quote-release` with quote ID, base, issued revision, line UID, PO, confirmed due date and explicit acknowledgement when separate handling is required.
- `quotehandoff.js` validates the order and builds the job. Its storage adapter reserves the PCC, appends a pending quote, stages files, publishes through the existing event writer, then appends completion. `job.source.schema=1` identifies the local trace fields. A request key combines quote, revision and line UID. The same key is the release event ID. No second scheduler write is needed.
- On interruption, reload and choose **Finish release**. If documents changed, a PCC conflicts, or the record is missing or withdrawn, reconcile it with the order desk before another release. A released quote is locked. The source PDF and matching saved balloons are staged before publication. Tablet images are prepared afterwards and can be retried from the quote. Without a saved balloon, review ballooning separately. No automatic inheritance from a similarly numbered job.
- Older library versions without pricing inputs use the available reference data on first server pricing. Review those drafts. Existing issued offers keep their recorded prices. Older accepted records need manual PCC reconciliation through order intake. Earlier builders retain their existing save and release paths.

## Remaining gaps in priority order

1. **Production documents and routing.** Snapshot the approved drawing, balloons, critical dimensions, tolerance, models and inspection plan together. Critical dimensions still use a mutable part number and revision key. Historical balloons may lack hashes. Define a work centre, owner and completion rule for each manual or outside step. Until then the acknowledgement is a reminder. Add a visible hold when the pack requires review, including material shortages, superseded drawings and overdue dispatch.
2. **Issue and acceptance evidence.** Separate preparing the final document from recording that it was sent. Store the actual issued PDF, seller identity, terms version, sender, recipient and customer confirmation or PO attachment. Today the structured snapshot still uses the current logo, footer and renderer. Customer accounts need stable IDs. Review expired offers and exceptions explicitly. Confirm seller details, VAT, validity and payment terms before staff issue real offers.
3. **Order changes.** One PO per quote and one PCC per ordered line cannot express call-offs, several deliveries, split batches, amendments or cancellations. Introduce order lines and releases with cumulative quantities. Link manual intake to the same identifiers so it cannot independently duplicate a release. Record a cancellation or replacement with the reason and reconcile started work.
4. **Cost control.** Show the age of saved stock, exchange and supplier prices, expiry and shortage at issue and release. Keep explicit reasons for free or missing costs. Standardise decimal precision and rounding across quantities, currencies and totals. The current shared calculator still uses JavaScript numbers for parts of pricing. Add archive and supersession for unused library versions.
5. **Operational reliability.** The current recovery path assumes a single Node writer. Separate log appends and file copies are not one transaction. Add reconciliation for pending requests, damaged or missing files and manually created PCCs. Use named staff approvals and business permissions across every intake path. Verify backup and restore with the full document set.

## Airwave implementation sequence

**First implementation, 3 December.** The [commercial database rehearsal](../../commercial/README.md) now imports copied logs into PostgreSQL, checks the result and exercises split releases and deliveries with fictional data. The running application still writes the original logs. The import and comparison portion of step 1 is available for review.

Airwave's product boundaries keep Stock, commercial work and manufacturing independently deployable. Use the Java service and PostgreSQL conventions from Airwave. Reconcile the existing commercial pilot in `modules/api` before choosing its replacement or extension. Keep Stock as the sole inventory writer. Use shared identity for accounts and grants. Exchange versioned requests and acknowledgements across product boundaries.

1. **Build a read-only PostgreSQL import and comparison first.** In a dedicated commercial schema, import fictional part versions, quotes and issued lines from the append-only logs. Keep source IDs, version keys and unmapped rows. Preserve issued amounts exactly. Compare the current version, every quantity break, currency, selected quantity, dates and linked PCC. Run the import twice and require identical results. Keep Nathan as the single writer during comparison.
2. **Move part and quote commands behind a service.** Use migrations, repositories, named actors and optimistic version checks. Model customer, seller profile, part, immutable part version, document version, quote revision, quote line and quantity price. Use decimal values with explicit units and currency. Test Java results against the same fictional calculations before switching writers.
3. **Separate customer orders from production.** Reference the issued line and chosen break from an order line. A release has its own durable ID, quantity, due date, approved document IDs, full routing and material requirement. Enforce quantity limits and write the release plus an outgoing message in one database transaction.
4. **Deliver to manufacturing.** The manufacturing service accepts each release ID once, owns PCC allocation and returns the PCC and lifecycle changes. Persist acknowledgements, retry undelivered messages and expose mismatches for review. Test duplicate delivery, restart between writes, withdrawal, split orders and restore. Never infer identity from part number alone.
5. **Cut over deliberately.** Reconcile counts and money, retain original logs and issued files, rehearse rollback, then switch one writer at a time. Stock reads continue through the Stock API. A future reservation needs its own authorised Stock command.

### Local verification on 3 December

The full Node suite passed 65 tests. Repository checks and formatting passed. The integration cases cover two revisions of the same part, an excluded line, different dispatch dates, a restart between writes, a duplicate request, withdrawal and visibility in both floor jobs and the mill scheduler. Chrome on a temporary loopback copy with open test roles exercised creating a fictional part, quoting two quantities, issuing, accepting one quantity, releasing and reopening the result. A second run used a synthetic one-page PDF and a supplied test balloon file to exercise copying and tablet preparation. It did not assess automatic balloon accuracy, live stock, real rates or operator acceptance.

### Private acceptance before rollout

Have the quoter create two revisions, change material cost after sending, and verify the old offer. Have the order desk accept one quantity, omit a line, confirm a revised date and release. Have scheduling and the floor verify the same PCC, hours, drawing, units and external steps. Repeat after a simulated interruption. Check the actual printed document and seller details with the business. Automated fictional checks do not establish staff acceptance.
