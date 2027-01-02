// Shared official bus data builder (KMB / LWB / NLB / CTB).
// Used by BOTH scripts/build-data.mjs (GitHub Actions) AND src/updater.js (browser fallback),
// eliminating 300+ lines of duplicated logic and preventing drift.
import { cleanName, fetchJson, fetchText, flat, haversineM, mapLimit, sleep, validDataShape } from "./utils.js";

// Parse Transport Department ROUTE_BUS.xml into structured route fare & journey-time entries.
export function parseTdRouteXml(xml) {
  const genMatch = /generated="(\d{4}-\d{2}-\d{2})/.exec(xml || "");
  const generatedDate = genMatch ? genMatch[1] : null;
  const tag = (block, name) => {
    const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
    return m ? m[1].trim() : "";
  };
  const entries = [];
  for (const block of String(xml || "").split("<ROUTE>").slice(1)) {
    const route = tag(block, "ROUTE_NAMEC").toUpperCase();
    if (!route) continue;
    const rawCo = tag(block, "COMPANY_CODE").toUpperCase().replace(/NWFB/g, "CTB");
    const cos = [...new Set(rawCo.split(/[+,/]+/).map((s) => s.trim()).filter(Boolean))];
    const fullFare = parseFloat(tag(block, "FULL_FARE"));
    const journeyMin = parseInt(tag(block, "JOURNEY_TIME"), 10);
    entries.push({
      route,
      cos,
      origTc: cleanName(tag(block, "LOC_START_NAMEC")),
      destTc: cleanName(tag(block, "LOC_END_NAMEC")),
      fare: Number.isFinite(fullFare) && fullFare > 0 ? fullFare : null,
      journeyMin: Number.isFinite(journeyMin) && journeyMin > 0 ? journeyMin : null,
      specialType: parseInt(tag(block, "SPECIAL_TYPE"), 10) || 0,
    });
  }
  return { generatedDate, entries };
}

function tdCoMatches(tdCos, routeCo, routeCosStr) {
  if (tdCos.includes(routeCo)) return true;
  const routeCos = String(routeCosStr || "").split("+");
  return routeCos.some((c) => tdCos.includes(c));
}

export function applyTdRouteXml(routes, xml, opts = {}) {
  const refreshExisting = Boolean(opts.refreshExisting);
  const { generatedDate, entries } = parseTdRouteXml(xml);
  const byRoute = new Map();
  for (const e of entries) {
    let list = byRoute.get(e.route);
    if (!list) { list = []; byRoute.set(e.route, list); }
    list.push(e);
  }
  let enrichedFares = 0;
  let updatedFares = 0;
  let enrichedTimes = 0;
  for (const r of routes) {
    const cands = (byRoute.get(String(r[3]).toUpperCase()) || []).filter((e) => tdCoMatches(e.cos, r[1], r[2]));
    if (!cands.length) continue;
    const fOrig = flat(r[6]), fDest = flat(r[8]);
    // Prefer exact start/end terminus match (normal or reverse direction); fallback to regular serviceType (specialType === 0)
    const exactMatch =
      cands.find((e) => flat(e.origTc) === fOrig && flat(e.destTc) === fDest)
      || cands.find((e) => flat(e.origTc) === fDest && flat(e.destTc) === fOrig);
    const match = exactMatch || cands.find((e) => e.specialType === 0) || cands[0];
    if (match.fare != null) {
      if (r[10] == null || r[10] <= 0) {
        r[10] = match.fare;
        enrichedFares++;
      } else if (refreshExisting && exactMatch && r[14] !== "nlb" && r[5] === 1 && Math.abs(r[10] - match.fare) > 0.001) {
        r[10] = match.fare;
        updatedFares++;
      }
    }
    if (match.journeyMin != null) {
      if (r[12] == null || r[12] <= 0) {
        r[12] = match.journeyMin;
        enrichedTimes++;
      } else if (refreshExisting && exactMatch && r[5] === 1 && r[12] !== match.journeyMin) {
        r[12] = match.journeyMin;
        enrichedTimes++;
      }
    }
  }
  // Sibling fallback: if one direction still lacks fare or journeyMin while another direction of same src+route has it
  const bySrcRoute = new Map();
  for (const r of routes) {
    const k = `${r[14]}|${r[3]}`;
    let list = bySrcRoute.get(k);
    if (!list) { list = []; bySrcRoute.set(k, list); }
    list.push(r);
  }
  for (const list of bySrcRoute.values()) {
    const refFare = list.find((x) => x[10] != null && x[10] > 0)?.[10] ?? null;
    const refTime = list.find((x) => x[12] != null && x[12] > 0)?.[12] ?? null;
    for (const r of list) {
      if ((r[10] == null || r[10] <= 0) && refFare != null && r[14] !== "nlb") { r[10] = refFare; enrichedFares++; }
      if ((r[12] == null || r[12] <= 0) && refTime != null) { r[12] = refTime; enrichedTimes++; }
    }
  }
  return { generatedDate, enrichedFares, updatedFares, enrichedTimes };
}

// Lightweight CSV row splitter supporting double-quoted fields (for TD GTFS .txt feeds).
function parseCsvLine(line) {
  const out = [];
  let cur = "", inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseCsvRows(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const headerLine = lines.find((l) => l.trim().length > 0);
  if (!headerLine) return { cols: {}, rows: [] };
  const headers = parseCsvLine(headerLine).map((h) => h.trim());
  const cols = Object.fromEntries(headers.map((h, i) => [h, i]));
  const start = lines.indexOf(headerLine) + 1;
  const rows = [];
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    if (!l || !l.trim()) continue;
    rows.push(parseCsvLine(l));
  }
  return { cols, rows };
}

function parseGtfsTimeMin(s) {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(s || "").trim());
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

// Build compact data.json fareStages { maxSeq, groups: [{ from, to, off: [[fromOff, price], ...] }] }
// from per-onSeq price entries (Map<onSeq, Map<offSeq, price>>).
export function buildCompactFareStages(onMap, maxSeq) {
  if (!onMap || !onMap.size || maxSeq < 2) return null;
  const groups = [];
  for (let onSeq = 1; onSeq < maxSeq; onSeq++) {
    const offs = onMap.get(onSeq);
    if (!offs || !offs.size) return null;
    const sorted = [...offs.entries()].sort((a, b) => a[0] - b[0]);
    const transitions = [];
    for (const [offSeq, price] of sorted) {
      if (offSeq <= onSeq || !Number.isFinite(price) || price <= 0) continue;
      if (!transitions.length || Math.abs(transitions[transitions.length - 1][1] - price) > 0.001) {
        transitions.push([offSeq, price]);
      }
    }
    if (!transitions.length) return null;
    // Normalize first transition to onSeq + 1; merge with previous group when price curve is identical
    const tailSig = transitions.slice(1).map(([s, p]) => `${s}:${p}`).join(",");
    const prev = groups[groups.length - 1];
    const canMerge =
      prev
      && prev.to === onSeq - 1
      && Math.abs(prev.off[0][1] - transitions[0][1]) <= 0.001
      && prev._tailSig === tailSig
      && (transitions.length === 1 || transitions[1][0] > onSeq + 1);
    if (canMerge) {
      prev.to = onSeq;
    } else {
      groups.push({
        from: onSeq,
        to: onSeq,
        off: [[onSeq + 1, transitions[0][1]], ...transitions.slice(1)],
        _tailSig: tailSig,
      });
    }
  }
  return {
    maxSeq,
    groups: groups.map(({ from, to, off }) => ({ from, to, off })),
  };
}

