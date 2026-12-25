import { STALE_ETA_KEY, TRAM_ETA_PROXY_URL } from "./constants.js";
import { annotateFirstLast, firstLastBadges, tramRouteServiceStatus } from "./services.js";
import { lsGet, lsSet } from "./storage.js";
import { store } from "./store.js";
import { clockOf, createLruMap, esc, fetchJson, flat, freshEtas, hktParts, isArrivingEta, mapLimit } from "./utils.js";

const etaFresh = (iso) => {
  const t = Date.parse(iso);
  const now = Date.now();
  return Number.isFinite(t) && t >= now - 60000 && t <= now + 150 * 60000;
};

// Stop-ETA responses are shared across routes/views within short TTLs (bounded LRUs).
const kmbStopEtaCache = createLruMap(250);
const ctbStopEtaCache = createLruMap(200);
const nlbStopEtaCache = createLruMap(150);
const mtrbScheduleCache = createLruMap(80);
const tramStopEtaCache = createLruMap(150);
let tramNoticesCache = null;

// Weak-network stale-while-revalidate ETA fallback (#13):
// Stores last-known valid ETAs (absolute ISO timestamps) up to 20 min so tunnels / MTR exits
// show elapsed-time-adjusted estimates instead of blank screens while silently re-fetching.
const STALE_TTL_MS = 20 * 60000;
const STALE_MAX_ENTRIES = 60;
let staleStore = null;
let stalePersistTimer = null;

function getStaleStore() {
  if (staleStore) return staleStore;
  staleStore = new Map();
  try {
    const raw = lsGet(STALE_ETA_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const now = Date.now();
      for (const [k, v] of Object.entries(parsed || {})) {
        if (v && Number.isFinite(v.at) && now - v.at <= STALE_TTL_MS) staleStore.set(k, v);
      }
    }
  } catch { /* ignore storage errors */ }
  return staleStore;
}

function scheduleStalePersist() {
  if (stalePersistTimer || typeof setTimeout === "undefined") return;
  stalePersistTimer = setTimeout(() => {
    stalePersistTimer = null;
    try {
      const m = getStaleStore();
      const now = Date.now();
      const obj = {};
      for (const [k, v] of m.entries()) {
        if (now - v.at <= STALE_TTL_MS) obj[k] = v;
      }
      lsSet(STALE_ETA_KEY, JSON.stringify(obj));
    } catch { /* ignore quota errors */ }
  }, 800);
}

function writeStale(key, payload) {
  const m = getStaleStore();
  if (m.has(key)) m.delete(key);
  m.set(key, { at: Date.now(), payload });
  while (m.size > STALE_MAX_ENTRIES) m.delete(m.keys().next().value);
  scheduleStalePersist();
}

function readStale(key, nowMs = Date.now()) {
  const m = getStaleStore();
  const hit = m.get(key);
  if (!hit) return null;
  const ageMs = nowMs - hit.at;
  if (ageMs < 0 || ageMs > STALE_TTL_MS) {
    m.delete(key);
    return null;
  }
  return { payload: hit.payload, staleMin: Math.max(1, Math.round(ageMs / 60000)), at: hit.at };
}

export function clearEtaCache() {
  kmbStopEtaCache.clear();
  ctbStopEtaCache.clear();
  nlbStopEtaCache.clear();
  mtrbScheduleCache.clear();
  tramStopEtaCache.clear();
}

export function kmbStopEta(stopId) {
  const hit = kmbStopEtaCache.get(stopId);
  if (hit && Date.now() - hit.at < 20000) return hit.promise;
  const promise = fetchJson(`https://data.etabus.gov.hk/v1/transport/kmb/stop-eta/${stopId}`, 9000)
    .then((raw) => (Array.isArray(raw.data) ? raw.data : null))
    .catch(() => { kmbStopEtaCache.delete(stopId); return null; });
  kmbStopEtaCache.set(stopId, { at: Date.now(), promise });
  return promise;
}

