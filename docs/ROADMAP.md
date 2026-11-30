# ROADMAP

## Not built yet
* Setup notes shown at set-up time on the tablet
* Inventory / stock
* Xero integration
* Financial summaries
* Packing list and invoice
* Certificate wording
* Supervisor sign-off
* Patrol / first-off inspection templates
* Estitrack operation descriptions (AO_NOTE) import: importer + `cleanJob`/`legJob` `desc` field + Companion display

## Needs real-world validation
* CAM planner on real STEP files
* Windows helper installer
* Estitrack history import on live data

## Engineering
* Split `server.js` into modules (store / roles / derive / routes) behind the existing tests; keep file paths and data formats unchanged.
* Split `index.html` per role.
* Move data out of the program folder (needs a documented migration; today the program folder is the data folder).
* Add route-level tests for QC and close-off permissions.
* Choose a licence once ownership of the code is settled in writing (none is included on purpose).
