// Hong Kong Bus-to-Bus Interchange (BBI / 轉乘優惠) engine (v4.5).
// Lazy-loads compact static bbi.json (compiled from KMB/LWB & Citybus official BBI JSONs)
// on demand when opening Planner or Route Detail — zero startup overhead.
import { convertFare, convertedTotalOf, getFareType, halfFare, twoDollarExcluded } from "./fares.js";
import { loadCachedBbi, saveCachedBbi } from "./storage.js";
import { esc, flat } from "./utils.js";

const BBI_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const round1 = (n) => Math.round(n * 10) / 10;

let bbiIndex = null;
let bbiPromise = null;

function normDest(s) {
  return flat(
    String(s || "")
      .replace(/恒/g, "恆")
      .replace(/[（(]循環線[)）]/g, "")
      .replace(/[（(]特別班次[)）]/g, ""),
  );
}

function normStop(s) {
  return flat(
    String(s || "")
      .replace(/恒/g, "恆")
      .replace(/[（(][A-Z0-9\s-]*[)）]?$/i, "")
      .replace(/巴士轉車站|巴士轉乘站|巴士總站|轉車站|轉乘站|總站/g, ""),
  );
}

function destMatches(ruleDestFlat, routeDestFlat) {
  if (!ruleDestFlat || !routeDestFlat) return true;
  if (ruleDestFlat === routeDestFlat) return true;
  if (ruleDestFlat.length >= 2 && routeDestFlat.length >= 2) {
    if (routeDestFlat.includes(ruleDestFlat) || ruleDestFlat.includes(routeDestFlat)) return true;
  }
  return false;
}

function stopMatches(ruleStopFlat, icStopRaw) {
  if (!ruleStopFlat) return true; // anywhere stop
  if (!icStopRaw) return true;
  const icFlat = normStop(icStopRaw);
  const icFull = flat(String(icStopRaw).replace(/恒/g, "恆"));
  if (!icFlat && !icFull) return true;
  if (icFlat === ruleStopFlat || icFull.includes(ruleStopFlat) || ruleStopFlat.includes(icFlat)) return true;
  if (icFlat.length >= 3 && ruleStopFlat.length >= 3) {
    if (icFlat.includes(ruleStopFlat.slice(0, 4)) || ruleStopFlat.includes(icFlat.slice(0, 4))) return true;
  }
  return false;
}

function buildIndex(raw) {
  if (!raw || !raw.rules || !Array.isArray(raw.dests) || !Array.isArray(raw.stops)) return null;
  const dests = raw.dests;
  const destsFlat = dests.map((d) => normDest(d));
  const stops = raw.stops;
  const stopsFlat = stops.map((s) => normStop(s));
  const byCoRoute = new Map();

  for (const [k, tuples] of Object.entries(raw.rules)) {
    const parts = k.split("|");
    if (parts.length < 3) continue;
    const co = parts[0];
    const r1No = parts[1];
    const d1Idx = +parts[2];
    const coRoute = `${co}|${r1No}`;
    let groups = byCoRoute.get(coRoute);
    if (!groups) { groups = []; byCoRoute.set(coRoute, groups); }
    groups.push({
      co,
      r1No,
      destTc: dests[d1Idx] || "",
      destFlat: destsFlat[d1Idx] || "",
      tuples,
    });
  }
  return { builtAt: raw.builtAt || null, dests, destsFlat, stops, stopsFlat, byCoRoute };
}

export function setBbiData(raw) {
  bbiIndex = buildIndex(raw);
  return bbiIndex;
}

export function isBbiLoaded() {
  return Boolean(bbiIndex);
}

async function fetchAndCacheBbi() {
  if (typeof fetch !== "function" || typeof location === "undefined" || !/^https?:$/.test(location.protocol || "")) {
    return null;
  }
  try {
    const res = await fetch("./bbi.json", { cache: "no-cache" });
    if (!res.ok) return null;
    const raw = await res.json();
    const built = buildIndex(raw);
    if (built) {
      bbiIndex = built;
      saveCachedBbi({ at: Date.now(), data: raw });
    }
    return built;
  } catch {
    return null;
  }
}

export function loadBbi() {
  if (bbiIndex) return Promise.resolve(bbiIndex);
  if (!bbiPromise) {
    bbiPromise = (async () => {
      const cached = await loadCachedBbi();
      if (cached) {
        const built = buildIndex(cached.data);
        if (built) {
          bbiIndex = built;
          if (Date.now() - cached.at >= BBI_CACHE_TTL_MS) {
            // Stale-while-revalidate in background
            fetchAndCacheBbi();
          }
          return bbiIndex;
        }
      }
      return fetchAndCacheBbi();
    })().finally(() => { bbiPromise = null; });
  }
  return bbiPromise;
}

