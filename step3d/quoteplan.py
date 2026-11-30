#!/usr/bin/env python3
"""
quoteplan  -  STEP model -> rough machining plan -> realistic machine times for a quote
(job-shop version 0.1, sits next to step2pdf3d.py and uses its STEP reader)

  python quoteplan.py PART.step --material 6061 --qty 10
  python quoteplan.py PART_features.json --material 316 --qty 50      (re-plan without reading the STEP again)

What it does
  1. Reads the STEP with step2pdf3d (OpenCascade): size, volume, holes / patterns / counterbores,
     bosses, inside radii, and every face with its type, outward normal, centre and area.
  2. Works out how the part is made: turned or milled, which way up, which directions need machining,
     the stock (plate / block or bar, standard sizes) and its mass and cost.
  3. Plans it on every machine group it fits (Robodrill 3/4/5-axis, Takumi, Leadwell, Kitamura,
     Puma / Goodway / Tornado lathes): setups, tools, operations, cutting data from the material,
     machine limits (rpm, kW, feed, tool change) and shop overheads (load, probe, tool changes).
  4. Picks the cheapest route for the quantity, writes PART_plan.json (load it on the quote page:
     "Start from" step -> "From the 3D model") and PART_plan.html (a readable process sheet).

It is a quoting estimate, not a CAM program: it never writes toolpaths. Every cutting number lives in
camdata.json so you can tune it, and 'calibration' per machine group is meant to be set from real
timer hours (actual / planned).
"""
import argparse, json, math, os, re, sys, html as _html

HERE = os.path.dirname(os.path.abspath(__file__))
VERSION = "0.2"
AX = "XYZ"


# ----------------------------------------------------------------------------
# 1. Feature extraction (needs cadquery-ocp, same install as step2pdf3d)
# ----------------------------------------------------------------------------
def _st(cls, name):
    """A static OCP method under either of its names: older builds call it Name_s, newer ones plain Name."""
    return getattr(cls, name + "_s", None) or getattr(cls, name)


def extract(step_path):
    sys.path.insert(0, HERE)
    import numpy as np
    import step2pdf3d as S
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopoDS import TopoDS
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Plane, GeomAbs_Cylinder, GeomAbs_Cone, GeomAbs_Torus
    from OCP.BRepGProp import BRepGProp, BRepGProp_Face
    from OCP.GProp import GProp_GProps
    from OCP.gp import gp_Pnt, gp_Vec

    shape = S.load_step(step_path)
    A = S.analyse(shape)
    bmin, size = A["bmin"], A["size"]
    r3 = lambda v: [round(float(x), 3) for x in v]

    faces = []
    ex = TopExp_Explorer(shape, TopAbs_FACE)
    while ex.More():
        f = _st(TopoDS, "Face")(ex.Current()); ex.Next()
        g = GProp_GProps(); _st(BRepGProp, "SurfaceProperties")(f, g)
        a = g.Mass()
        if a < 1e-4:
            continue
        cm = g.CentreOfMass(); c = np.array([cm.X(), cm.Y(), cm.Z()]) - bmin
        ad = BRepAdaptor_Surface(f, True); st = ad.GetType()
        um = (ad.FirstUParameter() + ad.LastUParameter()) / 2
        vm = (ad.FirstVParameter() + ad.LastVParameter()) / 2
        p, n = gp_Pnt(), gp_Vec()
        BRepGProp_Face(f).Normal(um, vm, p, n)
        nv = np.array([n.X(), n.Y(), n.Z()]); L = np.linalg.norm(nv); nv = nv / L if L > 0 else nv
        rec = {"a": round(a, 2), "c": r3(c)}
        if st == GeomAbs_Plane:
            rec.update(t="plane", n=r3(nv))
        elif st == GeomAbs_Cylinder:
            cy = ad.Cylinder(); d = np.array([cy.Axis().Direction().X(), cy.Axis().Direction().Y(), cy.Axis().Direction().Z()])
            o = np.array([cy.Axis().Location().X(), cy.Axis().Location().Y(), cy.Axis().Location().Z()])
            pp = np.array([p.X(), p.Y(), p.Z()]); foot = o + np.dot(pp - o, d) * d
            radial = pp - foot
            rec.update(t="cyl", ax=r3(d), r=round(cy.Radius(), 3), full=abs(ad.LastUParameter() - ad.FirstUParameter()) >= 2 * math.pi * 0.98,
                       cc=bool(np.dot(nv, radial) < 0))
        elif st == GeomAbs_Cone:
            rec.update(t="cone")
        elif st == GeomAbs_Torus:
            rec.update(t="torus", r=round(ad.Torus().MinorRadius(), 3))
        else:
            rec.update(t="free")
        faces.append(rec)

    holes = []
    for grp in A["patterns"]:
        h = grp[0]
        if h["axis"] == "skew":
            hd = "skew"
        else:
            i = AX.index(h["axis"]); hd = ("+" if float(h["centre"][i]) > size[i] / 2 else "-") + h["axis"]
        tap = ""
        for dd, m in S.TAP_DRILL.items():
            if abs(h["steps"][-1]["dia"] - dd) < 0.06:
                tap = m
        holes.append({"n": len(grp), "dir": hd, "thru": bool(h["thru"]), "tap": tap,
                      "steps": [{"dia": round(s["dia"], 3), "depth": round(s["depth"], 3), "len": round(s["len"], 3)} for s in h["steps"]]})
    inside = {}
    for (kind, r, concave), n in A["arcs"].items():
        if concave:
            inside[str(r)] = inside.get(str(r), 0) + n
    return {"file": os.path.basename(step_path), "version": VERSION, "size": r3(size), "volume": round(float(A["volume"]), 1),
            "area": round(float(A["area"]), 1), "faces": faces, "holes": holes,
            "bosses": [{"dia": round(b["dia"], 3), "len": round(b["len"], 3), "axis": b["axis"]} for b in A["bosses"]],
            "insideR": inside}


# ----------------------------------------------------------------------------
# 2. Small helpers
# ----------------------------------------------------------------------------
def load_cd(path=None):
    return json.load(open(path or os.path.join(HERE, "camdata.json"), encoding="utf-8"))


