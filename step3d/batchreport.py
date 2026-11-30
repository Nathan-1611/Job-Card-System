"""
batchreport.py  -  the batch inspection 3D PDF (used by step2pdf3d.py)

One PDF per batch, readable in ANY PDF reader:
  1  3D model page   - rotates in Adobe Acrobat/Reader, Foxit, PDF-XChange; every other reader shows a
                       rendered picture of the part with its dimensions instead of a blank box
  2  Contents        - clickable: batch summary, views, every serial number, CMM appendix
  3  Batch matrix    - one row per balloon, one column per serial number, min / max / result
  4  Views           - Iso / Front / Top / Right renders: the drawing view laid over the model and every
                       dimension written upright where the drawing has it, with the batch range
  5  Drawing         - the customer drawing, ballooned, each balloon tagged with the batch range
  6  Per serial      - the ballooned drawing again for each serial number with that part's values
  7  Appendix        - CMM reports (PDF pages), and every original CMM file embedded as an attachment
"""
import io, json, math, os, re
from collections import defaultdict, OrderedDict

import numpy as np

GREEN, RED, BLUE, ORANGE, INK = "#0a7d2c", "#c0392b", "#1f5fa8", "#e07800", "#14233a"


def f3(x):
    return ("%.4f" % x).rstrip("0").rstrip(".") if not isinstance(x, str) else x


# ----------------------------------------------------------------------------
# QC data: {serial: {balloon_no: [values]}}
# ----------------------------------------------------------------------------
def read_serials(arg):
    if not arg: return []
    if os.path.exists(arg):
        txt = open(arg, encoding="utf-8-sig").read()
    else:
        txt = arg
    return [s.strip() for s in re.split(r"[,;\r\n\t]+", txt) if s.strip()]


def _cells(text):
    lines = [l for l in text.splitlines() if l.strip()]
    if not lines: return []
    sep = max([",", ";", "\t"], key=lambda c: sum(l.count(c) for l in lines[:20]))
    return [[c.strip().strip('"') for c in l.split(sep)] for l in lines]


def parse_cmm_table(text):
    """CMM / spreadsheet export -> {serial or None: {balloon: [values]}}.
    Columns found from the header: balloon/feature id, actual/measured, and optionally serial / S/N."""
    rows = _cells(text)
    idc, mc, sc, start = 0, 1, None, 0
    for i, r in enumerate(rows[:15]):
        low = [c.lower() for c in r]
        a = [j for j, c in enumerate(low) if re.search(r"balloon|char|^no\.?$|^#|feature|^id$|^dim|label|^name", c)]
        b = [j for j, c in enumerate(low) if re.search(r"actual|meas|^value$|result", c)]
        s = [j for j, c in enumerate(low) if re.search(r"serial|s/n|^sn$|part ?no", c)]
        if a and b:
            idc, mc, start = a[0], b[0], i + 1
            sc = s[0] if s else None
            break
    out = defaultdict(lambda: defaultdict(list))
    for r in rows[start:]:
        if len(r) <= max(idc, mc, sc or 0): continue
        m = re.search(r"\d+", r[idc]); v = re.search(r"-?\d+(?:[.,]\d+)?", r[mc])
        ser = r[sc].strip() if sc is not None else None
        if m and v: out[ser][int(m.group())].append(float(v.group().replace(",", ".")))
        elif m and r[mc].strip().upper() in ("OK", "NG", "PASS", "FAIL"): out[ser][int(m.group())].append(r[mc].strip().upper())
    return out


def serial_from_name(path, serials):
    base = os.path.basename(path)
    hits = [s for s in serials if re.search(r"(?<![A-Za-z0-9])" + re.escape(s) + r"(?![A-Za-z0-9])", base)]
    return max(hits, key=len) if hits else None


class Batch:
    def __init__(self, serials=None):
        self.serials = list(serials or [])
        self.vals = defaultdict(lambda: defaultdict(list))   # serial -> balloon -> values
        self.reports = []                                    # (serial, path) CMM report PDFs for the appendix
        self.attach = []                                     # every original CMM file

    def _ser(self, s):
        s = str(s)
        if s not in self.serials: self.serials.append(s)
        return s

    def add_json(self, path):
        j = json.load(open(path, encoding="utf-8"))
        for s in j.get("serials", []): self._ser(s)
        for no, v in j.get("results", {}).items():
            if isinstance(v, dict) and "vals" in v:                 # single part (old viewer file)
                self.vals[self._ser(self.serials[0] if self.serials else "1")][int(no)] = list(v["vals"])
            elif isinstance(v, dict):                                # {serial: [values]}
                for s, vals in v.items():
                    self.vals[self._ser(s)][int(no)] = list(vals)

    def add_cmm(self, path):
        self.attach.append(path)
        ser = serial_from_name(path, self.serials)
        if path.lower().endswith(".pdf"):
            self.reports.append((ser, path)); return "report for %s" % (ser or "?")
        if path.lower().endswith(".json"):
            self.add_json(path); return "results file"
        data = parse_cmm_table(open(path, encoding="utf-8-sig", errors="replace").read())
        n = 0
        for s, d in data.items():
            s = s or ser or os.path.splitext(os.path.basename(path))[0]
            s = self._ser(s)
            for no, vals in d.items():
                self.vals[s][no].extend(vals); n += 1
        return "%d values" % n

    def has_results(self):
        return any(self.vals[s] for s in self.serials)


def status_of(row, vals):
    if not vals: return None
    st = "pass"
    for v in vals:
        if isinstance(v, str):
            if v.upper() in ("NG", "FAIL", "X"): st = "fail"
        elif row.get("lim") and not (row["lim"][0] - 1e-9 <= v <= row["lim"][1] + 1e-9):
            st = "fail"
    return st


def batch_summary(row, B):
    """(text, status, n_ok, n_measured) across the batch for one row."""
    nums, ok, meas = [], 0, 0
    for s in B.serials:
        v = B.vals[s].get(row["no"], [])
        if not v: continue
        meas += 1
        if status_of(row, v) == "pass": ok += 1
        nums += [x for x in v if not isinstance(x, str)]
    if not meas: return "", None, 0, 0
    rng = (f3(min(nums)) + (" – " + f3(max(nums)) if max(nums) != min(nums) else "")) if nums else ""
    txt = "%s  %d/%d OK" % (rng, ok, meas) if len(B.serials) > 1 else (rng or "OK" if ok else rng or "NG")
    return txt.strip(), ("pass" if ok == meas else "fail"), ok, meas


def serial_text(row, B, s):
    v = B.vals[s].get(row["no"], [])
    if not v: return "", None
    st = status_of(row, v)
    if len(v) == 1: return f3(v[0]), st
    nums = [x for x in v if not isinstance(x, str)]
    if nums and row.get("lim"):
        w = max(nums, key=lambda x: max(row["lim"][0] - x, x - row["lim"][1]))
        return "%s ×%d" % (f3(w), len(v)), st
    return " ".join(f3(x) for x in v), st


# ----------------------------------------------------------------------------
# Branding (brand.json next to the tool, or --brand file)
# ----------------------------------------------------------------------------
BRAND_DEFAULT = {
    "company": "Your Company (Pty) Ltd", "tagline": "Precision CNC machining",
    "logo": "", "primary": "#1f3b5a", "accent": "#e07800",
    "address": "Street, Cape Town, South Africa", "phone": "+27 21 000 0000", "email": "quality@example.co.za",
    "web": "www.example.co.za", "inspector": "", "approver": "",
    "statement": "We certify that the parts listed were manufactured and inspected in accordance with the purchase order "
                 "and the drawing revision stated, and that the results recorded in this report are true.",
}


def load_brand(path=None):
    b = dict(BRAND_DEFAULT)
    cand = [path] if path else [os.path.join(os.path.dirname(os.path.abspath(__file__)), "brand.json")]
    for p in cand:
        if p and os.path.exists(p):
            b.update(json.load(open(p, encoding="utf-8")))
            if b.get("logo") and not os.path.isabs(b["logo"]):
                b["logo"] = os.path.join(os.path.dirname(os.path.abspath(p)), b["logo"])
    return b


# ----------------------------------------------------------------------------
# Renderer (no GPU, no browser): shaded model, depth buffer, visible edges
# ----------------------------------------------------------------------------
def cam_from(yaw, pitch):
    d = np.array([math.cos(pitch) * math.cos(yaw), math.cos(pitch) * math.sin(yaw), math.sin(pitch)])
    r = np.array([-math.sin(yaw), math.cos(yaw), 0.0])
    return r, np.cross(d, r), d