function ctbStopEta(stopId, route) {
  const key = `${stopId}|${route}`;
  const hit = ctbStopEtaCache.get(key);
  if (hit && Date.now() - hit.at < 15000) return hit.promise;
  const promise = fetchJson(
    `https://rt.data.gov.hk/v2/transport/citybus/eta/CTB/${stopId}/${encodeURIComponent(route)}`,
    6000,
  )
    .then((raw) => (Array.isArray(raw.data) ? raw.data : null))
    .catch(() => { ctbStopEtaCache.delete(key); return null; });
  ctbStopEtaCache.set(key, { at: Date.now(), promise });
  return promise;
}

function nlbStopEta(nlbRouteId, stopId) {
  const key = `${nlbRouteId}|${stopId}`;
  const hit = nlbStopEtaCache.get(key);
  if (hit && Date.now() - hit.at < 15000) return hit.promise;
  const promise = fetchJson(
    `https://rt.data.gov.hk/v2/transport/nlb/stop.php?action=estimatedArrivals&routeId=${encodeURIComponent(nlbRouteId)}&stopId=${encodeURIComponent(stopId)}&language=zh`,
    7000,
  )
    .then((raw) => (Array.isArray(raw?.estimatedArrivals) ? raw.estimatedArrivals : null))
    .catch(() => { nlbStopEtaCache.delete(key); return null; });
  nlbStopEtaCache.set(key, { at: Date.now(), promise });
  return promise;
}

export function parseMtrBusSchedule(raw, nowMs = Date.now()) {
  const byStopId = new Map();
  const busById = new Map();
  if (!raw || !Array.isArray(raw.busStop)) return { byStopId, buses: [], routeStatus: "" };
  for (const st of raw.busStop) {
    const stopId = String(st?.busStopId || "").trim();
    if (!stopId) continue;
    const etas = [];
    const remarks = [];
    if (st.busStopRemark) remarks.push(String(st.busStopRemark).trim());
    for (const b of st.bus || []) {
      const depSec = parseInt(b?.departureTimeInSecond, 10);
      const arrSec = parseInt(b?.arrivalTimeInSecond, 10);
      const sec = Number.isFinite(depSec) && depSec >= 0 ? depSec : (Number.isFinite(arrSec) && arrSec >= 0 ? arrSec : null);
      if (sec == null) continue;
      const iso = new Date(nowMs + sec * 1000).toISOString();
      if (!etaFresh(iso)) continue;
      const rmkParts = [];
      if (b.isScheduled === "1") rmkParts.push("預定班次");
      if (b.isDelayed === "1") rmkParts.push("班次延誤");
      if (b.busRemark) rmkParts.push(String(b.busRemark).trim());
      etas.push({ eta: iso, rmk: rmkParts.join(" · ") });

      const lat = Number(b?.busLocation?.latitude);
      const lng = Number(b?.busLocation?.longitude);
      const busId = String(b?.busId || "");
      if (busId && Number.isFinite(lat) && Number.isFinite(lng) && lat > 22 && lat < 23 && lng > 113 && lng < 115) {
        const prev = busById.get(busId);
        if (!prev || sec < prev.sec) {
          busById.set(busId, { busId, lat, lng, stopId, eta: iso, sec, lineRef: String(b.lineRef || "") });
        }
      }
    }
    etas.sort((a, b) => a.eta.localeCompare(b.eta));
    byStopId.set(stopId, { etas: freshEtas(etas, nowMs), remarks: [...new Set(remarks)] });
  }
  return {
    byStopId,
    buses: [...busById.values()],
    routeStatus: String(raw.routeStatusRemarkTitle || raw.footerRemarks || "").trim(),
  };
}

export function mtrBusSchedule(routeNo) {
  const key = String(routeNo || "").toUpperCase();
  const hit = mtrbScheduleCache.get(key);
  if (hit && Date.now() - hit.at < 10000) return hit.promise;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 9000) : null;
  const promise = fetch("https://rt.data.gov.hk/v1/transport/mtr/bus/getSchedule", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language: "zh", routeName: key }),
    signal: ctrl?.signal,
  })
    .then((res) => (res.ok ? res.json() : null))
    .then((raw) => (raw && Array.isArray(raw.busStop) ? parseMtrBusSchedule(raw, Date.now()) : null))
    .catch(() => { mtrbScheduleCache.delete(key); return null; })
    .finally(() => { if (timer) clearTimeout(timer); });
  mtrbScheduleCache.set(key, { at: Date.now(), promise });
  return promise;
}

