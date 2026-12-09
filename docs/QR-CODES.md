# QR codes: job card (pack cover) and employee badge

The job tracker **makes** both codes. TiTaVEND (the tool store, `titavend/`, a separate program) and the machine tablets **read** them.
`qrcode.js` (repo root) is the generator: offline, no library, ES5 (Chrome 68), SVG output. It is also `require`-able in Node (tests).

## 1. The payloads (a contract other programs rely on)

| Code | Text | Made by | Read by |
|---|---|---|---|
| Job card | `PCC:<pcc>;PO:<po>` | `pack.html` (Routing Cover, top left) via `QR.jobText` | TiTaVEND (stores PC and lookup PC) |
| Employee badge | `EMP:<employee number>` | `badges.html` ("Employee QR badges", print) via `QR.empText` | TiTaVEND lookup PC, machine tablets (`badgeWho` in `index.html`) |

Rules:

- `;`, tab and line breaks inside a value are replaced by a space, so the text always splits cleanly.
- The order desk placeholder `No PO` is written as an empty PO: `PCC:90124;PO:`. The pack's top bar then shows a warning (screen only).
- **Do not change these formats without versioning them.** Printed covers live on the floor for weeks, badges for years.
  If a field must be added, append it (`PCC:..;PO:..;X:..`, `EMP:..;X:..`). The readers ignore what they do not know.
- Readers are tolerant of keyboard-wedge scanners set to another keyboard layout (`:` and `;` can arrive as other characters):
  any 1 to 3 non-alphanumeric characters are accepted between a label and its value (`QR.parseJob`, `QR.parseEmp`, and the same rules
  in TiTaVEND's `parseJob`/`parseEmp`, Python and JavaScript).
- `EMP:` is **not a secret** (anyone can print one). So a printed badge only identifies a person for low-risk actions:
  on the tablets it never carries a sign-off role (`/api/badge?emp=` always answers `role: ''`), and in TiTaVEND a badge log-in may
  only book out and look up tools (prices, orders and sign-offs need the person's PIN).

## 2. Where each piece lives

| File | What |
|---|---|
| `qrcode.js` | `QR.svg(text,{ecl,border,size})`, `QR.matrix(text,ecl)`, `QR.jobText`, `QR.parseJob`, `QR.empText`, `QR.parseEmp`. Byte mode, versions 1 to 10, levels L/M/Q/H, automatic mask. Level **Q** is used (about 25% of the code can be dirty or torn). |
| `server.js` | `GET /qrcode.js` (all callers; **404 at once** if the file is missing, because the pack loads it parser-blocking). `GET /api/badge?emp=<number>`: looks the number up in the card registry (`badgeByEmp`): any active card of that employee = OK, all switched off = `inactive`, none = `unknown`. `?uid=` (cards) is unchanged. |
| `pack.html` | `poOf(j)`, `qrBlock(j)`; `cover()` draws the QR at `left:22 top:16`, 116 x 116 units on the cover's 898 x 1250 grid (about 26 mm printed, quiet zone included), PCC/PO caption at `top:131`. The company address starts at x = 140, so nothing overlaps. Top bar `#qrw`: "QR code missing" or "No PO in the QR code of PCC …". |
| `badges.html` | "Employee QR badges": every employee with an active card, plus people added by hand (for printing only, not saved). "Print ticked badges" prints credit-card size badges (85.6 x 54 mm, 34 mm QR) on A4; print CSS hides everything else. |
| `index.html` | `badgeWho(code)`: `empOf()` takes `EMP:` off and asks `/api/badge?emp=`; card IDs still go to `?uid=`. The badge keystroke catcher also accepts a short `EMP:7`. Used by sign-in, setup sign-off, leaving mid-setup and QC accept. |
| `scripts/check.js` | `qrcode.js` is in the Chrome 68 browser-file list. |
| `tests/qrcode.test.js` | Payload round-trips, matrix structure (size = 4v + 17, finder patterns, dark module, both format-information copies, level and mask), two golden matrices, `/qrcode.js`, and the `?emp=` badge rules (no role, switched-off card stops the badge). |

The `/api/signer` sign-off dialog (scheduler) still takes **cards only**.

## 3. Testing a change to the encoder

Node has no QR reader, so the tests check the structure a reader relies on plus two golden matrices. The golden hashes come from codes that a
real reader decoded. If you change the encoder and they fail, check the new output with a real reader before updating them. When this
encoder was added to the repo, 1,216 codes (300 random texts of 1 to 110 characters plus the real payloads, all four levels, versions 1 to 10,
all 8 masks) were rendered and decoded with OpenCV (`cv2.QRCodeDetector` / `QRCodeDetectorAruco`): every one read back exactly, none wrong.
The pack cover and the printed badge were also rendered in Chrome from a running server and read back from the screenshot
(`PCC:90124;PO:4500123456`, `EMP:1042`).

Manual check: open `/pack?pcc=<a PCC with a PO>`, print, scan the corner with a phone. It should read `PCC:…;PO:…`.
Badges: tick one person, print, scan: `EMP:<number>`.

## 4. Not built yet

- TiTaVEND checking a scanned PCC against the job tracker (an open-PCC lookup such as `GET /api/pcc-open?pcc=`), and the job tracker
  reading TiTaVEND's tool cost per PCC for close-out and quote-vs-actual. Neither program writes into the other's data.
- RFID cards logging in on the TiTaVEND lookup PC (it would ask `/api/badge?uid=` for the employee number).
