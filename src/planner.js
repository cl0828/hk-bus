import { loadBbi, netFareOfPlanOption } from "./bbi.js";
import { liveEtasAtStop } from "./eta.js";
import { legFare } from "./fares.js";
import { loadNotices, noticesForRoute } from "./notices.js";
import { estimatedWalk, resolveWalkRoute } from "./routing.js";
import { annotateFirstLast, isPeakAt } from "./services.js";
import { registerDataResetHook } from "./state.js";
import { getRouteCumDist, nearbyGroupsOf, nearestGroups, store } from "./store.js";
import {
  clockOf,
  createLruMap,
  flat,
  fmtMin,
  haversineM,
  hktMidnight,
  hktParts,
  mapLimit,
  parseHktDateTimeLocal,
} from "./utils.js";
import { fetchTrafficNews, fetchWeather, trafficForStops, walkWeatherAt } from "./weather.js";

const legRideCache = createLruMap(25000);
export function clearPlannerCache() {
  legRideCache.clear();
}
registerDataResetHook(clearPlannerCache);

export function legRideMin(r, onSeq, offSeq, depDate) {
  if (!depDate) {
    const key = r.idx * 65536 + onSeq * 256 + offSeq;
    const hit = legRideCache.get(key);
    if (hit !== undefined) return hit;
    const v = legRideMinInner(r, onSeq, offSeq, null);
    legRideCache.set(key, v);
    return v;
  }
  return legRideMinInner(r, onSeq, offSeq, depDate);
}

function legRideMinInner(r, onSeq, offSeq, depDate) {
  const total = r.stopIdxs.length;
  const stopsTravelled = offSeq - onSeq;
  if (stopsTravelled <= 0 || total <= 1) return null;
  const cum = getRouteCumDist(r.idx);
  const legDist = Math.max(0, cum[offSeq - 1] - cum[onSeq - 1]);
  const totalDist = cum[total - 1];
  let ride;
  if (r.journeyMin != null && totalDist > 300 && legDist > 0) {
    ride = r.journeyMin * ((0.75 * legDist) / totalDist + (0.25 * stopsTravelled) / (total - 1));
  } else if (r.journeyMin != null) {
    ride = (r.journeyMin * stopsTravelled) / (total - 1);
  } else if (legDist > 0) {
    ride = legDist / 380 + stopsTravelled * 0.4;
  } else {
    ride = stopsTravelled * 2;
  }
  ride = Math.max(ride, legDist / 700, stopsTravelled * 0.6, 2);
  if (r.journeyMin != null) ride = Math.min(ride, r.journeyMin);
  if (depDate && isPeakAt(depDate)) ride *= 1.18;
  return Math.max(2, Math.round(ride));
}

export function nextDepartureFromBands(r, ready) {
  const p = hktParts(ready);
  const candidates = [];
  if (p.minutes < 360) {
    const prev = hktParts(hktMidnight(p.ymd).getTime() - 86400000);
    candidates.push({ ymd: prev.ymd, day: prev.serviceDay, minutes: p.minutes + 1440 });
  }
  candidates.push({ ymd: p.ymd, day: p.serviceDay, minutes: p.minutes });

  let best = null;
  for (const c of candidates) {
    const bands = r.bands.filter((b) => b.days[c.day] === "1").sort((a, b) => a.start - b.start);
    for (const band of bands) {
      if (c.minutes > band.end) continue;
      const h = Math.max(1, band.headwayMin);
      let dep = band.start;
      if (c.minutes > band.start) dep = band.start + Math.ceil((c.minutes - band.start) / h) * h;
      if (dep > band.end) dep = band.end;
      const midMs = hktMidnight(c.ymd).getTime();
      const cand = {
        dep: new Date(midMs + dep * 60000),
        headwayMin: h,
        lastDep: new Date(midMs + band.end * 60000),
      };
      if (!best || cand.dep.getTime() < best.dep.getTime()) best = cand;
      break;
    }
  }
  return best;
}

export function defaultPlanTime() {
  const p = hktParts(Date.now() + 30 * 60000);
  return `${p.ymd}T${fmtMin(Math.floor(p.minutes))}`;
}

export function endpointPoint(ep) {
  if (!ep) return null;
  if (ep.type === "mtr") return { lat: ep.lat, lng: ep.lng, nameTc: ep.nameTc, nameEn: ep.nameEn || ep.code || "" };
  if (ep.type === "place") return { lat: ep.place.lat, lng: ep.place.lng, nameTc: ep.place.nameTc, nameEn: ep.place.nameEn };
  const g = store.GROUPS[ep.idx];
  return g ? { lat: g.lat, lng: g.lng, nameTc: g.nameTc, nameEn: g.nameEn } : null;
}

export function endpointNameTc(ep) {
  if (!ep) return "";
  if (ep.type === "mtr") return ep.nameTc || `${ep.code}站`;
  return ep.type === "place" ? ep.place.nameTc : store.GROUPS[ep.idx]?.nameTc || "";
}

export function gpsEndpoint(lat, lng) {
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const near = nearestGroups(lat, lng, 800, 1);
  const hint = near[0] ? `近「${near[0].g.nameTc}」（約 ${Math.round(near[0].dist)} 米）` : "600 米內未見巴士站";
  return {
    type: "place",
    place: {
      id: "__gps__",
      nameTc: "我的目前位置",
      nameEn: hint,
      lat,
      lng,
    },
  };
}

export function resolveExactEndpoint(text) {
  const q = (text || "").trim();
  if (!q) return null;
  const fq = flat(q);
  if (!fq) return null;
  const groups = store.GROUPS.filter((g) => g.flatTc === fq || g.flatEn === fq);
  const places = store.PLACES.filter((pl) => pl._flatNames.includes(fq));
  if (groups.length === 1 && places.length === 0) return { type: "group", idx: groups[0].idx };
  if (places.length === 1 && groups.length === 0) return { type: "place", place: places[0] };
  if (groups.length + places.length > 1) return { ambiguous: true };
  return null;
}

export const planOptionKey = (opt) =>
  opt.legs
    .filter((l) => l.kind === "bus" || l.kind === "mtr")
    .map((l) => (l.kind === "mtr" ? `MTR:${l.lineCode}:${l.fromCode}>${l.toCode}` : `${l.r.route}:${l.boardTc}>${l.alightTc}`))
    .join("+")
  + `|${opt.depart.getTime()}|${opt.arrive.getTime()}|${opt.walkOnly ? "walk" : ""}`;

function pruneEntries(entries, laterBetter) {
  const byRoute = new Map();
  for (const e of entries) {
    let list = byRoute.get(e.routeIdx);
    if (!list) { list = []; byRoute.set(e.routeIdx, list); }
    list.push(e);
  }
  const out = [];
  for (const list of byRoute.values()) {
    let dedup = [...new Map(list.map((e) => [`${e.routeIdx}|${e.stopIdx}`, e])).values()];
    if (dedup.some((e) => e.walkM === 0)) dedup = dedup.filter((e) => e.walkM === 0);
    const frontier = dedup.filter(
      (e) => !dedup.some((o) => o !== e && o.walkM <= e.walkM && (laterBetter ? o.seq >= e.seq : o.seq <= e.seq) && (o.walkM < e.walkM || o.seq !== e.seq)),
    );
    frontier.sort((a, b) => a.walkM - b.walkM);
    out.push(...frontier.slice(0, 4));
  }
  return out;
}