export function parseNlbEtaTime(s) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(String(s || "").trim());
  return m ? `${m[1]}T${m[2]}+08:00` : null;
}

const TRAM_DEST_CODES = {
  "堅尼地城": ["KTT"],
  "筲箕灣": ["SKT"],
  "上環(西港城)": ["WMT", "WM"],
  "跑馬地": ["HVT", "HVT_B", "HVT_K"],
  "銅鑼灣": ["CBT"],
  "北角": ["NPT"],
  "石塘咀": ["WST"],
};

const TRAM_ROUTE_CODE_BY_SVC = {
  1: "R1_WKT_to_WM",
  2: "R2_SKT_to_HVT",
  3: "R5_HVT_to_KTT",
  4: "R4_CBT_to_WST",
  5: "R3_NPT_to_WST",
  6: "R6_SKT_to_KTT",
};

// Parse HK Tramways `/api/v1/tram-eta/{stopId}/{direction}` JSON payload (pure, unit-testable)
export function parseTramStopEtas(raw, nowMs = Date.now()) {
  const list = raw?.data?.etas;
  if (!Array.isArray(list)) return [];
  const maxFutureMs = nowMs + 90 * 60000; // ignore next-morning SCHEDULED trams >90 min away
  const out = [];
  for (const item of list) {
    const destCode = String(item?.destination_code || "").trim().toUpperCase();
    const etaType = String(item?.eta_type || "").trim().toUpperCase();
    const routeCode = String(item?.debug?.route_code || "").trim();
    const arrMin = parseInt(item?.arriving_in, 10);
    let iso = parseNlbEtaTime(item?.estimated_arrival_time);
    if (!iso && Number.isFinite(arrMin) && arrMin >= 0) {
      iso = new Date(nowMs + arrMin * 60000).toISOString();
    }
    if (!iso) continue;
    const t = Date.parse(iso);
    if (!Number.isFinite(t) || t < nowMs - 60000) continue;
    if (etaType === "SCHEDULED" && t > maxFutureMs) continue;
    if (t > nowMs + 150 * 60000) continue;
    const rmk = etaType === "SCHEDULED" ? "預定班次" : "";
    out.push({ eta: iso, rmk, destCode, etaType, routeCode });
  }
  out.sort((a, b) => a.eta.localeCompare(b.eta));
  return out;
}