// Apply Transport Department GTFS (pt-headway-en) sectional fares & timetable headways onto data.json routes.
export function applyTdGtfs(routes, routeStops, masks, gtfsTexts) {
  const routesCsv = parseCsvRows(gtfsTexts.routes);
  const faresCsv = parseCsvRows(gtfsTexts.fareAttributes);
  const calCsv = parseCsvRows(gtfsTexts.calendar);
  const tripsCsv = parseCsvRows(gtfsTexts.trips);
  const freqCsv = parseCsvRows(gtfsTexts.frequencies);

  const tdRoutes = new Map();
  const rIdCol = routesCsv.cols.route_id;
  const rAgCol = routesCsv.cols.agency_id;
  const rShortCol = routesCsv.cols.route_short_name;
  const rLongCol = routesCsv.cols.route_long_name;
  const rTypeCol = routesCsv.cols.route_type;
  if (rIdCol == null || rShortCol == null) {
    return { gtfsFaresUpdated: 0, gtfsStagesUpdated: 0, gtfsSchedulesUpdated: 0 };
  }

  for (const row of routesCsv.rows) {
    if (rTypeCol != null && String(row[rTypeCol] || "").trim() !== "3") continue;
    const routeId = String(row[rIdCol] || "").trim();
    const routeNo = String(row[rShortCol] || "").trim().toUpperCase();
    if (!routeId || !routeNo) continue;
    const rawCo = String(row[rAgCol] || "").toUpperCase().replace(/NWFB/g, "CTB");
    const cos = [...new Set(rawCo.split(/[+,/]+/).map((s) => s.trim()).filter(Boolean))];
    const longName = String(row[rLongCol] || "").trim();
    const parts = longName.split(/\s+-\s+/);
    tdRoutes.set(routeId, {
      routeId,
      routeNo,
      cos,
      origEn: parts[0] || "",
      destEn: parts.slice(1).join(" - ") || "",
    });
  }

  // Group fare_attributes.txt rows by `${routeId}|${routeSeq}` (fare_id format: routeId-routeSeq-onSeq-offSeq)
  const faresByDir = new Map();
  const fIdCol = faresCsv.cols.fare_id;
  const fPriceCol = faresCsv.cols.price;
  if (fIdCol != null && fPriceCol != null) {
    for (const row of faresCsv.rows) {
      const m = /^(\d+)-(\d+)-(\d+)-(\d+)$/.exec(String(row[fIdCol] || "").trim());
      if (!m) continue;
      const price = parseFloat(row[fPriceCol]);
      if (!Number.isFinite(price) || price <= 0) continue;
      const key = `${m[1]}|${m[2]}`;
      const onSeq = parseInt(m[3], 10);
      const offSeq = parseInt(m[4], 10);
      let entry = faresByDir.get(key);
      if (!entry) { entry = { maxSeq: 0, onMap: new Map() }; faresByDir.set(key, entry); }
      if (offSeq > entry.maxSeq) entry.maxSeq = offSeq;
      let offs = entry.onMap.get(onSeq);
      if (!offs) { offs = new Map(); entry.onMap.set(onSeq, offs); }
      offs.set(offSeq, price);
    }
  }

  // Parse calendar.txt -> serviceId -> 7-char bitmask
  const calMaskById = new Map();
  const cSidCol = calCsv.cols.service_id;
  const dayCols = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((d) => calCsv.cols[d]);
  if (cSidCol != null && dayCols.every((c) => c != null)) {
    for (const row of calCsv.rows) {
      const sid = String(row[cSidCol] || "").trim();
      if (!sid) continue;
      const mask = dayCols.map((c) => (String(row[c] || "").trim() === "1" ? "1" : "0")).join("");
      if (mask !== "0000000") calMaskById.set(sid, mask);
    }
  }

  // Parse frequencies.txt -> bands per `${routeId}|${routeSeq}`
  const bandsByDir = new Map();
  const serviceRangeByDir = new Map();
  const freqTripIds = new Set();
  const addRange = (dirKey, mask, startMin, endMin) => {
    let byMask = serviceRangeByDir.get(dirKey);
    if (!byMask) { byMask = new Map(); serviceRangeByDir.set(dirKey, byMask); }
    const cur = byMask.get(mask);
    if (!cur) byMask.set(mask, { first: startMin, last: endMin });
    else {
      if (startMin < cur.first) cur.first = startMin;
      if (endMin > cur.last) cur.last = endMin;
    }
  };

  const fqTripCol = freqCsv.cols.trip_id;
  const fqStartCol = freqCsv.cols.start_time;
  const fqEndCol = freqCsv.cols.end_time;
  const fqHeadCol = freqCsv.cols.headway_secs;
  if (fqTripCol != null && fqStartCol != null && fqEndCol != null && fqHeadCol != null) {
    for (const row of freqCsv.rows) {
      const tid = String(row[fqTripCol] || "").trim();
      const m = /^(\d+)-(\d+)-(\d+)-/.exec(tid);
      if (!m) continue;
      const mask = calMaskById.get(m[3]);
      if (!mask) continue;
      const startMin = parseGtfsTimeMin(row[fqStartCol]);
      const endMin = parseGtfsTimeMin(row[fqEndCol]);
      const headwayMin = Math.max(1, Math.round(parseInt(row[fqHeadCol], 10) / 60));
      if (startMin == null || endMin == null || !Number.isFinite(headwayMin)) continue;
      freqTripIds.add(tid);
      const dirKey = `${m[1]}|${m[2]}`;
      let list = bandsByDir.get(dirKey);
      if (!list) { list = []; bandsByDir.set(dirKey, list); }
      list.push({ mask, start: startMin, end: endMin, headwayMin });
      addRange(dirKey, mask, startMin, endMin);
    }
  }

  // Also include fixed-departure trips from trips.txt for service first/last coverage & exact bands
  const fixedDepsByDir = new Map();
  const trRouteCol = tripsCsv.cols.route_id;
  const trSidCol = tripsCsv.cols.service_id;
  const trTidCol = tripsCsv.cols.trip_id;
  if (trRouteCol != null && trSidCol != null && trTidCol != null) {
    for (const row of tripsCsv.rows) {
      const tid = String(row[trTidCol] || "").trim();
      if (freqTripIds.has(tid)) continue;
      const m = /^(\d+)-(\d+)-(\d+)-(\d{2})(\d{2})$/.exec(tid);
      if (!m) continue;
      const mask = calMaskById.get(String(row[trSidCol] || "").trim() || m[3]);
      if (!mask) continue;
      const depMin = parseInt(m[4], 10) * 60 + parseInt(m[5], 10);
      const dirKey = `${m[1]}|${m[2]}`;
      addRange(dirKey, mask, depMin, depMin);
      let byMask = fixedDepsByDir.get(dirKey);
      if (!byMask) { byMask = new Map(); fixedDepsByDir.set(dirKey, byMask); }
      let arr = byMask.get(mask);
      if (!arr) { arr = []; byMask.set(mask, arr); }
      arr.push(depMin);
    }
  }

  // Index TD routes by routeNo for O(1) lookup
  const tdByNo = new Map();
  for (const tr of tdRoutes.values()) {
    let list = tdByNo.get(tr.routeNo);
    if (!list) { list = []; tdByNo.set(tr.routeNo, list); }
    list.push(tr);
  }

  const maskIdxMap = new Map(masks.map((m, i) => [m, i]));
  const getMaskIdx = (mask) => {
    if (!maskIdxMap.has(mask)) {
      maskIdxMap.set(mask, masks.length);
      masks.push(mask);
    }
    return maskIdxMap.get(mask);
  };

  let gtfsFaresUpdated = 0;
  let gtfsStagesUpdated = 0;
  let gtfsSchedulesUpdated = 0;

  for (let i = 0; i < routes.length; i++) {
    const r = routes[i];
    if (r[14] === "nlb" || r[5] !== 1) continue;
    const cands = (tdByNo.get(String(r[3]).toUpperCase()) || []).filter((tr) => tdCoMatches(tr.cos, r[1], r[2]));
    if (!cands.length) continue;

    const normEn = (s) => flat(s).replace(/MACAU/gi, "MACAO").replace(/BUSTERMINUS|PUBLICTRANSPORTINTERCHANGE/gi, "").trim();
    const fOrigEn = normEn(r[7]), fDestEn = normEn(r[9]);
    let matchedRouteId = null;
    let matchedSeq = null;
    for (const tr of cands) {
      const tOrig = normEn(tr.origEn), tDest = normEn(tr.destEn);
      if (tOrig && tDest && fOrigEn && fDestEn) {
        if (tOrig === fOrigEn && tDest === fDestEn) { matchedRouteId = tr.routeId; matchedSeq = "1"; break; }
        if (tOrig === fDestEn && tDest === fOrigEn) { matchedRouteId = tr.routeId; matchedSeq = "2"; break; }
      }
    }
    if (!matchedRouteId && fOrigEn && fDestEn) {
      for (const tr of cands) {
        const tOrig = normEn(tr.origEn), tDest = normEn(tr.destEn);
        if (!tOrig || !tDest) continue;
        const origOk = tOrig.includes(fOrigEn) || fOrigEn.includes(tOrig);
        const destOk = tDest.includes(fDestEn) || fDestEn.includes(tDest);
        if (origOk && destOk) { matchedRouteId = tr.routeId; matchedSeq = "1"; break; }
        const revOrigOk = tOrig.includes(fDestEn) || fDestEn.includes(tOrig);
        const revDestOk = tDest.includes(fOrigEn) || fOrigEn.includes(tDest);
        if (revOrigOk && revDestOk) { matchedRouteId = tr.routeId; matchedSeq = "2"; break; }
      }
    }
    if (!matchedRouteId && cands.length === 1) {
      matchedRouteId = cands[0].routeId;
      matchedSeq = r[4] === "I" ? "2" : "1";
    }
    if (!matchedRouteId) continue;

    const dirKey = `${matchedRouteId}|${matchedSeq}`;
    const fEntry = faresByDir.get(dirKey);
    if (fEntry && fEntry.maxSeq >= 2) {
      const fullFare = fEntry.onMap.get(1)?.get(fEntry.maxSeq);
      if (Number.isFinite(fullFare) && fullFare > 0 && (r[10] == null || Math.abs(r[10] - fullFare) > 0.001)) {
        r[10] = fullFare;
        gtfsFaresUpdated++;
      }
      const stopLen = (routeStops[i] || []).length;
      if (fEntry.maxSeq === stopLen) {
        const stages = buildCompactFareStages(fEntry.onMap, fEntry.maxSeq);
        if (stages && JSON.stringify(stages) !== JSON.stringify(r[16])) {
          r[16] = stages;
          gtfsStagesUpdated++;
        }
      }
    }

    const dirBands = bandsByDir.get(dirKey);
    const dirRanges = serviceRangeByDir.get(dirKey);
    if (dirBands && dirBands.length) {
      const seenB = new Set();
      const dedup = [];
      for (const b of dirBands) {
        const k = `${b.mask}|${b.start}|${b.end}|${b.headwayMin}`;
        if (seenB.has(k)) continue;
        seenB.add(k);
        dedup.push(b);
      }
      dedup.sort((a, b) => a.mask.localeCompare(b.mask) || a.start - b.start || a.end - b.end);
      const nextBandsStr = dedup.map((b) => `${getMaskIdx(b.mask)},${b.start},${b.end},${b.headwayMin}`).join(";");
      const nextSvcStr = dirRanges
        ? [...dirRanges.entries()]
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([m, rg]) => `${m},${rg.first},${rg.last}`)
            .join(";")
        : r[13];
      if (nextBandsStr !== r[17] || nextSvcStr !== r[13]) {
        r[17] = nextBandsStr;
        if (nextSvcStr) r[13] = nextSvcStr;
        gtfsSchedulesUpdated++;
      }
    } else if (dirRanges && dirRanges.size) {
      const fixedMap = fixedDepsByDir.get(dirKey);
      const nextSvcStr = [...dirRanges.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([m, rg]) => {
          const uniq = fixedMap?.get(m) ? [...new Set(fixedMap.get(m))].sort((a, b) => a - b) : null;
          const exactSuffix = uniq && uniq.length >= 2 && uniq.length <= 6 ? `,${uniq.join("/")}` : "";
          return `${m},${rg.first},${rg.last}${exactSuffix}`;
        })
        .join(";");
      const fixedBands = [];
      if (fixedMap) {
        for (const [m, deps] of [...fixedMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
          const uniq = [...new Set(deps)].sort((a, b) => a - b);
          if (!uniq.length) continue;
          const gap = uniq.length > 1 ? Math.max(1, Math.round((uniq[uniq.length - 1] - uniq[0]) / (uniq.length - 1))) : 60;
          fixedBands.push(`${getMaskIdx(m)},${uniq[0]},${uniq[uniq.length - 1]},${gap}`);
        }
      }
      const nextBandsStr = fixedBands.join(";");
      if (nextSvcStr !== r[13] || (nextBandsStr && nextBandsStr !== r[17])) {
        r[13] = nextSvcStr;
        if (nextBandsStr) r[17] = nextBandsStr;
        gtfsSchedulesUpdated++;
      }
    }
  }

  return { gtfsFaresUpdated, gtfsStagesUpdated, gtfsSchedulesUpdated };
}