export function bbiRuleLabelTc(rule) {
  if (!rule) return "";
  if (rule.type === 0) return "次程免費";
  if (rule.type === 1) return `次程減 $${rule.adult.toFixed(1)}`;
  if (rule.type === 2) return `兩程合共 $${rule.adult.toFixed(1)}`;
  if (rule.type === 3) return `次程優惠價 $${rule.adult.toFixed(1)}`;
  if (rule.type === 4) return "回贈頭程車費";
  return "";
}

function operatorGroupsOf(r) {
  const cos = Array.isArray(r.cos) && r.cos.length ? r.cos : [r.co];
  const out = [];
  if (cos.some((c) => c === "KMB" || c === "LWB")) out.push("KMB");
  if (cos.includes("CTB")) out.push("CTB");
  return out;
}

function isJointRoute(r) {
  return Array.isArray(r.cos) && r.cos.length > 1;
}

function decodeTuple(co, t, idx) {
  return {
    co,
    r2No: t[0],
    r2DestTc: idx.dests[t[1]] || "",
    r2DestFlat: idx.destsFlat[t[1]] || "",
    type: t[2],
    adult: t[3],
    timeMin: t[4],
    maxChain: t[5],
    stopHint: idx.stops[t[6]] || "",
    stopFlat: idx.stopsFlat[t[6]] || "",
    child: t.length > 7 ? t[7] : -1,
    senior: t.length > 8 ? t[8] : -1,
  };
}

// Compute adult net Leg 2 fare for a single BBI rule.
function adultNetLeg2ForRule(rule, leg1Adult, leg2Adult) {
  if (rule.type === 0) return 0;
  if (rule.type === 1) return Math.max(0, round1(leg2Adult - rule.adult));
  if (rule.type === 2) return Math.max(0, Math.min(leg2Adult, round1(rule.adult - leg1Adult)));
  if (rule.type === 3) return Math.min(leg2Adult, rule.adult);
  if (rule.type === 4) return Math.max(0, round1(leg2Adult - leg1Adult));
  return leg2Adult;
}

// Look up the best applicable BBI rule for transferring from r1 -> r2 at icStopNameTc within elapsedMin.
export function findBbiRule(r1, r2, icStopNameTc, elapsedMin, leg1Adult = 10, leg2Adult = 10) {
  if (!bbiIndex || !r1 || !r2) return null;
  const g1 = operatorGroupsOf(r1);
  const g2 = operatorGroupsOf(r2);
  const shared = g1.filter((c) => g2.includes(c));
  if (!shared.length) return null;

  const r1DestFlat = normDest(r1.destTc);
  const r2DestFlat = normDest(r2.destTc);
  const r1No = r1.routeUp || String(r1.route || "").toUpperCase();
  const r2No = r2.routeUp || String(r2.route || "").toUpperCase();

  let best = null;
  let bestSaved = -1;

  for (const co of shared) {
    const groups = bbiIndex.byCoRoute.get(`${co}|${r1No}`);
    if (!groups?.length) continue;
    const matchingGroups = groups.filter((gr) => destMatches(gr.destFlat, r1DestFlat));
    const searchGroups = matchingGroups.length ? matchingGroups : (groups.length === 1 ? groups : []);
    for (const gr of searchGroups) {
      for (const t of gr.tuples) {
        if (t[0] !== r2No) continue;
        const rule = decodeTuple(co, t, bbiIndex);
        if (!destMatches(rule.r2DestFlat, r2DestFlat)) continue;
        if (!stopMatches(rule.stopFlat, icStopNameTc)) continue;
        if (elapsedMin != null && elapsedMin > rule.timeMin) continue;

        const net2 = adultNetLeg2ForRule(rule, leg1Adult, leg2Adult);
        const saved = round1(leg2Adult - net2);
        if (saved <= 0 && rule.type !== 0) continue;
        // Prefer highest savings; on tie prefer stop-specific match over anywhere
        if (
          saved > bestSaved
          || (saved === bestSaved && best && Boolean(rule.stopFlat) && !best.stopFlat)
        ) {
          bestSaved = saved;
          best = {
            ...rule,
            jointNote:
              isJointRoute(r1) || isJointRoute(r2)
                ? (co === "KMB" ? "只限乘搭九巴班次" : "只限乘搭城巴班次")
                : "",
          };
        }
      }
    }
  }
  return best;
}

