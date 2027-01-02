// Hong Kong MTR Heavy Rail (港鐵) data loader, live Next Train ETA client (rt.data.gov.hk CORS: *),
// 3-layer official incident status, O-D & East Rail First Class fares, Early Bird / Promo overrides,
// hybrid First/Last Train & Cross-Border (LOW/LMC) / Racecourse (RAC) / Overnight detection.

import { HK_HOLIDAYS, TRAM_ETA_PROXY_URL } from "./constants.js";
import { idbGet, idbSet } from "./storage.js";
import { createLruMap, fetchJson, flat, fmtMin, haversineM, hktNow, hktParts } from "./utils.js";
import { fetchTrafficNews } from "./weather.js";

const MTR_IDB_KEY = "mtr-data-v1";
const MTR_SCHEDULE_URL = "https://rt.data.gov.hk/v1/transport/mtr/getSchedule.php";
const MTR_STATUS_PROXY_PATH = "/api/v1/mtr-status";

export const MTR_LINE_ORDER = ["TWL", "ISL", "KTL", "EAL", "TML", "TKL", "TCL", "SIL", "AEL", "DRL"];

export const mtrStore = {
  loaded: false,
  raw: null,
  lines: {},
  stations: [],
  byCode: new Map(),
  byId: new Map(),
  edges: [],
  edgeMap: new Map(), // `${line}|${a}|${b}` -> rideMin
  interchanges: [],
  earlyBirdSet: new Set(),
  promos: [],
  specialHours: [],
  fares: null,
};

let loadPromise = null;
const scheduleCache = createLruMap(180);
const staleSchedule = createLruMap(80);
const liveLineFlags = new Map(); // lineCode -> { at, isdelay, suspended, message, url }
let rygCache = null;

function parseClockMin(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  if (!m) return null;
  const h = +m[1], min = +m[2];
  return (h < 4 ? h + 24 : h) * 60 + min;
}

export function normMtrText(s) {
  return flat(String(s || "").replace(/恒/g, "恆").replace(/茘/g, "荔"));
}

export function initMtr(raw) {
  if (!raw || !Array.isArray(raw.stations) || !raw.lines || !raw.fares) return false;
  mtrStore.raw = raw;
  mtrStore.lines = raw.lines;
  mtrStore.byCode.clear();
  mtrStore.byId.clear();
  mtrStore.stations = raw.stations.map((s, idx) => {
    const [code, id, tc, en, lat, lng, lineCodes, aliases, flags] = s;
    const obj = {
      idx,
      code,
      id,
      tc,
      en,
      lat,
      lng,
      lines: Array.isArray(lineCodes) ? lineCodes : [],
      aliases: Array.isArray(aliases) ? aliases : [],
      crossBorder: flags === 1,
      racecourseOnly: flags === 2,
      searchKey: normMtrText(`${code} ${tc} ${tc}站 ${en} ${(aliases || []).join(" ")}`),
    };
    mtrStore.byCode.set(code, obj);
    mtrStore.byId.set(id, obj);
    return obj;
  });
  mtrStore.edges = Array.isArray(raw.edges) ? raw.edges : [];
  mtrStore.edgeMap.clear();
  for (const [ai, bi, lineCode, rideMin] of mtrStore.edges) {
    const ac = mtrStore.stations[ai]?.code;
    const bc = mtrStore.stations[bi]?.code;
    if (ac && bc) {
      mtrStore.edgeMap.set(`${lineCode}|${ac}|${bc}`, rideMin);
      mtrStore.edgeMap.set(`${lineCode}|${bc}|${ac}`, rideMin);
    }
  }
  mtrStore.interchanges = Array.isArray(raw.interchanges) ? raw.interchanges : [];
  mtrStore.earlyBirdSet = new Set(raw.earlyBirdExits || []);
  mtrStore.promos = Array.isArray(raw.promos) ? raw.promos : [];
  mtrStore.specialHours = Array.isArray(raw.specialHours) ? raw.specialHours : [];
  mtrStore.specialHoursCoveredYears = new Set(Array.isArray(raw.specialHoursCoveredYears) ? raw.specialHoursCoveredYears : []);
  mtrStore.fares = raw.fares;
  mtrStore.loaded = true;
  return true;
}

