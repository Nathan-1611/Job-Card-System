-- Isolated commercial database. Apply once, independently of the Stock migrations.
CREATE SCHEMA commercial;
SET LOCAL search_path = commercial, pg_catalog;

-- One installation per database. Keep the original text, including legacy shapes.
CREATE TABLE source_record (
    stream text NOT NULL CHECK (stream IN ('part','quote')),
    line_no bigint NOT NULL CHECK (line_no > 0),
    original text NOT NULL,
    PRIMARY KEY (stream,line_no)
);

CREATE TABLE import_review (
    stream text NOT NULL,
    line_no bigint NOT NULL,
    reason text NOT NULL,
    PRIMARY KEY (stream,line_no,reason),
    FOREIGN KEY (stream,line_no) REFERENCES source_record
);

CREATE TABLE part_version (
    part_id text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    line_uid text NOT NULL,
    part_number text NOT NULL,
    drawing_revision text NOT NULL,
    snapshot jsonb NOT NULL,
    PRIMARY KEY (part_id,version),
    UNIQUE (part_id,version,line_uid)
);
CREATE VIEW current_part AS
    SELECT DISTINCT ON (part_id) * FROM part_version ORDER BY part_id,version DESC;

-- A name alone cannot identify a customer. Keep provisional accounts separate
-- until a person has matched them. Issued names stay on each snapshot.
CREATE TABLE customer (
    customer_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    source_quote text UNIQUE NOT NULL,
    display_name text NOT NULL,
    needs_match boolean NOT NULL DEFAULT true
);

CREATE TABLE quote_snapshot (
    snapshot_no bigint PRIMARY KEY,
    quote_id text NOT NULL,
    customer_id uuid NOT NULL REFERENCES customer,
    saved_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('draft','sent','won','lost')),
    revision integer CHECK (revision > 0),
    currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    document jsonb,
    CHECK (status NOT IN ('sent','won') OR (revision IS NOT NULL AND document IS NOT NULL))
);
CREATE INDEX quote_history ON quote_snapshot (quote_id,snapshot_no DESC);
CREATE VIEW current_quote AS
    SELECT DISTINCT ON (quote_id) * FROM quote_snapshot ORDER BY quote_id,snapshot_no DESC;
CREATE VIEW issued_revision AS
    SELECT DISTINCT ON (quote_id,revision) * FROM quote_snapshot
    WHERE revision IS NOT NULL ORDER BY quote_id,revision,snapshot_no;

CREATE TABLE quote_line (
    snapshot_no bigint REFERENCES quote_snapshot,
    uid text,
    position integer NOT NULL CHECK (position > 0),
    part_id text NOT NULL,
    version integer NOT NULL,
    proposed_dispatch date,
    selection text NOT NULL CHECK (selection IN ('offered','ordered','excluded')),
    selected_quantity integer,
    CHECK ((selection='ordered') = (selected_quantity IS NOT NULL)),
    CHECK (selected_quantity IS NULL OR selected_quantity > 0),
    PRIMARY KEY (snapshot_no,uid),
    UNIQUE (snapshot_no,position),
    FOREIGN KEY (part_id,version,uid) REFERENCES part_version(part_id,version,line_uid)
);
CREATE TABLE price_break (
    snapshot_no bigint,
    uid text,
    quantity integer CHECK (quantity > 0),
    unit_price numeric NOT NULL CHECK (unit_price >= 0),
    total numeric NOT NULL CHECK (total >= 0),
    PRIMARY KEY (snapshot_no,uid,quantity),
    FOREIGN KEY (snapshot_no,uid) REFERENCES quote_line
);

CREATE TABLE customer_order (
    quote_id text,
    revision integer,
    acceptance_snapshot bigint UNIQUE NOT NULL REFERENCES quote_snapshot,
    accepted_at timestamptz NOT NULL,
    accepted_by text,
    po text,
    PRIMARY KEY (quote_id,revision)
);
CREATE TABLE order_line (
    quote_id text,
    revision integer,
    uid text,
    offered_snapshot bigint NOT NULL,
    quantity integer NOT NULL,
    PRIMARY KEY (quote_id,revision,uid),
    FOREIGN KEY (quote_id,revision) REFERENCES customer_order,
    FOREIGN KEY (offered_snapshot,uid,quantity) REFERENCES price_break
);

