#!/usr/bin/env python3
"""
step2pdf3d  -  STEP model  ->  Adobe 3D PDF + dimension table
(standalone tool, job-shop version 0.2)

Also writes PART_3D.html: the live 3D viewer. Each drawing view floats on the model where it belongs,
every drawing dimension stays where it was on the drawing but always turns to face you, and measured
results (typed in, or imported from a CMM export) are tagged on each one in green / red.
Save the results from the viewer, then:  python step2pdf3d.py PART.step --qc PART_results.json
to freeze them into the PDF.

  python step2pdf3d.py PART.step [--drawing CUSTOMER.pdf] [--out PART_3D.pdf]
                       [--part-no 086002] [--rev 10] [--u3d ready_made.u3d]

What it does
  1. Reads the STEP file (OpenCascade via cadquery-ocp).
  2. Measures the model: overall size, volume, every hole (diameter, depth,
     THRU / blind, counterbores, possible tapped size), bosses, fillet / arc
     radii, chamfers / countersinks (included angle), step heights along X/Y/Z.
  3. Tessellates the model and writes U3D (pymeshlab), embeds it in a PDF as a
     real 3D annotation (rotate / zoom / named views in Adobe Acrobat / Reader).
  4. Writes the dimension table on the next pages; every row has a number.
  5. If a customer drawing is given (or a PDF with the same name sits next to
     the STEP), reads every dimension on it, matches each one to the model,
     and adds the ones the model cannot show (tolerances, threads, notes,
     linear dims between features) as "drawing only" rows. The drawing pages
     are appended with balloons carrying the same row numbers.

Units: mm (STEP files are converted to mm on read).
"""
import argparse, json, math, os, re, sys, io, tempfile
from collections import defaultdict

import numpy as np

VERSION = "0.5"
TAP_DRILL = {2.5: "M3", 3.3: "M4", 4.2: "M5", 5.0: "M6", 6.0: "M7", 6.8: "M8",
             8.5: "M10", 10.2: "M12", 12.0: "M14", 14.0: "M16", 17.5: "M20", 21.0: "M24"}
THREAD_DRILL = {v: k for k, v in TAP_DRILL.items()}            # "M6" -> 5.0
THREAD_MAJOR = {"M%d" % m: float(m) for m in (3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24)}


def _st(cls, name):
    """A static OCP method under either of its names: older builds call it Name_s, newer ones plain Name."""
    return getattr(cls, name + "_s", None) or getattr(cls, name)


def f2(x):
    return ("%.3f" % x).rstrip("0").rstrip(".") if abs(x - round(x, 2)) > 1e-6 else "%.2f" % x


# ----------------------------------------------------------------------------
# 1. STEP reading and measuring (OpenCascade)
# ----------------------------------------------------------------------------
def load_step(path):
    from OCP.STEPControl import STEPControl_Reader
    from OCP.IFSelect import IFSelect_RetDone
    r = STEPControl_Reader()
    if r.ReadFile(path) != IFSelect_RetDone:
        raise SystemExit("Could not read STEP file: " + path)
    r.TransferRoots()
    return r.OneShape()


def _vec(p):
    return np.array([p.X(), p.Y(), p.Z()], float)


def _canon_dir(d):
    d = d / np.linalg.norm(d)
    i = int(np.argmax(np.abs(d)))
    return -d if d[i] < 0 else d


def analyse(shape):
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopAbs import TopAbs_FACE, TopAbs_SOLID, TopAbs_IN
    from OCP.TopoDS import TopoDS
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Plane, GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Torus
    from OCP.BRepGProp import BRepGProp, BRepGProp_Face
    from OCP.GProp import GProp_GProps
    from OCP.BRepClass3d import BRepClass3d_SolidClassifier
    from OCP.gp import gp_Pnt, gp_Vec

    box = Bnd_Box()
    _st(BRepBndLib, "AddOptimal")(shape, box, True, False)
    try:
        x0, y0, z0, x1, y1, z1 = box.Get()
    except TypeError:
        # newer OCP builds cannot return Bnd_Box::Get() ("Unregistered type : Bnd_Box::Limits"): read the two corners instead
        cmin, cmax = box.CornerMin(), box.CornerMax()
        x0, y0, z0, x1, y1, z1 = cmin.X(), cmin.Y(), cmin.Z(), cmax.X(), cmax.Y(), cmax.Z()
    bmin, bmax = np.array([x0, y0, z0]), np.array([x1, y1, z1])

    gp = GProp_GProps(); _st(BRepGProp, "VolumeProperties")(shape, gp); volume = gp.Mass()
    gs = GProp_GProps(); _st(BRepGProp, "SurfaceProperties")(shape, gs); area = gs.Mass()

    solids = []
    ex = TopExp_Explorer(shape, TopAbs_SOLID)
    while ex.More():
        solids.append(ex.Current()); ex.Next()
    if not solids:
        solids = [shape]

    def inside(pt):
        p = gp_Pnt(*map(float, pt))
        for s in solids:
            c = BRepClass3d_SolidClassifier(s, p, 1e-6)
            if c.State() == TopAbs_IN:
                return True
        return False

    def normal_at(face, u, v):
        p, n = gp_Pnt(), gp_Vec()
        BRepGProp_Face(face).Normal(u, v, p, n)
        nv = np.array([n.X(), n.Y(), n.Z()])
        L = np.linalg.norm(nv)
        return _vec(p), (nv / L if L > 0 else nv)

    cyl = defaultdict(lambda: {"span": 0.0, "t": [], "concave": 0, "convex": 0, "faces": 0})
    cones, tori, planes = [], [], defaultdict(set)
    ex = TopExp_Explorer(shape, TopAbs_FACE)
    while ex.More():
        face = _st(TopoDS, "Face")(ex.Current()); ex.Next()
        ad = BRepAdaptor_Surface(face, True)
        st = ad.GetType()
        u0, u1, v0, v1 = ad.FirstUParameter(), ad.LastUParameter(), ad.FirstVParameter(), ad.LastVParameter()
        um, vm = (u0 + u1) / 2, (v0 + v1) / 2
        if st == GeomAbs_Plane:
            d = _vec(ad.Plane().Axis().Direction())
            for i in range(3):
                if abs(abs(d[i]) - 1) < 1e-6:
                    planes[i].add(round(_vec(ad.Plane().Location())[i] - bmin[i], 3))
        elif st == GeomAbs_Cylinder:
            c = ad.Cylinder(); r = c.Radius()
            d = _canon_dir(_vec(c.Axis().Direction())); o = _vec(c.Axis().Location())
            foot = o - np.dot(o, d) * d                       # axis point closest to origin
            key = (tuple(np.round(d, 4)), tuple(np.round(foot, 2)), round(r, 4))
            g = cyl[key]
            g["span"] += abs(u1 - u0); g["faces"] += 1
            for vv in (v0, v1):
                g["t"].append(float(np.dot(_vec(ad.Value(um, vv)), d)))
            p, n = normal_at(face, um, vm)
            radial = (p - foot) - np.dot(p - foot, d) * d
            if np.dot(n, radial) < 0: g["concave"] += 1
            else: g["convex"] += 1
            g.update(d=d, foot=foot, r=r)
        elif st == GeomAbs_Cone:
            c = ad.Cone(); a = c.SemiAngle(); R = c.RefRadius()
            rads = [abs(R + vv * math.sin(a)) for vv in (v0, v1)]
            d = _canon_dir(_vec(c.Axis().Direction()))
            o = _vec(c.Axis().Location())
            cones.append({"angle": round(math.degrees(2 * abs(a)), 2), "dmax": 2 * max(rads),
                          "dmin": 2 * min(rads), "d": d, "foot": o - np.dot(o, d) * d})
        elif st == GeomAbs_Torus:
            tori.append(round(ad.Torus().MinorRadius(), 4))

    # ---- turn cylinder groups into features ----
    full, arcs = [], defaultdict(int)
    for g in cyl.values():
        if g["span"] >= 2 * math.pi * 0.98:
            g["t0"], g["t1"] = min(g["t"]), max(g["t"])
            g["hole"] = g["concave"] >= g["convex"]
            full.append(g)
        else:
            kind = "fillet" if g["span"] <= math.pi / 2 + 0.05 else "arc"
            arcs[(kind, round(g["r"], 3), g["concave"] >= g["convex"])] += 1
    for r in tori:
        arcs[("fillet", round(r, 3), None)] += 1

    # stack coaxial holes (counterbores, stepped bores)
    stacks = defaultdict(list)
    for g in full:
        if g["hole"]:
            stacks[(tuple(np.round(g["d"], 4)), tuple(np.round(g["foot"], 2)))].append(g)
    holes = []
    for parts in stacks.values():
        parts.sort(key=lambda g: -g["r"])
        d, foot = parts[0]["d"], parts[0]["foot"]
        t0 = min(p["t0"] for p in parts); t1 = max(p["t1"] for p in parts)
        rmin = min(p["r"] for p in parts)
        probe = rmin * 0.8 + 0.5
        open0 = not inside(foot + d * (t0 - probe))
        open1 = not inside(foot + d * (t1 + probe))
        thru = open0 and open1
        # which end is the entry: the end of the biggest diameter
        big = parts[0]
        entry_top = abs(big["t1"] - t1) < abs(big["t0"] - t0)
        entry_t = t1 if entry_top else t0
        centre = foot + d * entry_t - bmin
        steps = []
        for p in parts:
            depth = (entry_t - p["t0"]) if entry_top else (p["t1"] - entry_t)
            steps.append({"dia": 2 * p["r"], "len": p["t1"] - p["t0"], "depth": depth})
        ax = "XYZ"[int(np.argmax(np.abs(d)))] if np.max(np.abs(d)) > 0.9999 else "skew"
        holes.append({"steps": steps, "thru": thru, "axis": ax, "centre": centre})

    bosses = [{"dia": 2 * g["r"], "len": g["t1"] - g["t0"],
               "axis": "XYZ"[int(np.argmax(np.abs(g["d"])))]} for g in full if not g["hole"]]

    # group identical holes into patterns
    pat = defaultdict(list)
    for h in holes:
        sig = (tuple((round(s["dia"], 3), round(s["depth"], 2)) for s in h["steps"]), h["thru"], h["axis"])
        pat[sig].append(h)

    size = bmax - bmin
    levels = {}
    for i in range(3):
        lv = sorted(v for v in planes[i] if 0.01 < v < size[i] - 0.01)
        levels["XYZ"[i]] = lv
    return {"size": size, "bmin": bmin, "bmax": bmax, "volume": volume, "area": area,
            "patterns": list(pat.values()), "bosses": bosses, "arcs": arcs,
            "cones": cones, "levels": levels}