export function generateCandidates(planFrom, planTo, planModes = null) {
  const { ROUTES, STOPS, GROUPS, stopRoutes, groupByStopIdx } = store;
  const allowBus = planModes ? planModes.bus !== false : true;
  const allowTram = planModes ? planModes.tram !== false : true;
  if (!allowBus && !allowTram) return [];
  const routeAllowed = (r) => {
    if (!r || r.special) return false;
    return r.co === "TRAM" ? allowTram : allowBus;
  };
  const fromPoint = endpointPoint(planFrom);
  const toPoint = endpointPoint(planTo);

  const rawFrom = [];
  const seenFromGroups = new Set();
  const addFromGroup = (g, walk) => {
    if (!g || seenFromGroups.has(g.idx)) return;
    seenFromGroups.add(g.idx);
    for (const m of g.members) {
      for (const e of stopRoutes[m]) {
        if (!routeAllowed(ROUTES[e.routeIdx])) continue;
        rawFrom.push({
          stopIdx: m,
          routeIdx: e.routeIdx,
          seq: e.seq,
          startWalk: walk ? { ...walk, stopIdx: m, distM: Math.round(haversineM(walk.lat, walk.lng, STOPS[m].lat, STOPS[m].lng)) } : null,
          walkM: 0,
        });
      }
    }
  };
  if (planFrom.type === "place" || planFrom.type === "mtr") {
    const walkBase = { placeTc: fromPoint.nameTc, placeEn: fromPoint.nameEn, lat: fromPoint.lat, lng: fromPoint.lng, endpointGroupIdx: null };
    for (const { g } of nearestGroups(fromPoint.lat, fromPoint.lng, 600, 30)) addFromGroup(g, walkBase);
    // Ensure nearby HK Tramways stops within 500 m are never crowded out by dense bus hubs (e.g. Central / Causeway Bay)
    if (allowTram) {
      for (const { g } of nearestGroups(fromPoint.lat, fromPoint.lng, 500, 90).filter((x) => x.g.cos.includes("TRAM")).slice(0, 4)) {
        addFromGroup(g, walkBase);
      }
    }
  } else {
    const g = GROUPS[planFrom.idx];
    const walkBase = { placeTc: g.nameTc, placeEn: g.nameEn, lat: g.lat, lng: g.lng, endpointGroupIdx: g.idx };
    addFromGroup(g, null);
    for (const { g: ng, dist } of nearbyGroupsOf(g, 250).slice(0, 8)) {
      if (dist <= 0) continue;
      addFromGroup(ng, walkBase);
    }
    if (allowTram) {
      for (const { g: ng, dist } of nearbyGroupsOf(g, 450).filter((x) => x.g.cos.includes("TRAM")).slice(0, 4)) {
        addFromGroup(ng, dist <= 80 ? null : walkBase);
      }
    }
  }
  for (const e of rawFrom) e.walkM = e.startWalk ? e.startWalk.distM : 0;
  const fromEntries = pruneEntries(rawFrom.filter((e) => !e.startWalk || e.walkM <= 650), true);

  const rawDest = [];
  const seenDestGroups = new Set();
  const addDestGroup = (g, walk) => {
    if (!g || seenDestGroups.has(g.idx)) return;
    seenDestGroups.add(g.idx);
    for (const m of g.members) {
      for (const e of stopRoutes[m]) {
        if (!routeAllowed(ROUTES[e.routeIdx])) continue;
        rawDest.push({
          stopIdx: m,
          routeIdx: e.routeIdx,
          seq: e.seq,
          endWalk: walk ? { ...walk, stopIdx: m, distM: Math.round(haversineM(walk.lat, walk.lng, STOPS[m].lat, STOPS[m].lng)) } : null,
          walkM: 0,
        });
      }
    }
  };
  if (planTo.type === "place" || planTo.type === "mtr") {
    const walkBase = { placeTc: toPoint.nameTc, placeEn: toPoint.nameEn, lat: toPoint.lat, lng: toPoint.lng, endpointGroupIdx: null };
    for (const { g } of nearestGroups(toPoint.lat, toPoint.lng, 600, 30)) addDestGroup(g, walkBase);
    if (allowTram) {
      for (const { g } of nearestGroups(toPoint.lat, toPoint.lng, 500, 90).filter((x) => x.g.cos.includes("TRAM")).slice(0, 4)) {
        addDestGroup(g, walkBase);
      }
    }
  } else {
    const g = GROUPS[planTo.idx];
    const walkBase = { placeTc: g.nameTc, placeEn: g.nameEn, lat: g.lat, lng: g.lng, endpointGroupIdx: g.idx };
    addDestGroup(g, null);
    for (const { g: ng } of nearbyGroupsOf(g, 120)) addDestGroup(ng, null);
    for (const { g: ng } of nearbyGroupsOf(g, 400).filter((x) => x.dist > 120).slice(0, 10)) {
      addDestGroup(ng, walkBase);
    }
    if (allowTram) {
      for (const { g: ng, dist } of nearbyGroupsOf(g, 450).filter((x) => x.g.cos.includes("TRAM")).slice(0, 4)) {
        addDestGroup(ng, dist <= 120 ? null : walkBase);
      }
    }
  }
  for (const e of rawDest) e.walkM = e.endWalk ? e.endWalk.distM : 0;
  const destByRoute = new Map();
  for (const e of pruneEntries(rawDest.filter((e) => !e.endWalk || e.walkM <= 650), false)) {
    let list = destByRoute.get(e.routeIdx);
    if (!list) { list = []; destByRoute.set(e.routeIdx, list); }
    list.push(e);
  }

  const destBoardByStop = new Map();
  for (const [routeIdx, destEntries] of destByRoute) {
    const r = ROUTES[routeIdx];
    for (const de of destEntries) {
      for (let pos = 0; pos < de.seq - 1; pos++) {
        const si = r.stopIdxs[pos];
        let list = destBoardByStop.get(si);
        if (!list) { list = []; destBoardByStop.set(si, list); }
        list.push({
          routeIdx,
          boardSeq: pos + 1,
          boardStopIdx: si,
          destEntry: de,
          score: (legRideMin(r, pos + 1, de.seq) ?? 999) + de.walkM / 80,
        });
      }
    }
  }
  for (const [si, list] of destBoardByStop) {
    list.sort((a, b) => a.score - b.score);
    const seenRoute = new Set();
    const kept = [];
    for (const fin of list) {
      if (seenRoute.has(fin.routeIdx)) continue;
      seenRoute.add(fin.routeIdx);
      kept.push(fin);
      if (kept.length >= 8) break;
    }
    destBoardByStop.set(si, kept);
  }

  const candidates = [];
  const seenSig = new Set();
  const pairBest = new Map(); // route-tuple -> best { fastRough, cheapFare, count } to prune redundant same-corridor stops early
  let bestRough = Infinity, bestFare = Infinity;
  let twoTransferRoughCap = Infinity;
  let twoTransferFareBench = Infinity;
  let hasFewer = false;

  const addCandidate = (legs, walks, startWalk, endWalk) => {
    const n = legs.length;
    if (n === 2) {
      if (ROUTES[legs[0].routeIdx].route === ROUTES[legs[1].routeIdx].route) return;
    } else if (n === 3) {
      const rn0 = ROUTES[legs[0].routeIdx].route;
      const rn1 = ROUTES[legs[1].routeIdx].route;
      const rn2 = ROUTES[legs[2].routeIdx].route;
      if (rn0 === rn1 || rn0 === rn2 || rn1 === rn2) return;
    }

    let rough = 0;
    if (startWalk) rough += startWalk.distM / 80;
    if (endWalk) rough += endWalk.distM / 80;
    for (let i = 0; i < n; i++) {
      const l = legs[i];
      rough += legRideMin(ROUTES[l.routeIdx], l.boardSeq, l.alightSeq) ?? 999;
      if (i > 0) rough += 6 + (walks[i - 1] ? walks[i - 1].straightM / 80 : 0);
    }
    rough = Math.round(rough);

    // Fast time-only rejection before fare calculation & string allocations
    if (n >= 3 && hasFewer && rough > twoTransferRoughCap) return;
    if (candidates.length > 2500 && rough > bestRough + 35) return;

    let fareEst = 0, fareKnown = true;
    for (let i = 0; i < n; i++) {
      const l = legs[i];
      const f = legFare(ROUTES[l.routeIdx], l.boardSeq, l.alightSeq);
      if (f) fareEst += f.fare;
      else fareKnown = false;
    }
    if (!fareKnown) fareEst = Infinity;

    if (n >= 3 && hasFewer && rough > bestRough + 20 && !(fareEst < twoTransferFareBench && rough <= twoTransferRoughCap)) return;
    if (candidates.length > 1500 && rough > bestRough + 25 && fareEst >= bestFare) return;

    // Cap redundant corridor stops for the exact same route combination (pool keeps <= 3 per pair anyway)
    const pairKey = n === 1
      ? String(legs[0].routeIdx)
      : n === 2
        ? `${legs[0].routeIdx}+${legs[1].routeIdx}`
        : `${legs[0].routeIdx}+${legs[1].routeIdx}+${legs[2].routeIdx}`;
    const pb = pairBest.get(pairKey);
    if (pb) {
      if (pb.count >= 4 && rough >= pb.fastRough + 2 && fareEst >= pb.cheapFare) return;
      if (rough < pb.fastRough) pb.fastRough = rough;
      if (fareEst < pb.cheapFare) pb.cheapFare = fareEst;
      pb.count++;
    } else {
      pairBest.set(pairKey, { fastRough: rough, cheapFare: fareEst, count: 1 });
    }

    const sig = legs.map((l) => `${l.routeIdx}:${groupByStopIdx.get(l.boardStopIdx)?.idx ?? l.boardStopIdx}>${groupByStopIdx.get(l.alightStopIdx)?.idx ?? l.alightStopIdx}`).join("+")
      + `|${startWalk?.stopIdx ?? ""}|${endWalk?.stopIdx ?? ""}`;
    if (seenSig.has(sig)) return;
    seenSig.add(sig);
    if (rough < bestRough) bestRough = rough;
    if (fareEst < bestFare) bestFare = fareEst;
    candidates.push({ legs, walks, startWalk, endWalk, rough, fareEst });
  };
  const legOf = (routeIdx, boardStopIdx, boardSeq, alightStopIdx, alightSeq) => ({
    routeIdx, boardStopIdx, boardSeq, alightStopIdx, alightSeq,
  });

  // Direct
  for (const fr of fromEntries) {
    for (const de of destByRoute.get(fr.routeIdx) || []) {
      if (fr.seq < de.seq) addCandidate([legOf(fr.routeIdx, fr.stopIdx, fr.seq, de.stopIdx, de.seq)], [], fr.startWalk, de.endWalk);
    }
  }

  const transferBoardCache = new Map();
  const transferBoards = (alightStopIdx) => {
    if (transferBoardCache.has(alightStopIdx)) return transferBoardCache.get(alightStopIdx);
    const g = groupByStopIdx.get(alightStopIdx);
    const out = [];
    if (g) {
      for (const m of g.members) {
        const straight = Math.round(haversineM(STOPS[alightStopIdx].lat, STOPS[alightStopIdx].lng, STOPS[m].lat, STOPS[m].lng));
        out.push({ stopIdx: m, walk: straight <= 80 ? null : { fromStopIdx: alightStopIdx, toStopIdx: m, straightM: straight } });
      }
      for (const { g: ng } of nearbyGroupsOf(g, 400)) {
        for (const m of ng.members) {
          const straight = Math.round(haversineM(STOPS[alightStopIdx].lat, STOPS[alightStopIdx].lng, STOPS[m].lat, STOPS[m].lng));
          if (straight <= 400) out.push({ stopIdx: m, walk: { fromStopIdx: alightStopIdx, toStopIdx: m, straightM: straight } });
        }
      }
    }
    out.sort((a, b) => (a.walk?.straightM ?? 0) - (b.walk?.straightM ?? 0));
    const perGroup = new Map();
    const capped = [];
    for (const b of out) {
      if (b.walk) {
        const bg = groupByStopIdx.get(b.stopIdx);
        const n = perGroup.get(bg?.idx) || 0;
        if (n >= 4) continue;
        perGroup.set(bg?.idx, n + 1);
      }
      capped.push(b);
      if (capped.length >= 60) break;
    }
    transferBoardCache.set(alightStopIdx, capped);
    return capped;
  };

  const canComplete = new Set();
  for (const si of destBoardByStop.keys()) {
    canComplete.add(si);
    const g = groupByStopIdx.get(si);
    if (g) {
      for (const m of g.members) canComplete.add(m);
      for (const { g: ng } of nearbyGroupsOf(g, 400)) for (const m of ng.members) canComplete.add(m);
    }
  }

  // One transfer
  for (const fr of fromEntries) {
    const r = ROUTES[fr.routeIdx];
    const startW = fr.startWalk ? fr.startWalk.distM / 80 : 0;
    for (let pos = fr.seq; pos < r.stopIdxs.length; pos++) {
      const alightStopIdx = r.stopIdxs[pos];
      if (!canComplete.has(alightStopIdx)) continue;
      const leg1Ride = legRideMin(r, fr.seq, pos + 1) ?? 999;
      if (candidates.length > 500 && startW + leg1Ride + 6 > bestRough + 45) continue;
      for (const tb of transferBoards(alightStopIdx)) {
        const fins = destBoardByStop.get(tb.stopIdx);
        if (!fins) continue;
        const tWalk = tb.walk ? tb.walk.straightM / 80 : 0;
        for (const fin of fins) {
          if (fin.routeIdx === fr.routeIdx) continue;
          // fins are sorted by fin.score ascending; stop early once far slower than best
          if (candidates.length > 500 && startW + leg1Ride + 6 + tWalk + fin.score > bestRough + 45) break;
          addCandidate(
            [
              legOf(fr.routeIdx, fr.stopIdx, fr.seq, alightStopIdx, pos + 1),
              legOf(fin.routeIdx, fin.boardStopIdx, fin.boardSeq, fin.destEntry.stopIdx, fin.destEntry.seq),
            ],
            [tb.walk],
            fr.startWalk,
            fin.destEntry.endWalk,
          );
        }
      }
    }
  }

  // Two transfers
  const fewer = candidates.filter((c) => c.legs.length <= 2);
  hasFewer = fewer.length > 0;
  const bestFewerRough = fewer.reduce((m, c) => Math.min(m, c.rough), Infinity);
  const bestFewerFare = fewer.reduce((m, c) => Math.min(m, c.fareEst), Infinity);
  const twoCap = bestFewerRough === Infinity ? 360 : bestFewerRough + 45;
  twoTransferRoughCap = twoCap;
  twoTransferFareBench = bestFewerFare;
  const distToDest = (si) => haversineM(STOPS[si].lat, STOPS[si].lng, toPoint.lat, toPoint.lng);
  const partials = [];
  for (const fr of fromEntries) {
    const r = ROUTES[fr.routeIdx];
    const startW = fr.startWalk ? fr.startWalk.distM / 80 : 0;
    for (let pos = fr.seq; pos < r.stopIdxs.length; pos++) {
      const alightStopIdx = r.stopIdxs[pos];
      const ride = legRideMin(r, fr.seq, pos + 1) ?? 999;
      const rough = ride + startW;
      const dDest = distToDest(alightStopIdx);
      if (rough + 12 + dDest / 800 > twoCap) continue;
      partials.push({
        fr, alightStopIdx, alightSeq: pos + 1, rough,
        score: rough + dDest / 800,
        fare: legFare(r, fr.seq, pos + 1)?.fare ?? Infinity,
      });
    }
  }
  const partialsByAlight = new Map();
  for (const p of partials) {
    const list = partialsByAlight.get(p.alightStopIdx) || [];
    if (list.some((o) => o.rough <= p.rough && o.fare <= p.fare)) continue;
    const kept = list.filter((o) => !(p.rough <= o.rough && p.fare <= o.fare));
    kept.push(p);
    if (kept.length > 3) {
      kept.sort((a, b) => a.rough - b.rough);
      const cheapest = [...kept].sort((a, b) => a.fare - b.fare)[0];
      const trimmed = kept.slice(0, 2);
      if (!trimmed.includes(cheapest)) trimmed.push(cheapest);
      partialsByAlight.set(p.alightStopIdx, trimmed);
    } else {
      partialsByAlight.set(p.alightStopIdx, kept);
    }
  }
  const allPartials = [...partialsByAlight.values()].flat().sort((a, b) => a.score - b.score);
  const partialCap = bestFewerRough === Infinity ? 320 : fewer.length >= 20 ? 32 : 80;
  const selected = [];
  const selectedSet = new Set();
  const perRoute = new Map();
  const bestPerRoute = new Map();
  for (const p of allPartials) if (!bestPerRoute.has(p.fr.routeIdx)) bestPerRoute.set(p.fr.routeIdx, p);
  for (const p of [...bestPerRoute.values(), ...allPartials]) {
    if (selected.length >= partialCap) break;
    if (selectedSet.has(p)) continue;
    if ((perRoute.get(p.fr.routeIdx) || 0) >= 30) continue;
    perRoute.set(p.fr.routeIdx, (perRoute.get(p.fr.routeIdx) || 0) + 1);
    selectedSet.add(p);
    selected.push(p);
  }
  const canCompletePosCache = new Map();
  const canCompletePositions = (routeIdx) => {
    if (canCompletePosCache.has(routeIdx)) return canCompletePosCache.get(routeIdx);
    const r = ROUTES[routeIdx];
    const positions = [];
    r.stopIdxs.forEach((si, pos) => { if (canComplete.has(si)) positions.push(pos); });
    canCompletePosCache.set(routeIdx, positions);
    return positions;
  };
  for (const part of selected) {
    // Exact fare lower-bound: if leg 1 alone costs >= bestFewerFare, this 2-transfer branch
    // can never beat bestFewerFare, so its strict time cap is bestFewerRough + 20.
    const branchCap = hasFewer && part.fare >= bestFewerFare ? bestFewerRough + 20 : twoCap;
    if (part.rough + 12 + distToDest(part.alightStopIdx) / 800 > branchCap) continue;
    const midBoards = new Map();
    for (const tb1 of transferBoards(part.alightStopIdx)) {
      for (const mid of stopRoutes[tb1.stopIdx]) {
        if (mid.routeIdx === part.fr.routeIdx || ROUTES[mid.routeIdx].special) continue;
        const key = `${mid.routeIdx}|${mid.seq}`;
        const prev = midBoards.get(key);
        if (!prev || (tb1.walk?.straightM ?? 0) < (prev.tb1.walk?.straightM ?? 0)) midBoards.set(key, { tb1, mid });
      }
    }
    const rn0 = ROUTES[part.fr.routeIdx].route;
    for (const { tb1, mid } of midBoards.values()) {
      const r2 = ROUTES[mid.routeIdx];
      if (r2.route === rn0) continue;
      const w1 = tb1.walk ? tb1.walk.straightM / 80 : 0;
      for (const pos of canCompletePositions(mid.routeIdx)) {
        if (pos < mid.seq) continue;
        const midAlight = r2.stopIdxs[pos];
        const rough2 = part.rough + 6 + w1 + (legRideMin(r2, mid.seq, pos + 1) ?? 999);
        if (rough2 + 6 + distToDest(midAlight) / 800 > branchCap) continue;
        for (const tb2 of transferBoards(midAlight)) {
          const fins = destBoardByStop.get(tb2.stopIdx);
          if (!fins) continue;
          const baseRough = rough2 + 6 + (tb2.walk ? tb2.walk.straightM / 80 : 0);
          if (baseRough > branchCap) continue;
          for (const fin of fins) {
            if (baseRough + fin.score > branchCap) break; // fins sorted by fin.score ascending
            if (fin.routeIdx === mid.routeIdx || fin.routeIdx === part.fr.routeIdx) continue;
            addCandidate(
              [
                legOf(part.fr.routeIdx, part.fr.stopIdx, part.fr.seq, part.alightStopIdx, part.alightSeq),
                legOf(mid.routeIdx, tb1.stopIdx, mid.seq, midAlight, pos + 1),
                legOf(fin.routeIdx, fin.boardStopIdx, fin.boardSeq, fin.destEntry.stopIdx, fin.destEntry.seq),
              ],
              [tb1.walk, tb2.walk],
              part.fr.startWalk,
              fin.destEntry.endWalk,
            );
          }
        }
      }
    }
  }
  return candidates;
}