def find_material(cd, text):
    t = str(text or "")
    if not t.strip():
        raise SystemExit("No material given (read from the drawing or typed on the quote).")
    if t.upper() in cd["materials"]:
        return t.upper(), cd["materials"][t.upper()]
    for k, m in cd["materials"].items():
        if re.search(m["names"], t, re.I):
            return k, m
    raise SystemExit("Material '%s' not known. Use one of: %s (or a name such as 6061, 316, 17-4, EN8, Ti-6Al-4V)"
                     % (text, ", ".join(cd["materials"])))


def up_to(lst, v):
    for x in lst:
        if x >= v - 1e-6:
            return x
    return math.ceil(v)


def largest_le(lst, v, lo=0):
    c = [x for x in lst if lo <= x <= v + 1e-6]
    return max(c) if c else None


def drill_exists(d, cd):
    if d > cd["tools"]["drillMax"] + 1e-6 or d < 0.99:
        return False
    step = 0.1 if d <= 14 else 0.5
    return abs(d / step - round(d / step)) < 0.02 / step


def vdir(name):
    s = 1 if name[0] == "+" else -1; v = [0, 0, 0]; v[AX.index(name[1])] = s; return v


def dir_of(n):
    for i in range(3):
        if abs(abs(n[i]) - 1) < 1e-3:
            return ("+" if n[i] > 0 else "-") + AX[i]
    return None


class Mill:
    """Cutting data for one material on one machine."""
    def __init__(self, M, mach, cd):
        self.M, self.m, self.cd = M, mach, cd
        self.z = M.get("zRough", 3 if M["kc"] < 1200 else 4)     # alu 3 flutes, steels 4, Ti / nickel 5

    def n(self, D, vc=None):
        return min((vc or self.M["vc"]) * 1000 / (math.pi * D), self.m["rpm"])

    def vf(self, D, k=1.0):
        fz = self.M["fz10"] * min(1.6, max(0.3, D / 10.0)) * k
        return min(fz * self.z * self.n(D), self.m["feedMax"])

    def mrr(self, D, depth):
        """Adaptive (constant engagement) roughing. The light radial cut thins the chip, so the feed per
        tooth goes up by 1 / (2 sqrt(ae/D)) to keep the same chip thickness; roughing tools have more flutes."""
        sh = self.cd["shop"]
        a = self.M["ae"]; ae = a * D
        ap = max(0.5, min(self.M["ap"] * D, 3 * D, depth if depth > 0 else D))
        thin = min(2.5, 1 / (2 * math.sqrt(a))) if a < 0.5 else 1.0
        z = self.z
        vf = min(self.M["fz10"] * min(1.6, max(0.3, D / 10.0)) * thin * z * self.n(D), self.m["feedMax"])
        geo = ae * ap * vf
        pw = self.m["kW"] * sh["powerUse"] * 60e6 / self.M["kc"]
        return min(geo, pw) * sh["engagement"]


# ----------------------------------------------------------------------------
# 3. Understanding the part: orientation, turned or not, stock
# ----------------------------------------------------------------------------
def understand(F, cd, M):
    size = F["size"]; sh = cd["shop"]; flags = []
    # turned part? the biggest boss is as big as the part across, and the part is round in that section
    turned = None
    for b in sorted(F["bosses"], key=lambda b: -b["dia"]):
        i = AX.index(b["axis"]); other = [size[k] for k in range(3) if k != i]
        if all(abs(o - b["dia"]) <= max(0.05, 0.02 * b["dia"]) for o in other) and b["len"] >= 0.25 * size[i]:
            turned = {"axis": b["axis"], "dia": b["dia"], "len": size[i]}
        break

    # milled: pick the 'up' axis (most floor area, holes and the big flat faces of a plate)
    score = [0.0, 0.0, 0.0]
    for f in F["faces"]:
        if f["t"] == "plane":
            d = dir_of(f["n"])
            if d:
                i = AX.index(d[1]); lv = f["c"][i]
                ext = lv < 0.05 or lv > size[i] - 0.05
                score[i] += f["a"] * (0.3 if ext else 1.0)
    for h in F["holes"]:
        if h["dir"] != "skew":
            score[AX.index(h["dir"][1])] += 60 * h["n"]
    P = int(max(range(3), key=lambda i: (score[i], i == 2)))
    if turned:
        P = AX.index(turned["axis"])
    # which end is the top: the side with more floor area and holes
    up = {"+": 0.0, "-": 0.0}
    for f in F["faces"]:
        if f["t"] == "plane" and dir_of(f["n"]) and dir_of(f["n"])[1] == AX[P]:
            lv = f["c"][P]
            if 0.05 < lv < size[P] - 0.05:
                up[dir_of(f["n"])[0]] += f["a"]
    for h in F["holes"]:
        if h["dir"] != "skew" and h["dir"][1] == AX[P]:
            up[h["dir"][0]] += 30 * h["n"] * (0.5 if h["thru"] else 1)
    top = "+" if up["+"] >= up["-"] else "-"
    others = [i for i in range(3) if i != P]

    # stock
    if turned:
        D = turned["dia"]
        bar = up_to(sh["barDia"], D + 1.5)
        Ls = turned["len"] + 2 * sh["faceAllowMm"] + sh["partOffMm"]
        sv = math.pi / 4 * bar ** 2 * Ls
        stock = {"shape": "bar", "dia": bar, "len": round(Ls, 1), "text": "Ø%g bar x %g mm" % (bar, round(Ls, 1))}
    else:
        a, b = sorted([size[i] for i in others], reverse=True)
        L = math.ceil(a + 2 * sh["stockAllowMm"]); W = math.ceil(b + 2 * sh["stockAllowMm"])
        T0 = size[P] + 2 * sh["stockAllowTopMm"]
        T = up_to(sh["plateThick"], T0) if T0 <= sh["plateThick"][-1] else math.ceil(T0)
        sv = L * W * T
        stock = {"shape": "plate" if T <= 50 else "block", "L": L, "W": W, "T": T,
                 "text": "%g x %g from %g %s" % (L, W, T, "plate" if T <= 50 else "block")}
    mass = sv * M["density"] / 1e6
    stock.update(vol=round(sv), massKg=round(mass, 3), cost=round(mass * M["rPerKg"], 2), rPerKg=M["rPerKg"])
    removal = max(0.0, sv - F["volume"])

    # inside corner radius: concave part-cylinders standing along the up axis limit the wall tool;
    # fillets lying along floors are cut with a corner-radius endmill and do not slow the job
    radii = sorted(f["r"] for f in F["faces"] if f["t"] == "cyl" and f["cc"] and not f["full"]
                   and dir_of(f["ax"]) and AX.index(dir_of(f["ax"])[1]) == P)
    rmin = radii[0] if radii else None
    return {"turned": turned, "P": P, "top": top, "others": others, "stock": stock, "removal": removal,
            "rmin": rmin, "flags": flags}


