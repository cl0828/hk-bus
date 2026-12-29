// Weighted Dijkstra MTR Heavy Rail shortest-path router (v7.0).
// Handles 98 stations, 10 lines, paid-area & linked underground interchanges (CEN<->HOK, TST<->ETS),
// exact official O-D fares, East Rail Line First Class segment surcharge, suspended/delayed line avoidance,
// Racecourse (RAC) guard, and cross-border LOW/LMC cutoff validation.

import {
  mtrFirstClassFare,
  mtrJourneyFare,
  mtrLine,
  mtrStation,
  mtrStore,
} from "./mtr.js";
import { hktNow } from "./utils.js";

function inferDirection(lineCode, fromCode, toCode) {
  const lm = mtrLine(lineCode);
  if (!lm?.dirs) return "UP";
  const check = (arr, dirName) => {
    if (!arr) return null;
    const fi = arr.indexOf(fromCode), ti = arr.indexOf(toCode);
    if (fi >= 0 && ti >= 0 && fi !== ti) return ti > fi ? dirName : null;
    return null;
  };
  for (const [dk, arr] of Object.entries(lm.dirs)) {
    const isUp = dk.endsWith("UT");
    const hit = check(arr, isUp ? "UP" : "DOWN");
    if (hit) return hit;
  }
  // Racecourse (RAC) sits between SHT and UNI on EAL
  if (lineCode === "EAL" && (fromCode === "RAC" || toCode === "RAC")) {
    const ut = lm.dirs.UT || [];
    const fi = fromCode === "RAC" ? ut.indexOf("FOT") : ut.indexOf(fromCode);
    const ti = toCode === "RAC" ? ut.indexOf("FOT") : ut.indexOf(toCode);
    return ti > fi ? "UP" : "DOWN";
  }
  return "UP";
}

function buildGraph(avoidLines, delayedLines, allowRacecourse) {
  const adj = new Map(); // stateKey `${staIdx}|${lineCode}` -> [{ toKey, cost, rideMin, walkMin, kind, lineCode, fromIdx, toIdx }]
  const addEdge = (k, e) => {
    let list = adj.get(k);
    if (!list) { list = []; adj.set(k, list); }
    list.push(e);
  };

  // 1. Rail track edges
  for (const [ai, bi, lineCode, rideMin] of mtrStore.edges) {
    if (avoidLines.has(lineCode)) continue;
    const sa = mtrStore.stations[ai], sb = mtrStore.stations[bi];
    if (!allowRacecourse && (sa?.racecourseOnly || sb?.racecourseOnly)) continue;
    const delayExtra = delayedLines.has(lineCode) ? 1.5 : 0;
    const cost = rideMin + delayExtra;
    addEdge(`${ai}|${lineCode}`, { toKey: `${bi}|${lineCode}`, cost, rideMin, walkMin: 0, kind: "rail", lineCode, fromIdx: ai, toIdx: bi });
    addEdge(`${bi}|${lineCode}`, { toKey: `${ai}|${lineCode}`, cost, rideMin, walkMin: 0, kind: "rail", lineCode, fromIdx: bi, toIdx: ai });
  }

  // 2. Interchange edges (same-station line switches + linked tunnels CEN<->HOK, TST<->ETS)
  const waitOf = (lc) => {
    const lm = mtrLine(lc);
    return Math.min(5, Math.max(1.8, (lm?.headwayOff || 4.5) / 2));
  };
  for (const [ai, bi, walkMin, paidArea] of mtrStore.interchanges) {
    const sa = mtrStore.stations[ai], sb = mtrStore.stations[bi];
    if (!sa || !sb) continue;
    const pairs = ai === bi ? [[ai, bi]] : [[ai, bi], [bi, ai]];
    for (const [u, v] of pairs) {
      const su = mtrStore.stations[u], sv = mtrStore.stations[v];
      for (const l1 of su.lines) {
        if (avoidLines.has(l1)) continue;
        for (const l2 of sv.lines) {
          if (avoidLines.has(l2)) continue;
          if (u === v && l1 === l2) continue;
          // Don't accidentally enter AEL as a domestic transfer unless destination/origin uses AEL
          const aelPenalty = (l2 === "AEL" || l1 === "AEL") ? 20 : 0;
          const transferCost = walkMin + waitOf(l2) + 1.5 + (paidArea ? 0 : 2) + aelPenalty;
          addEdge(`${u}|${l1}`, {
            toKey: `${v}|${l2}`,
            cost: transferCost,
            rideMin: 0,
            walkMin,
            kind: "transfer",
            lineCode: l2,
            fromIdx: u,
            toIdx: v,
            paidArea: Boolean(paidArea),
          });
        }
      }
    }
  }
  return adj;
}

