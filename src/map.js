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
      locStatus = err && err.code === err.PERMISSION_DENIED ? "denied" : "unavailable";
      notifyLocListeners();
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

// Leaflet map renderer with deterministic cleanup (prevents Leaflet & locListeners leaks).
export function drawMap(divId, points, lines, opts = {}) {
  const el = document.getElementById(divId);
  if (!el) return null;
  if (typeof window === "undefined" || typeof window.L === "undefined") {
    el.innerHTML = `<p class="dim small" style="padding:12px">地圖未能載入（需要網絡）。</p>`;
    return null;
  }
  const L = window.L;
  const pts = points.filter((p) => p.lat && p.lng);
  if (!pts.length) {
    el.innerHTML = `<p class="dim small" style="padding:12px">未有座標，未能顯示地圖。</p>`;
    return null;
  }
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

  let unregisterCleanup = null;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    removeLoc();
    if (unregisterCleanup) { unregisterCleanup(); unregisterCleanup = null; }
    try { map.remove(); } catch { /* ignore */ }
  };
  unregisterCleanup = registerCleanup(dispose);

  return {
    map,
    refit: () => { if (!disposed) map.fitBounds(fitPts, { padding: [26, 26], maxZoom: 17 }); },
    dispose,
  };
}
