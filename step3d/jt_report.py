#!/usr/bin/env python3
"""
jt_report.py  -  the job tracker's door into step2pdf3d (the CAD -> 3D inspection PDF tool).

The tracker server calls this with the files and the measured results of one PCC:

  python jt_report.py MODEL.step --drawing CUSTOMER.pdf --jt results-jt.json --out REPORT.pdf
         --brand brand.json --part-no ... --rev ... --po ... --customer ... --desc ... --report-no ...

results-jt.json is written by the server (/api/report3d). Balloon numbers there are the ones QC used on the
tablet (from the ballooned drawing). step2pdf3d numbers its own rows, so this script matches every tablet
balloon to the step3d row that sits on the same spot of the same drawing page (and reads the same text),
then hands step2pdf3d the values under ITS numbers. The limits the tablet used replace step2pdf3d's own, so the
PDF verdict is always the same as the tablet's OK / NOK.

step2pdf3d.py, batchreport.py and viewer_template.html must sit in this same folder.
"""
import argparse, json, os, re, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def norm(t):
    return re.sub(r"[\s,]", "", str(t or "")).replace("∅", "Ø").replace("⌀", "Ø").replace("ø", "Ø").lower()


def match_items(items, rows):
    """tablet balloon no -> step3d row no.  items: [{no,pg,fx,fy,txt}], rows: step3d rows with row['drawing'] = [dims]."""
    cand = []
    for r in rows:
        for d in r.get("drawing", []):
            if d.get("as_position"):
                continue
            cand.append((r, d, (d["x0"] + d["x1"]) / 2 / d["pw"], (d["top"] + d["bottom"]) / 2 / d["ph"]))
    out, used = {}, set()
    scored = []
    for it in items:
        for i, (r, d, cx, cy) in enumerate(cand):
            if d["page"] != int(it.get("pg", 1)) - 1:
                continue
            dist = ((cx - it["fx"]) ** 2 + (cy - it["fy"]) ** 2) ** 0.5
            same = norm(d["text"]) == norm(it.get("txt")) or norm(d["text"]) in norm(it.get("txt")) or norm(it.get("txt")) in norm(d["text"])
            score = dist - (0.05 if same else 0)
            if dist < 0.09 or (same and dist < 0.2):
                scored.append((score, it["no"], i))
    for score, no, i in sorted(scored):          # best pairs first, each balloon / dimension used once
        if no in out or i in used:
            continue
        out[no] = cand[i][0]["no"]; used.add(i)
    return out