async function resolveCandidateWalks(batch) {
  const { STOPS } = store;
  const jobs = new Map();
  const jobFor = (from, to, straightM, capM) => {
    const key = `${from.lat.toFixed(5)},${from.lng.toFixed(5)}>${to.lat.toFixed(5)},${to.lng.toFixed(5)}|${capM}`;
    if (!jobs.has(key)) jobs.set(key, resolveWalkRoute(from, to, straightM, capM));
    return jobs.get(key);
  };
  const pending = [];
  for (const c of batch) {
    c._walkRoutes = c.walks.map((w) => (w ? jobFor(STOPS[w.fromStopIdx], STOPS[w.toStopIdx], w.straightM, 800) : null));
    c._startRoute = c.startWalk ? jobFor(c.startWalk, STOPS[c.startWalk.stopIdx], c.startWalk.distM, 1200) : null;
    c._endRoute = c.endWalk ? jobFor(STOPS[c.endWalk.stopIdx], c.endWalk, c.endWalk.distM, 1200) : null;
    pending.push(...c._walkRoutes.filter(Boolean), c._startRoute, c._endRoute);
  }
  await Promise.all(pending.filter(Boolean));
  const feasible = [];
  for (const c of batch) {
    c.walkRoutes = await Promise.all(c._walkRoutes.map((p) => p || Promise.resolve(null)));
    c.startRoute = c._startRoute ? await c._startRoute : null;
    c.endRoute = c._endRoute ? await c._endRoute : null;
    if (c.walkRoutes.some((w) => w && !w.feasible)) continue;
    feasible.push(c);
  }
  return feasible;
}

export async function pickDeparture(r, boardStopIdx, ready, now) {
  const ms = ready.getTime();
  if (ms >= now.getTime() - 10 * 60000 && ms <= now.getTime() + 150 * 60000) {
    const res = await liveEtasAtStop(r, store.STOPS[boardStopIdx]);
    for (let i = 0; i < res.etas.length; i++) {
      const t = Date.parse(res.etas[i].eta);
      if (Number.isFinite(t) && t >= ms - 30000) {
        return { dep: new Date(t), basis: "live", following: res.etas.slice(i + 1, i + 3).map((x) => new Date(x.eta)) };
      }
    }
  }
  const sd = nextDepartureFromBands(r, ready);
  if (sd) {
    const following = [];
    for (let k = 1; k <= 2; k++) {
      const t = new Date(sd.dep.getTime() + k * sd.headwayMin * 60000);
      if (t.getTime() <= sd.lastDep.getTime()) following.push(t);
    }
    return { dep: sd.dep, basis: "scheduled", following };
  }
  // MTR Bus (K12-K18 / K51-K76 / 506) static CSVs omit GTFS frequency bands; when connecting >25 min ahead,
  // estimate feeder headway during standard MTR Bus daytime operating hours (05:45-23:45 HKT).
  if (r.co === "MTRB" && !r.bands?.length) {
    const p = hktParts(ready);
    const isPeakOnly = /^(K14|K18|K52P|K58|K75S)$/.test(r.routeUp);
    const okHour = isPeakOnly
      ? isPeakAt(ready)
      : p.minutes >= 5 * 60 + 45 && p.minutes <= 23 * 60 + 45;
    if (okHour) {
      const hw = isPeakAt(ready) ? 8 : 12;
      const waitM = Math.round(hw / 2);
      const dep = new Date(ms + waitM * 60000);
      return {
        dep,
        basis: "scheduled",
        following: [new Date(dep.getTime() + hw * 60000), new Date(dep.getTime() + 2 * hw * 60000)],
      };
    }
  }
  return null;
}

