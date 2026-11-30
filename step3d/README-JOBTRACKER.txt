STEP3D inside the job tracker
=============================
The tracker builds the customer's inspection 3D PDF from the sizes QC types on the tablets.

step2pdf3d.py and batchreport.py are already in this folder (v0.5). viewer_template.html is only needed for the optional
--html viewer and is not used by the tracker.
jt_report.py (already here) is the tracker's adapter. brand.json is not needed here: the server writes the
company look (logo, colours, address, phone, e-mail) from the tracker every time a report is built. To change
the wording or the colours, create  brand-override.json  next to server.js with only the keys you want to change
(company, tagline, primary, accent, address, phone, email, web, inspector, approver, statement).

Needs on the server PC: Python 3.10 - 3.12 with  cadquery-ocp  pymeshlab  reportlab  pypdf  pdfplumber  numpy  pillow
(set JOB_PYTHON to the python.exe path if "python" is not on the PATH; JOB_STEP3D_DIR moves this folder).

What it needs per PCC: the customer STEP model in the part library (Order desk, same part + revision), the customer
drawing PDF, serial numbers set, and sizes recorded on the QC size-entry page. Open the entry page from the QC screen
("Enter sizes: one dimension at a time"), then "Inspection PDF" > "Build the 3D PDF". The PDF is kept in
uploads/reports/<PCC>/ and shows "build again" when sizes changed after it was built.

The tablet balloon numbers and step3d's own row numbers differ. jt_report.py matches each tablet balloon to the step3d
row on the same spot of the same drawing page (same text), and the tablet's tolerance limits replace step3d's, so the
PDF verdict is always the same OK / NOK QC saw. Balloons it cannot match are added as extra rows (nothing is lost) and
listed in the build log.

RUNS BY ITSELF (no one has to press anything)
---------------------------------------------
* When QC accepts a PCC's final inspection, the PDF is queued and built, one at a time. A 5-minute sweep also catches
  anything missed, and restarts of the server lose nothing (state is in uploads/reports/<PCC>/status.json).
* A size changed after the PDF was built: it is rebuilt automatically.
* Before a PDF is published it must pass: tool exit OK, file size sane, every measured value placed in the report, the
  PDF opens with the page count it claims, and its verdict agrees with the tablets (any failed value = NON-CONFORMING).
  A PDF that fails any check is thrown away and the previous good one is kept.
* Failures retry by themselves after 2, 10, 30, 120, 360 minutes. "Waiting for a file" (no STEP model, no drawing, no
  serials) is re-checked every 30 minutes, so adding the model later is enough.
* Self-check at server start and every 6 hours (python found, packages importable). The console says
  "3D PDF tool: ready" or exactly what is missing.
* http://SERVER-IP:PORT/api/report3d?problems=1 lists every PCC that failed, is waiting, or has warnings
  (balloons placed by position, drawing dimensions without a balloon, no rotatable 3D model).
* JOB_3DPDF_DIR=<folder>: every finished PDF is also copied there as <part>_<PCC>_inspection_3D.pdf (for e-mailing, the
  packing list, Xero ...). JOB_3DPDF_TIMEOUT_MIN (default 30) stops a build that hangs.
* Rows nobody measured (model-only features, drawing dimensions with no inspection balloon) never decide the verdict;
  only the inspection balloons do. They are counted in the warnings.

QUOTE PLANNING (quoteplan.py)
-----------------------------
quoteplan.py + camdata.json plan a customer STEP for the quote page. Same Python packages as above (cadquery-ocp, numpy).
It is started by the server (quotemodel.js) when a STEP is dropped on the quote page. Details: README-quoteplan.md.
