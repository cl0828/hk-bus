// Custom Transfer Planner (自訂轉車):
// Supports 2 legs (1 transfer) or 3 legs (2 transfers) with multi-route selection
// (up to 5 candidate routes on Leg 1, Leg 2, and Leg 3) so the app evaluates live
// ETAs / timetables across all selected combinations and highlights the best match.
import { evaluateJourneyBbi, loadBbi } from "./bbi.js";
import { liveEtasAtStop } from "./eta.js";
import { legFare } from "./fares.js";
import { loadNotices, noticesForRoute } from "./notices.js";
import { legRideMin, nextDepartureFromBands } from "./planner.js";
import { firstLastForEta } from "./services.js";
import { effTotalStops, nearbyGroupsOf, store } from "./store.js";
import { flat, haversineM, mapLimit, parseHktDateTimeLocal } from "./utils.js";
import { fetchTrafficNews, trafficForStops } from "./weather.js";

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
      if (r.co === "TRAM" ? excluded.has(r.key.toUpperCase()) : excluded.has(r.routeUp)) continue;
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
      if (r.routeUp === qUp || r.routeUp.startsWith(qUp) || (r.co === "TRAM" && /^(TRAM|叮叮|電車)/i.test(qUp))) {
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
      entry.routeNos.push(r.co === "TRAM" ? `電車(往${r.destTc})` : r.route);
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

// Alternative Leg 1 routes that can be boarded at (or within 300 m of) primaryRouteIdx's boarding stop
// AND also stop at interchange1GroupIdx strictly after boarding.
export function leg1AlternativeRoutes(primaryRouteIdx, boardSeq, interchange1GroupIdx, excludeRouteIdxs = [], query = "") {
  const { ROUTES, STOPS, groupByStopIdx } = store;
  const rPrimary = ROUTES[primaryRouteIdx];
  if (!rPrimary || !boardSeq || interchange1GroupIdx == null) return [];
  const boardStopIdx = rPrimary.stopIdxs[boardSeq - 1];
  const boardGroup = groupByStopIdx.get(boardStopIdx);
  if (!boardGroup) return [];

  const excludedIdxs = new Set([primaryRouteIdx, ...(excludeRouteIdxs || [])]);
  const cands = connectingRoutesAtGroup(boardGroup.idx, [], query);
  const out = [];
  for (const item of cands) {
    if (excludedIdxs.has(item.routeIdx)) continue;
    const alight1 = routeAlightInfoAtGroup(item.r, interchange1GroupIdx, item.seq);
    if (!alight1) continue;
    out.push({
      ...item,
      boardNameTc: STOPS[item.stopIdx].nameTc,
      alightSeq: alight1.seq,
    });
  }
  return out;
}

const MAX_SESSION_GAP_MS = 120 * 60000;

// Fetch live ETAs once per (routeIdx, stopIdx) and resolve departures from either live ETAs or GTFS bands.
// Marks last-bus departures accurately and never treats next-morning (>120 min gap) buses as same-session backups.
function buildDepartureLookup(nowMs, liveMap) {
  return (r, stopIdx, readyDate, count = 2, seq = 1) => {
    const readyMs = readyDate.getTime();
    const out = [];
    const liveKey = `${r.idx}|${stopIdx}`;
    const liveRes = liveMap.get(liveKey);
    if (liveRes && liveRes.etas.length && readyMs >= nowMs - 10 * 60000 && readyMs <= nowMs + 150 * 60000) {
      for (const e of liveRes.etas) {
        const t = Date.parse(e.eta);
        if (Number.isFinite(t) && t >= readyMs - 30000) {
          if (out.length && t - out[out.length - 1].dep.getTime() > MAX_SESSION_GAP_MS) break;
          out.push({ dep: new Date(t), basis: "live", rmk: e.rmk || "", isLast: false });
          if (out.length >= count) break;
        }
      }
    }
    const offsetMin = seq > 1 && r.stopIdxs.length > 1 && r.journeyMin != null
      ? Math.round((r.journeyMin * (seq - 1)) / (r.stopIdxs.length - 1))
      : 0;
    const nextSchedAfter = (afterDate) => {
      const termCursor = new Date(afterDate.getTime() - offsetMin * 60000);
      const sd = nextDepartureFromBands(r, termCursor);
      if (!sd) return null;
      return {
        dep: new Date(sd.dep.getTime() + offsetMin * 60000),
        headwayMin: sd.headwayMin,
        lastDep: new Date(sd.lastDep.getTime() + offsetMin * 60000),
      };
    };

    if (out.length < count) {
      let cursor = out.length ? new Date(out[out.length - 1].dep.getTime() + 60000) : readyDate;
      for (let guard = 0; guard < 6 && out.length < count; guard++) {
        const sd = nextSchedAfter(cursor);
        if (!sd) break;
        if (out.length && sd.dep.getTime() - out[out.length - 1].dep.getTime() > MAX_SESSION_GAP_MS) {
          out[out.length - 1].isLast = true;
          break;
        }
        if (!out.some((x) => Math.abs(x.dep.getTime() - sd.dep.getTime()) < 60000)) {
          out.push({ dep: sd.dep, basis: "scheduled", rmk: "", isLast: false });
        }
        const nextMs = sd.dep.getTime() + sd.headwayMin * 60000;
        if (nextMs <= sd.lastDep.getTime()) {
          cursor = new Date(nextMs);
        } else {
          cursor = new Date(sd.lastDep.getTime() + 60000);
        }
      }
    }

    // Annotate isLast for every departure (remark, timetable end-of-service, or >120 min gap to next bus)
    for (let i = 0; i < out.length; i++) {
      const d = out[i];
      const byRemark = /最後班次/.test(d.rmk || "") && !/已過/.test(d.rmk || "");
      const byService = firstLastForEta(r, seq, d.dep.getTime()).isLast;
      let byNoNext = false;
      if (i === out.length - 1 && !byRemark && !byService && r.bands.length) {
        const afterNext = nextSchedAfter(new Date(d.dep.getTime() + 60000));
        if (!afterNext || afterNext.dep.getTime() - d.dep.getTime() > MAX_SESSION_GAP_MS) {
          byNoNext = true;
        }
      }
      if (byRemark || byService || byNoNext) d.isLast = true;
    }
    // If an earlier departure is already marked isLast, drop any trailing departures after it
    const lastIdx = out.findIndex((d) => d.isLast);
    if (lastIdx >= 0 && lastIdx < out.length - 1) out.length = lastIdx + 1;
    return out;
  };
}

const COMFORT_WINDOW_MS = 5 * 60000;

export function isTightCustomOption(opt) {
  return Boolean(opt?.leg2?.tight || opt?.leg3?.tight);
}

// Rank connecting options for a single Leg 1 departure:
// Prefer on-time options; prefer comfortable transfers (>=3 min buffer) over tight (<3 min)
// when arrival times are within 5 minutes; break ties by arrival time, wait time, then fare.
export function rankCustomOptions(options) {
  if (!options || options.length <= 1) return options || [];
  const onTime = options.filter((o) => !o.late);
  const pool = onTime.length ? onTime : options;
  const earliestMs = Math.min(...pool.map((o) => o.sortKeyMs));
  return [...options].sort((a, b) => {
    if (Boolean(a.late) !== Boolean(b.late)) return Number(a.late) - Number(b.late);
    const aTight = isTightCustomOption(a);
    const bTight = isTightCustomOption(b);
    const aSafeNear = !aTight && a.sortKeyMs <= earliestMs + COMFORT_WINDOW_MS;
    const bSafeNear = !bTight && b.sortKeyMs <= earliestMs + COMFORT_WINDOW_MS;
    if (aSafeNear !== bSafeNear) return aSafeNear ? -1 : 1;
    return (
      a.sortKeyMs - b.sortKeyMs
      || a.totalWaitMin - b.totalWaitMin
      || (a.totalFare ?? Infinity) - (b.totalFare ?? Infinity)
    );
  });
}

// Pick the overall best trip across all evaluated Leg 1 departures & return { winner, reason }.
export function pickOverallBestTrip(validTrips) {
  if (!validTrips || !validTrips.length) return { winner: null, reason: "" };
  const byFastest = [...validTrips].sort(
    (a, b) =>
      Number(a.best.late) - Number(b.best.late)
      || a.best.sortKeyMs - b.best.sortKeyMs
      || a.best.totalWaitMin - b.best.totalWaitMin
      || (a.best.totalFare ?? Infinity) - (b.best.totalFare ?? Infinity)
      || a.dep1.getTime() - b.dep1.getTime(),
  );
  const fastest = byFastest[0];
  if (isTightCustomOption(fastest.best)) {
    const safeNear = byFastest.filter(
      (t) =>
        Boolean(t.best.late) === Boolean(fastest.best.late)
        && !isTightCustomOption(t.best)
        && t.best.sortKeyMs <= fastest.best.sortKeyMs + COMFORT_WINDOW_MS,
    );
    if (safeNear.length) return { winner: safeNear[0], reason: "穩陣接駁" };
  }
  return { winner: fastest, reason: "最快" };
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

  const alight1Primary = routeAlightInfoAtGroup(r1, cfg.interchange1GroupIdx, cfg.leg1BoardSeq);
  if (!alight1Primary) return { error: "第 1 程唔經所選轉車站，請重新選擇。" };
  const board1StopIdx = r1.stopIdxs[cfg.leg1BoardSeq - 1];
  const board1Stop = STOPS[board1StopIdx];
  const board1Group = store.groupByStopIdx.get(board1StopIdx);
  const ic1Group = GROUPS[cfg.interchange1GroupIdx];

  // Resolve primary + optional extra Leg 1 candidate routes (up to MAX_CUSTOM_LEG_ROUTES total)
  const leg1Specs = [
    {
      r: r1,
      boardSeq: cfg.leg1BoardSeq,
      boardStopIdx: board1StopIdx,
      boardNameTc: board1Stop.nameTc,
      walkM: 0,
      walkMin: 0,
      alight1: alight1Primary,
    },
  ];
  const seenLeg1 = new Set([r1.idx]);
  for (const extraIdx of (cfg.leg1ExtraRouteIdxs || []).slice(0, MAX_CUSTOM_LEG_ROUTES - 1)) {
    if (seenLeg1.has(extraIdx)) continue;
    const rx = ROUTES[extraIdx];
    if (!rx || !board1Group) continue;
    const b = routeBoardInfoAtGroup(rx, board1Group.idx);
    if (!b) continue;
    const al = routeAlightInfoAtGroup(rx, cfg.interchange1GroupIdx, b.seq);
    if (!al) continue;
    seenLeg1.add(extraIdx);
    leg1Specs.push({
      r: rx,
      boardSeq: b.seq,
      boardStopIdx: b.stopIdx,
      boardNameTc: STOPS[b.stopIdx].nameTc,
      walkM: b.walkM,
      walkMin: b.walkMin,
      alight1: al,
    });
  }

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

  // Pre-fetch live ETAs, live 60s TD traffic alerts, and TD stop notices in parallel
  const planRefMs = target ? target.getTime() : nowMs;
  const nearTerm = planRefMs >= nowMs - 30 * 60000 && planRefMs <= nowMs + 150 * 60000;
  const liveMap = new Map();
  const trafficPromise = nearTerm ? fetchTrafficNews().catch(() => []) : Promise.resolve([]);
  const noticesPromise = loadNotices().catch(() => null);
  const bbiPromise = loadBbi().catch(() => null);
  if (nearTerm) {
    const jobs = [
      ...leg1Specs.map((s) => ({ r: s.r, stopIdx: s.boardStopIdx })),
      ...leg2Specs.map((s) => ({ r: s.r, stopIdx: s.board.stopIdx })),
      ...leg3Specs.map((s) => ({ r: s.r, stopIdx: s.board.stopIdx })),
    ];
    const uniqueJobs = [...new Map(jobs.map((j) => [`${j.r.idx}|${j.stopIdx}`, j])).values()];
    await mapLimit(uniqueJobs, 8, async ({ r, stopIdx }) => {
      const res = await liveEtasAtStop(r, STOPS[stopIdx]);
      liveMap.set(`${r.idx}|${stopIdx}`, res);
    });
  }
  const [trafficItems] = await Promise.all([trafficPromise, noticesPromise, bbiPromise]);

  // Match live TD traffic alerts & stop notices affecting the selected stops and routes
  const stopNamesForAlerts = [
    ...new Set([
      ...leg1Specs.map((s) => s.boardNameTc),
      ic1Group.nameTc,
      ...(ic2Group ? [ic2Group.nameTc] : []),
      ...(finalAlightGroup ? [finalAlightGroup.nameTc] : []),
    ]),
  ];
  const trafficAlerts = nearTerm ? trafficForStops(trafficItems || [], stopNamesForAlerts).slice(0, 3) : [];
  const involvedRoutes = [...new Map([...leg1Specs, ...leg2Specs, ...leg3Specs].map((s) => [s.r.idx, s.r])).values()];
  const noticeSeen = new Set();
  const noticeWarnings = [];
  for (const r of involvedRoutes) {
    for (const n of noticesForRoute(r, planRefMs)) {
      const key = `${n.url || n.id || ""}|${n.titleTc || ""}`;
      if (noticeSeen.has(key)) continue;
      noticeSeen.add(key);
      noticeWarnings.push(n);
      if (noticeWarnings.length >= 4) break;
    }
    if (noticeWarnings.length >= 4) break;
  }

  const lookupDeps = buildDepartureLookup(nowMs, liveMap);

  // Determine start search timestamp (back-calculate for "arrive" mode)
  let searchStart = mode === "leave" && target ? target : now;
  if (mode === "arrive" && target) {
    const estRide1 = Math.max(
      ...leg1Specs.map((s) => legRideMin(s.r, s.boardSeq, s.alight1.seq) ?? 20),
    );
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

  const perLeg1Count = leg1Specs.length > 1 ? 2 : 3;
  const leg1Departures = [];
  for (const s1 of leg1Specs) {
    const deps = lookupDeps(s1.r, s1.boardStopIdx, searchStart, perLeg1Count, s1.boardSeq);
    for (const d1 of deps) leg1Departures.push({ s1, d1 });
  }
  leg1Departures.sort((a, b) => a.d1.dep.getTime() - b.d1.dep.getTime());

  const meta = {
    r1,
    leg1Routes: leg1Specs.map((s) => s.r),
    board1NameTc: board1Stop.nameTc,
    ic1NameTc: ic1Group.nameTc,
    ic2NameTc: ic2Group?.nameTc || null,
    finalAlightNameTc: finalAlightGroup?.nameTc || null,
    board1: { nameTc: board1Stop.nameTc, lat: board1Stop.lat, lng: board1Stop.lng },
    ic1: { nameTc: ic1Group.nameTc, lat: ic1Group.lat, lng: ic1Group.lng },
    ic2: ic2Group ? { nameTc: ic2Group.nameTc, lat: ic2Group.lat, lng: ic2Group.lng } : null,
    finalAlight: finalAlightGroup ? { nameTc: finalAlightGroup.nameTc, lat: finalAlightGroup.lat, lng: finalAlightGroup.lng } : null,
    useLeg3,
  };

  if (!leg1Departures.length) {
    const names = leg1Specs.map((s) => s.r.route).join("／");
    return {
      error: null,
      trips: [],
      messageTc: `所選時間暫時搵唔到 ${names} 嘅班次（可能未開出、已過尾班車或當日無服務）。`,
      meta,
    };
  }

  const allTrips = [];
  for (const { s1, d1 } of leg1Departures) {
    const curR1 = s1.r;
    const ride1 = legRideMin(curR1, s1.boardSeq, s1.alight1.seq, d1.dep) ?? 10;
    const arr1 = new Date(d1.dep.getTime() + ride1 * 60000);
    const fare1 = legFare(curR1, s1.boardSeq, s1.alight1.seq, d1.dep);

    const options = [];
    for (const s2 of leg2Specs) {
      if (useLeg3 && !s2.alightAtIc2) continue;
      const walk1Min = s2.board.walkMin;
      const ready2 = new Date(arr1.getTime() + Math.max(2, walk1Min) * 60000);
      const deps2 = lookupDeps(s2.r, s2.board.stopIdx, ready2, 2, s2.board.seq);
      if (!deps2.length || deps2[0].dep.getTime() - ready2.getTime() > 120 * 60000) continue;
      const dep2 = deps2[0];
      const backup2 = !dep2.isLast && deps2[1] && deps2[1].dep.getTime() - dep2.dep.getTime() <= MAX_SESSION_GAP_MS ? deps2[1] : null;
      const wait1Min = Math.max(0, Math.round((dep2.dep.getTime() - arr1.getTime()) / 60000) - walk1Min);

      if (!useLeg3) {
        const ride2 = s2.alightFinal ? legRideMin(s2.r, s2.board.seq, s2.alightFinal.seq, dep2.dep) : null;
        const arrFinal = ride2 != null ? new Date(dep2.dep.getTime() + ride2 * 60000) : null;
        const fare2 = s2.alightFinal
          ? legFare(s2.r, s2.board.seq, s2.alightFinal.seq, dep2.dep)
          : legFare(s2.r, s2.board.seq, s2.r.stopIdxs.length, dep2.dep);
        const totalFareRaw = fare1 && fare2 ? Math.round((fare1.fare + fare2.fare) * 10) / 10 : null;
        const bbiAdult = fare1 && fare2
          ? evaluateJourneyBbi(
              [
                { r: curR1, fare: fare1.fare, dep: d1.dep, alightTc: ic1Group.nameTc, boardTc: s1.boardNameTc },
                { r: s2.r, fare: fare2.fare, dep: dep2.dep, alightTc: finalAlightGroup?.nameTc || "", boardTc: ic1Group.nameTc },
              ],
              "adult",
            )
          : null;
        const totalFare = bbiAdult ? bbiAdult.netTotal : totalFareRaw;
        const totalMin = arrFinal ? Math.round((arrFinal.getTime() - d1.dep.getTime()) / 60000) : null;
        const sameGroupCo = curR1.co !== "TRAM" && (curR1.co === s2.r.co || (["KMB", "LWB"].includes(curR1.co) && ["KMB", "LWB"].includes(s2.r.co)));
        options.push({
          leg2: { r: s2.r, dep: dep2.dep, basis: dep2.basis, rmk: dep2.rmk, isLast: Boolean(dep2.isLast), backup: backup2, waitMin: wait1Min, walkM: s2.board.walkM, walkMin: walk1Min, tight: wait1Min < 3, rideMin: ride2, fare: fare2, alightSeq: s2.alightFinal?.seq || null },
          leg3: null,
          arrFinal,
          totalMin,
          totalWaitMin: wait1Min,
          totalFare,
          fare1,
          bbiNote: sameGroupCo && !(bbiAdult && bbiAdult.totalSaved > 0),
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
          const deps3 = lookupDeps(s3.r, s3.board.stopIdx, ready3, 2, s3.board.seq);
          if (!deps3.length || deps3[0].dep.getTime() - ready3.getTime() > 120 * 60000) continue;
          const dep3 = deps3[0];
          const backup3 = !dep3.isLast && deps3[1] && deps3[1].dep.getTime() - dep3.dep.getTime() <= MAX_SESSION_GAP_MS ? deps3[1] : null;
          const wait2Min = Math.max(0, Math.round((dep3.dep.getTime() - arr2.getTime()) / 60000) - walk2Min);
          const ride3 = s3.alightFinal ? legRideMin(s3.r, s3.board.seq, s3.alightFinal.seq, dep3.dep) : null;
          const arrFinal = ride3 != null ? new Date(dep3.dep.getTime() + ride3 * 60000) : null;
          const fare3 = s3.alightFinal
            ? legFare(s3.r, s3.board.seq, s3.alightFinal.seq, dep3.dep)
            : legFare(s3.r, s3.board.seq, s3.r.stopIdxs.length, dep3.dep);
          const totalFareRaw = fare1 && fare2 && fare3 ? Math.round((fare1.fare + fare2.fare + fare3.fare) * 10) / 10 : null;
          const bbiAdult = fare1 && fare2 && fare3
            ? evaluateJourneyBbi(
                [
                  { r: curR1, fare: fare1.fare, dep: d1.dep, alightTc: ic1Group.nameTc, boardTc: s1.boardNameTc },
                  { r: s2.r, fare: fare2.fare, dep: dep2.dep, alightTc: ic2Group.nameTc, boardTc: ic1Group.nameTc },
                  { r: s3.r, fare: fare3.fare, dep: dep3.dep, alightTc: finalAlightGroup?.nameTc || "", boardTc: ic2Group.nameTc },
                ],
                "adult",
              )
            : null;
          const totalFare = bbiAdult ? bbiAdult.netTotal : totalFareRaw;
          const totalMin = arrFinal ? Math.round((arrFinal.getTime() - d1.dep.getTime()) / 60000) : null;
          const cos = [curR1.co, s2.r.co, s3.r.co];
          const sameGroupCo = cos.some((c, idx) => idx > 0 && c !== "TRAM" && (c === cos[idx - 1] || (["KMB", "LWB"].includes(c) && ["KMB", "LWB"].includes(cos[idx - 1]))));
          options.push({
            leg2: { r: s2.r, dep: dep2.dep, basis: dep2.basis, rmk: dep2.rmk, isLast: Boolean(dep2.isLast), backup: backup2, waitMin: wait1Min, walkM: s2.board.walkM, walkMin: walk1Min, tight: wait1Min < 3, rideMin: ride2, arr: arr2, fare: fare2, alightSeq: s2.alightAtIc2.seq },
            leg3: { r: s3.r, dep: dep3.dep, basis: dep3.basis, rmk: dep3.rmk, isLast: Boolean(dep3.isLast), backup: backup3, waitMin: wait2Min, walkM: s3.board.walkM, walkMin: walk2Min, tight: wait2Min < 3, rideMin: ride3, fare: fare3, alightSeq: s3.alightFinal?.seq || null },
            arrFinal,
            totalMin,
            totalWaitMin: wait1Min + wait2Min,
            totalFare,
            fare1,
            bbiNote: sameGroupCo && !(bbiAdult && bbiAdult.totalSaved > 0),
            late: Boolean(mode === "arrive" && target && arrFinal && arrFinal.getTime() > target.getTime()),
            sortKeyMs: arrFinal ? arrFinal.getTime() : dep3.dep.getTime(),
          });
        }
      }
    }

    const rankedOptions = rankCustomOptions(options);
    allTrips.push({
      r1: curR1,
      board1NameTc: s1.boardNameTc,
      board1WalkM: s1.walkM,
      board1WalkMin: s1.walkMin,
      alight1Seq: s1.alight1.seq,
      dep1: d1.dep,
      basis1: d1.basis,
      rmk1: d1.rmk,
      isLast1: Boolean(d1.isLast),
      ride1,
      arr1,
      fare1,
      best: rankedOptions[0] || null,
      alternatives: rankedOptions.slice(1, 5),
      isOverallBest: false,
      overallBestReason: "",
    });
  }

  // Pick up to 4 trips when multi-route Leg 1 is active (always preserving the overall best connection),
  // or 3 trips for single-route Leg 1.
  let trips = allTrips;
  const maxTrips = leg1Specs.length > 1 ? 4 : 3;
  const validTrips = allTrips.filter((t) => t.best);
  const { winner, reason } = pickOverallBestTrip(validTrips);
  if (winner && (leg1Specs.length > 1 || winner !== validTrips[0])) {
    winner.isOverallBest = true;
    winner.overallBestReason = reason;
  }
  if (allTrips.length > maxTrips) {
    const picked = allTrips.slice(0, maxTrips);
    if (winner && !picked.includes(winner)) {
      picked[picked.length - 1] = winner;
      picked.sort((a, b) => a.dep1.getTime() - b.dep1.getTime());
    }
    trips = picked;
  }
  // Always surface the overall best plan first at the top, followed by remaining departures in chronological order
  if (winner && trips.includes(winner) && trips[0] !== winner) {
    trips = [winner, ...trips.filter((t) => t !== winner)];
  }

  return {
    error: null,
    trips,
    trafficAlerts,
    noticeWarnings,
    evaluatedAt: Date.now(),
    meta,
  };
}