export function applyBbiRuleToPair(rule, leg1Adult, leg2Adult, r1, r2, type = getFareType()) {
  const origLeg1 = convertFare(leg1Adult, r1.route, r1.co, type);
  const origLeg2 = convertFare(leg2Adult, r2.route, r2.co, type);
  if (!rule) {
    return { origLeg2, netLeg2: origLeg2, saved: 0, netAdult2: leg2Adult, rule: null };
  }

  const netAdult2 = adultNetLeg2ForRule(rule, leg1Adult, leg2Adult);
  let netLeg2 = origLeg2;

  if (type === "adult") {
    netLeg2 = netAdult2;
  } else if (type === "child") {
    if (rule.child >= 0) {
      if (rule.type === 0) netLeg2 = 0;
      else if (rule.type === 1) netLeg2 = Math.max(0, round1(origLeg2 - rule.child));
      else if (rule.type === 2) netLeg2 = Math.max(0, Math.min(origLeg2, round1(rule.child - origLeg1)));
      else if (rule.type === 3) netLeg2 = Math.min(origLeg2, rule.child);
      else if (rule.type === 4) netLeg2 = Math.max(0, round1(origLeg2 - origLeg1));
    } else {
      netLeg2 = netAdult2 <= 0 ? 0 : Math.min(origLeg2, halfFare(netAdult2));
    }
  } else if (type === "elderly") {
    if (netAdult2 <= 0) {
      netLeg2 = 0;
    } else if (rule.senior >= 0 && twoDollarExcluded(r2.route, r2.co)) {
      if (rule.type === 1) netLeg2 = Math.max(0, round1(origLeg2 - rule.senior));
      else if (rule.type === 2) netLeg2 = Math.max(0, Math.min(origLeg2, round1(rule.senior - origLeg1)));
      else if (rule.type === 3) netLeg2 = Math.min(origLeg2, rule.senior);
      else if (rule.type === 4) netLeg2 = Math.max(0, round1(origLeg2 - origLeg1));
      else netLeg2 = Math.min(origLeg2, convertFare(netAdult2, r2.route, r2.co, "elderly"));
    } else {
      netLeg2 = Math.min(origLeg2, convertFare(netAdult2, r2.route, r2.co, "elderly"));
    }
  }

  netLeg2 = Math.max(0, Math.min(origLeg2, round1(netLeg2)));
  const saved = round1(origLeg2 - netLeg2);
  return {
    origLeg2,
    netLeg2,
    saved,
    netAdult2,
    rule,
    timeMin: rule.timeMin,
    maxChain: rule.maxChain,
    stopHint: rule.stopHint,
    jointNote: rule.jointNote || "",
    labelTc: bbiRuleLabelTc(rule),
  };
}

// Evaluate all BBI transfer discounts across a 2-leg or 3-leg bus journey.
// Each leg: { r, fare (adult number), dep (Date|null), alightTc (string), boardTc (string) }
export function evaluateJourneyBbi(busLegs, type = getFareType()) {
  if (!Array.isArray(busLegs) || !busLegs.length || busLegs.some((l) => l.fare == null)) {
    return null;
  }
  const origLegs = busLegs.map((l) => convertFare(l.fare, l.r.route, l.r.co, type));
  const origTotal = round1(origLegs.reduce((s, v) => s + v, 0));
  if (busLegs.length < 2 || !bbiIndex) {
    return { origTotal, netTotal: origTotal, totalSaved: 0, applied: [], chainCaveat: false };
  }

  const netLegs = [...origLegs];
  const applied = [];
  let prevBbiMaxChain = null;
  let chainCaveat = false;

  for (let i = 0; i < busLegs.length - 1; i++) {
    const l1 = busLegs[i];
    const l2 = busLegs[i + 1];
    // For a 2nd consecutive transfer (3-leg trip), only stack if previous BBI allowed chaining (maxChain >= 2)
    // or if the 1st transfer did not consume a BBI rebate (e.g. paid-area interchange).
    if (i > 0 && prevBbiMaxChain != null && prevBbiMaxChain < 2) {
      chainCaveat = true;
      continue;
    }
    const elapsedMin =
      l1.dep instanceof Date && l2.dep instanceof Date
        ? Math.max(0, Math.round((l2.dep.getTime() - l1.dep.getTime()) / 60000))
        : null;
    const icStop = l1.alightTc || l2.boardTc || "";
    const rule = findBbiRule(l1.r, l2.r, icStop, elapsedMin, l1.fare, l2.fare);
    if (!rule) {
      prevBbiMaxChain = null;
      continue;
    }
    const res = applyBbiRuleToPair(rule, l1.fare, l2.fare, l1.r, l2.r, type);
    if (res.saved > 0) {
      netLegs[i + 1] = res.netLeg2;
      applied.push({
        fromRoute: l1.r.route,
        toRoute: l2.r.route,
        ...res,
      });
      prevBbiMaxChain = rule.maxChain;
      if (busLegs.length >= 3 && applied.length >= 2) chainCaveat = true;
    } else {
      prevBbiMaxChain = null;
    }
  }

  const netTotal = round1(netLegs.reduce((s, v) => s + v, 0));
  const totalSaved = round1(origTotal - netTotal);
  return { origTotal, netTotal, totalSaved, applied, chainCaveat };
}