# ----------------------------------------------------------------------------
# 4. Work content per direction (what each side of the part needs)
# ----------------------------------------------------------------------------
def buckets(F, U):
    size, P, top = F["size"], U["P"], U["top"]
    T, B = top + AX[P], ("-" if top == "+" else "+") + AX[P]
    bk = {}

    def get(d):
        return bk.setdefault(d, {"face": 0.0, "floor": 0.0, "wall": 0.0, "free": 0.0, "holes": [], "depth": 0.0, "skewN": set(), "rmin": None})
    get(T); get(B)
    upper = lambda c: (c[P] > size[P] / 2) == (top == "+")
    for f in F["faces"]:
        t, a = f["t"], f["a"]
        if t == "plane":
            d = dir_of(f["n"])
            if d is None:
                if a > 20:
                    get("skew")["floor"] += a; get("skew")["skewN"].add(tuple(round(x, 2) for x in f["n"]))
                else:
                    get(T if upper(f["c"]) else B)["free"] += a * 0.2   # small bevels: chamfer-like
                continue
            i = AX.index(d[1]); lv = f["c"][i]; ext = lv < 0.05 or lv > size[i] - 0.05
            if i == P:
                b = get(d)
                if ext: b["face"] += a
                else:
                    b["floor"] += a
                    b["depth"] = max(b["depth"], (size[i] - lv) if d[0] == "+" else lv)
            else:
                get(T if upper(f["c"]) else B)["wall"] += a
        elif t == "cyl":
            if f["full"] and f["cc"]:
                continue                              # holes: counted from the hole list
            d = dir_of(f["ax"])
            if f["full"] and not f["cc"]:
                get(T if upper(f["c"]) else B)["wall"] += a     # bosses
            elif d and AX.index(d[1]) == P:
                b = get(T if upper(f["c"]) else B); b["wall"] += a
                if f["cc"] and (b["rmin"] is None or f["r"] < b["rmin"]):
                    b["rmin"] = f["r"]
            elif d:
                get(T if upper(f["c"]) else B)["free"] += a * 0.5   # rounds across the part: partly 3D
            else:
                get("skew")["floor"] += a
        elif t in ("free",):
            get(T if upper(f["c"]) else B)["free"] += a
        elif t == "torus" and a > 50:
            get(T if upper(f["c"]) else B)["free"] += a * 0.5
    for h in F["holes"]:
        d = h["dir"]
        if d != "skew" and d[1] == AX[P] and h["thru"] and len(h["steps"]) == 1:
            d = T
        get(d)["holes"].append(h)
    for b in bk.values():
        b["skewN"] = len(b["skewN"])
    return bk, T, B


# ----------------------------------------------------------------------------
# 5. Time for one direction's work on a machine
# ----------------------------------------------------------------------------
def hole_ops(h, C, cd, M, mach):
    """Operations for one hole group (all holes of it). Returns list of (tool, what, minutes)."""
    out, n = [], h["n"]
    bore = h["steps"][-1]; d = bore["dia"]
    depth = max(s["depth"] for s in h["steps"]) + (0.3 * d + 1.0 if h["thru"] else 0)
    pos = mach.get("rapidSec", 1.2) / 60
    tap = h.get("tap")
    td = cd["tools"]["tapDrill"].get(tap) if tap else None
    if drill_exists(d, cd):
        out.append(("Spot drill 90°", "spot %dx Ø%g" % (n, d), n * (0.03 + pos)))
        nn = min(M["vcDrill"] * 1000 / (math.pi * d), mach["rpm"]); f = M["fDrill"] * d * 10 / 10
        ld = depth / d; peck = 1.0 if ld <= 3 else 1.3 if ld <= 5 else 1.6 if ld <= 8 else 2.2
        out.append(("Drill Ø%g" % d, "drill %dx Ø%g x %g%s" % (n, d, round(depth, 1), " THRU" if h["thru"] else ""),
                    n * ((depth + 0.3 * d) / (f * nn) * peck + pos)))
    else:
        D = largest_le(cd["tools"]["endmills"], 0.7 * d, 2) or 2
        vol = math.pi / 4 * d * d * depth
        t = vol / max(1.0, C.mrr(D, min(depth, 2 * D))) + math.pi * d * depth / (min(1.5 * D, depth) * C.vf(D, 0.7))
        out.append(("Endmill Ø%g" % D, "interpolate %dx Ø%g x %g" % (n, d, round(depth, 1)), n * (t + pos)))
    for s in h["steps"][:-1]:                         # counterbores / stepped bores
        D = largest_le(cd["tools"]["endmills"], 0.75 * s["dia"], 2) or 2
        vol = math.pi / 4 * (s["dia"] ** 2 - d ** 2) * s["len"]
        t = vol / max(1.0, C.mrr(D, s["len"])) + math.pi * s["dia"] * s["len"] / (min(1.5 * D, max(s["len"], 0.5)) * C.vf(D, 0.7))
        out.append(("Endmill Ø%g" % D, "counterbore %dx Ø%g x %g" % (n, s["dia"], round(s["len"], 1)), n * (t + pos)))
    if td:
        M_d = float(tap[1:]); pitch = td[1]
        tdep = min(depth, 2.5 * M_d) - (0 if h["thru"] else 1.5 * pitch)
        big = M_d >= float(cd["tools"]["threadmillAbove"][1:])
        if M.get("threadmill") or big:
            D = largest_le(cd["tools"]["endmills"], 0.7 * M_d, 2) or 2
            # multi-form thread mill: one helical turn per cutting length (about 2 x D), two passes in tough material
            helix = math.pi * M_d * 1.3 * math.ceil(tdep / (2 * M_d)) * (2 if M["kc"] >= 2200 else 1)
            out.append(("Thread mill %s" % tap, "thread mill %dx %s x %g" % (n, tap, round(tdep, 1)), n * (helix / (C.vf(D, 0.5)) + pos + 0.03)))
        else:
            nt = min(M["vcTap"] * 1000 / (math.pi * M_d), mach["rpm"] * 0.4, 3000)
            out.append(("Tap %s" % tap, "tap %dx %s x %g (rigid)" % (n, tap, round(tdep, 1)), n * (2 * tdep / (pitch * nt) + pos + 0.03)))
    return out


