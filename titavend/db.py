"""TitaVend database layer (SQLite, standard library only).

Design rules that keep the data safe:
  * Stock is never typed in. Every change is a row in `movements` (a ledger),
    and stock on hand is the sum of that ledger. A bad entry is fixed by a
    reversing entry, never by editing or deleting history.
  * `movements`, `audit_log` and `login_log` reject UPDATE and DELETE at the
    database level (triggers), so even a bug cannot rewrite history.
  * WAL journaling + synchronous=FULL: a power cut cannot corrupt the file.
  * Every write runs inside one transaction: it fully happens or not at all.
"""
import hashlib
import hmac
import os
import secrets
import sqlite3
import threading

SCHEMA_VERSION = 1

SCHEMA = r"""
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);

CREATE TABLE IF NOT EXISTS users (
    username       TEXT PRIMARY KEY COLLATE NOCASE,
    display_name   TEXT NOT NULL,
    role           TEXT NOT NULL,            -- key in roles
    pin_salt       TEXT,
    pin_hash       TEXT,
    must_change_pin INTEGER NOT NULL DEFAULT 0,
    active         INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now','localtime'))
);

CREATE TABLE IF NOT EXISTS tools (
    bin            TEXT PRIMARY KEY,
    location       TEXT,
    drawer         TEXT,
    barcode        TEXT,
    name           TEXT NOT NULL,
    type           TEXT,
    section        TEXT,
    size           TEXT,
    description    TEXT,
    manufacturer   TEXT,
    material       TEXT,      -- ISO groups e.g. "P M K S"
    supplier       TEXT,
    consignment    REAL NOT NULL DEFAULT 0,
    cons_location  TEXT,
    min_stock      REAL NOT NULL DEFAULT 0,
    max_stock      REAL NOT NULL DEFAULT 0,
    list_price     REAL,      -- fallback price when no receipt price exists
    web_link       TEXT,
    link_status    TEXT,      -- NULL/ok, 'fixed' (auto-corrected), 'check' (needs a person)
    link_note      TEXT,
    image          TEXT,      -- file name under data/images
    notes          TEXT,
    active         INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now','localtime')),
    updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_tools_barcode ON tools(barcode);

-- Extra barcodes that point at a tool (supplier changed label, etc.)
CREATE TABLE IF NOT EXISTS barcodes (
    code  TEXT PRIMARY KEY,
    bin   TEXT NOT NULL REFERENCES tools(bin) ON UPDATE CASCADE
);

-- THE LEDGER. qty is signed: + into stock, - out of stock.
CREATE TABLE IF NOT EXISTS movements (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    ts          TEXT NOT NULL,                 -- 'YYYY-MM-DD HH:MM:SS'
    bin         TEXT NOT NULL REFERENCES tools(bin) ON UPDATE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN
                 ('OPENING','IN','OUT','RETURN','STOCKTAKE','ADJUST','REVERSAL')),
    qty         REAL NOT NULL CHECK (qty <> 0),
    unit_price  REAL,
    job_card    TEXT,
    po          TEXT,                          -- customer / works PO (book-out)
    our_po      TEXT,                          -- our purchase order (receipts)
    username    TEXT,
    note        TEXT,
    order_line  INTEGER REFERENCES order_lines(id),
    reverses    INTEGER REFERENCES movements(id),
    source      TEXT NOT NULL DEFAULT 'web',   -- 'web' or 'excel:<sheet>!<row>'
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_mov_bin  ON movements(bin);
CREATE INDEX IF NOT EXISTS ix_mov_ts   ON movements(ts);
CREATE INDEX IF NOT EXISTS ix_mov_job  ON movements(job_card);
CREATE INDEX IF NOT EXISTS ix_mov_po   ON movements(po);
CREATE INDEX IF NOT EXISTS ix_mov_user ON movements(username);
CREATE UNIQUE INDEX IF NOT EXISTS ux_mov_reverses ON movements(reverses) WHERE reverses IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS movements_no_update BEFORE UPDATE ON movements
BEGIN SELECT RAISE(ABORT, 'Ledger rows cannot be changed - post a reversal instead'); END;
CREATE TRIGGER IF NOT EXISTS movements_no_delete BEFORE DELETE ON movements
BEGIN SELECT RAISE(ABORT, 'Ledger rows cannot be deleted - post a reversal instead'); END;

-- Quote request -> quote -> order -> receive workflow (replaces
-- PlaceOrder / PlaceSingleOrder / OrderHistory / ManageQuotes sheets)
CREATE TABLE IF NOT EXISTS order_lines (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    bin              TEXT NOT NULL REFERENCES tools(bin) ON UPDATE CASCADE,
    status           TEXT NOT NULL CHECK (status IN
                      ('REQUESTED','QUOTED','APPROVED','ORDERED','PARTIAL','RECEIVED','CANCELLED')),
    qty_requested    REAL NOT NULL,
    requested_at     TEXT,
    requested_by     TEXT,
    supplier         TEXT,
    quote_price      REAL,
    discount         REAL,       -- fraction, 0.35 = 35%
    quote_date       TEXT,
    qty_to_order     REAL,
    order_no         TEXT,
    ordered_at       TEXT,
    qty_received     REAL NOT NULL DEFAULT 0,
    last_received_at TEXT,
    notes            TEXT,
    source           TEXT NOT NULL DEFAULT 'web',
    updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_ol_status ON order_lines(status);
CREATE INDEX IF NOT EXISTS ix_ol_bin ON order_lines(bin);

-- Every unit price ever recorded (receipts + Excel 'Price Update' rows).
-- Tool unit price = average of these, the same rule Excel used (AVERAGEIF).
CREATE TABLE IF NOT EXISTS price_history (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    ts        TEXT NOT NULL,
    bin       TEXT NOT NULL REFERENCES tools(bin) ON UPDATE CASCADE,
    price     REAL NOT NULL,
    username  TEXT,
    movement  INTEGER REFERENCES movements(id),
    source    TEXT NOT NULL DEFAULT 'web'
);
CREATE INDEX IF NOT EXISTS ix_price_bin ON price_history(bin);
CREATE TRIGGER IF NOT EXISTS price_no_update BEFORE UPDATE ON price_history
BEGIN SELECT RAISE(ABORT, 'Price history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS price_no_delete BEFORE DELETE ON price_history
BEGIN SELECT RAISE(ABORT, 'Price history is append-only'); END;

CREATE TABLE IF NOT EXISTS audit_log (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    ts        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now','localtime')),
    username  TEXT,
    action    TEXT NOT NULL,
    details   TEXT
);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'Audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'Audit log is append-only'); END;

CREATE TABLE IF NOT EXISTS login_log (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    ts        TEXT NOT NULL,
    username  TEXT NOT NULL,
    ip        TEXT,
    source    TEXT NOT NULL DEFAULT 'web'
);
CREATE TRIGGER IF NOT EXISTS login_no_update BEFORE UPDATE ON login_log
BEGIN SELECT RAISE(ABORT, 'Login log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS login_no_delete BEFORE DELETE ON login_log
BEGIN SELECT RAISE(ABORT, 'Login log is append-only'); END;

-- Roles are editable in Admin -> Roles: each has a set of permissions and its
-- own auto-logout time (0 = never, e.g. Stores and Programmers).
CREATE TABLE IF NOT EXISTS roles (
    name           TEXT PRIMARY KEY COLLATE NOCASE,
    label          TEXT NOT NULL,
    perms          TEXT NOT NULL DEFAULT '[]',   -- JSON list of permission keys
    idle_minutes   INTEGER NOT NULL DEFAULT 0,   -- 0 = stay logged in
    built_in       INTEGER NOT NULL DEFAULT 0,
    sort           INTEGER NOT NULL DEFAULT 50
);

-- Shop settings editable in Admin -> Settings (JSON values)
CREATE TABLE IF NOT EXISTS settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
);

-- Monthly tooling budget
CREATE TABLE IF NOT EXISTS budgets (
    month       TEXT PRIMARY KEY,               -- 'YYYY-MM'
    amount      REAL NOT NULL,
    updated_by  TEXT,
    updated_at  TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    username   TEXT NOT NULL REFERENCES users(username),
    created_at TEXT NOT NULL,
    last_seen  TEXT NOT NULL,
    job_card   TEXT,
    po         TEXT
);

-- Every row of every sheet of the original workbook, kept verbatim as JSON
-- so nothing from Excel is ever lost, even columns the app does not use.
CREATE TABLE IF NOT EXISTS excel_archive (
    sheet   TEXT NOT NULL,
    row_no  INTEGER NOT NULL,
    data    TEXT NOT NULL,
    PRIMARY KEY (sheet, row_no)
);

-- Live stock position per tool
CREATE VIEW IF NOT EXISTS v_stock AS
SELECT t.bin,
       COALESCE((SELECT SUM(m.qty) FROM movements m WHERE m.bin = t.bin), 0) AS on_hand,
       COALESCE((SELECT AVG(p.price) FROM price_history p WHERE p.bin = t.bin), t.list_price, 0) AS unit_price,
       COALESCE((SELECT SUM(m.qty) FROM movements m
                  WHERE m.bin = t.bin AND m.kind IN ('IN','RETURN','STOCKTAKE','ADJUST') AND m.qty > 0), 0) AS total_in,
       COALESCE((SELECT -SUM(m.qty) FROM movements m
                  WHERE m.bin = t.bin AND m.kind = 'OUT'), 0) AS total_out
FROM tools t;
"""