async function evaluateCandidate(cand, readyStart, ctx) {
  const { ROUTES, STOPS, groupByStopIdx } = store;
  const legs = [];
  let ready = readyStart, totalFare = 0, fareComplete = true, allLive = true, anyLive = false;
  let nextDeps = [], nextDepFlags = [], prevArrival = null;
  const pathStopNames = [];

  const pushPlaceWalk = (w, route, kind, dep) => {
    const wr = route || estimatedWalk(w.distM);
    const stop = STOPS[w.stopIdx];
    const arr = new Date(dep.getTime() + wr.walkMin * 60000);
    legs.push({
      kind: "walk", walkKind: kind,
      boardTc: kind === "place-start" ? w.placeTc : stop.nameTc,
      alightTc: kind === "place-start" ? stop.nameTc : w.placeTc,
      boardGroupIdx: kind === "place-start" ? w.endpointGroupIdx : groupByStopIdx.get(w.stopIdx)?.idx,
      alightGroupIdx: kind === "place-start" ? groupByStopIdx.get(w.stopIdx)?.idx : w.endpointGroupIdx,
      boardLat: kind === "place-start" ? w.lat : stop.lat,
      boardLng: kind === "place-start" ? w.lng : stop.lng,
      alightLat: kind === "place-start" ? stop.lat : w.lat,
      alightLng: kind === "place-start" ? stop.lng : w.lng,
      dep, arr, distM: wr.distM, walkMin: wr.walkMin, straightM: w.distM, walkBasis: wr.basis, walkPath: wr.path,
    });
    return arr;
  };

  if (cand.startWalk) ready = pushPlaceWalk(cand.startWalk, cand.startRoute, "place-start", readyStart);
  for (let i = 0; i < cand.legs.length; i++) {
    const leg = cand.legs[i];
    const walk = i > 0 ? cand.walks[i - 1] : null;
    if (walk) {
      const wr = cand.walkRoutes[i - 1] || estimatedWalk(walk.straightM);
      const fromS = STOPS[walk.fromStopIdx], toS = STOPS[walk.toStopIdx];
      legs.push({
        kind: "walk", walkKind: "transfer",
        boardTc: fromS.nameTc, alightTc: toS.nameTc,
        boardGroupIdx: groupByStopIdx.get(walk.fromStopIdx)?.idx,
        alightGroupIdx: groupByStopIdx.get(walk.toStopIdx)?.idx,
        boardLat: fromS.lat, boardLng: fromS.lng, alightLat: toS.lat, alightLng: toS.lng,
        dep: prevArrival, arr: prevArrival ? new Date(prevArrival.getTime() + wr.walkMin * 60000) : null,
        distM: wr.distM, walkMin: wr.walkMin, straightM: walk.straightM, walkBasis: wr.basis, walkPath: wr.path,
      });
      ready = new Date(ready.getTime() + wr.walkMin * 60000);
    }
    const r = ROUTES[leg.routeIdx];
    if (i > 0 && prevArrival && ready.getTime() < prevArrival.getTime() + 120000) {
      ready = new Date(prevArrival.getTime() + 120000);
    }
    const picked = await pickDeparture(r, leg.boardStopIdx, ready, ctx.now);
    if (!picked || picked.dep.getTime() - ready.getTime() > 150 * 60000) return null;
    if (picked.basis === "live") anyLive = true;
    else allLive = false;
    const depList = [picked.dep, ...picked.following].slice(0, 3);
    const depFlags = annotateFirstLast(r, leg.boardSeq, depList.map((d) => ({ eta: d.toISOString() })));
    const flags = depFlags[0] || { isFirst: false, isLast: false };
    if (i === 0) { nextDeps = depList; nextDepFlags = depFlags; }
    const ride = legRideMin(r, leg.boardSeq, leg.alightSeq, picked.dep);
    if (ride == null) return null;
    const arr = new Date(picked.dep.getTime() + ride * 60000);
    const fare = legFare(r, leg.boardSeq, leg.alightSeq, picked.dep);
    if (!fare) fareComplete = false;
    else totalFare += fare.fare;
    if (ctx.traffic.length) {
      for (let s = leg.boardSeq; s <= leg.alightSeq; s++) pathStopNames.push(STOPS[r.stopIdxs[s - 1]].nameTc);
    }
    const boardStop = STOPS[leg.boardStopIdx], alightStop = STOPS[leg.alightStopIdx];
    legs.push({
      kind: "bus", r, routeIdx: leg.routeIdx, boardSeq: leg.boardSeq, alightSeq: leg.alightSeq,
      boardTc: boardStop.nameTc, alightTc: alightStop.nameTc,
      boardGroupIdx: groupByStopIdx.get(leg.boardStopIdx)?.idx,
      alightGroupIdx: groupByStopIdx.get(leg.alightStopIdx)?.idx,
      boardLat: boardStop.lat, boardLng: boardStop.lng, alightLat: alightStop.lat, alightLng: alightStop.lng,
      dep: picked.dep, arr, basis: picked.basis, isFirst: flags.isFirst, isLast: flags.isLast,
      fare: fare ? fare.fare : null, fareKind: fare ? fare.kind : null, fareTapOut: fare ? fare.tapOut : false,
      stopsTravelled: leg.alightSeq - leg.boardSeq,
    });
    ready = arr;
    prevArrival = arr;
  }
  const busLegs = legs.filter((l) => l.kind === "bus");
  if (!busLegs.length || !prevArrival) return null;
  let arrive = prevArrival;
  if (cand.endWalk) arrive = pushPlaceWalk(cand.endWalk, cand.endRoute, "place-end", prevArrival);
  const firstBusDep = busLegs[0].dep;
  const startWalkMin = cand.startWalk ? (cand.startRoute || estimatedWalk(cand.startWalk.distM)).walkMin : 0;
  const depart = new Date(firstBusDep.getTime() - startWalkMin * 60000);
  if (cand.startWalk && legs[0]?.kind === "walk") { legs[0].dep = depart; legs[0].arr = firstBusDep; }
  const waitMin = ctx.mode === "arrive" ? 0 : Math.max(0, Math.round((depart.getTime() - readyStart.getTime()) / 60000));
  const cos = busLegs.map((l) => l.r.co);
  const bbiNote = cos.length > 1 && cos.every((c) => c === cos[0] || (["KMB", "LWB"].includes(c) && ["KMB", "LWB"].includes(cos[0])));
  const alerts = trafficForStops(ctx.traffic, pathStopNames).slice(0, 3)
    .map((t) => ({ category: t.category, headingTc: t.headingTc, contentTc: t.contentTc.slice(0, 160) }));
  const noticeWarnings = [];
  cand.legs.forEach((leg, legIdx) => {
    const r = ROUTES[leg.routeIdx];
    const out = busLegs[legIdx];
    for (const n of noticesForRoute(r, out.dep.getTime())) {
      if (n.status !== "active") continue;
      let stopTc = null;
      if (n.kind === "diversion") stopTc = n.affectedStopTc;
      else if (n.stopSeqs.includes(leg.boardSeq)) stopTc = out.boardTc;
      else if (n.stopSeqs.includes(leg.alightSeq)) stopTc = out.alightTc;
      else continue;
      const w = { kind: n.kind, route: r.route, stopTc, summaryTc: n.summaryTc, periodLabel: n.periodLabel, url: n.url };
      if (!noticeWarnings.some((x) => x.kind === w.kind && x.route === w.route && x.stopTc === w.stopTc && x.url === w.url)) {
        noticeWarnings.push(w);
      }
    }
  });
  const durationMin = Math.round((arrive.getTime() - depart.getTime()) / 60000);
  return {
    legs, nextDeps, nextDepFlags,
    totalFare: fareComplete ? Math.round(totalFare * 10) / 10 : null,
    fareComplete, depart, arrive, durationMin, waitMin,
    totalMin: durationMin + waitMin,
    walkOnly: false, transfers: cand.legs.length - 1,
    basis: allLive ? "live" : anyLive ? "mixed" : "scheduled",
    late: false, rainWalk: false, bbiNote,
    trafficAlerts: alerts, noticeWarnings: noticeWarnings.slice(0, 4),
  };
}