def dir_work(b, share, U, F, C, cd, M, mach, tools):
    """Operations for one machining direction."""
    sh = cd["shop"]; ops = []
    size = F["size"]; P = U["P"]
    ext = [size[i] for i in U["others"]]
    Dr = largest_le(cd["tools"]["endmills"], min(mach["maxTool"], min(ext) / 3.0), 4) or 4
    rmin = b["rmin"]
    Df = Dr                                           # wall finisher: limited by the inside corner radius
    if rmin:
        Df = largest_le(cd["tools"]["endmills"], min(Dr, 2 * rmin * 0.95), 3) or 3
    depth = max(b["depth"], size[P] * 0.5)
    longf = 0.6 if b["depth"] > 4 * Df else 1.0
    if b["depth"] > 4 * Df:
        U["flags"].append("Deep pocket (%.0f mm) for a Ø%g finisher: long-reach tool, feeds reduced." % (b["depth"], Df))
    # facing
    if b["face"] > 0 or share.get("faceArea"):
        A = share.get("faceArea") or b["face"]
        Dfm = mach["faceMill"]
        # face mill / big endmill with ae ~0.7 D: insert-type feed (about 2.5 x the endmill chip load), 1.5 mm per pass
        vf = min(M["fz10"] * 2.5 * (5 if Dfm >= 32 else 4) * C.n(Dfm, M["vc"] * 1.2), mach["feedMax"])
        passes = max(1, math.ceil(cd["shop"]["stockAllowTopMm"] / sh.get("faceApMm", 1.5) - 1e-6))
        ops.append(("Face mill Ø%g" % Dfm if Dfm >= 25 else "Endmill Ø%g" % Dfm, "face %g mm stock" % sh["stockAllowTopMm"],
                    A / (0.7 * Dfm * vf) * passes * 1.1))
    # roughing
    V = share.get("roughVol", 0)
    if V > 1:
        ops.append(("Endmill Ø%g (rough)" % Dr, "adaptive rough %.0f cm³" % (V / 1000), V / C.mrr(Dr, depth)))
    # rest machining for small corner radii
    if rmin and 2 * rmin * 0.95 < Df + 0.01 and Df < Dr:
        Dx = Df
        ops.append(("Endmill Ø%g" % Dx, "rest rough corners to R%g" % rmin, max(0.5, 0.03 * V / C.mrr(Dx, min(depth, 3 * Dx)))))
    if rmin and 2 * rmin * 0.95 < 3:
        U["flags"].append("Inside radius R%g needs a Ø%g tool or smaller: check reach, or EDM / wire." % (rmin, round(2 * rmin, 2)))
    # finishing
    vff = C.vf(Df, 0.8) * longf
    if b["floor"] > 0:
        Dfl = Dr if not rmin else max(Df, min(Dr, largest_le(cd["tools"]["endmills"], 4 * rmin, 3) or Df))
        ops.append(("Endmill Ø%g (finish)" % Dfl, "finish floors %.0f cm²" % (b["floor"] / 100), b["floor"] / (0.6 * Dfl * C.vf(Dfl, 0.8))))
    if b["wall"] > 0:
        apw = min(1.5 * Df * 2, max(depth, 1.0))
        ops.append(("Endmill Ø%g (finish)" % Df, "semi + finish walls %.0f cm²" % (b["wall"] / 100), b["wall"] / (apw * vff) * 1.5))
    if b["free"] > 0:
        Db = min(cd["tools"]["ballFinish"], max(2, Df))
        s = 2 * math.sqrt(2 * (Db / 2) * cd["tools"]["scallopMm"])
        ops.append(("Ball Ø%g" % Db, "3D finish %.0f cm²" % (b["free"] / 100), b["free"] / (s * C.vf(Db, 0.8))))
        U["freeform"] = U.get("freeform", 0) + b["free"]
    # holes
    for h in b["holes"]:
        ops += hole_ops(h, C, cd, M, mach)
    # chamfer / deburr edges
    edge = share.get("edge", 0) + sum(math.pi * h["steps"][0]["dia"] * h["n"] * (2 if h["thru"] else 1) for h in b["holes"])
    if edge > 0:
        ops.append(("Chamfer mill Ø10", "chamfer edges ~%.0f mm" % edge, edge / C.vf(10, 1.5)))
    for o in ops:
        tools.add(o[0].replace(" (rough)", "").replace(" (finish)", ""))
    return ops


# ----------------------------------------------------------------------------
# 6. Routes
# ----------------------------------------------------------------------------
def fits(mach, st):
    if mach["kind"] != "mill":
        return False
    dims = sorted([st["L"], st["W"]], reverse=True); tr = sorted(mach["travel"][:2], reverse=True)
    return dims[0] <= tr[0] and dims[1] <= tr[1] and st["T"] <= mach["travel"][2] * 0.6