// List all unique BBI offers departing from route r (for Route Detail collapsible BBI section).
export function getBbiOffersForRoute(r) {
  if (!bbiIndex || !r) return [];
  const cos = operatorGroupsOf(r);
  const r1No = r.routeUp || String(r.route || "").toUpperCase();
  const r1DestFlat = normDest(r.destTc);
  const out = [];
  const seen = new Set();

  for (const co of cos) {
    const groups = bbiIndex.byCoRoute.get(`${co}|${r1No}`);
    if (!groups?.length) continue;
    const matched = groups.filter((gr) => destMatches(gr.destFlat, r1DestFlat));
    const list = matched.length ? matched : (groups.length === 1 ? groups : []);
    for (const gr of list) {
      for (const t of gr.tuples) {
        const rule = decodeTuple(co, t, bbiIndex);
        const key = `${co}|${rule.r2No}|${rule.r2DestFlat}|${rule.stopFlat}|${rule.type}|${rule.adult}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          ...rule,
          labelTc: bbiRuleLabelTc(rule),
          jointNote: isJointRoute(r) ? (co === "KMB" ? "只限九巴班次" : "只限城巴班次") : "",
        });
      }
    }
  }
  out.sort(
    (a, b) =>
      Number(Boolean(b.stopHint)) - Number(Boolean(a.stopHint))
      || a.r2No.localeCompare(b.r2No, "en", { numeric: true }),
  );
  return out;
}

// Convenience wrapper for Auto Planner options (opt.legs).
export function journeyBbiOfPlanOption(opt, type = getFareType()) {
  if (!opt || opt.walkOnly || opt.totalFare == null) return null;
  const busLegs = (opt.legs || []).filter((l) => l.kind === "bus");
  if (busLegs.length < 2 || busLegs.some((l) => l.fare == null)) return null;
  return evaluateJourneyBbi(
    busLegs.map((l) => ({ r: l.r, fare: l.fare, dep: l.dep, alightTc: l.alightTc, boardTc: l.boardTc })),
    type,
  );
}

export function netFareOfPlanOption(opt, type = getFareType()) {
  if (!opt) return null;
  if (opt.walkOnly) return 0;
  const bbi = journeyBbiOfPlanOption(opt, type);
  if (bbi) {
    const mtrPart = opt.mtrFaresByType ? (opt.mtrFaresByType[type] ?? opt.mtrFaresByType.adult ?? 0) : 0;
    return Math.round((bbi.netTotal + mtrPart) * 10) / 10;
  }
  return convertedTotalOf(opt);
}

// Reusable BBI discount breakdown bar for Auto Planner & Custom Transfer Planner cards.
export function bbiBadgeHtml(bbi) {
  if (!bbi || !(bbi.totalSaved > 0)) return "";
  const minTime = Math.min(...bbi.applied.map((a) => a.timeMin || 150));
  const jointNotes = [...new Set(bbi.applied.map((a) => a.jointNote).filter(Boolean))];
  const notes = [
    `原價 $${bbi.origTotal.toFixed(1)}`,
    `限 ${minTime} 分鐘內八達通`,
    ...jointNotes,
    ...(bbi.chainCaveat ? ["三程轉乘實際折扣以八達通機為準"] : []),
  ];
  return `<div class="bbi-bar"><span class="tag green">🏷️ 轉乘優惠 -$${bbi.totalSaved.toFixed(1)}</span><span class="dim small">${esc(notes.join(" · "))}</span></div>`;
}
