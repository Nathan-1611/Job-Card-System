"""TitaVend server - tool vending / stock control for the shop floor.

Run:  python server.py            (then open http://<this-pc>:8080 on any PC/tablet)
Only the Python standard library is used: no installs, no internet needed.
Settings live in config.json next to this file.
"""
import base64
import csv
import io
import json
import mimetypes
import os
import re
import secrets
import shutil
import sys
import threading
import time
import traceback
from datetime import datetime, timedelta
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from db import ALL_PERMS, PERMISSIONS, Database, check_pin, hash_pin  # noqa: E402

DEFAULT_CONFIG = {
    "shop_name": "TiTaVEND",
    "host": "0.0.0.0",
    "port": 8080,
    "database": "data/titavend.db",
    "images_dir": "data/images",
    "backup_dir": "data/backups",
    "backup_every_hours": 4,
    "backup_keep_recent": 42,
    "backup_keep_daily": 60,
    "require_job_card": True,
    "require_po": True,
    "undo_window_minutes": 15,
    "currency": "R",
    "session_hours": 12,
}
# Settings people may change in Admin -> Settings (stored in the database).
# config.json only holds machine things: port, folders, backup timing.
EDITABLE_SETTINGS = {
    "shop_name": ("TiTaVEND", "text", "Name shown at the top"),
    "require_job_card": (True, "bool", "Job card is compulsory when booking out"),
    "require_po": (True, "bool", "PO is compulsory when booking out"),
    "undo_window_minutes": (15, "int", "Minutes a person can undo their own entry"),
    "currency": ("R", "text", "Currency symbol"),
    "default_lead_days": (14, "int", "Supplier lead time (days) when there is no history"),
    "cover_weeks": (4, "int", "Weeks of usage to keep in stock after an order arrives"),
    "trend_days": (90, "int", "Days of history used for usage rates and trends"),
    "monthly_budget": (180000, "money", "Monthly tooling budget (each month can be changed on the Budget page)"),
    "budget_mgmt_threshold": (50000, "money", "Management must approve orders once less than this is left in the month"),
    "sign_needs_pin": (True, "bool", "Ask for the person's PIN again when they sign off (approve) a quote"),
    "job_reset_minutes": (10, "int", "Stores PC: the scanned job card clears after this many minutes without a scan (0 = never)"),
}
# An employee badge (QR printed by the job tracker) only lets a person book out and look things up. Anything else needs their PIN.
BADGE_PERMS = {"book_out"}
MOVE_KINDS = ("OPENING", "IN", "OUT", "RETURN", "STOCKTAKE", "ADJUST", "REVERSAL")
OPEN_ORDER = ("REQUESTED", "QUOTED", "APPROVED", "ORDERED", "PARTIAL")
TOOL_FIELDS = ["location", "drawer", "barcode", "name", "type", "section", "size", "description",
               "manufacturer", "material", "supplier", "consignment", "cons_location", "min_stock",
               "max_stock", "list_price", "web_link", "notes", "active"]
# Money fields: removed on the SERVER for anyone without the see_money permission, so a
# machinist's browser never even receives prices or values.
FINANCE_KEYS = {"unit_price", "list_price", "value", "value_out", "total", "quote_price", "discount", "net_price",
                "line_total", "issued_value", "closing_value", "prices", "out_today_value", "out_week_value",
                "out_month_value", "price", "new_price", "budget_amount", "committed_value", "received_value",
                "issued_value_month", "remaining_value", "value_used", "value_total", "stock_value", "dead_value",
                "budget", "pending_mgmt_value", "threshold_value", "line_value", "price_last", "price_avg", "price_min", "price_max", "price_quote"}


def sees_money(user):
    return bool(user) and "see_money" in user["perms"]


def has(user, perm):
    return bool(user) and perm in user["perms"]


_SETTINGS = {}


def load_settings():
    _SETTINGS.clear()
    for k, (default, _, _) in EDITABLE_SETTINGS.items():
        _SETTINGS[k] = CFG.get(k, default)
    for r in DB.q("SELECT key, value FROM settings"):
        if r["key"] in EDITABLE_SETTINGS:
            _SETTINGS[r["key"]] = json.loads(r["value"])


def setting(k):
    return _SETTINGS[k]


def redact(obj):
    if isinstance(obj, list):
        return [redact(x) for x in obj]
    if isinstance(obj, dict):
        return {k: redact(v) for k, v in obj.items() if k not in FINANCE_KEYS}
    return obj
NUM_TOOL_FIELDS = {"consignment", "min_stock", "max_stock", "list_price", "active"}


def load_config():
    path = os.path.join(HERE, "config.json")
    cfg = dict(DEFAULT_CONFIG)
    if os.path.exists(path):
        with open(path, encoding="utf-8") as fh:
            cfg.update(json.load(fh))
    else:
        with open(path, "w", encoding="utf-8") as fh:
            json.dump(DEFAULT_CONFIG, fh, indent=2)
    for k in ("database", "images_dir", "backup_dir"):
        if not os.path.isabs(cfg[k]):
            cfg[k] = os.path.join(HERE, cfg[k])
    return cfg


CFG = load_config()
DB = Database(CFG["database"])
load_settings()
os.makedirs(CFG["images_dir"], exist_ok=True)
os.makedirs(CFG["backup_dir"], exist_ok=True)
FAILED_LOGINS = {}  # username -> [count, until_ts]


class ApiError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status, self.msg = status, msg


def now():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def num(v, name, allow_none=False, positive=False):
    if v is None or v == "":
        if allow_none:
            return None
        raise ApiError(400, f"{name} is required")
    try:
        f = float(v)
    except (TypeError, ValueError):
        raise ApiError(400, f"{name} must be a number")
    if f != f or abs(f) > 1e9:
        raise ApiError(400, f"{name} is not valid")
    if positive and f <= 0:
        raise ApiError(400, f"{name} must be more than 0")
    return f


def clean(v, maxlen=200):
    if v is None:
        return None
    s = str(v).strip()
    return s[:maxlen] or None


def audit(c, user, action, details):
    c.execute("INSERT INTO audit_log(username,action,details) VALUES (?,?,?)",
              (user, action, json.dumps(details, ensure_ascii=False, default=str)))


# --------------------------------------------------------------------------
# Stock helpers
# --------------------------------------------------------------------------
STOCK_SELECT = """
SELECT t.*, s.on_hand, s.unit_price, s.total_in, s.total_out,
       CASE WHEN s.on_hand < t.min_stock THEN MAX(t.max_stock - s.on_hand, 0) ELSE 0 END AS to_order,
       (SELECT COALESCE(SUM(COALESCE(o.qty_to_order,o.qty_requested) - o.qty_received),0)
          FROM order_lines o WHERE o.bin=t.bin AND o.status IN ('REQUESTED','QUOTED','APPROVED','ORDERED','PARTIAL')) AS on_order
FROM tools t JOIN v_stock s ON s.bin = t.bin
"""


def tool_row(bin_):
    return DB.one(STOCK_SELECT + " WHERE t.bin = ?", (bin_,))


def on_hand(c, bin_):
    return c.execute("SELECT COALESCE(SUM(qty),0) FROM movements WHERE bin=?", (bin_,)).fetchone()[0]


def unit_price(c, bin_):
    r = c.execute("SELECT unit_price FROM v_stock WHERE bin=?", (bin_,)).fetchone()
    return r[0] if r else None


def find_tool(code):
    code = (code or "").strip()
    if not code:
        return None
    r = DB.one("SELECT bin FROM tools WHERE bin = ?", (code,))
    if not r:
        r = DB.one("SELECT bin FROM tools WHERE TRIM(barcode) = ? AND active=1", (code,))
    if not r:
        r = DB.one("SELECT bin FROM barcodes WHERE code = ?", (code,))
    if not r:
        stripped = code.lstrip("0")
        if stripped:
            r = DB.one("SELECT bin FROM tools WHERE LTRIM(TRIM(barcode),'0') = ? ORDER BY active DESC", (stripped,))
    if not r:
        r = DB.one("SELECT bin FROM tools WHERE UPPER(TRIM(name)) = UPPER(?) ORDER BY active DESC", (code,))
    return r["bin"] if r else None


# --------------------------------------------------------------------------
# Backups
# --------------------------------------------------------------------------
def make_backup(reason="auto"):
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    name = f"titavend-{stamp}-{reason}.db"
    dest = os.path.join(CFG["backup_dir"], name)
    DB.backup_to(dest)
    prune_backups()
    return name


def prune_backups():
    files = sorted(f for f in os.listdir(CFG["backup_dir"]) if f.startswith("titavend-") and f.endswith(".db"))
    keep = set(files[-CFG["backup_keep_recent"]:])
    by_day = {}
    for f in files:
        by_day[f[9:17]] = f  # last backup of each day
    keep.update(sorted(by_day.values())[-CFG["backup_keep_daily"]:])
    keep.update(f for f in files if "-manual" in f or "-preimport" in f)
    for f in files:
        if f not in keep:
            try:
                os.remove(os.path.join(CFG["backup_dir"], f))
            except OSError:
                pass


def backup_loop():
    while True:
        try:
            make_backup("auto")
        except Exception:
            traceback.print_exc()
        time.sleep(max(0.25, float(CFG["backup_every_hours"])) * 3600)


# --------------------------------------------------------------------------
# Request handler
# --------------------------------------------------------------------------
ROUTES = []


def route(method, pattern, min_role=None):
    rx = re.compile("^" + pattern + "$")

    def deco(fn):
        ROUTES.append((method, rx, min_role, fn))
        return fn
    return deco