# ----------------------------------------------------------------------------
# 2. Feature rows (one numbered row per inspectable dimension)
# ----------------------------------------------------------------------------
def model_rows(A):
    rows = []

    half = A["size"] / 2

    def add(feature, nominal, kind, value, note="", where="", anchors=None):
        rows.append({"feature": feature, "model": nominal, "kind": kind, "value": value,
                     "note": note, "where": where, "drawing": [], "tol": "",
                     "anchors": [list(map(float, a)) for a in (anchors or [])]})   # 3D points, part centre = 0

    sx, sy, sz = A["size"]
    add("Overall length (X)", f2(sx), "lin", sx, anchors=[(0, -half[1], -half[2])])
    add("Overall width (Y)", f2(sy), "lin", sy, anchors=[(half[0], 0, -half[2])])
    add("Overall height (Z)", f2(sz), "lin", sz, anchors=[(half[0], -half[1], 0)])

    for group in sorted(A["patterns"], key=lambda g: -g[0]["steps"][-1]["dia"]):
        h = group[0]; n = len(group)
        cnt = ("%dx " % n) if n > 1 else ""
        pos = "; ".join("(%s, %s, %s)" % tuple(f2(c) for c in g["centre"]) for g in group[:6])
        if n > 6: pos += "; +%d more" % (n - 6)
        last = len(h["steps"]) - 1
        for i, s in enumerate(h["steps"]):
            role = "Hole" if len(h["steps"]) == 1 else ("Bore" if i == last else "Counterbore")
            hint = ""
            if i == last:
                for dd, m in TAP_DRILL.items():
                    if abs(s["dia"] - dd) < 0.06:
                        hint = "tap drill for %s?" % m
                for m, maj in THREAD_MAJOR.items():
                    if maj <= 12 and abs(s["dia"] - maj) < 0.01 and not hint:
                        hint = "%s modelled at major dia?" % m
            anc = [g["centre"] - half for g in group]
            add("%s%s %s axis" % (cnt, role, h["axis"]), "Ø" + f2(s["dia"]), "dia", s["dia"], hint, pos, anc)
            if i == last and h["thru"]:
                rows[-1]["model"] += " THRU"
            else:
                add("%s%s depth" % (cnt, role), f2(s["depth"]) + " deep", "lin", s["depth"], "", pos, anc)

    for b in sorted(A["bosses"], key=lambda b: -b["dia"]):
        add("Boss / turned dia, %s axis" % b["axis"], "Ø" + f2(b["dia"]), "dia", b["dia"])
        add("Boss length", f2(b["len"]), "lin", b["len"])

    for (kind, r, concave), n in sorted(A["arcs"].items(), key=lambda kv: -kv[0][1]):
        what = {"fillet": "Fillet / round", "arc": "Arc / slot end"}[kind]
        if concave is True and kind == "fillet": what = "Inside corner radius"
        add(("%dx " % n if n > 1 else "") + what, "R" + f2(r), "rad", r)

    cg = defaultdict(int)
    for c in A["cones"]:
        cg[(c["angle"], round(c["dmax"], 2))] += 1
    for (ang, dm), n in sorted(cg.items()):
        what = "Countersink / chamfer" if ang >= 60 else "Taper"
        add(("%dx " % n if n > 1 else "") + what, "%s° incl x Ø%s" % (f2(ang), f2(dm)), "ang", ang)

    for ax, lv in A["levels"].items():
        for v in lv:
            add("Step / face at %s from %s min" % (ax, ax), f2(v), "lin", v)

    add("Volume (for material / mass)", "%s cm³" % f2(A["volume"] / 1000), "info", None)
    return rows