PERMISSIONS = [
    ("book_out", "Book out & return tools"),
    ("see_money", "See prices, values, quotes & budget"),
    ("view_reports", "Usage reports & everyone's transactions"),
    ("view_trends", "Trends & order suggestions"),
    ("add_tools", "Add / copy tools, change pictures"),
    ("edit_tools", "Edit tools, min/max and prices"),
    ("request_orders", "Request quotes / orders"),
    ("manage_orders", "Quote, approve, place & receive orders"),
    ("approve_low_budget", "Management: approve orders when the month's budget is low"),
    ("receive_stock", "Receive stock without an order"),
    ("stock_take", "Stock take (count bins)"),
    ("reverse_any", "Undo anybody's transaction"),
    ("monthly_report", "Monthly stock report (auditor)"),
    ("admin", "Users, roles, settings, backups & audit log"),
]
ALL_PERMS = [p for p, _ in PERMISSIONS]

DEFAULT_ROLES = [
    # name, label, perms, idle_minutes, sort
    ("Admin", "Admin", ALL_PERMS, 0, 10),
    ("Stores", "Stores", ["book_out", "see_money", "view_reports", "view_trends", "add_tools", "edit_tools",
                          "request_orders", "manage_orders", "receive_stock", "stock_take", "monthly_report"], 0, 20),
    ("Sup", "Supervisor", ["book_out", "see_money", "view_reports", "view_trends", "add_tools", "request_orders",
                           "monthly_report"], 0, 30),
    ("Programmer", "Programmer", ["book_out", "view_reports", "view_trends", "request_orders"], 0, 40),
    ("Management", "Management", ["see_money", "view_reports", "view_trends", "monthly_report", "approve_low_budget"], 0, 15),
    ("User", "Machinist", ["book_out", "view_reports"], 15, 50),
]


