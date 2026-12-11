# Ballooning: quick page, editor and rule changes

Branch `feature/balloon-quick-editor` (from `main` of 30 Nov). Written for the developer who takes this over. Everything here was tested in a browser on a stand-in drawing; **please re-test on real customer drawings** before merging.

## 1. Quick balloon page (`balloon-quick.html`, route `/balloon-quick`)
- Any station, no login. Drop one or many drawing PDFs, get `<name>_FO.pdf` and `<name>_balloons.csv` (Balloon, Page, Kind, Text on the drawing).
- Runs the same engine (`Balloon.run`) in the browser with the shared learned rules (`GET /api/balloonrules`, read only).
- Saves **nothing** on the server: no PCC, quote, part library, upload folder or events.
- Scanned (picture) drawings have no vector text: the page says "no dimensions found".
- "Edit balloons" on each result opens `balloon-edit.html?quick=<id>` in a new window. The editor reads the drawing from the opener (`window.opener.balQuickGet(id)`), and Save hands the edited PDF and a text list back (`window.opener.balQuickSave(id, bytes, rows)`) and downloads it. No `/api/upload`, no rule learning, no critical-dimension tools (those need a PCC).
- `server.js`: `/balloon-quick` is served like `/upload`; `/balloon-edit` skips the Management/Supervisor check only when `?quick=` is present (the page then works on the drawing held in the opener and writes nothing).

## 2. Engine (`balloon.js`)
- **Balloon size**: `R = med * 0.75` (v0.99 of 23 Nov). A later build had 1.125 and the editor scaled older balloons by 1.5; both were removed. Balloons keep the size they were written at.
- **Notes blocks**: a `NOTES:` heading, the bare numbers `1.` `2.` stacked under it, their wrapped text, and any frame on the last row (e.g. a profile-tolerance frame) become a no-balloon zone (pushed into `tabs`). A list of bare numbers with no heading is treated the same way.
- **Numbered note lines** (`1. TEXT`) are never characteristics (`use = 'x'`). Free written instructions (`note2`) still get one balloon.
- **Title block**: found from the real text as before, then extended left along its ruled left border (a long vertical line just left of the words) and on to the sheet corner, so the revision table, logo and address lines are inside it.

## 3. Balloon editor (`balloon-edit.html`)
- Drag the empty page to pan; Ctrl + wheel zooms; clicking a balloon in the list scrolls to it.
- Delete: an X on every row of the list and on the selected balloon; after a delete an Undo button appears in the message at the bottom; toolbar Undo / Redo are labelled; no confirmation prompt.
- The yellow warning can be dismissed; a `?` button lists the shortcuts; balloons have a larger invisible grab area; a one-page drawing hides the thumbnail strip.
- The blue square for the leader tail is unchanged (an always-visible red dot was tried and rejected).

## Stand-in test drawing
Real drawings cannot be committed. The behaviour was checked with a generated one-page PDF (pdf-lib): six dimensions, a NOTES block with four numbered lines and a tolerance frame, a ruled revision table and a title block that starts left of the sheet's middle line. Old engine: balloons on the part number, phone line, tolerance frame and a note. New engine: only the six dimensions.

## Known gaps
- Notes or title blocks drawn as curves (no text layer) are only caught by the existing density rules; the new NOTES-block rule needs real text.
- Critical dimensions cannot be marked in quick mode.

## Revision numbering (new revision keeps the old numbers)

Both the Quick balloon page and the "Balloon a whole folder" card on the Upload page have two drop zones: **1. OLD revision** (the ballooned `_FO.pdf` of the previous revision) and **2. NEW drawings**.

How it works (`balloon.js`):

