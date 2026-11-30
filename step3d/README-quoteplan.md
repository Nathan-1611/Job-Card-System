# quoteplan v0.2: machining plan and times from the STEP model, for quoting

The CAM Assist idea, but for quoting. It reads the customer model, works out roughly how the shop would make it, and turns that into set-up and cycle times per machine. It never writes toolpaths.

## How it runs (headless, nothing to answer)
On the quote page, drop the customer STEP together with the drawing PDF on step 1 (several parts at once is fine: each STEP is matched to its drawing by file name or part number). The server plans it in the background using the material read from the drawing and the order quantity, and fills in:
* the routing: saw, programming (one-off cost over the batch), one line per setup, inspection (timed from the drawing as before) and deburr
* the stock as a piece cost (only if you have not picked a stock item yourself)

The drawing step shows one line: "3D model: Milling 5-axis, 2 setups, 8.1 min per part, set-up 1.6 h, routing filled". When the material or the quantity changes, it re-plans from the saved measurements in a second or two. A routing you have changed by hand is never overwritten. The detail (setups, tools, minutes per machine) is only behind the small "planned process" link.

**Machines are grouped by capability** (`capabilities` in camdata.json: Milling 3-axis = Robodrill 3A + Takumi + Leadwell, 4-axis, 5-axis = Robodrill 5A + Kitamura, Turning, Turn-mill = Puma + Goodway). Their times are averaged, so the price does not depend on which machine the job lands on. The cheapest capability for the quantity is used, and the routing line goes on its lowest-rate machine (change the machine on the routing if you want; the times stay).

### Set-up on the server PC (once)
1. Python 3.10 to 3.12 with `pip install cadquery-ocp numpy` (same as step2pdf3d). Put `quoteplan.py` and `camdata.json` next to `step2pdf3d.py`.
2. Copy `quotemodel.js` and `camplan.js` into the jobtracker folder.
3. In `server.js`: near the top `var QM = require('./quotemodel')({ dir: path.join(UPD, 'quote-models') });`, as the first line of the request handler `if (QM(req, res, url)) return;`, and next to the other script lines `if (url === '/camplan.js') return send(res, 200, fs.readFileSync(path.join(DIR, 'camplan.js')), 'application/javascript; charset=utf-8');`
4. In `quote.html`, just before `</body>`: `<script src="/camplan.js"></script>`
5. Set `QUOTEPLAN` to the full path of quoteplan.py if it is not in `..\step3d\` or `.\step3d\`, and `PYTHON` if `python` is not the right command. The server window prints "Model planning : ..." at start: OFF means it did not find the tool, and the quote page then just works without it.

### By hand (to check a part)
`python quoteplan.py 086002.step --material 17-4 --qty 25` (or drag the STEP onto quoteplan.bat) writes `_plan.json`, `_plan.html` and `_features.json` next to the model. `python quoteplan.py 086002_features.json --material 316 --qty 50` re-plans without reading the STEP again.

## What it works out
1. **Turned or milled.** If the biggest diameter fills the part across, the part is turned. Otherwise it is milled, and the side with the most floors, holes and big flat faces is "up".
2. **Stock.** For a milled part: plate or block, with 2 mm on each side and the thickness rounded up to a standard plate. For a turned part: the next standard bar, plus facing and part-off. Each gives the mass and the cost (R/kg in camdata.json).
3. **Directions that need machining.** Top and bottom, plus any side or angled direction that has holes or floors.
4. **Setups per machine group.** On 3-axis, one setup per direction. On 4-axis, the top plus the sides round the rotary axis, then the bottom. On 5-axis (3+2), the top plus all sides, then the bottom. Angled features on 3- or 4-axis need an angle plate, which adds a setup and a flag.
5. **Operations and tools**, each timed from the material data and the machine's rpm, kW and feed limits:
   * Face.
   * Adaptive rough of the removed volume, with chip thinning and a power cap.
   * Rest-rough the corners when the inside radius limits the tool.
   * Finish floors and walls. The wall tool is limited by the smallest vertical inside radius, and reach longer than 4×D is flagged.
   * 3D finish of freeform faces with a ball nose, by scallop.
   * Holes: spot, drill with pecking by depth/diameter, or interpolate when no standard drill fits. Counterbores. Tap, or thread mill (always in stainless, Ti, nickel and tool steel, or from M14 up).
   * Chamfer edges.
6. **Overheads** for each setup: tool changes, load and unload, probing and indexing. **Set-up time** is the base for the workholding, plus a little per tool, plus proving the first part. **Programming hours** come from the setups, hole groups and freeform area.
7. **Capability choice.** Each machine is planned, machines of one capability are averaged, and each capability is costed at the quantity (set-up spread over the batch, plus run time, plus stock) at the camdata.json rates, and the cheapest is listed first. The quote page then reprices with the live rates, inspection from the drawing and the margin.

Lathes: Puma 1500SY and Goodway (turn-mill: cross holes and flats with live tools, in one setup), and Tornado (plus a back-face op; cross features go to a separate M05 op).

## Tuning (important)
Every number is in `camdata.json`: cutting data per material, machine limits (rpm, kW, feed, tool change, travel, rate), tool sizes and shop overheads. The spindle, power and travel figures are typical for each model. **Check them against your own machines first** (for example, Robodrill 10 000 or 24 000 rpm). The R/kg figures are placeholders until the stock is linked to the inventory.

Then calibrate. Once a few planned jobs have run, set `calibration` for each machine group to actual run minutes / planned run minutes from the timer data. That turns "physics guess" into "how fast our shop really is".

## Known limits (v0.1)
* It does not know which holes are tapped or reamed. Holes at tap-drill size are treated as tapped (this is flagged), and H7 and other fits come from the drawing step (tolerance factors).
* Pocket widths are not measured. The roughing tool is sized from the part size and the machine's maximum tool.
* Roughing volume is shared out between setups by floor and wall area. That is fine for the total time, but only rough per setup.
* Thin walls, deep narrow slots and workholding problems are not detected yet.
* No mill-turn on the Puma for heavy milling, and no wire or EDM routing yet. Sharp inside corners are flagged instead.
* Tested on synthetic parts only: run it on a few real STEP files you have already quoted and timed, and compare.