def render(V, F, E, yaw, pitch, Wpx, Hpx, radius, zoom=0.78):
    """Orthographic render. The scale depends only on the part size, so every angle has the same zoom."""
    r, u, d = cam_from(yaw, pitch)
    sc = zoom * min(Wpx, Hpx) / (2 * radius)

    def proj(Q):
        Q = np.atleast_2d(np.asarray(Q, float))
        return np.c_[Wpx / 2 + (Q @ r) * sc, Hpx / 2 - (Q @ u) * sc, Q @ d]
    S = proj(V)
    zb = np.full((Hpx, Wpx), -np.inf); shade = np.zeros((Hpx, Wpx), np.float32)
    tri = S[F]
    n = np.cross(V[F[:, 1]] - V[F[:, 0]], V[F[:, 2]] - V[F[:, 0]])
    nl = np.linalg.norm(n, axis=1); nl[nl == 0] = 1
    nz = n / nl[:, None]
    nc = np.c_[nz @ r, nz @ u, nz @ d]
    nc[nc[:, 2] < 0] *= -1
    L1, L2 = np.array([.3, .45, 1.]), np.array([-.7, -.3, .3])
    L1 /= np.linalg.norm(L1); L2 /= np.linalg.norm(L2)
    inten = (.30 + .60 * np.clip(nc @ L1, 0, None) + .22 * np.clip(nc @ L2, 0, None)).astype(np.float32)
    x0 = np.floor(tri[:, :, 0].min(1)); x1 = np.ceil(tri[:, :, 0].max(1))
    y0 = np.floor(tri[:, :, 1].min(1)); y1 = np.ceil(tri[:, :, 1].max(1))
    small = ((x1 - x0) <= 2) & ((y1 - y0) <= 2)
    # tiny triangles (most of a fine mesh): one sample each, all at once
    idx = np.where(small)[0]
    if len(idx):
        cx = tri[idx, :, 0].mean(1).astype(int); cy = tri[idx, :, 1].mean(1).astype(int); cz = tri[idx, :, 2].mean(1)
        ok = (cx >= 0) & (cx < Wpx) & (cy >= 0) & (cy < Hpx)
        cx, cy, cz, ii = cx[ok], cy[ok], cz[ok], idx[ok]
        o = np.argsort(cz)
        zb[cy[o], cx[o]] = cz[o]; shade[cy[o], cx[o]] = inten[ii[o]]
    for k in np.where(~small)[0]:
        t = tri[k]
        a0, a1 = int(max(0, x0[k])), int(min(Wpx - 1, x1[k])); b0, b1 = int(max(0, y0[k])), int(min(Hpx - 1, y1[k]))
        if a1 < a0 or b1 < b0: continue
        (ax, ay, az), (bx, by, bz), (qx, qy, qz) = t
        den = (by - qy) * (ax - qx) + (qx - bx) * (ay - qy)
        if abs(den) < 1e-12: continue
        xs, ys = np.meshgrid(np.arange(a0, a1 + 1) + .5, np.arange(b0, b1 + 1) + .5)
        w0 = ((by - qy) * (xs - qx) + (qx - bx) * (ys - qy)) / den
        w1 = ((qy - ay) * (xs - qx) + (ax - qx) * (ys - qy)) / den
        w2 = 1 - w0 - w1
        m = (w0 >= -1e-6) & (w1 >= -1e-6) & (w2 >= -1e-6)
        if not m.any(): continue
        z = w0 * az + w1 * bz + w2 * qz
        sub = zb[b0:b1 + 1, a0:a1 + 1]; upd = m & (z > sub)
        sub[upd] = z[upd]; shade[b0:b1 + 1, a0:a1 + 1][upd] = inten[k]
    mask = np.isfinite(zb)
    rgb = np.full((Hpx, Wpx, 3), 255, np.uint8)
    base = np.array([.70, .74, .80]) * 255
    for c_ in range(3):
        rgb[..., c_] = np.where(mask, np.clip(shade * base[c_], 0, 255), 255).astype(np.uint8)
    edges, tol = [], 3.0 / sc
    if len(E):
        SE = proj(E)
        for i in range(0, len(SE) - 1, 2):
            a, b = SE[i], SE[i + 1]
            L = math.hypot(b[0] - a[0], b[1] - a[1]); ns = max(2, int(L / 2))
            ts = np.linspace(0, 1, ns)
            ps = a[None, :] * (1 - ts[:, None]) + b[None, :] * ts[:, None]
            xi = np.clip(ps[:, 0].astype(int), 0, Wpx - 1); yi = np.clip(ps[:, 1].astype(int), 0, Hpx - 1)
            vis = np.zeros(ns, bool)
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    xx = np.clip(xi + dx, 0, Wpx - 1); yy = np.clip(yi + dy, 0, Hpx - 1)
                    vis |= (~mask[yy, xx]) | (ps[:, 2] >= zb[yy, xx] - tol)
            j = 0
            while j < ns:
                if vis[j]:
                    k = j
                    while k + 1 < ns and vis[k + 1]: k += 1
                    if k > j: edges.append((ps[j][0], ps[j][1], ps[k][0], ps[k][1]))
                    j = k + 1
                else:
                    j += 1
    return {"rgb": rgb, "proj": proj, "edges": edges, "mask": mask, "zb": zb, "scale": sc, "basis": (r, u, d)}


# ----------------------------------------------------------------------------
# Drawing view <-> model (same rules as the viewer)
# ----------------------------------------------------------------------------
PROJ = {"Front": ((1, 0, 0), (0, 0, 1), (0, -1, 0)), "Back": ((-1, 0, 0), (0, 0, 1), (0, 1, 0)),
        "Top": ((1, 0, 0), (0, 1, 0), (0, 0, 1)), "Bottom": ((1, 0, 0), (0, -1, 0), (0, 0, -1)),
        "Right": ((0, 1, 0), (0, 0, 1), (1, 0, 0)), "Left": ((0, -1, 0), (0, 0, 1), (-1, 0, 0))}


def v2w(v, x, y, size, gap_frac=0.0):
    r, u, t = (np.array(a, float) for a in PROJ[v["proj"]])
    ht = abs(np.dot(size, t)) / 2
    cx, cy = (v["geo"][0] + v["geo"][2]) / 2, (v["geo"][1] + v["geo"][3]) / 2
    a, b = (x - cx) / v["s"], -(y - cy) / v["s"]
    q = math.radians(v.get("rot") or 0)
    a, b = a * math.cos(q) - b * math.sin(q), a * math.sin(q) + b * math.cos(q)
    return t * (ht + gap_frac * max(size)) + r * (a + (v.get("dx") or 0)) + u * (b + (v.get("dy") or 0))


def layout_labels(items, Wpx, Hpx, mask, h):
    """items: [(px, py, w)] -> top-left (x, y) of each label box, or None if it cannot be placed."""
    placed, out = [], []
    angs = [i * math.pi / 8 for i in range(16)]
    for (px, py, w) in items:
        best, bs = None, 1e18
        for di, dd in enumerate((0.0, 1.3, 2.3, 3.5, 5.0, 7.0, 9.5)):
            for a in angs:
                cx, cy = px + math.cos(a) * dd * h * 1.7, py + math.sin(a) * dd * h
                x0, y0 = cx - w / 2, cy - h / 2
                if x0 < 3 or y0 < 3 or x0 + w > Wpx - 3 or y0 + h > Hpx - 3: continue
                if any(not (x0 + w + 3 < q[0] or q[2] + 3 < x0 or y0 + h + 2 < q[1] or q[3] + 2 < y0) for q in placed): continue
                sub = mask[int(y0):int(y0 + h), int(x0):int(x0 + w)]
                cover = float(sub.mean()) if sub.size else 0
                sc = di * 3 + cover * 5
                if sc < bs: best, bs = (x0, y0), sc
            if best and bs < (di + 1) * 3: break
        if best: placed.append((best[0], best[1], best[0] + w, best[1] + h))
        out.append(best)
    return out


# ----------------------------------------------------------------------------
# The orbit: 16 directions x 4 elevations + top + bottom
# ----------------------------------------------------------------------------
YAWS = [-90 + 22.5 * k for k in range(16)]
PITCHES = [-30, 0, 30, 60]
PRESETS = OrderedDict([("Iso", (2, 30)), ("Front", (0, 0)), ("Top", "T"), ("Right", (4, 0)), ("Back", (8, 0)),
                       ("Left", (12, 0)), ("Bottom", "B"), ("Iso back", (10, 30))])


def frame_keys():
    keys = [(k, p) for p in PITCHES for k in range(16)]
    return keys + ["T", "B"]


def frame_angles(key):
    if key == "T": return math.radians(-90), math.radians(90)
    if key == "B": return math.radians(-90), math.radians(-90)
    return math.radians(YAWS[key[0]]), math.radians(key[1])