// Filter parsed HK Tramways stop ETAs for a specific tram route (pure, unit-testable):
// 1. Drops SCHEDULED entries once the route's terminus has dispatched its last tram ("in_transit" / "ended")
//    or before first tram ("not_started"), protecting against HK Tramways' API ghost-scheduled bug
//    (e.g. 07E–19E rolling +1 min SCHEDULED SKT entries after midnight when 堅尼地城→筲箕灣 ended at 19:00).
// 2. Includes live GPS-tracked ACTUAL depot pull-in trams (WD 屈地街車廠 westbound passing Western Market /
//    Shek Tong Tsui; ED 西灣河車廠 eastbound passing Causeway Bay / North Point) on non-ended routes so
//    late-night last trams returning to depot still display live ETAs with a clear depot destination note.
// 3. Keeps real GPS-tracked ACTUAL trams on shared corridors and labels their true origin if the viewed
//    route itself has ended (e.g. 上環(西港城)→筲箕灣 ACTUAL trams shown on 21E–101E).
export function filterTramEtasForRoute(all, r, nowParts) {
  if (!Array.isArray(all) || !all.length) return [];
  const wanted = TRAM_DEST_CODES[r.destTc];
  const st = tramRouteServiceStatus(r, nowParts);
  const acceptWd = st.state !== "ended" && r.bound === "W" && (r.destTc === "上環(西港城)" || r.destTc === "石塘咀");
  const acceptEd = st.state !== "ended" && r.bound === "E" && (
    r.destTc === "銅鑼灣" || r.destTc === "北角" || (r.destTc === "筲箕灣" && (st.state === "closing" || st.state === "in_transit"))
  );
  let rows = wanted
    ? all.filter((e) => wanted.includes(e.destCode)
        || (acceptWd && e.etaType === "ACTUAL" && e.destCode === "WD")
        || (acceptEd && e.etaType === "ACTUAL" && e.destCode === "ED"))
    : all;
  const expectedRc = TRAM_ROUTE_CODE_BY_SVC[r.serviceType] || "";
  if (st.state === "ended") {
    // Ended route: drop SCHEDULED ghosts AND trams belonging to OTHER active routes sharing the same
    // destination (e.g. R1 上環(西港城)→筲箕灣 on ended R6 堅尼地城→筲箕灣, or R5 跑馬地→堅尼地城 on ended
    // R6 筲箕灣→堅尼地城), while still allowing genuine ACTUAL trams of THIS route (e.g. delayed/special service).
    rows = rows.filter((e) => e.etaType !== "SCHEDULED" && (!expectedRc || !e.routeCode || e.routeCode === expectedRc));
  } else if (st.state === "in_transit") {
    rows = rows.filter((e) => e.etaType !== "SCHEDULED");
  } else if (st.state === "not_started" && st.firstMin != null) {
    rows = rows.filter((e) => {
      if (e.etaType !== "SCHEDULED") return true;
      const ep = hktParts(Date.parse(e.eta));
      return ep.minutes >= st.firstMin - 5;
    });
  }
  return rows.map((e) => {
    let rmk = e.rmk || "";
    if (e.destCode === "WD") {
      const note = r.destTc === "上環(西港城)" ? "往屈地街車廠（經上環）" : "往屈地街車廠（回廠車）";
      rmk = rmk ? `${rmk} · ${note}` : note;
    } else if (e.destCode === "ED") {
      const note = r.destTc === "筲箕灣" ? "只往西灣河車廠（不入筲箕灣總站）" : `往西灣河車廠（經${r.destTc}）`;
      rmk = rmk ? `${rmk} · ${note}` : note;
    }
    return { eta: e.eta, rmk };
  });
}

// Reconcile a Tram route's timetable status against live penultimate-stop ETAs (pure, unit-testable):
// • Prevents prematurely marking a delayed last tram "今日已收車" (e.g. 上環→筲箕灣 still running at 01:15 past 01:14 finish).
// • Prevents keeping an early-finished last tram stuck on "尾班行駛中" when 0 live trams remain on the track.
export function resolveTramLiveStatus(r, st, penEtas, nowParts) {
  if (!r || !st || !Array.isArray(penEtas)) return st;
  const curMin = nowParts.minutes < 270 ? nowParts.minutes + 1440 : nowParts.minutes;
  const expectedRc = TRAM_ROUTE_CODE_BY_SVC[r.serviceType] || "";
  const wanted = TRAM_DEST_CODES[r.destTc];
  const acceptWd = r.bound === "W" && (r.destTc === "上環(西港城)" || r.destTc === "石塘咀");
  const acceptEd = r.bound === "E" && (r.destTc === "銅鑼灣" || r.destTc === "北角" || r.destTc === "筲箕灣");
  const hasLiveActual = penEtas.some((e) => {
    if (e.etaType !== "ACTUAL") return false;
    if (wanted && wanted.includes(e.destCode) && (!expectedRc || !e.routeCode || e.routeCode === expectedRc)) return true;
    if (st.state === "in_transit" && acceptWd && e.destCode === "WD") return true;
    if (st.state === "in_transit" && acceptEd && e.destCode === "ED") return true;
    return false;
  });
  if (st.state === "ended" && hasLiveActual && st.finishMin != null && curMin <= st.finishMin + 45) {
    return { ...st, state: "in_transit", liveVerified: true };
  }
  if (st.state === "in_transit" && !hasLiveActual && st.lastMin != null && curMin >= st.lastMin + 15) {
    return { ...st, state: "ended", minsLeft: 0, liveVerified: true };
  }
  return { ...st, liveVerified: true };
}