export function getMtr() {
  return mtrStore.loaded ? mtrStore : null;
}

export async function loadMtr() {
  if (mtrStore.loaded) return mtrStore;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      const cached = await idbGet(MTR_IDB_KEY);
      if (cached && cached.data && initMtr(cached.data)) {
        const ageMs = Date.now() - (cached.at || 0);
        if (ageMs > 24 * 3600000) {
          fetch("./mtr.json", { cache: "no-cache" })
            .then((r) => (r.ok ? r.json() : null))
            .then((j) => {
              if (j && initMtr(j)) idbSet(MTR_IDB_KEY, { at: Date.now(), data: j });
            })
            .catch(() => {});
        }
        return mtrStore;
      }
    } catch { /* fallback to network */ }
    try {
      const res = await fetch("./mtr.json", { cache: "no-cache" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (initMtr(json)) {
        idbSet(MTR_IDB_KEY, { at: Date.now(), data: json }).catch(() => {});
        return mtrStore;
      }
    } catch { /* ignore */ }
    loadPromise = null;
    return null;
  })();
  return loadPromise;
}

export function clearMtrCache() {
  scheduleCache.clear();
  rygCache = null;
}

export function mtrStation(code) {
  return mtrStore.byCode.get(String(code || "").toUpperCase()) || null;
}

export function mtrLine(lineCode) {
  return mtrStore.lines[String(lineCode || "").toUpperCase()] || null;
}

export function searchMtrStations(query, limit = 12) {
  if (!mtrStore.loaded) return [];
  const q = normMtrText(query);
  if (!q) return [];
  const qUp = String(query || "").trim().toUpperCase();
  const scored = [];
  for (const st of mtrStore.stations) {
    let score = 0;
    if (st.code === qUp) score = 100;
    else if (normMtrText(st.tc) === q || normMtrText(`${st.tc}站`) === q) score = 95;
    else if (normMtrText(st.en) === q) score = 90;
    else if (st.aliases.some((a) => normMtrText(a) === q)) score = 88;
    else if (normMtrText(st.tc).startsWith(q) || normMtrText(st.en).startsWith(q)) score = 75;
    else if (st.searchKey.includes(q)) score = 50;
    if (score > 0) scored.push({ st, score });
  }
  scored.sort((a, b) => b.score - a.score || b.st.lines.length - a.st.lines.length || a.st.tc.localeCompare(b.st.tc));
  return scored.slice(0, limit).map((x) => x.st);
}