export async function computePlan({ planFrom, planTo, planMode, planTimeVal, planModes = null }) {
  const now = new Date();
  const target = planMode !== "now" ? parseHktDateTimeLocal(planTimeVal) : null;
  const planTime = target || now;
  const nearTerm = planTime.getTime() >= now.getTime() - 30 * 60000 && planTime.getTime() <= now.getTime() + 3 * 3600000;
  const fromPoint = endpointPoint(planFrom);
  const toPoint = endpointPoint(planTo);
  const same =
    (planFrom.type === "place" && planTo.type === "place" && planFrom.place.id === planTo.place.id)
    || (planFrom.type === "group" && planTo.type === "group" && planFrom.idx === planTo.idx)
    || haversineM(fromPoint.lat, fromPoint.lng, toPoint.lat, toPoint.lng) <= 60;
  if (same) return { options: [], raining: false, messageTc: "起點和目的地相同（或非常接近），毋須搭車，步行即可到達。", noServiceCount: 0 };
  if (
    flat(fromPoint.nameTc) && flat(fromPoint.nameTc) === flat(toPoint.nameTc)
    && haversineM(fromPoint.lat, fromPoint.lng, toPoint.lat, toPoint.lng) <= 800
  ) {
    return {
      options: [], raining: false, noServiceCount: 0,
      messageTc: `起點同目的地都係「${fromPoint.nameTc}」（同名車站，相距約 ${Math.round(haversineM(fromPoint.lat, fromPoint.lng, toPoint.lat, toPoint.lng))} 米），毋須搭車兜圈，步行過去即可；如果想去另一個同名車站，請喺建議入面揀啱方向嗰個。`,
    };
  }
  const [weather, traffic] = await Promise.all([
    fetchWeather().catch(() => null),
    nearTerm ? fetchTrafficNews().catch(() => []) : Promise.resolve([]),
    loadNotices(),
    loadBbi(),
  ]);
  const walkWeather = nearTerm ? walkWeatherAt([fromPoint, toPoint], weather) : walkWeatherAt([], null);
  const raining = walkWeather.raining;
  const adverseWalk = walkWeather.adverseWalk;
  const rainDistricts = walkWeather.rainDistricts;
  const ctx = { now, mode: planMode, traffic: nearTerm ? traffic : [] };
  const candidates = generateCandidates(planFrom, planTo, planModes);

  const totalWalkM = (c) =>
    c.walks.reduce((sum, w) => sum + (w ? w.straightM : 0), 0)
    + (c.startWalk ? c.startWalk.distM : 0)
    + (c.endWalk ? c.endWalk.distM : 0);
  const byTime = [...candidates].sort((a, b) => a.rough - b.rough || a.fareEst - b.fareEst);
  const byFare = [...candidates].sort((a, b) => a.fareEst - b.fareEst || a.rough - b.rough);
  const byTransfers = [...candidates].sort((a, b) => a.legs.length - b.legs.length || a.rough - b.rough || a.fareEst - b.fareEst);
  const dominated = new Set();
  if (candidates.length > 26) {
    const leaders = byTime.slice(0, 60);
    for (const c of candidates) {
      if (leaders.some((a) => a !== c && a.rough + 25 <= c.rough && a.fareEst <= c.fareEst && a.legs.length <= c.legs.length && totalWalkM(a) <= totalWalkM(c))) {
        dominated.add(c);
      }
    }
  }
  const pool = [], inPool = new Set();
  const pairCount = new Map(), firstLegCount = new Map(), firstRouteCount = new Map(), middleRouteCount = new Map();
  const tryAdd = (c, cap) => {
    if (pool.length >= 72 || inPool.has(c) || dominated.has(c)) return;
    const pair = c.legs.map((l) => l.routeIdx).join("+");
    const first = c.legs[0];
    const firstKey = `${first.routeIdx}:${first.boardStopIdx}>${first.alightStopIdx}`;
    const middleRoute = c.legs[1]?.routeIdx;
    if (cap && (pairCount.get(pair) || 0) >= 3) return;
    if (cap && (firstLegCount.get(firstKey) || 0) >= 4) return;
    if (cap && (firstRouteCount.get(first.routeIdx) || 0) >= 20) return;
    if (cap && middleRoute != null && (middleRouteCount.get(middleRoute) || 0) >= 20) return;
    pairCount.set(pair, (pairCount.get(pair) || 0) + 1);
    firstLegCount.set(firstKey, (firstLegCount.get(firstKey) || 0) + 1);
    firstRouteCount.set(first.routeIdx, (firstRouteCount.get(first.routeIdx) || 0) + 1);
    if (middleRoute != null) middleRouteCount.set(middleRoute, (middleRouteCount.get(middleRoute) || 0) + 1);
    inPool.add(c);
    pool.push(c);
  };
  byTime.slice(0, 36).forEach((c) => tryAdd(c, true));
  byFare.slice(0, 24).forEach((c) => tryAdd(c, true));
  byTransfers.slice(0, 18).forEach((c) => tryAdd(c, true));
  for (const c of byTime) { if (pool.length >= 72) break; tryAdd(c, true); }
  for (const c of byTime) { if (pool.length >= 48) break; tryAdd(c, false); }
  {
    const fewerCands = candidates.filter((c) => c.legs.length <= 2);
    const bestFewerRough = fewerCands.reduce((m, c) => Math.min(m, c.rough), Infinity);
    const bestFewerFare = fewerCands.reduce((m, c) => Math.min(m, c.fareEst), Infinity);
    const competitiveTwo = (c) =>
      c.legs.length === 3
      && (bestFewerRough === Infinity || c.rough <= bestFewerRough + 20 || (c.fareEst < bestFewerFare && c.rough <= bestFewerRough + 45));
    const fewer = (c) => c.legs.length <= 2;
    const promote = [
      ...new Set([
        ...byTime.filter(fewer).slice(0, 3),
        ...byFare.filter(fewer).slice(0, 3),
        ...byTime.filter(competitiveTwo).slice(0, 2),
        ...byFare.filter(competitiveTwo).slice(0, 2),
      ]),
    ].filter((c) => !dominated.has(c));
    const promoteSet = new Set(promote);
    const rest = pool.filter((c) => !promoteSet.has(c));
    for (const c of promote) inPool.add(c);
    pool.length = 0;
    pool.push(...rest.slice(0, 16), ...promote, ...rest.slice(16));
    if (pool.length > 72) pool.length = 72;
  }

  const readyStartFor = (cand) => {
    if (planMode === "arrive" && target) {
      const allowance = 20 * cand.legs.length - 6 * (cand.legs.length - 1);
      const rs = new Date(target.getTime() - (cand.rough + allowance) * 60000);
      return rs.getTime() < now.getTime() ? now : rs;
    }
    if (planMode === "leave" && target) return target;
    return now;
  };

  const evaluateBatch = async (batch) => {
    const feasible = await resolveCandidateWalks(batch);
    const results = await mapLimit(feasible.slice(0, 26), 8, async (cand) => {
      const readyStart = readyStartFor(cand);
      let opt = await evaluateCandidate(cand, readyStart, ctx);
      if (opt && planMode === "arrive" && target) {
        if (opt.arrive.getTime() > target.getTime()) {
          const earlier = new Date(readyStart.getTime() - (opt.arrive.getTime() - target.getTime()));
          if (earlier.getTime() >= now.getTime() - 60000) {
            const retry = await evaluateCandidate(cand, earlier, ctx);
            if (retry) opt = retry;
          }
        } else if (target.getTime() - opt.arrive.getTime() > 10 * 60000) {
          const later = new Date(readyStart.getTime() + (target.getTime() - opt.arrive.getTime() - 5 * 60000));
          const retry = await evaluateCandidate(cand, later, ctx);
          if (retry && retry.arrive.getTime() <= target.getTime() && retry.depart.getTime() > opt.depart.getTime()) opt = retry;
        }
        opt.late = opt.arrive.getTime() > target.getTime();
      }
      return opt;
    });
    const ok = results.filter(Boolean);
    return { options: ok, noService: Math.min(26, feasible.length) - ok.length, overflow: feasible.slice(26) };
  };

  let evaluated = [], noServiceCount = 0;
  {
    const first = await evaluateBatch(pool.slice(0, 40));
    evaluated = first.options;
    noServiceCount = first.noService;
    let queue = [...first.overflow, ...pool.slice(40)];
    for (let batchNo = 0; evaluated.length < 8 && queue.length && batchNo < 6; batchNo++) {
      const batch = await evaluateBatch(queue.slice(0, 40));
      queue = [...batch.overflow, ...queue.slice(40)];
      evaluated = [...evaluated, ...batch.options];
    }
  }

  // Multi-modal MTR Heavy Rail options (Pure MTR + Hybrid Bus <-> MTR with Free MTR Bus K interchange)
  if (!planModes || planModes.mtr !== false) {
    try {
      const mtrOpts = await generateMtrPlanOptions({
        planFrom,
        planTo,
        fromPoint,
        toPoint,
        planTime,
        planMode,
        target,
        now,
        adverseWalk,
        planModes,
        ctx,
      });
      if (mtrOpts.length) evaluated.push(...mtrOpts);
    } catch { /* non-fatal: keep bus/tram options */ }
  }

  // Walk-only option
  const straight = Math.round(haversineM(fromPoint.lat, fromPoint.lng, toPoint.lat, toPoint.lng));
  if (straight > 60 && straight <= 900) {
    const route = await resolveWalkRoute(fromPoint, toPoint, straight, 1200);
    if (route.feasible) {
      const depart = planMode === "arrive" && target ? new Date(target.getTime() - route.walkMin * 60000) : planTime;
      const arrive = new Date(depart.getTime() + route.walkMin * 60000);
      evaluated.unshift({
        legs: [{
          kind: "walk", walkKind: "walk-only", boardTc: fromPoint.nameTc, alightTc: toPoint.nameTc,
          boardGroupIdx: planFrom.type === "group" ? planFrom.idx : null,
          alightGroupIdx: planTo.type === "group" ? planTo.idx : null,
          boardLat: fromPoint.lat, boardLng: fromPoint.lng, alightLat: toPoint.lat, alightLng: toPoint.lng,
          dep: depart, arr: arrive, distM: route.distM, walkMin: route.walkMin, straightM: straight,
          walkBasis: route.basis, walkPath: route.path,
        }],
        nextDeps: [], nextDepFlags: [], totalFare: 0, fareComplete: true,
        depart, arrive, durationMin: route.walkMin, waitMin: 0, totalMin: route.walkMin,
        walkOnly: true, transfers: 0, basis: "walk", late: false,
        rainWalk: adverseWalk && route.distM > 200, bbiNote: false, trafficAlerts: [], noticeWarnings: [],
      });
    }
  }

  // Two-transfer competitiveness
  {
    const fewer = evaluated.filter((o) => o.transfers < 2);
    if (fewer.length) {
      const bestDur = Math.min(...fewer.map((o) => o.totalMin));
      const bestFare = Math.min(...fewer.map((o) => o.totalFare ?? Infinity));
      const fewerAllLate = fewer.every((o) => o.late);
      evaluated = evaluated.filter(
        (o) =>
          o.transfers < 2
          || o.totalMin <= bestDur + 20
          || (o.totalFare != null && o.totalFare < bestFare && o.totalMin <= bestDur + 45)
          || (!o.late && fewerAllLate),
      );
    }
  }

  // Walking-transfer usefulness & rain rule (short <=250m MTR station-exit walks to feeder buses are normal rail interchanges, not cross-street walks)
  const hasTransferWalk = (o) => o.legs.some((l) => l.kind === "walk" && l.walkKind === "transfer" && !(o.hasMtr && (l.distM || 0) <= 250));
  const nonWalk = evaluated.filter((o) => !hasTransferWalk(o));
  const walkOpts = evaluated.filter(hasTransferWalk);
  let finalOptions;
  if (adverseWalk) {
    const bestNonWalk = nonWalk.length ? Math.min(...nonWalk.map((o) => o.totalMin)) : Infinity;
    const bestWalk = walkOpts.length ? Math.min(...walkOpts.map((o) => o.totalMin)) : Infinity;
    const hideThreshold = raining ? 30 : 15;
    if (nonWalk.length && bestWalk + hideThreshold >= bestNonWalk) finalOptions = nonWalk;
    else { walkOpts.forEach((o) => { o.rainWalk = true; }); finalOptions = [...nonWalk, ...walkOpts]; }
  } else if (nonWalk.length) {
    const bestTime = Math.min(...nonWalk.map((o) => o.totalMin));
    const bestFare = Math.min(...nonWalk.map((o) => o.totalFare ?? Infinity));
    finalOptions = [...nonWalk, ...walkOpts.filter((o) => o.totalMin < bestTime || (o.totalFare != null && o.totalFare < bestFare))];
  } else {
    finalOptions = walkOpts;
  }

  // Suspended-stop rule
  {
    const hasSusp = (o) => o.noticeWarnings.some((w) => w.kind === "suspended");
    const clean = finalOptions.filter((o) => !hasSusp(o));
    if (clean.length && clean.length < finalOptions.length) {
      const bestClean = Math.min(...clean.map((o) => o.totalMin));
      const bestSusp = Math.min(...finalOptions.filter(hasSusp).map((o) => o.totalMin));
      if (clean.length >= 3 || bestClean <= bestSusp + 20) finalOptions = clean;
    }
  }

  // Single deduplication + Pareto pruning pass (removes previous duplicate pass in rankPlanOptions)
  {
    const walkMOf = (o) => o.legs.reduce((sum, l) => sum + (l.kind === "walk" ? (l.distM || 0) : 0), 0);
    const sigOf = (o) =>
      o.walkOnly
        ? "WALK"
        : o.legs
            .filter((l) => l.kind === "bus" || l.kind === "mtr")
            .map((l) => (l.kind === "mtr" ? `MTR:${l.lineCode}:${l.fromCode}>${l.toCode}` : `${l.r.co === "TRAM" ? `${l.r.route}(${l.r.destTc})` : l.r.route}:${l.boardTc}>${l.alightTc}`))
            .join("+");
    const netOf = (o) => netFareOfPlanOption(o) ?? o.totalFare ?? Infinity;
    const deduped = [];
    for (const o of [...finalOptions].sort((a, b) => a.totalMin - b.totalMin || netOf(a) - netOf(b))) {
      if (!deduped.some((d) => sigOf(d) === sigOf(o) && Math.abs(d.depart.getTime() - o.depart.getTime()) <= 120000)) {
        deduped.push(o);
      }
    }
    const dominatedOpt = (o) =>
      deduped.some(
        (a) =>
          a !== o
          && a.walkOnly === o.walkOnly
          && a.totalMin <= o.totalMin
          && netOf(a) <= netOf(o)
          && a.transfers <= o.transfers
          && walkMOf(a) <= walkMOf(o)
          && (a.totalMin < o.totalMin || netOf(a) < netOf(o) || a.transfers < o.transfers || walkMOf(a) < walkMOf(o)),
      );
    let kept = deduped.filter((o) => !dominatedOpt(o));
    const walkOnlyOpt = kept.find((o) => o.walkOnly);
    if (walkOnlyOpt && kept.length > 3) {
      kept = kept.filter((o) => {
        if (o.walkOnly) return true;
        const busLegs = o.legs.filter((l) => l.kind === "bus");
        const oneStop = busLegs.length === 1 && (busLegs[0].stopsTravelled ?? 99) <= 1;
        return !(oneStop && (o.totalFare ?? 0) > 0 && o.totalMin >= walkOnlyOpt.totalMin);
      });
    }
    finalOptions = kept.length >= 3
      ? kept
      : [...kept, ...deduped.filter((o) => !kept.includes(o)).slice(0, Math.max(0, 3 - kept.length))];
  }

  return {
    options: finalOptions,
    raining,
    adverseWalk,
    rainDistricts,
    walkWeather,
    messageTc: null,
    noServiceCount,
    weatherNoteTc: adverseWalk ? walkWeather.bannerTc : null,
  };
}