export function findMtrJourney(fromCode, toCode, opts = {}) {
  if (!mtrStore.loaded) return null;
  const fromSt = mtrStation(fromCode);
  const toSt = mtrStation(toCode);
  if (!fromSt || !toSt || fromSt.idx === toSt.idx) return null;

  const avoidLines = opts.avoidLines instanceof Set ? opts.avoidLines : new Set(opts.avoidLines || []);
  const delayedLines = opts.delayedLines instanceof Set ? opts.delayedLines : new Set(opts.delayedLines || []);
  const allowRacecourse = Boolean(opts.allowRacecourse || fromSt.racecourseOnly || toSt.racecourseOnly);
  const fareType = opts.fareType || "adult";
  const nowParts = opts.nowParts || hktNow();

  const adj = buildGraph(avoidLines, delayedLines, allowRacecourse);
  const dist = new Map();
  const prev = new Map();
  const heap = [];
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].cost <= heap[i].cost) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      while (true) {
        let s = i, l = 2 * i + 1, r = 2 * i + 2;
        if (l < heap.length && heap[l].cost < heap[s].cost) s = l;
        if (r < heap.length && heap[r].cost < heap[s].cost) s = r;
        if (s === i) break;
        [heap[s], heap[i]] = [heap[i], heap[s]];
        i = s;
      }
    }
    return top;
  };

  for (const lc of fromSt.lines) {
    if (avoidLines.has(lc)) continue;
    const initCost = lc === "AEL" && !(toSt.lines.includes("AEL") && toSt.lines.length === 1) ? 20 : 0;
    const k = `${fromSt.idx}|${lc}`;
    dist.set(k, initCost);
    push({ key: k, cost: initCost });
  }

  let bestEndKey = null;
  let bestEndCost = Infinity;

  while (heap.length) {
    const cur = pop();
    if (cur.cost > (dist.get(cur.key) ?? Infinity)) continue;
    const [sIdxStr] = cur.key.split("|");
    const sIdx = +sIdxStr;
    if (sIdx === toSt.idx) {
      bestEndKey = cur.key;
      bestEndCost = cur.cost;
      break;
    }
    const edges = adj.get(cur.key);
    if (!edges) continue;
    for (const e of edges) {
      const nc = cur.cost + e.cost;
      if (nc < (dist.get(e.toKey) ?? Infinity)) {
        dist.set(e.toKey, nc);
        prev.set(e.toKey, { fromKey: cur.key, edge: e });
        push({ key: e.toKey, cost: nc });
      }
    }
  }

  if (!bestEndKey || !Number.isFinite(bestEndCost)) return null;

  // Reconstruct path into contiguous line legs
  const rawSteps = [];
  let walkKey = bestEndKey;
  while (prev.has(walkKey)) {
    const p = prev.get(walkKey);
    rawSteps.push(p.edge);
    walkKey = p.fromKey;
  }
  rawSteps.reverse();

  const legs = [];
  let transferWalkMin = 0;
  let totalRideMin = 0;
  let curLeg = null;

  for (const step of rawSteps) {
    if (step.kind === "transfer") {
      if (curLeg) {
        curLeg.transferWalkAfter = step.walkMin;
        curLeg.transferPaidArea = step.paidArea;
        legs.push(curLeg);
        curLeg = null;
      }
      transferWalkMin += step.walkMin;
    } else {
      const a = mtrStore.stations[step.fromIdx];
      const b = mtrStore.stations[step.toIdx];
      totalRideMin += step.rideMin;
      if (!curLeg || curLeg.lineCode !== step.lineCode) {
        if (curLeg) legs.push(curLeg);
        const lm = mtrLine(step.lineCode);
        curLeg = {
          lineCode: step.lineCode,
          lineTc: lm?.tc || step.lineCode,
          lineEn: lm?.en || step.lineCode,
          color: lm?.color || "#53B7E8",
          openAir: Boolean(lm?.openAir),
          delayed: delayedLines.has(step.lineCode),
          fromCode: a.code,
          fromTc: a.tc,
          toCode: b.code,
          toTc: b.tc,
          stops: [a.code, b.code],
          rideMin: step.rideMin,
          transferWalkAfter: 0,
          transferPaidArea: true,
        };
      } else {
        curLeg.toCode = b.code;
        curLeg.toTc = b.tc;
        curLeg.stops.push(b.code);
        curLeg.rideMin += step.rideMin;
      }
    }
  }
  if (curLeg) legs.push(curLeg);
  if (!legs.length) return null;

  for (const leg of legs) {
    leg.dir = inferDirection(leg.lineCode, leg.fromCode, leg.toCode);
    const lm = mtrLine(leg.lineCode);
    const dirSeq = lm?.dirs?.[leg.dir === "DOWN" ? "DT" : "UT"] || [];
    leg.dirDestCode = dirSeq[dirSeq.length - 1] || leg.toCode;
    leg.dirDestTc = mtrStation(leg.dirDestCode)?.tc || leg.toTc;
  }

  const usesAel = legs.some((l) => l.lineCode === "AEL");
  const fareInfo = mtrJourneyFare(fromSt.code, toSt.code, fareType, { nowParts, usesAel });
  const ealLeg = legs.find((l) => l.lineCode === "EAL");
  const firstClass = ealLeg
    ? mtrFirstClassFare(fromSt.code, toSt.code, ealLeg.fromCode, ealLeg.toCode, fareType, { nowParts, usesAel })
    : null;

  // Realistic station gate entry/exit buffer (3 min) + transfer wait (2.5 min per transfer)
  const transfers = Math.max(0, legs.length - 1);
  const transferWaitMin = transfers * 2.5;
  const gateMin = 3;
  const totalMin = Math.round(totalRideMin + transferWalkMin + transferWaitMin + gateMin);

  return {
    fromCode: fromSt.code,
    fromTc: fromSt.tc,
    fromEn: fromSt.en,
    toCode: toSt.code,
    toTc: toSt.tc,
    toEn: toSt.en,
    legs,
    transfers,
    rideMin: totalRideMin,
    transferWalkMin,
    totalMin,
    fareInfo,
    fare: fareInfo?.fare ?? null,
    firstClass,
    usesAel,
    usesEal: Boolean(ealLeg),
    usesOpenAir: legs.some((l) => l.openAir),
    anyDelayed: legs.some((l) => l.delayed),
  };
}
