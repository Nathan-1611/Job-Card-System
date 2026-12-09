"""Data clean-up rules applied after importing from Excel.

1. fix_links      - repairs supplier web links that point at the wrong item
2. tidy_grooving  - puts every grooving / parting insert into one Type with a
                    consistent Section (application + profile) and Size (width,
                    corner radius, angle) so they can be filtered and sorted.

Tool names (supplier ordering codes) and barcodes are NEVER changed.
Every change is written to the audit log with the old and new value, and the
original Excel row stays in excel_archive, so all of it can be undone.

Run on an existing database:   python cleanup.py            (shows the plan)
                               python cleanup.py --apply    (writes it)
"""
import json
import os
import re
import sys
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

# Links checked by hand against the supplier's own catalogue page (Dec 2026).
# key: bin -> (status, note). status 'check' = known wrong/dead, left for a person to fix.
CHECKED = {
    "11036": ("check", "ISCAR page for this catalogue number no longer exists"),
    "11180": ("ok", "Link verified; barcode 6402374 differs from catalogue no. 6411173 - check the barcode"),
    "11398": ("check", "Link opens APCR 140530R-P (wrong size); ISCAR needs a family number to link 5603289"),
    "11931": ("check", "Link opens grade IC08; name has no grade - confirm which grade is stocked"),
}


def _norm(s):
    return re.sub(r"[^A-Z0-9]", "", str(s or "").upper())


def _guehring_code(name):
    m = re.search(r"(\d{3,4})-(\d+)\.(\d{3})", str(name or ""))
    if not m:
        return None
    s, a, b = m.groups()
    return "90" + s.zfill(4) + str(int(a) * 1000 + int(b)).zfill(6) + "0"


def _sandvik_url(name):
    """Sandvik ordering code + grade, padded the way their own links are (grade at column 21)."""
    m = re.match(r"^\s*(.+?)\s+(\d{4}|H13A|S05F|GC\d{4})\s*$", str(name or ""))
    if not m:
        return None
    code, grade = m.groups()
    padded = code.ljust(20) + grade
    return "https://www.sandvik.coromant.com/en-us/product-details?c=" + urllib.parse.quote(padded)


def plan_links(con):
    """Return list of (bin, old_url, new_url_or_None, status, reason)."""
    out = []
    rows = con.execute("SELECT bin, name, barcode, web_link, type FROM tools").fetchall()
    for b, name, bc, url, typ in rows:
        if not url:
            continue
        if re.fullmatch(r"\s*\d+(\.\d+)?\s*", url):
            # Excel rows 11838-11842: Max/Min were pasted one column too far right,
            # so the Web Link cell holds the Max stock number. Clear it.
            out.append((b, url, "", "check", f"Excel link cell held the number {url.strip()} (Max/Min pasted one "
                                             "column to the right) - cleared, add the real link"))
            continue
        if not re.match(r"^https?://", url.strip(), re.I):
            out.append((b, url, "", "check", f"'{url.strip()}' is not a web address - cleared"))
            continue
        url = url.strip()
        dom = urllib.parse.urlparse(url).netloc.lower()
        digits = re.sub(r"\D", "", str(bc or ""))
        if b in CHECKED:
            st, why = CHECKED[b]
            out.append((b, url, None, st, why))
            continue
        if "secotools" in dom and len(digits) == 14:
            m = re.search(r"p_(\d{8})", url)
            art = digits[5:8] + digits[:5]
            if m and m.group(1) != art:
                out.append((b, url, f"https://www.secotools.com/article/p_{art}", "fixed",
                            f"Seco article {m.group(1)} did not match barcode {digits}"))
        elif "iscar.com" in dom and "Item.aspx" in url:
            m = re.search(r"cat=(\d+)", url)
            catno = digits.lstrip("0")
            if m and catno and len(catno) == 7 and m.group(1) != catno and m.group(1)[:3] == catno[:3]:
                # same product family, link pointed at a neighbouring grade (verified on the ISCAR site)
                out.append((b, url, url.replace("cat=" + m.group(1), "cat=" + catno), "fixed",
                            f"ISCAR link was catalogue no. {m.group(1)} (another grade); barcode is {catno}"))
            elif m and catno and m.group(1) != catno and (typ or "").upper() == "TOOL SPARES":
                pass  # spares link to the holder they fit (checked on the ISCAR site) - fine
            elif m and catno and m.group(1) != catno:
                out.append((b, url, None, "check", f"ISCAR link {m.group(1)} differs from barcode {catno}"))
        elif "guehring" in dom:
            g = _guehring_code(name)
            m = re.search(r"tools/(\d{13})", url)
            if g and m and m.group(1)[:12] != g[:12]:
                out.append((b, url, f"https://webnavigator.guehring.de/en/tools/{g}", "fixed",
                            f"Guehring article {m.group(1)} did not match {name}"))
            elif g and m and "/de/" in url:
                out.append((b, url, url.replace("/de/", "/en/"), "fixed", "German page -> English page"))
        elif "sandvik" in dom:
            m = re.search(r"[?&]c=([^&]+)", urllib.parse.unquote(url))
            if m:
                code, nm = _norm(m.group(1)), _norm(name)
                ok = code[:max(6, len(code) - 4)] in nm or nm[:max(6, len(nm) - 4)] in code
                if not ok and (typ or "").upper() == "TOOL SPARES":
                    pass  # spares link to the holder they fit
                elif not ok:
                    new = _sandvik_url(name)
                    if new and re.match(r"^\s*(\d{3}R|N\d|DNMG|QI-|QD-|CXS|MA)", str(name)):
                        out.append((b, url, new, "fixed", f"Sandvik link was for {m.group(1).strip()}"))
                    else:
                        out.append((b, url, None, "check", f"Sandvik link is for {m.group(1).strip()}"))
    return out