export function nearestMtrStations(lat, lng, maxDistM = 1500, limit = 8) {
  if (!mtrStore.loaded || !Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  const hits = [];
  for (const st of mtrStore.stations) {
    if (!st.lat || !st.lng || st.racecourseOnly) continue;
    const dist = haversineM(lat, lng, st.lat, st.lng);
    if (dist <= maxDistM) hits.push({ st, dist });
  }
  return hits.sort((a, b) => a.dist - b.dist).slice(0, limit);
}

// Compute cumulative ride minutes from the start of a line direction sequence to a station
export function mtrLineRideOffset(lineCode, dirKey, staCode) {
  const lm = mtrLine(lineCode);
  const seq = lm?.dirs?.[dirKey];
  if (!seq || !seq.length) return 0;
  const idx = seq.indexOf(staCode);
  if (idx <= 0) return 0;
  let sum = 0;
  for (let i = 0; i < idx; i++) {
    sum += mtrStore.edgeMap.get(`${lineCode}|${seq[i]}|${seq[i + 1]}`) ?? 3;
  }
  return sum;
}

export function mtrLineTotalRideMin(lineCode, dirKey = "UT") {
  const lm = mtrLine(lineCode);
  const seq = lm?.dirs?.[dirKey] || lm?.dirs?.UT || lm?.dirs?.DT;
  if (!seq || seq.length < 2) return 30;
  let sum = 0;
  for (let i = 0; i + 1 < seq.length; i++) {
    sum += mtrStore.edgeMap.get(`${lineCode}|${seq[i]}|${seq[i + 1]}`) ?? 3;
  }
  return sum;
}

// ---- Official O-D Fares + Early Bird + Promo + East Rail First Class ----
export function rawMtrFare(fromCode, toCode, kind = "adt") {
  if (!mtrStore.loaded || !mtrStore.fares) return null;
  const a = mtrStation(fromCode), b = mtrStation(toCode);
  if (!a || !b || a.idx === b.idx) return null;
  const arr = mtrStore.fares[kind] || mtrStore.fares.adt;
  const val = arr[a.idx * mtrStore.fares.n + b.idx];
  return val > 0 ? Math.round(val) / 10 : null;
}

export function activeMtrPromo(ymd) {
  if (!mtrStore.loaded || !mtrStore.promos.length) return null;
  return mtrStore.promos.find((p) => p.date === ymd || (p.mmdd && ymd.endsWith(p.mmdd))) || null;
}

let chineseCalFmt = null;
function isLunarNewYearEveByIntl(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ""))) return false;
  try {
    if (!chineseCalFmt) {
      chineseCalFmt = new Intl.DateTimeFormat("en-u-ca-chinese", {
        timeZone: "Asia/Hong_Kong",
        month: "numeric",
        day: "numeric",
      });
    }
    const nextDay = new Date(Date.parse(`${ymd}T12:00:00+08:00`) + 86400000);
    if (Number.isNaN(nextDay.getTime())) return false;
    const parts = Object.fromEntries(chineseCalFmt.formatToParts(nextDay).map((p) => [p.type, p.value]));
    return parts.month === "1" && parts.day === "1";
  } catch {
    return false;
  }
}

export function activeMtrSpecialHours(ymd) {
  if (!mtrStore.loaded || !ymd) return null;
  const hit = mtrStore.specialHours.find((s) => s.date === ymd || (s.mmdd && ymd.endsWith(s.mmdd)));
  if (hit) return hit;
  // Dynamic runtime fallback for far-future years not yet published in HKSAR 1823 holiday JSON
  const yr = String(ymd).slice(0, 4);
  if (!mtrStore.specialHoursCoveredYears?.has(yr) && isLunarNewYearEveByIntl(ymd)) {
    return {
      date: ymd,
      labelTc: "農曆除夕通宵服務",
      overnight: true,
      excludeLines: ["AEL", "DRL"],
      excludeDests: ["LOW", "LMC"],
      source: "intl",
    };
  }
  return null;
}

let liveTdOvernightNotice = null;

// Returns active special overnight service notice all day (06:00-23:59) on declared festive dates
// (12-24, 12-31, HKSAR 1823 / Intl dynamic Lunar New Year's Eve) and through 04:30 the following morning,
// OR whenever live TD trafficnews.xml announces an ad-hoc MTR overnight / extended service night.
export function mtrSpecialServiceNotice(nowParts = hktNow()) {
  if (!mtrStore.loaded) return null;
  const mins = nowParts.minutes;
  let sp = activeMtrSpecialHours(nowParts.ymd);
  let fromPrevDay = false;
  if (!sp && mins < 270 && nowParts.ymd) {
    const dt = new Date(`${nowParts.ymd}T12:00:00+08:00`);
    if (!Number.isNaN(dt.getTime())) {
      const prevYmd = hktParts(dt.getTime() - 24 * 3600000).ymd;
      sp = activeMtrSpecialHours(prevYmd);
      fromPrevDay = Boolean(sp);
    }
  }
  if (!sp && liveTdOvernightNotice && Date.now() - liveTdOvernightNotice.at < 30 * 60000) {
    return {
      labelTc: liveTdOvernightNotice.titleTc,
      overnight: true,
      excludeLines: ["AEL", "DRL"],
      liveNow: true,
      titleTc: liveTdOvernightNotice.titleTc,
      detailTc: liveTdOvernightNotice.detailTc,
      source: "TD",
    };
  }
  if (!sp?.overnight) return null;
  // Don't show next night's notice before 06:00 unless continuing from yesterday's overnight
  if (!fromPrevDay && mins < 360) return null;
  const liveNow = fromPrevDay || mins >= 22 * 60;
  return {
    ...sp,
    liveNow,
    titleTc: liveNow ? `${sp.labelTc}進行中` : `今晚提供${sp.labelTc}`,
    detailTc: "市區路綫通宵行駛；機場快綫、迪士尼綫及過境羅湖／落馬洲維持正常尾班時間。",
  };
}