export async function fetchFeed(nameTc, url, timeoutMs, retries = 4, headers) {
  let last = "網絡錯誤";
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(Math.min(1200 * 2 ** (attempt - 1), 12000) + Math.random() * 750);
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const opts = headers ? { signal: ctrl.signal, headers } : { signal: ctrl.signal };
        const res = await fetch(url, opts);
        if (!res.ok) { last = `HTTP ${res.status}`; continue; }
        return await res.json();
      } finally {
        clearTimeout(t);
      }
    } catch (e) {
      last = e && e.name === "AbortError" ? "逾時" : "網絡錯誤";
    }
  }
  const err = new Error(`${nameTc}下載失敗（${last}）`);
  err.statusLabel = last;
  throw err;
}

export function extractPoleCode(nameTc, nameEn) {
  const m = /[(\uFF08]([A-Z]{2}\d{3})[)\uFF09]/.exec(String(nameTc || "")) || /[(\uFF08]([A-Z]{2}\d{3})[)\uFF09]/.exec(String(nameEn || ""));
  return m ? m[1] : null;
}

// Ingest official MTR Bus (港鐵巴士 K12-K18, K51-K76, 506) routes, stops, and Octopus fares from opendata.mtr.com.hk CSVs.
export function applyMtrBusFeeds({ routesCsv, stopsCsv, faresCsv, ensureStop, stops, routes, routeStops, routeBySrcDir }) {
  const rParsed = parseCsvRows(routesCsv);
  const sParsed = parseCsvRows(stopsCsv);
  const fParsed = parseCsvRows(faresCsv);

  // Fare lookup by REFERENCE_ID / ROUTE_ID
  const fareByRef = new Map();
  for (const row of fParsed.rows) {
    const ref = (row[fParsed.cols.REFERENCE_ID] || row[fParsed.cols.ROUTE_ID] || "").trim().toUpperCase();
    const adult = parseFloat(row[fParsed.cols.FARE_OCTO_ADULT]);
    if (ref && Number.isFinite(adult) && adult > 0) fareByRef.set(ref, adult);
  }

  // Group stop rows by REFERENCE_ID|DIRECTION
  const stopsByRefDir = new Map();
  for (const row of sParsed.rows) {
    const routeId = (row[sParsed.cols.ROUTE_ID] || "").trim().toUpperCase();
    const refId = (row[sParsed.cols.REFERENCE_ID] || routeId).trim().toUpperCase();
    const dir = (row[sParsed.cols.DIRECTION] || "O").trim().toUpperCase();
    const seq = parseInt(row[sParsed.cols.STATION_SEQNO], 10);
    const stopId = (row[sParsed.cols.STATION_ID] || "").trim();
    const lat = parseFloat(row[sParsed.cols.STATION_LATITUDE]);
    const lng = parseFloat(row[sParsed.cols.STATION_LONGITUDE]);
    const nameTc = cleanName(row[sParsed.cols.STATION_NAME_CHI] || "");
    const nameEn = cleanName(row[sParsed.cols.STATION_NAME_ENG] || "");
    if (!refId || !stopId || !Number.isFinite(seq)) continue;
    const key = `${refId}|${dir}`;
    let list = stopsByRefDir.get(key);
    if (!list) { list = []; stopsByRefDir.set(key, list); }
    list.push({ seq, stopId, lat, lng, nameTc, nameEn });
  }

  let added = 0, updated = 0;
  for (const row of rParsed.rows) {
    const routeId = (row[rParsed.cols.ROUTE_ID] || "").trim().toUpperCase();
    const refId = (row[rParsed.cols.REFERENCE_ID] || routeId).trim().toUpperCase();
    // Keep main regular MTR Bus routes (REFERENCE_ID === ROUTE_ID) to avoid duplicate short-working clutter
    if (!routeId || refId !== routeId) continue;
    const nameChi = cleanName(row[rParsed.cols.ROUTE_NAME_CHI] || "");
    const nameEng = cleanName(row[rParsed.cols.ROUTE_NAME_ENG] || "");
    const isCircular = (row[rParsed.cols.IS_CIRCULAR] || "").trim() === "1";
    const adultFare = fareByRef.get(refId) ?? fareByRef.get(routeId) ?? null;

    for (const bound of ["O", "I"]) {
      const list = (stopsByRefDir.get(`${refId}|${bound}`) || []).slice().sort((a, b) => a.seq - b.seq);
      if (list.length < 2) continue;
      const stopIdxs = list.map((st) => ensureStop("MTRB", st.stopId, st.nameTc, st.nameEn, st.lat, st.lng));
      const first = list[0];
      const last = list[list.length - 1];
      let origTc = first.nameTc, origEn = first.nameEn, destTc = last.nameTc, destEn = last.nameEn;
      if (isCircular && bound === "O") {
        const mTc = /^(.+?)至(.+)$/.exec(nameChi);
        const mEn = /^(.+?)\s+to\s+(.+)$/i.exec(nameEng);
        if (mTc) { origTc = cleanName(mTc[1]); destTc = cleanName(mTc[2]); }
        if (mEn) { origEn = cleanName(mEn[1]); destEn = cleanName(mEn[2]); }
      }
      // Estimate journey duration from cumulative stop-to-stop distance (~20 km/h feeder bus average)
      let distM = 0;
      for (let i = 1; i < list.length; i++) {
        distM += haversineM(list[i - 1].lat, list[i - 1].lng, list[i].lat, list[i].lng);
      }
      const estMin = Math.max(8, Math.min(75, Math.round((distM * 1.25) / 340)));

      const dirKey = `mtrb|${routeId}|${bound}|1`;
      const existing = routeBySrcDir.get(dirKey);
      if (existing != null) {
        const r = routes[existing];
        r[6] = origTc; r[7] = origEn; r[8] = destTc; r[9] = destEn;
        if (adultFare != null) r[10] = adultFare;
        if (r[12] == null) r[12] = estMin;
        routeStops[existing] = stopIdxs;
        updated++;
      } else {
        const ri = routes.length;
        routes.push([
          `MTRB|${routeId}|${bound}|1`, "MTRB", "MTRB", routeId, bound, 1,
          origTc, origEn, destTc, destEn,
          adultFare, null, estMin, "", "mtrb", null, null, "",
        ]);
        routeStops.push(stopIdxs);
        routeBySrcDir.set(dirKey, ri);
        added++;
        updated++;
      }
    }
  }
  return { added, updated };
}