# ---------------------------------------------------------------- grooving
GROOVE_TYPES = {"GROOVING INSERTS", "GROOVING INSERT", "GROOVING INT INSERTS", "GROOVING EXT INSERTS",
                "FACE GROOVING INSERTS", "PART-GROOVE INSERTS", "PARTING INSERTS"}
NEW_TYPE = "GROOVING INSERTS"


def _f(x):
    return float(str(x).replace(",", "."))


def _width(size, desc, name):
    for src in (size, desc):
        m = re.search(r"(\d+(?:[.,]\d+)?)", str(src or ""))
        if m:
            return _f(m.group(1))
    return None


def _radius(size, desc, full, width):
    if full and width:
        return width / 2
    for src in (desc, size):
        m = re.search(r"R\s?(\d+(?:[.,]\d+)?)", str(src or "").upper())
        if m:
            return _f(m.group(1))
    return None


def groove_row(t):
    """Return new (type, section, size) for a grooving tool, or None if not one."""
    typ = (t["type"] or "").strip().upper()
    if typ not in GROOVE_TYPES:
        return None
    if re.search(r"-MT-", t["name"] or ""):
        return None  # GIQR ..-MT- is a multi-tooth THREADING insert filed under grooving - left alone
    sec = (t["section"] or "").upper()
    desc = (t["description"] or "").upper()
    size = t["size"] or ""
    blob = " ".join([typ, sec, desc])
    full = bool(re.search(r"FULL\s*RAD|FULL\s*ROUND|^FULL RADIUS$", blob)) or sec == "FULL RADIUS"
    angle = re.search(r"(\d+)\s*°", size + " " + desc)
    # application
    if "INT. & EXT. & FACE" in desc:
        app = "INT/EXT/FACE"
    elif "FACE" in typ or sec == "FACE" or "FACE" in desc:
        app = "FACE"
    elif "PART" in typ or "PART" in sec or "PARTING" in desc or "PART OFF" in desc:
        app = "PART-OFF"
    elif "INT. & EXT" in desc or "INT & EXT" in desc:
        app = "INT/EXT"
    elif "INT" in typ or re.search(r"\bINT\b|INT\.", desc):
        app = "INT"
    elif "EXT" in typ or "EXT" in desc:
        app = "EXT"
    else:
        app = "EXT"  # CoroCut 1-2 / Vargus style general grooving, mounted in external holders here
    if "MANUAL" in sec:
        app = "PART-OFF"
    profile = "FULL RADIUS" if full else ("ANGLED" if angle else "SQUARE")
    if app == "PART-OFF" and profile == "SQUARE":
        profile = ""
    section = app + (" - " + profile if profile else "")
    w = _width(size, desc, t["name"])
    r = _radius(size, desc, full, w)
    if w and r and not full and abs(r - w / 2) < 0.02:   # corner radius = half the width -> full radius
        section = section.replace("SQUARE", "FULL RADIUS")
    new_size = (f"W{_n(w)}" if w is not None else size.strip())
    if r is not None:
        new_size += f" R{_n(r)}"
    if angle:
        new_size += f" {angle.group(1)}°"
    if sec in ("LEFT", "LEFT HAND"):
        new_size += " LH"
    elif sec in ("RIGHT", "RIGHT HAND"):
        new_size += " RH"
    return NEW_TYPE, section, new_size


