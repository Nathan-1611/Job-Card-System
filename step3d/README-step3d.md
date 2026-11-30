# step2pdf3d v0.5: branded batch inspection report as one 3D PDF (made for Adobe Acrobat Reader)

## What you get: a short, branded report (9 pages for a 12-part batch with 2 bad parts)
| Page | What it shows |
|---|---|
| 1 Cover | Your logo, part / rev / customer / PO / quantity, the verdict, then **Needs your attention**: only the failed dimensions, with serial number, measured value and limits (click a line to open that part's drawing). The 3D CAD model sits on the cover: drag to turn. Clickable contents, sign-off lines. |
| 2 3D inspection viewer | ONE page. Turn the part with the arrows, the picture edges or the view buttons (66 angles). The dimensions are drawn at their true place for every angle, so they move with the part. Pick **All parts** or a **serial number** on the right: the labels and the results list switch to that part, and stay switched while you turn. |
| Results table | Every dimension against every serial number, min / max / OK count. |
| Drawing | Customer drawing, ballooned with the batch range. |
| Drawing per bad part | Only for non-conforming serial numbers (`--all-serial-pages` for every part). |
| Appendix | CMM reports; the original CMM files are attached inside the PDF. |

The viewer uses PDF layers: made for **Adobe Acrobat Reader** (also Foxit, PDF-XChange). Readers that ignore layer buttons (browsers, phones) show the Iso view with the batch ranges; everything else in the report reads anywhere.

## Branding
Edit `brand.json` next to the tool: company name, tagline, `logo` (PNG, wide format, e.g. 600 x 150 px), `primary` and `accent` colours, address, phone, email, inspector and approver names, and the certificate statement. Use another file with `--brand file.json`.

## Install (once, Windows, Python 3.10 to 3.12)
```
pip install cadquery-ocp pymeshlab reportlab pypdf pdfplumber numpy pillow
```
Put `step2pdf3d.py`, `viewer_template.html` and `step2pdf3d.bat` in one folder.

## Use
```
python step2pdf3d.py 086002.step --drawing 086002-10.pdf --part-no 086002 --rev 10 ^
    --customer "ACME" --po 45821 --serials serials.txt ^
    --qc tablet_results.json --cmm cmm\*.csv cmm\*.pdf
```
* `--serials`: the client's serial numbers, assigned at the first operation (a text file, one per line, or `A101,A102,...`).
* `--qc`: results files from the QC tablet, in the form `{"serials":[...], "results":{"5":{"A101":[6.61,6.62,6.60,6.63]}}}`. A single-part file saved from the viewer also works.
* `--cmm`: CMM exports. For a CSV or TXT, the tool finds the balloon or feature column and the actual or measured column, plus a serial column if there is one. Otherwise the serial number is taken from the file name (`CMM_A101.csv`). PDF reports go into the appendix, matched to a serial number by file name.
* Output: `086002_inspection_3D.pdf` (also `--report-no IR-1234` to set the report number).

## What it measures on the model
* Overall size and volume.
* Holes: diameter, depth, THRU / blind, hole centre from the model's minimum corner.
* Patterns of identical holes, grouped (4x).
* Counterbores and stepped bores.
* Tap-drill hints (Ø5.0 = M6?).
* Bosses, fillets / radii, chamfers / countersinks (included angle), step faces along X / Y / Z.

Each drawing dimension is matched to a model feature. A dimension that only the drawing has (a thread, a note, a distance between features) becomes an orange "drawing only" row.

## Tolerances used for OK / NG
The drawing callout: ±, +a/-b, or ISO fits H / h / JS / js / G / g / F / f for grades 5 to 11. If the drawing gives none, ISO 2768 general tolerance applies (angles ±0.5°).

## Known limits (v0.2)
* The model's own measurements are nominal. Tolerances come only from the drawing.
* Views are lined up from each view's outline, so section views, detail views and rotated views need confirming in the viewer.
* Rotated drawing text (vertical dimensions) is read only if the PDF stores it as normal words. Check the count the tool prints.
* The viewer turns in steps (22.5° around the part, elevations -30°, 0°, 30°, 60°, plus top and bottom). The CAD model on the cover spins freely, but without dimensions.
* When a view has too many dimensions to place without overlapping, the ones that do not fit are left out of that angle. Turn the part, or see the table.
* The QC tablet page (dimension-first entry across the batch) and the companion upload page are the next step. Until then the results come from files.
* Alignment changes made in the viewer are not yet sent back to the job tracker. They are kept in the browser and in the saved results file.
