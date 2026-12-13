#!/usr/bin/env node
// hk-bus data builder (v2.5) — runs in GitHub Actions, never in a browser.
//
// Fetches the official KMB / Citybus / NLB open-data feeds server-side,
// merges fresh routes/sequences over the existing index (fares, service
// patterns and headway bands stay from the base, exactly like the
// website's in-browser 更新資料 rebuild — the merge code below is the
// same logic), and writes data.json beside index.html. The website's
// 更新資料 button reads that same-origin data.json first, so a phone
// never has to fight the KMB bulk feeds' browser blocking again.
//
// Base data: data.json when it exists and is newer than the snapshot
// embedded in index.html, otherwise the embedded snapshot. That way new
// stops/routes accumulate day by day, and replacing index.html with a
// newer release still wins. Public open data only; no secrets, no
// account access. Exit code is non-zero when nothing could be updated
// or validation fails, so the workflow keeps the previous data.json.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const INDEX_HTML = join(ROOT, "index.html");
const DATA_JSON = join(ROOT, "data.json");

const fold = (s) => String(s || "").replace(/巿/g, "市").replace(/滙/g, "匯").replace(/栢/g, "柏").replace(/綫/g, "線").replace(/衞/g, "衛");
const flat = (s) => fold(s).replace(/[\s·,，、()（）\-]/g, "").toUpperCase();
function cleanName(s) {
  return String(s || "").replace(/\s*\/?\s*<br\s*\/?>\s*/gi, " - ").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
}
function haversineM(aLat, aLng, bLat, bLng) {
  const R = 6371000, dLat = (bLat - aLat) * Math.PI / 180, dLng = (bLng - aLng) * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
async function fetchJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { "user-agent": "hk-bus-data-builder (GitHub Actions; official open data)" } });
    if (!res.ok) throw new Error(String(res.status));
    return await res.json();
  } finally { clearTimeout(t); }
}
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}
function validDataShape(d) {
  return d && Array.isArray(d.routes) && d.routes.length >= 1500
    && Array.isArray(d.stops) && d.stops.length >= 6000
    && Array.isArray(d.groups) && d.groups.length >= 2000
    && Array.isArray(d.routeStops) && d.routeStops.length === d.routes.length
    && Array.isArray(d.strings) && Array.isArray(d.cos) && Array.isArray(d.places);
}
const feedSleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchFeed(nameTc, url, timeoutMs, retries = 4) {
  let last = "網絡錯誤";
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await feedSleep(Math.min(1200 * 2 ** (attempt - 1), 12000) + Math.random() * 750);
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const res = await fetch(url, { signal: ctrl.signal, headers: { "user-agent": "hk-bus-data-builder (GitHub Actions; official open data)" } });
        if (!res.ok) { last = `HTTP ${res.status}`; continue; }
        return await res.json();
      } finally { clearTimeout(t); }
    } catch (e) {
      last = e && e.name === "AbortError" ? "逾時" : "網絡錯誤";
    }
  }
  const err = new Error(`${nameTc}下載失敗（${last}）`);
  err.statusLabel = last;
  throw err;
}