export function isEarlyBirdWindow(nowParts = hktNow(), exitCode = "") {
  if (!mtrStore.earlyBirdSet.has(exitCode)) return false;
  if (nowParts.weekdayMon0 > 4 || HK_HOLIDAYS.has(nowParts.ymd)) return false;
  return nowParts.minutes >= 435 && nowParts.minutes <= 495; // 07:15 - 08:15
}

// Compute official Octopus fare for a journey with active fareType ("adult" | "child" | "elderly" | "joyyou")
// plus automatic Early Bird 35% off & declarative Promo overrides.
export function mtrJourneyFare(fromCode, toCode, fareType = "adult", opts = {}) {
  const nowParts = opts.nowParts || hktNow();
  const a = mtrStation(fromCode), b = mtrStation(toCode);
  if (!a || !b || a.idx === b.idx) return null;
  const isAel = (a.lines.includes("AEL") && a.lines.length === 1) || (b.lines.includes("AEL") && b.lines.length === 1) || opts.usesAel;
  const isCrossBorder = a.crossBorder || b.crossBorder;
  const isRacecourse = a.racecourseOnly || b.racecourseOnly;

  const kind = fareType === "child" ? "chd" : fareType === "elderly" ? "eld" : fareType === "joyyou" ? "joy" : "adt";
  const baseFare = rawMtrFare(fromCode, toCode, kind);
  if (baseFare == null) return null;

  let fare = baseFare;
  let promoLabel = "";
  let originalFare = null;
  const promo = activeMtrPromo(nowParts.ymd);
  const excl = new Set(promo?.exclude || []);
  const promoAllowed = promo
    && !(isAel && excl.has("AEL"))
    && !(isCrossBorder && (excl.has("LOW") || excl.has("LMC")))
    && !(isRacecourse && excl.has("RAC"));

  if (promoAllowed) {
    if (promo.kind === "free") {
      originalFare = baseFare;
      fare = 0;
      promoLabel = promo.labelTc || "免費乘車日";
    } else if (promo.kind === "half") {
      originalFare = baseFare;
      fare = Math.round(baseFare * 5) / 10;
      promoLabel = promo.labelTc || "感謝日半價";
    }
  } else if (fareType === "adult" && !isAel && !isCrossBorder && !isRacecourse && isEarlyBirdWindow(nowParts, toCode)) {
    originalFare = baseFare;
    fare = Math.round(baseFare * 6.5) / 10;
    promoLabel = "早晨折扣 65 折（07:15–08:15 出閘）";
  }

  return {
    fare,
    baseFare,
    originalFare,
    promoLabel,
    isAel,
    isCrossBorder,
    isRacecourse,
    noTwoDollar: Boolean(isAel || isCrossBorder || isRacecourse),
  };
}

