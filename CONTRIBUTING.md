# Contributing

1. Read `AGENTS.md` and `docs/DATABASE.md`.
2. Branch from `main`; keep changes small.
3. Before pushing: `npm run format && npm run check && npm test`. If you added a route: `npm run docs`.
4. Never commit data (`*.jsonl`, `devices.json`, `catalog.db`, `uploads/`, `vault/`, `backups/`, `machines-ref.json`) or customer drawings. Use made-up data in tests.
5. Storage changes need a test in `tests/db-rules.test.js`. Old data must keep loading.
6. Browser code must run on Chrome 68 (ES5 style).
7. User-visible change: update `docs/SHOP-MANUAL.txt` and bump `VER` in `index.html`.
