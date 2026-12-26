import { bindAlightButtons } from "../alight.js";
import { getBbiOffersForRoute, loadBbi } from "../bbi.js";
import { PROJECTED_FARE_NOTE } from "../constants.js";
import { clearEtaCache, clocksHtml, computeBusMarks, etaStatusHtml, fetchTramNotices, liveRouteEtas } from "../eta.js";
import {
  bindFareChips,
  boardingFare,
  excludedNote,
  fareChipHtml,
  fareText,
  fareTypeLabel,
  frontFare,
  getFareType,
  legFare,
  sectionalSummary,
} from "../fares.js";
import { bindFavStars, favStarHtml, updateStarButtonVisual } from "../favourites.js";
import { addLocListener, drawMap, getLocStatus, getUserLoc, startLocWatch } from "../map.js";
import { loadNotices, noticeHtml, noticesForRoute, suspendedSeqs } from "../notices.js";
import { roadGeometry } from "../routing.js";
import { bindRouteCards } from "../search.js";
import { isStopServiceEnded, lastEtaHtml, serviceHoursSummary, serviceLabel, tramRouteServiceStatus } from "../services.js";
import { goBack, openBoard, openRoute, registerCleanup, setRefreshTimer, state, triggerRender } from "../state.js";
import { displayStopIdxs, findNearestRouteStop, findReverseRoute, getRouteCumDist, store } from "../store.js";
import { clockOf, coChips, countdownText, esc, fmtMin, freshEtas, haversineM, isArrivingEta, specialLabel } from "../utils.js";
import { fetchTrafficNews, trafficForStops, trafficHtml } from "../weather.js";
import { footerHtml } from "./about.js";

const LAST_BUS_PASSED_RE = /最後班次已過|尾班車已過|服務時間已過|已過尾班車|不設服務/;