class Handler(BaseHTTPRequestHandler):
    server_version = "TitaVend/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # quieter console
        if os.environ.get("TITAVEND_VERBOSE"):
            super().log_message(fmt, *args)

    # ---- plumbing ----
    def _send(self, status, body, ctype="application/json; charset=utf-8", headers=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False, default=str).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        if ctype.startswith("text/html") or ctype.startswith("application/json"):
            self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _read_raw(self):
        # always drain the request body first, so a refused request can't leave
        # bytes behind that would corrupt the next request on a kept-alive connection
        n = int(self.headers.get("Content-Length") or 0)
        if n > 15 * 1024 * 1024:
            self.close_connection = True
            self._raw = b""
            raise ApiError(413, "Upload too large")
        self._raw = self.rfile.read(n) if n else b""

    def _json_body(self):
        if not self._raw:
            return {}
        try:
            return json.loads(self._raw.decode("utf-8"))
        except ValueError:
            raise ApiError(400, "Bad JSON")

    def _session(self):
        cookie = self.headers.get("Cookie") or ""
        m = re.search(r"tv_session=([A-Za-z0-9_\-]+)", cookie)
        if not m:
            return None
        s = DB.one("""SELECT s.*, u.display_name, u.role, u.active, u.must_change_pin,
                             r.label AS role_label, r.perms AS perms_json, r.idle_minutes
                      FROM sessions s JOIN users u ON u.username = s.username
                      LEFT JOIN roles r ON r.name = u.role WHERE s.token = ?""", (m.group(1),))
        if not s or not s["active"]:
            return None
        s["perms"] = set(json.loads(s["perms_json"] or "[]"))
        if s.get("via_badge"):
            s["perms"] &= BADGE_PERMS
        s["idle_minutes"] = s["idle_minutes"] or 0
        last = datetime.strptime(s["last_seen"], "%Y-%m-%d %H:%M:%S")
        # roles that never time out (Stores, Programmers) keep their session for 30 days of the PC being off;
        # an open page sends a heartbeat so it never expires while in use
        limit = timedelta(days=30) if not s["idle_minutes"] else timedelta(hours=CFG["session_hours"])
        if datetime.now() - last > limit:
            return None
        if (datetime.now() - last).total_seconds() > 60:
            with DB.tx() as c:
                c.execute("UPDATE sessions SET last_seen=? WHERE token=?", (now(), s["token"]))
        return s

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_PUT(self):
        self._dispatch("PUT")

    def _dispatch(self, method):
        url = urlparse(self.path)
        path = unquote(url.path)
        self.query = {k: v[-1] for k, v in parse_qs(url.query).items()}
        self._raw = b""
        try:
            if method != "GET":
                self._read_raw()
            if method == "GET" and not path.startswith("/api/"):
                return self._static(path)
            if method != "GET":
                # CSRF guard: browsers can't send this header cross-site without CORS
                if self.headers.get("X-TitaVend") != "1":
                    raise ApiError(403, "Missing request header")
            for m, rx, min_role, fn in ROUTES:
                if m != method:
                    continue
                mt = rx.match(path)
                if not mt:
                    continue
                self.user = self._session()
                if min_role:
                    if not self.user:
                        raise ApiError(401, "Please log in")
                    if min_role != "login" and min_role not in self.user["perms"]:
                        label = dict(PERMISSIONS).get(min_role, min_role)
                        raise ApiError(403, f"Your role doesn't allow this ({label}). Ask an admin.")
                self.body = self._json_body() if method != "GET" else {}
                res = fn(self, *mt.groups())
                if res is None:
                    return
                if not sees_money(self.user):
                    res = redact(res) if not (isinstance(res, tuple) and len(res) == 3) else res
                if isinstance(res, tuple) and len(res) == 3 and isinstance(res[1], (bytes, str)):
                    return self._send(res[0], res[1], res[2])
                return self._send(200, res)
            raise ApiError(404, "Not found")
        except ApiError as e:
            self._send(e.status, {"error": e.msg})
        except Exception as e:  # never leak a half-written response
            traceback.print_exc()
            msg = str(e)
            if "Ledger rows" in msg or "append-only" in msg:
                return self._send(409, {"error": msg})
            self._send(500, {"error": "Server error: " + msg})

    def _static(self, path):
        if path in ("/", "/index.html"):
            path = "/index.html"
        if path.startswith("/images/"):
            base, rel = CFG["images_dir"], path[len("/images/"):]
        else:
            base, rel = os.path.join(HERE, "static"), path.lstrip("/")
        full = os.path.realpath(os.path.join(base, rel))
        if not full.startswith(os.path.realpath(base) + os.sep) or not os.path.isfile(full):
            if not path.startswith("/images/") and "." not in os.path.basename(path):
                full = os.path.join(HERE, "static", "index.html")  # SPA fallback
            else:
                raise ApiError(404, "Not found")
        # fixed types: Windows registry sometimes maps .js to text/plain, which browsers then refuse
        ext = os.path.splitext(full)[1].lower()
        ctype = {".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".png": "image/png",
                 ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
                 ".svg": "image/svg+xml", ".emf": "image/emf"}.get(ext) or mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript",):
            ctype += "; charset=utf-8"
        with open(full, "rb") as fh:
            data = fh.read()
        cache = {"Cache-Control": "public, max-age=86400"} if path.startswith("/images/") else {"Cache-Control": "no-cache"}
        self._send(200, data, ctype, cache)

    def csv_response(self, rows, filename, columns=None):
        if not sees_money(self.user):
            rows = redact(rows)
            if columns:
                columns = [c for c in columns if c not in FINANCE_KEYS]
        buf = io.StringIO()
        if rows:
            columns = columns or list(rows[0].keys())
        w = csv.writer(buf)
        if columns:
            w.writerow(columns)
            for r in rows:
                w.writerow(["" if r.get(c) is None else r.get(c) for c in columns])
        data = "﻿" + buf.getvalue()  # BOM so Excel opens it with the right characters
        self._send(200, data, "text/csv; charset=utf-8",
                   {"Content-Disposition": f'attachment; filename="{filename}"'})


# --------------------------------------------------------------------------
# Auth
# --------------------------------------------------------------------------
@route("GET", "/api/config")
def api_config(h):
    keys = ("shop_name", "require_job_card", "require_po", "undo_window_minutes", "currency", "trend_days", "cover_weeks",
            "sign_needs_pin", "job_reset_minutes")
    return {k: setting(k) for k in keys}


@route("GET", "/api/users/public")
def api_users_public(h):
    return DB.q("SELECT username, display_name FROM users WHERE active=1 ORDER BY display_name, username")


@route("POST", "/api/login")
def api_login(h):
    u = clean(h.body.get("username"), 60)
    pin = str(h.body.get("pin") or "")
    if not u or not pin:
        raise ApiError(400, "Choose your name and enter your PIN")
    fl = FAILED_LOGINS.get(u.lower())
    if fl and fl[1] > time.time():
        raise ApiError(429, f"Too many wrong PINs. Try again in {int(fl[1]-time.time())+1} seconds")
    row = DB.one("SELECT * FROM users WHERE username = ? AND active = 1", (u,))
    if not row or not check_pin(pin, row["pin_salt"], row["pin_hash"]):
        cnt = (fl[0] if fl else 0) + 1
        FAILED_LOGINS[u.lower()] = [cnt, time.time() + (60 if cnt >= 5 else 0)]
        raise ApiError(401, "Wrong name or PIN")
    FAILED_LOGINS.pop(u.lower(), None)
    _start_session(h, row, via_badge=False, job=None)


def _start_session(h, row, via_badge, job):
    token = secrets.token_urlsafe(32)
    with DB.tx() as c:
        c.execute("DELETE FROM sessions WHERE last_seen < ?",
                  ((datetime.now() - timedelta(days=31)).strftime("%Y-%m-%d %H:%M:%S"),))
        c.execute("INSERT INTO sessions(token,username,created_at,last_seen,via_badge,job_card,po) VALUES (?,?,?,?,?,?,?)",
                  (token, row["username"], now(), now(), 1 if via_badge else 0,
                   clean((job or {}).get("job_card"), 40), clean((job or {}).get("po"), 60)))
        c.execute("INSERT INTO login_log(ts,username,ip,source) VALUES (?,?,?,?)",
                  (now(), row["username"], h.client_address[0], "badge" if via_badge else "web"))
    h._send(200, {"ok": True, "username": row["username"], "display_name": row["display_name"], "role": row["role"],
                  "must_change_pin": bool(row["must_change_pin"]) and not via_badge},
            headers={"Set-Cookie": f"tv_session={token}; HttpOnly; SameSite=Strict; Path=/"})


def parse_emp(s):
    """Employee badge QR printed by the job tracker (Badges page): 'EMP:<employee no>'. Like the PCC code,
    any 1-3 non-letter characters are accepted after the label (scanners on another keyboard layout)."""
    m = re.search(r"EMP[^A-Za-z0-9]{0,3}([A-Za-z0-9._-]+)", s or "", re.I)
    return m.group(1) if m else None


def parse_job(s):
    """Job card QR from the job tracker's routing cover: 'PCC:<pcc>;PO:<po>' (see jobtracker/README-qrcode.md)."""
    m = re.search(r"PCC[^A-Za-z0-9]{0,3}([A-Za-z0-9._-]+)", s or "", re.I)
    if not m:
        return None
    p = re.search(r"[^A-Za-z0-9]PO[^A-Za-z0-9]{1,3}(.*)$", s[m.end():], re.I)
    return {"job_card": m.group(1), "po": p.group(1).strip() if p else ""}


@route("POST", "/api/login/badge")
def api_login_badge(h):
    ip = "ip:" + h.client_address[0]
    fl = FAILED_LOGINS.get(ip)
    if fl and fl[1] > time.time():
        raise ApiError(429, f"Too many unknown badges. Try again in {int(fl[1]-time.time())+1} seconds")
    emp = parse_emp(h.body.get("code"))
    if not emp:
        raise ApiError(400, "That isn't an employee badge")
    row = DB.one("SELECT * FROM users WHERE emp_no = ? COLLATE NOCASE AND active = 1", (emp,))
    if not row:
        cnt = (fl[0] if fl else 0) + 1
        FAILED_LOGINS[ip] = [cnt, time.time() + (30 if cnt >= 5 else 0)]
        raise ApiError(401, f"Badge {emp} isn't linked to anyone in TiTaVEND yet. An admin adds the employee number under Admin › Users.")
    FAILED_LOGINS.pop(ip, None)
    _start_session(h, row, via_badge=True, job=h.body.get("job"))


@route("GET", "/api/parse-job")
def api_parse_job(h):
    return {"job": parse_job(h.query.get("s")), "emp": parse_emp(h.query.get("s"))}


def _check_sign_pin(h, action):
    """Signing off a quote is a signature: ask for the PIN again (if the setting is on)."""
    if action not in ("approve", "mgmt_approve") or not setting("sign_needs_pin"):
        return
    u = h.user["username"]
    fl = FAILED_LOGINS.get(u.lower())
    if fl and fl[1] > time.time():
        raise ApiError(429, f"Too many wrong PINs. Try again in {int(fl[1]-time.time())+1} seconds")
    row = DB.one("SELECT pin_salt, pin_hash FROM users WHERE username=?", (u,))
    if not check_pin(str(h.body.get("pin") or ""), row["pin_salt"], row["pin_hash"]):
        cnt = (fl[0] if fl else 0) + 1
        FAILED_LOGINS[u.lower()] = [cnt, time.time() + (60 if cnt >= 5 else 0)]
        raise ApiError(403, "PIN needed to sign: enter your own PIN" if not h.body.get("pin") else "Wrong PIN – the quote was not signed")
    FAILED_LOGINS.pop(u.lower(), None)


@route("POST", "/api/logout")
def api_logout(h):
    if h.user:
        with DB.tx() as c:
            c.execute("DELETE FROM sessions WHERE token=?", (h.user["token"],))
    h._send(200, {"ok": True}, headers={"Set-Cookie": "tv_session=; Max-Age=0; Path=/"})


@route("GET", "/api/me")
def api_me(h):
    if not h.user:
        return {"user": None}
    u = h.user
    return {"user": {"username": u["username"], "display_name": u["display_name"], "role": u["role"],
                     "role_label": u["role_label"] or u["role"], "perms": sorted(u["perms"]),
                     "idle_minutes": u["idle_minutes"], "job_card": u["job_card"], "po": u["po"],
                     "must_change_pin": bool(u["must_change_pin"]) and not u.get("via_badge"), "finance": sees_money(u),
                     "via_badge": bool(u.get("via_badge"))}}


@route("POST", "/api/me/context", "login")
def api_me_context(h):
    with DB.tx() as c:
        c.execute("UPDATE sessions SET job_card=?, po=? WHERE token=?",
                  (clean(h.body.get("job_card"), 40), clean(h.body.get("po"), 60), h.user["token"]))
    return {"ok": True}


@route("POST", "/api/me/pin", "login")
def api_me_pin(h):
    old, new = str(h.body.get("old_pin") or ""), str(h.body.get("new_pin") or "")
    row = DB.one("SELECT * FROM users WHERE username=?", (h.user["username"],))
    if row["pin_hash"] and not check_pin(old, row["pin_salt"], row["pin_hash"]):
        raise ApiError(400, "Your current PIN is wrong")
    if not re.fullmatch(r"\d{4,8}", new):
        raise ApiError(400, "PIN must be 4 to 8 digits")
    salt, hsh = hash_pin(new)
    with DB.tx() as c:
        c.execute("UPDATE users SET pin_salt=?, pin_hash=?, must_change_pin=0 WHERE username=?",
                  (salt, hsh, row["username"]))
        audit(c, row["username"], "CHANGE_PIN", {})
    return {"ok": True}


# --------------------------------------------------------------------------
# Tools / catalogue
# --------------------------------------------------------------------------
@route("GET", "/api/tools", "login")
def api_tools(h):
    q = h.query
    where, args = ["1=1"], []
    if q.get("active", "1") == "1":
        where.append("t.active = 1")
    if q.get("q"):
        for word in q["q"].split():
            like = f"%{word}%"
            where.append("""(t.bin LIKE ? OR t.name LIKE ? OR t.barcode LIKE ? OR t.description LIKE ? OR t.type LIKE ?
                             OR t.section LIKE ? OR t.size LIKE ? OR t.manufacturer LIKE ? OR t.location LIKE ?)""")
            args += [like] * 9
    for f in ("type", "manufacturer", "supplier", "drawer"):
        if q.get(f):
            where.append(f"t.{f} = ?")
            args.append(q[f])
    if q.get("material"):
        where.append("(' ' || REPLACE(UPPER(COALESCE(t.material,'')),' ','  ') || ' ') LIKE ?")
        args.append(f"% {q['material'].upper()} %")
    sql = f"SELECT * FROM ({STOCK_SELECT} WHERE {' AND '.join(where)}) x"
    if q.get("filter") == "low":
        sql += " WHERE x.to_order > 0"
    elif q.get("filter") == "out":
        sql += " WHERE x.on_hand <= 0"
    elif q.get("filter") == "instock":
        sql += " WHERE x.on_hand > 0"
    sort = {"bin": "x.bin", "name": "x.name", "stock": "x.on_hand", "location": "x.location",
            "value": "x.on_hand*x.unit_price DESC"}.get(q.get("sort"), "x.bin")
    sql += f" ORDER BY {sort} LIMIT ?"
    args.append(min(int(q.get("limit") or 2000), 5000))
    rows = DB.q(sql, args)
    if q.get("format") == "csv":
        return h.csv_response(rows, "tools.csv")
    return rows