# ----------------------------------------------------------------------------
# 3. Customer drawing: read every dimension and match it to the model
# ----------------------------------------------------------------------------
NUM = r"(\d+(?:[.,]\d+)?)"
P_CNT = r"(?:(\d+)\s*[xX×]\s*)?"
RE_DIA = re.compile(r"^" + P_CNT + r"[Ø⌀∅]\s*" + NUM + r"(.*)$")
RE_RAD = re.compile(r"^" + P_CNT + r"(?:TRUE\s*)?R\s*" + NUM + r"(.*)$")
RE_THR = re.compile(r"^" + P_CNT + r"(M\d+(?:[.,]\d+)?)(?:\s*[xX×]\s*" + NUM + r")?(.*)$")
RE_ANG = re.compile(r"^" + P_CNT + NUM + r"\s*°(.*)$")
RE_LIN = re.compile(r"^" + P_CNT + NUM + r"(\s*(?:±|\+|-|[A-Za-z]\d{1,2}\b).*)?$")
RE_TOL = re.compile(r"^(±\s*\d+(?:[.,]\d+)?|[+-]\s*\d+(?:[.,]\d+)?(?:\s*/?\s*[+-]\s*\d+(?:[.,]\d+)?)?|[A-Za-z]\d{1,2})$")
SKIP_WORDS = re.compile(r"(SCALE|SHEET|DATE|DRAWN|CHECKED|APPROVED|REV|DWG|DRW|TITLE|MATERIAL|FINISH|WEIGHT|"
                        r"TOLERANCE|UNLESS|PROJECTION|SIZE|A[0-4]\b)", re.I)


def _num(s):
    return float(s.replace(",", "."))


def title_block(words, W, H):
    """Top-left corner of the title block (words like SCALE / DRW / REV in the bottom-right)."""
    tb = [w for w in words if SKIP_WORDS.search(w["text"]) and w["x0"] > W * 0.45 and w["top"] > H * 0.7]
    return min((w["x0"] for w in tb), default=W) - 4, min((w["top"] for w in tb), default=H) - 4


def read_drawing(path):
    """Return a list of drawing dimensions: {text,kind,value,count,tol,page,x0,top,x1,bottom,pw,ph}."""
    import pdfplumber
    dims = []
    with pdfplumber.open(path) as pdf:
        for pi, page in enumerate(pdf.pages):
            W, H = float(page.width), float(page.height)
            words = page.extract_words(keep_blank_chars=True, x_tolerance=1.5, y_tolerance=2,
                                       use_text_flow=False, extra_attrs=["size"])
            tb_x, tb_top = title_block(words, W, H)
            # merge a tolerance written just right of (or under) its value
            used = set()
            for i, w in enumerate(words):
                if i in used: continue
                t = w["text"].strip()
                if not t or (w["top"] > tb_top and w["x0"] > tb_x): continue
                box = [w["x0"], w["top"], w["x1"], w["bottom"]]
                for j, w2 in enumerate(words):
                    if j == i or j in used: continue
                    t2 = w2["text"].strip()
                    if RE_TOL.match(t2) and abs(w2["top"] - w["top"]) < w["bottom"] - w["top"] + 2 \
                            and 0 <= w2["x0"] - w["x1"] < 8:
                        t += " " + t2; used.add(j); box[2] = max(box[2], w2["x1"]); box[3] = max(box[3], w2["bottom"])
                d = parse_dim(t)
                if d:
                    d.update(page=pi, x0=box[0], top=box[1], x1=box[2], bottom=box[3], pw=W, ph=H)
                    dims.append(d)
    return dims


def parse_dim(t):
    t = t.replace("∅", "Ø").replace("⌀", "Ø").strip()
    for kind, rx in (("thr", RE_THR), ("dia", RE_DIA), ("rad", RE_RAD), ("ang", RE_ANG), ("lin", RE_LIN)):
        m = rx.match(t)
        if not m: continue
        cnt = int(m.group(1)) if m.group(1) else 1
        if kind == "thr":
            val, tol = THREAD_MAJOR.get(m.group(2).replace(",", ".").split(".")[0], None), ""
            return {"text": t, "kind": "thr", "value": val, "thread": m.group(2), "count": cnt, "tol": tol}
        v = _num(m.group(2)); rest = (m.group(3) or "").strip()
        tm = re.search(r"(±\s*\d+(?:[.,]\d+)?|[+-]\s*\d+(?:[.,]\d+)?(?:\s*/?\s*[+-]\s*\d+(?:[.,]\d+)?)?|\b[A-Za-z]\d{1,2}\b)", rest)
        tol = tm.group(1) if tm else ""
        if kind == "lin" and not ("," in m.group(2) or "." in m.group(2) or tol) and not (1 <= v <= 3000):
            return None
        if kind == "lin" and len(t) > 30:
            return None
        return {"text": t, "kind": kind, "value": v, "count": cnt, "tol": tol}
    return None


def tol_band(tol):
    nums = [abs(_num(x)) for x in re.findall(r"\d+(?:[.,]\d+)?", tol or "")]
    return max(nums) if nums else 0.0


def merge_drawing(rows, dims):
    """Attach each drawing dimension to the model row it matches; unmatched ones become new rows."""
    extra = []
    for d in dims:
        best, bd = None, 1e9
        lim = max(0.02, tol_band(d["tol"]))
        for r in rows:
            if r["value"] is None: continue
            if d["kind"] == "thr":
                ok = r["kind"] == "dia" and (d["thread"] in r["note"] or
                                             abs(r["value"] - THREAD_DRILL.get(d["thread"], -9)) < 0.06)
                diff = 0 if ok else 1e9
            elif d["kind"] == r["kind"] or (d["kind"] == "lin" and r["kind"] == "dia"):
                diff = abs(r["value"] - d["value"])
                if d["kind"] == "lin" and r["kind"] == "dia": diff += 0.001   # prefer real linear match
            else:
                continue
            if diff <= lim and diff < bd and (not r["drawing"] or d["kind"] != "lin"):
                best, bd = r, diff
        if best is None:   # a linear value may still match a hole position coordinate
            if d["kind"] == "lin":
                for r in rows:
                    if r["where"] and any(abs(_num(c) - d["value"]) <= lim
                                          for c in re.findall(r"-?\d+(?:\.\d+)?", r["where"])):
                        best = r; d["as_position"] = True; break
        if best is not None and not d.get("as_position"):
            best["drawing"].append(d)
            if d["tol"]: best["tol"] = d["tol"]
        else:
            extra.append(d)
    for d in extra:
        what = {"dia": "Diameter", "rad": "Radius", "ang": "Angle", "lin": "Linear dimension",
                "thr": "Thread"}[d["kind"]]
        if d.get("as_position"): what = "Hole position (check)"
        rows.append({"anchors": [], "feature": what + " (drawing only)", "model": "= hole centre" if d.get("as_position") else "-", "kind": d["kind"], "value": d["value"],
                     "note": "not measurable on model - check on drawing" if not d.get("as_position")
                     else "matches a hole centre coordinate", "where": "", "drawing": [d], "tol": d["tol"]})
    for i, r in enumerate(rows, 1):
        r["no"] = i
    return rows



# ----------------------------------------------------------------------------
# 3b. Tolerances (drawing callout, ISO 286 fits, ISO 2768 general) and QC results
# ----------------------------------------------------------------------------
BINS = [3, 6, 10, 18, 30, 50, 80, 120, 180, 250, 315, 400, 500]
IT = {5: [4, 5, 6, 8, 9, 11, 13, 15, 18, 20, 23, 25, 27], 6: [6, 8, 9, 11, 13, 16, 19, 22, 25, 29, 32, 36, 40],
      7: [10, 12, 15, 18, 21, 25, 30, 35, 40, 46, 52, 57, 63], 8: [14, 18, 22, 27, 33, 39, 46, 54, 63, 72, 81, 89, 97],
      9: [25, 30, 36, 43, 52, 62, 74, 87, 100, 115, 130, 140, 155],
      10: [40, 48, 58, 70, 84, 100, 120, 140, 160, 185, 210, 230, 250],
      11: [60, 75, 90, 110, 130, 160, 190, 220, 250, 290, 320, 360, 400]}