// Ingest Hong Kong Tramways (香港電車 / 叮叮) 6 main routes (12 directions), 130 stops, fares & TD GTFS schedules.
export function applyTramFeeds({
  homeData,
  tramXml,
  gtfsStops,
  gtfsStopTimes,
  gtfsCalendar,
  gtfsTrips,
  gtfsFrequencies,
  ensureStop,
  routes,
  routeStops,
  masks,
  routeBySrcDir,
}) {
  const ebStations = homeData?.data?.stations?.eastbound || [];
  const wbStations = homeData?.data?.stations?.westbound || [];
  const allStations = [...ebStations, ...wbStations];
  if (allStations.length < 80) return { added: 0, updated: 0 };

  const TRAM_LINE_META = {
    "4001": { svcType: 1, origTc: "筲箕灣", origEn: "Shau Kei Wan", destTc: "上環(西港城)", destEn: "Western Market", defaultMin: 68 },
    "4002": { svcType: 2, origTc: "筲箕灣", origEn: "Shau Kei Wan", destTc: "跑馬地", destEn: "Happy Valley", defaultMin: 54 },
    "4003": { svcType: 3, origTc: "堅尼地城", origEn: "Kennedy Town", destTc: "跑馬地", destEn: "Happy Valley", defaultMin: 51 },
    "4004": { svcType: 4, origTc: "石塘咀", origEn: "Shek Tong Tsui", destTc: "銅鑼灣", destEn: "Causeway Bay", defaultMin: 40 },
    "4005": { svcType: 5, origTc: "北角", origEn: "North Point", destTc: "石塘咀", destEn: "Shek Tong Tsui", defaultMin: 52 },
    "4007": { svcType: 6, origTc: "筲箕灣", origEn: "Shau Kei Wan", destTc: "堅尼地城", destEn: "Kennedy Town", defaultMin: 86 },
  };

  // Parse ROUTE_TRAM.xml for official journey times & flat fare
  const xmlMeta = new Map();
  if (tramXml) {
    for (const m of String(tramXml).matchAll(/<ROUTE>([\s\S]*?)<\/ROUTE>/g)) {
      const b = m[1];
      const tag = (t) => (new RegExp(`<${t}>([\\s\\S]*?)</${t}>`).exec(b)?.[1] || "").trim();
      const rid = tag("ROUTE_ID");
      const jMin = parseInt(tag("JOURNEY_TIME"), 10);
      const fare = parseFloat(tag("FULL_FARE"));
      if (rid) {
        xmlMeta.set(rid, {
          journeyMin: Number.isFinite(jMin) && jMin > 0 ? jMin : null,
          fare: Number.isFinite(fare) && fare > 0 ? fare : 3.3,
        });
      }
    }
  }

  // Parse GTFS stops, calendar, trips, stop_times & frequencies for TRAM routes (4001..4007)
  const gtfsStopMap = new Map();
  for (const row of parseCsvRows(gtfsStops || "").rows) {
    if (row.length >= 4) gtfsStopMap.set(row[0], { name: row[1], lat: parseFloat(row[2]), lng: parseFloat(row[3]) });
  }
  const calBySvc = new Map();
  {
    const { cols, rows } = parseCsvRows(gtfsCalendar || "");
    for (const row of rows) {
      const sid = row[cols.service_id];
      if (!sid) continue;
      const mask = [cols.monday, cols.tuesday, cols.wednesday, cols.thursday, cols.friday, cols.saturday, cols.sunday]
        .map((i) => (row[i] === "1" ? "1" : "0"))
        .join("");
      calBySvc.set(sid, mask);
    }
  }
  const repTrip = new Map(); // `${rid}|${dir}` -> tripId
  const tripMeta = new Map(); // tripId -> { rid, dir, mask }
  {
    const { cols, rows } = parseCsvRows(gtfsTrips || "");
    for (const row of rows) {
      const rid = row[cols.route_id];
      if (!TRAM_LINE_META[rid]) continue;
      const tid = row[cols.trip_id];
      const dir = String(tid || "").split("-")[1];
      const mask = calBySvc.get(row[cols.service_id]);
      if (!dir || !mask) continue;
      tripMeta.set(tid, { rid, dir, mask });
      const dk = `${rid}|${dir}`;
      if (!repTrip.has(dk)) repTrip.set(dk, tid);
    }
  }
  const repTripSet = new Set(repTrip.values());
  const seqByTrip = new Map();
  {
    const { cols, rows } = parseCsvRows(gtfsStopTimes || "");
    for (const row of rows) {
      const tid = row[cols.trip_id];
      if (!repTripSet.has(tid)) continue;
      let list = seqByTrip.get(tid);
      if (!list) { list = []; seqByTrip.set(tid, list); }
      list.push([parseInt(row[cols.stop_sequence], 10) || 0, row[cols.stop_id]]);
    }
  }
  const toGtfsMin = (s) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(s || "").trim());
    return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
  };
  const bandsByDir = new Map();
  {
    const { cols, rows } = parseCsvRows(gtfsFrequencies || "");
    for (const row of rows) {
      const tm = tripMeta.get(row[cols.trip_id]);
      if (!tm) continue;
      const start = toGtfsMin(row[cols.start_time]);
      const end = toGtfsMin(row[cols.end_time]);
      const hw = Math.max(1, Math.round((parseInt(row[cols.headway_secs], 10) || 600) / 60));
      if (start == null || end == null) continue;
      const dk = `${tm.rid}|${tm.dir}`;
      let list = bandsByDir.get(dk);
      if (!list) { list = []; bandsByDir.set(dk, list); }
      list.push({ mask: tm.mask, start, end, hw });
    }
  }

  const getMaskIdx = (m) => {
    let idx = masks.indexOf(m);
    if (idx < 0) { idx = masks.length; masks.push(m); }
    return idx;
  };
  const nearestTramStation = (gs, pool) => {
    let best = null, bestD = 1e9;
    for (const hs of pool) {
      const d = haversineM(gs.lat, gs.lng, parseFloat(hs.latitude), parseFloat(hs.longitude));
      if (d < bestD) { bestD = d; best = hs; }
    }
    if (bestD > 120) {
      for (const hs of allStations) {
        const d = haversineM(gs.lat, gs.lng, parseFloat(hs.latitude), parseFloat(hs.longitude));
        if (d < bestD) { bestD = d; best = hs; }
      }
    }
    return bestD <= 160 ? best : null;
  };

  let added = 0, updated = 0;
  for (const [rid, meta] of Object.entries(TRAM_LINE_META)) {
    const xm = xmlMeta.get(rid) || { journeyMin: meta.defaultMin, fare: 3.3 };
    const fare = xm.fare || 3.3;
    const jMin = xm.journeyMin || meta.defaultMin;

    for (const dir of ["1", "2"]) {
      const dk = `${rid}|${dir}`;
      const tid = repTrip.get(dk);
      const rawSeq = (seqByTrip.get(tid) || []).slice().sort((a, b) => a[0] - b[0]);
      if (rawSeq.length < 2) continue;

      const firstGs = gtfsStopMap.get(rawSeq[0][1]);
      const lastGs = gtfsStopMap.get(rawSeq[rawSeq.length - 1][1]);
      if (!firstGs || !lastGs) continue;

      const isEast = /EAST BOUND/i.test(firstGs.name) || /EAST BOUND/i.test(lastGs.name)
        ? true
        : /WEST BOUND/i.test(firstGs.name) || /WEST BOUND/i.test(lastGs.name)
          ? false
          : lastGs.lng > firstGs.lng;
      const bound = isEast ? "E" : "W";
      const pool = isEast ? ebStations : wbStations;

      const stopIdxs = [];
      for (const [, sid] of rawSeq) {
        const gs = gtfsStopMap.get(sid);
        if (!gs) continue;
        const hs = nearestTramStation(gs, pool);
        if (!hs) continue;
        const altTc = hs.t_chinese_alternative_name ? ` (${hs.t_chinese_alternative_name})` : "";
        const altEn = hs.english_alternative_name ? ` (${hs.english_alternative_name})` : "";
        const si = ensureStop(
          "TRAM",
          String(hs.loc_code),
          `${hs.t_chinese_name}${altTc}`,
          `${hs.english_name}${altEn}`,
          parseFloat(hs.latitude),
          parseFloat(hs.longitude),
        );
        if (!stopIdxs.length || stopIdxs[stopIdxs.length - 1] !== si) stopIdxs.push(si);
      }
      if (stopIdxs.length < 2) continue;

      // Determine exact origin & destination labels for dir 1 vs dir 2
      const origTc = dir === "1" ? meta.origTc : meta.destTc;
      const origEn = dir === "1" ? meta.origEn : meta.destEn;
      const destTc = dir === "1" ? meta.destTc : meta.origTc;
      const destEn = dir === "1" ? meta.destEn : meta.origEn;

      // Compact service hours & frequency bands
      const rawBands = bandsByDir.get(dk) || [];
      const svcByMask = new Map();
      const dedupBand = new Map();
      for (const b of rawBands) {
        const cur = svcByMask.get(b.mask);
        if (!cur) svcByMask.set(b.mask, { first: b.start, last: b.end });
        else {
          if (b.start < cur.first) cur.first = b.start;
          if (b.end > cur.last) cur.last = b.end;
        }
        const bk = `${b.mask}|${b.start}|${b.end}|${b.hw}`;
        if (!dedupBand.has(bk)) dedupBand.set(bk, b);
      }
      const svcStr = [...svcByMask.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([m, rg]) => `${m},${rg.first},${rg.last}`)
        .join(";");
      const bandStr = [...dedupBand.values()]
        .sort((a, b) => a.mask.localeCompare(b.mask) || a.start - b.start)
        .map((b) => `${getMaskIdx(b.mask)},${b.start},${b.end},${b.hw}`)
        .join(";");

      const dirKey = `tram|電車|${bound}|${meta.svcType}`;
      const existing = routeBySrcDir.get(dirKey);
      if (existing != null) {
        const r = routes[existing];
        r[6] = origTc; r[7] = origEn; r[8] = destTc; r[9] = destEn;
        r[10] = fare; r[12] = jMin;
        if (svcStr) r[13] = svcStr;
        if (bandStr) r[17] = bandStr;
        routeStops[existing] = stopIdxs;
        updated++;
      } else {
        const ri = routes.length;
        routes.push([
          `TRAM|電車|${bound}|${meta.svcType}`, "TRAM", "TRAM", "電車", bound, meta.svcType,
          origTc, origEn, destTc, destEn,
          fare, null, jMin, svcStr, "tram", null, null, bandStr,
        ]);
        routeStops.push(stopIdxs);
        routeBySrcDir.set(dirKey, ri);
        added++;
        updated++;
      }
    }
  }
  return { added, updated };
}