- `Balloon.run(bytes, L, PDFLib, progress, { prev: <old _FO.pdf bytes> })`. Without `prev` nothing changes (numbered from 1).
- `B.carryRead` reads the old balloons (`B.readAnnots`), then finds which dimension each one points at: the nearest dimension text on the old drawing (`B.read` + `B.group`). Result: `{no, page, text}` per old balloon.
- `carryNumbers` gives the same number to the same text on the new drawing. Same text several times (for example `R2`): the nearest one on the same page wins. Nothing is matched by page alone.
- New details (text not on the old drawing, including a changed value such as 3.3 to 3.4) are numbered **highest old number + 1, +2...** in reading order, on any page.
- Old numbers whose dimension is gone are **not reused**. They are returned in `out.carry.lost` and shown on the result card and in the CSV (`NOT ON NEW REVISION`).
- `out.carry = { kept, added: [numbers], lost: [{no, pg, s}], oldCount, firstNew }`; each `out.items[page][i].isnew` says if a balloon is new.
- **Hand-stamped balloons are read too.** An old drawing whose balloons are Acrobat/Foxit number stamps (`Stamp` annotations, for example subject `Num2Stamp`, with the number as text inside the stamp's appearance, no leader) works the same: `B.readStamps` reads the number, the stamp's centre is the balloon position, and the nearest dimension on the old drawing is the one it belongs to. Own balloons and stamps can be mixed.
- The old drawing is read by running the same engine on it (`B.run(..., { dry: true })`), so the same dimension has the same text and the same filtering on both drawings. Items with no readable text (frames, symbols) are matched by position (same page, within 3% of the page width).
- In every run (revision or not) a dimension fragment with no digit (a lone diameter sign, `X`, `TYP`, `M`, `R`) no longer gets a balloon. In a revision run the balloons take the size of the old ones (median of the old balloon/stamp radius, kept between 0.5x and 3x the text height); without an old drawing the size stays 0.75 x median text height.
- A fit dimension (Ø184 H7 with 184.046 / 184.000, or Ø205.72 h6 with its limits) is one dimension and gets one balloon: the plain value, the fit code and the limits are joined.
- A GD&T frame written sideways (cells stacked: symbol, tolerance, datum) is read as ONE frame whatever its length, so it no longer swallows the neighbouring limits or leaves a datum cell with its own balloon. All of these rules work from the drawing's own text height and line geometry, never from a fixed font size.
- Double balloons are cleaned up before numbering: a text-less second copy of a dimension (outline grouped twice, an arrowhead, a lone diameter sign) is merged into or dropped in favour of the dimension that has text; a box lying wholly inside a bigger dimension (the 45 in 0.3 X 45) is part of it; a fit code on its own (h6) or a hole callout with H7 joins its limits (5.012 / 5.000) into one balloon.
- The same detail with a changed value (3.3 became 3.4) keeps its old number: same page, same spot (within 4% of the page), same kind of text (digits swapped for digits, letters and signs equal). The result card and the CSV list it as changed ("was 3.3").
- An old PDF with no balloons or stamps is refused with a clear message (it does not silently number from 1).
- Pairing several old and new files: `B.pairOld(newName, olds, onlyOne)` and `B.baseName`. One old file with one new drawing is always a pair; otherwise the names must match once `_FO`, `rev X` / `issue X`, a trailing letter and punctuation are ignored. No match: the drawing is numbered from 1 and the card says so.

Editor: a drawing with carried numbers (or any gap in its numbers) opens with **Keep numbers** ticked. Deleting or adding a balloon then never changes another balloon's number (a new one takes the next free number; Renumber accepts any free number). Untick it for the old behaviour (delete renumbers the rest).

Not covered: the automatic ballooning at release (`bpump` in `upload.html`) and `quote.html` still number from 1; the old revision has to be dropped by hand. Critical stars are stored per PCC (`/api/crit`) and are not carried over by this feature.

Tested on a real pair (058453-31 MK2 COMPENSATOR, old = 86 hand stamps, new = the clean drawing of the same revision): 80 of 86 stamps matched; the 6 left over are stamps where the engine sees fewer items than the person stamped (two stamps on one merged dimension/frame, two with nothing readable nearby) and are listed as not on this revision. The engine also finds 50 details the person never stamped; they are numbered 87 to 136 and can be deleted in the editor (Keep numbers).

Tested with two stand-in drawings (rev A and rev B with one value changed, one removed, two added): 4 numbers kept, new ones numbered 7 to 9, 2 and 4 reported as gone; the same through the Upload page; the editor's delete leaves the other numbers alone.