// #9: Find nearby overnight (N / NA) replacement routes along the same corridor when a daytime route has ended service.
export function findOvernightAlternatives(r, limit = 4) {
  if (!r || /^N[A-Z]?\d/.test(r.routeUp) || r.stopIdxs.length < 2) return [];
  const originStop = store.STOPS[r.stopIdxs[0]];
  const midStop = store.STOPS[r.stopIdxs[Math.floor(r.stopIdxs.length / 2)]];
  const destStop = store.STOPS[r.stopIdxs[r.stopIdxs.length - 1]];
  if (!originStop || !destStop) return [];
  const hits = [];
  const seen = new Set();
  for (const cand of store.ROUTES) {
    if (cand.idx === r.idx || !/^N[A-Z]?\d/.test(cand.routeUp) || cand.stopIdxs.length < 2) continue;
    let bestBoard = null;
    let bestAlight = null;
    for (let i = 0; i < cand.stopIdxs.length; i++) {
      const st = store.STOPS[cand.stopIdxs[i]];
      if (!st?.lat || !st?.lng) continue;
      const dOrig = haversineM(originStop.lat, originStop.lng, st.lat, st.lng);
      const dMid = midStop ? haversineM(midStop.lat, midStop.lng, st.lat, st.lng) : Infinity;
      const dBoard = Math.min(dOrig, dMid);
      if (dBoard <= 500 && (!bestBoard || dBoard < bestBoard.dist)) {
        bestBoard = { seq: i + 1, dist: dBoard, nameTc: st.nameTc };
      }
      const dDest = haversineM(destStop.lat, destStop.lng, st.lat, st.lng);
      if (dDest <= 650 && (!bestAlight || dDest < bestAlight.dist)) {
        bestAlight = { seq: i + 1, dist: dDest, nameTc: st.nameTc };
      }
    }
    if (!bestBoard || !bestAlight || bestBoard.seq >= bestAlight.seq) continue;
    const dedupKey = `${cand.co}|${cand.route}|${cand.destFlatTc}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    hits.push({
      r: cand,
      boardSeq: bestBoard.seq,
      boardNameTc: bestBoard.nameTc,
      alightNameTc: bestAlight.nameTc,
      score: bestBoard.dist + bestAlight.dist,
    });
  }
  return hits.sort((a, b) => a.score - b.score).slice(0, limit);
}

// D: Build live 🚌 map markers (real GPS for MTR Bus; ETA-inferred computeBusMarks for KMB/CTB/NLB)
export function buildRouteBusMarkers(r, etaResult, nowMs = Date.now()) {
  if (!r || !etaResult || etaResult.state !== "ok") return [];
  if (Array.isArray(etaResult.liveGpsBuses) && etaResult.liveGpsBuses.length) {
    return etaResult.liveGpsBuses.map((b) => {
      const stIdx = r.stopIdxs.find((si) => store.STOPS[si]?.stopId === b.stopId);
      const stName = stIdx != null ? store.STOPS[stIdx].nameTc : "";
      return {
        lat: b.lat,
        lng: b.lng,
        gps: true,
        title: `🚌 ${r.route} 實時 GPS 位置${stName ? ` · 正前往「${stName}」` : ""}${b.eta ? `（預計 ${clockOf(b.eta)} 到站）` : ""}`,
      };
    });
  }
  const marks = computeBusMarks(etaResult.bySeq, r.stopIdxs.length, nowMs);
  const out = [];
  for (const [seq, mark] of marks.entries()) {
    const st = store.STOPS[r.stopIdxs[seq - 1]];
    if (!st?.lat || !st?.lng) continue;
    const icon = r.co === "TRAM" ? "🚋" : "🚌";
    const veh = r.co === "TRAM" ? "電車" : "巴士";
    out.push({
      lat: st.lat,
      lng: st.lng,
      gps: false,
      title: `${icon} ${veh}${mark.arriving ? "即將抵達" : "正前往"}第 ${seq} 站「${st.nameTc}」· 預計 ${clockOf(mark.eta)} 到站`,
    });
  }
  return out;
}

// D2: Estimate stop-to-stop ride minutes on a single route using cumulative stop distances
export function estimateRouteRideMin(r, onSeq, offSeq) {
  if (!r || offSeq <= onSeq) return null;
  const totalStops = Math.max(1, r.stopIdxs.length - 1);
  const cum = getRouteCumDist(r.idx);
  const totalDist = cum[cum.length - 1] || 0;
  const segDist = Math.max(0, (cum[offSeq - 1] || 0) - (cum[onSeq - 1] || 0));
  const frac = totalDist > 100 ? segDist / totalDist : (offSeq - onSeq) / totalStops;
  if (r.journeyMin != null && r.journeyMin > 0) {
    return Math.max(1, Math.round(r.journeyMin * frac));
  }
  return Math.max(1, Math.round((segDist / 340) + (offSeq - onSeq) * 0.6));
}

function drawStopCard(r, si, di, displayIdxs, etaResult, highlightSeq, susp, reloc, marks, nowMs, firstLiveSeq, tramSt) {
  const seq = r.stopIdxs.indexOf(si, di) + 1;
  const s = store.STOPS[si];
  const isTerminusStop = displayIdxs.length > 1 && di === displayIdxs.length - 1;
  const fare = boardingFare(r, seq);
  const prevFare = seq > 1 ? boardingFare(r, seq - 1) : null;
  const isChange = fare != null && prevFare != null && fare !== prevFare;
  const entry = etaResult?.bySeq.get(seq);
  const etas = susp.has(seq) ? [] : freshEtas(entry?.etas || [], nowMs);
  const first = etas[0];
  const tramDoneHere = r.src === "tram" && tramSt?.state === "in_transit"
    && etaResult?.state === "ok" && !etaResult.streaming
    && ((firstLiveSeq == null && !etaResult.partial) || (firstLiveSeq != null && seq < firstLiveSeq));
  const tramEndedLabel = tramSt?.firstMin != null ? `尾班車已過（頭班 ${fmtMin(tramSt.firstMin)}）` : "尾班車已過";
  const longRemark = !first && etaResult?.state === "ok"
    ? (entry?.remark || (isTerminusStop ? null : (tramDoneHere ? tramEndedLabel : serviceLabel(r, undefined, seq))))
    : null;

  const stop1Passed = LAST_BUS_PASSED_RE.test(etaResult?.bySeq.get(1)?.remark || "");
  const lastBusPassed = !first && (
    (etaResult?.state === "ok" && (
      LAST_BUS_PASSED_RE.test(entry?.remark || "")
      || LAST_BUS_PASSED_RE.test(longRemark || "")
      || tramDoneHere
      || (stop1Passed && firstLiveSeq != null && seq < firstLiveSeq)
      || (firstLiveSeq == null && isStopServiceEnded(r, seq))
    ))
    || (!etaResult && isStopServiceEnded(r, seq))
  );
  const canSetAlight = seq > 1 && !susp.has(seq) && !lastBusPassed;

  let countdown;
  if (susp.has(seq)) countdown = `<div class="countdown none">此站暫停使用</div>`;
  else if (!etaResult) countdown = `<div class="countdown none">${isTerminusStop ? "終點站" : "載入中…"}</div>`;
  else if (first) countdown = `<div class="countdown">${countdownText(first.eta, nowMs)}</div>`;
  else if (isTerminusStop) countdown = `<div class="countdown none">終點站</div>`;
  else if (etaResult.state === "none") countdown = `<div class="countdown none">未有即時班次資料</div>`;
  else if (etaResult.state === "unavailable") countdown = `<div class="countdown none">未能載入班次</div>`;
  else countdown = `<div class="countdown none">暫無班次</div>`;

  const g = store.groupByStopIdx.get(si);
  const mark = susp.has(seq) ? null : marks.get(seq);
  return `<li class="card" id="route-stop-${seq}" ${highlightSeq === seq ? 'style="outline:2px solid var(--accent)"' : ""}>
    <div class="stopflex">${favStarHtml({ id: `route-stop|${r.idx}|${g ? g.idx : si}`, kind: "route-stop", routeIdx: r.idx, route: r.route, co: r.co, destTc: r.destTc, groupIdx: g ? g.idx : null, stopNameTc: s.nameTc, seq })}<span class="seq">${di + 1}</span><div class="stopmain">
      <button class="tapblock" data-stopgroup="${g ? g.idx : ""}" aria-label="查看車站 ${esc(s.nameTc)} 的即時班次">
        <span class="stopname ${first ? "pad-count" : "pad-none"}" style="display:block">${esc(s.nameTc)}${r.src === "tram" && s.stopId ? `<span class="tramcode" title="電車站編號">${esc(s.stopId)}</span>` : ""}${isTerminusStop && first ? `<span class="badge" style="background:var(--border);color:var(--text)">終點站</span>` : ""}${susp.has(seq) ? `<span class="badge suspended">此站暫停使用</span>` : reloc.has(seq) ? `<span class="badge relocated">車站已遷移</span>` : ""}</span>
        <span class="enname pad-count" style="display:block">${esc(s.nameEn)}</span>
        ${fare != null ? `<span class="fareline pad-count" style="display:block">${r.src === "tram" ? "劃一" : "上車"} ${fareText(fare, r.route, r.co)}${isChange ? `<span class="mark">分段收費由此站起</span>` : ""}</span>` : ""}
      </button>
      ${longRemark && !susp.has(seq) ? `<div class="small bold warn-text" style="margin-top:3px">${esc(longRemark)}</div>` : ""}
      ${lastEtaHtml(etas, r, seq, seq === 1 ? "開出" : "到站")}
      ${mark ? `<div class="accent bold small" style="margin-top:3px">${r.co === "TRAM" ? "🚋" : "🚌"} ${seq === 1 ? `下一班車在此站開出 · 預計 ${clockOf(mark.eta)}` : (isArrivingEta(mark.eta, nowMs) ? `${r.co === "TRAM" ? "電車" : "巴士"}即將到站` : `${r.co === "TRAM" ? "電車" : "巴士"}正前往此站 · 預計 ${clockOf(mark.eta)} 到站`)}</div>` : ""}
    </div></div>
    ${first ? `<div style="padding-left:82px">${clocksHtml(etas, r, seq)}</div>` : ""}
    ${canSetAlight ? `<div style="display:flex;align-items:center;justify-content:flex-end;margin-top:8px"><button type="button" class="btn2" data-alight="${r.idx}|${seq}" aria-label="喺${esc(s.nameTc)}落車提醒">落車提醒</button></div>` : ""}
    ${countdown}
  </li>`;
}

function drawStopList(r, etaResult, highlightSeq, notices) {
  const list = document.getElementById("stoplist");
  if (!list) return;
  const nowMs = Date.now();
  const susp = suspendedSeqs(notices || []);
  const reloc = new Set((notices || []).filter((n) => n.kind === "relocated" && n.status === "active").flatMap((n) => n.stopSeqs));
  const marks = etaResult?.state === "ok" ? computeBusMarks(etaResult.bySeq, r.stopIdxs.length, nowMs) : new Map();
  const displayIdxs = displayStopIdxs(r);
  let firstLiveSeq = null;
  if (etaResult?.state === "ok") {
    for (let i = 0; i < displayIdxs.length; i++) {
      const sq = r.stopIdxs.indexOf(displayIdxs[i], i) + 1;
      if (freshEtas(etaResult.bySeq.get(sq)?.etas || [], nowMs).length > 0) {
        firstLiveSeq = sq;
        break;
      }
    }
  }
  const tramSt = r.src === "tram" ? tramRouteServiceStatus(r) : null;
  list.innerHTML = displayIdxs.map((si, di) => {
    try {
      return drawStopCard(r, si, di, displayIdxs, etaResult, highlightSeq, susp, reloc, marks, nowMs, firstLiveSeq, tramSt);
    } catch (err) {
      console.error(err);
      const s = store.STOPS[si];
      return `<li class="card"><span class="stopname" style="text-decoration:none">${esc(s?.nameTc || "車站")}</span><span class="enname" style="display:block">${esc(s?.nameEn || "")}</span></li>`;
    }
  }).join("");
  list.querySelectorAll("[data-stopgroup]").forEach((b) => {
    b.addEventListener("click", () => {
      if (b.dataset.stopgroup !== "") openBoard(+b.dataset.stopgroup, "返回路線", true);
    });
  });
  // Update star buttons in-place without rebuilding the entire stop list DOM
  bindFavStars(list, (fav, added, btn) => updateStarButtonVisual(btn, fav, added));
  bindAlightButtons(list);
}

export async function renderRouteDetail($app, routeIdx, highlightSeq, backLabel) {
  const r = store.ROUTES[routeIdx];
  if (!r) throw new Error("route not found: " + routeIdx);
  const reverse = findReverseRoute(r);
  const ff = frontFare(r);
  const changes = sectionalSummary(r);
  const svcText = serviceHoursSummary(r.services);
  const ft = getFareType();
  const ex = excludedNote(r.route, r.co);

  $app.innerHTML = `
    <button class="accent bold" id="back">← ${esc(backLabel || "返回")}</button>
    <div style="margin-top:6px"><span class="routeno" style="font-size:28px">${esc(r.route)}</span>${r.co === "TRAM" ? `<span class="co co-TRAM">${r.bound === "E" ? "東行" : "西行"}</span>` : coChips(r.cos)}${r.circular ? `<span class="special" style="background:var(--border);color:var(--text)">循環線</span>` : ""}${specialLabel(r) ? `<span class="special">${specialLabel(r)}</span>` : ""}</div>
    <div class="stopname" style="text-decoration:none;font-size:19px">${esc(r.origTc)} → ${esc(r.destTc)}</div>
    <div class="enname">${esc(r.origEn)} → ${esc(r.destEn)}</div>
    <div class="fareline" style="display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px"><span>${r.fare != null && r.fare > 0 ? `${r.src === "tram" ? "劃一車費" : "全程車費"}${ft !== "adult" ? `（${fareTypeLabel()}）` : ""} ${fareText(r.fare, r.route, r.co)}${r.fareHoliday != null && r.fareHoliday > 0 && r.fareHoliday !== r.fare ? `（星期日／公眾假期 ${fareText(r.fareHoliday, r.route, r.co)}）` : ""}${ex ? ` · <span class="warn-text bold">${ex}</span>` : ""}` : r.fareHoliday != null && r.fareHoliday > 0 ? `全程車費（星期日／公眾假期）${fareText(r.fareHoliday, r.route, r.co)}` : "車費不詳"}${r.journeyMin != null ? ` · 全程約 ${r.journeyMin} 分鐘` : " · 全程時間不詳"} · 共 ${displayStopIdxs(r).length} 站</span>${fareChipHtml()}</div>
    <div class="dim" style="font-size:12px;margin-top:2px">${r.src === "tram" ? "劃一收費，落車付款（成人 $3.3 · 小童 $1.6 · 65歲或以上長者 $1.5；60–64歲樂悠咭 $2.0）" : PROJECTED_FARE_NOTE}</div>
    ${r.specialNoteTc ? `<div class="small bold warn-text">${esc(r.specialNoteTc)}</div>` : ""}
    ${svcText ? `<div class="dim small">服務時間（總站開出）：${esc(svcText)}</div>` : ""}
    ${changes.length ? `<div class="small" style="margin-top:4px"><span class="bold">分段收費：</span>${esc(changes.join(" · "))}</div>` : ""}
    ${ff ? `<div class="small" style="margin-top:2px"><span class="bold">前段收費：</span>由${esc(r.origTc)}上車，喺${esc(ff.untilTc)}或之前落車 ${fareText(ff.fare, r.route, r.co)}（需落車再拍卡）</div>` : ""}
    <div id="routebbi"></div>
    <div id="routenotices"></div>
    <div id="routetraffic"></div>
    <div class="chips">
      ${reverse ? `<button class="btn2" id="rev">⇅ 往 ${esc(reverse.destTc)}</button>` : ""}
      <button class="btn2" id="mapbtn" aria-expanded="false">在地圖查看路線</button>
      <button class="btn2" id="neareststopbtn" aria-label="跳去最近我嘅車站">📍 最近車站</button>
      ${r.stopIdxs.length >= 2 ? `<button type="button" class="btn2" id="ridepreviewbtn" aria-expanded="false">📏 車程／車費預覽</button>` : ""}
    </div>
    <div id="neareststopmsg"></div>
    <div id="ridepreviewzone"></div>
    <div id="routemap"></div>
    <div id="routestale"></div>
    <div id="routenight"></div>
    ${etaStatusHtml("etastatus")}
    <ol id="stoplist" style="list-style:none;margin:8px 0;padding:0"></ol>
    <p class="dim small">即時班次每 45 秒自動更新。${r.src === "tram" ? "🚋 按即時到站時間推算，每部電車只標示一次，放在佢下一站；圖示並非 GPS 實時位置，實際位置可能相差一站。" : "🚌 按即時到站時間推算，每部巴士只標示一次，放在佢下一站；圖示並非 GPS 實時位置，實際位置可能相差一站。"}</p>
    ${footerHtml()}`;

  document.getElementById("back").addEventListener("click", goBack);
  bindFareChips(triggerRender);
  if (reverse) document.getElementById("rev").addEventListener("click", () => openRoute(reverse.idx, null, backLabel, true));

  let partialRetryTimer = null;
  let lastEtaResult = null;
  let activeHighlightSeq = highlightSeq || null;
  let removeNearestLoc = null;
  registerCleanup(() => {
    if (partialRetryTimer) clearTimeout(partialRetryTimer);
    if (removeNearestLoc) { removeNearestLoc(); removeNearestLoc = null; }
  });

  const formatDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} 公里` : `${Math.round(m)} 米`);
  const scrollToRouteStop = (seq) => {
    const targetId = `route-stop-${seq}`;
    const list = document.getElementById("stoplist");
    if (list) {
      list.querySelectorAll("li.card").forEach((li) => {
        li.style.outline = li.id === targetId ? "2px solid var(--accent)" : "";
      });
    }
    const doScroll = () => {
      const cardEl = document.getElementById(targetId);
      if (!cardEl) return;
      if (typeof cardEl.getBoundingClientRect === "function" && typeof window.scrollTo === "function") {
        const rect = cardEl.getBoundingClientRect();
        const vh = window.innerHeight || 667;
        const targetTop = Math.max(0, Math.round(rect.top + (window.scrollY || 0) - Math.max(24, (vh - rect.height) / 3)));
        try { window.scrollTo({ top: targetTop, behavior: "smooth" }); }
        catch { window.scrollTo(0, targetTop); }
      } else if (typeof cardEl.scrollIntoView === "function") {
        cardEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(doScroll));
    } else {
      doScroll();
    }
  };
  const jumpToNearestStop = () => {
    const msg = document.getElementById("neareststopmsg");
    const status = getLocStatus();
    const loc = getUserLoc();
    if (status === "denied") {
      if (msg) msg.innerHTML = `<p class="dim small" role="status">未有開啟定位，未能搵最近車站。請喺瀏覽器／電話設定允許定位後再試。</p>`;
      return true;
    }
    if (status === "unavailable") {
      if (msg) msg.innerHTML = `<p class="dim small" role="status">此裝置未能提供定位，未能搵最近車站。</p>`;
      return true;
    }
    if (!loc || status !== "ok") {
      if (msg) msg.innerHTML = `<p class="dim small" role="status">正在取得你的位置…</p>`;
      return false;
    }
    const best = findNearestRouteStop(r, loc.lat, loc.lng);
    if (!best) return true;
    activeHighlightSeq = best.seq;
    if (!document.getElementById(`route-stop-${best.seq}`)) {
      drawStopList(r, lastEtaResult, activeHighlightSeq, noticesForRoute(r));
    }
    if (msg) {
      msg.innerHTML = `<p class="small bold accent" role="status" style="margin:6px 0"><button type="button" id="neareststopjump" class="accent bold small" style="text-align:left;min-height:0;padding:2px 0;text-decoration:underline">📍 最近車站：第 ${best.di + 1} 站「${esc(best.stop.nameTc)}」（約 ${formatDist(best.dist)}）</button></p>`;
      document.getElementById("neareststopjump")?.addEventListener("click", () => scrollToRouteStop(best.seq));
    }
    scrollToRouteStop(best.seq);
    return true;
  };

  document.getElementById("neareststopbtn")?.addEventListener("click", () => {
    startLocWatch();
    if (jumpToNearestStop()) return;
    if (removeNearestLoc) { removeNearestLoc(); removeNearestLoc = null; }
    removeNearestLoc = addLocListener(() => {
      if (state.view.name !== "route" || state.view.routeIdx !== routeIdx) {
        if (removeNearestLoc) { removeNearestLoc(); removeNearestLoc = null; }
        return;
      }
      if (jumpToNearestStop() && removeNearestLoc) {
        removeNearestLoc();
        removeNearestLoc = null;
      }
    });
  });

  let mapShown = false, mapHandle = null;
  const syncMapBuses = () => {
    if (mapShown && mapHandle && lastEtaResult?.state === "ok") {
      mapHandle.setBusMarkers(buildRouteBusMarkers(r, lastEtaResult, Date.now()));
    }
  };

  // D2: Stop-to-stop ride preview (sectional fare + ride duration + estimated arrival clock)
  let previewOpen = false;
  let previewOnSeq = Math.min(Math.max(1, activeHighlightSeq || 1), Math.max(1, r.stopIdxs.length - 1));
  let previewOffSeq = r.stopIdxs.length;
  const renderRidePreview = () => {
    const zone = document.getElementById("ridepreviewzone");
    if (!zone) return;
    if (!previewOpen || r.stopIdxs.length < 2) { zone.innerHTML = ""; return; }
    if (previewOffSeq <= previewOnSeq) previewOffSeq = Math.min(r.stopIdxs.length, previewOnSeq + 1);
    const rideMin = estimateRouteRideMin(r, previewOnSeq, previewOffSeq);
    const fareObj = legFare(r, previewOnSeq, previewOffSeq);
    const fareStr = fareObj?.fare != null ? fareText(fareObj.fare, r.route, r.co) : "車費不詳";
    const stopsDiff = previewOffSeq - previewOnSeq;
    const nextBoardEta = freshEtas(lastEtaResult?.bySeq?.get(previewOnSeq)?.etas || [], Date.now())[0];
    const baseMs = nextBoardEta ? Date.parse(nextBoardEta.eta) : Date.now();
    const arrClock = rideMin != null ? clockOf(new Date(baseMs + rideMin * 60000)) : "";
    zone.innerHTML = `<div class="ridepreview" id="ridepreview">
      <div class="bold small accent" style="margin-bottom:6px">📏 站對站車程及車費預覽</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <label class="dim small">上車站<select id="pv-on" class="fullselect" style="margin-top:4px">${r.stopIdxs.slice(0, -1).map((si, i) => `<option value="${i + 1}" ${previewOnSeq === i + 1 ? "selected" : ""}>${i + 1}. ${esc(store.STOPS[si].nameTc)}</option>`).join("")}</select></label>
        <label class="dim small">落車站<select id="pv-off" class="fullselect" style="margin-top:4px">${r.stopIdxs.map((si, i) => i + 1 > previewOnSeq ? `<option value="${i + 1}" ${previewOffSeq === i + 1 ? "selected" : ""}>${i + 1}. ${esc(store.STOPS[si].nameTc)}</option>` : "").join("")}</select></label>
      </div>
      <p class="bold" style="margin:8px 0 2px">${esc(fareStr)}（${fareTypeLabel()}）· 約 ${rideMin ?? "—"} 分鐘（${stopsDiff} 站）${arrClock ? ` · 預計 ${arrClock} 到站` : ""}</p>
      <p class="dim small" style="margin:0">${nextBoardEta ? `按上車站下一班車（${clockOf(nextBoardEta.eta)}）推算。` : "按現時起計車程估算。"}</p>
    </div>`;
    document.getElementById("pv-on")?.addEventListener("change", (ev) => {
      previewOnSeq = +ev.target.value;
      renderRidePreview();
    });
    document.getElementById("pv-off")?.addEventListener("change", (ev) => {
      previewOffSeq = +ev.target.value;
      renderRidePreview();
    });
  };
  document.getElementById("ridepreviewbtn")?.addEventListener("click", (ev) => {
    previewOpen = !previewOpen;
    ev.currentTarget.classList.toggle("on", previewOpen);
    ev.currentTarget.setAttribute("aria-expanded", String(previewOpen));
    renderRidePreview();
  });

  // #9: Render overnight (N / NA) alternatives when a daytime route has ended service
  const renderNightSuggestions = (etaRes) => {
    const zone = document.getElementById("routenight");
    if (!zone) return;
    const nowMs = Date.now();
    const anyLive = etaRes?.state === "ok" && [...etaRes.bySeq.values()].some((v) => freshEtas(v?.etas || [], nowMs).length > 0);
    const stop1Passed = LAST_BUS_PASSED_RE.test(etaRes?.bySeq?.get(1)?.remark || "");
    const tramSt = r.src === "tram" ? tramRouteServiceStatus(r) : null;
    const tramLiveEnded = r.src === "tram" && etaRes?.state === "ok" && !etaRes.partial && !etaRes.streaming
      && !anyLive && (tramSt?.state === "in_transit" || tramSt?.state === "ended");
    const ended = !anyLive && (stop1Passed || tramLiveEnded || isStopServiceEnded(r, 1));
    if (!ended) { zone.innerHTML = ""; return; }
    const alts = findOvernightAlternatives(r, 4);
    if (!alts.length) {
      zone.innerHTML = tramLiveEnded
        ? `<div class="nightbox" id="nightalts"><div class="bold small" style="color:#a5b4fc">🌙 此方向已無行駛中班次（可點按任何車站查看經過該站的其他方向電車）</div></div>`
        : "";
      return;
    }
    zone.innerHTML = `<div class="nightbox" id="nightalts">
      <div class="bold small" style="color:#a5b4fc;margin-bottom:6px">🌙 尾班車已過 · 同走廊通宵路線建議</div>
      <div style="display:flex;flex-direction:column;gap:6px">
        ${alts.map((a) => `<button type="button" class="tapblock" data-route="${a.r.idx}" data-seq="${a.boardSeq}" style="padding:6px 0;border-top:1px solid var(--border)"><span class="routeno" style="font-size:16px">${esc(a.r.route)}</span>${coChips(a.r.cos)} <span class="bold small">往${esc(a.r.destTc)}</span><span class="dim small" style="display:block">可於「${esc(a.boardNameTc)}」上車 →「${esc(a.alightNameTc)}」附近落車</span></button>`).join("")}
      </div>
    </div>`;
    bindRouteCards(zone, "返回路線");
  };

  const loadRouteEtas = async (silent) => {
    const status = document.getElementById("etastatus");
    if (status && !silent) status.textContent = "載入即時班次中…";
    const loc = getUserLoc();
    const nearBest = !activeHighlightSeq && loc && getLocStatus() === "ok" ? findNearestRouteStop(r, loc.lat, loc.lng) : null;
    const prioritySeq = activeHighlightSeq || nearBest?.seq || 1;
    let res;
    try {
      res = await liveRouteEtas(r, {
        prioritySeq,
        onProgress: (prog) => {
          if (state.view.name !== "route" || state.view.routeIdx !== r.idx) return;
          lastEtaResult = prog;
          drawStopList(r, prog, activeHighlightSeq, noticesForRoute(r));
          syncMapBuses();
          if (status && !silent) status.textContent = "已優先載入附近車站班次，其餘車站載入中…";
        },
      });
    } catch {
      res = { state: "unavailable", bySeq: new Map() };
    }
    if (state.view.name !== "route" || state.view.routeIdx !== r.idx) return;
    lastEtaResult = res;
    drawStopList(r, res, activeHighlightSeq, noticesForRoute(r));
    syncMapBuses();
    if (previewOpen) renderRidePreview();
    renderNightSuggestions(res);

    const staleZone = document.getElementById("routestale");
    if (staleZone) {
      staleZone.innerHTML = res.stale
        ? `<div class="stalebar" role="status">📡 訊號較弱，暫時未能連接營辦商 · 暫用 <strong>${res.staleMin} 分鐘前</strong> 估算（恢復網絡後將自動更新）。</div>`
        : "";
    }
    if (status) {
      status.textContent =
        res.state === "none"
          ? "未有即時班次資料，請按上方服務時間（時間表）預早到站。"
          : res.state === "unavailable"
            ? "未能載入即時班次（網絡或營辦商數據暫時未能連接），唔代表冇車。"
            : res.stale
              ? `暫用 ${res.staleMin} 分鐘前估算（訊號較弱）`
              : res.partial
                ? `部分車站班次載入較慢，暫時未顯示（${clockOf(new Date())}）；10 秒後自動更新，唔代表冇車。`
                : `即時班次已更新（${clockOf(new Date())}）`;
    }
    if (res.partial) {
      clearTimeout(partialRetryTimer);
      partialRetryTimer = setTimeout(() => {
        if (state.view.name === "route" && state.view.routeIdx === r.idx) loadRouteEtas(true);
      }, 10000);
    }
  };

  document.getElementById("refreshbtn").addEventListener("click", () => { clearEtaCache(); loadRouteEtas(false); });

  document.getElementById("mapbtn").addEventListener("click", async (e) => {
    mapShown = !mapShown;
    e.target.textContent = mapShown ? "收起地圖" : "在地圖查看路線";
    e.target.setAttribute("aria-expanded", String(mapShown));
    const zone = document.getElementById("routemap");
    if (!mapShown) {
      if (mapHandle) { mapHandle.dispose(); mapHandle = null; }
      zone.innerHTML = "";
      return;
    }
    zone.innerHTML = `<div class="map" id="mapdiv"></div><p class="dim small">載入道路路線中…</p><div class="chips"><button class="btn2" id="resetmap">重設地圖</button></div><p class="dim small">編號圖釘係沿途車站；🚌 圖釘係實時巴士位置（${r.src === "mtrb" ? "港鐵巴士實時 GPS" : "按即時到站時間推算，每 45 秒更新"}）。紅色圖釘＝暫停使用，虛線圖釘＝已遷移。</p>`;
    const notices = noticesForRoute(r);
    const susp = suspendedSeqs(notices);
    const reloc = new Set(notices.filter((n) => n.kind === "relocated" && n.status === "active").flatMap((n) => n.stopSeqs));
    const points = r.stopIdxs.map((si, i) => ({
      lat: store.STOPS[si].lat,
      lng: store.STOPS[si].lng,
      label: String(i + 1),
      title: store.STOPS[si].nameTc,
      kind: susp.has(i + 1) ? "suspended" : reloc.has(i + 1) ? "relocated" : null,
      groupIdx: store.groupByStopIdx.get(si)?.idx,
    }));
    const segments = await roadGeometry(points);
    if (!mapShown || state.view.name !== "route" || state.view.routeIdx !== routeIdx) return;
    const lines = segments.map((s) => ({ path: s.path, color: "#ffb000", dashed: s.basis === "straight" }));
    if (mapHandle) mapHandle.dispose();
    mapHandle = drawMap("mapdiv", points, lines);
    syncMapBuses();
    zone.querySelector("p.dim")?.remove();
    document.getElementById("resetmap")?.addEventListener("click", () => mapHandle?.refit());
    const mapEl = document.getElementById("mapdiv");
    mapEl?.addEventListener("click", (ev) => {
      const pin = ev.target.closest(".pin");
      if (!pin) return;
      const seq = parseInt(pin.textContent, 10);
      const g = Number.isFinite(seq) ? store.groupByStopIdx.get(r.stopIdxs[seq - 1]) : null;
      if (g) setTimeout(() => openBoard(g.idx, "返回路線", true), 350);
    });
  });

  try { drawStopList(r, null, activeHighlightSeq, []); } catch (err) { console.error(err); }
  loadRouteEtas(false);
  loadBbi().then(() => {
    if (state.view.name !== "route" || state.view.routeIdx !== routeIdx) return;
    const offers = getBbiOffersForRoute(r);
    const zone = document.getElementById("routebbi");
    if (!zone || !offers.length) return;
    const uniqueRoutes = new Set(offers.map((o) => o.r2No)).size;
    let bbiOpen = false;
    let bbiFilter = "";
    const renderBbi = () => {
      const q = bbiFilter.trim().toUpperCase();
      const filtered = q
        ? offers.filter((o) => o.r2No.includes(q) || o.r2DestTc.includes(q) || o.stopHint.includes(q))
        : offers;
      zone.innerHTML = `<div class="bbi-panel">
        <button type="button" id="routebbibtn" class="bold small accent" style="width:100%;text-align:left;min-height:36px;display:flex;justify-content:space-between;align-items:center" aria-expanded="${bbiOpen}">
          <span>🏷️ 轉乘優惠（涵蓋 ${uniqueRoutes} 條路線 · 八達通）</span>
          <span style="white-space:nowrap;flex-shrink:0">${bbiOpen ? "收起 ▴" : "展開 ▾"}</span>
        </button>
        ${bbiOpen ? `
          <input type="search" id="routebbifilter" value="${esc(bbiFilter)}" placeholder="篩選轉乘路線或轉車站（例如 89D、40X）" aria-label="篩選轉乘優惠路線" style="width:100%;margin-top:6px;padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:var(--surface2)">
          <div class="bbi-list">
            ${filtered.slice(0, 60).map((o) => `<div class="bbi-row">
              <span class="bold accent">${esc(o.r2No)}</span>
              ${o.r2DestTc ? `<span>往 ${esc(o.r2DestTc)}</span>` : ""}
              <span class="tag green" style="margin:0">${esc(o.labelTc)}</span>
              <span class="dim">${esc(o.stopHint || "任何接駁站")} · 限 ${o.timeMin} 分鐘${o.jointNote ? ` · ${esc(o.jointNote)}` : ""}</span>
            </div>`).join("") || `<p class="dim small" style="margin:6px 0">搵唔到符合「${esc(bbiFilter)}」嘅轉乘優惠。</p>`}
            ${filtered.length > 60 ? `<p class="dim small" style="margin:6px 0">尚有 ${filtered.length - 60} 項優惠，請輸入路線編號篩選。</p>` : ""}
          </div>
        ` : ""}
      </div>`;
      document.getElementById("routebbibtn")?.addEventListener("click", () => {
        bbiOpen = !bbiOpen;
        renderBbi();
      });
      const inp = document.getElementById("routebbifilter");
      if (inp) {
        inp.addEventListener("input", (e) => {
          bbiFilter = e.target.value;
          const pos = e.target.selectionStart;
          renderBbi();
          const nextInp = document.getElementById("routebbifilter");
          if (nextInp) { nextInp.focus(); try { nextInp.setSelectionRange(pos, pos); } catch { /* ignore */ } }
        });
      }
    };
    renderBbi();
  });
  loadNotices().then(async () => {
    if (state.view.name !== "route" || state.view.routeIdx !== routeIdx) return;
    const notices = noticesForRoute(r);
    const zone = document.getElementById("routenotices");
    let extraTramHtml = "";
    if (r.co === "TRAM") {
      const tramNotices = await fetchTramNotices().catch(() => []);
      if (state.view.name !== "route" || state.view.routeIdx !== routeIdx) return;
      extraTramHtml = (tramNotices || [])
        .map((tn) => {
          const title = String(tn?.t_chinese_title || tn?.english_title || "電車服務通告").trim();
          const body = String(tn?.t_chinese_content || tn?.english_content || "").trim();
          return `<div class="notice diversion" role="alert"><div class="bold small">🚋 ${esc(title)}</div>${body ? `<div class="small" style="margin-top:3px">${esc(body.slice(0, 180))}</div>` : ""}</div>`;
        })
        .join("");
    }
    if (zone) zone.innerHTML = extraTramHtml + notices.map((n) => noticeHtml(n, true)).join("");
    if (notices.length) drawStopList(r, lastEtaResult, activeHighlightSeq, notices);
  });
  fetchTrafficNews()
    .then((items) => {
      if (state.view.name !== "route" || state.view.routeIdx !== routeIdx) return;
      const alerts = trafficForStops(items, r.stopIdxs.map((si) => store.STOPS[si].nameTc)).slice(0, 3);
      const zone = document.getElementById("routetraffic");
      if (zone) zone.innerHTML = trafficHtml(alerts);
    })
    .catch(() => {});

  setRefreshTimer(() => {
    if (state.view.name === "route" && state.view.routeIdx === routeIdx) loadRouteEtas(true);
  }, 45000);
}
