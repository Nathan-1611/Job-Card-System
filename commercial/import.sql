-- The caller has filled incoming(stream,line_no,original) inside this transaction.
SET LOCAL search_path = commercial, pg_catalog;
LOCK TABLE source_record IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT * FROM source_record EXCEPT SELECT * FROM incoming) THEN
        RAISE EXCEPTION 'An imported line was changed or removed. Use a separate database for another source.';
    END IF;
END $$;
INSERT INTO source_record SELECT * FROM incoming ON CONFLICT DO NOTHING;
CREATE TEMP TABLE raw ON COMMIT DROP AS
    SELECT stream,line_no,original::jsonb AS body FROM incoming;

CREATE TEMP TABLE expected_part ON COMMIT DROP AS
    SELECT body->>'id' part_id,(body->>'v')::integer version,body->>'uid' line_uid,
           body->>'pn' part_number,coalesce(body->>'rev','') drawing_revision,body snapshot
    FROM raw WHERE stream='part' AND body ?& ARRAY['id','v','uid','pn'];
INSERT INTO part_version SELECT * FROM expected_part ON CONFLICT DO NOTHING;

INSERT INTO import_review
    SELECT stream,line_no,'Unrecognised part record' FROM raw
    WHERE stream='part' AND NOT (body ?& ARRAY['id','v','uid','pn'])
    UNION ALL
    SELECT stream,line_no,'Earlier quote builder' FROM raw
    WHERE stream='quote' AND body->>'kind' IS DISTINCT FROM 'library'
    ON CONFLICT DO NOTHING;

-- Never attach a quote to a same-number part or guess an older order's PCC.
CREATE TEMP TABLE candidates ON COMMIT DROP AS
    SELECT line_no,body,body->>'id' id,body->>'status' status
    FROM raw WHERE stream='quote' AND body->>'kind'='library';