export async function rebuildDataFromOfficial(baseData, onProgress = () => {}, opts = {}) {
  const headers = opts.headers;
  const capRetries = (r) => (opts.maxRetries != null ? Math.min(r, opts.maxRetries) : r);
  const fetchFeedOpt = (nameTc, url, timeoutMs, retries = 4) => fetchFeed(nameTc, url, timeoutMs, capRetries(retries), headers);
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
    if (!cos.includes(co)) cos.push(co);
    const key = `${co}|${stopId}`;
    const poleCode = co === "KMB" ? extractPoleCode(nameTc, nameEn) : null;
    const existing = stopIdxByKey.get(key);
    if (existing != null) {
      const st = stops[existing];
      if (nameTc) st[2] = S(cleanName(nameTc));
      if (nameEn) st[3] = S(cleanName(nameEn));
      if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0) {
        st[4] = Math.round(lat * 1e6) / 1e6;
        st[5] = Math.round(lng * 1e6) / 1e6;
      }
      if (poleCode) st[6] = poleCode;
      return existing;
    }
    const idx = stops.length;
    const row = [
      cos.indexOf(co),
      String(stopId),
      S(cleanName(nameTc)),
      S(cleanName(nameEn)),
      Math.round((lat || 0) * 1e6) / 1e6,
      Math.round((lng || 0) * 1e6) / 1e6,
    ];
    if (poleCode) row.push(poleCode);
    stops.push(row);
    stopIdxByKey.set(key, idx);
    newStopIdxs.push(idx);
    return idx;
  };

  const routes = base.routes;
  const routeStops = base.routeStops;
  const nlbFares = base.nlbFares || {};
  const nlbFaresHoliday = base.nlbFaresHoliday || {};
  const routeBySrcDir = new Map(routes.map((r, i) => [`${r[14]}|${r[3]}|${r[4]}|${r[5]}`, i]));
  const routeByKey = new Map(routes.map((r, i) => [r[0], i]));
  // Jointly operated KMB+CTB routes (e.g. 980A, 101, 681) are already stored under src="kmb"
  // with cos="KMB+CTB"; Citybus route discovery must never create duplicate blank CTB entries for them.
  const jointCtbRouteNos = new Set(
    routes.filter((r) => r[14] === "kmb" && String(r[2]).includes("CTB")).map((r) => String(r[3]).toUpperCase()),
  );
  let addedRoutes = 0, updatedSeqs = 0;

  const partial = [];
  const failures = [];
  const feedReason = (e) => (e && e.statusLabel) || "網絡錯誤";
  const incomplete = (nameTc) => {
    const err = new Error(`${nameTc}下載失敗（資料不完整）`);
    err.statusLabel = "資料不完整";
    return err;
  };

  // ---- KMB / LWB ----
  let kmbRoutes = [];
  onProgress("下載九巴／龍運路線資料中…");
  try {
    const raw = await fetchFeedOpt("九巴路線資料", "https://data.etabus.gov.hk/v1/transport/kmb/route", 60000);
    kmbRoutes = raw?.data || [];
    if (kmbRoutes.length < 1000) throw incomplete("九巴路線資料");
  } catch (e) {
    kmbRoutes = [];
    failures.push(e.message);
    partial.push(`九巴路線資料未能更新（${feedReason(e)}，沿用現有九巴路線）`);
  }

  const kmbEntries = kmbRoutes.length
    ? kmbRoutes.map((e) => ({
        route: e.route, bound: e.bound, serviceType: e.service_type,
        origTc: e.orig_tc, origEn: e.orig_en, destTc: e.dest_tc, destEn: e.dest_en,
        fromFeed: true,
      }))
    : routes.filter((r) => r[14] === "kmb").map((r) => ({
        route: r[3], bound: r[4], serviceType: r[5], fromFeed: false,
      }));

  let kmbRouteStops = [];
  onProgress("下載九巴／龍運站序資料中…");
  try {
    const raw = await fetchFeedOpt("九巴站序資料", "https://data.etabus.gov.hk/v1/transport/kmb/route-stop", 90000);
    kmbRouteStops = raw?.data || [];
    if (kmbRouteStops.length < 20000) throw incomplete("九巴站序資料");
  } catch (e) {
    // Fallback when bulk /route-stop is blocked (e.g. HTTP 403 on cloud runner IPs):
    // query official per-route /v1/transport/kmb/route-stop/{route}/{dir}/{service_type} in parallel.
    kmbRouteStops = [];
    if (kmbEntries.length && opts.kmbPerRouteFallback !== false) {
      onProgress(`九巴整批站序受阻（${feedReason(e)}），改為逐條路線下載站序（${kmbEntries.length} 條）…`);
      let okCount = 0;
      await mapLimit(kmbEntries, 20, async (entry) => {
        const dirWord = entry.bound === "I" ? "inbound" : "outbound";
        const url = `https://data.etabus.gov.hk/v1/transport/kmb/route-stop/${encodeURIComponent(entry.route)}/${dirWord}/${encodeURIComponent(entry.serviceType)}`;
        try {
          const raw = await fetchFeedOpt("九巴單線站序", url, 15000, 1);
          if (Array.isArray(raw?.data) && raw.data.length >= 2) {
            for (const rs of raw.data) kmbRouteStops.push(rs);
            okCount++;
          }
        } catch { /* tolerate individual missing route */ }
      });
      if (okCount < kmbEntries.length * 0.85) {
        kmbRouteStops = [];
        failures.push(e.message);
        partial.push(`九巴站序資料未能更新（${feedReason(e)}，沿用現有九巴站序，新增路線方向未加入）`);
      }
    } else {
      failures.push(e.message);
      partial.push(`九巴站序資料未能更新（${feedReason(e)}，沿用現有九巴站序，新增路線方向未加入）`);
    }
  }

  const kmbSeq = new Map();
  for (const rs of kmbRouteStops) {
    const k = `${rs.route}|${rs.bound}|${rs.service_type}`;
    let list = kmbSeq.get(k);
    if (!list) { list = []; kmbSeq.set(k, list); }
    list.push([parseInt(rs.seq, 10) || 0, String(rs.stop)]);
  }
  const kmbSeqIds = (e) =>
    (kmbSeq.get(`${e.route}|${e.bound}|${e.serviceType}`) || [])
      .slice()
      .sort((a, b) => a[0] - b[0])
      .map(([, stopId]) => stopId);

  const kmbUnknownIds = new Set();
  if (kmbRouteStops.length) {
    for (const e of kmbEntries) {
      for (const stopId of kmbSeqIds(e)) {
        if (!stopIdxByKey.has(`KMB|${stopId}`)) kmbUnknownIds.add(stopId);
      }
    }
  }
  let kmbUnknownFetched = 0, kmbUnknownFailed = 0, kmbUnknownOrphaned = 0;
  if (kmbUnknownIds.size) {
    onProgress(`補充九巴新車站資料中（${kmbUnknownIds.size} 個）…`);
    await mapLimit([...kmbUnknownIds], 6, async (stopId) => {
      try {
        const raw = await fetchFeedOpt(
          "九巴新車站資料",
          `https://data.etabus.gov.hk/v1/transport/kmb/stop/${encodeURIComponent(stopId)}`,
          15000,
          2,
        );
        const d = raw?.data;
        if (d && typeof d === "object" && Object.keys(d).length === 0) {
          // Upstream KMB orphaned/removed stop ID (HTTP 200 {"data":{}}) — not a download failure.
          kmbUnknownOrphaned++;
          return;
        }
        const lat = parseFloat(d?.lat), lng = parseFloat(d?.long);
        if (!d || String(d.stop) !== stopId || !d.name_tc || !Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0) {
          throw incomplete("九巴新車站資料");
        }
        ensureStop("KMB", stopId, d.name_tc, d.name_en, lat, lng);
        kmbUnknownFetched++;
      } catch {
        kmbUnknownFailed++;
      }
    });
  }

  let kmbSeqUpdated = 0, kmbDeferredNew = 0;
  for (const e of kmbEntries) {
    const dirKey = `kmb|${e.route}|${e.bound}|${e.serviceType}`;
    let ri = routeBySrcDir.get(dirKey);
    const seqIds = kmbRouteStops.length ? kmbSeqIds(e) : [];
    const seqComplete = seqIds.length >= 2 && seqIds.every((id) => stopIdxByKey.has(`KMB|${id}`));
    if (ri == null) {
      if (!seqComplete) { kmbDeferredNew++; continue; }
      ri = routes.length;
      routes.push([
        `KMB|${e.route}|${e.bound}|${e.serviceType}`, "KMB", "KMB", e.route, e.bound,
        parseInt(e.serviceType, 10) || 1, cleanName(e.origTc), cleanName(e.origEn),
        cleanName(e.destTc), cleanName(e.destEn), null, null, null, "", "kmb", null, null, "",
      ]);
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
  } else if (kmbDeferredNew > 0 && kmbRouteStops.length && !kmbUnknownOrphaned) {
    partial.push(`九巴 ${kmbDeferredNew} 條新增路線方向未有完整站序，未加入`);
  }

  // ---- NLB ----
  let nlbRoutes = [];
  try {
    const nlbRaw = await fetchFeedOpt("嶼巴路線資料", "https://rt.data.gov.hk/v2/transport/nlb/route.php?action=list", 30000, 2);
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
      raw = await fetchFeedOpt(
        "嶼巴車站資料",
        `https://rt.data.gov.hk/v2/transport/nlb/stop.php?action=list&routeId=${r.routeId}`,
        30000,
        2,
      );
    } catch { nlbFailed++; return; }
    const list = raw?.stops || [];
    if (list.length < 2) { nlbFailed++; return; }
    const key = `NLB|${r.routeNo}|R${r.routeId}|1`;
    let ri = routeByKey.get(key);
    const seq = list.map((st) =>
      ensureStop("NLB", String(st.stopId), st.stopName_c, st.stopName_e, parseFloat(st.latitude), parseFloat(st.longitude)),
    );
    const fares = list.map((st) => { const f = parseFloat(st.fare); return Number.isFinite(f) && f > 0 ? f : null; });
    const faresHol = list.map((st) => { const f = parseFloat(st.fareHoliday); return Number.isFinite(f) && f > 0 ? f : null; });
    if (ri == null) {
      ri = routes.length;
      const nameParts = String(r.routeName_c || "").split(">").map((x) => cleanName(x));
      const namePartsEn = String(r.routeName_e || "").split(">").map((x) => cleanName(x));
      routes.push([
        key, "NLB", "NLB", r.routeNo, "O", 1,
        nameParts[0] || "", namePartsEn[0] || "", nameParts[1] || "", namePartsEn[1] || "",
        fares[0], faresHol[0], null, "", "nlb", null, null, "",
      ]);
      routeStops.push([]);
      routeByKey.set(key, ri);
      addedRoutes++;
    } else {
      if (fares[0] != null) routes[ri][10] = fares[0];
      if (faresHol[0] != null) routes[ri][11] = faresHol[0];
    }
    routeStops[ri] = seq;
    nlbFares[ri] = fares;
    nlbFaresHoliday[ri] = faresHol;
    updatedSeqs++;
    nlbUpdated++;
  });
  if (nlbRoutes.length && nlbFailed > 0) {
    partial.push(`嶼巴 ${nlbFailed} 條路線未能更新（沿用現有資料）`);
  }

  // ---- Citybus (CTB): route discovery + terminus refresh + route-stop sequences ----
  onProgress("下載城巴路線及站序資料中…");
  let ctbFeedRoutes = [];
  const pendingNewCtb = []; // { route, bound, origTc, origEn, destTc, destEn }
  try {
    const raw = await fetchFeedOpt("城巴路線資料", "https://rt.data.gov.hk/v2/transport/citybus/route/CTB", 30000, 2);
    ctbFeedRoutes = raw?.data || [];
    if (ctbFeedRoutes.length < 100) ctbFeedRoutes = [];
  } catch {
    ctbFeedRoutes = [];
  }
  for (const cr of ctbFeedRoutes) {
    const routeNo = String(cr.route || "").trim();
    if (!routeNo) continue;
    // Skip joint KMB+CTB routes already represented under src="kmb" with cos="KMB+CTB"
    if (jointCtbRouteNos.has(routeNo.toUpperCase())) continue;
    for (const [bound, origTc, origEn, destTc, destEn] of [
      ["O", cr.orig_tc, cr.orig_en, cr.dest_tc, cr.dest_en],
      ["I", cr.dest_tc, cr.dest_en, cr.orig_tc, cr.orig_en],
    ]) {
      const dirKey = `ctb|${routeNo}|${bound}|1`;
      const existing = routeBySrcDir.get(dirKey);
      if (existing != null) {
        routes[existing][6] = cleanName(origTc) || routes[existing][6];
        routes[existing][7] = cleanName(origEn) || routes[existing][7];
        routes[existing][8] = cleanName(destTc) || routes[existing][8];
        routes[existing][9] = cleanName(destEn) || routes[existing][9];
      } else {
        pendingNewCtb.push({ route: routeNo, bound, origTc, origEn, destTc, destEn });
      }
    }
  }

  const ctbIdxs = routes.map((r, i) => (r[14] === "ctb" ? i : -1)).filter((i) => i >= 0);
  const ctbNewStopIds = new Set();
  const ctbSeqs = new Map();
  const ctbNewRouteSeqs = [];

  // Refresh existing CTB directions
  await mapLimit(ctbIdxs, 12, async (ri) => {
    const r = routes[ri];
    try {
      const raw = await fetchFeedOpt(
        "城巴站序資料",
        `https://rt.data.gov.hk/v2/transport/citybus/route-stop/CTB/${encodeURIComponent(r[3])}/${r[4] === "I" ? "inbound" : "outbound"}`,
        20000,
        1,
      );
      const list = (raw?.data || []).slice().sort((a, b) => a.seq - b.seq);
      if (list.length < 2) return;
      ctbSeqs.set(ri, list.map((x) => String(x.stop)));
      for (const x of list) if (!stopIdxByKey.has(`CTB|${x.stop}`)) ctbNewStopIds.add(String(x.stop));
    } catch { /* keep snapshot sequence for this direction */ }
  });

  // Discover sequences for brand-new CTB routes (only added if valid >= 2 stops)
  if (pendingNewCtb.length) {
    await mapLimit(pendingNewCtb, 12, async (entry) => {
      try {
        const raw = await fetchFeedOpt(
          "城巴新路線站序",
          `https://rt.data.gov.hk/v2/transport/citybus/route-stop/CTB/${encodeURIComponent(entry.route)}/${entry.bound === "I" ? "inbound" : "outbound"}`,
          15000,
          1,
        );
        const list = (raw?.data || []).slice().sort((a, b) => a.seq - b.seq);
        if (list.length < 2) return;
        const ids = list.map((x) => String(x.stop));
        for (const id of ids) if (!stopIdxByKey.has(`CTB|${id}`)) ctbNewStopIds.add(id);
        ctbNewRouteSeqs.push({ entry, ids });
      } catch { /* ignore non-existent bound (e.g. one-way or circular) */ }
    });
  }

  if (ctbSeqs.size < ctbIdxs.length * 0.8) {
    partial.push("城巴站序未能完全更新（沿用現有城巴站序）");
  }
  if (ctbSeqs.size === 0) failures.push("城巴站序資料下載失敗");

  await mapLimit([...ctbNewStopIds], 12, async (stopId) => {
    try {
      const raw = await fetchJson(`https://rt.data.gov.hk/v2/transport/citybus/stop/${stopId}`, 15000, headers);
      const d = raw?.data;
      if (d) ensureStop("CTB", stopId, d.name_tc, d.name_en, parseFloat(d.lat), parseFloat(d.long));
    } catch { /* sequence filter below drops unknown stops */ }
  });

  let ctbUpdated = 0;
  for (const [ri, ids] of ctbSeqs) {
    const seq = ids.map((id) => stopIdxByKey.get(`CTB|${id}`)).filter((x) => x != null);
    if (seq.length >= 2 && seq.length >= ids.length - 1) {
      routeStops[ri] = seq;
      updatedSeqs++;
      ctbUpdated++;
    }
  }
  for (const { entry, ids } of ctbNewRouteSeqs) {
    const seq = ids.map((id) => stopIdxByKey.get(`CTB|${id}`)).filter((x) => x != null);
    if (seq.length < 2 || seq.length < ids.length) continue;
    const dirKey = `ctb|${entry.route}|${entry.bound}|1`;
    if (routeBySrcDir.has(dirKey)) continue;
    const ri = routes.length;
    routes.push([
      `CTB|${entry.route}|${entry.bound}|1`, "CTB", "CTB", entry.route, entry.bound, 1,
      cleanName(entry.origTc), cleanName(entry.origEn), cleanName(entry.destTc), cleanName(entry.destEn),
      null, null, null, "", "ctb", null, null, "",
    ]);
    routeStops.push(seq);
    routeBySrcDir.set(dirKey, ri);
    addedRoutes++;
    updatedSeqs++;
    ctbUpdated++;
  }

  // Optional MTR Bus (港鐵巴士 K51-K76 / 506 / K12-K18) official CSV ingestion (server-side in GitHub Actions)
  let mtrbUpdated = 0;
  if (opts.enrichMtrBus) {
    onProgress("更新港鐵巴士路線、車站及車費中…");
    try {
      const [routesCsv, stopsCsv, faresCsv] = await Promise.all([
        fetchText("https://opendata.mtr.com.hk/data/mtr_bus_routes.csv", 30000, headers),
        fetchText("https://opendata.mtr.com.hk/data/mtr_bus_stops.csv", 30000, headers),
        fetchText("https://opendata.mtr.com.hk/data/mtr_bus_fares.csv", 30000, headers),
      ]);
      const mtrRes = applyMtrBusFeeds({ routesCsv, stopsCsv, faresCsv, ensureStop, stops, routes, routeStops, routeBySrcDir });
      mtrbUpdated = mtrRes.updated;
      addedRoutes += mtrRes.added;
      updatedSeqs += mtrRes.updated;
    } catch { /* non-fatal: keep existing MTR Bus snapshot */ }
  }

  // Optional Hong Kong Tramways (香港電車 / 叮叮) official route, stop & schedule ingestion (server-side in GitHub Actions)
  let tramUpdated = 0;
  if (opts.enrichTram) {
    onProgress("更新香港電車路線、車站及班次時間表中…");
    try {
      const gtfsBase = "https://static.data.gov.hk/td/pt-headway-en";
      const [homeData, tramXml, gtfsStops, gtfsStopTimes, gtfsCalendar, gtfsTrips, gtfsFrequencies] = await Promise.all([
        fetchJson("https://api.hktramways.com/api/v1/home", 30000, headers),
        fetchText("https://static.data.gov.hk/td/routes-fares-xml/ROUTE_TRAM.xml", 30000, headers),
        fetchText(`${gtfsBase}/stops.txt`, 45000, headers),
        fetchText(`${gtfsBase}/stop_times.txt`, 60000, headers),
        fetchText(`${gtfsBase}/calendar.txt`, 30000, headers),
        fetchText(`${gtfsBase}/trips.txt`, 45000, headers),
        fetchText(`${gtfsBase}/frequencies.txt`, 45000, headers),
      ]);
      const tramRes = applyTramFeeds({
        homeData,
        tramXml,
        gtfsStops,
        gtfsStopTimes,
        gtfsCalendar,
        gtfsTrips,
        gtfsFrequencies,
        ensureStop,
        routes,
        routeStops,
        masks: base.masks,
        routeBySrcDir,
      });
      tramUpdated = tramRes.updated;
      addedRoutes += tramRes.added;
      updatedSeqs += tramRes.updated;
    } catch { /* non-fatal: keep existing Tram snapshot */ }
  }

  const anyUpdated = kmbRoutes.length > 0 || kmbSeqUpdated > 0 || nlbUpdated > 0 || ctbUpdated > 0 || mtrbUpdated > 0 || tramUpdated > 0;
  if (!anyUpdated) {
    throw new Error(`所有官方數據源暫時未能下載（${failures.join("；") || "網絡錯誤"}）`);
  }

  // Group new stops into existing same-name groups within 80 m, or create new group
  // (Keep TRAM directional stops as dedicated TRAM-only stop groups so Eastbound/Westbound & bus stops stay clean)
  const groups = base.groups;
  const groupByName = new Map();
  groups.forEach((g, gi) => {
    const k = flat(strings[g[0]]);
    let list = groupByName.get(k);
    if (!list) { list = []; groupByName.set(k, list); }
    list.push(gi);
  });
  for (const si of newStopIdxs) {
    const st = stops[si];
    const stCo = cos[st[0]];
    if (stCo === "TRAM") {
      groups.push([st[2], st[3], -1, "TRAM", [si], st[4], st[5]]);
      continue;
    }
    const candidates = groupByName.get(flat(strings[st[2]])) || [];
    let joined = false;
    for (const gi of candidates) {
      const g = groups[gi];
      if (g[3] === "TRAM") continue;
      if (haversineM(st[4], st[5], g[5], g[6]) <= 80) {
        g[4].push(si);
        const cosSet = new Set(g[3].split("+"));
        cosSet.add(stCo);
        g[3] = [...cosSet].join("+");
        joined = true;
        break;
      }
    }
    if (!joined) {
      groups.push([st[2], st[3], -1, stCo, [si], st[4], st[5]]);
      const k = flat(strings[st[2]]);
      let list = groupByName.get(k);
      if (!list) { list = []; groupByName.set(k, list); }
      list.push(groups.length - 1);
    }
  }

  // Optional Transport Department ROUTE_BUS.xml fare & journey-time refresh (server-side in GitHub Actions)
  let fareSnapshotDate = base.fareSnapshotDate;
  let tdEnrichedFares = 0, tdUpdatedFares = 0, tdEnrichedTimes = 0;
  let gtfsFaresUpdated = 0, gtfsStagesUpdated = 0, gtfsSchedulesUpdated = 0;
  if (opts.enrichTdXml) {
    onProgress("更新運輸署車費及全程時間資料中…");
    try {
      const xml = await fetchText("https://static.data.gov.hk/td/routes-fares-xml/ROUTE_BUS.xml", 45000, headers);
      const tdRes = applyTdRouteXml(routes, xml, { refreshExisting: Boolean(opts.refreshExistingFares) });
      if (tdRes.generatedDate) fareSnapshotDate = tdRes.generatedDate;
      tdEnrichedFares = tdRes.enrichedFares;
      tdUpdatedFares = tdRes.updatedFares;
      tdEnrichedTimes = tdRes.enrichedTimes;
    } catch { /* non-fatal: keep existing fares/times */ }
  }

  // Optional Transport Department GTFS (pt-headway-en) sectional-fare & timetable refresh (server-side in GitHub Actions)
  if (opts.enrichTdGtfs) {
    onProgress("更新運輸署分段收費及時間表資料中…");
    try {
      const baseUrl = "https://static.data.gov.hk/td/pt-headway-en";
      const [gtfsRoutes, fareAttributes, calendar, trips, frequencies] = await Promise.all([
        fetchText(`${baseUrl}/routes.txt`, 45000, headers),
        fetchText(`${baseUrl}/fare_attributes.txt`, 60000, headers),
        fetchText(`${baseUrl}/calendar.txt`, 30000, headers),
        fetchText(`${baseUrl}/trips.txt`, 45000, headers),
        fetchText(`${baseUrl}/frequencies.txt`, 45000, headers),
      ]);
      const gtfsRes = applyTdGtfs(routes, routeStops, base.masks, {
        routes: gtfsRoutes,
        fareAttributes,
        calendar,
        trips,
        frequencies,
      });
      gtfsFaresUpdated = gtfsRes.gtfsFaresUpdated;
      gtfsStagesUpdated = gtfsRes.gtfsStagesUpdated;
      gtfsSchedulesUpdated = gtfsRes.gtfsSchedulesUpdated;
    } catch { /* non-fatal: keep existing sectional fares & timetables */ }
  }

  const withSeq = routeStops.filter((x) => x && x.length >= 2).length;
  const partialNote = partial.length ? `部分更新：${partial.join("；")}` : "";
  const next = {
    builtAt: new Date().toISOString(),
    partialNote,
    fareSnapshotDate,
    cos, strings, masks: base.masks, stops, routes, routeStops,
    nlbFares, nlbFaresHoliday, groups, places: base.places,
  };
  if (!validDataShape(next) || withSeq < routes.length * 0.95) throw new Error("更新後資料驗證失敗");
  return {
    data: next,
    addedRoutes,
    updatedSeqs,
    routeCount: routes.length,
    stopCount: stops.length,
    partialNote,
    kmbSeqUpdated,
    kmbUnknownFetched,
    kmbUnknownFailed,
    nlbUpdated,
    ctbUpdated,
    mtrbUpdated,
    tramUpdated,
    tdEnrichedFares,
    tdUpdatedFares,
    tdEnrichedTimes,
    gtfsFaresUpdated,
    gtfsStagesUpdated,
    gtfsSchedulesUpdated,
  };
}
