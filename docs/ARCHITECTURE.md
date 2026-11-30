# ARCHITECTURE.md

Short version for humans. Full per-file detail is in `../AGENTS.md`, route and function tables in `INDEX.md`.

## Shape

* One Node process (`server.js`), no framework, no npm runtime dependencies.
* Static HTML pages served from the same folder; each page is self-contained (CSS + markup + one script) plus shared scripts (`spec.js`, `calendar.js`, `balloon.js`, ...).
* Tablets are Android with **Chrome 68**: browser code is ES5-style (checked by `npm run check`).
* Data is append-only text files; `catalog.db` (SQLite) is a rebuildable index. See `DATABASE.md`.
* Python helpers in `step3d/` do 3D PDF and CAM planning; they run as child processes and live in a virtualenv *outside* the program folder.

## Why event sourcing

Tablets lose Wi-Fi, power cuts happen, and a shop must be able to explain every hour. Appending one small event per action, with idempotent ids, means: no lost updates, no merge conflicts, full audit trail, trivial backup (copy a file), trivial replay (fold the log).

## Performance model (i3-6100, 8 GB, ~35 tablets)

* Polling uses `GET /api/events?after=<seq>`; answers are tiny and cached (ETag, gzip).
* Derived views (`jobsCache`, flow, monitor) are rebuilt incrementally, not per request.
* Heavy work (vault sweep, 3D PDF, STEP planning, backup) runs one at a time, low priority.
* Only open work stays in the live log; closed jobs move to the archive.

## Security model

No user accounts. Devices register once (settings PIN); the cookie `did` maps to a station name, and the name prefix is the role. Sensitive desks also need the management PIN (`msess`). All checks are server-side. The app is meant for a trusted LAN, not the internet.

## Known structural debt

`server.js` (~10k lines) and `index.html` are single large files, split by banner comments. A staged split into modules (store, roles, routes, derive) is described in `ROADMAP.md`; do it only with the tests in `tests/` guarding behaviour.