def mill_route(gk, mach, F, U, bk, T, B, cd, M, qty):
    sh = cd["shop"]; C = Mill(M, mach, cd); size = F["size"]; P = U["P"]
    side = [d for d in bk if d not in (T, B) and (bk[d]["holes"] or bk[d]["floor"] or bk[d]["free"])]
    # group the directions into setups for this machine
    if mach["axes"] >= 5:
        groups = [[T] + side, [B]]
        hold = "5axis"
    elif mach["axes"] == 4:
        o = U["others"]
        def cnt(i):
            return sum(1 for d in side if d != "skew" and d[1] == AX[i])
        R = min(o, key=cnt)                                      # rotary axis: fewest side features along it
        rot = [d for d in side if d != "skew" and d[1] != AX[R]]
        groups = [[T] + rot, [B]] + [[d] for d in side if d not in rot]
        hold = "4axis"
    else:
        groups = [[T], [B]] + [[d] for d in side]
        hold = "vice"
    if "skew" in side and mach["axes"] < 5:
        U["flags"].append("Angled faces / holes: %s needs an angle plate or sine vice (one extra setup)." % mach["label"])
    # share roughing volume and edges between the directions
    holevol = sum(math.pi / 4 * h["steps"][-1]["dia"] ** 2 * max(s["depth"] for s in h["steps"]) * h["n"] for h in F["holes"])
    faceA = {T: U["stock"]["L"] * U["stock"]["W"], B: U["stock"]["L"] * U["stock"]["W"]}
    skin = (faceA[T] + faceA[B]) * sh["stockAllowTopMm"]
    rough = max(0.0, U["removal"] - skin - holevol)
    w = {d: bk[d]["floor"] + 0.5 * bk[d]["wall"] + bk[d]["free"] for d in bk}
    w[T] = max(w[T], 0.15 * sum(w.values()) or 1); w[B] = max(w[B], 0.1 * sum(w.values()) or 1)
    tw = sum(w.values()) or 1
    perim = 2 * (size[U["others"][0]] + size[U["others"][1]])
    setups = []
    for gi, g in enumerate(groups):
        tools, ops = set(), []
        for d in g:
            share = {"roughVol": rough * w[d] / tw, "edge": perim * 1.5 if d in (T, B) else 0}
            if d in faceA:
                share["faceArea"] = faceA[d]
            for o in dir_work(bk[d], share, U, F, C, cd, M, mach, tools):
                ops.append({"tool": o[0], "what": o[1] + ("" if len(g) == 1 else "  [%s]" % d), "min": round(o[2], 2)})
        cut = sum(o["min"] for o in ops) * sh["airTime"]
        over = len(tools) * mach["toolChangeSec"] / 60 + sh["loadMinPerSetup"] + (sh["probeMinPerSetup"] if mach.get("probe") else 0) \
            + max(0, len(g) - 1) * sh["indexSec"] / 60
        cyc = (cut + over) * cd["calibration"].get(gk, 1.0)
        su = sh["setupBaseMin"][hold if gi == 0 or hold != "4axis" else "vice"] + sh["setupPerToolMin"] * len(tools) * 0.5 \
            + sh["proveMin"] + sh["proveFracOfCycle"] * cyc
        name = "OP%d %s" % (gi + 1, " + ".join(lbl(d, T, B) for d in g))
        setups.append({"name": name, "dirs": g, "hold": hold, "tools": sorted(tools), "ops": ops,
                       "cutMin": round(cut, 2), "overMin": round(over, 2), "cycleMin": round(cyc, 2), "setupMin": round(su, 1)})
    return setups


def lbl(d, T, B):
    return {T: "top", B: "bottom"}.get(d, "angled faces" if d == "skew" else "side " + d)


def lathe_route(gk, mach, F, U, bk, cd, M, qty):
    sh = cd["shop"]; st = U["stock"]; tu = U["turned"]; P = U["P"]
    D, L, Db = tu["dia"], tu["len"], st["dia"]
    if Db > mach["maxDia"] or L > mach["maxLen"]:
        return None
    ops, tools = [], set()
    axial = [h for h in F["holes"] if h["dir"] != "skew" and h["dir"][1] == AX[P]]
    cross = [h for h in F["holes"] if h not in axial]
    holevol = sum(math.pi / 4 * h["steps"][-1]["dia"] ** 2 * max(s["depth"] for s in h["steps"]) * h["n"] for h in axial)
    vol = max(0.0, U["removal"] - holevol - math.pi / 4 * Db ** 2 * sh["partOffMm"])
    Davg = (Db + D) / 2
    n = min(M["vcTurn"] * 1000 / (math.pi * Davg), mach["rpm"])
    mrr = min(n * math.pi * Davg * M["fTurn"] * M["apTurn"], mach["kW"] * sh["powerUse"] * 60e6 / M["kc"]) * min(0.9, sh["engagement"] + 0.2)
    nf = min(M["vcTurn"] * 1000 / (math.pi * D), mach["rpm"])
    ops.append({"tool": "Face / turn insert", "what": "face front", "min": round(Db / 2 / (M["fTurn"] * nf) + 0.05, 2)})
    ops.append({"tool": "Rough turn insert", "what": "rough turn %.0f cm³" % (vol / 1000), "min": round(vol / mrr, 2)})
    ops.append({"tool": "Finish turn insert", "what": "finish profile", "min": round((L + D) / (0.12 * nf) + 0.1, 2)})
    tools.update(["Face / turn insert", "Rough turn insert", "Finish turn insert"])
    C = Mill(M, {"rpm": mach["rpm"], "kW": mach["kW"], "feedMax": 8000, "rapidSec": 1.5}, cd)
    for h in axial:
        for o in hole_ops(h, C, cd, M, {"rpm": mach["rpm"], "rapidSec": 1.5}):
            ops.append({"tool": o[0], "what": o[1] + " (on centre)", "min": round(o[2], 2)}); tools.add(o[0])
    milled = cross or any(bk[d]["floor"] or bk[d]["free"] for d in bk if d != "skew" and d[1] != AX[P]) or "skew" in bk
    extra = None
    if milled:
        if mach.get("live"):
            Cl = Mill(M, {"rpm": 6000, "kW": 4, "feedMax": 5000, "rapidSec": 2.0}, cd)
            for h in cross:
                for o in hole_ops(h, Cl, cd, M, {"rpm": 6000, "rapidSec": 2.0}):
                    ops.append({"tool": "Live " + o[0], "what": o[1] + " (live tool, C-axis)", "min": round(o[2], 2)}); tools.add("Live " + o[0])
            fl = sum(bk[d]["floor"] + bk[d]["free"] for d in bk if d == "skew" or d[1] != AX[P])
            if fl:
                ops.append({"tool": "Live endmill Ø8", "what": "mill flats / cross features %.0f cm²" % (fl / 100), "min": round(fl / (0.6 * 8 * Cl.vf(8, 0.7)) * 2, 2)})
                tools.add("Live endmill Ø8")
        else:
            extra = cross
    npo = min(M["vcTurn"] * 0.6 * 1000 / (math.pi * Db), mach["rpm"])
    ops.append({"tool": "Part-off blade", "what": "part off Ø%g" % Db, "min": round(Db / 2 / (0.06 * npo) * 1.2, 2)}); tools.add("Part-off blade")
    bar = mach.get("barMax", 0) >= Db
    if not mach.get("twin") and "Sub" not in mach["label"] and not mach.get("live"):
        U["flags"].append("%s: back face needs a second op (or a sub-spindle machine)." % mach["label"])
    cut = sum(o["min"] for o in ops) * sh["airTime"]
    over = len(tools) * mach["toolChangeSec"] / 60 + (0.3 if bar else sh["loadMinPerSetup"])
    cyc = (cut + over) * cd["calibration"].get(gk, 1.0)
    su = sh["setupBaseMin"]["lathe"] + sh["setupPerToolMin"] * len(tools) * 0.5 + sh["proveMin"] + sh["proveFracOfCycle"] * cyc
    setups = [{"name": "OP1 turn complete" if (bar or mach.get("live")) else "OP1 turn", "dirs": [], "hold": "bar feed" if bar else "chuck",
               "tools": sorted(tools), "ops": ops, "cutMin": round(cut, 2), "overMin": round(over, 2), "cycleMin": round(cyc, 2), "setupMin": round(su, 1)}]
    if not bar and not mach.get("live") and not mach.get("twin"):
        t2 = (Db / 2 / (M["fTurn"] * nf) + 0.3) * sh["airTime"] + sh["loadMinPerSetup"]
        setups.append({"name": "OP2 turn back face", "dirs": [], "hold": "soft jaws", "tools": ["Face / turn insert"],
                       "ops": [{"tool": "Face / turn insert", "what": "face to length, chamfer", "min": round(t2, 2)}],
                       "cutMin": round(t2, 2), "overMin": 0, "cycleMin": round(t2, 2), "setupMin": round(sh["setupBaseMin"]["lathe"] * 0.6, 1)})
    return setups, extra