@route("GET", "/api/tools/facets", "login")
def api_facets(h):
    out = {}
    for f in ("type", "manufacturer", "supplier", "drawer"):
        out[f] = [r["v"] for r in DB.q(f"SELECT DISTINCT {f} AS v FROM tools WHERE active=1 AND {f} IS NOT NULL AND {f}<>'' ORDER BY 1")]
    return out


@route("GET", "/api/tools/next-bin", "add_tools")
def api_next_bin(h):
    r = DB.one("SELECT MAX(CAST(bin AS INTEGER)) AS m FROM tools WHERE bin GLOB '[0-9]*'")
    return {"bin": str((r["m"] or 11000) + 1)}


@route("GET", "/api/lookup", "login")
def api_lookup(h):
    code = h.query.get("code", "")
    b = find_tool(code)
    if not b:
        matches = DB.q(STOCK_SELECT + " WHERE t.active=1 AND (t.name LIKE ? OR t.barcode LIKE ? OR t.bin LIKE ?) LIMIT 12",
                       (f"%{code.strip()}%",) * 3) if code.strip() else []
        return {"tool": None, "matches": matches}
    return {"tool": tool_row(b)}


@route("GET", "/api/tools/([^/]+)", "login")
def api_tool(h, bin_):
    t = tool_row(bin_)
    if not t:
        raise ApiError(404, "No tool with that bin")
    t["movements"] = DB.q("SELECT * FROM movements WHERE bin=? ORDER BY ts DESC, id DESC LIMIT 60", (bin_,))
    t["orders"] = DB.q("SELECT * FROM order_lines WHERE bin=? ORDER BY id DESC LIMIT 20", (bin_,))
    t["prices"] = DB.q("SELECT ts, price, username, source FROM price_history WHERE bin=? ORDER BY ts DESC, id DESC LIMIT 20", (bin_,))
    t["barcodes"] = [r["code"] for r in DB.q("SELECT code FROM barcodes WHERE bin=?", (bin_,))]
    t["weekly"] = DB.q("""SELECT strftime('%Y-%W', m.ts) AS wk, MIN(date(m.ts)) AS start, SUM(-m.qty) AS qty
                          FROM movements m WHERE m.bin=? AND m.kind='OUT' AND m.ts >= date('now','localtime','-182 days')
                            AND NOT EXISTS (SELECT 1 FROM movements r WHERE r.reverses = m.id)
                          GROUP BY wk ORDER BY wk""", (bin_,))
    u = [r for r in usage_table(int(setting("trend_days"))) if r["bin"] == bin_]
    if u:
        t["usage"] = {k: u[0][k] for k in ("used", "used_prev", "per_week", "cover_weeks", "runout", "trend_pct", "jobs", "last_used")}
    return t


def _tool_values(body, partial):
    vals = {}
    for f in TOOL_FIELDS:
        if f in body or not partial:
            v = body.get(f)
            if f in NUM_TOOL_FIELDS:
                default = 1 if f == "active" else (None if f == "list_price" else 0)
                vals[f] = num(v, f, allow_none=True)
                if vals[f] is None:
                    vals[f] = default
                if f in ("min_stock", "max_stock", "consignment") and vals[f] < 0:
                    raise ApiError(400, f"{f} cannot be negative")
            else:
                vals[f] = clean(v, 500)
    if "name" in vals and not vals["name"]:
        raise ApiError(400, "Tool name is required")
    if vals.get("location") and not vals.get("drawer") and len(vals["location"]) >= 2:
        vals["drawer"] = vals["location"][1]
    if vals.get("min_stock") is not None and vals.get("max_stock") is not None and vals["max_stock"] < vals["min_stock"]:
        raise ApiError(400, "Max stock must be at least the min stock")
    return vals


def _check_barcode_unique(c, code, bin_):
    if not code:
        return
    r = c.execute("SELECT bin FROM tools WHERE TRIM(barcode)=? AND bin<>? AND active=1", (code, bin_)).fetchone()
    if r:
        raise ApiError(409, f"Barcode {code} is already used by bin {r[0]}")


@route("POST", "/api/tools", "add_tools")
def api_tool_create(h):
    b = clean(h.body.get("bin"), 30)
    if not b or not re.fullmatch(r"[A-Za-z0-9_\-]+", b):
        raise ApiError(400, "Bin number is required (letters/numbers only)")
    vals = _tool_values(h.body, partial=False)
    opening = num(h.body.get("opening_qty"), "opening qty", allow_none=True) or 0
    price = num(h.body.get("unit_price"), "unit price", allow_none=True) if sees_money(h.user) else None
    src = clean(h.body.get("copy_from"), 30)
    with DB.tx() as c:
        if c.execute("SELECT 1 FROM tools WHERE bin=?", (b,)).fetchone():
            raise ApiError(409, f"Bin {b} already exists")
        _check_barcode_unique(c, vals.get("barcode"), b)
        if src:
            s = c.execute("SELECT * FROM tools WHERE bin=?", (src,)).fetchone()
            if not s:
                raise ApiError(404, f"Bin {src} to copy from does not exist")
            if h.body.get("copy_image", True) and s["image"]:
                vals["image"] = s["image"]
            if not sees_money(h.user) and vals.get("list_price") is None:
                vals["list_price"] = s["list_price"]
            if vals.get("web_link") and vals["web_link"] == s["web_link"]:
                vals["link_status"], vals["link_note"] = "check", f"Copied from bin {src} - make sure the link is for this item"
        cols = ["bin"] + list(vals.keys())
        c.execute(f"INSERT INTO tools({','.join(cols)}) VALUES ({','.join('?'*len(cols))})", [b] + list(vals.values()))
        mid = None
        if opening:
            cur = c.execute("""INSERT INTO movements(ts,bin,kind,qty,unit_price,our_po,username,note)
                               VALUES (?,?,'IN',?,?,?,?,'New tool loaded')""",
                            (now(), b, opening, price, clean(h.body.get("our_po"), 60), h.user["username"]))
            mid = cur.lastrowid
        if price is not None:
            c.execute("INSERT INTO price_history(ts,bin,price,username,movement) VALUES (?,?,?,?,?)",
                      (now(), b, price, h.user["username"], mid))
        audit(c, h.user["username"], "TOOL_CREATE", {"bin": b, **vals, "opening": opening, "price": price, "copied_from": src})
    return tool_row(b)


@route("PUT", "/api/tools/([^/]+)", "edit_tools")
def api_tool_update(h, bin_):
    vals = _tool_values(h.body, partial=True)
    with DB.tx() as c:
        old = c.execute("SELECT * FROM tools WHERE bin=?", (bin_,)).fetchone()
        if not old:
            raise ApiError(404, "No tool with that bin")
        if "barcode" in vals:
            _check_barcode_unique(c, vals["barcode"], bin_)
        if not sees_money(h.user):
            vals.pop("list_price", None)
        changes = {k: [old[k], v] for k, v in vals.items() if old[k] != v}
        if "web_link" in changes or h.body.get("link_ok"):
            changes["link_status"] = [old["link_status"], "ok" if vals.get("web_link") else None]
            changes["link_note"] = [old["link_note"], f"Checked by {h.user['username']} {now()[:10]}" if vals.get("web_link") else None]
        if changes:
            sets = ", ".join(f"{k}=?" for k in changes) + ", updated_at=?"
            c.execute(f"UPDATE tools SET {sets} WHERE bin=?", [v[1] for v in changes.values()] + [now(), bin_])
            audit(c, h.user["username"], "TOOL_EDIT", {"bin": bin_, "changes": changes})
        if "extra_barcodes" in h.body:
            codes = [clean(x, 80) for x in (h.body.get("extra_barcodes") or []) if clean(x, 80)]
            c.execute("DELETE FROM barcodes WHERE bin=?", (bin_,))
            for code in codes:
                c.execute("INSERT OR REPLACE INTO barcodes(code,bin) VALUES (?,?)", (code, bin_))
        if h.body.get("new_price") not in (None, ""):
            p = num(h.body["new_price"], "price")
            c.execute("INSERT INTO price_history(ts,bin,price,username,source) VALUES (?,?,?,?,'web price update')",
                      (now(), bin_, p, h.user["username"]))
            audit(c, h.user["username"], "PRICE_UPDATE", {"bin": bin_, "price": p})
    return tool_row(bin_)


@route("POST", "/api/tools/([^/]+)/image", "add_tools")
def api_tool_image(h, bin_):
    if not DB.one("SELECT 1 AS x FROM tools WHERE bin=?", (bin_,)):
        raise ApiError(404, "No tool with that bin")
    data_url = h.body.get("data") or ""
    m = re.match(r"data:image/(png|jpeg|jpg|webp|gif);base64,(.+)$", data_url, re.S)
    if not m:
        raise ApiError(400, "Send a PNG, JPG, WEBP or GIF picture")
    raw = base64.b64decode(m.group(2))
    if len(raw) > 8 * 1024 * 1024:
        raise ApiError(413, "Picture is larger than 8 MB")
    ext = {"jpeg": ".jpg"}.get(m.group(1), "." + m.group(1))
    fname = f"{re.sub(r'[^A-Za-z0-9_-]', '_', bin_)}-{int(time.time())}{ext}"
    with open(os.path.join(CFG["images_dir"], fname), "wb") as fh:
        fh.write(raw)  # old picture files are kept, never overwritten
    with DB.tx() as c:
        c.execute("UPDATE tools SET image=?, updated_at=? WHERE bin=?", (fname, now(), bin_))
        audit(c, h.user["username"], "TOOL_IMAGE", {"bin": bin_, "file": fname})
    return {"image": fname}


# --------------------------------------------------------------------------
# Stock transactions
# --------------------------------------------------------------------------
def _require_tool(c, bin_):
    t = c.execute("SELECT * FROM tools WHERE bin=?", (bin_,)).fetchone()
    if not t:
        raise ApiError(404, f"Bin {bin_} does not exist")
    return t


@route("POST", "/api/bookout", "book_out")
def api_bookout(h):
    b = clean(h.body.get("bin"), 30)
    qty = num(h.body.get("qty"), "Quantity", positive=True)
    job = clean(h.body.get("job_card"), 40)
    po = clean(h.body.get("po"), 60)
    if setting("require_job_card") and not job:
        raise ApiError(400, "Enter the job card number")
    if setting("require_po") and not po:
        raise ApiError(400, "Enter the PO number")
    with DB.tx() as c:
        t = _require_tool(c, b)
        if not t["active"]:
            raise ApiError(400, "This tool is marked inactive")
        have = on_hand(c, b)
        if qty > have:
            raise ApiError(409, f"Not enough stock: only {have:g} in bin {b}")
        price = unit_price(c, b)
        cur = c.execute("""INSERT INTO movements(ts,bin,kind,qty,unit_price,job_card,po,username,note)
                           VALUES (?,?,'OUT',?,?,?,?,?,?)""",
                        (now(), b, -qty, price, job, po, h.user["username"], clean(h.body.get("note"), 300)))
        c.execute("UPDATE sessions SET job_card=?, po=? WHERE token=?", (job, po, h.user["token"]))
        mid = cur.lastrowid
    t = tool_row(b)
    return {"ok": True, "movement_id": mid, "tool": t,
            "low_stock": t["on_hand"] < t["min_stock"]}


@route("POST", "/api/return", "book_out")
def api_return(h):
    b = clean(h.body.get("bin"), 30)
    qty = num(h.body.get("qty"), "Quantity", positive=True)
    with DB.tx() as c:
        _require_tool(c, b)
        cur = c.execute("""INSERT INTO movements(ts,bin,kind,qty,unit_price,job_card,po,username,note)
                           VALUES (?,?,'RETURN',?,?,?,?,?,?)""",
                        (now(), b, qty, unit_price(c, b), clean(h.body.get("job_card"), 40),
                         clean(h.body.get("po"), 60), h.user["username"], clean(h.body.get("note"), 300) or "Returned to stock"))
    return {"ok": True, "movement_id": cur.lastrowid, "tool": tool_row(b)}


