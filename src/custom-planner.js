// Custom Transfer Planner (自訂轉車):
// Supports 2 legs (1 transfer) or 3 legs (2 transfers) with multi-route selection
// (up to 5 candidate routes on Leg 2 and Leg 3) so the app evaluates live ETAs /
// timetables across all selected connecting routes and highlights the best match.
import { liveEtasAtStop } from "./eta.js";
import { legFare } from "./fares.js";
import { legRideMin, nextDepartureFromBands } from "./planner.js";
import { effTotalStops, nearbyGroupsOf, store } from "./store.js";
import { flat, haversineM, mapLimit, parseHktDateTimeLocal } from "./utils.js";

export const MAX_CUSTOM_LEG_ROUTES = 5;

const MAJOR_HUB_RE = /轉車站|隧道|轉乘|交匯處|總站|口岸|碼頭|車站|鐵路站|港鐵站|站$/;

export function isMajorHubName(nameTc) {
  return MAJOR_HUB_RE.test(String(nameTc || ""));
}

// Find the first boarding seq (1-based) of route r at groupIdx (or within 300 m walk).
export function routeBoardInfoAtGroup(r, groupIdx, minSeq = 1) {
  const { GROUPS, STOPS, groupByStopIdx } = store;
  const g = GROUPS[groupIdx];
  if (!g) return null;

  // 1. Exact same stop group first (walkM = 0)
  for (let i = Math.max(0, minSeq - 1); i < r.stopIdxs.length; i++) {
    const si = r.stopIdxs[i];
    if (groupByStopIdx.get(si)?.idx === groupIdx) {
      const seq = i + 1;
      if (r.stopIdxs.length > 1 && seq >= effTotalStops(r) && seq > 1) continue;
      return { seq, stopIdx: si, walkM: 0, walkMin: 0, boardGroupIdx: groupIdx };
    }
  }

  // 2. Nearby group within 300 m walking transfer
  let best = null;
  for (const { g: ng } of nearbyGroupsOf(g, 300)) {
    for (let i = Math.max(0, minSeq - 1); i < r.stopIdxs.length; i++) {
      const si = r.stopIdxs[i];
      if (groupByStopIdx.get(si)?.idx !== ng.idx) continue;
      const seq = i + 1;
      if (r.stopIdxs.length > 1 && seq >= effTotalStops(r) && seq > 1) continue;
      const walkM = Math.round(haversineM(g.lat, g.lng, STOPS[si].lat, STOPS[si].lng));
      if (walkM <= 300 && (!best || walkM < best.walkM)) {
        best = { seq, stopIdx: si, walkM, walkMin: Math.max(1, Math.ceil((walkM * 1.3) / 80)), boardGroupIdx: ng.idx };
      }
    }
  }
  return best;
}

// Find the earliest alighting seq (1-based) of route r at groupIdx strictly AFTER boardSeq.
export function routeAlightInfoAtGroup(r, groupIdx, afterSeq) {
  const { groupByStopIdx } = store;
  for (let i = Math.max(0, afterSeq); i < r.stopIdxs.length; i++) {
    const si = r.stopIdxs[i];
    if (groupByStopIdx.get(si)?.idx === groupIdx) {
      return { seq: i + 1, stopIdx: si, groupIdx };
    }
  }
  return null;
}

// Stops along leg 1 strictly after boardSeq, split into highlighted major hubs + full ordered list.
export function interchangeCandidatesAfter(routeIdx, boardSeq) {
  const r = store.ROUTES[routeIdx];
  if (!r || !boardSeq) return { hubs: [], all: [] };
  const seen = new Set();
  const all = [];
  for (let i = boardSeq; i < r.stopIdxs.length; i++) {
    const si = r.stopIdxs[i];
    const g = store.groupByStopIdx.get(si);
    if (!g || seen.has(g.idx)) continue;
    seen.add(g.idx);
    const entry = {
      groupIdx: g.idx,
      seq: i + 1,
      stopIdx: si,
      nameTc: g.nameTc,
      nameEn: g.nameEn,
      isHub: isMajorHubName(g.nameTc),
    };
    all.push(entry);
  }
  const hubs = all.filter((x) => x.isHub);
  return { hubs, all };
}