// Compute East Rail Line First Class (東鐵綫頭等) total fare from the exact EAL segment (ealFrom -> ealTo).
// Under HKSAR $2 / 20% scheme, First Class is excluded: Elderly 65+ pays concessionary (half) EAL premium,
// JoyYou 60-64 pays adult EAL premium, Adult pays adult EAL premium, Child pays child EAL premium.
export function mtrFirstClassFare(originCode, destCode, ealFromCode, ealToCode, fareType = "adult", opts = {}) {
  const std = mtrJourneyFare(originCode, destCode, fareType, opts);
  if (!std || !ealFromCode || !ealToCode || ealFromCode === ealToCode) return null;
  const premKind = fareType === "child" || fareType === "elderly" ? "chd" : "adt";
  const premium = rawMtrFare(ealFromCode, ealToCode, premKind);
  if (premium == null) return null;
  return {
    standardFare: std.fare,
    premium,
    totalFare: Math.round((std.fare + premium) * 10) / 10,
    ealFromCode,
    ealToCode,
    ealFromTc: mtrStation(ealFromCode)?.tc || ealFromCode,
    ealToTc: mtrStation(ealToCode)?.tc || ealToCode,
    noteTc: fareType === "elderly" || fareType === "joyyou"
      ? "頭等額外費不適用 $2 優惠（需於月台頭等核准器拍卡）"
      : "上車前請於東鐵綫月台「頭等核准器」拍卡（第 4／6 卡）",
  };
}

// ---- Live Next Train API (rt.data.gov.hk CORS: *) ----
function parseMtrIso(s) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(String(s || "").trim());
  return m ? `${m[1]}T${m[2]}+08:00` : null;
}

export function parseMtrSchedule(raw, lineCode, staCode, nowMs = Date.now()) {
  const lc = String(lineCode || "").toUpperCase();
  const sc = String(staCode || "").toUpperCase();
  if (!raw || typeof raw !== "object") return null;
  const suspended = Number(raw.status) === 0;
  const isdelay = String(raw.isdelay || "").toUpperCase() === "Y";
  const statusMsg = String(raw.message || "").trim();
  const statusUrl = String(raw.url || "").trim();
  const bucket = raw.data?.[`${lc}-${sc}`] || {};

  const parseDir = (arr) => {
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const t of arr) {
      if (String(t?.valid || "Y").toUpperCase() === "N") continue;
      const dest = String(t?.dest || "").trim().toUpperCase();
      const ttntNum = parseInt(t?.ttnt, 10);
      const iso = parseMtrIso(t?.time) || (Number.isFinite(ttntNum) ? new Date(nowMs + Math.max(0, ttntNum) * 60000).toISOString() : null);
      if (!iso) continue;
      const routeTag = String(t?.route || "").trim().toUpperCase();
      out.push({
        seq: parseInt(t?.seq, 10) || out.length + 1,
        plat: String(t?.plat || "").trim(),
        dest,
        destTc: mtrStation(dest)?.tc || dest,
        time: String(t?.time || ""),
        iso,
        ttnt: Number.isFinite(ttntNum) ? Math.max(0, ttntNum) : Math.max(0, Math.round((Date.parse(iso) - nowMs) / 60000)),
        timeType: String(t?.timeType || "A").toUpperCase(),
        route: routeTag,
        viaRacecourse: routeTag === "RAC",
      });
    }
    return out.sort((a, b) => a.iso.localeCompare(b.iso));
  };

  const UP = parseDir(bucket.UP);
  const DOWN = parseDir(bucket.DOWN);
  const res = {
    ok: true,
    lineCode: lc,
    staCode: sc,
    sysTime: String(raw.sys_time || bucket.curr_time || ""),
    isdelay,
    suspended,
    statusMsg,
    statusUrl,
    UP,
    DOWN,
    hasRacecourse: UP.some((t) => t.viaRacecourse) || DOWN.some((t) => t.viaRacecourse),
  };
  liveLineFlags.set(lc, { at: nowMs, isdelay, suspended, message: statusMsg, url: statusUrl });
  return res;
}