def route_total(gk, mach, setups, U, F, bk, cd, qty, extra_mill=None):
    sh = cd["shop"]; p = sh["prog"]
    cyc = sum(s["cycleMin"] for s in setups); su = sum(s["setupMin"] for s in setups) / 60
    progH = p["baseH"] + p["perSetupH"] * len(setups) + p["perHoleGroupH"] * len(F["holes"]) + p["perFreeformCm2H"] * U.get("freeform", 0) / 100
    if mach["kind"] == "lathe" and mach.get("live"):
        progH += p["turnMillExtraH"]
    st = U["stock"]; code = mach["codes"][0]
    rate = mach["rate"]
    def cost(n):
        return round((su * rate + cyc / 60 * rate * n) / n + st["cost"], 2)
    return {"group": gk, "label": mach["label"], "machine": code, "codes": mach["codes"], "setups": setups,
            "cycleMin": round(cyc, 2), "setupH": round(su, 2), "progH": round(progH, 2),
            "machineCostEach": {str(n): cost(n) for n in sorted(set([1, 5, 10, 25, 50, qty]))}, "extra": extra_mill or []}


def cap_ops(cd, U, F, code, setups, progH, extra, label):
    """Routing lines for the quote: saw, programming, one line per setup, inspection, deburr."""
    sh = cd["shop"]; st = U["stock"]; M = U["M"]
    cutA = (st["W"] * st["T"]) if st["shape"] != "bar" else math.pi / 4 * st["dia"] ** 2
    ops = [{"mc": "SAW", "name": "Saw stock: " + st["text"], "setupH": 0, "runMin": round(cutA / M["sawMm2Min"] + sh["sawHandlingMin"], 2)},
           {"mc": "PRO", "name": "Programming (from model)", "progH": round(progH, 2)}]
    for s in setups:
        ops.append({"mc": code, "name": "%s %s" % (label, s["name"]), "setupH": round(s["setupMin"] / 60, 2), "runMin": round(s["cycleMin"], 2)})
    if extra:
        ops.append({"mc": "M05", "name": "Milling cross holes / flats", "setupH": 0.6, "runMin": round(sum(h["n"] for h in extra) * 0.4 + 1.5, 2)})
    ops.append({"mc": "INSP", "name": "Inspection", "setupH": 0, "runMin": 0})
    ops.append({"mc": "FINIS", "name": "Deburr", "setupH": 0, "runMin": round(sh["deburrMinPerPart"] + sh["deburrPerHoleMin"] * sum(h["n"] for h in F["holes"]), 2)})
    return ops


def capabilities(routes, U, F, cd, qty):
    """Machines with the same capability are averaged: the quote should not depend on which one the job lands on."""
    avg = lambda xs: sum(xs) / len(xs)
    out = []
    for ck, c in cd["capabilities"].items():
        if ck.startswith("_"):
            continue
        rs = [r for r in routes if r["group"] in c["groups"]]
        if not rs:
            continue
        rep = min(rs, key=lambda r: cd["machines"][r["group"]]["rate"])     # the job is planned on the cheapest of them
        setups = []
        for i, s in enumerate(rep["setups"]):
            same = [r["setups"][i] for r in rs if len(r["setups"]) > i]
            setups.append({"name": s["name"], "cycleMin": round(avg([x["cycleMin"] for x in same]), 2), "setupMin": round(avg([x["setupMin"] for x in same]), 1)})
        cyc = sum(s["cycleMin"] for s in setups); su = sum(s["setupMin"] for s in setups) / 60; prog = avg([r["progH"] for r in rs])
        rate = cd["machines"][rep["group"]]["rate"]; stc = U["stock"]["cost"]
        cost = {str(n): round((su * rate + cyc / 60 * rate * n) / n + stc, 2) for n in sorted(set([1, 5, 10, 25, 50, qty]))}
        out.append({"cap": ck, "label": c["label"], "machine": rep["machine"], "machines": [r["label"] for r in rs],
                    "setups": setups, "cycleMin": round(cyc, 2), "setupH": round(su, 2), "progH": round(prog, 2), "costEach": cost,
                    "ops": cap_ops(cd, U, F, rep["machine"], setups, prog, rep.get("extra"), c["label"])})
    out.sort(key=lambda c: c["costEach"][str(qty)])
    return out