// Live ground-truth probe for Tram routes currently in their late-night in_transit / post-finish window.
// Makes zero network calls during daytime; during late night deduplicates to ~2-5 tiny penultimate-stop calls.
export async function probeTramLiveStatuses(tramRoutes, nowParts) {
  const overrides = new Map();
  if (!TRAM_ETA_PROXY_URL || !Array.isArray(tramRoutes) || !tramRoutes.length) return overrides;
  const curMin = nowParts.minutes < 270 ? nowParts.minutes + 1440 : nowParts.minutes;
  const need = [];
  const uniqueStops = new Map();
  for (const { r, st } of tramRoutes) {
    if (!r?.stopIdxs || r.stopIdxs.length < 2) continue;
    const inLateWindow = st.state === "in_transit"
      || (st.state === "ended" && st.finishMin != null && curMin <= st.finishMin + 45);
    if (!inLateWindow) continue;
    const pen = store.STOPS[r.stopIdxs[r.stopIdxs.length - 2]];
    if (!pen?.stopId) continue;
    const key = `${pen.stopId}|${r.bound}`;
    need.push({ r, st, key });
    if (!uniqueStops.has(key)) uniqueStops.set(key, { stopId: pen.stopId, bound: r.bound });
  }
  if (!uniqueStops.size) return overrides;
  const fetched = new Map();
  await Promise.all([...uniqueStops.entries()].map(async ([key, { stopId, bound }]) => {
    const etas = await tramStopEta(stopId, bound);
    if (Array.isArray(etas)) fetched.set(key, etas);
  }));
  for (const { r, st, key } of need) {
    const etas = fetched.get(key);
    if (!etas) continue;
    overrides.set(r.key, resolveTramLiveStatus(r, st, etas, nowParts));
  }
  return overrides;
}

export function tramStopEta(stopId, bound) {
  if (!TRAM_ETA_PROXY_URL) return Promise.resolve(null);
  const dir = bound === "E" ? "eastbound" : "westbound";
  const key = `${stopId}|${dir}`;
  const hit = tramStopEtaCache.get(key);
  if (hit && Date.now() - hit.at < 15000) return hit.promise;
  const promise = fetchJson(
    `${TRAM_ETA_PROXY_URL}/api/v1/tram-eta/${encodeURIComponent(stopId)}/${dir}`,
    6500,
  )
    .then((raw) => (raw && raw.success && Array.isArray(raw?.data?.etas) ? parseTramStopEtas(raw, Date.now()) : null))
    .catch(() => { tramStopEtaCache.delete(key); return null; });
  tramStopEtaCache.set(key, { at: Date.now(), promise });
  return promise;
}

export async function fetchTramNotices() {
  if (!TRAM_ETA_PROXY_URL) return [];
  if (tramNoticesCache && Date.now() - tramNoticesCache.at < 5 * 60000) return tramNoticesCache.list;
  try {
    const raw = await fetchJson(`${TRAM_ETA_PROXY_URL}/api/v1/notices`, 5000);
    const list = Array.isArray(raw?.data) ? raw.data : [];
    tramNoticesCache = { at: Date.now(), list };
    return list;
  } catch {
    return tramNoticesCache?.list || [];
  }
}