INSERT INTO import_review
    SELECT 'quote',line_no,'Missing exact library version' FROM candidates c
    WHERE EXISTS (
        SELECT 1 FROM jsonb_array_elements(c.body->'parts') p
        WHERE NOT EXISTS (SELECT 1 FROM part_version v WHERE v.part_id=p#>>'{lib,id}'
            AND v.version=(p#>>'{lib,v}')::integer AND v.line_uid=p->>'uid'))
    UNION ALL
    SELECT 'quote',line_no,'Missing issued document' FROM candidates
    WHERE status IN ('sent','won') AND body#>>'{issued,revision}' IS NULL
    ON CONFLICT DO NOTHING;
-- Exclude the whole affected history. Showing an earlier row as current would mislead.
CREATE TEMP TABLE quotes ON COMMIT DROP AS
    SELECT c.*,CASE WHEN status IN ('sent','won') THEN (body#>>'{issued,revision}')::integer END revision,
           CASE WHEN status IN ('sent','won') THEN body#>'{issued,document}'
                WHEN status='draft' THEN body->'customerSnapshot' END doc
    FROM candidates c WHERE NOT EXISTS (
        SELECT 1 FROM candidates bad JOIN import_review r ON r.stream='quote' AND r.line_no=bad.line_no
        WHERE bad.id=c.id AND r.reason IN ('Missing exact library version','Missing issued document'));
INSERT INTO import_review
    SELECT 'quote',line_no,'Quote history held for review' FROM candidates c
    WHERE NOT EXISTS (SELECT 1 FROM quotes q WHERE q.line_no=c.line_no)
    ON CONFLICT DO NOTHING;

INSERT INTO customer(source_quote,display_name)
    SELECT DISTINCT ON (id) id,coalesce(body->>'cust','') FROM quotes ORDER BY id,line_no DESC
    ON CONFLICT(source_quote) DO UPDATE SET display_name=excluded.display_name
    WHERE customer.needs_match AND customer.display_name IS DISTINCT FROM excluded.display_name;
CREATE TEMP TABLE expected_quote ON COMMIT DROP AS
    SELECT q.line_no snapshot_no,q.id quote_id,c.customer_id,(q.body->>'saved')::timestamptz saved_at,
           q.status,q.revision,coalesce(q.doc->>'ccy',q.body->>'ccy','ZAR') currency,q.doc document
    FROM quotes q JOIN customer c ON c.source_quote=q.id;
INSERT INTO quote_snapshot SELECT * FROM expected_quote ON CONFLICT DO NOTHING;

CREATE TEMP TABLE lines ON COMMIT DROP AS
    SELECT q.line_no,q.id,q.status,q.revision,p.item,p.ord::integer pos,p.item->>'uid' uid,
           q.doc->'parts'->(p.ord::integer-1) shown,
           CASE WHEN q.status<>'won' THEN 'offered'
                WHEN p.item->>'orderSelected'='false' THEN 'excluded' ELSE 'ordered' END selection
    FROM quotes q CROSS JOIN LATERAL jsonb_array_elements(q.body->'parts') WITH ORDINALITY p(item,ord);
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM quotes WHERE revision IS NOT NULL GROUP BY id,revision
               HAVING count(DISTINCT doc)>1) THEN
        RAISE EXCEPTION 'Issued document changed within one revision';
    END IF;
    IF EXISTS (SELECT 1 FROM quotes WHERE revision IS NOT NULL AND
        (jsonb_array_length(doc->'parts') IS DISTINCT FROM jsonb_array_length(body->'parts')
         OR jsonb_array_length(body->'parts')=0 OR doc->>'ccy' IS DISTINCT FROM body->>'ccy'))
       OR EXISTS (SELECT 1 FROM lines WHERE revision IS NOT NULL AND
        (shown->>'uid' IS DISTINCT FROM uid OR shown->>'dispatch' IS DISTINCT FROM item->>'dispatch'
         OR shown->>'pn' IS DISTINCT FROM item->>'pn' OR shown->>'rev' IS DISTINCT FROM item->>'rev'
         OR jsonb_array_length(shown->'prices') IS DISTINCT FROM jsonb_array_length(item->'qtys')
         OR coalesce(jsonb_array_length(shown->'prices'),0)=0
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(shown->'prices') WITH ORDINALITY b(price,n)
                    WHERE price->'qty' IS DISTINCT FROM item->'qtys'->(n::integer-1)))) THEN
        RAISE EXCEPTION 'Issued lines, dates, currency or price breaks differ from saved quote';
    END IF;
    IF EXISTS (SELECT 1 FROM lines WHERE revision IS NOT NULL GROUP BY id,revision,uid
               HAVING count(DISTINCT item->'lib')>1) THEN
        RAISE EXCEPTION 'Issued library version changed';
    END IF;
END $$;
CREATE TEMP TABLE expected_line ON COMMIT DROP AS
    SELECT line_no snapshot_no,uid,pos AS position,item#>>'{lib,id}' part_id,
           (item#>>'{lib,v}')::integer version,nullif(item->>'dispatch','')::date proposed_dispatch,selection,
           CASE WHEN selection='ordered' THEN (item->>'orderQty')::integer END selected_quantity
    FROM lines;
INSERT INTO quote_line SELECT * FROM expected_line ON CONFLICT DO NOTHING;
CREATE TEMP TABLE expected_price ON COMMIT DROP AS
    SELECT line_no snapshot_no,uid,(b->>'qty')::integer quantity,
           (b->>'unit')::numeric unit_price,(b->>'total')::numeric total
    FROM lines CROSS JOIN LATERAL jsonb_array_elements(shown->'prices') b;
INSERT INTO price_break SELECT * FROM expected_price ON CONFLICT DO NOTHING;

CREATE TEMP TABLE accepted ON COMMIT DROP AS
    SELECT DISTINCT ON (id,revision) *,min(line_no) OVER (PARTITION BY id,revision) first_no
    FROM quotes WHERE status='won' ORDER BY id,revision,line_no DESC;
CREATE TEMP TABLE expected_order ON COMMIT DROP AS
    SELECT a.id quote_id,a.revision,a.first_no acceptance_snapshot,
           coalesce(q.body#>>'{accepted,at}',q.body->>'saved')::timestamptz accepted_at,
           coalesce(q.body#>>'{accepted,by}',q.body->>'by') accepted_by,nullif(a.body->>'po','') po
    FROM accepted a JOIN quotes q ON q.line_no=a.first_no;
INSERT INTO customer_order SELECT * FROM expected_order
    ON CONFLICT (quote_id,revision) DO UPDATE SET po=excluded.po
    WHERE customer_order.po IS NULL AND excluded.po IS NOT NULL;
CREATE TEMP TABLE expected_order_line ON COMMIT DROP AS
    SELECT a.id quote_id,a.revision,l.uid,r.snapshot_no offered_snapshot,(l.item->>'orderQty')::integer quantity
    FROM accepted a JOIN lines l USING(line_no)
    JOIN issued_revision r ON r.quote_id=a.id AND r.revision=a.revision
    WHERE l.selection='ordered';
INSERT INTO order_line(quote_id,revision,uid,offered_snapshot,quantity)
    SELECT * FROM expected_order_line ON CONFLICT DO NOTHING;

INSERT INTO import_review
    SELECT 'quote',line_no,'Earlier PCC needs reconciliation' FROM lines
    WHERE nullif(item->>'pcc','') IS NOT NULL AND item->>'handoff' IS NULL
    UNION ALL
    SELECT 'quote',line_no,'Earlier PCC needs reconciliation' FROM quotes
    WHERE nullif(body->>'pcc','') IS NOT NULL
    ON CONFLICT DO NOTHING;
CREATE TEMP TABLE requests ON COMMIT DROP AS
    SELECT l.*,item->'handoff' h FROM accepted a JOIN lines l USING(line_no)
    WHERE item->>'handoff' IS NOT NULL;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM accepted a WHERE NOT EXISTS
        (SELECT 1 FROM expected_order_line l WHERE l.quote_id=a.id AND l.revision=a.revision))
        OR EXISTS (SELECT 1 FROM lines WHERE status='won' GROUP BY id,revision,uid
                   HAVING count(DISTINCT selection)>1 OR
                          count(DISTINCT item->>'orderQty') FILTER (WHERE selection='ordered')>1) THEN
        RAISE EXCEPTION 'Accepted lines are missing or changed within a revision';
    END IF;
    IF EXISTS (SELECT 1 FROM requests WHERE selection<>'ordered'
        OR h#>>'{job,source,quoteId}' IS DISTINCT FROM id
        OR h#>>'{job,source,partUid}' IS DISTINCT FROM uid
        OR h#>>'{job,source,revision}' IS DISTINCT FROM revision::text
        OR h#>'{job,source,lib}' IS DISTINCT FROM item->'lib'
        OR h#>>'{job,no}' IS DISTINCT FROM h->>'pcc'
        OR h#>>'{job,qty}' IS DISTINCT FROM item->>'orderQty'
        OR (h->>'state'='released' AND item->>'pcc' IS DISTINCT FROM h->>'pcc')) THEN
        RAISE EXCEPTION 'Production link disagrees with the accepted quote line';
    END IF;
END $$;
CREATE TEMP TABLE expected_release ON COMMIT DROP AS
    SELECT h->>'key' request_id,id quote_id,revision,uid,(h#>>'{job,qty}')::integer quantity,
           (h#>>'{job,dueDate}')::date confirmed_dispatch,h->>'state' state,h->>'pcc' pcc,h->'job' job
    FROM requests;
INSERT INTO production_release(request_id,quote_id,revision,uid,quantity,confirmed_dispatch,state,pcc,job)
    SELECT * FROM expected_release
    ON CONFLICT(request_id) DO UPDATE SET state=excluded.state
    WHERE production_release.state='pending' AND excluded.state='released';

-- Compare both directions, including duplicate counts. Ignore only the running
-- allocation counters, checked separately below. A mismatch aborts the import.
DO $$
DECLARE pair record; cols text; differs boolean;
BEGIN
    FOR pair IN SELECT * FROM (VALUES
        ('part_version','expected_part'),('quote_snapshot','expected_quote'),
        ('quote_line','expected_line'),('price_break','expected_price'),
        ('customer_order','expected_order'),('order_line','expected_order_line'),
        ('production_release','expected_release')) AS t(actual,expected)
    LOOP
        SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) INTO cols
        FROM pg_attribute WHERE attrelid=pair.expected::regclass AND attnum>0 AND NOT attisdropped;
        EXECUTE format('SELECT EXISTS ((TABLE %1$I EXCEPT ALL SELECT %2$s FROM %3$I)
                                  UNION ALL (SELECT %2$s FROM %3$I EXCEPT ALL TABLE %1$I))',
                       pair.expected,cols,pair.actual) INTO differs;
        IF differs THEN RAISE EXCEPTION 'Comparison failed for %',pair.actual; END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM order_line l WHERE released_or_pending <>
        (SELECT coalesce(sum(r.quantity),0) FROM production_release r
         WHERE (r.quote_id,r.revision,r.uid)=(l.quote_id,l.revision,l.uid))) THEN
        RAISE EXCEPTION 'Release allocation mismatch';
    END IF;
END $$;
CREATE TEMP TABLE report AS SELECT json_build_object(
    'sourceRows',(SELECT count(*) FROM source_record),
    'partVersions',(SELECT count(*) FROM part_version),
    'currentParts',(SELECT count(*) FROM current_part),
    'currentQuotes',(SELECT count(*) FROM current_quote),
    'issuedRevisions',(SELECT count(*) FROM issued_revision),
    'priceBreaks',(SELECT count(*) FROM price_break),
    'currentOrders',(SELECT count(*) FROM current_order),
    'orderedLines',(SELECT count(*) FROM order_line),
    'releases',(SELECT count(*) FROM production_release),
    'reviewRows',(SELECT count(DISTINCT (stream,line_no)) FROM import_review)
) AS counts;
