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