export function fetchMtrSchedule(lineCode, staCode) {
  const lc = String(lineCode || "").toUpperCase();
  const sc = String(staCode || "").toUpperCase();
  const key = `${lc}|${sc}`;
  const hit = scheduleCache.get(key);
  if (hit && Date.now() - hit.at < 15000) return hit.promise;
  const promise = fetchJson(
    `${MTR_SCHEDULE_URL}?line=${encodeURIComponent(lc)}&sta=${encodeURIComponent(sc)}&lang=TC`,
    7500,
  )
    .then((raw) => {
      const parsed = parseMtrSchedule(raw, lc, sc, Date.now());
      if (parsed) staleSchedule.set(key, { at: Date.now(), data: parsed });
      return parsed;
    })
    .catch(() => {
      scheduleCache.delete(key);
      const stale = staleSchedule.get(key);
      if (stale && Date.now() - stale.at <= 20 * 60000) {
        return { ...stale.data, stale: true, staleMin: Math.max(1, Math.round((Date.now() - stale.at) / 60000)) };
      }
      return null;
    });
  scheduleCache.set(key, { at: Date.now(), promise });
  return promise;
}

// ---- 3-Layer Official Incident Status ----
// Layer 1: Optional Cloudflare Worker /api/v1/mtr-status (ryg_line_status.json)
// Layer 2: Live isdelay / status===0 flags from getSchedule.php
// Layer 3: TD trafficnews.xml rail incident & free shuttle bus notices
export async function fetchMtrStatus() {
  if (rygCache && Date.now() - rygCache.at < 60000) return rygCache.map;
  const map = new Map();

  // Layer 1 (graceful silent skip if worker route not deployed yet)
  if (TRAM_ETA_PROXY_URL) {
    try {
      const raw = await fetchJson(`${TRAM_ETA_PROXY_URL}${MTR_STATUS_PROXY_PATH}`, 3500);
      const list = Array.isArray(raw?.data) ? raw.data : Array.isArray(raw) ? raw : [];
      for (const item of list) {
        const lc = String(item?.line_code || item?.line || "").trim().toUpperCase();
        if (!lc || !mtrStore.lines[lc]) continue;
        const st = String(item?.status || "green").toLowerCase();
        if (st !== "green") {
          const msg = String(item?.message_tc || item?.message || item?.title_tc || "").trim();
          map.set(lc, {
            severity: st === "red" ? "red" : "yellow",
            label: st === "red" ? "暫停服務" : "列車延誤",
            message: msg || (st === "red" ? "此綫部分或全綫服務受阻" : "此綫車程可能較平常長"),
            source: "MTR",
          });
        }
      }
    } catch { /* non-fatal */ }
  }

  // Layer 2: Live getSchedule.php flags seen in last 10 min
  const nowMs = Date.now();
  for (const [lc, info] of liveLineFlags.entries()) {
    if (nowMs - info.at > 10 * 60000) continue;
    if (info.suspended) {
      map.set(lc, { severity: "red", label: "暫停服務", message: info.message || "此綫現時暫停服務", source: "MTR" });
    } else if (info.isdelay && !map.has(lc)) {
      map.set(lc, { severity: "yellow", label: "列車延誤", message: info.message || "列車服務受阻／班次延誤", source: "MTR" });
    }
  }

  // Layer 3: TD trafficnews.xml cross-check (also detects ad-hoc MTR overnight / extended service notices)
  try {
    const news = await fetchTrafficNews();
    let foundTdOvernight = null;
    for (const item of news || []) {
      const body = [item?.headingTc, item?.detailTc, item?.contentTc].filter(Boolean).join(" · ");
      if (!/港鐵|鐵路|東鐵|屯馬|荃灣|港島|觀塘|將軍澳|東涌|南港島|機場快|迪士尼/.test(body)) continue;
      if (/通宵服務|通宵行駛|通宵列車|延長服務時間/.test(body)) {
        foundTdOvernight = {
          at: Date.now(),
          titleTc: "港鐵特別通宵／延長服務（運輸署消息）",
          detailTc: body.slice(0, 140),
        };
        continue;
      }
      for (const lc of MTR_LINE_ORDER) {
        const lm = mtrStore.lines[lc];
        if (!lm) continue;
        const baseName = lm.tc.replace(/[綫線]$/, "");
        if (body.includes(baseName)) {
          const prev = map.get(lc);
          if (!prev) {
            const isSevere = /暫停|停駛|關閉|服務受阻|接駁巴士/.test(body);
            map.set(lc, {
              severity: isSevere ? "red" : "yellow",
              label: isSevere ? "服務受阻" : "特別消息",
              message: body.slice(0, 120),
              source: "TD",
            });
          } else if (!prev.message.includes(body.slice(0, 20))) {
            prev.tdNote = body.slice(0, 120);
          }
        }
      }
    }
    liveTdOvernightNotice = foundTdOvernight;
  } catch { /* non-fatal */ }

  rygCache = { at: Date.now(), map };
  return map;
}