def plan(F, material, qty, cd):
    mk, M = find_material(cd, material)
    U = understand(F, cd, M); U["M"] = M
    bk, T, B = buckets(F, U)
    routes = []
    for gk, mach in cd["machines"].items():
        if gk.startswith("_"):
            continue
        if U["turned"]:
            if mach["kind"] != "lathe":
                continue
            r = lathe_route(gk, mach, F, U, bk, cd, M, qty)
            if not r:
                continue
            routes.append(route_total(gk, mach, r[0], U, F, bk, cd, qty, r[1]))
        else:
            if not fits(mach, U["stock"]):
                continue
            routes.append(route_total(gk, mach, mill_route(gk, mach, F, U, bk, T, B, cd, M, qty), U, F, bk, cd, qty))
    if not routes:
        U["flags"].append("The stock (%s) does not fit any machine in camdata.json." % U["stock"]["text"])
    key = str(qty)
    routes.sort(key=lambda r: r["machineCostEach"][key])
    nh = sum(h["n"] for h in F["holes"])
    if any(h["steps"][-1]["dia"] and max(s["depth"] for s in h["steps"]) / h["steps"][-1]["dia"] > 10 for h in F["holes"]):
        U["flags"].append("Deep hole (over 10 x diameter): gun drill or long-series drill, check.")
    if not U["rmin"] and not U["turned"] and any(bk[d]["floor"] for d in bk):
        U["flags"].append("No inside corner radius found on pockets: sharp inside corners need EDM / wire, or ask for a radius.")
    tapped = sorted(set(h["tap"] for h in F["holes"] if h.get("tap")))
    if tapped:
        U["flags"].append("Holes at tap-drill size are planned as tapped (%s): confirm against the drawing." % ", ".join(tapped))
    seen, flags = set(), []
    for f in U["flags"]:
        if f not in seen:
            seen.add(f); flags.append(f)
    s = F["size"]
    caps = capabilities(routes, U, F, cd, qty)
    best = caps[0] if caps else None
    if best:   # keep only notes about the planned machines (and the general ones)
        labels = [m["label"] for k, m in cd["machines"].items() if not k.startswith("_")]
        flags = [f for f in flags if not any(f.startswith(l) or (l + " needs") in f or (l + ":") in f for l in labels if l not in best["machines"])]
    return {"ok": bool(best), "err": "" if best else flags[-1] if flags else "no machine fits", "version": VERSION, "file": F.get("file", ""),
            "plan": {k: best[k] for k in ("cap", "label", "machine", "machines", "setups", "cycleMin", "setupH", "progH", "costEach")} if best else None,
            "ops": best["ops"] if best else [],
            "others": [{k: c[k] for k in ("cap", "label", "cycleMin", "setupH", "progH", "costEach")} for c in caps[1:]], "material": {"key": mk, "text": material, "rPerKg": M["rPerKg"], "density": M["density"]},
            "qty": qty, "size": s, "volumeCm3": round(F["volume"] / 1000, 2), "massKg": round(F["volume"] * M["density"] / 1e6, 3),
            "kind": "turned" if U["turned"] else "milled", "up": U["top"] + AX[U["P"]],
            "stock": U["stock"], "removalCm3": round(U["removal"] / 1000, 1), "insideRmin": U["rmin"],
            "holes": {"groups": len(F["holes"]), "count": nh, "tapped": tapped},
            "directions": {d: {"holes": sum(h["n"] for h in b["holes"]), "floorCm2": round(b["floor"] / 100, 1), "wallCm2": round(b["wall"] / 100, 1), "freeCm2": round(b["free"] / 100, 1)} for d, b in bk.items()},
            "flags": flags, "routes": routes}