async function rebuildDataFromOfficial(baseData, onProgress) {
  const base = JSON.parse(JSON.stringify(baseData));
  const strings = base.strings;
  const stringIdx = new Map(strings.map((x, i) => [x, i]));
  const S = (x) => {
    const v = String(x ?? "");
    if (!stringIdx.has(v)) { stringIdx.set(v, strings.length); strings.push(v); }
    return stringIdx.get(v);
  };
  const cos = base.cos;
  const stops = base.stops;
  const stopIdxByKey = new Map(stops.map((st, i) => [`${cos[st[0]]}|${st[1]}`, i]));
  const newStopIdxs = [];
  const ensureStop = (co, stopId, nameTc, nameEn, lat, lng) => {
    const key = `${co}|${stopId}`;
    const existing = stopIdxByKey.get(key);
    if (existing != null) {
      const st = stops[existing];
      if (nameTc) st[2] = S(cleanName(nameTc));
      if (nameEn) st[3] = S(cleanName(nameEn));
      if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0) { st[4] = Math.round(lat * 1e6) / 1e6; st[5] = Math.round(lng * 1e6) / 1e6; }
      return existing;
    }
    const idx = stops.length;
    stops.push([cos.indexOf(co), String(stopId), S(cleanName(nameTc)), S(cleanName(nameEn)),
      Math.round((lat || 0) * 1e6) / 1e6, Math.round((lng || 0) * 1e6) / 1e6]);
    stopIdxByKey.set(key, idx);
    newStopIdxs.push(idx);
    return idx;
  };
  const routes = base.routes;
  const routeStops = base.routeStops;
  const nlbFares = base.nlbFares || {};
  const routeBySrcDir = new Map(routes.map((r, i) => [`${r[14]}|${r[3]}|${r[4]}|${r[5]}`, i]));
  const routeByKey = new Map(routes.map((r, i) => [r[0], i]));
  let addedRoutes = 0, updatedSeqs = 0;

  const partial = [];
  const failures = [];
  const feedReason = (e) => (e && e.statusLabel) || "網絡錯誤";
  const incomplete = (nameTc) => {
    const err = new Error(`${nameTc}下載失敗（資料不完整）`);
    err.statusLabel = "資料不完整";
    return err;
  };

  // KMB stage 1: route list (termini + brand-new directions). Failure
  // is partial only — sequences below still refresh for known routes.
  let kmbRoutes = [];
  onProgress("下載九巴／龍運路線資料中…");
  try {
    const raw = await fetchFeed("九巴路線資料", "https://data.etabus.gov.hk/v1/transport/kmb/route", 60000);
    kmbRoutes = raw?.data || [];
    if (kmbRoutes.length < 1000) throw incomplete("九巴路線資料");
  } catch (e) {
    kmbRoutes = [];
    failures.push(e.message);
    partial.push(`九巴路線資料未能更新（${feedReason(e)}，沿用現有九巴路線）`);
  }

  // KMB stage 2: route-stop sequences. There is deliberately NO bulk
  // stop download (v2.4): snapshot/cache stops are reused and only
  // unknown ids in these sequences are fetched individually below.
  // Failure is partial only — termini above still refresh, existing
  // sequences stay, brand-new directions wait for a later update.
  let kmbRouteStops = [];
  onProgress("下載九巴／龍運站序資料中…");
  try {
    const raw = await fetchFeed("九巴站序資料", "https://data.etabus.gov.hk/v1/transport/kmb/route-stop", 90000);
    kmbRouteStops = raw?.data || [];
    if (kmbRouteStops.length < 20000) throw incomplete("九巴站序資料");
  } catch (e) {
    kmbRouteStops = [];
    failures.push(e.message);
    partial.push(`九巴站序資料未能更新（${feedReason(e)}，沿用現有九巴站序，新增路線方向未加入）`);
  }
  const kmbSeq = new Map();
  for (const rs of kmbRouteStops) {
    const k = `${rs.route}|${rs.bound}|${rs.service_type}`;
    if (!kmbSeq.has(k)) kmbSeq.set(k, []);
    kmbSeq.get(k).push([parseInt(rs.seq, 10) || 0, String(rs.stop)]);
  }
  // Directions to apply: the fresh route list when it downloaded,
  // otherwise every known KMB-namespace direction (sequence refresh).
  const kmbEntries = kmbRoutes.length
    ? kmbRoutes.map((e) => ({
        route: e.route, bound: e.bound, serviceType: e.service_type,
        origTc: e.orig_tc, origEn: e.orig_en, destTc: e.dest_tc, destEn: e.dest_en,
        fromFeed: true,
      }))
    : routes.filter((r) => r[14] === "kmb").map((r) => ({
        route: r[3], bound: r[4], serviceType: r[5], fromFeed: false,
      }));
  const kmbSeqIds = (e) => (kmbSeq.get(`${e.route}|${e.bound}|${e.serviceType}`) || [])
    .slice().sort((a, b) => a[0] - b[0]).map(([, stopId]) => stopId);

  // Unknown KMB stops (new poles since the snapshot): fetch each one
  // individually from the official per-stop endpoint. A stop that
  // still fails blocks only the sequences containing it (below).
  const kmbUnknownIds = new Set();
  if (kmbRouteStops.length) {
    for (const e of kmbEntries) {
      for (const stopId of kmbSeqIds(e)) {
        if (!stopIdxByKey.has(`KMB|${stopId}`)) kmbUnknownIds.add(stopId);
      }
    }
  }
  let kmbUnknownFetched = 0, kmbUnknownFailed = 0;
  if (kmbUnknownIds.size) {
    onProgress(`補充九巴新車站資料中（${kmbUnknownIds.size} 個）…`);
    await mapLimit([...kmbUnknownIds], 6, async (stopId) => {
      try {
        const raw = await fetchFeed("九巴新車站資料",
          `https://data.etabus.gov.hk/v1/transport/kmb/stop/${encodeURIComponent(stopId)}`, 15000, 2);
        const d = raw?.data;
        const lat = parseFloat(d?.lat), lng = parseFloat(d?.long);
        if (!d || String(d.stop) !== stopId || !d.name_tc || !Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0) {
          throw incomplete("九巴新車站資料");
        }
        ensureStop("KMB", stopId, d.name_tc, d.name_en, lat, lng);
        kmbUnknownFetched++;
      } catch { kmbUnknownFailed++; }
    });
  }

  let kmbSeqUpdated = 0, kmbDeferredNew = 0;
  for (const e of kmbEntries) {
    const dirKey = `kmb|${e.route}|${e.bound}|${e.serviceType}`;
    let ri = routeBySrcDir.get(dirKey);
    const seqIds = kmbRouteStops.length ? kmbSeqIds(e) : [];
    // A sequence is applied only complete: every stop resolved.
    // Filtering an unresolved stop out would silently shift the
    // sequence, so the existing sequence (or no new route) stays.
    const seqComplete = seqIds.length >= 2 && seqIds.every((id) => stopIdxByKey.has(`KMB|${id}`));
    if (ri == null) {
      if (!seqComplete) { kmbDeferredNew++; continue; }
      ri = routes.length;
      routes.push([`KMB|${e.route}|${e.bound}|${e.serviceType}`, "KMB", "KMB", e.route, e.bound,
        parseInt(e.serviceType, 10) || 1, cleanName(e.origTc), cleanName(e.origEn),
        cleanName(e.destTc), cleanName(e.destEn), null, null, null, "", "kmb", null, null, ""]);
      routeStops.push([]);
      routeBySrcDir.set(dirKey, ri);
      addedRoutes++;
    } else if (e.fromFeed) {
      routes[ri][6] = cleanName(e.origTc) || routes[ri][6];
      routes[ri][7] = cleanName(e.origEn) || routes[ri][7];
      routes[ri][8] = cleanName(e.destTc) || routes[ri][8];
      routes[ri][9] = cleanName(e.destEn) || routes[ri][9];
    }
    if (seqComplete) {
      routeStops[ri] = seqIds.map((id) => stopIdxByKey.get(`KMB|${id}`));
      updatedSeqs++;
      kmbSeqUpdated++;
    }
  }
  if (kmbUnknownFailed > 0) {
    partial.push(`九巴 ${kmbUnknownFailed} 個新車站資料未能下載（相關站序沿用現有資料，新增路線方向未加入）`);
  } else if (kmbDeferredNew > 0 && kmbRouteStops.length) {
    partial.push(`九巴 ${kmbDeferredNew} 條新增路線方向未有完整站序，未加入`);
  }

  // NLB is independent: a failed list degrades to a partial update
  // (snapshot NLB data kept), never an aborted update.
  let nlbRoutes = [];
  try {
    const nlbRaw = await fetchFeed("嶼巴路線資料", "https://rt.data.gov.hk/v2/transport/nlb/route.php?action=list", 30000, 2);
    nlbRoutes = nlbRaw?.routes || [];
    if (nlbRoutes.length < 30) throw incomplete("嶼巴路線資料");
  } catch (e) {
    nlbRoutes = [];
    failures.push(e.message);
    partial.push(`嶼巴資料未能更新（${feedReason(e)}，沿用現有嶼巴資料）`);
  }

  if (nlbRoutes.length) onProgress("下載嶼巴路線、車站資料中…");
  let nlbFailed = 0, nlbUpdated = 0;
  await mapLimit(nlbRoutes, 12, async (r) => {
    let raw;
    try {
      raw = await fetchFeed("嶼巴車站資料", `https://rt.data.gov.hk/v2/transport/nlb/stop.php?action=list&routeId=${r.routeId}`, 30000, 2);
    } catch { nlbFailed++; return; }
    const list = raw?.stops || [];
    if (list.length < 2) { nlbFailed++; return; }
    const key = `NLB|${r.routeNo}|R${r.routeId}|1`;
    let ri = routeByKey.get(key);
    const seq = list.map((st) => ensureStop("NLB", String(st.stopId), st.stopName_c, st.stopName_e,
      parseFloat(st.latitude), parseFloat(st.longitude)));
    const fares = list.map((st) => { const f = parseFloat(st.fare); return Number.isFinite(f) && f > 0 ? f : null; });
    if (ri == null) {
      ri = routes.length;
      const nameParts = String(r.routeName_c || "").split(">").map((x) => x.trim());
      const namePartsEn = String(r.routeName_e || "").split(">").map((x) => x.trim());
      routes.push([key, "NLB", "NLB", r.routeNo, "O", 1,
        nameParts[0] || "", namePartsEn[0] || "", nameParts[1] || "", namePartsEn[1] || "",
        fares[0], parseFloat(list[0]?.fareHoliday) || null, null, "", "nlb", null, null, ""]);
      routeStops.push([]);
      routeByKey.set(key, ri);
      addedRoutes++;
    }
    routeStops[ri] = seq;
    nlbFares[ri] = fares;
    updatedSeqs++;
    nlbUpdated++;
  });
  if (nlbRoutes.length && nlbFailed > 0) {
    partial.push(`嶼巴 ${nlbFailed} 條路線未能更新（沿用現有資料）`);
  }

  onProgress("更新城巴站序中…");
  const ctbIdxs = routes.map((r, i) => (r[14] === "ctb" ? i : -1)).filter((i) => i >= 0);
  const ctbNewStopIds = new Set();
  const ctbSeqs = new Map();
  await mapLimit(ctbIdxs, 12, async (ri) => {
    const r = routes[ri];
    try {
      const raw = await fetchFeed("城巴站序資料",
        `https://rt.data.gov.hk/v2/transport/citybus/route-stop/CTB/${encodeURIComponent(r[3])}/${r[4] === "I" ? "inbound" : "outbound"}`,
        20000, 1,
      );
      const list = (raw?.data || []).slice().sort((a, b) => a.seq - b.seq);
      if (list.length < 2) return;
      ctbSeqs.set(ri, list.map((x) => String(x.stop)));
      for (const x of list) if (!stopIdxByKey.has(`CTB|${x.stop}`)) ctbNewStopIds.add(String(x.stop));
    } catch { /* keep snapshot sequence for this direction */ }
  });
  if (ctbSeqs.size < ctbIdxs.length * 0.8) {
    partial.push("城巴站序未能完全更新（沿用現有城巴站序）");
  }
  if (ctbSeqs.size === 0) failures.push("城巴站序資料下載失敗");
  await mapLimit([...ctbNewStopIds], 12, async (stopId) => {
    try {
      const raw = await fetchJson(`https://rt.data.gov.hk/v2/transport/citybus/stop/${stopId}`, 15000);
      const d = raw?.data;
      if (d) ensureStop("CTB", stopId, d.name_tc, d.name_en, parseFloat(d.lat), parseFloat(d.long));
    } catch { /* sequence filter below drops unknown stops */ }
  });
  let ctbUpdated = 0;
  for (const [ri, ids] of ctbSeqs) {
    const seq = ids.map((id) => stopIdxByKey.get(`CTB|${id}`)).filter((x) => x != null);
    if (seq.length >= 2 && seq.length >= ids.length - 1) { routeStops[ri] = seq; updatedSeqs++; ctbUpdated++; }
  }

  // Partial is honest only when something actually refreshed. If no
  // stage succeeded at all, abort so the timestamp never moves on
  // stale data and the current snapshot/cache stays untouched.
  const anyUpdated = kmbRoutes.length > 0 || kmbSeqUpdated > 0 || nlbUpdated > 0 || ctbUpdated > 0;
  if (!anyUpdated) {
    throw new Error(`所有官方數據源暫時未能下載（${failures.join("；") || "網絡錯誤"}）`);
  }

  // New stops join a same-name group within 80 m, else their own group.
  const groups = base.groups;
  const groupByName = new Map();
  groups.forEach((g, gi) => {
    const k = flat(strings[g[0]]);
    if (!groupByName.has(k)) groupByName.set(k, []);
    groupByName.get(k).push(gi);
  });
  for (const si of newStopIdxs) {
    const st = stops[si];
    const candidates = groupByName.get(flat(strings[st[2]])) || [];
    let joined = false;
    for (const gi of candidates) {
      const g = groups[gi];
      if (haversineM(st[4], st[5], g[5], g[6]) <= 80) {
        g[4].push(si);
        const cosSet = new Set(g[3].split("+"));
        cosSet.add(cos[st[0]]);
        g[3] = [...cosSet].join("+");
        joined = true;
        break;
      }
    }
    if (!joined) {
      groups.push([st[2], st[3], -1, cos[st[0]], [si], st[4], st[5]]);
      const k = flat(strings[st[2]]);
      if (!groupByName.has(k)) groupByName.set(k, []);
      groupByName.get(k).push(groups.length - 1);
    }
  }

  const withSeq = routeStops.filter((x) => x && x.length >= 2).length;
  const partialNote = partial.length ? `部分更新：${partial.join("；")}` : "";
  const next = {
    builtAt: new Date().toISOString(),
    partialNote,
    fareSnapshotDate: base.fareSnapshotDate,
    cos, strings, masks: base.masks, stops, routes, routeStops,
    nlbFares, groups, places: base.places,
  };
  if (!validDataShape(next) || withSeq < routes.length * 0.95) throw new Error("更新後資料驗證失敗");
  return { data: next, addedRoutes, updatedSeqs, routeCount: routes.length, stopCount: stops.length, partialNote, kmbSeqUpdated, kmbUnknownFetched, kmbUnknownFailed, nlbUpdated, ctbUpdated };
}