export function rankPlanOptions(options, sort, raining) {
  const walkMinOf = (o) => o.legs.reduce((s, l) => s + (l.kind === "walk" ? (l.walkMin || 0) : 0), 0);
  const effective = (o) => o.totalMin + (raining ? walkMinOf(o) : 0);
  const sortFns = {
    fastest: (a, b) =>
      (raining ? effective(a) - effective(b) : a.arrive.getTime() - b.arrive.getTime())
      || effective(a) - effective(b)
      || (a.totalFare ?? Infinity) - (b.totalFare ?? Infinity),
    cheapest: (a, b) => (netFareOfPlanOption(a) ?? Infinity) - (netFareOfPlanOption(b) ?? Infinity) || effective(a) - effective(b),
    transfers: (a, b) => a.transfers - b.transfers || effective(a) - effective(b),
  };
  const hasSusp = (o) => o.noticeWarnings.some((w) => w.kind === "suspended");
  const ranked = [...options].sort(
    (a, b) => Number(hasSusp(a)) - Number(hasSusp(b)) || Number(a.late) - Number(b.late) || sortFns[sort](a, b),
  );
  const shown = [], pairCount = new Map();
  const hasFewer = ranked.some((o) => o.transfers < 2);
  let shownTwo = 0;
  for (const o of ranked) {
    if (hasFewer && o.transfers >= 2 && shownTwo >= 3) continue;
    const pair = o.walkOnly
      ? "WALK"
      : o.legs
          .filter((l) => l.kind === "bus" || l.kind === "mtr")
          .map((l) => (l.kind === "mtr" ? `M:${l.lineCode}` : l.routeIdx))
          .join("+");
    if ((pairCount.get(pair) || 0) >= 2) continue;
    pairCount.set(pair, (pairCount.get(pair) || 0) + 1);
    if (o.transfers >= 2) shownTwo++;
    shown.push(o);
    if (shown.length >= 8) break;
  }
  return shown;
}

export function walkSummary(leg) {
  const facts = [];
  if (leg.distM != null) facts.push(`實際步行路線約 ${leg.distM} 米`);
  if (leg.walkMin != null) facts.push(`約 ${leg.walkMin} 分鐘`);
  if (leg.straightM != null && leg.walkBasis === "routed" && Math.abs(leg.distM - leg.straightM) > 30) {
    facts.push(`直線 ${leg.straightM} 米`);
  }
  if (leg.walkBasis !== "routed") facts.push("估算");
  return facts.join(" · ");
}