FD = {"g": [2, 4, 5, 6, 7, 9, 10, 12, 14, 15, 17, 18, 20], "f": [6, 10, 13, 16, 20, 25, 30, 36, 43, 50, 56, 62, 68]}
GEN = {"f": [(3, .05), (6, .05), (30, .1), (120, .15), (400, .2), (1000, .3), (2000, .5)],
       "m": [(3, .1), (6, .1), (30, .2), (120, .3), (400, .5), (1000, .8), (2000, 1.2)],
       "c": [(3, .2), (6, .3), (30, .5), (120, .8), (400, 1.2), (1000, 2), (2000, 3)]}
GENR = {"f": [(3, .2), (6, .5), (1e9, 1)], "m": [(3, .2), (6, .5), (1e9, 1)], "c": [(3, .4), (6, 1), (1e9, 2)]}


def limits(nom, tol, kind, general="m"):
    """(low, high, how) for a nominal and its callout tolerance; ISO 2768 general tolerance if none."""
    if nom is None or kind in ("thr", "info"):
        return None
    t = (tol or "").replace(",", ".").replace(" ", "")
    m = re.match(r"^±(\d*\.?\d+)$", t)
    if m:
        a = float(m.group(1)); return (nom - a, nom + a, "±" + m.group(1))
    if t[:1] in "+-" and t:
        vals = [float(x) for x in re.findall(r"[+-]\d*\.?\d+", t)]
        if len(vals) == 1: vals.append(0.0)
        return (nom + min(vals), nom + max(vals), t)
    m = re.match(r"^([A-Za-z]{1,2})(\d{1,2})$", t)
    if m and 0 < nom <= 500 and int(m.group(2)) in IT:
        L, i = m.group(1), next(k for k, b in enumerate(BINS) if nom <= b)
        T, l, hole = IT[int(m.group(2))][i] / 1000, m.group(1).lower(), m.group(1)[0].isupper()
        dev = None
        if l == "h": dev = (0, T) if hole else (-T, 0)
        elif l == "js": dev = (-T / 2, T / 2)
        elif l in FD:
            d = FD[l][i] / 1000; dev = (d, d + T) if hole else (-d - T, -d)
        if dev: return (nom + dev[0], nom + dev[1], t)
    if kind == "ang": return (nom - .5, nom + .5, "±0.5° general")
    table = GENR[general] if kind == "rad" else GEN[general]
    for up, a in table:
        if nom <= up: return (nom - a, nom + a, "±%g general (ISO 2768-%s)" % (a, general))
    return None


def set_limits(rows, general="m"):
    for r in rows:
        real = [d for d in r["drawing"] if not d.get("as_position")]
        nom = real[0]["value"] if real else r["value"]
        kind = real[0]["kind"] if real else r["kind"]
        r["nom"] = nom
        r["lim"] = limits(nom, r["tol"], kind, general)
    return rows


def parse_cmm(text):
    """CMM / spreadsheet export -> {balloon_no: [values]}. Needs a balloon/feature id column and an
    actual/measured column (found from the header); without a header: column 1 = id, column 2 = value."""
    lines = [l for l in text.splitlines() if l.strip()]
    if not lines: return {}
    sep = max([",", ";", "\t"], key=lambda c: sum(l.count(c) for l in lines[:20]))
    rows = [[c.strip().strip('"') for c in l.split(sep)] for l in lines]
    idc, mc, start = 0, 1, 0
    for i, r in enumerate(rows[:15]):
        low = [c.lower() for c in r]
        a = [j for j, c in enumerate(low) if re.search(r"balloon|char|^no\.?$|^#|feature|^id$|^dim|label|^name", c)]
        b = [j for j, c in enumerate(low) if re.search(r"actual|meas|^value$|result", c)]
        if a and b:
            idc, mc, start = a[0], b[0], i + 1; break
    res = defaultdict(list)
    for r in rows[start:]:
        if len(r) <= max(idc, mc): continue
        m = re.search(r"\d+", r[idc]); v = re.search(r"-?\d+(?:[.,]\d+)?", r[mc])
        if m and v: res[int(m.group())].append(float(v.group().replace(",", ".")))
        elif m and r[mc].strip().upper() in ("OK", "NG", "PASS", "FAIL"): res[int(m.group())].append(r[mc].strip().upper())
    return dict(res)


def load_qc(path):
    if path.lower().endswith(".json"):
        j = json.load(open(path, encoding="utf-8"))
        return {int(k): v.get("vals", []) for k, v in j.get("results", {}).items()}
    return parse_cmm(open(path, encoding="utf-8-sig", errors="replace").read())


def qc_status(row, vals):
    if not vals: return None
    st = "pass"
    for v in vals:
        if isinstance(v, str):
            if v.upper() in ("NG", "FAIL", "X"): st = "fail"
            continue
        lim = row.get("lim")
        if lim and not (lim[0] - 1e-9 <= v <= lim[1] + 1e-9): st = "fail"
    return st


def apply_qc(rows, qc):
    for r in rows:
        r["qc"] = qc.get(r["no"], [])
        r["status"] = qc_status(r, r["qc"])
    return rows


def qc_text(r):
    v = r.get("qc") or []
    if not v: return ""
    nums = [x for x in v if not isinstance(x, str)]
    if len(v) == 1: return f2(v[0]) if nums else v[0]
    if nums and r.get("lim"):
        worst = max(nums, key=lambda x: max(r["lim"][0] - x, x - r["lim"][1]))
        return "%d values, worst %s" % (len(v), f2(worst))
    return " / ".join(f2(x) if not isinstance(x, str) else x for x in v)


# ----------------------------------------------------------------------------
# 3c. Drawing views: find them, line each one up with the model, cut out its picture
# ----------------------------------------------------------------------------
PROJ = {"Front": ((1, 0, 0), (0, 0, 1), (0, -1, 0)), "Back": ((-1, 0, 0), (0, 0, 1), (0, 1, 0)),
        "Top": ((1, 0, 0), (0, 1, 0), (0, 0, 1)), "Bottom": ((1, 0, 0), (0, -1, 0), (0, 0, -1)),
        "Right": ((0, 1, 0), (0, 0, 1), (1, 0, 0)), "Left": ((0, -1, 0), (0, 0, 1), (-1, 0, 0))}


