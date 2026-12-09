"""Minimal, dependency-free reader for .xlsx / .xlsm files.

Reads the cached cell values Excel saved (no formula evaluation), plus the
in-cell pictures ("Place in cell" images) so tool photos can be migrated.
Only the Python standard library is used, so nothing needs installing.
"""
import re
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta

NS = {
    "m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "pr": "http://schemas.openxmlformats.org/package/2006/relationships",
    "rd": "http://schemas.microsoft.com/office/spreadsheetml/2017/richdata",
    "rv": "http://schemas.microsoft.com/office/spreadsheetml/2022/richvaluerel",
    "xlrd": "http://schemas.microsoft.com/office/spreadsheetml/2017/richdata",
}
M = "{%s}" % NS["m"]
_CELL_RE = re.compile(r"([A-Z]+)(\d+)")


def col_to_idx(col):
    n = 0
    for ch in col:
        n = n * 26 + (ord(ch) - 64)
    return n  # 1-based


def excel_date(v):
    """Excel serial number -> datetime (1900 date system)."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if f <= 0 or f > 2958465:
        return None
    return datetime(1899, 12, 30) + timedelta(days=f)


def _resolve(base_dir, target):
    if target.startswith("/"):
        return target[1:]
    parts = (base_dir + "/" + target).split("/")
    out = []
    for p in parts:
        if p == "..":
            if out:
                out.pop()
        elif p and p != ".":
            out.append(p)
    return "/".join(out)


class Workbook:
    def __init__(self, path):
        self.z = zipfile.ZipFile(path)
        self.names = set(self.z.namelist())
        self._shared = None
        self.sheets = {}  # name -> (path, state)
        wb = ET.fromstring(self.z.read("xl/workbook.xml"))
        rels = self._rels("xl/_rels/workbook.xml.rels", "xl")
        for s in wb.find(M + "sheets"):
            rid = s.get("{%s}id" % NS["r"])
            self.sheets[s.get("name")] = (rels[rid], s.get("state", "visible"))
        self._picture_map = None

    def _rels(self, path, base_dir):
        out = {}
        if path not in self.names:
            return out
        root = ET.fromstring(self.z.read(path))
        for r in root.findall("pr:Relationship", NS):
            out[r.get("Id")] = _resolve(base_dir, r.get("Target"))
        return out

    @property
    def shared(self):
        if self._shared is None:
            self._shared = []
            if "xl/sharedStrings.xml" in self.names:
                root = ET.fromstring(self.z.read("xl/sharedStrings.xml"))
                for si in root.findall(M + "si"):
                    self._shared.append("".join(t.text or "" for t in si.iter(M + "t")))
        return self._shared

    def rows(self, sheet_name, with_meta=False):
        """Yield (row_number, {col_index: value}) for every row with data.

        with_meta=True yields {col_index: (value, vm)} where vm is the
        rich-value metadata index used by in-cell pictures.
        """
        path = self.sheets[sheet_name][0]
        shared = self.shared
        with self.z.open(path) as fh:
            for _, el in ET.iterparse(fh, events=("end",)):
                if el.tag != M + "row":
                    continue
                rnum = int(el.get("r"))
                cells = {}
                for c in el.findall(M + "c"):
                    ref = c.get("r")
                    col = col_to_idx(_CELL_RE.match(ref).group(1))
                    t = c.get("t")
                    v = c.find(M + "v")
                    val = None
                    if t == "s" and v is not None:
                        val = shared[int(v.text)]
                    elif t == "inlineStr":
                        is_ = c.find(M + "is")
                        val = "".join(x.text or "" for x in is_.iter(M + "t")) if is_ is not None else None
                    elif t == "b" and v is not None:
                        val = v.text == "1"
                    elif t == "e":
                        val = None  # #N/A, #VALUE! etc. -> treat as blank
                    elif t == "str" and v is not None:
                        val = v.text
                    elif v is not None and v.text is not None:
                        txt = v.text
                        try:
                            f = float(txt)
                            val = int(f) if f.is_integer() and "E" not in txt.upper() else f
                        except ValueError:
                            val = txt
                    if with_meta:
                        cells[col] = (val, c.get("vm"))
                    elif val is not None:
                        cells[col] = val
                el.clear()
                if cells:
                    yield rnum, cells

    # ---------- in-cell pictures ----------
    def picture_for_vm(self, vm):
        """Return (zip_path_of_image) for a cell's vm attribute, or None."""
        if self._picture_map is None:
            self._build_picture_map()
        if vm is None:
            return None
        return self._picture_map.get(int(vm))

    def read_bytes(self, zpath):
        return self.z.read(zpath)

    def _build_picture_map(self):
        self._picture_map = {}
        need = ["xl/metadata.xml", "xl/richData/rdrichvalue.xml", "xl/richData/richValueRel.xml"]
        if not all(n in self.names for n in need):
            return
        meta = ET.fromstring(self.z.read("xl/metadata.xml"))
        # futureMetadata XLRICHVALUE: bk index -> rich value index
        fm_rv = []
        for fm in meta.findall(M + "futureMetadata"):
            if fm.get("name") == "XLRICHVALUE":
                for bk in fm.findall(M + "bk"):
                    rvb = bk.find(".//{%s}rvb" % NS["xlrd"])
                    fm_rv.append(int(rvb.get("i")) if rvb is not None else None)
        # metadataTypes: find 1-based index of XLRICHVALUE type
        types = [mt.get("name") for mt in meta.find(M + "metadataTypes")]
        rv_type = types.index("XLRICHVALUE") + 1 if "XLRICHVALUE" in types else None
        vm_list = []  # vm (1-based) -> rich value idx
        vmeta = meta.find(M + "valueMetadata")
        if vmeta is not None:
            for bk in vmeta.findall(M + "bk"):
                rc = bk.find(M + "rc")
                if rc is not None and int(rc.get("t")) == rv_type:
                    vm_list.append(fm_rv[int(rc.get("v"))])
                else:
                    vm_list.append(None)
        rvd = ET.fromstring(self.z.read("xl/richData/rdrichvalue.xml"))
        rv_rel = []
        for rv in rvd.findall("rd:rv", NS):
            vs = rv.findall("rd:v", NS)
            rv_rel.append(int(vs[0].text) if vs else None)
        rels_root = ET.fromstring(self.z.read("xl/richData/richValueRel.xml"))
        rel_ids = [r.get("{%s}id" % NS["r"]) for r in rels_root]
        rid_target = self._rels("xl/richData/_rels/richValueRel.xml.rels", "xl/richData")
        for i, rvi in enumerate(vm_list, start=1):
            if rvi is None or rvi >= len(rv_rel) or rv_rel[rvi] is None:
                continue
            ri = rv_rel[rvi]
            if ri < len(rel_ids) and rel_ids[ri] in rid_target:
                self._picture_map[i] = rid_target[rel_ids[ri]]