function embeddedSnapshot() {
  const html = readFileSync(INDEX_HTML, "utf8");
  const m = html.match(/const DATA = (\{.*?\});\n<\/script>/s);
  if (!m) throw new Error("embedded DATA not found in index.html");
  return JSON.parse(m[1]);
}

function existingDataJson() {
  if (!existsSync(DATA_JSON)) return null;
  try {
    const d = JSON.parse(readFileSync(DATA_JSON, "utf8"));
    return validDataShape(d) && d.builtAt ? d : null;
  } catch { return null; }
}

const snapshot = embeddedSnapshot();
if (!validDataShape(snapshot)) throw new Error("embedded snapshot failed validation");
const previous = existingDataJson();
const base = previous && previous.builtAt > (snapshot.builtAt || "") ? previous : snapshot;
console.log(`base: ${base === previous ? "data.json" : "index.html snapshot"} builtAt=${base.builtAt} routes=${base.routes.length} stops=${base.stops.length}`);

const result = await rebuildDataFromOfficial(base, (t) => console.log(t));
writeFileSync(DATA_JSON, JSON.stringify(result.data));
console.log(`data.json written: builtAt=${result.data.builtAt} routes=${result.routeCount} stops=${result.stopCount} updatedSeqs=${result.updatedSeqs} addedRoutes=${result.addedRoutes}` +
  ` kmbSeq=${result.kmbSeqUpdated} nlb=${result.nlbUpdated} ctb=${result.ctbUpdated}` +
  (result.partialNote ? ` partial: ${result.partialNote}` : " full update"));