def detect_views(path):
    import pdfplumber
    views = []
    with pdfplumber.open(path) as pdf:
        for pi, page in enumerate(pdf.pages):
            W, H = float(page.width), float(page.height)
            tbx, tby = title_block(page.extract_words(), W, H)
            objs = []
            for o in list(page.lines) + list(page.rects) + list(page.curves):
                x0, x1, t, b = o["x0"], o["x1"], o["top"], o["bottom"]
                if x1 - x0 > 0.7 * W or b - t > 0.7 * H: continue          # sheet border
                if x1 > tbx and b >= tby: continue                          # title block
                if x1 - x0 < 0.5 and b - t < 0.5: continue
                objs.append((x0, t, x1, b, float(o.get("linewidth") or 0)))
            if not objs: continue
            gap = 0.015 * max(W, H)
            parent = list(range(len(objs)))

            def find(i):
                while parent[i] != i:
                    parent[i] = parent[parent[i]]; i = parent[i]
                return i
            grid = defaultdict(list)
            for i, (x0, t, x1, b, _) in enumerate(objs):
                for gx in range(int((x0 - gap / 2) // gap), int((x1 + gap / 2) // gap) + 1):
                    for gy in range(int((t - gap / 2) // gap), int((b + gap / 2) // gap) + 1):
                        grid[(gx, gy)].append(i)
            for lst in grid.values():
                r0 = find(lst[0])
                for j in lst[1:]:
                    rj = find(j)
                    if rj != r0: parent[rj] = r0
            groups = defaultdict(list)
            for i in range(len(objs)): groups[find(i)].append(objs[i])
            for g in groups.values():
                fx0 = min(o[0] for o in g); ft = min(o[1] for o in g); fx1 = max(o[2] for o in g); fb = max(o[3] for o in g)
                if max(fx1 - fx0, fb - ft) < 0.03 * W or min(fx1 - fx0, fb - ft) < 0.008 * W: continue
                lw = max(o[4] for o in g)
                geo = [o for o in g if o[4] >= 0.75 * lw] if lw > 0 else g
                m = 0.03 * max(W, H)
                views.append({"id": len(views) + 1, "page": pi, "pw": W, "ph": H,
                              "geo": [min(o[0] for o in geo), min(o[1] for o in geo), max(o[2] for o in geo), max(o[3] for o in geo)],
                              "crop": [max(0, fx0 - m), max(0, ft - m), min(W, fx1 + m), min(H, fb + m)]})
    return views


def auto_align(views, size):
    """Give every view a projection, rotation and scale (drawing points per mm) by matching its outline
    to the model's front / top / side outline. The viewer shows the result for you to confirm."""
    def ext(p, rot):
        r, u, _ = PROJ[p]; a, b = abs(np.dot(size, r)), abs(np.dot(size, u))
        return (b, a) if rot in (90, 270) else (a, b)
    for v in views:
        w, h = v["geo"][2] - v["geo"][0], v["geo"][3] - v["geo"][1]
        v["cand"] = []
        for p in ("Front", "Top", "Right"):
            for rot in (0, 90):
                a, b = ext(p, rot)
                if a <= 1e-6 or b <= 1e-6: continue
                s1, s2 = w / a, h / b
                err = abs(s1 - s2) / max(s1, s2)
                if err < 0.06: v["cand"].append((err + (0.01 if rot else 0), p, rot, (s1 + s2) / 2))
    scales = [c[3] for v in views for c in v["cand"]]
    S = max(scales, key=lambda s: sum(abs(x - s) / s < 0.04 for x in scales)) if scales else None
    for v in views:
        ok = [c for c in v["cand"] if S and abs(c[3] - S) / S < 0.04]
        if ok:
            c = min(ok); v.update(proj=c[1], rot=c[2], s=c[3], on=True)
        else:
            v.update(proj="Front", rot=0, s=S or 1.0, on=False)
        v["dx"] = v["dy"] = 0.0
        del v["cand"]
    # first / third angle: which side of the front view are the top and side views?
    fronts = [v for v in views if v["on"] and v["proj"] == "Front"]
    if fronts:
        f = max(fronts, key=lambda v: (v["geo"][2] - v["geo"][0]) * (v["geo"][3] - v["geo"][1]))
        fx, fy = (f["geo"][0] + f["geo"][2]) / 2, (f["geo"][1] + f["geo"][3]) / 2
        tops = [v for v in views if v["on"] and v["proj"] == "Top" and v["page"] == f["page"]]
        third = not tops or min(tops, key=lambda v: abs((v["geo"][0] + v["geo"][2]) / 2 - fx))["geo"][1] < fy
        for v in views:
            if not v["on"] or v["page"] != f["page"] or v is f: continue
            cx, cy = (v["geo"][0] + v["geo"][2]) / 2, (v["geo"][1] + v["geo"][3]) / 2
            if v["proj"] == "Top" and ((cy > fy) == third): v["proj"] = "Bottom"
            if v["proj"] == "Right" and ((cx < fx) == third): v["proj"] = "Left"
            if v["proj"] == "Front": v["proj"] = "Back"
        for v in views: v["angle"] = "third" if third else "first"
    return views


def view_images(path, views, dims):
    """Picture of each view (ink only, background see-through) with the dimension text erased,
    because the viewer writes those dimensions as labels that always face you."""
    import pdfplumber, base64
    from PIL import Image
    with pdfplumber.open(path) as pdf:
        for v in views:
            x0, t, x1, b = v["crop"]
            res = min(300, max(100, 1400 * 72 / max(1, x1 - x0)))
            im = pdf.pages[v["page"]].crop((x0, t, x1, b)).to_image(resolution=res).original.convert("L")
            a = 255 - np.asarray(im, dtype=np.float32)
            k = res / 72
            for d in dims:
                if d.get("view") == v["id"]:
                    a[max(0, int((d["top"] - t) * k) - 2):int((d["bottom"] - t) * k) + 2,
                      max(0, int((d["x0"] - x0) * k) - 2):int((d["x1"] - x0) * k) + 2] = 0
            rgba = np.zeros(a.shape + (4,), np.uint8)
            rgba[..., 0], rgba[..., 1], rgba[..., 2] = 25, 50, 110
            rgba[..., 3] = np.clip(a * 1.6, 0, 255).astype(np.uint8)
            bio = io.BytesIO(); Image.fromarray(rgba, "RGBA").save(bio, "PNG", optimize=True)
            v["img"] = "data:image/png;base64," + base64.b64encode(bio.getvalue()).decode()
    return views


def dims_to_views(dims, views):
    for d in dims:
        cx, cy = (d["x0"] + d["x1"]) / 2, (d["top"] + d["bottom"]) / 2
        inside = [v for v in views if v["page"] == d["page"] and v["crop"][0] <= cx <= v["crop"][2] and v["crop"][1] <= cy <= v["crop"][3]]
        d["view"] = min(inside, key=lambda v: (v["crop"][2] - v["crop"][0]) * (v["crop"][3] - v["crop"][1]))["id"] if inside else None


# ----------------------------------------------------------------------------
# 3d. Live viewer: one self-contained HTML page (model + drawing views + labels + QC entry)
# ----------------------------------------------------------------------------
def build_html(out, rows, A, V, F, E, views, title, part_key, general):
    import base64
    tpl = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "viewer_template.html"), encoding="utf-8").read()
    b64 = lambda arr: base64.b64encode(arr.tobytes()).decode()
    data = {
        "title": title, "part": part_key, "general": general, "version": VERSION,
        "size": [float(x) for x in A["size"]],
        "mesh": {"pos": b64(V.astype(np.float32)), "idx": b64(F.astype(np.uint32)), "edges": b64(E.astype(np.float32))},
        "views": [{k: v[k] for k in ("id", "page", "geo", "crop", "proj", "rot", "s", "dx", "dy", "on", "img")} for v in views],
        "rows": [{"no": r["no"], "feature": r["feature"], "model": r["model"], "kind": r["kind"],
                  "call": ", ".join(d["text"] for d in r["drawing"]), "tol": r["tol"], "note": r["note"],
                  "nom": r.get("nom"), "lim": list(r["lim"]) if r.get("lim") else None,
                  "anchors": r.get("anchors", []),
                  "dims": [{"text": d["text"], "view": d.get("view"), "x": (d["x0"] + d["x1"]) / 2,
                            "y": (d["top"] + d["bottom"]) / 2} for d in r["drawing"]],
                  "qc": r.get("qc", [])} for r in rows],
    }
    with open(out, "w", encoding="utf-8") as fh:
        fh.write(tpl.replace("/*__DATA__*/null", json.dumps(data, separators=(",", ":"))))

# ----------------------------------------------------------------------------
# 4. Mesh + U3D
# ----------------------------------------------------------------------------
def tessellate(shape, centre, defl=None, size=None):
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
    from OCP.TopoDS import TopoDS
    from OCP.BRep import BRep_Tool
    from OCP.TopLoc import TopLoc_Location
    defl = defl or max(0.005, float(np.max(size)) / 2000.0)
    BRepMesh_IncrementalMesh(shape, defl, False, 0.25, True)
    V, F, E = [], [], []
    ex = TopExp_Explorer(shape, TopAbs_FACE)
    while ex.More():
        face = _st(TopoDS, "Face")(ex.Current()); ex.Next()
        loc = TopLoc_Location()
        tri = _st(BRep_Tool, "Triangulation")(face, loc)
        if tri is None: continue
        tr = loc.Transformation(); base = len(V)
        for i in range(1, tri.NbNodes() + 1):
            p = tri.Node(i).Transformed(tr)
            V.append((p.X() - centre[0], p.Y() - centre[1], p.Z() - centre[2]))
        rev = face.Orientation() == TopAbs_REVERSED
        ecount = defaultdict(int)
        for i in range(1, tri.NbTriangles() + 1):
            t3 = tri.Triangle(i)
            try:
                a, b, c = t3.Get()
            except TypeError:
                a, b, c = t3.Value(1), t3.Value(2), t3.Value(3)
            F.append((base + a - 1, base + c - 1, base + b - 1) if rev else (base + a - 1, base + b - 1, base + c - 1))
            for e in ((a, b), (b, c), (c, a)):
                ecount[(min(e), max(e))] += 1
        for (a, b), n in ecount.items():          # edges used by one triangle = the face boundary = model edge
            if n == 1:
                E.append(V[base + a - 1]); E.append(V[base + b - 1])
        # (vertex positions are relative to the part centre, so the 3D views orbit the part)
    return np.array(V, float), np.array(F, np.int32), np.array(E, np.float32).reshape(-1, 3)


def write_u3d(V, F, path):
    try:
        import pymeshlab
    except ImportError:
        raise SystemExit("pymeshlab is not installed:  pip install pymeshlab   (or pass --u3d file.u3d)")
    ms = pymeshlab.MeshSet()
    ms.add_mesh(pymeshlab.Mesh(vertex_matrix=V, face_matrix=F), "part")
    ms.save_current_mesh(path)
    with open(path, "rb") as fh:
        return fh.read()


# ----------------------------------------------------------------------------
# 5. PDF: page 1 = 3D model, then the table, then the ballooned drawing
# ----------------------------------------------------------------------------
def c2w(direction, radius, fov=30.0):
    """PDF 3D camera matrix looking at the origin from `direction` (world Z up, image Y down)."""
    c = np.array(direction, float); c /= np.linalg.norm(c)
    dist = radius / math.sin(math.radians(fov / 2)) * 1.05
    z = -c
    if abs(c[2]) > 0.999:
        x = np.array([1.0, 0, 0]) if c[2] > 0 else np.array([1.0, 0, 0])
    else:
        x = np.array([-c[1], c[0], 0.0]); x /= np.linalg.norm(x)
    y = np.cross(z, x)
    pos = c * dist
    return [*x, *y, *z, *pos], dist


VIEWS = [("Iso", (1, -1, 0.8)), ("Front", (0, -1, 0)), ("Top", (0, 0, 1)), ("Right", (1, 0, 0)),
         ("Back", (0, 1, 0)), ("Left", (-1, 0, 0)), ("Bottom", (0, 0, -1)), ("Iso back", (-1, 1, 0.8))]


def build_pdf(out, rows, A, u3d, title, drawing=None, step_name=""):
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib import colors
    from reportlab.lib.units import mm
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.platypus import SimpleDocTemplate, Table, TableStyle, Paragraph, Spacer, PageBreak
    from reportlab.pdfgen import canvas as rl_canvas
    from pypdf import PdfReader, PdfWriter
    from pypdf.generic import (DictionaryObject, NameObject, ArrayObject, FloatObject, NumberObject,
                               StreamObject, TextStringObject, BooleanObject)

    PW, PH = landscape(A4)
    M = 12 * mm
    box3d = (M, M + 18 * mm, PW - M, PH - M - 16 * mm)

    # ---- page 1 background + table pages (reportlab) ----
    buf = io.BytesIO()
    st = ParagraphStyle("c", fontName="Helvetica", fontSize=8, leading=9.5)
    sth = ParagraphStyle("h", fontName="Helvetica-Bold", fontSize=8, leading=9.5, textColor=colors.white)

    def first_page(c, doc):
        c.setFont("Helvetica-Bold", 15); c.drawString(M, PH - M - 6 * mm, title)
        c.setFont("Helvetica", 9)
        sx, sy, sz = A["size"]
        c.drawString(M, PH - M - 12 * mm, "Model %s   |   size %s x %s x %s mm   |   volume %s cm³   |   %d numbered dimensions on page 2+"
                     % (step_name, f2(sx), f2(sy), f2(sz), f2(A["volume"] / 1000), len(rows)))
        c.setStrokeColor(colors.HexColor("#9aa7b8")); c.rect(box3d[0], box3d[1], box3d[2] - box3d[0], box3d[3] - box3d[1])
        c.setFont("Helvetica", 8); c.setFillColor(colors.HexColor("#55606e"))
        c.drawString(M, M + 10 * mm, "Click the model to rotate. Right-click > Views for Iso / Front / Top / Right / Back / Left / Bottom. "
                     "Needs Adobe Acrobat or Acrobat Reader (Edit > Preferences > 3D & Multimedia > Enable playing of 3D content).")
        c.drawString(M, M + 5 * mm, "Generated by step2pdf3d v%s. Model dimensions are nominal (as modelled); tolerances come from the customer drawing." % VERSION)

    def later(c, doc):
        c.setFont("Helvetica", 8); c.setFillColor(colors.HexColor("#55606e"))
        c.drawString(M, M / 2, "%s  -  dimension table  -  page %d" % (title, doc.page))

    doc = SimpleDocTemplate(buf, pagesize=(PW, PH), leftMargin=M, rightMargin=M, topMargin=M, bottomMargin=M)
    story = [Spacer(1, 1), PageBreak(),
             Paragraph("<b>Dimension table</b> &nbsp; %s" % title, ParagraphStyle("t", fontName="Helvetica", fontSize=12, leading=15)),
             Spacer(1, 4)]
    data = [[Paragraph(h, sth) for h in ("No", "Feature", "Model (nominal)", "Drawing callout", "Tolerance",
                                          "Position from model min (X, Y, Z)", "Note", "Measured", "OK")]]
    status_col = []
    for r in rows:
        dtxt = ", ".join(d["text"] for d in r["drawing"])
        lim = r.get("lim")
        ttxt = (r["tol"] or (lim[2] if lim else "")) + ("<br/>%s - %s" % (f2(lim[0]), f2(lim[1])) if lim else "")
        stt = r.get("status")
        data.append([str(r["no"]), Paragraph(r["feature"], st), Paragraph(r["model"], st), Paragraph(dtxt or "-", st),
                     Paragraph(ttxt, st), Paragraph(r["where"], st), Paragraph(r["note"], st),
                     Paragraph(qc_text(r), st), {"pass": "OK", "fail": "NG"}.get(stt, "")])
        status_col.append("drawing" if r["feature"].endswith("(drawing only)") else ("both" if r["drawing"] else "model"))
    cw = [10 * mm, 46 * mm, 28 * mm, 30 * mm, 30 * mm, 46 * mm, 34 * mm, 28 * mm, 11 * mm]
    t = Table(data, colWidths=cw, repeatRows=1)
    ts = [("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#1f3b5a")),
          ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#9aa7b8")),
          ("VALIGN", (0, 0), (-1, -1), "TOP"), ("FONTSIZE", (0, 1), (0, -1), 8)]
    for i, s in enumerate(status_col, 1):
        if s == "drawing": ts.append(("BACKGROUND", (0, i), (-1, i), colors.HexColor("#fff1d6")))
        elif s == "both": ts.append(("BACKGROUND", (0, i), (0, i), colors.HexColor("#d6f5dc")))
    for i, r in enumerate(rows, 1):
        if r.get("status"):
            ts += [("BACKGROUND", (7, i), (8, i), colors.HexColor("#d6f5dc" if r["status"] == "pass" else "#ffd6d6")),
                   ("TEXTCOLOR", (8, i), (8, i), colors.HexColor("#0a7d2c" if r["status"] == "pass" else "#c0392b")),
                   ("FONTNAME", (8, i), (8, i), "Helvetica-Bold")]
    t.setStyle(TableStyle(ts))
    story += [t, Spacer(1, 6), Paragraph(
        "Results: OK / NG against the drawing tolerance, or ISO 2768 general tolerance when the drawing gives none. "
        "Green number = model and drawing agree. Orange row = on the drawing only (tolerance, thread, note or a "
        "distance between features) - check it from the drawing. White = measured from the model, no callout found "
        "on the drawing.", st)]
    doc.build(story, onFirstPage=first_page, onLaterPages=later)

    base = PdfReader(io.BytesIO(buf.getvalue()))
    w = PdfWriter()
    for p in base.pages:
        w.add_page(p)

    # ---- the 3D annotation ----
    radius = float(np.linalg.norm(A["size"])) / 2
    views = ArrayObject()
    for name, dirn in VIEWS:
        m, dist = c2w(dirn, radius)
        v = DictionaryObject({
            NameObject("/Type"): NameObject("/3DView"), NameObject("/XN"): TextStringObject(name),
            NameObject("/IN"): TextStringObject(name), NameObject("/MS"): NameObject("/M"),
            NameObject("/C2W"): ArrayObject([FloatObject(round(x, 6)) for x in m]),
            NameObject("/CO"): FloatObject(round(dist, 4)),
            NameObject("/P"): DictionaryObject({NameObject("/Subtype"): NameObject("/P"),
                                                NameObject("/PS"): NameObject("/Min"), NameObject("/FOV"): FloatObject(30)}),
            NameObject("/BG"): DictionaryObject({NameObject("/Type"): NameObject("/3DBG"),
                                                 NameObject("/C"): ArrayObject([FloatObject(1), FloatObject(1), FloatObject(1)])}),
            NameObject("/RM"): DictionaryObject({NameObject("/Type"): NameObject("/3DRenderMode"),
                                                 NameObject("/Subtype"): NameObject("/SolidOutline")}),
            NameObject("/LS"): DictionaryObject({NameObject("/Type"): NameObject("/3DLightingScheme"),
                                                 NameObject("/Subtype"): NameObject("/CAD")}),
        })
        views.append(w._add_object(v))
    s3d = StreamObject()
    s3d.set_data(u3d or b"")
    s3d.update({NameObject("/Type"): NameObject("/3D"), NameObject("/Subtype"): NameObject("/U3D"),
                NameObject("/VA"): views, NameObject("/DV"): NumberObject(0)})
    s3d_ref = w._add_object(s3d)

    ap = StreamObject()
    bw, bh = box3d[2] - box3d[0], box3d[3] - box3d[1]
    ap.set_data(("q 0.95 0.96 0.98 rg 0 0 %.2f %.2f re f Q BT /F1 14 Tf 0.3 0.35 0.42 rg 20 %.2f Td "
                 "(3D model - open this PDF in Adobe Acrobat Reader to rotate it) Tj ET" % (bw, bh, bh / 2)).encode())
    ap.update({NameObject("/Type"): NameObject("/XObject"), NameObject("/Subtype"): NameObject("/Form"),
               NameObject("/BBox"): ArrayObject([FloatObject(0), FloatObject(0), FloatObject(bw), FloatObject(bh)]),
               NameObject("/Resources"): DictionaryObject({NameObject("/Font"): DictionaryObject({
                   NameObject("/F1"): DictionaryObject({NameObject("/Type"): NameObject("/Font"),
                                                        NameObject("/Subtype"): NameObject("/Type1"),
                                                        NameObject("/BaseFont"): NameObject("/Helvetica")})})})})
    annot = DictionaryObject({
        NameObject("/Type"): NameObject("/Annot"), NameObject("/Subtype"): NameObject("/3D"),
        NameObject("/Rect"): ArrayObject([FloatObject(round(x, 2)) for x in box3d]),
        NameObject("/Contents"): TextStringObject("3D model " + step_name),
        NameObject("/NM"): TextStringObject("model3d"), NameObject("/F"): NumberObject(4),
        NameObject("/3DD"): s3d_ref, NameObject("/3DV"): NameObject("/D"),
        NameObject("/3DA"): DictionaryObject({NameObject("/A"): NameObject("/PO"), NameObject("/D"): NameObject("/PC"),
                                              NameObject("/TB"): BooleanObject(True), NameObject("/NP"): BooleanObject(True)}),
        NameObject("/3DI"): BooleanObject(True),
        NameObject("/AP"): DictionaryObject({NameObject("/N"): w._add_object(ap)}),
    })
    if u3d:
        w.pages[0][NameObject("/Annots")] = ArrayObject([w._add_object(annot)])

    # ---- ballooned customer drawing ----
    if drawing:
        dr = PdfReader(drawing)
        by_page = defaultdict(list)
        for r in rows:
            for d in r["drawing"]:
                by_page[d["page"]].append((r["no"], d, r["feature"].endswith("(drawing only)"), r))
        for pi, page in enumerate(dr.pages):
            Wd, Hd = float(page.mediabox.width), float(page.mediabox.height)
            ob = io.BytesIO(); c = rl_canvas.Canvas(ob, pagesize=(Wd, Hd))
            hs = [d["bottom"] - d["top"] for _, d, _, _ in by_page.get(pi, [])]
            R = max(4.0, (sorted(hs)[len(hs) // 2] if hs else 8) * 0.85)
            for no, d, only, r in by_page.get(pi, []):
                cx, cy = d["x1"] + R + 1.5, Hd - d["top"] + R * 0.2
                if cx > Wd - R: cx = d["x0"] - R - 1.5
                stt = r.get("status")
                col = colors.HexColor({"pass": "#0a7d2c", "fail": "#c0392b"}.get(stt, "#e07800" if only else "#1f5fa8"))
                c.setLineWidth(0.8); c.setStrokeColor(col)
                c.setFillColor(col if stt else colors.white); c.circle(cx, cy, R, stroke=1, fill=1)
                c.setFillColor(colors.white if stt else col)
                c.setFont("Helvetica-Bold", R * (1.0 if no < 100 else 0.8))
                c.drawCentredString(cx, cy - R * 0.35, str(no))
                if stt:   # measured value tag next to the balloon
                    txt = qc_text(r) + ("  OK" if stt == "pass" else "  NG")
                    c.setFont("Helvetica-Bold", R * 0.9); tw = c.stringWidth(txt, "Helvetica-Bold", R * 0.9)
                    c.setFillColor(colors.white); c.setStrokeColor(col)
                    c.roundRect(cx + R + 1, cy - R * 0.6, tw + 4, R * 1.2, 1.5, stroke=1, fill=1)
                    c.setFillColor(col); c.drawString(cx + R + 3, cy - R * 0.3, txt)
            c.save()
            ov = PdfReader(io.BytesIO(ob.getvalue())).pages[0]
            w.add_page(page)
            w.pages[-1].merge_page(ov)   # merge after the page belongs to the writer (pypdf 7 requires it)

    w.pdf_header = b"%PDF-1.7"
    try: w.add_metadata({"/Title": title, "/Creator": "step2pdf3d " + VERSION})
    except Exception as e: print("WARN no PDF title set (%s)" % e)
    with open(out, "wb") as fh:
        w.write(fh)


# ----------------------------------------------------------------------------
def main(argv=None):
    ap = argparse.ArgumentParser(description="STEP -> Adobe 3D PDF with a dimension table")
    ap.add_argument("step")
    ap.add_argument("--drawing", help="customer drawing PDF (default: PDF with the same name next to the STEP)")
    ap.add_argument("--out")
    ap.add_argument("--part-no", default="")
    ap.add_argument("--rev", default="")
    ap.add_argument("--u3d", help="use this U3D instead of making one")
    ap.add_argument("--deflection", type=float, help="mesh accuracy in mm (default: size/2000)")
    ap.add_argument("--csv", action="store_true", help="also write the table as CSV")
    ap.add_argument("--serials", help="client serial numbers (assigned at the first operation): 'A101,A102,...' or a text file, one per line")
    ap.add_argument("--qc", nargs="+", default=[], help="results files: JSON from the tablet / viewer")
    ap.add_argument("--cmm", nargs="+", default=[], help="CMM files: CSV/TXT exports are read, PDF reports go in the appendix; "
                                                          "the serial number is taken from the file name or a serial column")
    ap.add_argument("--po", default=""); ap.add_argument("--customer", default="")
    ap.add_argument("--desc", default="", help="part description for the cover")
    ap.add_argument("--report-no", default="")
    ap.add_argument("--all-serial-pages", action="store_true", help="a drawing page for every serial number (default: only non-conforming ones)")
    ap.add_argument("--brand", help="branding file (default: brand.json next to this tool)")
    ap.add_argument("--general", default="m", choices=["f", "m", "c"], help="ISO 2768 class when the drawing gives no tolerance")
    ap.add_argument("--html", action="store_true", help="also write the live 3D viewer page")
    a = ap.parse_args(argv)

    stem = os.path.splitext(a.step)[0]
    drawing = a.drawing
    if not drawing:
        for ext in (".pdf", ".PDF"):
            if os.path.exists(stem + ext): drawing = stem + ext
    out = a.out or stem + "_inspection_3D.pdf"
    name = os.path.basename(a.step)
    title = " ".join(x for x in (a.part_no or os.path.splitext(name)[0], ("Rev " + a.rev) if a.rev else "") if x)

    print("Reading", name); shape = load_step(a.step)
    print("Measuring the model"); A = analyse(shape)
    rows = model_rows(A)
    views = []
    if drawing:
        print("Reading drawing", os.path.basename(drawing))
        dims = read_drawing(drawing); print("  %d dimensions found on the drawing" % len(dims))
        views = auto_align(detect_views(drawing), A["size"])
        dims_to_views(dims, views)
        print("  %d views found: %s" % (len(views), ", ".join("%s%s" % (v["proj"], "" if v["on"] else "?") for v in views)))
    else:
        dims = []
    rows = set_limits(merge_drawing(rows, dims), a.general)
    import batchreport as BR
    B = BR.Batch(BR.read_serials(a.serials))
    for f in a.qc:
        B.add_json(f)
        try:      # view alignment confirmed in the viewer / tablet travels with the results file
            for o in json.load(open(f, encoding="utf-8")).get("views", []):
                v = next((x for x in views if x["id"] == o.get("id")), None)
                if v: v.update({k: o[k] for k in ("proj", "rot", "s", "dx", "dy", "on") if k in o})
        except Exception:
            pass
    for f in a.cmm:
        print("  CMM", os.path.basename(f), "->", B.add_cmm(f))
    if B.serials: print("Serial numbers:", ", ".join(B.serials))
    print("Meshing")
    centre = (A["bmin"] + A["bmax"]) / 2
    V, F, E = tessellate(shape, centre, a.deflection, A["size"])
    print("  %d triangles" % len(F))
    if a.u3d:
        u3d = open(a.u3d, "rb").read()
    else:
        try:
            u3d = write_u3d(V, F, os.path.join(tempfile.mkdtemp(), "part.u3d"))
        except (Exception, SystemExit) as e:
            print("  WARNING: no U3D made (%s) - page 1 shows the rendered picture only" % e)
            u3d = None
    if views: view_images(drawing, views, dims)
    print("Building the report (rendering views)")
    res = BR.build_report(out, rows, A, (V, F, E), views, drawing, B, u3d,
                          {"title": title, "part": a.part_no or os.path.splitext(name)[0], "rev": a.rev, "desc": a.desc,
                           "po": a.po, "customer": a.customer, "step": name, "report_no": a.report_no},
                          a.general, BR.load_brand(a.brand), all_serial_pages=a.all_serial_pages)
    print("  %d pages, %s" % (res["pages"], res["verdict"]))
    if a.html:
        first = B.serials[0] if B.serials else None
        rows = apply_qc(rows, {no: v for no, v in (B.vals[first].items() if first else [])})
        html = os.path.splitext(out)[0] + ".html"
        build_html(html, rows, A, V, F, E, views, title, title, a.general)
        print("Viewer:", html)
    if a.csv:
        import csv
        with open(stem + "_dims.csv", "w", newline="", encoding="utf-8-sig") as fh:
            cw = csv.writer(fh)
            cw.writerow(["No", "Feature", "Model", "Drawing", "Tolerance", "Position", "Note"])
            for r in rows:
                cw.writerow([r["no"], r["feature"], r["model"], ", ".join(d["text"] for d in r["drawing"]),
                             r["tol"], r["where"], r["note"]])
    only = sum(1 for r in rows if r["feature"].endswith("(drawing only)"))
    both = sum(1 for r in rows if r["drawing"]) - only
    print("Done: %s  (%d rows: %d matched to drawing, %d drawing only)" % (out, len(rows), both, only))


if __name__ == "__main__":
    main()