def seed_roles(con):
    import json as _json
    for name, label, perms, idle, sort in DEFAULT_ROLES:
        con.execute("INSERT OR IGNORE INTO roles(name,label,perms,idle_minutes,built_in,sort) VALUES (?,?,?,?,1,?)",
                    (name, label, _json.dumps(perms), idle, sort))
    # the Admin role always has every permission, including ones added in later versions
    con.execute("UPDATE roles SET perms=? WHERE name='Admin'", (_json.dumps(ALL_PERMS),))


def hash_pin(pin, salt=None):
    salt = salt or secrets.token_hex(16)
    h = hashlib.pbkdf2_hmac("sha256", str(pin).encode(), bytes.fromhex(salt), 200_000)
    return salt, h.hex()


def check_pin(pin, salt, expected):
    if not salt or not expected:
        return False
    _, h = hash_pin(pin, salt)
    return hmac.compare_digest(h, expected)


class Database:
    """One connection per thread; writes serialised with a process lock and
    BEGIN IMMEDIATE so two people booking the last tool can't both succeed."""

    def __init__(self, path):
        self.path = path
        self._local = threading.local()
        self.write_lock = threading.RLock()
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        con = self._connect()
        con.executescript(SCHEMA)
        # upgrade older databases in place (adds columns, never removes anything)
        have = {r[1] for r in con.execute("PRAGMA table_info(tools)")}
        for col in ("link_status", "link_note"):
            if col not in have:
                con.execute(f"ALTER TABLE tools ADD COLUMN {col} TEXT")
        have = {r[1] for r in con.execute("PRAGMA table_info(order_lines)")}
        for col in ("approved_at", "approved_by", "ordered_by", "expected_at", "completed_at", "parent_id",
                    "mgmt_status", "mgmt_requested_by", "mgmt_requested_at", "mgmt_by", "mgmt_at", "mgmt_note",
                    "request_group"):
            if col not in have:
                con.execute(f"ALTER TABLE order_lines ADD COLUMN {col} {'INTEGER' if col in ('parent_id', 'request_group') else 'TEXT'}")
        if "approved_at" not in have:   # fill dates for orders imported before tracking existed
            con.execute("UPDATE order_lines SET completed_at = last_received_at WHERE status='RECEIVED' AND completed_at IS NULL")
        have = {r[1] for r in con.execute("PRAGMA table_info(sessions)")}
        if "via_badge" not in have:
            con.execute("ALTER TABLE sessions ADD COLUMN via_badge INTEGER NOT NULL DEFAULT 0")
        # users.role used to be limited to User/Sup/Admin by a CHECK; rebuild without it so custom roles work
        sql = con.execute("SELECT sql FROM sqlite_master WHERE name='users'").fetchone()[0]
        if "CHECK (role IN" in sql:
            con.execute("PRAGMA foreign_keys=OFF")
            con.executescript("""
                BEGIN;
                CREATE TABLE users_new (
                    username TEXT PRIMARY KEY COLLATE NOCASE, display_name TEXT NOT NULL, role TEXT NOT NULL,
                    pin_salt TEXT, pin_hash TEXT, must_change_pin INTEGER NOT NULL DEFAULT 0,
                    active INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%S','now','localtime')));
                INSERT INTO users_new SELECT username, display_name, role, pin_salt, pin_hash, must_change_pin, active, created_at FROM users;
                DROP TABLE users;
                ALTER TABLE users_new RENAME TO users;
                COMMIT;""")
            con.execute("PRAGMA foreign_keys=ON")
        # employee number from the job tracker: links the printed employee badge (EMP:<no>) to this user
        have = {r[1] for r in con.execute("PRAGMA table_info(users)")}
        if "emp_no" not in have:
            con.execute("ALTER TABLE users ADD COLUMN emp_no TEXT")
        seed_roles(con)
        con.execute("INSERT OR IGNORE INTO meta(key,value) VALUES('schema_version',?)", (str(SCHEMA_VERSION),))
        con.commit()

    def _connect(self):
        con = sqlite3.connect(self.path, timeout=30, isolation_level=None, check_same_thread=False)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("PRAGMA synchronous=FULL")
        con.execute("PRAGMA foreign_keys=ON")
        con.execute("PRAGMA busy_timeout=30000")
        return con

    @property
    def con(self):
        c = getattr(self._local, "con", None)
        if c is None:
            c = self._connect()
            self._local.con = c
        return c

    def q(self, sql, args=()):
        return [dict(r) for r in self.con.execute(sql, args).fetchall()]

    def one(self, sql, args=()):
        r = self.con.execute(sql, args).fetchone()
        return dict(r) if r else None

    def tx(self):
        return _Tx(self)

    def backup_to(self, dest):
        """Consistent online copy (safe while people are using the system)."""
        tmp = dest + ".part"
        out = sqlite3.connect(tmp)
        with self.write_lock:
            self.con.backup(out)
        out.close()
        os.replace(tmp, dest)

    def integrity_ok(self):
        return self.con.execute("PRAGMA integrity_check").fetchone()[0] == "ok"


class _Tx:
    def __init__(self, db):
        self.db = db

    def __enter__(self):
        self.db.write_lock.acquire()
        self.c = self.db.con
        self.c.execute("BEGIN IMMEDIATE")
        return self.c

    def __exit__(self, et, ev, tb):
        try:
            if et is None:
                self.c.execute("COMMIT")
            else:
                self.c.execute("ROLLBACK")
        finally:
            self.db.write_lock.release()
        return False
