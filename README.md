# 香港巴士路線及到站時間 (`hk-bus` v4.0)

Zero-build, offline-ready Progressive Web App (PWA) for Hong Kong franchised bus routes, live ETAs, journey planning, photo stop lookup, and visual alight reminders — designed to run directly on **GitHub Pages** (`https://cl0828.github.io/hk-bus/`).

## Structure

- `index.html` — Lean semantic shell (~45 lines)
- `manifest.json`, `icon-180.png`, `sw.js` — PWA manifest, icon, and offline Service Worker
- `data.json` — Bus routes, stops, grouped interchanges, sectional fares, headway bands, and places (~630 KB gzipped; updated daily by GitHub Actions)
- `notices.json` — Pre-fetched Transport Department bus traffic notices (updated every 4 hours by GitHub Actions)
- `src/` — Zero-build ES modules:
  - `main.js`, `state.js`, `styles.css` — App shell, router, theme, offline recovery, version check
  - `store.js`, `storage.js`, `utils.js`, `constants.js` — IndexedDB cache, $O(N)$ route indexing, precomputed search fields, fast UTC+8 HKT helpers
  - `services.js`, `fares.js`, `favourites.js`, `eta.js`, `weather.js` — Schedules, Octopus fare calculator, in-memory cached favourites, live KMB/CTB/NLB ETAs, HKO weather
  - `notices-parser.js`, `notices.js` — Shared TD notice parser & route-indexed matcher
  - `search.js`, `photo.js`, `planner.js`, `routing.js`, `map.js`, `alight.js` — Search, on-device OCR, multi-transfer journey planner, OSRM routing, Leaflet maps with deterministic cleanup, WakeLock-managed alight reminder
  - `data-builder.js`, `updater.js` — Shared official feed merger (KMB / LWB / NLB / CTB including new Citybus route discovery)
  - `views/` — Focused UI views (`home.js`, `route.js`, `board.js`, `plan.js`, `remind.js`, `about.js`)
- `scripts/` — GitHub Actions builders (`build-data.mjs`, `build-notices.mjs`)
- `tests/` — Automated Node test suite (`node --test`)

## Deployment (GitHub Pages)

No build step is needed — push all files to your GitHub Pages branch (`main` / `gh-pages`), then trigger **Update bus data** and **Update TD traffic notices** once in the **Actions** tab (they also run automatically on schedule).

## Local Development & Tests

```bash
# Run automated tests (Node 20+)
node --test

# Preview locally (any static HTTP server works)
python3 -m http.server 8080
# Then open http://localhost:8080
```