export async function liveEtasAtStop(r, stop) {
  const staleKey = `s|${r.key}|${stop.stopId}`;
  const finishOk = (etas, remarks = []) => {
    if (etas.length) writeStale(staleKey, etas.slice(0, 3));
    return { etas, remarks, ok: true };
  };
  const fallbackStale = () => {
    const hit = readStale(staleKey, Date.now());
    if (hit) {
      const etas = freshEtas(hit.payload || [], Date.now());
      if (etas.length) return { etas, remarks: [], ok: true, stale: true, staleMin: hit.staleMin };
    }
    return { etas: [], remarks: [], ok: false };
  };

  try {
    if (r.src === "tram") {
      const all = await tramStopEta(stop.stopId, r.bound);
      if (!all) return fallbackStale();
      const rows = filterTramEtasForRoute(all, r);
      return finishOk(freshEtas(rows, Date.now()), []);
    }
    if (r.src === "mtrb") {
      const sched = await mtrBusSchedule(r.route);
      if (!sched) return fallbackStale();
      const entry = sched.byStopId.get(stop.stopId);
      return finishOk(entry?.etas || [], entry?.remarks || []);
    }
    if (r.src === "nlb") {
      if (!r.nlbRouteId) return { etas: [], remarks: [], ok: true, none: true };
      const arrivals = await nlbStopEta(r.nlbRouteId, stop.stopId);
      if (!arrivals) return fallbackStale();
      const rows = [];
      for (const d of arrivals) {
        const iso = parseNlbEtaTime(d.estimatedArrivalTime);
        if (!iso || !etaFresh(iso)) continue;
        const rmkParts = [];
        if (d.routeVariantName) rmkParts.push(String(d.routeVariantName).trim());
        if (d.noGPS === 1) rmkParts.push("預定班次");
        rows.push({ eta: iso, rmk: rmkParts.join(" · ") });
      }
      return finishOk(freshEtas(rows, Date.now()), []);
    }
    if (r.src === "ctb") {
      const data = await ctbStopEta(stop.stopId, r.route);
      if (!data) return fallbackStale();
      let rows = data.filter((d) => d.dir === r.bound);
      if (!rows.some((d) => d.eta && etaFresh(d.eta))) {
        const destRows = data.filter(
          (d) => flat(d.dest_tc) === r.destFlatTc || (r.destEn && flat(d.dest_en) === r.destFlatEn),
        );
        if (destRows.length) rows = destRows;
      }
      return finishOk(
        freshEtas(
          rows.filter((d) => d.eta && etaFresh(d.eta)).map((d) => ({ eta: d.eta, rmk: d.rmk_tc || "" })),
          Date.now(),
        ),
        [...new Set(rows.filter((d) => !d.eta && d.rmk_tc).map((d) => d.rmk_tc))],
      );
    }
    const data = await kmbStopEta(stop.stopId);
    if (!data) return fallbackStale();
    const rows = data.filter((d) => d.route === r.route && d.dir === r.bound && (d.service_type ?? 1) === r.serviceType);
    return finishOk(
      freshEtas(
        rows.filter((d) => d.eta && etaFresh(d.eta)).map((d) => ({ eta: d.eta, rmk: d.rmk_tc || "" })),
        Date.now(),
      ),
      [...new Set(rows.filter((d) => !d.eta && d.rmk_tc).map((d) => d.rmk_tc))],
    );
  } catch {
    return fallbackStale();
  }
}

function saveStaleRoute(r, bySeq) {
  const entries = [];
  for (const [seq, v] of bySeq.entries()) {
    if (v?.etas?.length) entries.push([seq, v.etas.slice(0, 3)]);
  }
  if (entries.length) writeStale(`r|${r.key}`, entries);
}

function loadStaleRoute(r) {
  const hit = readStale(`r|${r.key}`, Date.now());
  if (!hit || !Array.isArray(hit.payload)) return null;
  const nowMs = Date.now();
  const bySeq = new Map();
  let count = 0;
  for (const [seq, etas] of hit.payload) {
    const fresh = freshEtas(etas || [], nowMs);
    if (fresh.length) {
      bySeq.set(seq, { etas: fresh, remark: null });
      count++;
    }
  }
  return count ? { state: "ok", bySeq, stale: true, staleMin: hit.staleMin } : null;
}