def selfcheck():
    """python jt_report.py --selfcheck  ->  one JSON line: can this machine build a report?"""
    import importlib
    need = [("numpy", "numpy"), ("PIL", "pillow"), ("reportlab", "reportlab"), ("pypdf", "pypdf"), ("pdfplumber", "pdfplumber"),
            ("OCP.STEPControl", "cadquery-ocp")]
    missing, pip, warn = [], [], []
    for mod, pkg in need:
        try:
            importlib.import_module(mod)
        except Exception:
            missing.append(pkg); pip.append(pkg)
    try:
        import pymeshlab  # noqa
    except Exception:
        warn.append("pymeshlab missing: the PDF is built, but its 3D model cannot be rotated (picture only). pip install pymeshlab")
    try:
        import step2pdf3d, batchreport  # noqa
    except Exception as e:
        missing.append("step3d files (%s)" % e)
    ok = not missing
    print(json.dumps({"ok": ok, "python": sys.version.split()[0], "missing": missing, "pip": " ".join(pip), "warn": warn}))
    return 0 if ok else 2


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if "--selfcheck" in argv:
        sys.exit(selfcheck())
    if "--scan" in argv:      # python jt_report.py --scan drawing.pdf  ->  JSON list of the dimensions found on the drawing (no model needed)
        import step2pdf3d as S
        out = []
        for d in S.read_drawing(argv[argv.index("--scan") + 1]):
            out.append({"txt": d["text"], "pg": d["page"] + 1, "fx": round((d["x0"] + d["x1"]) / 2 / d["pw"], 5), "fy": round((d["top"] + d["bottom"]) / 2 / d["ph"], 5)})
        print(json.dumps(out)); sys.exit(0)
    if "--analyse" in argv:   # python jt_report.py --analyse part.step  ->  JSON: size, volume, holes, bosses, radii, levels (for the quote's Part assistant)
        import step2pdf3d as S
        A = S.analyse(S.load_step(argv[argv.index("--analyse") + 1]))
        holes = []
        for grp in A["patterns"]:
            h = grp[0]
            holes.append({"n": len(grp), "axis": h["axis"], "thru": bool(h["thru"]),
                          "steps": [{"dia": round(float(t["dia"]), 3), "depth": round(float(t["depth"]), 3), "len": round(float(t["len"]), 3)} for t in h["steps"]]})
        out = {"size": [round(float(v), 3) for v in A["size"]], "volume": round(float(A["volume"]), 1), "area": round(float(A["area"]), 1), "holes": holes,
               "bosses": [{"dia": round(float(b["dia"]), 3), "len": round(float(b["len"]), 3), "axis": b["axis"]} for b in A["bosses"]],
               "arcs": [{"kind": k[0], "r": float(k[1]), "concave": k[2], "n": int(n)} for k, n in A["arcs"].items()],
               "cones": [{"angle": c["angle"], "dmax": round(float(c["dmax"]), 3), "dmin": round(float(c["dmin"]), 3)} for c in A["cones"]],
               "levels": {k: [round(float(v), 3) for v in lv] for k, lv in A["levels"].items()}}
        print(json.dumps(out)); sys.exit(0)
    ap = argparse.ArgumentParser()
    ap.add_argument("step"); ap.add_argument("--drawing", required=True); ap.add_argument("--jt", required=True)
    ap.add_argument("--out", required=True); ap.add_argument("--brand")
    ap.add_argument("--part-no", default=""); ap.add_argument("--rev", default=""); ap.add_argument("--po", default="")
    ap.add_argument("--customer", default=""); ap.add_argument("--desc", default=""); ap.add_argument("--report-no", default="")
    ap.add_argument("--all-serial-pages", action="store_true"); ap.add_argument("--cmm", nargs="*", default=[])
    a = ap.parse_args(argv)

    import numpy as np
    import pdfplumber
    import step2pdf3d as S
    import batchreport as BR

    jt = json.load(open(a.jt, encoding="utf-8"))
    general = jt.get("general") or "m"
    if general == "none": general = "m"
    name = os.path.basename(a.step)
    title = " ".join(x for x in (a.part_no or os.path.splitext(name)[0], ("Rev " + a.rev) if a.rev else "") if x)

    print("Reading", name); shape = S.load_step(a.step)
    print("Measuring the model"); A = S.analyse(shape)
    rows = S.model_rows(A)
    print("Reading drawing", os.path.basename(a.drawing))
    dims = S.read_drawing(a.drawing); print("  %d dimensions found on the drawing" % len(dims))
    views = S.auto_align(S.detect_views(a.drawing), A["size"])
    S.dims_to_views(dims, views)
    rows = S.set_limits(S.merge_drawing(rows, dims), general)

    # ---- tablet balloons -> step3d rows; the tablet's limits replace step3d's own
    items = jt.get("items", [])
    mp = match_items(items, rows)
    byno = {r["no"]: r for r in rows}
    claimed = set()
    with pdfplumber.open(a.drawing) as pdf:
        psz = {i: (float(p.width), float(p.height)) for i, p in enumerate(pdf.pages)}
    n = max(r["no"] for r in rows)
    extra = []
    for it in items:                                  # every tablet balloon gets its OWN row, so no value can land on another
        sp = it.get("spec") or {}
        rn = mp.get(it["no"])
        lim = (sp["lo"], sp["hi"], sp.get("fit") or ("ISO 2768 general" if sp.get("src") == "general" else "drawing")) if sp.get("kind") == "num" else None
        if rn and rn not in claimed:
            claimed.add(rn)
            byno[rn]["lim"] = lim
            byno[rn]["nom"] = sp.get("nom")
            byno[rn]["_jt"] = it["no"]
            continue
        # not found in the drawing text (scanned drawing, odd font) or the row is already taken: add a row at the balloon's own spot
        pw, ph = psz.get(int(it.get("pg", 1)) - 1, (842.0, 595.0))
        cx, cy = it["fx"] * pw, it["fy"] * ph
        d = {"text": it.get("txt") or str(it["no"]), "kind": "lin", "value": sp.get("nom"), "count": 1, "tol": "", "page": int(it.get("pg", 1)) - 1,
             "x0": cx - 12, "x1": cx + 12, "top": cy - 4, "bottom": cy + 4, "pw": pw, "ph": ph, "view": None}
        n += 1
        extra.append({"no": n, "anchors": [], "feature": "Balloon %s (drawing only)" % it["no"], "model": "-", "kind": "lin",
                      "value": sp.get("nom"), "note": "placed from the inspection balloon", "where": "", "drawing": [d], "tol": "",
                      "nom": sp.get("nom"), "lim": lim, "_jt": it["no"]})
        mp[it["no"]] = n
    rows.extend(extra)
    # rows nobody measured (model-only features, drawing dimensions without a balloon) are information, not part of the verdict
    unplanned = 0
    for r in rows:
        if "_jt" not in r and r["kind"] != "info":
            if r["drawing"]: unplanned += 1
            r["kind"] = "info"; r["lim"] = None
    if extra:
        print("WARN %d of %d inspection balloons could not be matched to the drawing text; they were placed from the balloon position" % (len(extra), len(items)))
    if unplanned:
        print("WARN %d drawing dimension(s) read from the PDF have no inspection balloon (they are not part of the verdict)" % unplanned)
    mp = {r["_jt"]: r["no"] for r in rows if "_jt" in r}
    print("  %d inspection balloons: %d matched to the drawing text, %d placed by position" % (len(items), len(items) - len(extra), len(extra)))

    B = BR.Batch([str(s) for s in jt.get("serials", [])])
    expected = carried = 0
    for s, res in jt.get("results", {}).items():            # {serial: {tablet balloon: [values]}}
        for no, vals in res.items():
            expected += 1
            rn = mp.get(int(no))
            if rn:
                B.vals[B._ser(s)][rn] = list(vals); carried += 1
            else:
                print("WARN value for SN %s balloon %s has no matching balloon in the report" % (s, no))
    for f in a.cmm: B.add_cmm(f)
    print("CARRIED %d/%d" % (carried, expected))
    if carried != expected:
        print("ERROR not every measured value could be placed in the report"); sys.exit(3)

    print("Meshing")
    centre = (A["bmin"] + A["bmax"]) / 2
    V, F, E = S.tessellate(shape, centre, None, A["size"]); print("  %d triangles" % len(F))
    try:
        u3d = S.write_u3d(V, F, os.path.join(tempfile.mkdtemp(), "part.u3d"))
    except (Exception, SystemExit) as e:
        print("WARN no rotatable 3D model in the PDF (%s); the picture is used" % e); u3d = None
    if views: S.view_images(a.drawing, views, dims)
    print("Building the report")
    res = BR.build_report(a.out, rows, A, (V, F, E), views, a.drawing, B, u3d,
                          {"title": title, "part": a.part_no or os.path.splitext(name)[0], "rev": a.rev, "desc": a.desc,
                           "po": a.po, "customer": a.customer, "step": name, "report_no": a.report_no},
                          general, BR.load_brand(a.brand), all_serial_pages=a.all_serial_pages)
    # the finished file must open and have the pages it says it has
    from pypdf import PdfReader
    pages = len(PdfReader(a.out).pages)
    if pages != res["pages"] or pages < 4:
        print("ERROR the PDF has %d pages, expected %d" % (pages, res["pages"])); sys.exit(4)
    print("RESULT %s %d pages" % (res["verdict"], res["pages"]))


if __name__ == "__main__":
    main()
