# 香港巴士、港鐵及電車路線到站時間 (`hk-bus` v7.0.2)

Zero-build, offline-ready Progressive Web App (PWA) for Hong Kong bus, MTR heavy rail & tram routes, live ETAs, multi-modal journey & custom transfer planning, BBI & MTR Bus free-transfer discounts, photo stop lookup, and visual alight reminders — hosted directly on **GitHub Pages** (`https://cl0828.github.io/hk-bus/`).

Covers **KMB**, **LWB**, **Citybus (CTB)**, **New Lantao Bus (NLB)**, **MTR Bus**, **MTR Heavy Rail (10 lines · 98 stations incl. Racecourse)**, and **Hong Kong Tramways (電車)**.

## Structure

- `index.html`, `manifest.json`, `icon-180.png`, `sw.js` — Lean PWA shell & Service Worker
- `data.json` — Bus & Tram routes, stops, fares, schedules & places (updated daily by GitHub Actions)
- `mtr.json` — Lazy-loaded MTR 10-line network, 98 stations, 98×98 official Octopus + AEL fares, interchanges & promos (updated daily by GitHub Actions)
- `notices.json` — Transport Department bus & rail traffic notices (updated hourly by GitHub Actions)
- `bbi.json` — Octopus Bus-to-Bus Interchange discount rules (updated weekly by GitHub Actions)
- `src/` — Zero-build ES modules (`views/`, `mtr.js`, `mtr-router.js`, `planner.js`, `custom-planner.js`, `bbi.js`, `eta.js`, `weather.js`, `photo.js`, `photo-ai.js`, `map.js`, `alight.js`, `data-builder.js`)
- `scripts/` — GitHub Actions data builders (`build-data.mjs`, `build-mtr.mjs`, `mtr-meta.json`, `build-notices.mjs`, `build-bbi.mjs`)

## Local Preview

No build step is needed — serve the repository root with any static HTTP server:

```bash
python3 -m http.server 8765
# Open http://localhost:8765
```
