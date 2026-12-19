import { registerCleanup } from "./state.js";
import { esc, haversineM } from "./utils.js";

// Geolocation state — kept in module memory only, never transmitted.
let userLoc = null; // { lat, lng, heading, accuracy }
let locStatus = "idle"; // idle | locating | ok | denied | unavailable
let locWatchId = null;
const locListeners = new Set();

export const getUserLoc = () => userLoc;
export const setUserLoc = (loc) => { userLoc = loc; };
export const getLocStatus = () => locStatus;

export function addLocListener(fn) {
  locListeners.add(fn);
  return () => locListeners.delete(fn);
}

export function removeLocListener(fn) {
  locListeners.delete(fn);
}

function notifyLocListeners() {
  for (const fn of [...locListeners]) {
    try { fn(userLoc); } catch { /* ignore */ }
  }
}

export function startLocWatch() {
  if (typeof navigator === "undefined" || !navigator.geolocation) {
    locStatus = "unavailable";
    return;
  }
  if (locWatchId != null && (locStatus === "locating" || locStatus === "ok")) return;
  if (locWatchId != null) {
    try { navigator.geolocation.clearWatch(locWatchId); } catch { /* ignore */ }
    locWatchId = null;
  }
  if (!userLoc) locStatus = "locating";
  locWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      userLoc = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        heading: pos.coords.heading,
        accuracy: pos.coords.accuracy,
      };
      locStatus = "ok";
      notifyLocListeners();
    },
    (err) => {
      const denied = Boolean(err && (err.code === 1 || err.code === err.PERMISSION_DENIED));
      if (denied) {
        locStatus = "denied";
        userLoc = null;
        notifyLocListeners();
      } else if (!userLoc) {
        locStatus = "unavailable";
        notifyLocListeners();
      }
      // Transient POSITION_UNAVAILABLE / TIMEOUT while a recent GPS fix exists (e.g. under a flyover/tunnel):
      // keep last known position rather than wiping the Alight Reminder stop list and resetting scroll.
    },
    { enableHighAccuracy: true, maximumAge: 15000 },
  );
}

const COMPASS = ["北", "東北", "東", "東南", "南", "西南", "西", "西北"];

export function bearingLabel(fromLat, fromLng, toLat, toLng) {
  const dLng = ((toLng - fromLng) * Math.PI) / 180;
  const fLat = (fromLat * Math.PI) / 180;
  const tLat = (toLat * Math.PI) / 180;
  const y = Math.sin(dLng) * Math.cos(tLat);
  const x = Math.cos(fLat) * Math.sin(tLat) - Math.sin(fLat) * Math.cos(tLat) * Math.cos(dLng);
  const deg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8];
}

export function locGuidanceHtml(target) {
  if (!userLoc || !target) return "";
  const dist = Math.round(haversineM(userLoc.lat, userLoc.lng, target.lat, target.lng));
  const headingTxt = userLoc.heading != null && Number.isFinite(userLoc.heading)
    ? ` · 你而家面向${COMPASS[Math.round(userLoc.heading / 45) % 8]}`
    : "";
  return `<p class="dim small">你嘅位置距離「${esc(target.nameTc)}」約 ${dist} 米 · 向${bearingLabel(userLoc.lat, userLoc.lng, target.lat, target.lng)}行${headingTxt}。位置只喺你部手機用，唔傳送、唔儲存。</p>`;
}

export const LEAFLET_CSS_URL = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
export const LEAFLET_CSS_SRI = "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=";
export const LEAFLET_JS_URL = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
export const LEAFLET_JS_SRI = "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=";

let leafletPromise = null;

