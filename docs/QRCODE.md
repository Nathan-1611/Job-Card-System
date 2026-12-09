# QR code on the job pack cover (PCC + PO)

Developer notes for `qrcode.js` and its use on the PCC pack routing cover (`pack.html`). Added in v1.0.2 (4 Dec 2026).

## 1. What it does

Every routing cover printed from the job pack (`/pack?pcc=...`) has a QR code in the top left corner, with the PCC and PO printed under it.
It lets the tool store (TiTaVEND, a separate application) and any later scanner station read the job off the paper: scan the PCC card, then the
tool, and the book-out is linked to the PCC (cost per PCC).

- **Offline.** The code is computed in the browser by `qrcode.js` and drawn as inline SVG. No library, no CDN, no image service, no network call.
  This follows the zero-dependency rule in `AGENTS.md` §1.
- **Live data.** The pack page builds the code from `/api/pack` every time it opens, so it always carries the PO the PCC has now.
- **Only on the pack.** Nothing else in the system prints or reads it yet.

## 2. The payload (the contract other programs rely on)

```
PCC:<pcc>;PO:<po>
```

| Field | Source | Notes |
|---|---|---|
| `pcc` | `job.no` from `/api/pack` | the PCC number as released (string; legacy ids may be odd) |
| `po`  | `job.po` from `/api/pack` | the PO entered when the quote was accepted and released (`upload.html?auto=<id>&po=<PO>`), or the quote's PO (see the pack's quote lookup in the shop manual). The order desk placeholder `No PO` is written as an empty PO. |

Rules:
- `;`, tab and line breaks inside a value are replaced by a space (`QR.jobText`), so the text always splits cleanly.
- An empty PO gives `PCC:90124;PO:`. The pack toolbar then shows a yellow warning (screen only, the toolbar is not printed).
- **Do not change this format without versioning it.** Printed covers live on the floor for weeks and other programs parse them.
  If a field must be added, append it (`PCC:..;PO:..;X:..`): `QR.parseJob` ignores what it does not know.

## 3. Files changed

| File | Change |
|---|---|
| `qrcode.js` (new) | The generator. UMD style: `window.QR` in the browser, `module.exports` in Node. ES5 (Chrome 68). |
| `server.js` | Route `GET /qrcode.js` next to `/balloon.js` (all roles, it is a static script). A missing file answers **404 at once**: the pack's `<script src>` is parser-blocking, so a hanging request would freeze the whole pack page. |
| `pack.html` | `<script src="/qrcode.js">` before the page script; `poOf(j)` and `qrBlock(j)` next to `cover()`; `cover()` adds `qrBlock(j)` first; CSS `.cv .qr`, `.cv .qrt`, `.tb .warn`; toolbar span `#qrw`; `build()` fills the warning. |
| `scripts/check.js` | `qrcode.js` added to the Chrome 68 browser-file list. |
| `tests/qrcode.test.js` (new) | Payload/parse tests, grid structure and format-bit checks, a golden code, the server route (200 and the 404 case). |

Placement on the cover (the cover uses the scanned sheet's 898 x 1250 grid, scaled 0.884 to A4): QR box `left:22 top:16`, 116 x 116 units
(≈ 26 mm printed, including the 4-module quiet zone), caption below at `top:131`. The company address block starts at x = 140, so nothing overlaps.

**Degrades safely:** if `/qrcode.js` is not served (old `server.js`, missing file), `window.QR` is undefined, `qrBlock` returns `''`, the pack prints
without a code and the toolbar says "QR code missing".

## 4. API (`qrcode.js`)

```js
QR.jobText(pcc, po)          // 'PCC:24036;PO:4500123456'
QR.parseJob(text)            // {pcc:'24036', po:'4500123456'}  or null when the text is not a PCC code
QR.svg(text, { ecl: 'Q', border: 4, size: 120 })   // '<svg ...>' string (white background, black modules, crispEdges)
QR.matrix(text, ecl)         // {size, version, ecl, mask, modules[row][col]: true = black}
```

- Byte mode (UTF-8), versions 1 to 10, error correction L / M / Q / H, automatic mask choice (ISO/IEC 18004 penalty rules).
- Capacity at version 10: L 271, M 213, Q 151, H 119 bytes. Longer text throws `Error('Text too long ...')`. A PCC + PO is about 25 bytes (version 2 or 3).
- The pack uses level **Q** (about 25% of the code can be damaged and still read): job cards get dirty on the floor.
- `parseJob` is tolerant of keyboard-wedge scanners set to another keyboard layout (`:` and `;` may arrive as other characters):
  any 1 to 3 non-alphanumeric characters are accepted between a label and its value.

## 5. Reading the code in another program (TiTaVEND integration)

A USB or Bluetooth barcode scanner in keyboard mode types the text and presses Enter. In a web page:

```html
<script src="http://SERVER:3000/qrcode.js"></script>   <!-- or copy qrcode.js next to the page -->
<script>
  var buf = '';
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { var job = QR.parseJob(buf); buf = ''; if (job) bookOutTo(job.pcc, job.po); return; }
    if (e.key && e.key.length === 1) buf += e.key;
  });
</script>
```

In Python (TiTaVEND server side), the same rule:

```python
import re
def parse_job(s):
    m = re.search(r'PCC[^A-Za-z0-9]{0,3}([A-Za-z0-9._-]+)', s or '', re.I)
    if not m: return None
    p = re.search(r'[^A-Za-z0-9]PO[^A-Za-z0-9]{1,3}(.*)$', s[m.end():], re.I)
    return {'pcc': m.group(1), 'po': p.group(1).strip() if p else ''}
```

Agreed design (keep the two applications separate, link them by PCC):
1. TiTaVEND checks a scanned PCC against the job tracker (an open-PCC lookup endpoint is still to be added: for example `GET /api/pcc-open?pcc=`,
   returning PCC, PO, part, operations; no role needed beyond the shop network). If the tracker is down, the book-out is kept and flagged "not checked".
2. The job tracker asks TiTaVEND for the tool cost of a PCC for the PCC overview, close-out and quote-vs-actual, and copies it into its permanent
   record when the PCC closes. Neither program writes into the other's data.

## 6. Testing

- `npm test` runs `tests/qrcode.test.js`. Node has no QR reader, so the tests check the structure a reader relies on (size = 4v + 17, finder and
  timing patterns, dark module, both format-information copies equal with a valid BCH check, error level and mask in the format bits) plus one golden
  matrix hash.
- **If you change the encoder** and the golden hash test fails: check the new output with a real reader before updating the hash. This is how it was
  verified when the code was written: 400 random texts over all 8 masks, versions 1 to 10 and all four levels decoded with OpenCV
  (`cv2.QRCodeDetectorAruco`). The pack was also checked end to end: a real `server.js` released two test PCCs (one with a PO, one without), the pack was
  rendered in Chrome and printed to PDF, and both codes were read back from the screen and from the printed page.
- Manual check: open `/pack?pcc=<a PCC with a PO>`, print, scan the corner with a phone camera. It should read `PCC:...;PO:...`.

## 7. Limits and next steps

- Version 10 maximum (plenty for PCC + PO). Numeric/alphanumeric modes are not used; byte mode is fine at this size.
- Only the routing cover has the code. The first-off, patrol and heat treatment sheets could get a small copy later if QC wants to scan them.
- The open-PCC lookup endpoint and the TiTaVEND cost read-back in §5 are not built yet.