// Routes that can be boarded at groupIdx (or within 300 m), filterable by route no., destination, or downstream stop.
export function connectingRoutesAtGroup(groupIdx, excludeRouteNos = [], query = "") {
  const { GROUPS, ROUTES, STOPS, groupRoutes } = store;
  const g = GROUPS[groupIdx];
  if (!g) return [];
  const excluded = new Set(excludeRouteNos.map((x) => String(x).toUpperCase()));
  const byKey = new Map();

  const collectFromGroup = (tg, walkM) => {
    for (const [routeIdx, info] of groupRoutes[tg.idx].entries()) {
      const r = ROUTES[routeIdx];
      if (excluded.has(r.routeUp)) continue;
      if (r.stopIdxs.length > 1 && info.seq >= effTotalStops(r) && info.seq > 1) continue;
      const k = `${r.co}|${r.route}|${flat(r.destTc.replace(/[(（]循環線[)）]$/, ""))}`;
      const prev = byKey.get(k);
      const score = (walkM > 0 ? 1000 + walkM : 0) + (r.serviceType === 1 ? 0 : 10);
      if (!prev || score < prev.score) {
        byKey.set(k, {
          routeIdx: r.idx,
          r,
          seq: info.seq,
          stopIdx: info.stopIdx,
          walkM,
          walkMin: walkM > 0 ? Math.max(1, Math.ceil((walkM * 1.3) / 80)) : 0,
          score,
        });
      }
    }
  };

  collectFromGroup(g, 0);
  for (const { g: ng, dist } of nearbyGroupsOf(g, 300)) {
    collectFromGroup(ng, Math.round(dist));
  }

  let list = [...byKey.values()];
  const q = String(query || "").trim();
  if (q) {
    const qUp = q.toUpperCase().replace(/\s+/g, "");
    const fq = flat(q);
    const isRouteLike = /^[A-Z]*\d[A-Z0-9]*$/.test(qUp);
    const filtered = [];
    for (const item of list) {
      const r = item.r;
      if (r.routeUp === qUp || r.routeUp.startsWith(qUp)) {
        filtered.push({ ...item, matchRank: r.routeUp === qUp ? 0 : 1, viaTc: null });
        continue;
      }
      if (!isRouteLike && (r.destFlatTc.includes(fq) || r.destFlatEn.includes(fq))) {
        filtered.push({ ...item, matchRank: 2, viaTc: null });
        continue;
      }
      if (!isRouteLike && fq.length >= 2) {
        let viaTc = null;
        for (let i = item.seq; i < r.stopIdxs.length; i++) {
          const st = STOPS[r.stopIdxs[i]];
          if (st.flatTc.includes(fq) || st.flatEn.includes(fq)) { viaTc = st.nameTc; break; }
        }
        if (viaTc) filtered.push({ ...item, matchRank: 3, viaTc });
      }
    }
    filtered.sort(
      (a, b) =>
        a.matchRank - b.matchRank
        || (a.walkM > 0) - (b.walkM > 0)
        || a.r.route.localeCompare(b.r.route, "en", { numeric: true }),
    );
    return filtered;
  }

  list.sort((a, b) => (a.walkM > 0) - (b.walkM > 0) || a.r.route.localeCompare(b.r.route, "en", { numeric: true }));
  return list.map((x) => ({ ...x, viaTc: null }));
}