// Lazy-loads Leaflet CSS + JS on demand (with SHA-256 SRI) so Home/Search first paint
// never blocks on third-party unpkg.com CDN requests.
export function ensureLeaflet() {
  if (typeof window !== "undefined" && typeof window.L !== "undefined") return Promise.resolve(window.L);
  if (typeof document === "undefined" || typeof window === "undefined" || !document.head) return Promise.resolve(null);
  if (leafletPromise) return leafletPromise;
  leafletPromise = new Promise((resolve) => {
    if (!document.querySelector?.(`link[href="${LEAFLET_CSS_URL}"]`)) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = LEAFLET_CSS_URL;
      link.integrity = LEAFLET_CSS_SRI;
      link.crossOrigin = "";
      document.head.appendChild(link);
    }
    const existing = document.querySelector?.(`script[src="${LEAFLET_JS_URL}"]`);
    if (existing) {
      existing.addEventListener("load", () => resolve(window.L || null), { once: true });
      existing.addEventListener("error", () => { leafletPromise = null; resolve(null); }, { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = LEAFLET_JS_URL;
    script.integrity = LEAFLET_JS_SRI;
    script.crossOrigin = "";
    script.async = true;
    script.onload = () => resolve(window.L || null);
    script.onerror = () => { leafletPromise = null; resolve(null); };
    document.head.appendChild(script);
  });
  return leafletPromise;
}

function drawMapSync(el, L, pts, lines, opts) {
  const map = L.map(el, { scrollWheelZoom: false });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "© OpenStreetMap contributors",
    maxZoom: 19,
  }).addTo(map);

  for (const line of lines || []) {
    if (!line.path || line.path.length < 2) continue;
    L.polyline(line.path, {
      color: line.color || "#ffb000",
      weight: line.weight || 4,
      dashArray: line.dashed ? "7 7" : null,
      opacity: 0.95,
    }).addTo(map);
  }

  // Combine close pins (<= 60 m) into one labelled pin
  const clusters = [];
  for (const p of pts) {
    const c = clusters.find((x) => haversineM(x.lat, x.lng, p.lat, p.lng) <= 60 && x.kind === p.kind);
    if (c) {
      c.labels.push(p.label);
      c.titles.push(p.title);
      c.members.push(p);
    } else {
      clusters.push({ lat: p.lat, lng: p.lng, labels: [p.label], titles: [p.title], members: [p], kind: p.kind });
    }
  }
  for (const c of clusters) {
    const first = c.members[0];
    const uniq = [...new Set(c.labels.filter(Boolean))];
    const label = uniq.every((x) => x === "🚌" || x === "📍") ? uniq[0] : uniq.join("·");
    const cls = first.big
      ? "pin big"
      : first.kind === "suspended"
        ? "pin suspended"
        : first.kind === "relocated"
          ? "pin relocated"
          : label.length > 2
            ? "pin combined"
            : "pin";
    const size = first.big ? 40 : 26;
    const marker = L.marker([c.lat, c.lng], {
      icon: L.divIcon({
        className: "",
        html: `<div class="${cls}">${esc(label || "🚌")}</div>`,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      }),
    }).addTo(map);
    marker.bindPopup(esc(c.titles.join(" / ")));
    if (first.onTap) marker.on("click", () => first.onTap(first));
  }

  let locMarker = null;
  let disposed = false;
  const drawLoc = () => {
    if (disposed || !userLoc || opts.noLoc) return;
    const near = pts.some((p) => haversineM(userLoc.lat, userLoc.lng, p.lat, p.lng) <= 5000);
    if (!near && !opts.alwaysLoc) return;
    if (locMarker) {
      locMarker.setLatLng([userLoc.lat, userLoc.lng]);
    } else {
      locMarker = L.marker([userLoc.lat, userLoc.lng], {
        icon: L.divIcon({
          className: "",
          html: `<div class="locdot" title="你嘅位置"></div>`,
          iconSize: [16, 16],
          iconAnchor: [8, 8],
        }),
      }).addTo(map).bindPopup("你嘅位置");
    }
  };
  startLocWatch();
  drawLoc();
  const removeLoc = addLocListener(drawLoc);

  const fitPts = pts.map((p) => [p.lat, p.lng]);
  if (userLoc && opts.alwaysLoc) fitPts.push([userLoc.lat, userLoc.lng]);
  map.fitBounds(fitPts, { padding: [26, 26], maxZoom: 17 });

  let busLayer = null;
  const setBusMarkers = (buses) => {
    if (disposed) return;
    if (busLayer) {
      try { map.removeLayer(busLayer); } catch { /* ignore */ }
      busLayer = null;
    }
    const list = (buses || []).filter((b) => b && Number.isFinite(b.lat) && Number.isFinite(b.lng));
    if (!list.length) return;
    const markers = list.map((b) => {
      const m = L.marker([b.lat, b.lng], {
        zIndexOffset: 900,
        icon: L.divIcon({
          className: "",
          html: `<div class="buspin${b.gps ? " gps" : ""}" title="${esc(b.title || "實時巴士")}">🚌</div>`,
          iconSize: [28, 28],
          iconAnchor: [14, 14],
        }),
      });
      if (b.title) m.bindPopup(esc(b.title));
      return m;
    });
    busLayer = L.layerGroup(markers).addTo(map);
  };

  let unregisterCleanup = null;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    removeLoc();
    if (busLayer) { try { map.removeLayer(busLayer); } catch { /* ignore */ } busLayer = null; }
    if (unregisterCleanup) { unregisterCleanup(); unregisterCleanup = null; }
    try { map.remove(); } catch { /* ignore */ }
  };
  unregisterCleanup = registerCleanup(dispose);

  return {
    map,
    refit: () => { if (!disposed) map.fitBounds(fitPts, { padding: [26, 26], maxZoom: 17 }); },
    setBusMarkers,
    dispose,
  };
}

// Leaflet map renderer with deterministic cleanup & lazy Leaflet loading.
export function drawMap(divId, points, lines, opts = {}) {
  const el = document.getElementById(divId);
  if (!el) return null;
  const pts = points.filter((p) => p.lat && p.lng);
  if (!pts.length) {
    el.innerHTML = `<p class="dim small" style="padding:12px">未有座標，未能顯示地圖。</p>`;
    return null;
  }
  if (typeof window !== "undefined" && typeof window.L !== "undefined") {
    return drawMapSync(el, window.L, pts, lines, opts);
  }
  if (typeof window === "undefined" || typeof document === "undefined" || !document.head) {
    el.innerHTML = `<p class="dim small" style="padding:12px">地圖未能載入（需要網絡）。</p>`;
    return null;
  }
  el.innerHTML = `<p class="dim small" style="padding:12px">載入地圖中…</p>`;
  let cancelled = false;
  let inner = null;
  let pendingBuses = null;
  let unregisterProxy = null;
  const dispose = () => {
    if (cancelled) return;
    cancelled = true;
    if (unregisterProxy) { unregisterProxy(); unregisterProxy = null; }
    if (inner) { inner.dispose(); inner = null; }
  };
  unregisterProxy = registerCleanup(dispose);
  ensureLeaflet().then((L) => {
    if (cancelled || document.getElementById(divId) !== el) return;
    if (!L) {
      el.innerHTML = `<p class="dim small" style="padding:12px">地圖未能載入（需要網絡）。</p>`;
      return;
    }
    el.innerHTML = "";
    inner = drawMapSync(el, L, pts, lines, opts);
    if (pendingBuses) inner.setBusMarkers(pendingBuses);
  });
  return {
    refit: () => inner?.refit(),
    setBusMarkers: (buses) => { pendingBuses = buses; inner?.setBusMarkers(buses); },
    dispose,
  };
}
