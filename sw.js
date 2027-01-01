// Service Worker for hk-bus (v4.0) — offline-ready PWA shell on GitHub Pages.
// Strategy:
//  * App shell (HTML, CSS, ES modules, manifest, icon): network-first with cache fallback
//    so deploys go live immediately while offline boots work seamlessly.
//  * Leaflet CDN assets: cache-first once fetched.
//  * Live APIs (KMB/CTB/NLB/HKO/TD/OSRM): network-only (never stale live ETAs).

const CACHE_NAME = "hkbus-shell-v7.0.2";

const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./icon-180.png",
  "./src/styles.css",
  "./src/main.js",
  "./src/constants.js",
  "./src/utils.js",
  "./src/storage.js",
  "./src/services.js",
  "./src/store.js",
  "./src/fares.js",
  "./src/bbi.js",
  "./src/favourites.js",
  "./src/state.js",
  "./src/eta.js",
  "./src/weather.js",
  "./src/notices-parser.js",
  "./src/notices.js",
  "./src/routing.js",
  "./src/map.js",
  "./src/search.js",
  "./src/photo.js",
  "./src/photo-ai.js",
  "./src/planner.js",
  "./src/custom-planner.js",
  "./src/mtr.js",
  "./src/mtr-router.js",
  "./src/alight.js",
  "./src/updater.js",
  "./src/views/about.js",
  "./src/views/home.js",
  "./src/views/route.js",
  "./src/views/board.js",
  "./src/views/mtr.js",
  "./src/views/plan.js",
  "./src/views/custom-plan.js",
  "./src/views/remind.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS.map((u) => new Request(u, { cache: "no-cache" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("hkbus-") && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  // Never intercept Range requests (used by versionUpdatePrompt)
  if (req.headers.has("range")) return;

  const url = new URL(req.url);

  // Cache-first for immutable Leaflet CDN assets
  if (url.origin === "https://unpkg.com" && url.pathname.includes("leaflet@1.9.4")) {
    event.respondWith(
      caches.match(req).then((cached) =>
        cached || fetch(req).then((res) => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, clone));
          }
          return res;
        }),
      ),
    );
    return;
  }

  // Only cache same-origin app shell & static data files
  if (url.origin !== self.location.origin) return;

  const isLocal = self.location.hostname === "localhost" || self.location.hostname === "127.0.0.1";
  // Network-first (revalidating HTTP cache; no-store on localhost so local edits show up immediately)
  const fetchPromise = isLocal
    ? fetch(req.url, { cache: "no-store", credentials: "same-origin" })
    : url.pathname.endsWith(".json")
      ? fetch(req)
      : fetch(req.url, { cache: "no-cache", credentials: "same-origin" });
  event.respondWith(
    fetchPromise
      .then((res) => {
        if (res.ok && res.type === "basic") {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || (req.mode === "navigate" ? caches.match("./index.html") : undefined))),
  );
});