export async function liveRouteEtas(r, opts = {}) {
  const { prioritySeq = null, onProgress = null } = opts || {};
  const bySeq = new Map();
  if (r.src === "nlb" && !r.nlbRouteId) return { state: "none", bySeq };

  // MTR Bus: single POST fetches all stops + real GPS bus coordinates!
  if (r.src === "mtrb") {
    const sched = await mtrBusSchedule(r.route);
    if (!sched) return loadStaleRoute(r) || { state: "unavailable", bySeq };
    const routeStopIds = new Set();
    r.stopIdxs.forEach((si, i) => {
      const stopId = store.STOPS[si]?.stopId;
      if (!stopId) return;
      routeStopIds.add(stopId);
      const entry = sched.byStopId.get(stopId);
      if (entry) bySeq.set(i + 1, { etas: entry.etas, remark: entry.remarks[0] || null });
    });
    const liveGpsBuses = sched.buses.filter((b) => routeStopIds.has(b.stopId));
    saveStaleRoute(r, bySeq);
    return { state: "ok", bySeq, liveGpsBuses };
  }

  if (r.src === "kmb") {
    try {
      const raw = await fetchJson(
        `https://data.etabus.gov.hk/v1/transport/kmb/route-eta/${encodeURIComponent(r.route)}/${r.serviceType}`,
        15000,
      );
      if (!Array.isArray(raw.data)) return loadStaleRoute(r) || { state: "unavailable", bySeq };
      for (const d of raw.data) {
        if (d.dir !== r.bound || d.seq == null) continue;
        const cur = bySeq.get(d.seq) || { etas: [], remark: null };
        if (!d.eta) {
          if (d.rmk_tc && !cur.remark) cur.remark = d.rmk_tc;
        } else if (etaFresh(d.eta)) {
          cur.etas.push({ eta: d.eta, rmk: d.rmk_tc || "" });
        }
        bySeq.set(d.seq, cur);
      }
      for (const v of bySeq.values()) v.etas.sort((a, b) => a.eta.localeCompare(b.eta));
      const need = r.stopIdxs
        .map((si, i) => ({ si, seq: i + 1 }))
        .filter(({ seq }) => (bySeq.get(seq)?.etas.length ?? 0) < 3);
      await mapLimit(need, 12, async ({ si, seq }) => {
        const res = await liveEtasAtStop(r, store.STOPS[si]);
        if (!res.etas.length) return;
        const cur = bySeq.get(seq) || { etas: [], remark: null };
        const byTime = new Map(cur.etas.map((e) => [e.eta, e]));
        for (const e of res.etas) if (!byTime.has(e.eta)) byTime.set(e.eta, e);
        cur.etas = [...byTime.values()].sort((a, b) => a.eta.localeCompare(b.eta));
        bySeq.set(seq, cur);
      });
      saveStaleRoute(r, bySeq);
      return { state: "ok", bySeq };
    } catch {
      return loadStaleRoute(r) || { state: "unavailable", bySeq };
    }
  }

  // Citybus / NLB per-stop streaming (E / #6):
  // Fetch GPS-nearest or highlighted stop (±3 stops) FIRST (<0.4s), emit onProgress immediately,
  // then stream remaining stops in background chunks.
  let failures = 0, partial = false, anyStale = false, maxStaleMin = 0;
  const deadline = Date.now() + 9000;
  const allItems = r.stopIdxs.map((si, i) => ({ si, seq: i + 1 }));
  const priorityItems = [];
  const restItems = [];
  if (prioritySeq != null && Number.isFinite(prioritySeq)) {
    for (const item of allItems) {
      if (Math.abs(item.seq - prioritySeq) <= 3) priorityItems.push(item);
      else restItems.push(item);
    }
    priorityItems.sort((a, b) => Math.abs(a.seq - prioritySeq) - Math.abs(b.seq - prioritySeq));
  } else {
    restItems.push(...allItems);
  }

  const fetchOne = async ({ si, seq }) => {
    const remain = deadline - Date.now();
    if (remain <= 0) {
      partial = true;
      failures++;
      bySeq.set(seq, { etas: [], remark: null });
      return;
    }
    let tId = null;
    const res = await Promise.race([
      liveEtasAtStop(r, store.STOPS[si]),
      new Promise((resolve) => { tId = setTimeout(() => resolve({ etas: [], remarks: [], ok: false, timedOut: true }), remain); }),
    ]).finally(() => { if (tId) clearTimeout(tId); });
    if (res.timedOut) partial = true;
    if (!res.ok) failures++;
    if (res.stale) { anyStale = true; maxStaleMin = Math.max(maxStaleMin, res.staleMin || 1); }
    bySeq.set(seq, { etas: res.etas, remark: res.remarks[0] || null });
  };

  if (priorityItems.length) {
    await mapLimit(priorityItems, 7, fetchOne);
    if (onProgress) onProgress({ state: "ok", bySeq, partial: true, streaming: true });
  }
  let doneRest = 0;
  await mapLimit(restItems, 12, async (item) => {
    await fetchOne(item);
    doneRest++;
    if (onProgress && doneRest % 8 === 0 && doneRest < restItems.length) {
      onProgress({ state: "ok", bySeq, partial: true, streaming: true });
    }
  });

  if (failures > 0 && failures < r.stopIdxs.length) partial = true;
  if (failures === r.stopIdxs.length && r.stopIdxs.length) {
    return loadStaleRoute(r) || { state: "unavailable", bySeq, partial };
  }
  if (!anyStale) saveStaleRoute(r, bySeq);
  return { state: "ok", bySeq, partial, stale: anyStale || undefined, staleMin: anyStale ? maxStaleMin : undefined };
}