async function generateMtrPlanOptions({ planFrom, planTo, fromPoint, toPoint, planTime, planMode, target, now, adverseWalk, planModes, ctx }) {
  const [mtrMod, routerMod] = await Promise.all([import("./mtr.js"), import("./mtr-router.js")]);
  const loaded = await mtrMod.loadMtr();
  if (!loaded) return [];
  const statusMap = await mtrMod.fetchMtrStatus().catch(() => new Map());
  const avoidLines = new Set();
  const delayedLines = new Set();
  for (const [lc, info] of statusMap.entries()) {
    if (info.severity === "red") avoidLines.add(lc);
    else if (info.severity === "yellow") delayedLines.add(lc);
  }

  const nowParts = hktParts(planTime);
  const origNear = planFrom.type === "mtr"
    ? [{ st: mtrMod.mtrStation(planFrom.code), dist: 0 }].filter((x) => x.st)
    : mtrMod.nearestMtrStations(fromPoint.lat, fromPoint.lng, 900, 2);
  const destNear = planTo.type === "mtr"
    ? [{ st: mtrMod.mtrStation(planTo.code), dist: 0 }].filter((x) => x.st)
    : mtrMod.nearestMtrStations(toPoint.lat, toPoint.lng, 900, 2);

  const buildMtrOption = async (j, startWalkObj, endWalkObj, extraBusLeg = null, busBefore = true) => {
    if (!j || !j.legs.length) return null;
    const firstMtr = j.legs[0];
    const lm0 = mtrMod.mtrLine(firstMtr.lineCode);
    const lSt = mtrMod.mtrLineServiceStatus(firstMtr.lineCode, nowParts);

    // Determine boarding wait (live getSchedule.php when "now", headway fallback otherwise)
    let waitMin = Math.max(2, Math.round(((isPeakAt(planTime) ? lm0?.headwayPeak : lm0?.headwayOff) || 4) / 2));
    let basis = "scheduled";
    let plat = "";
    let boardDestTc = firstMtr.dirDestTc;
    let isLast = false;
    let liveHasTrains = false;
    let nextDeps = [];
    const noticeWarnings = [];
    if (j.anyDelayed) {
      const dLines = [...new Set(j.legs.filter((l) => l.delayed).map((l) => l.lineTc))].join("、");
      noticeWarnings.push({ kind: "diversion", route: dLines || "港鐵", summaryTc: `港鐵 ${dLines} 現時延誤，車程可能較平常長` });
    }
    if (planMode === "now" && (!extraBusLeg || !busBefore)) {
      const sc = await mtrMod.fetchMtrSchedule(firstMtr.lineCode, firstMtr.fromCode);
      if (sc?.suspended) return null;
      const dirTrains = (sc?.[firstMtr.dir] || []).filter((t) => {
        if (j.toCode === "FOT" && t.viaRacecourse) return false;
        if (j.toCode === "RAC" && !t.viaRacecourse) return false;
        if (j.toCode === "LOW" && t.dest !== "LOW") return false;
        if (j.toCode === "LMC" && t.dest !== "LMC") return false;
        return true;
      });
      if (dirTrains.length) {
        liveHasTrains = true;
        basis = "live";
        const ann = mtrMod.annotateMtrTrains(dirTrains, firstMtr.lineCode, firstMtr.fromCode, firstMtr.dir, nowParts);
        waitMin = Math.max(1, ann[0].ttnt);
        plat = ann[0].plat || "";
        boardDestTc = ann[0].destTc || boardDestTc;
        isLast = Boolean(ann[0].isLast || ann[0].isBorderLast);
        nextDeps = ann.slice(0, 3).map((t) => new Date(Date.parse(t.iso)));
      }
      if (sc?.hasRacecourse && j.toCode === "FOT") {
        noticeWarnings.push({ kind: "diversion", route: "東鐵綫", summaryTc: "賽馬日提示：請勿乘搭「經馬場」列車（不停火炭站）" });
      }
    }
    // Check ended service (unless live overnight trains are running!)
    if (!liveHasTrains && lSt.state === "ended") return null;
    if (j.toCode === "LOW" || j.toCode === "LMC") {
      const cb = mtrMod.mtrCrossBorderStatus(j.usesEal ? (j.legs.find((l) => l.lineCode === "EAL")?.fromCode || "ADM") : "ADM", nowParts)
        .find((b) => b.dest === j.toCode);
      if (cb?.state === "ended") return null;
      if (cb?.state === "closing") {
        noticeWarnings.push({ kind: "diversion", route: "東鐵綫", summaryTc: cb.text });
      }
    }

    const startWalkMin = startWalkObj ? startWalkObj.walkMin : 0;
    const endWalkMin = endWalkObj ? endWalkObj.walkMin : 0;
    const legs = [];
    let curMs = planTime.getTime();
    let depart = new Date(curMs);

    if (extraBusLeg && busBefore) {
      if (extraBusLeg.startWalk) legs.push(extraBusLeg.startWalk);
      legs.push(extraBusLeg.busLeg);
      if (extraBusLeg.xferWalk) legs.push(extraBusLeg.xferWalk);
      depart = extraBusLeg.depart;
      curMs = extraBusLeg.readyAtMtrMs;
    } else if (startWalkObj) {
      const sArr = new Date(curMs + startWalkMin * 60000);
      legs.push({ ...startWalkObj, dep: new Date(curMs), arr: sArr });
      curMs = sArr.getTime();
    }

    // Add gate entry + wait before first MTR leg
    const boardMs = curMs + Math.max(waitMin, 2) * 60000;
    curMs = boardMs;

    j.legs.forEach((ml, i) => {
      const legStart = new Date(curMs);
      const legEnd = new Date(curMs + ml.rideMin * 60000);
      const fromSt = mtrMod.mtrStation(ml.fromCode);
      const toSt = mtrMod.mtrStation(ml.toCode);
      legs.push({
        kind: "mtr",
        lineCode: ml.lineCode,
        lineTc: ml.lineTc,
        color: ml.color,
        fromCode: ml.fromCode,
        toCode: ml.toCode,
        boardTc: `${ml.fromTc}站`,
        alightTc: `${ml.toTc}站`,
        boardLat: fromSt?.lat,
        boardLng: fromSt?.lng,
        alightLat: toSt?.lat,
        alightLng: toSt?.lng,
        stops: ml.stops,
        stopsTravelled: Math.max(1, ml.stops.length - 1),
        rideMin: ml.rideMin,
        dep: legStart,
        arr: legEnd,
        plat: i === 0 ? plat : "",
        dirDestTc: i === 0 ? boardDestTc : ml.dirDestTc,
        delayed: ml.delayed,
        isLast: i === 0 ? isLast : false,
        basis: i === 0 ? basis : "scheduled",
        transferWalkAfter: ml.transferWalkAfter || 0,
      });
      curMs = legEnd.getTime() + (ml.transferWalkAfter ? (ml.transferWalkAfter + 2.5) * 60000 : 0);
    });

    // Gate exit buffer (2 min)
    curMs += 2 * 60000;

    let resolvedAfterBus = extraBusLeg;
    if (!busBefore && typeof extraBusLeg === "function") {
      resolvedAfterBus = await extraBusLeg(curMs);
      if (!resolvedAfterBus) return null;
    }

    if (resolvedAfterBus && !busBefore) {
      if (resolvedAfterBus.xferWalk) legs.push(resolvedAfterBus.xferWalk);
      legs.push(resolvedAfterBus.busLeg);
      if (resolvedAfterBus.endWalk) legs.push(resolvedAfterBus.endWalk);
      curMs = resolvedAfterBus.finalArrMs;
    } else if (endWalkObj) {
      const eArr = new Date(curMs + endWalkMin * 60000);
      legs.push({ ...endWalkObj, dep: new Date(curMs), arr: eArr });
      curMs = eArr.getTime();
    }

    const arrive = new Date(curMs);
    if (planMode === "arrive" && target) {
      const shiftMs = target.getTime() - arrive.getTime();
      if (shiftMs > 0) {
        depart = new Date(depart.getTime() + shiftMs);
        arrive.setTime(target.getTime());
      }
    }
    const totalMin = Math.max(1, Math.round((arrive.getTime() - planTime.getTime()) / 60000));
    const durationMin = Math.max(1, Math.round((arrive.getTime() - depart.getTime()) / 60000));

    const fareAdt = mtrMod.mtrJourneyFare(j.fromCode, j.toCode, "adult", { nowParts, usesAel: j.usesAel });
    const fareChd = mtrMod.mtrJourneyFare(j.fromCode, j.toCode, "child", { nowParts, usesAel: j.usesAel });
    const fareEld = mtrMod.mtrJourneyFare(j.fromCode, j.toCode, "elderly", { nowParts, usesAel: j.usesAel });
    const fareJoy = mtrMod.mtrJourneyFare(j.fromCode, j.toCode, "joyyou", { nowParts, usesAel: j.usesAel });
    const mtrFaresByType = {
      adult: fareAdt?.fare ?? null,
      child: fareChd?.fare ?? null,
      elderly: fareEld?.fare ?? null,
      joyyou: fareJoy?.fare ?? null,
    };
    const busExtra = busBefore ? extraBusLeg : resolvedAfterBus;
    const busFareAdt = busExtra ? (busExtra.busLeg.mtrFreeTransfer ? 0 : (busExtra.busLeg.fare ?? 0)) : 0;
    const totalFare = fareAdt?.fare != null ? Math.round((fareAdt.fare + busFareAdt) * 10) / 10 : null;
    const walkDistM = legs.filter((l) => l.kind === "walk").reduce((s, l) => s + (l.distM || 0), 0);

    return {
      legs,
      nextDeps,
      nextDepFlags: nextDeps.map((_, idx) => ({ isFirst: false, isLast: idx === 0 && isLast })),
      totalFare,
      mtrFaresByType,
      mtrFareInfo: fareAdt,
      firstClass: j.firstClass,
      mtrBusFreeNote: busExtra?.busLeg?.mtrFreeTransfer ? "港鐵巴士免費轉乘港鐵（巴士程 $0）" : "",
      fareComplete: totalFare != null,
      depart,
      arrive,
      durationMin,
      waitMin: busBefore && busExtra ? busExtra.waitMin : Math.max(0, Math.round((boardMs - (planTime.getTime() + startWalkMin * 60000)) / 60000)),
      totalMin,
      walkOnly: false,
      hasMtr: true,
      transfers: j.transfers + (busExtra ? 1 : 0),
      basis: busExtra ? (basis === "live" || busExtra.basis === "live" ? "mixed" : "scheduled") : basis,
      late: planMode === "arrive" && target ? arrive.getTime() > target.getTime() : false,
      rainWalk: adverseWalk && walkDistM > 250,
      bbiNote: false,
      trafficAlerts: [],
      noticeWarnings,
    };
  };

  const out = [];
  // 1. Pure MTR options (when both origin & dest have MTR stations within 900 m)
  for (const o of origNear.slice(0, 2)) {
    for (const d of destNear.slice(0, 2)) {
      if (o.st.code === d.st.code) continue;
      const j = routerMod.findMtrJourney(o.st.code, d.st.code, { nowParts, avoidLines, delayedLines });
      if (!j) continue;
      const sw = o.dist > 50
        ? await resolveWalkRoute(fromPoint, o.st, Math.round(o.dist), 1200).then((r) => ({
            kind: "walk", walkKind: "place-start", boardTc: fromPoint.nameTc, alightTc: `${o.st.tc}站`,
            boardLat: fromPoint.lat, boardLng: fromPoint.lng, alightLat: o.st.lat, alightLng: o.st.lng,
            distM: r.distM, walkMin: r.walkMin, straightM: Math.round(o.dist), walkBasis: r.basis, walkPath: r.path,
          }))
        : null;
      const ew = d.dist > 50
        ? await resolveWalkRoute(d.st, toPoint, Math.round(d.dist), 1200).then((r) => ({
            kind: "walk", walkKind: "place-end", boardTc: `${d.st.tc}站`, alightTc: toPoint.nameTc,
            boardLat: d.st.lat, boardLng: d.st.lng, alightLat: toPoint.lat, alightLng: toPoint.lng,
            distM: r.distM, walkMin: r.walkMin, straightM: Math.round(d.dist), walkBasis: r.basis, walkPath: r.path,
          }))
        : null;
      const opt = await buildMtrOption(j, sw, ew);
      if (opt) out.push(opt);
    }
  }

  // 2. Hybrid Bus -> MTR (origin > 450m from MTR, dest has MTR within 900m).
  // When only 🚇 港鐵 is selected (bus=false), still include MTR's own free feeder network (MTRB K-lines / 506).
  const allowAnyBus = !planModes || planModes.bus !== false;
  if (destNear.length && (!origNear.length || origNear[0].dist > 450)) {
    const nearBusGroups = planFrom.type === "group"
      ? [
          { g: store.GROUPS[planFrom.idx], dist: 0 },
          ...nearestGroups(fromPoint.lat, fromPoint.lng, 220, 6).filter((x) => x.g.idx !== planFrom.idx),
        ]
      : nearestGroups(fromPoint.lat, fromPoint.lng, 450, 8);
    const seenBusMtr = new Set();
    const hybridCands = [];
    for (const { g, dist: startDist } of nearBusGroups) {
      if (!g || g.cos.every((c) => c === "TRAM")) continue;
      if (!allowAnyBus && !g.cos.includes("MTRB")) continue;
      for (const [ri, info] of store.groupRoutes[g.idx].entries()) {
        const r = store.ROUTES[ri];
        if (!r || r.co === "TRAM" || r.special) continue;
        if (!allowAnyBus && r.co !== "MTRB") continue;
        // Find first downstream stop within 300 m of an MTR station
        let bestHub = null;
        for (let sq = info.seq + 1; sq <= r.stopIdxs.length; sq++) {
          const st = store.STOPS[r.stopIdxs[sq - 1]];
          const nearStas = mtrMod.nearestMtrStations(st.lat, st.lng, 300, 1);
          if (!nearStas.length) continue;
          const hubSta = nearStas[0].st;
          if (hubSta.code === destNear[0].st.code) continue;
          const busRide = legRideMin(r, info.seq, sq, planTime) ?? 15;
          if (!bestHub || busRide < bestHub.busRide) {
            bestHub = { r, onSeq: info.seq, offSeq: sq, boardStopIdx: info.stopIdx, alightStopIdx: r.stopIdxs[sq - 1], busRide, hubSta, hubDist: nearStas[0].dist, startDist };
          }
        }
        if (bestHub && bestHub.busRide <= 35) {
          const key = `${r.route}|${bestHub.hubSta.code}`;
          if (!seenBusMtr.has(key)) { seenBusMtr.add(key); hybridCands.push(bestHub); }
        }
      }
    }
    hybridCands.sort((a, b) => (a.r.co === "MTRB" ? -5 : 0) + a.busRide - ((b.r.co === "MTRB" ? -5 : 0) + b.busRide));
    for (const h of hybridCands.slice(0, 3)) {
      const j = routerMod.findMtrJourney(h.hubSta.code, destNear[0].st.code, { nowParts, avoidLines, delayedLines });
      if (!j) continue;
      const depPick = await pickDeparture(h.r, h.boardStopIdx, new Date(planTime.getTime() + Math.round(h.startDist / 80) * 60000), now);
      if (!depPick) continue;
      const bSt = store.STOPS[h.boardStopIdx], aSt = store.STOPS[h.alightStopIdx];
      const busArr = new Date(depPick.dep.getTime() + h.busRide * 60000);
      const xferWalkMin = Math.max(2, Math.round(h.hubDist / 75));
      const lf = legFare(h.r, h.onSeq, h.offSeq);
      const busLeg = {
        kind: "bus", r: h.r, routeIdx: h.r.idx, boardSeq: h.onSeq, alightSeq: h.offSeq,
        boardTc: bSt.nameTc, alightTc: aSt.nameTc,
        boardGroupIdx: store.groupByStopIdx.get(h.boardStopIdx)?.idx,
        alightGroupIdx: store.groupByStopIdx.get(h.alightStopIdx)?.idx,
        boardLat: bSt.lat, boardLng: bSt.lng, alightLat: aSt.lat, alightLng: aSt.lng,
        dep: depPick.dep, arr: busArr, rideMin: h.busRide, stopsTravelled: h.offSeq - h.onSeq,
        fare: lf.fare, fareKind: lf.kind, fareTapOut: lf.tapOut,
        basis: depPick.basis, isFirst: false, isLast: false,
        mtrFreeTransfer: h.r.co === "MTRB",
      };
      const ew = destNear[0].dist > 50
        ? {
            kind: "walk", walkKind: "place-end", boardTc: `${destNear[0].st.tc}站`, alightTc: toPoint.nameTc,
            boardLat: destNear[0].st.lat, boardLng: destNear[0].st.lng, alightLat: toPoint.lat, alightLng: toPoint.lng,
            ...estimatedWalk(Math.round(destNear[0].dist)), straightM: Math.round(destNear[0].dist),
          }
        : null;
      const opt = await buildMtrOption(j, null, ew, {
        busLeg,
        startWalk: h.startDist > 50 ? {
          kind: "walk", walkKind: "place-start", boardTc: fromPoint.nameTc, alightTc: bSt.nameTc,
          boardLat: fromPoint.lat, boardLng: fromPoint.lng, alightLat: bSt.lat, alightLng: bSt.lng,
          ...estimatedWalk(Math.round(h.startDist)), straightM: Math.round(h.startDist),
          dep: planTime, arr: new Date(planTime.getTime() + Math.max(1, Math.round(h.startDist / 80)) * 60000),
        } : null,
        xferWalk: {
          kind: "walk", walkKind: "transfer", boardTc: aSt.nameTc, alightTc: `${h.hubSta.tc}站`,
          boardLat: aSt.lat, boardLng: aSt.lng, alightLat: h.hubSta.lat, alightLng: h.hubSta.lng,
          distM: Math.round(h.hubDist), walkMin: xferWalkMin, straightM: Math.round(h.hubDist), walkBasis: "estimated",
          dep: busArr, arr: new Date(busArr.getTime() + xferWalkMin * 60000),
        },
        depart: h.startDist > 50 ? planTime : depPick.dep,
        waitMin: Math.max(0, Math.round((depPick.dep.getTime() - planTime.getTime()) / 60000)),
        basis: depPick.basis,
        readyAtMtrMs: busArr.getTime() + xferWalkMin * 60000,
      }, true);
      if (opt) out.push(opt);
    }
  }

  // 3. Hybrid MTR -> Bus (origin has MTR within 900m, dest > 450m from MTR — e.g. 大水坑站 -> 屯門站 -> 港鐵巴士 K53/K51 -> 海景花園).
  // When only 🚇 港鐵 is selected (bus=false), still include MTR's own free feeder network (MTRB K-lines / 506).
  if (origNear.length && (!destNear.length || destNear[0].dist > 450)) {
    const nearDestGroups = planTo.type === "group"
      ? [
          { g: store.GROUPS[planTo.idx], dist: 0 },
          ...nearestGroups(toPoint.lat, toPoint.lng, 220, 6).filter((x) => x.g.idx !== planTo.idx),
        ]
      : nearestGroups(toPoint.lat, toPoint.lng, 450, 8);
    const seenMtrBus = new Set();
    const mtrBusCands = [];
    for (const { g, dist: endDist } of nearDestGroups) {
      if (!g || g.cos.every((c) => c === "TRAM")) continue;
      if (!allowAnyBus && !g.cos.includes("MTRB")) continue;
      for (const [ri, info] of store.groupRoutes[g.idx].entries()) {
        const r = store.ROUTES[ri];
        if (!r || r.co === "TRAM" || r.special || info.seq <= 1) continue;
        if (!allowAnyBus && r.co !== "MTRB") continue;
        // Scan upstream stops within 300 m of an MTR station; prefer shortest connecting bus ride & closest hub
        let bestHub = null;
        for (let sq = 1; sq < info.seq; sq++) {
          const st = store.STOPS[r.stopIdxs[sq - 1]];
          const nearStas = mtrMod.nearestMtrStations(st.lat, st.lng, 300, 1);
          if (!nearStas.length) continue;
          const hubSta = nearStas[0].st;
          if (hubSta.code === origNear[0].st.code) continue;
          const busRide = legRideMin(r, sq, info.seq, planTime) ?? 15;
          if (!bestHub || busRide < bestHub.busRide || (busRide === bestHub.busRide && nearStas[0].dist < bestHub.hubDist)) {
            bestHub = {
              r,
              onSeq: sq,
              offSeq: info.seq,
              boardStopIdx: r.stopIdxs[sq - 1],
              alightStopIdx: info.stopIdx,
              busRide,
              hubSta,
              hubDist: nearStas[0].dist,
              endDist,
            };
          }
        }
        if (bestHub && bestHub.busRide <= 40) {
          const key = `${bestHub.hubSta.code}|${r.route}`;
          if (!seenMtrBus.has(key)) {
            seenMtrBus.add(key);
            mtrBusCands.push(bestHub);
          }
        }
      }
    }
    // Prefer free MTR Bus (K/506) feeders & shortest connecting bus ride
    mtrBusCands.sort((a, b) =>
      ((a.r.co === "MTRB" ? -8 : 0) + a.busRide + a.hubDist / 200)
      - ((b.r.co === "MTRB" ? -8 : 0) + b.busRide + b.hubDist / 200),
    );
    const origEntry = origNear[0];
    const sw = origEntry.dist > 50
      ? {
          kind: "walk", walkKind: "place-start", boardTc: fromPoint.nameTc, alightTc: `${origEntry.st.tc}站`,
          boardLat: fromPoint.lat, boardLng: fromPoint.lng, alightLat: origEntry.st.lat, alightLng: origEntry.st.lng,
          ...estimatedWalk(Math.round(origEntry.dist)), straightM: Math.round(origEntry.dist),
        }
      : null;
    for (const h of mtrBusCands.slice(0, 4)) {
      const j = routerMod.findMtrJourney(origEntry.st.code, h.hubSta.code, { nowParts, avoidLines, delayedLines });
      if (!j) continue;
      const bSt = store.STOPS[h.boardStopIdx], aSt = store.STOPS[h.alightStopIdx];
      const xferWalkMin = Math.max(2, Math.round(h.hubDist / 75));
      const endWalkObj = h.endDist > 50
        ? {
            kind: "walk", walkKind: "place-end", boardTc: aSt.nameTc, alightTc: toPoint.nameTc,
            boardLat: aSt.lat, boardLng: aSt.lng, alightLat: toPoint.lat, alightLng: toPoint.lng,
            ...estimatedWalk(Math.round(h.endDist)), straightM: Math.round(h.endDist),
          }
        : null;
      const opt = await buildMtrOption(j, sw, null, async (mtrExitMs) => {
        const readyAtBus = new Date(mtrExitMs + xferWalkMin * 60000);
        const depPick = await pickDeparture(h.r, h.boardStopIdx, readyAtBus, now);
        if (!depPick) return null;
        const busArr = new Date(depPick.dep.getTime() + h.busRide * 60000);
        const endWalkMin = endWalkObj ? endWalkObj.walkMin : 0;
        const finalArrMs = busArr.getTime() + endWalkMin * 60000;
        const lf = legFare(h.r, h.onSeq, h.offSeq);
        return {
          xferWalk: {
            kind: "walk", walkKind: "transfer", boardTc: `${h.hubSta.tc}站`, alightTc: bSt.nameTc,
            boardLat: h.hubSta.lat, boardLng: h.hubSta.lng, alightLat: bSt.lat, alightLng: bSt.lng,
            distM: Math.round(h.hubDist), walkMin: xferWalkMin, straightM: Math.round(h.hubDist), walkBasis: "estimated",
            dep: new Date(mtrExitMs), arr: readyAtBus,
          },
          busLeg: {
            kind: "bus", r: h.r, routeIdx: h.r.idx, boardSeq: h.onSeq, alightSeq: h.offSeq,
            boardTc: bSt.nameTc, alightTc: aSt.nameTc,
            boardGroupIdx: store.groupByStopIdx.get(h.boardStopIdx)?.idx,
            alightGroupIdx: store.groupByStopIdx.get(h.alightStopIdx)?.idx,
            boardLat: bSt.lat, boardLng: bSt.lng, alightLat: aSt.lat, alightLng: aSt.lng,
            dep: depPick.dep, arr: busArr, rideMin: h.busRide, stopsTravelled: h.offSeq - h.onSeq,
            fare: lf.fare, fareKind: lf.kind, fareTapOut: lf.tapOut,
            basis: depPick.basis, isFirst: false, isLast: false,
            mtrFreeTransfer: h.r.co === "MTRB",
          },
          endWalk: endWalkObj ? { ...endWalkObj, dep: busArr, arr: new Date(finalArrMs) } : null,
          finalArrMs,
          basis: depPick.basis,
        };
      }, false);
      if (opt) out.push(opt);
    }
  }
  return out;
}