// Downstream stops reachable from the selected routes after boardGroupIdx (used for Interchange 2 & optional final alighting stop).
export function downstreamGroupsForRoutes(routeIdxs, boardGroupIdx) {
  const { ROUTES, groupByStopIdx } = store;
  const byGroup = new Map();
  for (const ri of routeIdxs || []) {
    const r = ROUTES[ri];
    if (!r) continue;
    const bInfo = routeBoardInfoAtGroup(r, boardGroupIdx);
    if (!bInfo) continue;
    const seenOnRoute = new Set();
    for (let i = bInfo.seq; i < r.stopIdxs.length; i++) {
      const si = r.stopIdxs[i];
      const g = groupByStopIdx.get(si);
      if (!g || g.idx === boardGroupIdx || seenOnRoute.has(g.idx)) continue;
      seenOnRoute.add(g.idx);
      let entry = byGroup.get(g.idx);
      if (!entry) {
        entry = {
          groupIdx: g.idx,
          nameTc: g.nameTc,
          nameEn: g.nameEn,
          isHub: isMajorHubName(g.nameTc),
          routeNos: [],
          routeIdxs: [],
          minOrder: i - bInfo.seq,
        };
        byGroup.set(g.idx, entry);
      }
      entry.routeNos.push(r.route);
      entry.routeIdxs.push(r.idx);
      entry.minOrder = Math.min(entry.minOrder, i - bInfo.seq);
    }
  }
  const all = [...byGroup.values()].sort(
    (a, b) => b.routeIdxs.length - a.routeIdxs.length || Number(b.isHub) - Number(a.isHub) || a.minOrder - b.minOrder,
  );
  const hubs = all.filter((x) => x.isHub);
  return { hubs, all };
}

// Fetch live ETAs once per (routeIdx, stopIdx) and resolve departures from either live ETAs or GTFS bands.
function buildDepartureLookup(nowMs, liveMap) {
  return (r, stopIdx, readyDate, count = 2) => {
    const readyMs = readyDate.getTime();
    const out = [];
    const liveKey = `${r.idx}|${stopIdx}`;
    const liveRes = liveMap.get(liveKey);
    if (liveRes && liveRes.etas.length && readyMs >= nowMs - 10 * 60000 && readyMs <= nowMs + 150 * 60000) {
      for (const e of liveRes.etas) {
        const t = Date.parse(e.eta);
        if (Number.isFinite(t) && t >= readyMs - 30000) {
          out.push({ dep: new Date(t), basis: "live", rmk: e.rmk || "" });
          if (out.length >= count) break;
        }
      }
    }
    if (out.length < count) {
      let cursor = out.length ? new Date(out[out.length - 1].dep.getTime() + 60000) : readyDate;
      for (let guard = 0; guard < 6 && out.length < count; guard++) {
        const sd = nextDepartureFromBands(r, cursor);
        if (!sd) break;
        if (!out.some((x) => Math.abs(x.dep.getTime() - sd.dep.getTime()) < 60000)) {
          out.push({ dep: sd.dep, basis: "scheduled", rmk: "" });
        }
        const nextMs = sd.dep.getTime() + sd.headwayMin * 60000;
        if (nextMs <= sd.lastDep.getTime()) {
          cursor = new Date(nextMs);
        } else {
          cursor = new Date(sd.lastDep.getTime() + 60000);
        }
      }
    }
    return out;
  };
}

