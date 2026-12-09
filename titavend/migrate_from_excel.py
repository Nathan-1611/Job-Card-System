"""Import a TitaVend Excel workbook (.xlsm) into the TitaVend database.

Usage (from the TitaVend folder):
    python migrate_from_excel.py "U:\\1 TitaVend-Orders\\TitaVend_Main.xlsm"

* The Excel file is only READ, never changed.
* Refuses to run if the database already holds web transactions, so live data
  can't be overwritten (use --force only on a fresh test database).
* At the end it checks every bin: stock on hand in the new database must equal
  the "Stock On hand" Excel calculated. Any mismatch is listed and the import is
  rolled back unless --accept-mismatch is given.
"""
import argparse
import json
import os
import re
import sys
from collections import defaultdict
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from db import Database, hash_pin  # noqa: E402
from xlsx_reader import Workbook, excel_date  # noqa: E402

DATE_FORMATS = ["%d-%b-%Y", "%d-%b-%y", "%d/%m/%Y", "%Y-%m-%d", "%d-%m-%Y", "%Y/%m/%d",
                "%d %b %Y", "%Y-%m-%d %H:%M:%S", "%d/%m/%Y %H:%M"]


def norm_bin(v):
    if v is None:
        return None
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    s = str(v).strip()
    if s in ("", "0", "None") or s.lower() == "bin":
        return None
    return s


def txt(v):
    if v is None:
        return None
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    s = str(v).strip()
    return s or None


def num(v, default=None):
    if v is None or v == "":
        return default
    if isinstance(v, bool):
        return default
    try:
        return float(v)
    except (TypeError, ValueError):
        s = str(v).replace("R", "").replace(",", "").strip()
        try:
            return float(s)
        except ValueError:
            return default


def to_ts(v):
    """Excel date (serial or text) -> 'YYYY-MM-DD HH:MM:SS' or None."""
    if v is None or v == "":
        return None
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        d = excel_date(v)
        return d.strftime("%Y-%m-%d %H:%M:%S") if d else None
    s = str(v).strip()
    for f in DATE_FORMATS:
        try:
            return datetime.strptime(s, f).strftime("%Y-%m-%d %H:%M:%S")
        except ValueError:
            pass
    return None


def jsonable(v):
    if isinstance(v, float) and v.is_integer():
        return int(v)
    return v