export function etaStatusHtml(id, autoSecs) {
  return `<div class="etastatus dim small" role="status"><span id="${id}">載入即時班次中…</span><button type="button" class="refreshbtn" id="refreshbtn" aria-label="重新整理班次">↻ 重新整理</button><span class="dim" style="font-size:12px">每 ${autoSecs || 45} 秒自動更新</span></div>`;
}

export function clocksHtml(etas, r, seq) {
  if (!etas.length) return "";
  const first = Date.parse(etas[0].eta);
  const top3 = etas.slice(0, 3);
  const flags = r && seq ? annotateFirstLast(r, seq, top3) : [];
  return `<div class="clocks">${top3.map((e, i) => {
    const gap = Math.round((Date.parse(e.eta) - first) / 60000);
    const fl = r && seq ? firstLastBadges(flags[i]) : "";
    let rmk = e.rmk || "";
    if (flags[i]?.isLast) rmk = rmk.replace(/(?:^|\s*[·・,，]\s*)(?:最後班次|尾班車)(?=\s*[·・,，]|$)/g, "");
    if (flags[i]?.isFirst) rmk = rmk.replace(/(?:^|\s*[·・,，]\s*)(?:頭班車|首班車)(?=\s*[·・,，]|$)/g, "");
    rmk = rmk.replace(/^[·・,，\s]+|[·・,，\s]+$/g, "");
    return `<div class="${i === 0 ? "first" : ""}">${clockOf(e.eta)}${i > 0 && gap > 0 ? `<span class="gap">+${gap} 分鐘</span>` : ""}${rmk ? `<span class="gap">${esc(rmk)}</span>` : ""}${fl}</div>`;
  }).join("")}</div>`;
}

// 🚌 marks: one per bus at its next stop (ETA-inferred, not GPS).
export function computeBusMarks(bySeq, totalStops, nowMs) {
  const marks = new Map();
  const firsts = [];
  for (let seq = 1; seq <= totalStops; seq++) {
    const etas = freshEtas(bySeq.get(seq)?.etas || [], nowMs);
    if (etas.length) firsts.push({ seq, eta: etas[0].eta, t: Date.parse(etas[0].eta) });
  }
  const arriving = firsts.filter((f) => isArrivingEta(f.eta, nowMs));
  const groups = [];
  for (const a of arriving) {
    const g = groups[groups.length - 1];
    const prev = g?.[g.length - 1];
    if (g && prev && a.seq === prev.seq + 1 && a.t - prev.t >= -60000 && a.t - prev.t <= 180000) g.push(a);
    else groups.push([a]);
  }
  const arrivingSeqs = new Set(arriving.map((a) => a.seq));
  for (const g of groups) marks.set(g[0].seq, { eta: g[0].eta, arriving: true });
  const candidates = [];
  firsts.forEach((f, i) => {
    const prev = i > 0 ? firsts[i - 1] : null;
    if (!prev) { candidates.push(f); return; }
    if (prev.seq === f.seq - 1 && f.t < prev.t - 90000) candidates.push(f);
    else if (prev.seq < f.seq - 1 && f.t < prev.t - 180000) candidates.push(f);
  });
  const inferred = candidates.filter((c, i) => {
    if (arrivingSeqs.has(c.seq)) return false;
    const end = candidates[i + 1]?.seq ?? Infinity;
    return !groups.some((g) => g[0].seq >= c.seq && g[0].seq < end);
  });
  for (const c of inferred.slice(0, 3)) {
    if (!marks.has(c.seq)) marks.set(c.seq, { eta: c.eta, arriving: isArrivingEta(c.eta, nowMs) });
  }
  return marks;
}