def frame_face(key):
    """Which drawing projection this frame looks straight at (for the drawing underlay)."""
    return {"T": "Top", "B": "Bottom", (0, 0): "Front", (4, 0): "Right", (8, 0): "Back", (12, 0): "Left"}.get(key)


def neighbours(key):
    if key == "T": return {"left": (15, 60), "right": (1, 60), "up": None, "down": (0, 60)}
    if key == "B": return {"left": (15, -30), "right": (1, -30), "up": (0, -30), "down": None}
    k, p = key; i = PITCHES.index(p)
    return {"left": ((k - 1) % 16, p), "right": ((k + 1) % 16, p),
            "up": (k, PITCHES[i + 1]) if i + 1 < len(PITCHES) else "T",
            "down": (k, PITCHES[i - 1]) if i > 0 else "B"}


# ----------------------------------------------------------------------------
# Report
# ----------------------------------------------------------------------------
def build_report(out, rows, A, model, views, drawing, B, u3d, info, general="m", brand=None, progress=print,
                 all_serial_pages=False):
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib import colors
    from reportlab.lib.units import mm
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.utils import ImageReader
    from reportlab.platypus import Table, TableStyle, Paragraph
    from reportlab.pdfgen import canvas as rl
    from pypdf import PdfReader, PdfWriter, Transformation
    from pypdf.generic import (DictionaryObject, NameObject, ArrayObject, FloatObject, NumberObject, NullObject,
                               StreamObject, TextStringObject, BooleanObject)
    from PIL import Image
    import base64, datetime

    brand = brand or load_brand()
    V, F, E = model
    size = np.asarray(A["size"], float)
    radius = float(np.linalg.norm(size)) / 2
    PW, PH = landscape(A4)
    M = 14
    C = lambda h: colors.HexColor(h)
    PRI, ACC = brand["primary"], brand["accent"]
    title = info["title"]
    serials = B.serials or ["1"]
    multi = len(serials) > 1
    today = datetime.date.today().isoformat()
    report_no = info.get("report_no") or "IR-%s-%s" % (re.sub(r"\W+", "", info.get("part") or title)[:12], today.replace("-", ""))

    overall = {r["no"]: batch_summary(r, B) for r in rows}
    real = [r for r in rows if r["kind"] != "info"]
    n_ng = sum(1 for r in real if overall[r["no"]][1] == "fail")
    n_ok = sum(1 for r in real if overall[r["no"]][1] == "pass")
    n_un = len(real) - n_ng - n_ok
    measured_any = B.has_results()
    ser_ng = [s for s in serials if any(status_of(r, B.vals[s].get(r["no"], [])) == "fail" for r in real)]
    if not measured_any: verdict, vcol = "NOT YET INSPECTED", "#5b6b80"
    elif n_ng: verdict, vcol = "NON-CONFORMING", RED
    elif n_un: verdict, vcol = "CONFORMING - PARTIAL", "#b58b00"
    else: verdict, vcol = "CONFORMING", GREEN
    logo = None
    if brand.get("logo") and os.path.exists(brand["logo"]):
        logo = ImageReader(brand["logo"])

    st = ParagraphStyle("c", fontName="Helvetica", fontSize=7.5, leading=9, textColor=C(INK))
    sth = ParagraphStyle("h", fontName="Helvetica-Bold", fontSize=7.5, leading=9, textColor=colors.white)

    # ------------------------------------------------------------ common page style
    def band(c, section):
        c.setFillColor(colors.white); c.rect(0, PH - 40, PW, 40, stroke=0, fill=1)
        x = M
        if logo:
            iw, ih = logo.getSize(); hh = 26; ww = iw * hh / ih
            c.drawImage(logo, x, PH - 33, ww, hh, mask="auto"); x += ww + 10
        else:
            c.setFillColor(C(PRI)); c.setFont("Helvetica-Bold", 12); c.drawString(x, PH - 22, brand["company"])
            c.setFont("Helvetica", 7); c.setFillColor(C("#5b6b80")); c.drawString(x, PH - 31, brand["tagline"])
            x += max(c.stringWidth(brand["company"], "Helvetica-Bold", 12), c.stringWidth(brand["tagline"], "Helvetica", 7)) + 14
        c.setStrokeColor(C("#d5dbe3")); c.setLineWidth(0.6); c.line(x, PH - 34, x, PH - 8); x += 10
        c.setFillColor(C(INK)); c.setFont("Helvetica-Bold", 11); c.drawString(x, PH - 20, title)
        c.setFont("Helvetica", 7.5); c.setFillColor(C("#5b6b80"))
        bits = [section, info.get("customer"), ("PO " + info["po"]) if info.get("po") else "", "%d part%s" % (len(serials), "s" if multi else "")]
        c.drawString(x, PH - 31, "   ·   ".join(b for b in bits if b))
        # verdict pill
        c.setFont("Helvetica-Bold", 8); tw = c.stringWidth(verdict, "Helvetica-Bold", 8)
        c.setFillColor(C(vcol)); c.roundRect(PW - M - tw - 16, PH - 29, tw + 16, 16, 8, stroke=0, fill=1)
        c.setFillColor(colors.white); c.drawCentredString(PW - M - (tw + 16) / 2, PH - 24, verdict)
        c.setFillColor(C(PRI)); c.rect(0, PH - 42, PW, 2.2, stroke=0, fill=1)
        c.setFillColor(C(ACC)); c.rect(0, PH - 42, 90, 2.2, stroke=0, fill=1)

    def pill_button(c, x, y, w, h, text, fill=None, fg=INK, size=7.5, stroke="#c3ccd8"):
        c.setFillColor(C(fill) if fill else colors.white); c.setStrokeColor(C(stroke)); c.setLineWidth(0.6)
        c.roundRect(x, y, w, h, min(5, h / 2), stroke=1, fill=1)
        c.setFillColor(C(fg)); c.setFont("Helvetica-Bold", size); c.drawCentredString(x + w / 2, y + h / 2 - size * 0.35, text)

    sections = OrderedDict()           # key -> list of page bytes docs (bytes, n)
    links = defaultdict(list)          # key -> [(local_page_index, rect, action)]   action: ("page", key, i) / ("ocg", layer)

    # ------------------------------------------------------------ the frames (viewer pages)
    keys = frame_keys()
    layers = ["ALL"] + (serials if (multi or measured_any) else [])
    RX, RY, RW, RH = M, 50, 606, PH - 42 - 8 - 50          # render box (points)
    PX = RX + RW + 10; PWID = PW - M - PX                   # side panel
    dpi = 150
    Wpx, Hpx = int(RW / 72 * dpi), int(RH / 72 * dpi)
    k = RW / Wpx
    FS = 6.8                                                 # label font size (pt)
    hpx = FS * 1.75 / k

    def layer_text(r, layer):
        if layer == "ALL":
            t, s_, ok, meas = overall[r["no"]]
            return t, s_
        return serial_text(r, B, layer)

    def frame_items(key, R):
        r_, u_, d_ = R["basis"]
        items = []
        for r in real:
            pts = []
            for dd in r["drawing"]:
                v = next((x for x in views if x["id"] == dd.get("view")), None)
                if not v or not v.get("on"): continue
                if np.dot(np.array(PROJ[v["proj"]][2], float), d_) < 0.15: continue
                pts.append((v2w(v, (dd["x0"] + dd["x1"]) / 2, (dd["top"] + dd["bottom"]) / 2, size), dd["text"]))
            if not r["drawing"]:
                for a in r.get("anchors", [])[:1]:
                    pts.append((np.array(a), r["model"]))
            for p, txt in pts:
                q = R["proj"](p)[0]
                xi, yi = int(q[0]), int(q[1])
                if not (0 <= xi < Wpx and 0 <= yi < Hpx): continue
                if R["mask"][yi, xi] and q[2] < R["zb"][yi, xi] - 0.02 * radius * 2: continue     # hidden behind the part
                items.append({"px": q[0], "py": q[1], "r": r, "txt": txt})
        return items

    def text_w(cv, s, size=FS):
        return cv.stringWidth(s, "Helvetica-Bold", size)

    progress("  rendering %d viewing angles" % len(keys))
    vb_buf = io.BytesIO(); vb = rl.Canvas(vb_buf, pagesize=(PW, PH))
    band(vb, "3D inspection viewer")
    vb.setFillColor(C("#f4f6f9")); vb.setStrokeColor(C("#d5dbe3")); vb.roundRect(RX, RY, RW, RH, 6, stroke=1, fill=1)
    vb.setFillColor(C("#c3ccd8"))
    for (cx, cy, ang) in ((RX + 12, RY + RH / 2, 180), (RX + RW - 12, RY + RH / 2, 0), (RX + RW / 2, RY + RH - 10, 90), (RX + RW / 2, RY + 10, 270)):
        p = vb.beginPath(); t_ = math.radians(ang)
        pts_ = [(cx + 7 * math.cos(t_), cy + 7 * math.sin(t_)), (cx + 7 * math.cos(t_ + 2.3), cy + 7 * math.sin(t_ + 2.3)), (cx + 7 * math.cos(t_ - 2.3), cy + 7 * math.sin(t_ - 2.3))]
        p.moveTo(*pts_[0]); [p.lineTo(*q_) for q_ in pts_[1:]]; p.close(); vb.drawPath(p, stroke=0, fill=1)
    vb.setFont("Helvetica", 6.5); vb.setFillColor(C("#5b6b80"))
    vb.drawString(RX + 6, RY + RH - 12, "Turn the part: click the arrows or the edges of the picture. The dimensions move with the part.")
    bx = RX
    vb.setFont("Helvetica-Bold", 6.5); vb.drawString(bx, RY - 12, "VIEW"); bx += 22
    preset_x = OrderedDict()
    for nm, pk in PRESETS.items():
        w_ = text_w(vb, nm, 7) + 14
        pill_button(vb, bx, RY - 18, w_, 14, nm, size=7)
        preset_x[nm] = (bx, w_); bx += w_ + 4
    bx += 8
    vb.setFont("Helvetica-Bold", 6.5); vb.setFillColor(C("#5b6b80")); vb.drawString(bx, RY - 12, "TURN"); bx += 24
    turn_x = bx
    for i in range(4): pill_button(vb, bx + i * 23, RY - 18, 20, 14, "")
    vb.setFillColor(colors.white); vb.setStrokeColor(C("#d5dbe3")); vb.roundRect(PX, RY - 18, PWID, RH + 18, 6, stroke=1, fill=1)
    vb.showPage(); vb.save()
    base_buf = io.BytesIO(); bc = rl.Canvas(base_buf, pagesize=(PW, PH))
    lay_bufs = {L: io.BytesIO() for L in layers}
    lc = {L: rl.Canvas(lay_bufs[L], pagesize=(PW, PH)) for L in layers}
    iso_png = None
    for fi, key in enumerate(keys):
        yaw, pitch = frame_angles(key)
        R = render(V, F, E, yaw, pitch, Wpx, Hpx, radius)
        # ---- this angle's own layer: picture, drawing underlay, edges, which preset is lit, arrow states
        face = frame_face(key)
        if face:
            for v in views:
                if not v.get("on") or v["proj"] != face or not v.get("img"): continue
                cs = [v2w(v, X, Y, size) for X, Y in ((v["crop"][0], v["crop"][1]), (v["crop"][2], v["crop"][3]))]
                q = R["proj"](np.array(cs)); qx0, qx1 = sorted([q[0][0], q[1][0]]); qy0, qy1 = sorted([q[0][1], q[1][1]])
                im = Image.open(io.BytesIO(base64.b64decode(v["img"].split(",", 1)[1])))
                if int(v.get("rot") or 0) % 360: im = im.rotate(int(v["rot"]), expand=True)
                bc.drawImage(ImageReader(im), RX + qx0 * k, RY + RH - qy1 * k, (qx1 - qx0) * k, (qy1 - qy0) * k, mask="auto")
        pic = Image.fromarray(R["rgb"]).convert("RGBA")
        a = np.array(pic); a[..., 3] = np.where(R["mask"], 255, 0); pic = Image.fromarray(a)
        if key == (2, 30):
            from PIL import ImageDraw
            iso_png = pic.copy(); dr_ = ImageDraw.Draw(iso_png)
            for (a0, b0, a1, b1) in R["edges"]: dr_.line([(a0, b0), (a1, b1)], fill=(26, 36, 51, 255), width=2)
            bb = iso_png.getbbox()
            if bb: iso_png = iso_png.crop((max(0, bb[0] - 8), max(0, bb[1] - 8), bb[2] + 8, bb[3] + 8))
        bc.drawImage(ImageReader(pic), RX, RY, RW, RH, mask="auto")
        bc.setStrokeColor(C("#1a2433")); bc.setLineWidth(0.45)
        for (a0, b0, a1, b1) in R["edges"]:
            bc.line(RX + a0 * k, RY + RH - b0 * k, RX + a1 * k, RY + RH - b1 * k)
        lk = links["viewer"]
        nb = neighbours(key)
        for dirn, rect in (("left", (RX, RY + 24, RX + 34, RY + RH - 24)), ("right", (RX + RW - 34, RY + 24, RX + RW, RY + RH - 24)),
                           ("up", (RX + 40, RY + RH - 24, RX + RW - 40, RY + RH)), ("down", (RX + 40, RY, RX + RW - 40, RY + 24))):
            if nb[dirn] is not None: lk.append((fi, rect, nb[dirn]))
        for nm, (bx, w_) in preset_x.items():
            if PRESETS[nm] == key:
                pill_button(bc, bx, RY - 18, w_, 14, nm, fill=PRI, fg="#ffffff", size=7, stroke=PRI)
        bx = turn_x
        for dirn, ang in (("left", 180), ("right", 0), ("up", 90), ("down", 270)):
            ok_ = nb[dirn] is not None
            p = bc.beginPath(); t_ = math.radians(ang); cx, cy = bx + 10, RY - 11
            pts_ = [(cx + 4.5 * math.cos(t_), cy + 4.5 * math.sin(t_)), (cx + 4.5 * math.cos(t_ + 2.4), cy + 4.5 * math.sin(t_ + 2.4)), (cx + 4.5 * math.cos(t_ - 2.4), cy + 4.5 * math.sin(t_ - 2.4))]
            p.moveTo(*pts_[0]); [p.lineTo(*q_) for q_ in pts_[1:]]; p.close()
            bc.setFillColor(C(PRI if ok_ else "#c3ccd8")); bc.drawPath(p, stroke=0, fill=1)
            if ok_: lk.append((fi, (bx, RY - 18, bx + 20, RY - 4), nb[dirn]))
            bx += 23
        yawd, pitd = math.degrees(yaw), math.degrees(pitch)
        bc.setFont("Helvetica", 6.5); bc.setFillColor(C("#5b6b80"))
        name = next((n for n, pk in PRESETS.items() if pk == key), None)
        bc.drawRightString(RX + RW, RY - 12, (name + "   ·   " if name else "") + "direction %d°, elevation %d°" % (round(yawd + 90) % 360, round(pitd)))
        # ---- labels: same box positions for every layer, different text
        items = frame_items(key, R)
        boxes = []
        for it in items:
            w = max(text_w(bc, it["txt"] + ("   " + layer_text(it["r"], L)[0] if layer_text(it["r"], L)[0] else "")) for L in layers) + FS * 2.8
            boxes.append((it["px"], it["py"], w / k))
        pos = layout_labels(boxes, Wpx, Hpx, R["mask"], hpx)
        for L in layers:
            cv = lc[L]
            for it, (_, _, wpx), bp in zip(items, boxes, pos):
                if bp is None: continue
                r = it["r"]; res, stt = layer_text(r, L)
                only = r["feature"].endswith("(drawing only)")
                col = C({"pass": GREEN, "fail": RED}.get(stt, ORANGE if only else "#5b6b80"))
                bxp, byp = RX + bp[0] * k, RY + RH - bp[1] * k
                bh = hpx * k
                bw = text_w(cv, it["txt"] + ("   " + res if res else "")) + FS * 2.8
                ax, ay = RX + it["px"] * k, RY + RH - it["py"] * k
                cv.setStrokeColor(col); cv.setLineWidth(0.55)
                if not (bxp <= ax <= bxp + bw and byp - bh <= ay <= byp):
                    cv.line(ax, ay, min(max(ax, bxp), bxp + bw), min(max(ay, byp - bh), byp))
                    cv.setFillColor(col); cv.circle(ax, ay, 1.2, stroke=0, fill=1)
                cv.setFillColor(C("#fff0ef") if stt == "fail" else colors.white)
                cv.roundRect(bxp, byp - bh, bw, bh, 2.5, stroke=1, fill=1)
                cv.setFillColor(col); cv.circle(bxp + bh / 2, byp - bh / 2, bh * 0.36, stroke=0, fill=1)
                cv.setFillColor(colors.white); cv.setFont("Helvetica-Bold", FS * (0.72 if r["no"] < 100 else 0.58))
                cv.drawCentredString(bxp + bh / 2, byp - bh / 2 - FS * 0.26, str(r["no"]))
                cv.setFillColor(C(INK)); cv.setFont("Helvetica-Bold", FS)
                cv.drawString(bxp + bh + 1.5, byp - bh / 2 - FS * 0.35, it["txt"])
                if res:
                    cv.setFillColor(col)
                    cv.drawString(bxp + bh + 1.5 + text_w(cv, it["txt"] + "   "), byp - bh / 2 - FS * 0.35, res)
            cv.showPage()
        bc.showPage()
        if fi % 10 == 9: progress("    %d / %d" % (fi + 1, len(keys)))
    bc.save()
    for L in layers: lc[L].save()

    # side panel per layer (shared by every frame): serial chooser state + that layer's results
    pan_buf = io.BytesIO(); pc = rl.Canvas(pan_buf, pagesize=(PW, PH))
    chip_rects = []
    cols = 3 if len(serials) <= 45 else 4
    chw = (PWID - 16 - (cols - 1) * 4) / cols
    chh = 15 if len(serials) <= 45 else 12
    y0 = RY + RH - 26

    def chips(cv, active):
        cv.setFont("Helvetica-Bold", 6.5); cv.setFillColor(C("#5b6b80")); cv.drawString(PX + 8, RY + RH - 14, "SHOW RESULTS FOR")
        rects = []
        is_ = active == "ALL"
        pill_button(cv, PX + 8, y0 - 16, PWID - 16, 16, "All parts  (batch range)" if multi else "This part",
                    fill=PRI if is_ else None, fg="#ffffff" if is_ else INK, stroke=PRI if is_ else "#c3ccd8", size=7.5)
        rects.append(("ALL", (PX + 8, y0 - 16, PX + PWID - 8, y0)))
        if len(layers) > 1:
            yy = y0 - 22
            for i, s in enumerate(serials[:120]):
                cx_ = PX + 8 + (i % cols) * (chw + 4); cy_ = yy - (i // cols + 1) * (chh + 3)
                act = s == active; ng = s in ser_ng
                pill_button(cv, cx_, cy_, chw, chh, s, fill=PRI if act else ("#fff0ef" if ng else None),
                            fg="#ffffff" if act else (RED if ng else INK), stroke=PRI if act else (RED if ng else "#c3ccd8"),
                            size=6.5 if chh > 12 else 5.8)
                rects.append((s, (cx_, cy_, cx_ + chw, cy_ + chh)))
        return rects

    list_top = None
    for L in layers:
        rects = chips(pc, L)
        if not chip_rects: chip_rects = rects
        list_top = min(r_[1][1] for r_ in rects) - 14
        pc.setFont("Helvetica-Bold", 6.5); pc.setFillColor(C("#5b6b80"))
        pc.drawString(PX + 8, list_top, ("RESULTS - ALL %d PARTS" % len(serials)) if L == "ALL" and multi else
                      ("RESULTS - S/N %s" % L if L != "ALL" else "RESULTS"))
        yy = list_top - 10
        order_ = sorted(real, key=lambda r: (layer_text(r, L)[1] != "fail", r["no"]))
        room = int((yy - (RY + 30)) / 8.2)
        for r in order_[:room]:
            res, stt = layer_text(r, L)
            col = {"pass": GREEN, "fail": RED}.get(stt, "#8793a3")
            pc.setFillColor(C(col)); pc.circle(PX + 12, yy + 2, 2.2, stroke=0, fill=1)
            pc.setFillColor(C(INK)); pc.setFont("Helvetica-Bold", 6.2); pc.drawString(PX + 17, yy, str(r["no"]))
            call = ", ".join(d["text"] for d in r["drawing"]) or r["model"]
            pc.setFont("Helvetica", 6.2)
            while text_w(pc, call, 6.2) > PWID * 0.48 and len(call) > 4: call = call[:-2]
            pc.drawString(PX + 29, yy, call)
            pc.setFillColor(C(col)); pc.setFont("Helvetica-Bold", 6.2); pc.drawRightString(PX + PWID - 8, yy, res or "-")
            yy -= 8.2
        if len(order_) > room:
            pc.setFillColor(C("#5b6b80")); pc.setFont("Helvetica", 6); pc.drawString(PX + 17, yy, "+ %d more in the results table" % (len(order_) - room))
        pc.showPage()
    pc.save()
    # legend + note (base, every frame) is drawn later as a small overlay
    leg_buf = io.BytesIO(); gc = rl.Canvas(leg_buf, pagesize=(PW, PH))
    yy = RY - 10
    for lab, col in (("in tolerance", GREEN), ("out of tolerance", RED), ("not measured", "#8793a3"), ("drawing only", ORANGE)):
        pass
    gx = PX + 8
    for lab, col in (("OK", GREEN), ("NG", RED), ("not measured", "#8793a3")):
        gc.setFillColor(C(col)); gc.circle(gx + 2, RY - 9, 2.4, stroke=0, fill=1)
        gc.setFillColor(C(INK)); gc.setFont("Helvetica", 6.3); gc.drawString(gx + 7, RY - 11, lab); gx += gc.stringWidth(lab, "Helvetica", 6.3) + 16
    if len(layers) > 1:
        gc.setFont("Helvetica", 5.6); gc.setFillColor(C("#5b6b80"))
        gc.drawString(PX + 8, RY + 18, "Pick a serial number, then turn the part: its values")
        gc.drawString(PX + 8, RY + 11, "follow it. Best in Adobe Acrobat Reader.")
    gc.showPage(); gc.save()

    # ------------------------------------------------------------ results matrix
    buf = io.BytesIO(); c = rl.Canvas(buf, pagesize=(PW, PH))
    per = 10
    blocks = [serials[i:i + per] for i in range(0, len(serials), per)]
    mpages = 0
    for bi, blk in enumerate(blocks):
        last = bi == len(blocks) - 1
        head = ["No", "Feature / callout", "Limits"] + (blk if multi or measured_any else []) + (["Min", "Max", "Result"] if last else [])
        data = [[Paragraph(h_, sth) for h_ in head]]
        sty = [("BACKGROUND", (0, 0), (-1, 0), C(PRI)), ("LINEBELOW", (0, 0), (-1, -1), 0.3, C("#d5dbe3")),
               ("BOX", (0, 0), (-1, -1), 0.6, C(PRI)), ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
               ("FONTSIZE", (0, 0), (-1, -1), 7.3), ("FONTNAME", (0, 1), (0, -1), "Helvetica-Bold")]
        for ri, r in enumerate(rows, 1):
            if ri % 2 == 0: sty.append(("BACKGROUND", (0, ri), (-1, ri), C("#f6f8fb")))
            lim = r.get("lim")
            line = [str(r["no"]), Paragraph("%s<br/><font color='#5b6b80'>%s</font>" % (r["feature"], ", ".join(d["text"] for d in r["drawing"]) or r["model"]), st),
                    Paragraph(("%s – %s" % (f3(lim[0]), f3(lim[1]))) if lim else (r["tol"] or ""), st)]
            if multi or measured_any:
                for ci, s in enumerate(blk):
                    t_, s_ = serial_text(r, B, s); line.append(t_)
                    if s_: sty.append(("TEXTCOLOR", (3 + ci, ri), (3 + ci, ri), C(GREEN if s_ == "pass" else RED)))
                    if s_ == "fail": sty += [("BACKGROUND", (3 + ci, ri), (3 + ci, ri), C("#ffe3e0")), ("FONTNAME", (3 + ci, ri), (3 + ci, ri), "Helvetica-Bold")]
            if last:
                nums = [x for s in serials for x in B.vals[s].get(r["no"], []) if not isinstance(x, str)]
                _, stt, ok, meas = overall[r["no"]]
                line += [f3(min(nums)) if nums else "", f3(max(nums)) if nums else "",
                         ("%d/%d OK" % (ok, meas)) if meas else ("" if r["kind"] == "info" else "not measured")]
                if stt: sty += [("TEXTCOLOR", (len(line) - 1, ri), (len(line) - 1, ri), C(GREEN if stt == "pass" else RED)), ("FONTNAME", (len(line) - 1, ri), (len(line) - 1, ri), "Helvetica-Bold")]
            data.append(line)
        avail = PW - 2 * M
        fixed = [8 * mm, 62 * mm, 30 * mm]; tail = [16 * mm, 16 * mm, 20 * mm] if last else []
        ncol = len(blk) if (multi or measured_any) else 0
        cw = fixed + [max(14 * mm, (avail - sum(fixed) - sum(tail)) / max(1, ncol))] * ncol + tail
        t = Table(data, colWidths=cw, repeatRows=1); t.setStyle(TableStyle(sty))
        for part in t.split(avail, PH - 110):
            band(c, "Results" + (" - serial numbers %s to %s" % (blk[0], blk[-1]) if multi else ""))
            _, th = part.wrapOn(c, avail, PH); part.drawOn(c, M, PH - 56 - th)
            c.setFont("Helvetica", 6.5); c.setFillColor(C("#5b6b80"))
            c.drawString(M, 30, "Limits: drawing tolerance, ISO 286 fit, or ISO 2768-%s general tolerance where the drawing gives none. "
                                "Several values in one cell = repeated feature, worst value shown with the count." % general)
            c.showPage(); mpages += 1
    c.save(); sections["matrix"] = buf.getvalue()

    # ------------------------------------------------------------ drawing pages
    def drawing_pages(serial):
        dr = PdfReader(drawing); outw = PdfWriter()
        for pi, page in enumerate(dr.pages):
            Wd, Hd = float(page.mediabox.width), float(page.mediabox.height)
            ob = io.BytesIO(); cc = rl.Canvas(ob, pagesize=(Wd, Hd))
            mine = [(r, d) for r in rows for d in r["drawing"] if d["page"] == pi]
            hs = sorted(d["bottom"] - d["top"] for _, d in mine)
            Rr = max(4.0, (hs[len(hs) // 2] if hs else 8) * 0.85)
            for r, d in mine:
                res, stt = (serial_text(r, B, serial) if serial else overall[r["no"]][:2])
                only = r["feature"].endswith("(drawing only)")
                col = C({"pass": GREEN, "fail": RED}.get(stt, ORANGE if only else PRI))
                cx, cy = d["x1"] + Rr + 1.5, Hd - d["top"] + Rr * 0.2
                if cx > Wd - Rr: cx = d["x0"] - Rr - 1.5
                cc.setLineWidth(0.8); cc.setStrokeColor(col); cc.setFillColor(col if stt else colors.white)
                cc.circle(cx, cy, Rr, stroke=1, fill=1)
                cc.setFillColor(colors.white if stt else col); cc.setFont("Helvetica-Bold", Rr * (1.0 if r["no"] < 100 else 0.8))
                cc.drawCentredString(cx, cy - Rr * 0.35, str(r["no"]))
                if res:
                    txt = res + ("" if (multi and not serial) or res in ("OK", "NG") else ("  OK" if stt == "pass" else "  NG"))
                    cc.setFont("Helvetica-Bold", Rr * 0.9); tw = cc.stringWidth(txt, "Helvetica-Bold", Rr * 0.9)
                    cc.setFillColor(colors.white); cc.setStrokeColor(col)
                    cc.roundRect(cx + Rr + 1, cy - Rr * 0.6, tw + 4, Rr * 1.2, 1.5, stroke=1, fill=1)
                    cc.setFillColor(col); cc.drawString(cx + Rr + 3, cy - Rr * 0.3, txt)
            lab = ("Serial number %s" % serial) if serial else ("Customer drawing - batch range per dimension (%d parts)" % len(serials) if multi else "Customer drawing - results")
            if serial:
                vs = [serial_text(r, B, serial)[1] for r in real]
                lab += "   -   %d OK   %d NG   %d not measured" % (vs.count("pass"), vs.count("fail"), vs.count(None))
            cc.setFont("Helvetica-Bold", 9); tw = cc.stringWidth(lab, "Helvetica-Bold", 9)
            cc.setFillColor(C(PRI)); cc.roundRect(10, Hd - 26, tw + 16, 17, 3, stroke=0, fill=1)
            cc.setFillColor(colors.white); cc.drawString(18, Hd - 20.5, lab)
            cc.save()
            outw.add_page(page); outw.pages[-1].merge_page(PdfReader(io.BytesIO(ob.getvalue())).pages[0])
        bio = io.BytesIO(); outw.write(bio); return bio.getvalue()

    if drawing:
        sections["drawing"] = drawing_pages(None)
        if multi or measured_any:
            for s in (serials if all_serial_pages else ser_ng): sections["sn:" + s] = drawing_pages(s)

    # ------------------------------------------------------------ CMM appendix
    order = {s: i for i, s in enumerate(serials)}
    reps = sorted(B.reports, key=lambda x: (order.get(x[0], 1e9), x[1]))
    for i, (s, path) in enumerate(reps):
        try:
            rd = PdfReader(path); outw = PdfWriter()
            for page in rd.pages:
                Wd, Hd = float(page.mediabox.width), float(page.mediabox.height)
                ob = io.BytesIO(); cc = rl.Canvas(ob, pagesize=(Wd, Hd))
                lab = "APPENDIX  ·  CMM report%s  ·  %s" % (("  ·  S/N " + s) if s else "", os.path.basename(path))
                cc.setFont("Helvetica-Bold", 7.5); tw = cc.stringWidth(lab, "Helvetica-Bold", 7.5)
                cc.setFillColor(C(PRI)); cc.roundRect(Wd - tw - 26, Hd - 20, tw + 16, 13, 3, stroke=0, fill=1)
                cc.setFillColor(colors.white); cc.drawString(Wd - tw - 18, Hd - 16, lab); cc.save()
                outw.add_page(page); outw.pages[-1].merge_page(PdfReader(io.BytesIO(ob.getvalue())).pages[0])
            bio = io.BytesIO(); outw.write(bio); sections["cmm:%d" % i] = bio.getvalue()
        except Exception as e:
            progress("  could not append %s: %s" % (path, e))

    # ------------------------------------------------------------ page plan
    nkeys = len(keys)
    iso_i = keys.index((2, 30))
    counts = {k_: len(PdfReader(io.BytesIO(v_)).pages) for k_, v_ in sections.items()}
    plan = ["cover", "viewer"] + list(sections.keys())
    start, p = {}, 0
    for item in plan:
        start[item] = p; p += counts.get(item, 1)
    total = p
    sn_keys = [k_ for k_ in sections if k_.startswith("sn:")]
    cmm_keys = [k_ for k_ in sections if k_.startswith("cmm:")]

    # ------------------------------------------------------------ cover
    buf = io.BytesIO(); c = rl.Canvas(buf, pagesize=(PW, PH))
    cover_links = []
    band(c, "Inspection report")
    LW = 372                                   # left column width
    c.setFillColor(C(PRI)); c.setFont("Helvetica-Bold", 21); c.drawString(M + 4, PH - 76, "Inspection Report")
    c.setFont("Helvetica", 8); c.setFillColor(C("#5b6b80")); c.drawString(M + 4, PH - 89, "Report %s   ·   issued %s" % (report_no, today))
    det = [("Part number", info.get("part") or title), ("Revision", info.get("rev") or "-"), ("Description", info.get("desc") or "-"),
           ("Customer", info.get("customer") or "-"), ("Purchase order", info.get("po") or "-"),
           ("Quantity / serial numbers", "%d   (%s)" % (len(serials), (serials[0] + " to " + serials[-1]) if multi else serials[0]))]
    ty = PH - 110
    for i, (lab, val) in enumerate(det):
        x_ = M + 4 + (i % 2) * (LW / 2); y_ = ty - (i // 2) * 22
        c.setFont("Helvetica", 6.8); c.setFillColor(C("#5b6b80")); c.drawString(x_, y_ + 8, lab.upper())
        c.setFont("Helvetica-Bold", 9); c.setFillColor(C(INK)); c.drawString(x_, y_ - 2, str(val)[:34])
    ty -= 3 * 22 + 4
    # verdict
    vy, vh = ty - 46, 46
    c.setFillColor(C(vcol)); c.roundRect(M + 4, vy, LW, vh, 7, stroke=0, fill=1)
    c.setFillColor(colors.white); c.setFont("Helvetica-Bold", 17); c.drawString(M + 16, vy + 24, verdict)
    c.setFont("Helvetica", 7.8)
    c.drawString(M + 16, vy + 10, "%d dimensions  ·  %d in tolerance on every part  ·  %d with a part out  ·  %d not measured" % (len(real), n_ok, n_ng, n_un))
    # needs your attention
    ay = vy - 18
    fails = []
    for r in real:
        for s_ in serials:
            v_ = B.vals[s_].get(r["no"], [])
            if status_of(r, v_) == "fail":
                fails.append((r, s_, serial_text(r, B, s_)[0]))
    c.setFont("Helvetica-Bold", 8.5); c.setFillColor(C(RED if fails else GREEN))
    c.drawString(M + 4, ay, "NEEDS YOUR ATTENTION" if fails else ("NOTHING NEEDS YOUR ATTENTION - every measured dimension is in tolerance" if measured_any else "NO RESULTS RECORDED YET"))
    ay -= 6
    if fails:
        hdr = ["No", "Dimension", "S/N", "Measured", "Limits"]
        xs = [M + 4, M + 24, M + 150, M + 205, M + 270]
        ay -= 10
        c.setFont("Helvetica-Bold", 6.8); c.setFillColor(C("#5b6b80"))
        for hx, ht in zip(xs, hdr): c.drawString(hx, ay, ht)
        c.setStrokeColor(C("#d5dbe3")); c.line(M + 4, ay - 3, M + 4 + LW, ay - 3)
        shown = fails[:9]
        for r, s_, val in shown:
            ay -= 12
            lim = r.get("lim")
            call = ", ".join(d["text"] for d in r["drawing"]) or r["model"]
            c.setFillColor(C(RED)); c.circle(xs[0] + 5, ay + 2.5, 5, stroke=0, fill=1)
            c.setFillColor(colors.white); c.setFont("Helvetica-Bold", 6); c.drawCentredString(xs[0] + 5, ay + 0.5, str(r["no"]))
            c.setFillColor(C(INK)); c.setFont("Helvetica-Bold", 7.8); c.drawString(xs[1], ay, call[:26])
            c.drawString(xs[2], ay, s_)
            c.setFillColor(C(RED)); c.drawString(xs[3], ay, val)
            c.setFillColor(C("#5b6b80")); c.setFont("Helvetica", 7.5)
            c.drawString(xs[4], ay, ("%s – %s  (%s)" % (f3(lim[0]), f3(lim[1]), (r["tol"] or lim[2])[:14])) if lim else "pass / fail check")
            if "sn:" + s_ in sections:
                cover_links.append(((M + 4, ay - 3, M + 4 + LW, ay + 9), ("page", start["sn:" + s_])))
        if len(fails) > len(shown):
            ay -= 11; c.setFont("Helvetica", 7.2); c.setFillColor(C("#5b6b80"))
            c.drawString(M + 24, ay, "+ %d more - see the results table" % (len(fails) - len(shown)))
    # right column: the 3D model itself (Adobe) on top of its picture
    bx0, by0 = M + LW + 20, 64
    box3d = (bx0, by0, PW - M, PH - 56)
    c.setFillColor(C("#f4f6f9")); c.setStrokeColor(C("#d5dbe3")); c.roundRect(bx0, by0, box3d[2] - bx0, box3d[3] - by0, 8, stroke=1, fill=1)
    if iso_png is not None:
        iw, ih = iso_png.size; bw_, bh_ = box3d[2] - bx0 - 30, box3d[3] - by0 - 30; s_ = min(bw_ / iw, bh_ / ih)
        c.drawImage(ImageReader(iso_png), bx0 + 15 + (bw_ - iw * s_) / 2, by0 + 15 + (bh_ - ih * s_) / 2, iw * s_, ih * s_, mask="auto")
    c.setFont("Helvetica", 6.5); c.setFillColor(C("#5b6b80"))
    c.drawString(bx0, by0 - 10, "3D CAD model: drag to turn, scroll to zoom, right-click > Views.")
    bw_ = 210
    pill_button(c, PW - M - bw_, by0 - 28, bw_, 17, "OPEN THE 3D INSPECTION VIEWER  >", fill=ACC, fg="#ffffff", stroke=ACC, size=8)
    cover_links.append(((PW - M - bw_, by0 - 28, PW - M, by0 - 11), ("page", start["viewer"])))
    # contents
    cy_ = max(ay - 22, 120)
    c.setFont("Helvetica-Bold", 7.5); c.setFillColor(C("#5b6b80")); c.drawString(M + 4, cy_, "IN THIS REPORT")
    entries = [("3D inspection viewer", "viewer"), ("Results table", "matrix")]
    if "drawing" in sections: entries.append(("Drawing, ballooned", "drawing"))
    for k_ in sn_keys: entries.append(("Drawing S/N %s (NG)" % k_[3:] if k_[3:] in ser_ng else "Drawing S/N %s" % k_[3:], k_))
    if cmm_keys: entries.append(("CMM reports (%d)" % len(cmm_keys), cmm_keys[0]))
    for i, (txt, key) in enumerate(entries[:12]):
        x_ = M + 4 + (i % 3) * (LW / 3); y_ = cy_ - 12 - (i // 3) * 11
        c.setFillColor(C(PRI)); c.setFont("Helvetica-Bold", 7.5); c.drawString(x_, y_, txt)
        tw = c.stringWidth(txt, "Helvetica-Bold", 7.5)
        c.setFillColor(C("#5b6b80")); c.setFont("Helvetica", 6.5); c.drawString(x_ + tw + 3, y_, "p.%d" % (start[key] + 1))
        cover_links.append(((x_ - 2, y_ - 3, x_ + tw + 20, y_ + 8), ("page", start[key])))
    # sign-off
    sy = 34
    c.setFont("Helvetica", 6); c.setFillColor(C("#5b6b80"))
    words, line, yy = brand["statement"].split(), "", sy + 24
    for wd in words:
        if c.stringWidth(line + " " + wd, "Helvetica", 6) > LW: c.drawString(M + 4, yy, line.strip()); yy -= 7.5; line = ""
        line += " " + wd
    c.drawString(M + 4, yy, line.strip())
    for i, (lab, who) in enumerate((("Inspected by", brand.get("inspector")), ("Approved by", brand.get("approver")), ("Date", today))):
        x_ = M + 4 + i * (LW / 3)
        c.setStrokeColor(C("#9aa7b8")); c.line(x_, sy, x_ + LW / 3 - 12, sy)
        c.setFillColor(C("#5b6b80")); c.setFont("Helvetica", 6.5); c.drawString(x_, sy - 8, lab)
        if who: c.setFillColor(C(INK)); c.setFont("Helvetica-Bold", 7.5); c.drawString(x_, sy + 3, who)
    c.showPage(); c.save(); cover = buf.getvalue()

    # ------------------------------------------------------------ assemble
    progress("  assembling %d pages" % total)
    w = PdfWriter()
    ang_pages = PdfReader(io.BytesIO(base_buf.getvalue())).pages
    lay_pages = {L: PdfReader(io.BytesIO(lay_bufs[L].getvalue())).pages for L in layers}
    pan_pages = PdfReader(io.BytesIO(pan_buf.getvalue())).pages
    leg_page = PdfReader(io.BytesIO(leg_buf.getvalue())).pages[0]

    def ocg(name):
        return w._add_object(DictionaryObject({NameObject("/Type"): NameObject("/OCG"), NameObject("/Name"): TextStringObject(name)}))
    ser_ocg = [ocg("All parts" if L == "ALL" else "S/N " + L) for L in layers]
    ang_ocg = [ocg("Angle %d" % (i + 1)) for i in range(nkeys)]

    def ocmd(a_, b_):
        return w._add_object(DictionaryObject({NameObject("/Type"): NameObject("/OCMD"),
                                               NameObject("/OCGs"): ArrayObject([a_, b_]), NameObject("/P"): NameObject("/AllOn")}))

    def as_xobject(page, oc=None):
        xo = StreamObject(); xo.set_data(page.get_contents().get_data())
        xo.update({NameObject("/Type"): NameObject("/XObject"), NameObject("/Subtype"): NameObject("/Form"),
                   NameObject("/BBox"): ArrayObject([FloatObject(0), FloatObject(0), FloatObject(PW), FloatObject(PH)]),
                   NameObject("/Resources"): page["/Resources"].clone(w)})
        if oc is not None: xo[NameObject("/OC")] = oc
        return w._add_object(xo)

    def add_with_xobjects(page, xobjs):
        w.add_page(page); pg = w.pages[-1]
        res = pg["/Resources"]
        xd = res.get("/XObject"); xd = xd.get_object() if xd is not None else DictionaryObject()
        ops = []
        for i, ref in enumerate(xobjs):
            nm = "/Ly%d" % i; xd[NameObject(nm)] = ref; ops.append("q %s Do Q" % nm)
        res[NameObject("/XObject")] = xd
        pre = StreamObject(); pre.set_data(b"q\n"); post = StreamObject(); post.set_data(("Q\n" + "\n".join(ops) + "\n").encode())
        cont = pg.raw_get("/Contents")
        arr = ArrayObject([w._add_object(pre)])
        if isinstance(cont.get_object(), ArrayObject): arr += cont.get_object()
        else: arr.append(cont)
        arr.append(w._add_object(post)); pg[NameObject("/Contents")] = arr
        return pg

    for item in plan:
        if item == "cover":
            for p_ in PdfReader(io.BytesIO(cover)).pages: w.add_page(p_)
        elif item == "viewer":
            xs = []
            for fi in range(nkeys):
                xs.append(as_xobject(ang_pages[fi], ang_ocg[fi]))
                for li, L in enumerate(layers):
                    xs.append(as_xobject(lay_pages[L][fi], ocmd(ang_ocg[fi], ser_ocg[li])))
            xs += [as_xobject(pan_pages[i], ser_ocg[i]) for i in range(len(layers))]
            xs.append(as_xobject(leg_page))
            add_with_xobjects(PdfReader(io.BytesIO(vb_buf.getvalue())).pages[0], xs)
        else:
            for p_ in PdfReader(io.BytesIO(sections[item])).pages: w.add_page(p_)
    pages = w.pages

    def set_state(group, target):
        return DictionaryObject({NameObject("/S"): NameObject("/SetOCGState"), NameObject("/PreserveRB"): BooleanObject(False),
                                 NameObject("/State"): ArrayObject([NameObject("/OFF")] + list(group) + [NameObject("/ON"), target])})

    def link(pg_index, rect, action, oc=None):
        if action[0] == "page":
            a = DictionaryObject({NameObject("/S"): NameObject("/GoTo"),
                                  NameObject("/D"): ArrayObject([pages[action[1]].indirect_reference, NameObject("/XYZ"), NullObject(), NullObject(), NullObject()])})
        else:
            a = action[1]
        an = DictionaryObject({NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject("/Link"),
                               NameObject("/Rect"): ArrayObject([FloatObject(round(v_, 2)) for v_ in rect]),
                               NameObject("/Border"): ArrayObject([NumberObject(0)] * 3), NameObject("/H"): NameObject("/O"), NameObject("/A"): a})
        if oc is not None: an[NameObject("/OC")] = oc
        pg = pages[pg_index]
        ann = pg.get("/Annots"); ann = ann.get_object() if ann is not None else ArrayObject()
        ann.append(w._add_object(an)); pg[NameObject("/Annots")] = ann

    vp = start["viewer"]
    for rect, act in cover_links: link(0, rect, act)
    for fi, rect, tgt in links["viewer"]:                      # turning: only the current angle's links are live
        link(vp, rect, ("ocg", set_state(ang_ocg, ang_ocg[keys.index(tgt)])), oc=ang_ocg[fi])
    for nm, (bx, w_) in preset_x.items():
        link(vp, (bx, RY - 18, bx + w_, RY - 4), ("ocg", set_state(ang_ocg, ang_ocg[keys.index(PRESETS[nm])])))
    if len(layers) > 1:
        for name, rect in chip_rects:
            link(vp, rect, ("ocg", set_state(ser_ocg, ser_ocg[layers.index(name)])))
    w._root_object[NameObject("/OCProperties")] = DictionaryObject({
        NameObject("/OCGs"): ArrayObject(ser_ocg + ang_ocg),
        NameObject("/D"): DictionaryObject({
            NameObject("/Name"): TextStringObject("Inspection results"),
            NameObject("/ON"): ArrayObject([ser_ocg[0], ang_ocg[iso_i]]),
            NameObject("/OFF"): ArrayObject(ser_ocg[1:] + [o for i, o in enumerate(ang_ocg) if i != iso_i]),
            NameObject("/Order"): ArrayObject([TextStringObject("Show results for")] + ser_ocg) if False else ArrayObject(ser_ocg),
            NameObject("/RBGroups"): ArrayObject([ArrayObject(ser_ocg), ArrayObject(ang_ocg)])})})

    # 3D CAD model on the cover, over its picture
    if u3d:
        va = ArrayObject()
        for nm, key in (("Iso", (2, 30)), ("Front", (0, 0)), ("Top", "T"), ("Right", (4, 0)), ("Back", (8, 0)), ("Left", (12, 0)), ("Bottom", "B")):
            r_, u_, d_ = cam_from(*frame_angles(key))
            dist = radius / math.sin(math.radians(15)) * 1.05
            m = [*r_, *(-u_), *(-d_), *(d_ * dist)]
            va.append(w._add_object(DictionaryObject({
                NameObject("/Type"): NameObject("/3DView"), NameObject("/XN"): TextStringObject(nm), NameObject("/IN"): TextStringObject(nm),
                NameObject("/MS"): NameObject("/M"), NameObject("/C2W"): ArrayObject([FloatObject(round(float(x_), 6)) for x_ in m]),
                NameObject("/CO"): FloatObject(round(dist, 4)),
                NameObject("/P"): DictionaryObject({NameObject("/Subtype"): NameObject("/P"), NameObject("/PS"): NameObject("/Min"), NameObject("/FOV"): FloatObject(30)}),
                NameObject("/BG"): DictionaryObject({NameObject("/Type"): NameObject("/3DBG"), NameObject("/C"): ArrayObject([FloatObject(.957), FloatObject(.965), FloatObject(.976)])}),
                NameObject("/RM"): DictionaryObject({NameObject("/Type"): NameObject("/3DRenderMode"), NameObject("/Subtype"): NameObject("/SolidOutline")}),
                NameObject("/LS"): DictionaryObject({NameObject("/Type"): NameObject("/3DLightingScheme"), NameObject("/Subtype"): NameObject("/CAD")})})))
        s3d = StreamObject(); s3d.set_data(u3d)
        s3d.update({NameObject("/Type"): NameObject("/3D"), NameObject("/Subtype"): NameObject("/U3D"), NameObject("/VA"): va, NameObject("/DV"): NumberObject(0)})
        an = DictionaryObject({
            NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject("/3D"),
            NameObject("/Rect"): ArrayObject([FloatObject(v_) for v_ in box3d]), NameObject("/F"): NumberObject(4),
            NameObject("/Contents"): TextStringObject("3D model " + (info.get("step") or "")),
            NameObject("/3DD"): w._add_object(s3d), NameObject("/3DV"): NameObject("/D"),
            NameObject("/3DA"): DictionaryObject({NameObject("/A"): NameObject("/PV"), NameObject("/D"): NameObject("/PI"),
                                                  NameObject("/TB"): BooleanObject(True), NameObject("/NP"): BooleanObject(False)}),
            NameObject("/3DI"): BooleanObject(True)})
        pg = pages[0]
        ann = pg.get("/Annots"); ann = ann.get_object() if ann is not None else ArrayObject()
        ann.append(w._add_object(an)); pg[NameObject("/Annots")] = ann

    # footer on every page
    for i, pg in enumerate(pages):
        Wd, Hd = float(pg.mediabox.width), float(pg.mediabox.height)
        ob = io.BytesIO(); cc = rl.Canvas(ob, pagesize=(Wd, Hd))
        cc.setFont("Helvetica", 6); cc.setFillColor(C("#7a8696"))
        cc.drawString(M, 8, "%s  ·  %s  ·  %s  ·  %s" % (brand["company"], brand["address"], brand["phone"], brand["email"]))
        cc.drawRightString(Wd - M, 8, "Report %s  ·  page %d of %d" % (report_no, i + 1, total))
        cc.save(); pg.merge_page(PdfReader(io.BytesIO(ob.getvalue())).pages[0])

    w.add_outline_item("Cover - verdict and what needs attention", 0)
    w.add_outline_item("3D inspection viewer", start["viewer"])
    w.add_outline_item("Results table", start["matrix"])
    if "drawing" in sections: w.add_outline_item("Customer drawing (ballooned)", start["drawing"])
    for k_ in sn_keys: w.add_outline_item("Drawing S/N %s%s" % (k_[3:], " (NG)" if k_[3:] in ser_ng else ""), start[k_])
    if cmm_keys:
        par = w.add_outline_item("CMM reports", start[cmm_keys[0]])
        for k_ in cmm_keys:
            s_, path = reps[int(k_[4:])]
            w.add_outline_item(("S/N %s - " % s_ if s_ else "") + os.path.basename(path), start[k_], parent=par)
    for path in B.attach:
        try: w.add_attachment(os.path.basename(path), open(path, "rb").read())
        except Exception as e: progress("  could not attach %s: %s" % (path, e))
    w.pdf_header = b"%PDF-1.7"
    try: w.add_metadata({"/Title": "%s - inspection report %s" % (title, report_no), "/Author": brand["company"], "/Creator": "step2pdf3d"})
    except Exception as e: print("WARN no PDF title set (%s)" % e)
    w.page_mode = "/UseOutlines"
    try:   # file-size optimisation only; the argument was renamed in pypdf 7, and a failure here must never lose the report
        try: w.compress_identical_objects(remove_duplicates=True, remove_unreferenced=True)
        except TypeError: w.compress_identical_objects(remove_identicals=True, remove_orphans=True)
    except Exception as e:
        print("WARN could not compress the PDF (%s)" % e)
    with open(out, "wb") as fh:
        w.write(fh)
    return {"pages": total, "verdict": verdict, "report_no": report_no}