def _n(x):
    s = f"{x:.3f}".rstrip("0")
    return s + "0" * max(0, 2 - len(s.split(".")[1]))


def plan_grooving(con):
    out = []
    con.row_factory = None
    cols = ["bin", "name", "type", "section", "size", "description"]
    for row in con.execute("SELECT bin, name, type, section, size, description FROM tools"):
        t = dict(zip(cols, row))
        new = groove_row(t)
        if new and (new[0], new[1], new[2]) != (t["type"], t["section"], t["size"]):
            out.append((t, new))
        elif (t["type"] or "") == "BORING BAR MICRO" and (t["section"] or "").upper() in ("GROVING", "FACE GROVING"):
            out.append((t, (t["type"], (t["section"] or "").upper().replace("GROVING", "GROOVING"), t["size"])))
    return out


def apply(con, user="system"):
    """Apply both clean-ups inside the caller's transaction. Returns a summary dict."""
    links = plan_links(con)
    nfix = ncheck = 0
    for b, old, new, st, why in links:
        if new is not None:
            con.execute("UPDATE tools SET web_link=?, link_status=?, link_note=? WHERE bin=?",
                        (new or None, "fixed" if new else "check", why, b))
            nfix += bool(new)
            ncheck += not new
        else:
            con.execute("UPDATE tools SET link_status=?, link_note=? WHERE bin=?", (st, why, b))
            ncheck += st == "check"
        con.execute("INSERT INTO audit_log(username,action,details) VALUES (?,?,?)",
                    (user, "LINK_FIX" if new is not None else "LINK_FLAG",
                     json.dumps({"bin": b, "old": old, "new": new, "status": st, "reason": why})))
    groove = plan_grooving(con)
    for t, (typ, sec, size) in groove:
        con.execute("UPDATE tools SET type=?, section=?, size=? WHERE bin=?", (typ, sec, size, t["bin"]))
        con.execute("INSERT INTO audit_log(username,action,details) VALUES (?,?,?)",
                    (user, "GROOVING_TIDY", json.dumps({"bin": t["bin"], "old": [t["type"], t["section"], t["size"]],
                                                        "new": [typ, sec, size]}, ensure_ascii=False)))
    return {"links_fixed": nfix, "links_to_check": ncheck, "grooving_renamed": len(groove)}


if __name__ == "__main__":
    import sqlite3
    from db import Database
    db = Database(os.path.join(HERE, "data", "titavend.db"))
    con = db.con
    for b, old, new, st, why in plan_links(con):
        print(f"LINK {b:6} {st:6} {why}\n        old {old}\n        new {new or '-'}")
    for t, new in plan_grooving(con):
        print(f"GROOVE {t['bin']} {t['name'][:30]:30} | {t['type']} / {t['section']} / {t['size']}  ->  {new[1]} / {new[2]}")
    if "--apply" in sys.argv:
        with db.tx() as c:
            print(apply(c, "cleanup"))