export async function computeCustomTransfer(cfg) {
  const { ROUTES, STOPS, GROUPS } = store;
  const now = new Date();
  const nowMs = now.getTime();
  const mode = cfg.mode || "now";
  const target = mode !== "now" ? parseHktDateTimeLocal(cfg.timeVal) : null;
  if (mode !== "now" && (!target || Number.isNaN(target.getTime()))) {
    return { error: "時間格式不正確，請重新選擇時間。" };
  }

  const r1 = ROUTES[cfg.leg1RouteIdx];
  if (!r1 || !cfg.leg1BoardSeq || cfg.interchange1GroupIdx == null || !(cfg.leg2RouteIdxs || []).length) {
    return { error: "請先揀好第 1 程路線、上車站、轉車站及最少 1 條第 2 程路線。" };
  }

  const alight1 = routeAlightInfoAtGroup(r1, cfg.interchange1GroupIdx, cfg.leg1BoardSeq);
  if (!alight1) return { error: "第 1 程唔經所選轉車站，請重新選擇。" };
  const board1StopIdx = r1.stopIdxs[cfg.leg1BoardSeq - 1];
  const ic1Group = GROUPS[cfg.interchange1GroupIdx];

  const useLeg3 = Boolean(cfg.useLeg3 && cfg.interchange2GroupIdx != null && (cfg.leg3RouteIdxs || []).length);
  const ic2Group = useLeg3 ? GROUPS[cfg.interchange2GroupIdx] : null;
  const finalAlightGroup = cfg.alightGroupIdx != null ? GROUPS[cfg.alightGroupIdx] : null;

  // Resolve boarding metadata for all selected Leg 2 (and Leg 3) routes
  const leg2Specs = cfg.leg2RouteIdxs
    .map((ri) => {
      const r = ROUTES[ri];
      if (!r) return null;
      const b = routeBoardInfoAtGroup(r, cfg.interchange1GroupIdx);
      if (!b) return null;
      const alightAtIc2 = useLeg3 ? routeAlightInfoAtGroup(r, cfg.interchange2GroupIdx, b.seq) : null;
      const alightFinal = !useLeg3 && finalAlightGroup ? routeAlightInfoAtGroup(r, cfg.alightGroupIdx, b.seq) : null;
      return { r, board: b, alightAtIc2, alightFinal };
    })
    .filter(Boolean);

  if (!leg2Specs.length) return { error: "所選第 2 程路線未能喺轉車站上車。" };

  const leg3Specs = useLeg3
    ? cfg.leg3RouteIdxs
        .map((ri) => {
          const r = ROUTES[ri];
          if (!r) return null;
          const b = routeBoardInfoAtGroup(r, cfg.interchange2GroupIdx);
          if (!b) return null;
          const alightFinal = finalAlightGroup ? routeAlightInfoAtGroup(r, cfg.alightGroupIdx, b.seq) : null;
          return { r, board: b, alightFinal };
        })
        .filter(Boolean)
    : [];

  if (useLeg3 && !leg3Specs.length) return { error: "所選第 3 程路線未能喺第 2 個轉車站上車。" };

  // Pre-fetch live ETAs once for every involved (route, boardingStop) in parallel when near-term
  const planRefMs = target ? target.getTime() : nowMs;
  const nearTerm = planRefMs >= nowMs - 30 * 60000 && planRefMs <= nowMs + 150 * 60000;
  const liveMap = new Map();
  if (nearTerm) {
    const jobs = [
      { r: r1, stopIdx: board1StopIdx },
      ...leg2Specs.map((s) => ({ r: s.r, stopIdx: s.board.stopIdx })),
      ...leg3Specs.map((s) => ({ r: s.r, stopIdx: s.board.stopIdx })),
    ];
    const uniqueJobs = [...new Map(jobs.map((j) => [`${j.r.idx}|${j.stopIdx}`, j])).values()];
    await mapLimit(uniqueJobs, 8, async ({ r, stopIdx }) => {
      const res = await liveEtasAtStop(r, STOPS[stopIdx]);
      liveMap.set(`${r.idx}|${stopIdx}`, res);
    });
  }

  const lookupDeps = buildDepartureLookup(nowMs, liveMap);

  // Determine start search timestamp (back-calculate for "arrive" mode)
  let searchStart = mode === "leave" && target ? target : now;
  if (mode === "arrive" && target) {
    const estRide1 = legRideMin(r1, cfg.leg1BoardSeq, alight1.seq) ?? 20;
    let estRest = 10;
    if (useLeg3) {
      const sample2 = leg2Specs.find((s) => s.alightAtIc2);
      if (sample2) estRest += (legRideMin(sample2.r, sample2.board.seq, sample2.alightAtIc2.seq) ?? 15) + 10;
      const sample3 = leg3Specs.find((s) => s.alightFinal);
      if (sample3) estRest += legRideMin(sample3.r, sample3.board.seq, sample3.alightFinal.seq) ?? 15;
    } else {
      const sample2 = leg2Specs.find((s) => s.alightFinal);
      if (sample2) estRest += legRideMin(sample2.r, sample2.board.seq, sample2.alightFinal.seq) ?? 15;
    }
    const roughStartMs = target.getTime() - (estRide1 + estRest + 20) * 60000;
    searchStart = new Date(Math.max(nowMs, roughStartMs));
  }

  const leg1Deps = lookupDeps(r1, board1StopIdx, searchStart, 3);
  if (!leg1Deps.length) {
    return {
      error: null,
      trips: [],
      messageTc: `所選時間暫時搵唔到 ${r1.route} 嘅班次（可能未開出、已過尾班車或當日無服務）。`,
      meta: { r1, board1NameTc: STOPS[board1StopIdx].nameTc, ic1NameTc: ic1Group.nameTc, ic2NameTc: ic2Group?.nameTc || null, finalAlightNameTc: finalAlightGroup?.nameTc || null, useLeg3 },
    };
  }

  const trips = [];
  for (const d1 of leg1Deps) {
    const ride1 = legRideMin(r1, cfg.leg1BoardSeq, alight1.seq, d1.dep) ?? 10;
    const arr1 = new Date(d1.dep.getTime() + ride1 * 60000);
    const fare1 = legFare(r1, cfg.leg1BoardSeq, alight1.seq, d1.dep);

    const options = [];
    for (const s2 of leg2Specs) {
      if (useLeg3 && !s2.alightAtIc2) continue;
      const walk1Min = s2.board.walkMin;
      const ready2 = new Date(arr1.getTime() + Math.max(2, walk1Min) * 60000);
      const deps2 = lookupDeps(s2.r, s2.board.stopIdx, ready2, 2);
      if (!deps2.length || deps2[0].dep.getTime() - ready2.getTime() > 120 * 60000) continue;
      const dep2 = deps2[0];
      const backup2 = deps2[1] || null;
      const wait1Min = Math.max(0, Math.round((dep2.dep.getTime() - arr1.getTime()) / 60000) - walk1Min);

      if (!useLeg3) {
        const ride2 = s2.alightFinal ? legRideMin(s2.r, s2.board.seq, s2.alightFinal.seq, dep2.dep) : null;
        const arrFinal = ride2 != null ? new Date(dep2.dep.getTime() + ride2 * 60000) : null;
        const fare2 = s2.alightFinal
          ? legFare(s2.r, s2.board.seq, s2.alightFinal.seq, dep2.dep)
          : legFare(s2.r, s2.board.seq, s2.r.stopIdxs.length, dep2.dep);
        const totalFare = fare1 && fare2 ? Math.round((fare1.fare + fare2.fare) * 10) / 10 : null;
        const totalMin = arrFinal ? Math.round((arrFinal.getTime() - d1.dep.getTime()) / 60000) : null;
        const sameGroupCo = r1.co === s2.r.co || (["KMB", "LWB"].includes(r1.co) && ["KMB", "LWB"].includes(s2.r.co));
        options.push({
          leg2: { r: s2.r, dep: dep2.dep, basis: dep2.basis, rmk: dep2.rmk, backup: backup2, waitMin: wait1Min, walkM: s2.board.walkM, walkMin: walk1Min, tight: wait1Min < 3, rideMin: ride2, fare: fare2 },
          leg3: null,
          arrFinal,
          totalMin,
          totalWaitMin: wait1Min,
          totalFare,
          fare1,
          bbiNote: sameGroupCo,
          late: Boolean(mode === "arrive" && target && arrFinal && arrFinal.getTime() > target.getTime()),
          sortKeyMs: arrFinal ? arrFinal.getTime() : dep2.dep.getTime(),
        });
      } else {
        const ride2 = legRideMin(s2.r, s2.board.seq, s2.alightAtIc2.seq, dep2.dep) ?? 10;
        const arr2 = new Date(dep2.dep.getTime() + ride2 * 60000);
        const fare2 = legFare(s2.r, s2.board.seq, s2.alightAtIc2.seq, dep2.dep);
        for (const s3 of leg3Specs) {
          const walk2Min = s3.board.walkMin;
          const ready3 = new Date(arr2.getTime() + Math.max(2, walk2Min) * 60000);
          const deps3 = lookupDeps(s3.r, s3.board.stopIdx, ready3, 2);
          if (!deps3.length || deps3[0].dep.getTime() - ready3.getTime() > 120 * 60000) continue;
          const dep3 = deps3[0];
          const backup3 = deps3[1] || null;
          const wait2Min = Math.max(0, Math.round((dep3.dep.getTime() - arr2.getTime()) / 60000) - walk2Min);
          const ride3 = s3.alightFinal ? legRideMin(s3.r, s3.board.seq, s3.alightFinal.seq, dep3.dep) : null;
          const arrFinal = ride3 != null ? new Date(dep3.dep.getTime() + ride3 * 60000) : null;
          const fare3 = s3.alightFinal
            ? legFare(s3.r, s3.board.seq, s3.alightFinal.seq, dep3.dep)
            : legFare(s3.r, s3.board.seq, s3.r.stopIdxs.length, dep3.dep);
          const totalFare = fare1 && fare2 && fare3 ? Math.round((fare1.fare + fare2.fare + fare3.fare) * 10) / 10 : null;
          const totalMin = arrFinal ? Math.round((arrFinal.getTime() - d1.dep.getTime()) / 60000) : null;
          const cos = [r1.co, s2.r.co, s3.r.co];
          const bbiNote = cos.some((c, idx) => idx > 0 && (c === cos[idx - 1] || (["KMB", "LWB"].includes(c) && ["KMB", "LWB"].includes(cos[idx - 1]))));
          options.push({
            leg2: { r: s2.r, dep: dep2.dep, basis: dep2.basis, rmk: dep2.rmk, backup: backup2, waitMin: wait1Min, walkM: s2.board.walkM, walkMin: walk1Min, tight: wait1Min < 3, rideMin: ride2, arr: arr2, fare: fare2 },
            leg3: { r: s3.r, dep: dep3.dep, basis: dep3.basis, rmk: dep3.rmk, backup: backup3, waitMin: wait2Min, walkM: s3.board.walkM, walkMin: walk2Min, tight: wait2Min < 3, rideMin: ride3, fare: fare3 },
            arrFinal,
            totalMin,
            totalWaitMin: wait1Min + wait2Min,
            totalFare,
            fare1,
            bbiNote,
            late: Boolean(mode === "arrive" && target && arrFinal && arrFinal.getTime() > target.getTime()),
            sortKeyMs: arrFinal ? arrFinal.getTime() : dep3.dep.getTime(),
          });
        }
      }
    }

    options.sort((a, b) => Number(a.late) - Number(b.late) || a.sortKeyMs - b.sortKeyMs || a.totalWaitMin - b.totalWaitMin);
    trips.push({
      dep1: d1.dep,
      basis1: d1.basis,
      rmk1: d1.rmk,
      ride1,
      arr1,
      fare1,
      best: options[0] || null,
      alternatives: options.slice(1, 5),
    });
  }

  return {
    error: null,
    trips,
    evaluatedAt: Date.now(),
    meta: {
      r1,
      board1NameTc: STOPS[board1StopIdx].nameTc,
      ic1NameTc: ic1Group.nameTc,
      ic2NameTc: ic2Group?.nameTc || null,
      finalAlightNameTc: finalAlightGroup?.nameTc || null,
      useLeg3,
    },
  };
}