def _receive(c, user, b, qty, price, our_po, order_line=None, note=None):
    _require_tool(c, b)
    cur = c.execute("""INSERT INTO movements(ts,bin,kind,qty,unit_price,our_po,username,note,order_line)
                       VALUES (?,?,'IN',?,?,?,?,?,?)""", (now(), b, qty, price, our_po, user, note, order_line))
    if price is not None:
        c.execute("INSERT INTO price_history(ts,bin,price,username,movement) VALUES (?,?,?,?,?)",
                  (now(), b, price, user, cur.lastrowid))
    return cur.lastrowid


@route("POST", "/api/receive", "receive_stock")
def api_receive(h):
    b = clean(h.body.get("bin"), 30)
    qty = num(h.body.get("qty"), "Quantity", positive=True)
    price = num(h.body.get("unit_price"), "Unit price", allow_none=True)
    our_po = clean(h.body.get("our_po"), 60)
    with DB.tx() as c:
        if price is None:
            price = unit_price(c, b) or None
        mid = _receive(c, h.user["username"], b, qty, price, our_po, note=clean(h.body.get("note"), 300) or "Ad-hoc receipt")
        audit(c, h.user["username"], "RECEIVE", {"bin": b, "qty": qty, "price": price, "our_po": our_po})
    return {"ok": True, "movement_id": mid, "tool": tool_row(b)}


@route("POST", "/api/stocktake", "stock_take")
def api_stocktake(h):
    b = clean(h.body.get("bin"), 30)
    counted = num(h.body.get("counted"), "Counted quantity")
    if counted < 0:
        raise ApiError(400, "Count cannot be negative")
    with DB.tx() as c:
        _require_tool(c, b)
        have = on_hand(c, b)
        diff = counted - have
        mid = None
        if abs(diff) > 1e-9:
            cur = c.execute("""INSERT INTO movements(ts,bin,kind,qty,unit_price,username,note)
                               VALUES (?,?,'STOCKTAKE',?,?,?,?)""",
                            (now(), b, diff, unit_price(c, b), h.user["username"],
                             clean(h.body.get("note"), 300) or f"Stock take: system {have:g}, counted {counted:g}"))
            mid = cur.lastrowid
        audit(c, h.user["username"], "STOCKTAKE", {"bin": b, "system": have, "counted": counted, "diff": diff})
    return {"ok": True, "difference": diff, "movement_id": mid, "tool": tool_row(b)}


@route("POST", "/api/reverse", "login")
def api_reverse(h):
    mid = int(num(h.body.get("movement_id"), "movement"))
    reason = clean(h.body.get("reason"), 300)
    with DB.tx() as c:
        m = c.execute("SELECT * FROM movements WHERE id=?", (mid,)).fetchone()
        if not m:
            raise ApiError(404, "Transaction not found")
        if m["kind"] in ("REVERSAL", "OPENING"):
            raise ApiError(400, "That entry can't be reversed")
        if c.execute("SELECT 1 FROM movements WHERE reverses=?", (mid,)).fetchone():
            raise ApiError(409, "Already reversed")
        is_admin = has(h.user, "reverse_any")
        if not is_admin:
            age = (datetime.now() - datetime.strptime(m["ts"], "%Y-%m-%d %H:%M:%S")).total_seconds() / 60
            if m["username"] != h.user["username"] or age > setting("undo_window_minutes"):
                raise ApiError(403, f"You can only undo your own entries within {setting('undo_window_minutes')} minutes. Ask stores or an admin.")
        if m["qty"] > 0 and on_hand(c, m["bin"]) - m["qty"] < 0:
            raise ApiError(409, "Can't reverse: stock would go negative")
        cur = c.execute("""INSERT INTO movements(ts,bin,kind,qty,unit_price,job_card,po,our_po,username,note,reverses)
                           VALUES (?,?,'REVERSAL',?,?,?,?,?,?,?,?)""",
                        (now(), m["bin"], -m["qty"], m["unit_price"], m["job_card"], m["po"], m["our_po"],
                         h.user["username"], reason or f"Undo of #{mid}", mid))
        if m["order_line"]:
            c.execute("""UPDATE order_lines SET qty_received = qty_received - ?, status = CASE
                         WHEN qty_received - ? <= 0 THEN 'ORDERED' ELSE 'PARTIAL' END, updated_at=? WHERE id=?""",
                      (m["qty"], m["qty"], now(), m["order_line"]))
        audit(c, h.user["username"], "REVERSE", {"movement": mid, "reason": reason})
    return {"ok": True, "movement_id": cur.lastrowid, "tool": tool_row(m["bin"])}


@route("GET", "/api/movements", "login")
def api_movements(h):
    q = h.query
    where, args = ["1=1"], []
    for f, col in (("bin", "m.bin"), ("user", "m.username"), ("job", "m.job_card"), ("po", "m.po"),
                   ("our_po", "m.our_po"), ("kind", "m.kind")):
        if q.get(f):
            where.append(f"{col} = ?")
            args.append(q[f])
    if q.get("from"):
        where.append("m.ts >= ?")
        args.append(q["from"])
    if q.get("to"):
        where.append("m.ts < date(?, '+1 day')")
        args.append(q["to"])
    if q.get("days"):
        where.append("m.ts >= datetime('now','localtime', ?)")
        args.append(f"-{int(q['days'])} days")
    if not has(h.user, "view_reports") or q.get("mine") == "1":
        where.append("m.username = ?")
        args.append(h.user["username"])
    sql = f"""SELECT m.*, t.name, t.location, t.manufacturer, t.barcode,
                     ROUND(-m.qty * COALESCE(m.unit_price,0), 2) AS value_out,
                     (SELECT r.id FROM movements r WHERE r.reverses = m.id) AS reversed_by
              FROM movements m JOIN tools t ON t.bin = m.bin
              WHERE {' AND '.join(where)} ORDER BY m.ts DESC, m.id DESC LIMIT ?"""
    args.append(min(int(q.get("limit") or 500), 20000))
    rows = DB.q(sql, args)
    if q.get("format") == "csv":
        return h.csv_response(rows, "movements.csv")
    return rows


# --------------------------------------------------------------------------
# Ordering
# --------------------------------------------------------------------------
@route("GET", "/api/reorder", "login")
def api_reorder(h):
    rows = DB.q(f"SELECT * FROM ({STOCK_SELECT} WHERE t.active=1) x WHERE x.to_order > 0 ORDER BY x.supplier, x.drawer, x.bin")
    for r in rows:
        r["suggest"] = max(r["to_order"] - r["on_order"], 0)
    if h.query.get("format") == "csv":
        return h.csv_response(rows, "reorder.csv", ["bin", "location", "name", "type", "size", "manufacturer",
                                                    "supplier", "on_hand", "min_stock", "max_stock", "on_order", "suggest"])
    return rows


@route("GET", "/api/orders", "login")
def api_orders(h):
    st = h.query.get("status", "open")
    where, args = "1=1", []
    if st == "open":
        where = "o.status IN ('REQUESTED','QUOTED','APPROVED','ORDERED','PARTIAL')"
    elif st != "all":
        where, args = "o.status = ?", [st]
    if h.query.get("order_no"):
        where, args = "o.order_no = ?", [h.query["order_no"]]
    rows = DB.q(f"""SELECT o.*, t.name, t.location, t.type, t.size, t.manufacturer, t.image,
                           CASE WHEN o.status IN ('ORDERED','PARTIAL') AND o.expected_at < date('now','localtime') THEN 1 ELSE 0 END AS overdue,
                           CAST(julianday(COALESCE(o.completed_at, datetime('now','localtime'))) - julianday(COALESCE(o.ordered_at, o.requested_at)) AS INTEGER) AS days_open,
                           (SELECT s.unit_price FROM v_stock s WHERE s.bin=o.bin) AS unit_price,
                           ROUND(o.quote_price * (1 - COALESCE(o.discount,0)), 2) AS net_price,
                           ROUND(o.quote_price * (1 - COALESCE(o.discount,0)) * COALESCE(o.qty_to_order,o.qty_requested), 2) AS line_total
                    FROM order_lines o JOIN tools t ON t.bin=o.bin WHERE {where}
                    ORDER BY CASE o.status WHEN 'REQUESTED' THEN 1 WHEN 'QUOTED' THEN 2 WHEN 'APPROVED' THEN 3
                             WHEN 'ORDERED' THEN 4 WHEN 'PARTIAL' THEN 5 ELSE 6 END, o.supplier, o.id DESC
                    LIMIT 3000""", args)
    if h.query.get("format") == "csv":
        return h.csv_response(rows, f"orders-{st}.csv", ["id", "status", "bin", "location", "name", "type", "size",
                              "manufacturer", "supplier", "qty_requested", "requested_at", "requested_by", "quote_price",
                              "discount", "net_price", "qty_to_order", "line_total", "approved_at", "order_no", "ordered_at",
                              "expected_at", "qty_received", "last_received_at", "completed_at", "days_open", "notes"])
    return rows


@route("POST", "/api/orders", "request_orders")
def api_order_create(h):
    lines = h.body.get("lines") or []
    if not lines:
        raise ApiError(400, "Nothing to request")
    ids = []
    with DB.tx() as c:
        for ln in lines:
            b = clean(ln.get("bin"), 30)
            t = _require_tool(c, b)
            qty = num(ln.get("qty"), f"Quantity for {b}", positive=True)
            cur = c.execute("""INSERT INTO order_lines(bin,status,qty_requested,requested_at,requested_by,supplier,notes)
                               VALUES (?,?,?,?,?,?,?)""",
                            (b, "REQUESTED", qty, now(), h.user["username"], clean(ln.get("supplier"), 100) or t["supplier"],
                             clean(ln.get("notes"), 300) or clean(h.body.get("notes"), 300)))
            ids.append(cur.lastrowid)
        # all lines asked for together form one quote request ("group") that is approved on its total
        c.execute(f"UPDATE order_lines SET request_group=? WHERE id IN ({','.join('?' * len(ids))})", [ids[0]] + ids)
        audit(c, h.user["username"], "ORDER_REQUEST", {"ids": ids, "group": ids[0]})
    return {"ok": True, "ids": ids, "group": ids[0]}


def supplier_lead_days():
    """Average days from 'order placed' to 'fully received' per supplier, from real history."""
    out = {}
    for r in DB.q("""SELECT supplier, AVG(julianday(completed_at) - julianday(ordered_at)) AS d, COUNT(*) AS n
                     FROM order_lines WHERE status='RECEIVED' AND ordered_at IS NOT NULL AND completed_at IS NOT NULL
                       AND completed_at >= ordered_at GROUP BY supplier"""):
        if r["supplier"] and r["n"] >= 2:
            out[r["supplier"].upper()] = max(1, round(r["d"]))
    return out


def lead_days_for(supplier, cache=None):
    cache = cache if cache is not None else supplier_lead_days()
    return cache.get((supplier or "").upper(), int(setting("default_lead_days")))


LINE_PRICE_SQL = """CASE WHEN o.quote_price > 0 THEN o.quote_price * (1 - COALESCE(o.discount,0))
                          ELSE (SELECT s.unit_price FROM v_stock s WHERE s.bin = o.bin) END"""


def _line_price(c, oid):
    r = c.execute(f"SELECT {LINE_PRICE_SQL} FROM order_lines o WHERE o.id=?", (oid,)).fetchone()
    return (r[0] or 0) if r else 0


def _needs_mgmt(c, user, oid, qty):
    """True if approving this would leave less than the threshold in this month's budget.
    Then the team's sign-off is not enough: a management person must sign as well."""
    st = budget_status(now()[:7])
    if not st["budget_amount"]:
        return False
    # quotes already waiting for management count too, so nothing slips in between
    left_after = st["budget_amount"] - st["committed_value"] - st["pending_mgmt_value"] - qty * _line_price(c, oid)
    return left_after < float(setting("budget_mgmt_threshold") or 0)