def _is_empty(path):
    """True when the database has no tools, stock movements, orders or users (a fresh install)."""
    import sqlite3
    try:
        con = sqlite3.connect("file:" + path + "?mode=ro", uri=True)
        n = 0
        for t in ("tools", "movements", "order_lines", "users"):
            try:
                n += con.execute("SELECT COUNT(*) FROM " + t).fetchone()[0]
            except sqlite3.Error:
                pass
        con.close()
        return n == 0
    except sqlite3.Error:
        return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("xlsm")
    ap.add_argument("--db", default=os.path.join(HERE, "data", "titavend.db"))
    ap.add_argument("--images", default=os.path.join(HERE, "data", "images"))
    ap.add_argument("--force", action="store_true", help="wipe an existing database first (TEST ONLY)")
    ap.add_argument("--accept-mismatch", action="store_true")
    ap.add_argument("--no-cleanup", action="store_true", help="skip the link fixes and grooving tidy-up")
    args = ap.parse_args()

    if os.path.exists(args.db) and not args.force and _is_empty(args.db):
        # a fresh install creates an empty database: replacing that loses nothing
        print("Replacing the empty database made by the installer.")
        args.force = True
    if os.path.exists(args.db):
        if not args.force:
            print("A database already exists at", args.db)
            print("Refusing to overwrite it. Move it away first, or use --force on a TEST copy.")
            return 2
        for ext in ("", "-wal", "-shm"):
            if os.path.exists(args.db + ext):
                os.remove(args.db + ext)

    print("Reading", args.xlsm)
    wb = Workbook(args.xlsm)
    db = Database(args.db)
    os.makedirs(args.images, exist_ok=True)
    report = defaultdict(int)
    warnings = []

    with db.tx() as c:
        # ---------------- archive every sheet verbatim ----------------
        for sheet in wb.sheets:
            if sheet == "Users":   # holds plain-text PINs: never copied
                continue
            for rno, cells in wb.rows(sheet):
                data = {str(k): jsonable(v) for k, v in cells.items()}
                c.execute("INSERT INTO excel_archive(sheet,row_no,data) VALUES (?,?,?)",
                          (sheet, rno, json.dumps(data, ensure_ascii=False, default=str)))
                report["archive_rows"] += 1

        # ---------------- Stock sheet (min/max/BF/consignment) ----------------
        stock = {}
        for rno, cl in wb.rows("Stock"):
            if rno == 1:
                continue
            b = norm_bin(cl.get(1))
            if not b:
                continue
            stock[b] = dict(row=rno, bf=num(cl.get(2), 0), max=num(cl.get(3), 0), min=num(cl.get(4), 0),
                            soh=num(cl.get(8), 0), location=txt(cl.get(10)), consignment=num(cl.get(11), 0),
                            cons_location=txt(cl.get(14)), notes=txt(cl.get(15)), name=txt(cl.get(16)),
                            type=txt(cl.get(17)), size=txt(cl.get(18)), desc=txt(cl.get(19)),
                            price=num(cl.get(21)))

        # ---------------- DATA sheet = tool catalogue ----------------
        price_sheet = {}
        if "Price" in wb.sheets:
            for rno, cl in wb.rows("Price"):
                b = norm_bin(cl.get(1))
                if rno > 1 and b and num(cl.get(2)) is not None:
                    price_sheet[b] = num(cl.get(2))

        tools = {}
        header_row = None
        img_written = {}
        for rno, cl in wb.rows("DATA", with_meta=True):
            vals = {k: v[0] for k, v in cl.items()}
            if header_row is None:
                if str(vals.get(2, "")).strip().lower() == "bin" and str(vals.get(5, "")).strip().lower() == "tool name":
                    header_row = rno
                continue
            b = norm_bin(vals.get(2))
            if not b:
                continue
            if b in tools:
                warnings.append(f"DATA row {rno}: duplicate bin {b} (kept first row {tools[b]['row']})")
                continue
            image = None
            pic = cl.get(21)
            if pic and pic[1]:
                zpath = wb.picture_for_vm(pic[1])
                if zpath:
                    # one file per distinct picture (many bins share the same photo)
                    fname = "xl_" + re.sub(r"[^A-Za-z0-9_.-]", "_", os.path.basename(zpath))
                    if fname not in img_written:
                        with open(os.path.join(args.images, fname), "wb") as fh:
                            fh.write(wb.read_bytes(zpath))
                    img_written[fname] = zpath
                    image = fname
            st = stock.get(b, {})
            tools[b] = dict(
                row=rno, bin=b, location=txt(vals.get(3)) or st.get("location"), barcode=txt(vals.get(4)),
                name=txt(vals.get(5)) or st.get("name") or f"Bin {b}", type=txt(vals.get(6)),
                section=txt(vals.get(7)), size=txt(vals.get(8)), description=txt(vals.get(9)),
                manufacturer=txt(vals.get(10)), material=txt(vals.get(11)), supplier=txt(vals.get(12)),
                consignment=st.get("consignment", num(vals.get(13), 0)) or 0,
                max_stock=st.get("max", num(vals.get(14), 0)) or 0, min_stock=st.get("min", num(vals.get(15), 0)) or 0,
                web_link=txt(vals.get(20)), cons_location=txt(vals.get(22)) or st.get("cons_location"),
                drawer=txt(vals.get(23)), list_price=price_sheet.get(b, num(vals.get(25))),
                image=image, notes=st.get("notes"))
        # tools that exist only on the Stock sheet
        for b, st in stock.items():
            if b not in tools:
                warnings.append(f"Bin {b} is on the Stock sheet but not in DATA - imported from Stock")
                tools[b] = dict(row=None, bin=b, location=st.get("location"), barcode=None,
                                name=st.get("name") or f"Bin {b}", type=st.get("type"), section=None,
                                size=st.get("size"), description=st.get("desc"), manufacturer=None,
                                material=None, supplier=None, consignment=st.get("consignment") or 0,
                                max_stock=st.get("max") or 0, min_stock=st.get("min") or 0, web_link=None,
                                cons_location=st.get("cons_location"), drawer=None,
                                list_price=price_sheet.get(b, st.get("price")), image=None, notes=st.get("notes"))

        def ensure_tool(b, where):
            if b not in tools:
                warnings.append(f"{where}: bin {b} is not in the catalogue - created as inactive placeholder")
                tools[b] = dict(row=None, bin=b, location=None, barcode=None, name=f"UNKNOWN BIN {b}", type=None,
                                section=None, size=None, description=None, manufacturer=None, material=None,
                                supplier=None, consignment=0, max_stock=0, min_stock=0, web_link=None,
                                cons_location=None, drawer=None, list_price=None, image=None, notes=None,
                                inactive=True)
                insert_tool(tools[b])

        def insert_tool(t):
            drawer = t.get("drawer")
            loc = t.get("location") or ""
            if re.match(r"^\d[A-Z]", loc):   # drawer letter always follows the location (Excel: =MID(Location,2,1))
                drawer = loc[1]
            c.execute("""INSERT INTO tools(bin,location,drawer,barcode,name,type,section,size,description,
                         manufacturer,material,supplier,consignment,cons_location,min_stock,max_stock,list_price,
                         web_link,image,notes,active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                      (t["bin"], t["location"], drawer, t["barcode"], t["name"], t["type"], t["section"], t["size"],
                       t["description"], t["manufacturer"], t["material"], t["supplier"], t["consignment"] or 0,
                       t["cons_location"], t["min_stock"] or 0, t["max_stock"] or 0, t["list_price"], t["web_link"],
                       t["image"], t["notes"], 0 if t.get("inactive") else 1))
            report["tools"] += 1

        for t in list(tools.values()):
            insert_tool(t)
        report["tool_images"] = sum(1 for t in tools.values() if t.get("image"))

        # ---------------- users ----------------
        if "Users" in wb.sheets:
            for rno, cl in wb.rows("Users"):
                if rno < 3:
                    continue
                u = txt(cl.get(4))
                if not u or u.lower() == "username":
                    continue
                role = (txt(cl.get(7)) or "User").strip().title()
                role = {"Admin": "Admin", "Sup": "Sup", "User": "User"}.get(role, "User")
                pin = txt(cl.get(5))
                salt, h = hash_pin(pin) if pin else (None, None)
                c.execute("""INSERT OR IGNORE INTO users(username,display_name,role,pin_salt,pin_hash,must_change_pin)
                             VALUES (?,?,?,?,?,?)""", (u, txt(cl.get(6)) or u, role, salt, h, 0 if pin else 1))
                report["users"] += 1

        # ---------------- ledger: opening balances ----------------
        for b, st in stock.items():
            if st["bf"]:
                c.execute("""INSERT INTO movements(ts,bin,kind,qty,username,note,source)
                             VALUES ('2024-01-01 00:00:00',?,'OPENING',?,'excel','Brought forward (BF) from Excel',?)""",
                          (b, st["bf"], f"excel:Stock!{st['row']}"))
                report["mov_opening"] += 1

        # ---------------- ledger: Stock IN ----------------
        undated = 0
        for rno, cl in wb.rows("Stock IN"):
            if rno == 1:
                continue
            b = norm_bin(cl.get(1))
            q = num(cl.get(6))
            price = num(cl.get(10))
            ts = to_ts(cl.get(8))
            if b and price is not None:
                ensure_tool(b, f"Stock IN row {rno}")
                c.execute("INSERT INTO price_history(ts,bin,price,username,source) VALUES (?,?,?,?,?)",
                          (ts or "2024-01-01 00:00:00", b, price, txt(cl.get(7)), f"excel:Stock IN!{rno}"))
                report["prices"] += 1
            if not b or not q:
                if b and price is not None:
                    report["price_only_rows"] += 1
                elif b or q:
                    warnings.append(f"Stock IN row {rno}: skipped (bin={b}, qty={q})")
                continue
            ensure_tool(b, f"Stock IN row {rno}")
            user = txt(cl.get(7)) or ""
            kind = "IN"
            if user.endswith("StkTk"):
                kind = "STOCKTAKE"
            elif "Ahock" in user or "AdHoc" in user:
                kind = "ADJUST"
            if not ts:
                undated += 1
                ts = "2024-01-01 00:00:00"
            c.execute("""INSERT INTO movements(ts,bin,kind,qty,unit_price,our_po,username,source)
                         VALUES (?,?,?,?,?,?,?,?)""",
                      (ts, b, kind, q, num(cl.get(10)), txt(cl.get(9)), user or None, f"excel:Stock IN!{rno}"))
            report["mov_in"] += 1

        # ---------------- ledger: Stock OUT ----------------
        for rno, cl in wb.rows("Stock OUT"):
            if rno == 1:
                continue
            b = norm_bin(cl.get(1))
            q = num(cl.get(6))
            if not b or not q:
                if b or q:
                    warnings.append(f"Stock OUT row {rno}: skipped (bin={b}, qty={q})")
                continue
            ensure_tool(b, f"Stock OUT row {rno}")
            ts = to_ts(cl.get(10))
            if not ts:
                undated += 1
                ts = "2024-01-01 00:00:00"
            c.execute("""INSERT INTO movements(ts,bin,kind,qty,unit_price,job_card,po,username,source)
                         VALUES (?,?,'OUT',?,?,?,?,?,?)""",
                      (ts, b, -q, num(cl.get(12)), txt(cl.get(7)), txt(cl.get(8)), txt(cl.get(9)),
                       f"excel:Stock OUT!{rno}"))
            report["mov_out"] += 1
        if undated:
            warnings.append(f"{undated} ledger rows had no readable date - dated 2024-01-01")

        # ---------------- orders: OrderHistory ----------------
        for rno, cl in wb.rows("OrderHistory"):
            if rno < 3:
                continue
            b = norm_bin(cl.get(1))
            if not b:
                continue
            ensure_tool(b, f"OrderHistory row {rno}")
            qty = num(cl.get(9), 0)
            rec = num(cl.get(11), 0) or 0
            status = "RECEIVED" if qty and rec >= qty else ("PARTIAL" if rec > 0 else "ORDERED")
            c.execute("""INSERT INTO order_lines(bin,status,qty_requested,requested_at,supplier,qty_to_order,ordered_at,
                         qty_received,last_received_at,notes,source) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                      (b, status, qty, to_ts(cl.get(10)), txt(cl.get(8)), qty, to_ts(cl.get(10)), rec,
                       to_ts(cl.get(12)), "Imported from Excel OrderHistory", f"excel:OrderHistory!{rno}"))
            report["orders_history"] += 1

        # ---------------- orders: ManageQuotes ----------------
        if "ManageQuotes" in wb.sheets:
            for rno, cl in wb.rows("ManageQuotes"):
                if rno < 4:
                    continue
                b = norm_bin(cl.get(1))
                if not b:
                    continue
                ensure_tool(b, f"ManageQuotes row {rno}")
                qty = num(cl.get(9), 0)
                qprice = num(cl.get(11))
                disc = num(cl.get(12))
                to_order = num(cl.get(16))
                order_no = txt(cl.get(21))
                rec = (num(cl.get(22), 0) or 0) + (num(cl.get(25), 0) or 0)
                cancel, place, complete = cl.get(18) is True, cl.get(19) is True, cl.get(27) is True
                if cancel:
                    status = "CANCELLED"
                elif complete:
                    status = "RECEIVED"
                elif rec > 0:
                    status = "PARTIAL"
                elif order_no or to_ts(cl.get(20)):
                    status = "ORDERED"
                elif place:
                    status = "APPROVED"
                elif qprice:
                    status = "QUOTED"
                else:
                    status = "REQUESTED"
                c.execute("""INSERT INTO order_lines(bin,status,qty_requested,requested_at,supplier,quote_price,discount,
                             quote_date,qty_to_order,order_no,ordered_at,qty_received,last_received_at,notes,source)
                             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                          (b, status, qty, to_ts(cl.get(10)), txt(cl.get(8)), qprice, disc, to_ts(cl.get(15)),
                           to_order or (qty if status in ("APPROVED", "ORDERED", "PARTIAL", "RECEIVED") else None),
                           order_no, to_ts(cl.get(20)), rec, to_ts(cl.get(26)) or to_ts(cl.get(23)),
                           "Imported from Excel ManageQuotes", f"excel:ManageQuotes!{rno}"))
                report["orders_quotes"] += 1

        # ---------------- pending single-order basket ----------------
        if "PlaceSingleOrder" in wb.sheets:
            for rno, cl in wb.rows("PlaceSingleOrder"):
                if rno < 4:
                    continue
                b = norm_bin(cl.get(1))
                qty = num(cl.get(9), 0)
                if not b or not qty:
                    continue
                ensure_tool(b, f"PlaceSingleOrder row {rno}")
                c.execute("""INSERT INTO order_lines(bin,status,qty_requested,supplier,notes,source)
                             VALUES (?,?,?,?,?,?)""",
                          (b, "REQUESTED", qty, txt(cl.get(8)),
                           "Was waiting in the Excel single-order list (not yet sent for quote)",
                           f"excel:PlaceSingleOrder!{rno}"))
                report["orders_basket"] += 1

        # dates the tracking screens need, for lines that came from Excel
        c.execute("UPDATE order_lines SET completed_at = COALESCE(last_received_at, ordered_at) WHERE status='RECEIVED' AND completed_at IS NULL")
        c.execute("UPDATE order_lines SET approved_at = ordered_at WHERE ordered_at IS NOT NULL AND approved_at IS NULL")
        c.execute("""UPDATE order_lines SET expected_at = date(ordered_at, '+14 days')
                     WHERE status IN ('ORDERED','PARTIAL') AND ordered_at IS NOT NULL AND expected_at IS NULL""")

        # ---------------- login history ----------------
        if "LoginData" in wb.sheets:
            for rno, cl in wb.rows("LoginData"):
                if rno < 3:
                    continue
                u = txt(cl.get(1))
                ts = to_ts(cl.get(2))
                if u and ts:
                    c.execute("INSERT INTO login_log(ts,username,source) VALUES (?,?,'excel')", (ts, u))
                    report["logins"] += 1

        # ---------------- VERIFY: stock on hand must match Excel ----------------
        mism = []
        for b, st in stock.items():
            got = c.execute("SELECT COALESCE(SUM(qty),0) FROM movements WHERE bin=?", (b,)).fetchone()[0]
            if abs((got or 0) - (st["soh"] or 0)) > 1e-6:
                mism.append((b, st["soh"], got))
        report["bins_checked"] = len(stock)
        report["bins_mismatched"] = len(mism)
        value = c.execute("""SELECT SUM(s.on_hand*s.unit_price) FROM v_stock s""").fetchone()[0]
        excel_value = sum((st["soh"] or 0) * (st["price"] or 0) for st in stock.values())
        if not args.no_cleanup:
            import cleanup
            cl = cleanup.apply(c, "import")
            report.update(cl)
        c.execute("INSERT INTO meta(key,value) VALUES('imported_from',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                  (os.path.basename(args.xlsm),))
        c.execute("INSERT INTO meta(key,value) VALUES('imported_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                  (datetime.now().strftime("%Y-%m-%d %H:%M:%S"),))
        c.execute("INSERT INTO audit_log(username,action,details) VALUES('system','IMPORT_EXCEL',?)",
                  (json.dumps({"file": os.path.basename(args.xlsm), **report}),))

        print("\n=== IMPORT SUMMARY ===")
        for k, v in report.items():
            print(f"  {k:18s} {v}")
        print(f"  stock value (new)  R {value:,.2f}")
        print(f"  stock value (xl)   R {excel_value:,.2f}")
        if warnings:
            print(f"\n{len(warnings)} notes:")
            for w in warnings[:60]:
                print("  -", w)
            if len(warnings) > 60:
                print(f"  ... and {len(warnings)-60} more")
        if mism:
            print("\nSTOCK MISMATCHES (bin, excel, new):")
            for m in mism[:50]:
                print("  ", m)
            if not args.accept_mismatch:
                raise SystemExit("Import rolled back because stock did not match. Nothing was saved.")
        print("\nOK - every bin's stock on hand matches Excel." if not mism else "\nImported WITH mismatches (accepted).")
    with open(os.path.join(os.path.dirname(args.db), "import_report.txt"), "w", encoding="utf-8") as fh:
        fh.write(json.dumps(report, indent=2) + "\n\n" + "\n".join(warnings))
    return 0


if __name__ == "__main__":
    sys.exit(main())