// ---- Hybrid First/Last Train, 尾班行駛中, Cross-Border LOW/LMC & Overnight Status ----
export function mtrLineServiceStatus(lineCode, nowParts = hktNow(), liveInfo = null, closingWindowMin = 45) {
  const lm = mtrLine(lineCode);
  if (!lm) return { state: "running", firstMin: null, lastMin: null, finishMin: null, minsLeft: null };
  const mins = nowParts.minutes;
  const curMin = mins < 270 ? mins + 1440 : mins;

  const firsts = Object.values(lm.first || {}).map(parseClockMin).filter((x) => x != null);
  const lasts = [lm.last?.UT, lm.last?.DT].map(parseClockMin).filter((x) => x != null);
  const firstMin = firsts.length ? Math.min(...firsts) : 360;
  const lastMin = lasts.length ? Math.max(...lasts) : 1470;
  const rideSpan = mtrLineTotalRideMin(lineCode, "UT");
  const finishMin = lastMin + rideSpan;

  // Check declared overnight special service (e.g. 24/12, 31/12) from 22:00 through 04:30 next morning
  const sp = activeMtrSpecialHours(nowParts.ymd);
  let ymdPrev = null;
  if (nowParts.minutes < 270 && nowParts.ymd) {
    const dt = new Date(`${nowParts.ymd}T12:00:00+08:00`);
    if (!Number.isNaN(dt.getTime())) ymdPrev = hktParts(dt.getTime() - 24 * 3600000).ymd;
  }
  const spActive = sp || (ymdPrev ? activeMtrSpecialHours(ymdPrev) : null);
  if (spActive?.overnight && !(spActive.excludeLines || []).includes(lineCode)) {
    if (curMin >= 22 * 60 || mins < 270) {
      return { state: "overnight", firstMin, lastMin, finishMin, minsLeft: null, label: spActive.labelTc || "通宵服務進行中" };
    }
  }

  // Live override: if getSchedule.php is actively returning trains after regular closing -> overnight/extended service!
  if (liveInfo?.hasLiveTrains && curMin > finishMin) {
    return { state: "overnight", firstMin, lastMin, finishMin, minsLeft: null, label: "通宵／延長服務進行中（實時班次）" };
  }

  if (mins >= 270 && mins < firstMin) {
    return { state: "not_started", firstMin, lastMin, finishMin, minsLeft: null };
  }
  if (curMin <= lastMin) {
    const minsLeft = lastMin - curMin;
    return { state: minsLeft <= closingWindowMin ? "closing" : "running", firstMin, lastMin, finishMin, minsLeft };
  }
  if (curMin <= finishMin) {
    return { state: "in_transit", firstMin, lastMin, finishMin, minsLeft: finishMin - curMin };
  }
  return { state: "ended", firstMin, lastMin, finishMin, minsLeft: 0 };
}

