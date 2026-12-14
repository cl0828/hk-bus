import { CO_LABEL, HK_HOLIDAYS } from "./constants.js";

const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC_MAP[c]);

export const fold = (s) => String(s || "")
  .replace(/巿/g, "市")
  .replace(/滙/g, "匯")
  .replace(/栢/g, "柏")
  .replace(/綫/g, "線")
  .replace(/衞/g, "衛")
  .replace(/恒/g, "恆");

export const flat = (s) => fold(s).replace(/[\s·,，、()（）\-]/g, "").toUpperCase();

export function cleanName(s) {
  return String(s || "")
    .replace(/恒/g, "恆")
    .replace(/\s*\/?\s*<br\s*\/?>\s*/gi, " - ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

// Fast, allocation-light Hong Kong Time (fixed UTC+8, no DST since 1979).
// Avoids Intl.DateTimeFormat instantiation and formatToParts allocations on hot paths.
const HKT_OFFSET_MS = 8 * 3600 * 1000;

export function hktParts(date) {
  const ms = date instanceof Date ? date.getTime() : Number(date);
  const d = new Date(ms + HKT_OFFSET_MS);
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth() + 1;
  const da = d.getUTCDate();
  const ymd = `${y}-${mo < 10 ? "0" : ""}${mo}-${da < 10 ? "0" : ""}${da}`;
  const sun0 = d.getUTCDay();
  const weekdayMon0 = sun0 === 0 ? 6 : sun0 - 1;
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
  return { ymd, weekdayMon0, minutes, serviceDay: HK_HOLIDAYS.has(ymd) ? 6 : weekdayMon0 };
}

export const hktNow = () => hktParts(Date.now());

export function hktMidnight(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) - HKT_OFFSET_MS);
}

// Parse <input type="datetime-local"> value explicitly as Hong Kong Time (+08:00),
// so the planner behaves identically regardless of device timezone.
export function parseHktDateTimeLocal(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(value || "").trim());
  if (!m) return new Date(NaN);
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - HKT_OFFSET_MS);
}

export function clockOf(isoOrDate) {
  const ms = isoOrDate instanceof Date ? isoOrDate.getTime() : Date.parse(isoOrDate);
  if (!Number.isFinite(ms)) return "--:--";
  const d = new Date(ms + HKT_OFFSET_MS);
  const hh = d.getUTCHours();
  const mm = d.getUTCMinutes();
  return `${hh < 10 ? "0" : ""}${hh}:${mm < 10 ? "0" : ""}${mm}`;
}

export function fmtHktStamp(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms + HKT_OFFSET_MS);
  const y = d.getUTCFullYear();
  const mo = d.getUTCMonth() + 1;
  const da = d.getUTCDate();
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${y}/${mo}/${da} ${hh}:${mm}:${ss}`;
}

export const fmtMin = (m) => {
  const norm = ((Math.floor(m) % 1440) + 1440) % 1440;
  const hh = Math.floor(norm / 60);
  const mm = norm % 60;
  return `${hh < 10 ? "0" : ""}${hh}:${mm < 10 ? "0" : ""}${mm}`;
};

export function countdownText(iso, nowMs) {
  const diffSec = (Date.parse(iso) - nowMs) / 1000;
  return diffSec <= 90 ? "即將到站" : `${Math.max(1, Math.round(diffSec / 60))} 分鐘`;
}

export const isArrivingEta = (iso, nowMs) => {
  const d = Date.parse(iso) - nowMs;
  return d <= 90000 && d >= -30000;
};

// Future cap 150 min: next-service-period ETAs hours ahead are not live buses.
export const freshEtas = (etas, nowMs) => {
  const seen = new Set();
  return [...etas]
    .sort((a, b) => a.eta.localeCompare(b.eta))
    .filter((e) => {
      const t = Date.parse(e.eta);
      if (!(t >= nowMs - 30000 && t <= nowMs + 150 * 60000)) return false;
      const k = e.eta.slice(0, 16);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
};

const DEG2RAD = Math.PI / 180;
export function haversineM(aLat, aLng, bLat, bLng) {
  const dLat = (bLat - aLat) * DEG2RAD;
  const dLng = (bLng - aLng) * DEG2RAD;
  const sLat = Math.sin(dLat * 0.5);
  const sLng = Math.sin(dLng * 0.5);
  const h = sLat * sLat + Math.cos(aLat * DEG2RAD) * Math.cos(bLat * DEG2RAD) * sLng * sLng;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export const coChips = (cos) => cos.map((c) => `<span class="co co-${c}">${CO_LABEL[c] || c}</span>`).join("");
export const specialLabel = (r) => (r.special === "tourist" ? "觀光路線" : r.special === "special" ? "特別服務" : "");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function fetchJson(url, timeoutMs = 12000, headers) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const opts = headers ? { signal: ctrl.signal, headers } : { signal: ctrl.signal };
    const res = await fetch(url, opts);
    if (!res.ok) throw new Error(String(res.status));
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

export async function fetchText(url, timeoutMs = 15000, headers) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const opts = headers ? { signal: ctrl.signal, headers } : { signal: ctrl.signal };
    const res = await fetch(url, opts);
    if (!res.ok) throw new Error(String(res.status));
    return await res.text();
  } finally {
    clearTimeout(t);
  }
}

export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

// Fast bounded cache Map (O(1) read with zero mutation on get; FIFO eviction on set).
export function createLruMap(maxSize = 500) {
  const map = new Map();
  return {
    get(key) {
      return map.get(key);
    },
    has(key) {
      return map.has(key);
    },
    set(key, val) {
      if (map.size >= maxSize && !map.has(key)) map.delete(map.keys().next().value);
      map.set(key, val);
      return this;
    },
    delete(key) {
      return map.delete(key);
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}

export function validDataShape(d) {
  return Boolean(
    d && Array.isArray(d.routes) && d.routes.length >= 1500
    && Array.isArray(d.stops) && d.stops.length >= 6000
    && Array.isArray(d.groups) && d.groups.length >= 2000
    && Array.isArray(d.routeStops) && d.routeStops.length === d.routes.length
    && Array.isArray(d.strings) && Array.isArray(d.cos) && Array.isArray(d.places),
  );
}

export function withinOneEdit(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