# ----------------------------------------------------------------------------
# 7. Process sheet (HTML)
# ----------------------------------------------------------------------------
def write_html(path, R):
    e = lambda s: _html.escape(str(s))
    best = R["routes"][0] if R["routes"] else None
    q = str(R["qty"])
    if not R.get("ok"):
        open(path, "w", encoding="utf-8").write("<!doctype html><meta charset=utf-8><p>No plan: %s</p>" % e(R.get("err", ""))); return
    h = ["<!doctype html><meta charset=utf-8><title>Quote plan %s</title><style>body{font:14px Arial;margin:24px;color:#111;max-width:1100px}"
         "table{border-collapse:collapse;width:100%%;margin:8px 0 18px}th,td{border-bottom:1px solid #ddd;padding:4px 8px;text-align:left}"
         "th{background:#1f3b5a;color:#fff;font-weight:400}td.n,th.n{text-align:right}.f{background:#fff4d6;padding:6px 10px;border-left:4px solid #e0a000;margin:4px 0}"
         "h2{margin:22px 0 4px;color:#1f3b5a}.mut{color:#666}</style>" % e(R["file"])]
    h.append("<h1>Quote plan: %s</h1><div class=mut>quoteplan v%s &middot; estimate for quoting, not a CAM program</div>" % (e(R["file"]), R["version"]))
    s = R["size"]
    h.append("<p><b>%s</b> part, %g x %g x %g mm, %g cm³ (%g kg in %s). Machined from <b>%s</b> (%g kg, R %.2f at R %g/kg). %g cm³ to remove.</p>"
             % (R["kind"], s[0], s[1], s[2], R["volumeCm3"], R["massKg"], e(R["material"]["key"]), e(R["stock"]["text"]),
                R["stock"]["massKg"], R["stock"]["cost"], R["stock"]["rPerKg"], R["removalCm3"]))
    h.append("<p>%d holes in %d groups%s. Smallest inside radius: %s. Up direction: %s.</p>" % (
        R["holes"]["count"], R["holes"]["groups"], (", tapped " + ", ".join(R["holes"]["tapped"])) if R["holes"]["tapped"] else "",
        ("R%g" % R["insideRmin"]) if R["insideRmin"] else "none found", R["up"]))
    for f in R["flags"]:
        h.append("<div class=f>%s</div>" % e(f))
    if R.get("plan"):
        p = R["plan"]
        h.append("<h2>Planned: %s, %d setup%s, %.1f min per part, set-up %.2f h, programming %.1f h</h2><div class=mut>Averaged over %s.</div>"
                 % (e(p["label"]), len(p["setups"]), "s" if len(p["setups"]) > 1 else "", p["cycleMin"], p["setupH"], p["progH"], e(", ".join(p["machines"]))))
        h.append("<table><tr><th>Routing line</th><th class=n>Set-up h</th><th class=n>Run min / part</th></tr>" + "".join(
            "<tr><td>%s</td><td class=n>%s</td><td class=n>%s</td></tr>" % (e(o["name"]), ("%.2f" % o["setupH"]) if "setupH" in o else "%.1f h total" % o["progH"], ("%.2f" % o["runMin"]) if "runMin" in o else "")
            for o in R["ops"]) + "</table>")
        if R["others"]:
            h.append("<div class=mut>Other ways to make it: " + "; ".join("%s %.1f min/part, R %.2f each @%s" % (e(c["label"]), c["cycleMin"], c["costEach"][q], q) for c in R["others"]) + "</div>")
    h.append("<h2 style='margin-top:30px'>Detail per machine (for checking)</h2>")
    h.append("<h2>Routes compared at %s off</h2><table><tr><th>Machine</th><th class=n>Setups</th><th class=n>Cycle min/part</th><th class=n>Set-up h</th><th class=n>Programming h</th>%s</tr>"
             % (q, "".join("<th class=n>R each @%s</th>" % k for k in best["machineCostEach"]) if best else ""))
    for i, r in enumerate(R["routes"]):
        h.append("<tr%s><td>%s %s</td><td class=n>%d</td><td class=n>%.1f</td><td class=n>%.2f</td><td class=n>%.1f</td>%s</tr>" % (
            " style='font-weight:700'" if i == 0 else "", e(r["label"]), e("/".join(r["codes"])), len(r["setups"]), r["cycleMin"], r["setupH"], r["progH"],
            "".join("<td class=n>%.2f</td>" % v for v in r["machineCostEach"].values())))
    h.append("</table><div class=mut>R each = machine set-up spread over the quantity + machine run time + stock, at the machine rates in camdata.json. The quote page reprices with the live rates, inspection and finishing.</div>")
    for r in R["routes"][:3]:
        h.append("<h2>%s (%s)</h2>" % (e(r["label"]), e(r["machine"])))
        for st in r["setups"]:
            h.append("<b>%s</b> &middot; %s &middot; cycle %.1f min (cutting %.1f + tool changes, load, probe %.1f) &middot; set-up %.0f min &middot; %d tools"
                     % (e(st["name"]), e(st["hold"]), st["cycleMin"], st["cutMin"], st["overMin"], st["setupMin"], len(st["tools"])))
            h.append("<table><tr><th>Tool</th><th>Operation</th><th class=n>min</th></tr>" +
                     "".join("<tr><td>%s</td><td>%s</td><td class=n>%.2f</td></tr>" % (e(o["tool"]), e(o["what"]), o["min"]) for o in st["ops"]) + "</table>")
    open(path, "w", encoding="utf-8").write("".join(h))


# ----------------------------------------------------------------------------
def main(argv=None):
    ap = argparse.ArgumentParser(description="STEP -> machining plan and times for quoting (no questions asked)")
    ap.add_argument("model", help="PART.step, or PART_features.json saved by an earlier run")
    ap.add_argument("--material", default="", help="e.g. 6061, 7075, 316, 17-4, EN8, 4140, Ti-6Al-4V, PEEK, acetal, or the drawing's material text")
    ap.add_argument("--qty", type=int, default=1)
    ap.add_argument("--camdata", help="cutting data file (default camdata.json next to this tool)")
    ap.add_argument("--out", help="output stem (default: next to the model)")
    ap.add_argument("--quiet", action="store_true", help="print nothing (for the server)")
    a = ap.parse_args(argv)
    stem = a.out or re.sub(r"(_features)?\.(json|step|stp)$", "", a.model, flags=re.I)
    say = (lambda *x: None) if a.quiet else print
    try:
        cd = load_cd(a.camdata)
        if a.model.lower().endswith(".json"):
            F = json.load(open(a.model, encoding="utf-8"))
        else:
            say("Reading", os.path.basename(a.model))
            F = extract(a.model)
            json.dump(F, open(stem + "_features.json", "w", encoding="utf-8"))
        R = plan(F, a.material or "", max(1, a.qty), cd)
    except ImportError as ex:
        R = {"ok": False, "err": "STEP reader not installed (%s): keep quoteplan.py next to step2pdf3d.py and pip install cadquery-ocp numpy" % ex, "file": os.path.basename(a.model)}
    except SystemExit as ex:
        R = {"ok": False, "err": str(ex), "file": os.path.basename(a.model)}
    except Exception as ex:
        R = {"ok": False, "err": "%s: %s" % (type(ex).__name__, ex), "file": os.path.basename(a.model)}
    json.dump(R, open(stem + "_plan.json", "w", encoding="utf-8"), indent=1)
    if R.get("routes") is not None:
        write_html(stem + "_plan.html", R)
    if not R.get("ok"):
        say("No plan:", R.get("err")); return 2
    p = R["plan"]
    say("%s part, stock %s (R %.2f). Planned on %s: %d setups, %.1f min/part, set-up %.2f h, programming %.1f h"
        % (R["kind"], R["stock"]["text"], R["stock"]["cost"], p["label"], len(p["setups"]), p["cycleMin"], p["setupH"], p["progH"]))
    for c in R["others"]:
        say("   or %s: %.1f min/part, set-up %.2f h" % (c["label"], c["cycleMin"], c["setupH"]))
    for f in R["flags"]:
        say("  !", f)
    return 0


if __name__ == "__main__":
    sys.exit(main())