// Track East Rail Line cross-border branches (LMC 落馬洲 ~21:35 from ADM, LOW 羅湖 ~23:01 from ADM) independently
export function mtrCrossBorderStatus(staCode, nowParts = hktNow(), upTrains = null) {
  const lm = mtrLine("EAL");
  if (!lm) return [];
  const off = mtrLineRideOffset("EAL", "UT", staCode);
  const mins = nowParts.minutes;
  const curMin = mins < 270 ? mins + 1440 : mins;
  const branches = [
    { dest: "LMC", tc: "落馬洲", closeTc: "福田口岸 22:30 關閉", baseLast: parseClockMin(lm.last?.["LMC-UT"] || "21:35") },
    { dest: "LOW", tc: "羅湖", closeTc: "羅湖口岸 00:00 關閉", baseLast: parseClockMin(lm.last?.["LOW-UT"] || "23:01") },
  ];
  const out = [];
  for (const b of branches) {
    if (b.baseLast == null) continue;
    const staLast = b.baseLast + off;
    const liveHas = Array.isArray(upTrains) ? upTrains.some((t) => t.dest === b.dest) : null;
    if (curMin < staLast - 45) continue;
    if (curMin <= staLast + 5) {
      const minsLeft = Math.max(0, Math.round(staLast - curMin));
      out.push({
        dest: b.dest,
        tc: b.tc,
        state: "closing",
        lastMin: staLast,
        minsLeft,
        closeTc: b.closeTc,
        text: `🛂 往${b.tc}尾班車約 ${fmtMin(staLast)} 開出${minsLeft > 0 ? `（仲有 ${minsLeft} 分鐘）` : "（即將開出）"} · ${b.closeTc}`,
      });
    } else if (!liveHas) {
      out.push({
        dest: b.dest,
        tc: b.tc,
        state: "ended",
        lastMin: staLast,
        minsLeft: 0,
        closeTc: b.closeTc,
        text: `🛂 今日往${b.tc}過境尾班車（約 ${fmtMin(staLast)}）已過 · 可改經皇崗（24小時）或港珠澳大橋口岸`,
      });
    }
  }
  return out;
}

// Annotate live train rows with hybrid First/Last Train, Cross-Border Last Train & Racecourse flags
export function annotateMtrTrains(trains, lineCode, staCode, dir, nowParts = hktNow()) {
  if (!Array.isArray(trains) || !trains.length) return [];
  const lm = mtrLine(lineCode);
  const dirKey = dir === "DOWN" ? "DT" : "UT";
  const off = mtrLineRideOffset(lineCode, dirKey, staCode);
  const firstBase = parseClockMin(lm?.first?.[dirKey]);
  const lastBase = parseClockMin(lm?.last?.[dirKey]);
  const lowLast = lineCode === "EAL" && dir === "UP" ? parseClockMin(lm?.last?.["LOW-UT"]) : null;
  const lmcLast = lineCode === "EAL" && dir === "UP" ? parseClockMin(lm?.last?.["LMC-UT"]) : null;

  const stStatus = mtrLineServiceStatus(lineCode, nowParts, { hasLiveTrains: false });
  const isOvernight = stStatus.state === "overnight";

  const out = trains.map((t) => {
    const tp = hktParts(Date.parse(t.iso));
    const tMin = tp.minutes < 270 ? tp.minutes + 1440 : tp.minutes;
    const isFirst = firstBase != null && Math.abs(tMin - (firstBase + off)) <= 6;
    let isLast = false;
    let isBorderLast = false;
    if (!isOvernight && lastBase != null && Math.abs(tMin - (lastBase + off)) <= 8) {
      isLast = true;
    }
    if (lineCode === "EAL" && dir === "UP") {
      if (t.dest === "LMC" && lmcLast != null && Math.abs(tMin - (lmcLast + off)) <= 8) isBorderLast = true;
      if (t.dest === "LOW" && lowLast != null && Math.abs(tMin - (lowLast + off)) <= 8) isBorderLast = true;
    }
    return { ...t, isFirst, isLast, isBorderLast };
  });

  // Also if trains taper to 1 near regular closing time (within 15m of lastBase + off), tag that final train
  if (!isOvernight && out.length === 1 && lastBase != null) {
    const tp = hktParts(Date.parse(out[0].iso));
    const tMin = tp.minutes < 270 ? tp.minutes + 1440 : tp.minutes;
    if (Math.abs(tMin - (lastBase + off)) <= 15) out[0].isLast = true;
  }
  return out;
}
