# 香港巴士及電車路線到站時間 (`hk-bus` v6.0)

Zero-build, offline-ready Progressive Web App (PWA) for Hong Kong bus & tram routes, live ETAs, journey & custom transfer planning, BBI transfer discounts, photo stop lookup, and visual alight reminders — hosted directly on **GitHub Pages** (`https://cl0828.github.io/hk-bus/`).

Covers **KMB**, **LWB**, **Citybus (CTB)**, **New Lantao Bus (NLB)**, **MTR Bus**, and **Hong Kong Tramways (電車)**.

## Structure

- `index.html`, `manifest.json`, `icon-180.png`, `sw.js` — Lean PWA shell & Service Worker
- `data.json` — Routes, stops, fares, schedules & places (updated daily by GitHub Actions)
- `notices.json` — Transport Department bus traffic notices (updated hourly by GitHub Actions)
- `bbi.json` — Octopus Bus-to-Bus Interchange discount rules (updated weekly by GitHub Actions)
- `src/` — Zero-build ES modules (`views/`, `planner.js`, `custom-planner.js`, `bbi.js`, `eta.js`, `weather.js`, `photo.js`, `photo-ai.js`, `map.js`, `alight.js`, `data-builder.js`)
- `scripts/` — GitHub Actions data builders (`build-data.mjs`, `build-notices.mjs`, `build-bbi.mjs`)

## Local Preview

No build step is needed — serve the repository root with any static HTTP server:

```bash
python3 -m http.server 8765
# Open http://localhost:8765
```