export function transferBuffers(opt) {
  const out = [];
  let prevArr = null, walkMin = 0;
  for (const leg of opt.legs) {
    if (leg.kind === "walk" && leg.walkKind === "transfer") walkMin += leg.walkMin || 0;
    if (leg.kind !== "bus" && leg.kind !== "mtr") continue;
    if (prevArr != null) out.push(Math.max(0, Math.round((leg.dep.getTime() - prevArr) / 60000) - walkMin));
    prevArr = leg.arr.getTime();
    walkMin = 0;
  }
  return out;
}

export function planCompareRisks(opt, label, fare, walkWeather = null) {
  const risks = [];
  const busLegs = opt.legs.filter((l) => l.kind === "bus");
  busLegs.forEach((l, i) => {
    if (!l.isLast) return;
    if (opt.transfers === 0) risks.push(`${label} 係直達尾班車（${l.r.route} ${clockOf(l.dep)} 開出），錯過就冇車，要預早到站。`);
    else if (i === 0) risks.push(`${label} 第一程已經係尾班車（${l.r.route}），之後仲要轉乘，風險較高。`);
    else risks.push(`${label} 轉乘嗰程係尾班車（${l.r.route} ${clockOf(l.dep)} 開出），前面嗰程一遲就接唔到，之後冇車。`);
  });
  const tight = transferBuffers(opt).find((b) => b != null && b < 3);
  if (tight != null) risks.push(`${label} 轉車緩衝只得約 ${tight} 分鐘，時間緊迫，前面一遲就可能接唔到下一程。`);
  const walkM = opt.legs.filter((l) => l.kind === "walk").reduce((sum, l) => sum + (l.distM || 0), 0);
  if (!opt.walkOnly && walkM >= 400) risks.push(`${label} 要步行約 ${walkM} 米，落雨、酷熱、寒冷或攞住重嘢會幾辛苦。`);
  if (opt.rainWalk) {
    const cond = walkWeather?.shortCondTc || "落雨";
    const effect = walkWeather?.walkEffectTc || "會淋雨";
    risks.push(`${label} ${cond}要步行${opt.walkOnly ? "全程" : "轉乘"}，${effect}。`);
  }
  if (!opt.walkOnly && fare == null) risks.push(`${label} 車費不詳，實際收費要上車先知。`);
  else if (busLegs.some((l) => l.fareKind === "cap")) risks.push(`${label} 車費只係上限估算（≤），實際可能較平。`);
  if (opt.noticeWarnings.some((w) => w.kind === "suspended")) risks.push(`${label} 有上／落車站暫停使用，要改用其他車站。`);
  else if (opt.noticeWarnings.length) risks.push(`${label} 沿途有特別提示／通告，出發前睇清楚。`);
  if (opt.trafficAlerts.length) risks.push(`${label} 沿途有交通消息，可能延誤。`);
  if (opt.late) risks.push(`${label} 未能喺指定時間前到達。`);
  if (!opt.walkOnly && opt.basis === "scheduled") risks.push(`${label} 班次係時間表預估，唔係即時班次，實際可能有出入。`);
  return risks;
}