-- The accepted snapshot records the customer's choice. The issued snapshot
-- supplies its price. Both must belong to this quote and revision.
CREATE FUNCTION check_order_line() RETURNS trigger LANGUAGE plpgsql
SET search_path = commercial, pg_catalog AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM customer_order o
        JOIN quote_snapshot a ON a.snapshot_no=o.acceptance_snapshot AND a.status='won'
            AND (a.quote_id,a.revision)=(o.quote_id,o.revision)
        JOIN quote_line chosen ON chosen.snapshot_no=a.snapshot_no AND chosen.uid=NEW.uid
        JOIN issued_revision issued ON (issued.quote_id,issued.revision)=(o.quote_id,o.revision)
        JOIN quote_line offered ON offered.snapshot_no=issued.snapshot_no AND offered.uid=chosen.uid
            AND (offered.part_id,offered.version)=(chosen.part_id,chosen.version)
        WHERE (o.quote_id,o.revision)=(NEW.quote_id,NEW.revision)
          AND chosen.selected_quantity=NEW.quantity AND issued.snapshot_no=NEW.offered_snapshot
    ) THEN
        RAISE EXCEPTION 'Order line must match the issued revision and accepted quantity';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER validate_order_line BEFORE INSERT OR UPDATE OF quote_id,revision,uid,offered_snapshot,quantity
    ON order_line FOR EACH ROW EXECUTE FUNCTION check_order_line();
-- A reopened or superseded order remains available for audit.
CREATE VIEW current_order AS
    SELECT o.* FROM customer_order o JOIN current_quote q USING (quote_id,revision)
    WHERE q.status = 'won';

CREATE TABLE production_release (
    request_id text PRIMARY KEY,
    quote_id text NOT NULL,
    revision integer NOT NULL,
    uid text NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    confirmed_dispatch date NOT NULL,
    state text NOT NULL CHECK (state IN ('pending','released')),
    pcc text UNIQUE,
    job jsonb NOT NULL,
    FOREIGN KEY (quote_id,revision,uid) REFERENCES order_line,
    CHECK (state <> 'released' OR nullif(pcc,'') IS NOT NULL)
);
CREATE INDEX release_by_line ON production_release (quote_id,revision,uid);

CREATE TABLE delivery (
    delivery_id text,
    request_id text REFERENCES production_release,
    quantity integer NOT NULL CHECK (quantity > 0),
    delivered_on date NOT NULL,
    PRIMARY KEY (delivery_id,request_id)
);
CREATE INDEX delivery_by_release ON delivery (request_id);

-- Allocate against a single parent. Updating the parent serialises concurrent
-- inserts and makes higher isolation levels retry on overlapping allocations.
ALTER TABLE order_line ADD COLUMN released_or_pending integer NOT NULL DEFAULT 0
    CHECK (released_or_pending BETWEEN 0 AND quantity);
ALTER TABLE production_release ADD COLUMN delivered integer NOT NULL DEFAULT 0
    CHECK (delivered BETWEEN 0 AND quantity);

CREATE FUNCTION allocate_quantity() RETURNS trigger LANGUAGE plpgsql
SET search_path = commercial, pg_catalog AS $$
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'Allocation identity and quantity are immutable';
    END IF;
    IF TG_TABLE_NAME = 'production_release' THEN
        UPDATE order_line SET released_or_pending = released_or_pending + NEW.quantity
        WHERE (quote_id,revision,uid) = (NEW.quote_id,NEW.revision,NEW.uid)
          AND released_or_pending + NEW.quantity <= quantity;
        IF NOT FOUND THEN RAISE EXCEPTION 'Release exceeds accepted quantity or lacks an order line'; END IF;
    ELSE
        UPDATE production_release SET delivered = delivered + NEW.quantity
        WHERE request_id = NEW.request_id AND state = 'released' AND delivered + NEW.quantity <= quantity;
        IF NOT FOUND THEN RAISE EXCEPTION 'Delivery exceeds released quantity or lacks a released job'; END IF;
    END IF;
    RETURN NEW;
END $$;
-- AFTER INSERT skips duplicates ignored by ON CONFLICT.
CREATE TRIGGER allocate_release AFTER INSERT OR DELETE OR UPDATE OF request_id,quote_id,revision,uid,quantity
    ON production_release FOR EACH ROW EXECUTE FUNCTION allocate_quantity();
CREATE TRIGGER allocate_delivery AFTER INSERT OR DELETE OR UPDATE
    ON delivery FOR EACH ROW EXECUTE FUNCTION allocate_quantity();

-- Count the ordered quantity once even when it spans many PCCs and deliveries.
CREATE VIEW order_progress AS
    SELECT l.quote_id,l.revision,o.po,l.uid,p.part_id,p.version,
           l.quantity AS ordered,
           l.quantity-l.released_or_pending AS awaiting_release,
           coalesce(sum(r.quantity) FILTER (WHERE r.state='pending'),0) AS pending,
           coalesce(sum(r.quantity) FILTER (WHERE r.state='released'),0) AS released,
           coalesce(sum(r.delivered),0) AS delivered,
           l.quantity-coalesce(sum(r.delivered),0) AS outstanding
    FROM current_order o JOIN order_line l USING (quote_id,revision)
    JOIN quote_line p ON (p.snapshot_no,p.uid)=(l.offered_snapshot,l.uid)
    LEFT JOIN production_release r ON (r.quote_id,r.revision,r.uid)=(l.quote_id,l.revision,l.uid)
    GROUP BY l.quote_id,l.revision,l.uid,o.po,p.part_id,p.version;
