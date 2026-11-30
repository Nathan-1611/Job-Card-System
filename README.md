# Job Card System

Shop-floor timing, job-card, QC and quoting system for a machining job shop. Zero runtime dependencies (Node built-ins only). Event-sourced: every action is an append-only event.

> **Keep this repository private.** It was derived from a live company system. No licence is included yet.

## Quick start

```
npm install          # dev tools only (prettier)
npm run setup        # creates machines-ref.json from the example (fake rates)
npm start            # http://localhost:3000  (settings PIN 1234)
```

Requires Node 22.13+ (for `node:sqlite`; the floor still runs without it, part history is off). Python 3.10-3.12 is only needed for the 3D PDF and CAM planner helpers (`INSTALL-HELPERS.bat` / `install-helpers.sh`).

## Developer commands

| Command | What |
|---|---|
| `npm run check` | syntax of every JS and inline script, Chrome 68 rules, no company data tracked |
| `npm test` | real-server tests of the database rules and roles |
| `npm run format` / `format:check` | prettier |
| `npm run docs` | regenerate `docs/INDEX.md` (routes + functions) |
| `npm run loadtest` | simulate 35 tablets |

## Read this first

* **`AGENTS.md`** - what every file does, how it ties together, roles, events, rules.
* **`docs/DATABASE.md`** - the data rules (append-only, seq/eid, archive, catalog, vault).
* `docs/ARCHITECTURE.md`, `docs/INDEX.md`, `docs/ROADMAP.md`, `docs/SHOP-MANUAL.txt` (operator manual).

## Rules in one breath

Append, never edit. Floor events only through `appendEvent()`. `catalog.db` is disposable. Browser code is Chrome 68 (no `?.`, `??`, `inset`). No company data in git. Run `npm run check && npm test` before committing.