def _order_action(c, user, oid, action, b):
    """One workflow step on one order line. Shared by single and bulk actions.
    `user` is the logged-in session row (with perms)."""
    uname = user["username"]
    o = c.execute("SELECT * FROM order_lines WHERE id=?", (oid,)).fetchone()
    if not o:
        raise ApiError(404, f"Order line {oid} not found")
    own = bool(o["requested_by"]) and o["requested_by"].lower() == uname.lower()
    if action in ("mgmt_approve", "mgmt_reject"):
        if not has(user, "approve_low_budget"):
            raise ApiError(403, "Only management can sign these off")
    elif action == "approve" and own and has(user, "request_orders"):
        pass   # the person who asked for the quote may approve it
    elif not has(user, "manage_orders"):
        raise ApiError(403, "Only the person who asked for this quote, or stores, can do this")
    upd, extra = {}, {}
    if action == "quote":
        disc = num(b.get("discount"), "Discount", allow_none=True) or 0
        if disc > 1:          # typed as a percentage, e.g. 35
            disc = disc / 100
        if not 0 <= disc < 1:
            raise ApiError(400, "Discount must be between 0 and 99%")
        upd = {"quote_price": num(b.get("quote_price"), "Quoted price", positive=True), "discount": disc,
               "quote_date": clean(b.get("quote_date"), 20) or now()[:10], "status": "QUOTED"}
        if b.get("supplier"):
            upd["supplier"] = clean(b.get("supplier"), 100)
    elif action in ("approve", "mgmt_approve"):
        if o["status"] not in ("REQUESTED", "QUOTED", "APPROVED"):
            raise ApiError(400, f"Line #{oid} is already {o['status'].lower()}")
        if action == "approve" and o["mgmt_status"] == "PENDING":
            raise ApiError(409, f"Line #{oid} is already signed by {o['mgmt_requested_by']} and waiting for management")
        if action == "mgmt_approve":
            if o["mgmt_status"] != "PENDING":
                raise ApiError(400, f"Line #{oid}: the team must sign it off first (Approve), then management")
            if (o["mgmt_requested_by"] or "").lower() == uname.lower():
                raise ApiError(409, f"Line #{oid}: you already signed it for the team – a second person from management must sign")
        want = o["qty_requested"]
        qty = num(b.get("qty_to_order") or o["qty_to_order"] or want, "Qty to order", positive=True)
        if action == "approve" and _needs_mgmt(c, user, oid, qty):
            # budget is in the management zone: park it for management instead of approving
            upd = {"qty_to_order": qty, "mgmt_status": "PENDING", "mgmt_requested_by": uname,
                   "mgmt_requested_at": now(), "mgmt_note": clean(b.get("reason"), 200), "mgmt_by": None, "mgmt_at": None}
            extra["needs_mgmt"] = True
        else:
            upd = {"qty_to_order": qty, "status": "APPROVED", "approved_at": now(), "approved_by": uname}
            if action == "mgmt_approve" or o["mgmt_status"] == "PENDING":
                upd.update({"mgmt_status": "APPROVED", "mgmt_by": uname, "mgmt_at": now()})
        if qty < want and b.get("keep_rest", True):
            # partial approval (budget): the rest stays as a new request for later
            cur = c.execute("""INSERT INTO order_lines(bin,status,qty_requested,requested_at,requested_by,supplier,
                               quote_price,discount,quote_date,notes,parent_id)
                               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                            (o["bin"], "QUOTED" if o["quote_price"] else "REQUESTED", want - qty, now(), uname,
                             o["supplier"], o["quote_price"], o["discount"], o["quote_date"],
                             f"Rest of #{oid} held back ({clean(b.get('reason'), 80) or 'budget'})", oid))
            upd["qty_requested"] = qty
            extra["rest_line"] = cur.lastrowid
    elif action == "mgmt_reject":
        if o["mgmt_status"] != "PENDING":
            raise ApiError(400, f"Line #{oid} is not waiting for management")
        upd = {"mgmt_status": "REJECTED", "mgmt_by": uname, "mgmt_at": now(),
               "mgmt_note": clean(b.get("reason"), 200) or "Not approved – budget"}
    elif action == "order":
        if o["status"] not in ("APPROVED", "QUOTED", "REQUESTED"):
            raise ApiError(400, f"Line #{oid} is already {o['status'].lower()}")
        if not o["approved_at"]:
            q_ = num(b.get("qty_to_order") or o["qty_to_order"] or o["qty_requested"], "Qty", positive=True)
            if o["mgmt_status"] == "PENDING" or _needs_mgmt(c, user, oid, q_):
                raise ApiError(409, f"Line #{oid}: the month's budget is in the management zone – approve it first "
                                    "so it goes to management, or ask management to approve it")
        ordered_at = clean(b.get("ordered_at"), 20) or now()
        exp = clean(b.get("expected_at"), 20)
        if not exp:
            exp = (datetime.strptime(ordered_at[:10], "%Y-%m-%d") + timedelta(days=lead_days_for(o["supplier"]))).strftime("%Y-%m-%d")
        upd = {"order_no": clean(b.get("order_no"), 60) or None, "ordered_at": ordered_at, "ordered_by": uname,
               "expected_at": exp[:10],
               "qty_to_order": num(b.get("qty_to_order") or o["qty_to_order"] or o["qty_requested"], "Qty", positive=True),
               "status": "ORDERED"}
        if not o["approved_at"]:
            upd["approved_at"], upd["approved_by"] = now(), uname
        if not upd["order_no"]:
            raise ApiError(400, "Enter the order (PO) number")
    elif action == "expected":
        upd = {"expected_at": (clean(b.get("expected_at"), 20) or "")[:10] or None}
    elif action == "cancel":
        if o["status"] in ("RECEIVED", "CANCELLED"):
            raise ApiError(400, f"Line #{oid} is already {o['status'].lower()}")
        upd = {"status": "CANCELLED", "completed_at": now(),
               "notes": ((o["notes"] or "") + f" | Cancelled: {clean(b.get('reason'), 200) or ''}").strip(" |")}
    elif action == "close":
        upd = {"status": "RECEIVED", "completed_at": now(),
               "notes": ((o["notes"] or "") + f" | Closed short ({o['qty_received']:g} of {(o['qty_to_order'] or o['qty_requested']):g})").strip(" |")}
    elif action == "edit":
        for f in ("qty_requested", "qty_to_order", "quote_price"):
            if f in b:
                upd[f] = num(b.get(f), f, allow_none=True)
        for f in ("supplier", "order_no", "notes"):
            if f in b:
                upd[f] = clean(b.get(f), 300)
    else:
        raise ApiError(400, "Unknown action")
    upd["updated_at"] = now()
    c.execute(f"UPDATE order_lines SET {', '.join(k+'=?' for k in upd)} WHERE id=?", list(upd.values()) + [oid])
    audit(c, uname, "ORDER_" + ("MGMT_REQUEST" if extra.get("needs_mgmt") else action.upper()), {"id": oid, **{k: v for k, v in upd.items() if k != 'updated_at'}, **extra})
    return extra


@route("PUT", "/api/orders/(\\d+)", "login")
def api_order_update(h, oid):
    oid = int(oid)
    _check_sign_pin(h, h.body.get("action"))
    with DB.tx() as c:
        extra = _order_action(c, h.user, oid, h.body.get("action"), h.body)
    r = DB.one("SELECT * FROM order_lines WHERE id=?", (oid,))
    r.update(extra)
    return r


@route("POST", "/api/orders/bulk", "login")
def api_order_bulk(h):
    ids = [int(x) for x in (h.body.get("ids") or [])]
    if not ids:
        raise ApiError(400, "Tick at least one line")
    action = h.body.get("action")
    if action not in ("quote", "approve", "order", "cancel", "expected", "close", "mgmt_approve", "mgmt_reject"):
        raise ApiError(400, "That action can't be done in bulk")
    _check_sign_pin(h, action)
    per = h.body.get("per_line") or {}
    to_mgmt = 0
    with DB.tx() as c:   # all lines or none
        for oid in ids:
            body = dict(h.body)
            body.update(per.get(str(oid)) or {})
            to_mgmt += bool(_order_action(c, h.user, oid, action, body).get("needs_mgmt"))
    return {"ok": True, "count": len(ids), "to_management": to_mgmt}


def _receive_line(c, user, oid, qty, price, our_po):
    o = c.execute("SELECT * FROM order_lines WHERE id=?", (oid,)).fetchone()
    if not o:
        raise ApiError(404, "Order line not found")
    if o["status"] in ("CANCELLED", "RECEIVED"):
        raise ApiError(400, f"Line #{oid} is already {o['status'].lower()}")
    if o["status"] in ("REQUESTED", "QUOTED"):
        raise ApiError(400, f"Line #{oid} hasn't been ordered yet")
    if price is None and o["quote_price"]:
        price = round(o["quote_price"] * (1 - (o["discount"] or 0)), 4)
    our_po = our_po or o["order_no"]
    mid = _receive(c, user, o["bin"], qty, price, our_po, order_line=oid, note=f"Received against order line #{oid}")
    got = (o["qty_received"] or 0) + qty
    want = o["qty_to_order"] or o["qty_requested"]
    status = "RECEIVED" if got >= want else "PARTIAL"
    c.execute("""UPDATE order_lines SET qty_received=?, last_received_at=?, status=?, updated_at=?,
                 completed_at = CASE WHEN ?='RECEIVED' THEN ? ELSE completed_at END WHERE id=?""",
              (got, now(), status, now(), status, now(), oid))
    audit(c, user, "ORDER_RECEIVE", {"id": oid, "qty": qty, "price": price, "movement": mid})
    return o["bin"], status


@route("POST", "/api/orders/(\\d+)/receive", "manage_orders")
def api_order_receive(h, oid):
    qty = num(h.body.get("qty"), "Quantity received", positive=True)
    price = num(h.body.get("unit_price"), "Unit price", allow_none=True) if sees_money(h.user) else None
    with DB.tx() as c:
        b, status = _receive_line(c, h.user["username"], int(oid), qty, price, clean(h.body.get("our_po"), 60))
    return {"ok": True, "status": status, "tool": tool_row(b)}


@route("POST", "/api/orders/receive-many", "manage_orders")
def api_order_receive_many(h):
    """Receive a whole delivery (several lines, usually one PO) in one go."""
    lines = [ln for ln in (h.body.get("lines") or []) if ln.get("qty") not in (None, "", 0, "0")]
    if not lines:
        raise ApiError(400, "Enter a quantity for at least one line")
    out = []
    with DB.tx() as c:
        for ln in lines:
            qty = num(ln.get("qty"), "Quantity", positive=True)
            price = num(ln.get("unit_price"), "Unit price", allow_none=True) if sees_money(h.user) else None
            out.append(_receive_line(c, h.user["username"], int(ln["id"]), qty, price, clean(h.body.get("our_po"), 60)))
    return {"ok": True, "received": len(out), "complete": sum(1 for _, s in out if s == "RECEIVED")}


@route("GET", "/api/orders/(\\d+)", "login")
def api_order_detail(h, oid):
    o = DB.one("""SELECT o.*, t.name, t.location, t.image FROM order_lines o JOIN tools t ON t.bin=o.bin WHERE o.id=?""", (int(oid),))
    if not o:
        raise ApiError(404, "Order line not found")
    o["receipts"] = DB.q("""SELECT id, ts, qty, unit_price, username, our_po,
                            (SELECT r.id FROM movements r WHERE r.reverses = m.id) AS reversed_by
                            FROM movements m WHERE order_line=? ORDER BY ts""", (int(oid),))
    o["history"] = DB.q("""SELECT ts, username, action FROM audit_log
                           WHERE action LIKE 'ORDER_%' AND json_extract(details,'$.id') = ? ORDER BY id""", (int(oid),))
    o["children"] = DB.q("SELECT id, status, qty_requested FROM order_lines WHERE parent_id=?", (int(oid),))
    return o


@route("GET", "/api/me/todo", "login")
def api_me_todo(h):
    """What needs this person's attention - drives the red badges in the menu."""
    u = h.user["username"]
    out = {"mgmt": 0, "my_quotes": 0, "late": 0, "to_order": 0}
    if has(h.user, "approve_low_budget"):
        out["mgmt"] = DB.one("""SELECT COUNT(*) AS n FROM order_lines WHERE mgmt_status='PENDING'
                                AND status IN ('REQUESTED','QUOTED') AND LOWER(COALESCE(mgmt_requested_by,'')) <> LOWER(?)""", (u,))["n"]
    out["my_quotes"] = DB.one("""SELECT COUNT(*) AS n FROM order_lines WHERE status='QUOTED' AND LOWER(COALESCE(requested_by,''))=LOWER(?)
                                 AND COALESCE(mgmt_status,'') <> 'PENDING'""", (u,))["n"]
    if has(h.user, "manage_orders"):
        out["late"] = DB.one("""SELECT COUNT(*) AS n FROM order_lines WHERE status IN ('ORDERED','PARTIAL')
                                AND expected_at < date('now','localtime')""")["n"]
        out["to_order"] = DB.one("SELECT COUNT(*) AS n FROM order_lines WHERE status='APPROVED'")["n"]
    return out


@route("GET", "/api/orders/suppliers", "login")
def api_order_suppliers(h):
    """Supplier delivery performance from real order history."""
    rows = DB.q("""SELECT COALESCE(supplier,'(none)') AS supplier,
        SUM(CASE WHEN status IN ('ORDERED','PARTIAL') THEN 1 ELSE 0 END) AS open_lines,
        SUM(CASE WHEN status IN ('ORDERED','PARTIAL') AND expected_at < date('now','localtime') THEN 1 ELSE 0 END) AS overdue,
        SUM(CASE WHEN status='RECEIVED' AND ordered_at IS NOT NULL AND completed_at IS NOT NULL THEN 1 ELSE 0 END) AS delivered,
        ROUND(AVG(CASE WHEN status='RECEIVED' AND ordered_at IS NOT NULL AND completed_at >= ordered_at
                       THEN julianday(completed_at) - julianday(ordered_at) END), 1) AS avg_days,
        SUM(CASE WHEN status='RECEIVED' AND expected_at IS NOT NULL AND date(completed_at) <= expected_at THEN 1 ELSE 0 END) AS on_time,
        SUM(CASE WHEN status='RECEIVED' AND expected_at IS NOT NULL THEN 1 ELSE 0 END) AS with_eta,
        SUM(CASE WHEN status='RECEIVED' AND qty_received < COALESCE(qty_to_order, qty_requested) THEN 1 ELSE 0 END) AS short
      FROM order_lines GROUP BY 1 ORDER BY open_lines DESC, delivered DESC""")
    for r in rows:
        r["on_time_pct"] = round(100 * r["on_time"] / r["with_eta"]) if r["with_eta"] else None
        r["lead_days_used"] = lead_days_for(r["supplier"])
    return rows


# --------------------------------------------------------------------------
# Budget
# --------------------------------------------------------------------------
def _month_range(month):
    y, m = int(month[:4]), int(month[5:7])
    return month + "-01", f"{y + (m == 12)}-{(m % 12) + 1:02d}-01"


COMMITTED_SQL = f"""SELECT o.*, t.name, t.type, ({LINE_PRICE_SQL}) AS price,
    (CASE WHEN o.status='RECEIVED' AND o.qty_received < COALESCE(o.qty_to_order, o.qty_requested)
          THEN o.qty_received ELSE COALESCE(o.qty_to_order, o.qty_requested) END) AS qty_value
    FROM order_lines o JOIN tools t ON t.bin = o.bin
    WHERE o.status IN ('APPROVED','ORDERED','PARTIAL','RECEIVED')
      AND COALESCE(o.approved_at, o.ordered_at) >= ? AND COALESCE(o.approved_at, o.ordered_at) < ?"""


def budget_status(month):
    """Budget position for a month. 'Committed' = order lines approved that month (closed-short lines
    count what actually came), valued at the quote net price, else the tool's average price."""
    start, end = _month_range(month)
    b = DB.one("SELECT amount FROM budgets WHERE month=?", (month,))
    amount = b["amount"] if b else float(setting("monthly_budget") or 0)
    lines = DB.q(COMMITTED_SQL, (start, end))
    spent = round(sum((r["qty_value"] or 0) * (r["price"] or 0) for r in lines), 2)
    pend = DB.q(f"""SELECT COALESCE(o.qty_to_order, o.qty_requested) AS qty, ({LINE_PRICE_SQL}) AS price
                    FROM order_lines o WHERE o.mgmt_status='PENDING' AND o.status IN ('REQUESTED','QUOTED')""")
    pending = round(sum((r["qty"] or 0) * (r["price"] or 0) for r in pend), 2) if month == now()[:7] else 0
    received = DB.one("""SELECT COALESCE(SUM(qty * COALESCE(unit_price,0)),0) AS v FROM movements
                         WHERE kind='IN' AND ts >= ? AND ts < ?""", (start, end))
    issued = DB.one("""SELECT COALESCE(SUM(-qty * COALESCE(unit_price,0)),0) AS v FROM movements
                       WHERE kind='OUT' AND ts >= ? AND ts < ?""", (start, end))
    thr = float(setting("budget_mgmt_threshold") or 0)
    left = round(amount - spent, 2) if amount else None
    zone = "none" if left is None else ("over" if left < 0 else ("mgmt" if left < thr else "ok"))
    return {"month": month, "budget_amount": amount, "committed_value": spent, "committed_lines": len(lines),
            "received_value": round(received["v"], 2), "issued_value_month": round(issued["v"], 2),
            "remaining_value": left, "budget_set": bool(b), "threshold_value": thr, "zone": zone,
            "pending_mgmt_value": pending, "pending_mgmt_lines": len(pend) if month == now()[:7] else 0}


@route("GET", "/api/budget", "see_money")
def api_budget(h):
    month = h.query.get("month") or now()[:7]
    if not re.fullmatch(r"\d{4}-\d{2}", month):
        raise ApiError(400, "Month must look like 2026-12")
    cur = budget_status(month)
    hist = []
    y, m = int(month[:4]), int(month[5:7])
    for i in range(11, -1, -1):
        yy, mm = y, m - i
        while mm <= 0:
            yy, mm = yy - 1, mm + 12
        hist.append(budget_status(f"{yy}-{mm:02d}"))
    cur["history"] = hist
    if h.query.get("detail"):
        start, end = _month_range(month)
        lines = DB.q(COMMITTED_SQL + " ORDER BY COALESCE(o.approved_at, o.ordered_at)", (start, end))
        for r in lines:
            r["line_value"] = round((r["qty_value"] or 0) * (r["price"] or 0), 2)
        by_sup = {}
        for r in lines:
            k = r["supplier"] or "(none)"
            by_sup.setdefault(k, {"supplier": k, "lines": 0, "value": 0})
            by_sup[k]["lines"] += 1
            by_sup[k]["value"] = round(by_sup[k]["value"] + r["line_value"], 2)
        cur["lines"] = lines
        cur["by_supplier"] = sorted(by_sup.values(), key=lambda x: -x["value"])
        # day-by-day running total for the burn chart
        daily = {}
        for r in lines:
            d = (r["approved_at"] or r["ordered_at"] or "")[:10]
            daily[d] = daily.get(d, 0) + r["line_value"]
        run, burn = 0, []
        for d in sorted(daily):
            run += daily[d]
            burn.append({"day": d, "total": round(run, 2)})
        cur["burn"] = burn
        cur["pending"] = DB.q(f"""SELECT o.*, t.name, t.location, ({LINE_PRICE_SQL}) AS price,
                                  ROUND(COALESCE(o.qty_to_order,o.qty_requested) * ({LINE_PRICE_SQL}), 2) AS line_value
                                  FROM order_lines o JOIN tools t ON t.bin=o.bin
                                  WHERE o.mgmt_status='PENDING' AND o.status IN ('REQUESTED','QUOTED')
                                  ORDER BY o.mgmt_requested_at""")
    return cur


@route("POST", "/api/budget", "admin")
def api_budget_set(h):
    if not sees_money(h.user):
        raise ApiError(403, "Your role can't see money")
    month = clean(h.body.get("month"), 7) or now()[:7]
    if not re.fullmatch(r"\d{4}-\d{2}", month):
        raise ApiError(400, "Month must look like 2026-12")
    amt = num(h.body.get("amount"), "Budget")
    if amt < 0:
        raise ApiError(400, "Budget can't be negative")
    with DB.tx() as c:
        c.execute("""INSERT INTO budgets(month,amount,updated_by,updated_at) VALUES (?,?,?,?)
                     ON CONFLICT(month) DO UPDATE SET amount=excluded.amount, updated_by=excluded.updated_by,
                     updated_at=excluded.updated_at""", (month, amt, h.user["username"], now()))
        audit(c, h.user["username"], "BUDGET_SET", {"month": month, "amount": amt})
    return budget_status(month)


# --------------------------------------------------------------------------
# Trends & order suggestions
# --------------------------------------------------------------------------
def usage_table(days):
    """Per-tool usage for the last `days` and the `days` before that. Undone book-outs don't count."""
    d1, d2 = f"-{days} days", f"-{2 * days} days"
    rows = DB.q(f"""
      WITH outs AS (SELECT m.* FROM movements m WHERE m.kind='OUT'
                    AND NOT EXISTS (SELECT 1 FROM movements r WHERE r.reverses = m.id))
      SELECT t.bin, t.name, t.type, t.section, t.size, t.manufacturer, t.supplier, t.location, t.image,
             t.drawer, t.barcode, t.description, t.list_price,
             t.min_stock, t.max_stock, s.on_hand, s.unit_price,
             COALESCE(SUM(CASE WHEN o.ts >= date('now','localtime',?) THEN -o.qty END),0) AS used,
             COALESCE(SUM(CASE WHEN o.ts >= date('now','localtime',?) AND o.ts < date('now','localtime',?) THEN -o.qty END),0) AS used_prev,
             COUNT(DISTINCT CASE WHEN o.ts >= date('now','localtime',?) THEN o.job_card END) AS jobs,
             MAX(o.ts) AS last_used,
             (SELECT COALESCE(SUM(COALESCE(x.qty_to_order,x.qty_requested) - x.qty_received),0) FROM order_lines x
               WHERE x.bin=t.bin AND x.status IN ('REQUESTED','QUOTED','APPROVED','ORDERED','PARTIAL')) AS on_order
      FROM tools t JOIN v_stock s ON s.bin=t.bin LEFT JOIN outs o ON o.bin=t.bin
      WHERE t.active=1 GROUP BY t.bin""", (d1, d2, d1, d1))
    weeks = days / 7.0
    today = datetime.now()
    for r in rows:
        r["per_week"] = round(r["used"] / weeks, 2)
        r["value_used"] = round(r["used"] * (r["unit_price"] or 0), 2)
        r["cover_weeks"] = round(r["on_hand"] / r["per_week"], 1) if r["per_week"] > 0 and r["on_hand"] > 0 else (0 if r["per_week"] > 0 else None)
        r["runout"] = (today + timedelta(weeks=r["cover_weeks"])).strftime("%Y-%m-%d") if r["cover_weeks"] is not None else None
        if r["used_prev"]:
            r["trend_pct"] = round(100 * (r["used"] - r["used_prev"]) / r["used_prev"])
        else:
            r["trend_pct"] = None
    return rows


@route("GET", "/api/trends", "view_trends")
def api_trends(h):
    days = max(14, min(int(h.query.get("days") or setting("trend_days")), 730))
    rows = usage_table(days)
    used = [r for r in rows if r["used"] > 0]
    money = sees_money(h.user)
    leads = supplier_lead_days()
    for r in rows:
        r["lead_weeks"] = round(lead_days_for(r["supplier"], leads) / 7, 1)
    top = sorted(used, key=lambda r: (-r["used"], r["bin"]))[:25]
    top_value = sorted(used, key=lambda r: -r["value_used"])[:15] if money else []
    rising = sorted([r for r in used if r["used_prev"] >= 2 and r["trend_pct"] is not None and r["trend_pct"] >= 25],
                    key=lambda r: -r["trend_pct"])[:12]
    new = sorted([r for r in used if not r["used_prev"] and r["used"] >= 3], key=lambda r: -r["used"])[:12]
    falling = sorted([r for r in rows if r["used_prev"] >= 3 and r["trend_pct"] is not None and r["trend_pct"] <= -40],
                     key=lambda r: r["trend_pct"])[:12]
    runout = sorted([r for r in used if r["cover_weeks"] is not None and r["cover_weeks"] <= r["lead_weeks"] + 1],
                    key=lambda r: (r["cover_weeks"], -r["per_week"]))[:40]
    cutoff = (datetime.now() - timedelta(days=180)).strftime("%Y-%m-%d")
    dead = [r for r in rows if r["on_hand"] > 0 and (not r["last_used"] or r["last_used"] < cutoff)]
    for r in dead:
        r["stock_value"] = round(r["on_hand"] * (r["unit_price"] or 0), 2)
    dead.sort(key=lambda r: (-(r["stock_value"] if money else r["on_hand"])))
    months = DB.q("""WITH outs AS (SELECT m.* FROM movements m WHERE m.kind='OUT'
                       AND NOT EXISTS (SELECT 1 FROM movements r WHERE r.reverses = m.id))
                     SELECT strftime('%Y-%m', o.ts) AS mon, COALESCE(t.type,'(none)') AS type,
                            SUM(-o.qty) AS qty, ROUND(SUM(-o.qty*COALESCE(o.unit_price,0)),2) AS value
                     FROM outs o JOIN tools t ON t.bin=o.bin
                     WHERE o.ts >= date('now','localtime','start of month','-11 months')
                     GROUP BY mon, type ORDER BY mon""")
    jobs = DB.q("""WITH outs AS (SELECT m.* FROM movements m WHERE m.kind='OUT'
                     AND NOT EXISTS (SELECT 1 FROM movements r WHERE r.reverses = m.id))
                   SELECT job_card, COUNT(*) AS lines, SUM(-qty) AS qty, ROUND(SUM(-qty*COALESCE(unit_price,0)),2) AS value,
                          MIN(ts) AS first, MAX(ts) AS last
                   FROM outs WHERE ts >= date('now','localtime',?) AND job_card IS NOT NULL
                   GROUP BY job_card ORDER BY {} DESC LIMIT 15""".format("value" if money else "qty"), (f"-{days} days",))
    return {"days": days, "tools_used": len(used), "pieces": sum(r["used"] for r in used),
            "value_total": round(sum(r["value_used"] for r in used), 2),
            "top": top, "top_value": top_value, "rising": rising, "new": new, "falling": falling,
            "runout": runout, "dead": dead[:40], "dead_count": len(dead),
            "dead_value": round(sum(r["stock_value"] for r in dead), 2), "months": months, "jobs": jobs,
            "all": used}


def price_stats():
    """Per tool: last price paid, average, lowest, highest and how many prices are on record.
    Also the latest supplier quote (net of discount) still sitting on an order line."""
    out = {}
    for r in DB.q("""SELECT bin, price, ts, n, avg_p, min_p, max_p FROM (
                       SELECT bin, price, ts,
                              ROW_NUMBER() OVER (PARTITION BY bin ORDER BY ts DESC, id DESC) AS rn,
                              COUNT(*) OVER (PARTITION BY bin) AS n,
                              AVG(price) OVER (PARTITION BY bin) AS avg_p,
                              MIN(price) OVER (PARTITION BY bin) AS min_p,
                              MAX(price) OVER (PARTITION BY bin) AS max_p
                       FROM price_history WHERE price > 0) WHERE rn = 1"""):
        out[r["bin"]] = {"price_last": round(r["price"], 2), "price_last_ts": r["ts"], "price_n": r["n"],
                         "price_avg": round(r["avg_p"], 2), "price_min": round(r["min_p"], 2), "price_max": round(r["max_p"], 2)}
    for r in DB.q("""SELECT bin, quote_price * (1 - COALESCE(discount,0)) AS q, quote_date FROM (
                       SELECT bin, quote_price, discount, quote_date,
                              ROW_NUMBER() OVER (PARTITION BY bin ORDER BY COALESCE(quote_date, updated_at) DESC, id DESC) AS rn
                       FROM order_lines WHERE quote_price > 0 AND status <> 'CANCELLED') WHERE rn = 1"""):
        out.setdefault(r["bin"], {})["price_quote"] = round(r["q"], 2)
        out[r["bin"]]["price_quote_date"] = r["quote_date"]
    return out


@route("GET", "/api/suggest", "view_trends")
def api_suggest(h):
    """Order suggestions. The budget split is done in the browser so people can play with it."""
    days = int(h.query.get("days") or setting("trend_days"))
    cover = float(h.query.get("cover_weeks") or setting("cover_weeks"))
    leads = supplier_lead_days()
    forced = {b.strip() for b in (h.query.get("bins") or "").split(",") if b.strip()}
    prices = price_stats() if sees_money(h.user) else {}
    out = []
    for r in usage_table(days):
        avail = r["on_hand"] + r["on_order"]
        lead_w = lead_days_for(r["supplier"], leads) / 7
        need_min = max(r["min_stock"] - avail, 0)
        need_max = max(r["max_stock"] - avail, 0)
        use_target = int(-(-r["per_week"] * (lead_w + cover) // 1)) if r["per_week"] > 0 else 0   # ceil
        target = max(r["min_stock"], use_target)
        raise_max = bool(r["max_stock"]) and use_target > r["max_stock"]
        if r["max_stock"]:
            target = min(target, r["max_stock"])
        need_use = max(target - avail, 0)
        empty = r["on_hand"] <= 0 and (r["used"] > 0 or r["min_stock"] > 0)
        if not (need_min > 0 or need_use > 0 or (empty and avail <= 0)) and r["bin"] not in forced:
            continue
        if empty and avail <= 0:
            need_min = max(need_min, 1)
        cover_now = r["on_hand"] / r["per_week"] if r["per_week"] > 0 else None
        if empty and avail <= 0:
            urgency, why = 0, "Empty" + (" – used regularly" if r["per_week"] >= 0.5 else "")
        elif cover_now is not None and cover_now < lead_w:
            urgency, why = 1 + cover_now, f"Runs out in ~{cover_now:.1f} wk, supplier takes ~{lead_w:.1f} wk"
        elif need_min > 0:
            urgency, why = 20 + (cover_now if cover_now is not None else 50), "Below minimum"
        else:
            urgency, why = 40 + (cover_now or 0), f"Usage needs ~{use_target} for {lead_w + cover:.0f} wk"
        if r["bin"] in forced and not (need_min > 0 or need_use > 0 or (empty and avail <= 0)):
            urgency, why = 90, "Added by you"
        if r["on_order"]:
            why += f" · {r['on_order']:g} already on order"
        out.append({**{k: r[k] for k in ("bin", "name", "type", "size", "manufacturer", "supplier", "location", "image",
                                         "drawer", "barcode", "description", "list_price",
                                         "on_hand", "on_order", "min_stock", "max_stock", "per_week", "used", "unit_price")},
                    **prices.get(r["bin"], {}),
                    "lead_weeks": round(lead_w, 1), "need_min": need_min, "need_use": max(need_use, need_min),
                    "need_max": max(need_max, need_use, need_min), "urgency": round(urgency, 2), "why": why,
                    "raise_max": raise_max, "cover_now": None if cover_now is None else round(cover_now, 1)})
    out.sort(key=lambda r: (r["urgency"], -r["per_week"], r["bin"]))
    res = {"lines": out, "cover_weeks": cover, "days": days}
    if sees_money(h.user):
        res["budget"] = budget_status(now()[:7])
    return res


# --------------------------------------------------------------------------
# Roles, permissions & settings (Admin)
# --------------------------------------------------------------------------
@route("GET", "/api/roles", "admin")
def api_roles(h):
    roles = DB.q("""SELECT r.*, (SELECT COUNT(*) FROM users u WHERE u.role=r.name AND u.active=1) AS users
                    FROM roles r ORDER BY sort, label""")
    for r in roles:
        r["perms"] = json.loads(r["perms"])
    return {"roles": roles, "permissions": [{"key": k, "label": l} for k, l in PERMISSIONS]}


@route("GET", "/api/roles/list", "login")
def api_roles_list(h):
    return DB.q("SELECT name, label FROM roles ORDER BY sort, label")


@route("POST", "/api/roles", "admin")
def api_role_save(h):
    b = h.body
    name = clean(b.get("name"), 30)
    if not name or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_ -]*", name):
        raise ApiError(400, "Role name: letters, numbers and spaces")
    perms = sorted(p for p in (b.get("perms") or []) if p in ALL_PERMS)
    idle = int(num(b.get("idle_minutes") or 0, "Auto log-out minutes"))
    if idle < 0 or idle > 1440:
        raise ApiError(400, "Auto log-out must be 0 (never) to 1440 minutes")
    label = clean(b.get("label"), 40) or name
    with DB.tx() as c:
        old = c.execute("SELECT * FROM roles WHERE name=?", (name,)).fetchone()
        if old and "admin" not in perms and "admin" in json.loads(old["perms"]):
            others = c.execute("""SELECT COUNT(*) FROM users u JOIN roles r ON r.name=u.role
                                  WHERE u.active=1 AND r.name<>? AND r.perms LIKE '%"admin"%'""", (name,)).fetchone()[0]
            if not others:
                raise ApiError(400, "At least one active user must keep admin rights")
            if h.user["role"] == name:
                raise ApiError(400, "You can't remove admin rights from your own role")
        if old:
            c.execute("UPDATE roles SET label=?, perms=?, idle_minutes=? WHERE name=?", (label, json.dumps(perms), idle, name))
        else:
            c.execute("INSERT INTO roles(name,label,perms,idle_minutes,built_in,sort) VALUES (?,?,?,?,0,60)",
                      (name, label, json.dumps(perms), idle))
        audit(c, h.user["username"], "ROLE_SAVE", {"name": name, "label": label, "perms": perms, "idle_minutes": idle})
    return {"ok": True}


@route("POST", "/api/roles/delete", "admin")
def api_role_delete(h):
    name = clean(h.body.get("name"), 30)
    with DB.tx() as c:
        r = c.execute("SELECT * FROM roles WHERE name=?", (name,)).fetchone()
        if not r:
            raise ApiError(404, "No such role")
        if r["built_in"]:
            raise ApiError(400, "Built-in roles can be changed but not deleted")
        if c.execute("SELECT COUNT(*) FROM users WHERE role=?", (name,)).fetchone()[0]:
            raise ApiError(400, "Move the people in this role to another role first")
        c.execute("DELETE FROM roles WHERE name=?", (name,))
        audit(c, h.user["username"], "ROLE_DELETE", {"name": name})
    return {"ok": True}


@route("GET", "/api/settings", "admin")
def api_settings(h):
    return [{"key": k, "value": setting(k), "type": t, "label": l} for k, (_, t, l) in EDITABLE_SETTINGS.items()]


@route("POST", "/api/settings", "admin")
def api_settings_save(h):
    vals = {}
    for k, v in (h.body or {}).items():
        if k not in EDITABLE_SETTINGS:
            continue
        typ = EDITABLE_SETTINGS[k][1]
        if typ == "bool":
            v = bool(v) and v not in ("0", "false", "False")
        elif typ == "int":
            v = int(num(v, EDITABLE_SETTINGS[k][2]))
            if v < 0:
                raise ApiError(400, f"{EDITABLE_SETTINGS[k][2]} can't be negative")
        elif typ == "money":
            v = num(v, EDITABLE_SETTINGS[k][2])
        else:
            v = clean(v, 60) or EDITABLE_SETTINGS[k][0]
        vals[k] = v
    with DB.tx() as c:
        for k, v in vals.items():
            c.execute("INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                      (k, json.dumps(v)))
        audit(c, h.user["username"], "SETTINGS", vals)
    load_settings()
    return api_settings(h)


# --------------------------------------------------------------------------
# Reports
# --------------------------------------------------------------------------
@route("GET", "/api/dashboard", "login")
def api_dashboard(h):
    k = DB.one(f"""SELECT COUNT(*) AS tools, SUM(on_hand*unit_price) AS value,
                          SUM(CASE WHEN to_order>0 THEN 1 ELSE 0 END) AS below_min,
                          SUM(CASE WHEN on_hand<=0 THEN 1 ELSE 0 END) AS empty
                   FROM ({STOCK_SELECT} WHERE t.active=1)""")
    k["open_orders"] = DB.one("SELECT COUNT(*) AS n FROM order_lines WHERE status IN ('REQUESTED','QUOTED','APPROVED','ORDERED','PARTIAL')")["n"]
    k["awaiting_quote"] = DB.one("SELECT COUNT(*) AS n FROM order_lines WHERE status='REQUESTED'")["n"]
    for label, days in (("today", 0), ("week", 7), ("month", 30)):
        r = DB.one("""SELECT COUNT(*) AS n, COALESCE(SUM(-qty*COALESCE(unit_price,0)),0) AS v FROM movements
                      WHERE kind='OUT' AND ts >= date('now','localtime', ?)""", (f"-{days} days",))
        k[f"out_{label}"], k[f"out_{label}_value"] = r["n"], r["v"]
    weekly = DB.q("""SELECT strftime('%Y-%W', ts) AS wk, MIN(date(ts)) AS start,
                            SUM(-qty) AS qty, ROUND(SUM(-qty*COALESCE(unit_price,0)),2) AS value
                     FROM movements WHERE kind='OUT' AND ts >= date('now','localtime','-84 days')
                     GROUP BY wk ORDER BY wk""")
    top = DB.q("""SELECT m.bin, t.name, t.location, SUM(-m.qty) AS qty, ROUND(SUM(-m.qty*COALESCE(m.unit_price,0)),2) AS value
                  FROM movements m JOIN tools t ON t.bin=m.bin
                  WHERE m.kind='OUT' AND m.ts >= date('now','localtime','-90 days')
                  GROUP BY m.bin ORDER BY value DESC LIMIT 10""")
    users = DB.q("""SELECT m.username, COUNT(*) AS n, ROUND(SUM(-m.qty*COALESCE(m.unit_price,0)),2) AS value
                    FROM movements m WHERE m.kind='OUT' AND m.ts >= date('now','localtime','-30 days')
                    GROUP BY m.username ORDER BY value DESC LIMIT 10""")
    recent = DB.q("""SELECT m.id, m.ts, m.kind, m.qty, m.bin, t.name, m.username, m.job_card
                     FROM movements m JOIN tools t ON t.bin=m.bin ORDER BY m.id DESC LIMIT 12""")
    return {"kpi": k, "weekly": weekly, "top": top, "users": users, "recent": recent}


@route("GET", "/api/report/usage", "view_reports")
def api_report_usage(h):
    """Tools used per job card or per PO (replaces the PCC and PO sheets)."""
    by = h.query.get("by", "job")
    col = {"job": "job_card", "po": "po", "user": "username", "bin": "bin"}.get(by)
    if not col:
        raise ApiError(400, "bad report")
    val = (h.query.get("value") or "").strip()
    if not val:
        raise ApiError(400, "Enter a value to search")
    rows = DB.q(f"""SELECT m.id, m.ts, m.bin, t.location, t.barcode, t.name, t.manufacturer, -m.qty AS qty,
                          m.job_card, m.po, m.username, m.unit_price,
                          ROUND(-m.qty*COALESCE(m.unit_price,0),2) AS total
                   FROM movements m JOIN tools t ON t.bin=m.bin
                   WHERE m.kind IN ('OUT','RETURN','REVERSAL') AND m.{col} = ?
                   ORDER BY m.ts""", (val,))
    rows = [r for r in rows if r["qty"]]
    if h.query.get("format") == "csv":
        return h.csv_response(rows, f"usage-{by}-{re.sub(r'[^A-Za-z0-9_-]', '_', val)}.csv")
    return {"rows": rows, "total": round(sum(r["total"] or 0 for r in rows), 2),
            "qty": sum(r["qty"] or 0 for r in rows)}


@route("GET", "/api/report/monthly", "monthly_report")
def api_report_monthly(h):
    """Auditor stock movement report for a month, built straight from the ledger."""
    try:
        y, mth = int(h.query.get("year")), int(h.query.get("month"))
        start = datetime(y, mth, 1)
    except (TypeError, ValueError):
        raise ApiError(400, "Choose a year and month")
    end = datetime(y + (mth == 12), mth % 12 + 1, 1)
    s, e = start.strftime("%Y-%m-%d %H:%M:%S"), end.strftime("%Y-%m-%d %H:%M:%S")
    rows = DB.q("""SELECT t.bin, t.name, t.location, t.supplier,
             COALESCE(SUM(CASE WHEN m.ts < ? THEN m.qty END),0) AS opening,
             COALESCE(SUM(CASE WHEN m.ts >= ? AND m.ts < ? AND m.kind IN ('IN','OPENING') THEN m.qty END),0) AS received,
             COALESCE(SUM(CASE WHEN m.ts >= ? AND m.ts < ? AND m.kind = 'OUT' THEN -m.qty END),0) AS issued,
             COALESCE(SUM(CASE WHEN m.ts >= ? AND m.ts < ? AND m.kind IN ('RETURN','STOCKTAKE','ADJUST','REVERSAL') THEN m.qty END),0) AS adjusted,
             COALESCE(SUM(CASE WHEN m.ts < ? THEN m.qty END),0) AS closing,
             COALESCE(SUM(CASE WHEN m.ts >= ? AND m.ts < ? AND m.kind='OUT' THEN -m.qty*COALESCE(m.unit_price,0) END),0) AS issued_value
           FROM tools t LEFT JOIN movements m ON m.bin=t.bin
           GROUP BY t.bin
           HAVING opening<>0 OR received<>0 OR issued<>0 OR adjusted<>0 OR closing<>0
           ORDER BY t.bin""", (s, s, e, s, e, s, e, e, s, e))
    prices = {r["bin"]: r["unit_price"] for r in DB.q("SELECT bin, unit_price FROM v_stock")}
    for r in rows:
        r["unit_price"] = round(prices.get(r["bin"]) or 0, 2)
        r["closing_value"] = round(r["closing"] * r["unit_price"], 2)
        r["issued_value"] = round(r["issued_value"], 2)
    if h.query.get("movers_only") == "1":
        rows = [r for r in rows if r["received"] or r["issued"] or r["adjusted"]]
    if h.query.get("format") == "csv":
        return h.csv_response(rows, f"stock-report-{y}-{mth:02d}.csv")
    tot = {k: round(sum(r[k] for r in rows), 2) for k in ("opening", "received", "issued", "adjusted", "closing",
                                                          "issued_value", "closing_value")}
    return {"rows": rows, "totals": tot, "month": start.strftime("%B %Y")}


# --------------------------------------------------------------------------
# Admin
# --------------------------------------------------------------------------
@route("GET", "/api/users", "admin")
def api_users(h):
    return DB.q("""SELECT u.username, u.display_name, u.role, u.active, u.must_change_pin, u.created_at,
                          (u.pin_hash IS NOT NULL) AS has_pin,
                          u.emp_no,
                          (SELECT MAX(ts) FROM login_log l WHERE l.username=u.username) AS last_login
                   FROM users u ORDER BY u.active DESC, u.display_name""")


@route("POST", "/api/users", "admin")
def api_user_save(h):
    b = h.body
    u = clean(b.get("username"), 40)
    if not u or not re.fullmatch(r"[A-Za-z0-9_.\-]+", u):
        raise ApiError(400, "Username: letters and numbers only")
    roles = {r["name"]: json.loads(r["perms"]) for r in DB.q("SELECT name, perms FROM roles")}
    role = b.get("role") if b.get("role") in roles else "User"
    pin = str(b.get("pin") or "")
    if pin and not re.fullmatch(r"\d{4,8}", pin):
        raise ApiError(400, "PIN must be 4 to 8 digits")
    with DB.tx() as c:
        ex = c.execute("SELECT * FROM users WHERE username=?", (u,)).fetchone()
        if ex:
            if u.lower() == h.user["username"].lower() and ("admin" not in roles[role] or not b.get("active", True)):
                raise ApiError(400, "You can't remove your own admin rights")
            c.execute("UPDATE users SET display_name=?, role=?, active=? WHERE username=?",
                      (clean(b.get("display_name"), 60) or ex["display_name"], role, 1 if b.get("active", True) else 0, u))
        else:
            if not pin:
                raise ApiError(400, "Give the new user a starting PIN")
            c.execute("INSERT INTO users(username,display_name,role) VALUES (?,?,?)",
                      (u, clean(b.get("display_name"), 60) or u, role))
        if "emp_no" in b:
            emp = clean(b.get("emp_no"), 20) or None
            if emp:
                other = c.execute("SELECT username FROM users WHERE emp_no=? COLLATE NOCASE AND username<>? COLLATE NOCASE", (emp, u)).fetchone()
                if other:
                    raise ApiError(409, f"Employee number {emp} is already linked to {other['username']}")
            c.execute("UPDATE users SET emp_no=? WHERE username=?", (emp, u))
        if pin:
            salt, hsh = hash_pin(pin)
            c.execute("UPDATE users SET pin_salt=?, pin_hash=?, must_change_pin=? WHERE username=?",
                      (salt, hsh, 1 if b.get("must_change_pin", True) else 0, u))
        if not b.get("active", True):
            c.execute("DELETE FROM sessions WHERE username=?", (u,))
        audit(c, h.user["username"], "USER_SAVE", {"username": u, "role": role, "active": b.get("active", True),
                                                    "pin_reset": bool(pin)})
    return {"ok": True}


@route("GET", "/api/links/check", "add_tools")
def api_links_check(h):
    return DB.q("""SELECT bin, name, manufacturer, barcode, web_link, link_status, link_note FROM tools
                   WHERE link_status IN ('check','fixed') AND active=1 ORDER BY link_status, bin""")


@route("GET", "/api/audit", "admin")
def api_audit(h):
    return DB.q("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", (min(int(h.query.get("limit") or 300), 5000),))


@route("GET", "/api/logins", "admin")
def api_logins(h):
    return DB.q("SELECT * FROM login_log ORDER BY ts DESC LIMIT 300")


@route("GET", "/api/system", "admin")
def api_system(h):
    files = sorted((f for f in os.listdir(CFG["backup_dir"]) if f.endswith(".db")), reverse=True)
    counts = {t: DB.one(f"SELECT COUNT(*) AS n FROM {t}")["n"] for t in
              ("tools", "movements", "price_history", "order_lines", "users", "login_log", "audit_log", "excel_archive")}
    meta = {r["key"]: r["value"] for r in DB.q("SELECT * FROM meta")}
    try:
        meta["version"] = open(os.path.join(HERE, "VERSION")).read().strip()
    except OSError:
        pass
    return {"backups": [{"name": f, "size": os.path.getsize(os.path.join(CFG["backup_dir"], f))} for f in files[:80]],
            "backup_dir": CFG["backup_dir"], "counts": counts, "meta": meta,
            "db_size": os.path.getsize(CFG["database"]), "integrity": DB.integrity_ok()}


@route("POST", "/api/backup", "admin")
def api_backup(h):
    name = make_backup("manual")
    with DB.tx() as c:
        audit(c, h.user["username"], "BACKUP", {"file": name})
    return {"ok": True, "name": name}


@route("GET", "/api/backups/([A-Za-z0-9_.\\-]+\\.db)", "admin")
def api_backup_download(h, name):
    path = os.path.join(CFG["backup_dir"], name)
    if not os.path.isfile(path):
        raise ApiError(404, "No such backup")
    with open(path, "rb") as fh:
        data = fh.read()
    h._send(200, data, "application/octet-stream", {"Content-Disposition": f'attachment; filename="{name}"'})


@route("GET", "/api/export/(tools|movements|order_lines|price_history|users|login_log|audit_log|excel_archive)\\.csv", "admin")
def api_export(h, table):
    if table == "users":
        rows = DB.q("SELECT username, display_name, role, active, created_at FROM users")
    else:
        rows = DB.q(f"SELECT * FROM {table}")
    return h.csv_response(rows, f"{table}.csv")


# --------------------------------------------------------------------------
def main():
    if not DB.integrity_ok():
        print("WARNING: database integrity check failed - restore the latest backup from", CFG["backup_dir"])
    n_users = DB.one("SELECT COUNT(*) AS n FROM users")["n"]
    if n_users == 0:
        salt, hsh = hash_pin("1234")
        with DB.tx() as c:
            c.execute("INSERT INTO users(username,display_name,role,pin_salt,pin_hash,must_change_pin) VALUES ('admin','Admin','Admin',?,?,1)",
                      (salt, hsh))
        print("No users found - created user 'admin' with PIN 1234 (you'll be asked to change it).")
    threading.Thread(target=backup_loop, daemon=True).start()
    srv = ThreadingHTTPServer((CFG["host"], int(CFG["port"])), Handler)
    srv.daemon_threads = True
    print(f"{setting('shop_name')} running on http://localhost:{CFG['port']}  (database: {CFG['database']})")
    print("Press Ctrl+C to stop.")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
        try:
            make_backup("shutdown")
        except Exception:
            pass


if __name__ == "__main__":
    main()
