import { bindAlightButtons } from "../alight.js";
import { getBbiOffersForRoute, loadBbi } from "../bbi.js";
import { PROJECTED_FARE_NOTE } from "../constants.js";
import { clearEtaCache, clocksHtml, computeBusMarks, etaStatusHtml, liveRouteEtas } from "../eta.js";
import {
  bindFareChips,
  boardingFare,
  excludedNote,
  fareChipHtml,
  fareText,
  fareTypeLabel,
  frontFare,
  getFareType,
  sectionalSummary,
} from "../fares.js";
import { bindFavStars, favStarHtml, updateStarButtonVisual } from "../favourites.js";
import { addLocListener, drawMap, getLocStatus, getUserLoc, startLocWatch } from "../map.js";
import { loadNotices, noticeHtml, noticesForRoute, suspendedSeqs } from "../notices.js";
import { roadGeometry } from "../routing.js";
import { isStopServiceEnded, lastEtaHtml, serviceHoursSummary, serviceLabel } from "../services.js";
import { goBack, openBoard, openRoute, registerCleanup, setRefreshTimer, state, triggerRender } from "../state.js";
import { displayStopIdxs, findNearestRouteStop, findReverseRoute, store } from "../store.js";
import { clockOf, coChips, countdownText, esc, freshEtas, isArrivingEta, specialLabel } from "../utils.js";
import { fetchTrafficNews, trafficForStops, trafficHtml } from "../weather.js";
import { footerHtml } from "./about.js";

const LAST_BUS_PASSED_RE = /最後班次已過|尾班車已過|服務時間已過|已過尾班車|不設服務/;

function drawStopCard(r, si, di, displayIdxs, etaResult, highlightSeq, susp, reloc, marks, nowMs, firstLiveSeq) {
  const seq = r.stopIdxs.indexOf(si, di) + 1;
  const s = store.STOPS[si];
  const isTerminusStop = displayIdxs.length > 1 && di === displayIdxs.length - 1;
  const fare = boardingFare(r, seq);
  const prevFare = seq > 1 ? boardingFare(r, seq - 1) : null;
  const isChange = fare != null && prevFare != null && fare !== prevFare;
  const entry = etaResult?.bySeq.get(seq);
  const etas = susp.has(seq) ? [] : freshEtas(entry?.etas || [], nowMs);
  const first = etas[0];
  const longRemark = !first && etaResult?.state === "ok"
    ? (entry?.remark || (isTerminusStop ? null : serviceLabel(r)))
    : null;

  const stop1Passed = LAST_BUS_PASSED_RE.test(etaResult?.bySeq.get(1)?.remark || "");
  const lastBusPassed = !first && (
    (etaResult?.state === "ok" && (
      LAST_BUS_PASSED_RE.test(entry?.remark || "")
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
        <span class="stopname ${first ? "pad-count" : "pad-none"}" style="display:block">${esc(s.nameTc)}${isTerminusStop && first ? `<span class="badge" style="background:var(--border);color:var(--text)">終點站</span>` : ""}${susp.has(seq) ? `<span class="badge suspended">此站暫停使用</span>` : reloc.has(seq) ? `<span class="badge relocated">車站已遷移</span>` : ""}</span>
        <span class="enname pad-count" style="display:block">${esc(s.nameEn)}</span>
        ${fare != null ? `<span class="fareline pad-count" style="display:block">上車 ${fareText(fare, r.route, r.co)}${isChange ? `<span class="mark">分段收費由此站起</span>` : ""}</span>` : ""}
      </button>
      ${longRemark && !susp.has(seq) ? `<div class="small bold warn-text" style="margin-top:3px">${esc(longRemark)}</div>` : ""}
      ${lastEtaHtml(etas, r, seq, seq === 1 ? "開出" : "到站")}
      ${mark ? `<div class="accent bold small" style="margin-top:3px">🚌 ${seq === 1 ? `下一班車在此站開出 · 預計 ${clockOf(mark.eta)}` : (isArrivingEta(mark.eta, nowMs) ? "巴士即將到站" : `巴士正前往此站 · 預計 ${clockOf(mark.eta)} 到站`)}</div>` : ""}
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
  list.innerHTML = displayIdxs.map((si, di) => {
    try {
      return drawStopCard(r, si, di, displayIdxs, etaResult, highlightSeq, susp, reloc, marks, nowMs, firstLiveSeq);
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
    <div style="margin-top:6px"><span class="routeno" style="font-size:28px">${esc(r.route)}</span>${coChips(r.cos)}${r.circular ? `<span class="special" style="background:var(--border);color:var(--text)">循環線</span>` : ""}${specialLabel(r) ? `<span class="special">${specialLabel(r)}</span>` : ""}</div>
    <div class="stopname" style="text-decoration:none;font-size:19px">${esc(r.origTc)} → ${esc(r.destTc)}</div>
    <div class="enname">${esc(r.origEn)} → ${esc(r.destEn)}</div>
    <div class="fareline" style="display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px"><span>${r.fare != null && r.fare > 0 ? `全程車費${ft !== "adult" ? `（${fareTypeLabel()}）` : ""} ${fareText(r.fare, r.route, r.co)}${r.fareHoliday != null && r.fareHoliday > 0 && r.fareHoliday !== r.fare ? `（星期日／公眾假期 ${fareText(r.fareHoliday, r.route, r.co)}）` : ""}${ex ? ` · <span class="warn-text bold">${ex}</span>` : ""}` : r.fareHoliday != null && r.fareHoliday > 0 ? `全程車費（星期日／公眾假期）${fareText(r.fareHoliday, r.route, r.co)}` : "車費不詳"}${r.journeyMin != null ? ` · 全程約 ${r.journeyMin} 分鐘` : " · 全程時間不詳"} · 共 ${displayStopIdxs(r).length} 站</span>${fareChipHtml()}</div>
    <div class="dim" style="font-size:12px;margin-top:2px">${PROJECTED_FARE_NOTE}</div>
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
    </div>
    <div id="neareststopmsg"></div>
    <div id="routemap"></div>
    ${etaStatusHtml("etastatus")}
    <ol id="stoplist" style="list-style:none;margin:8px 0;padding:0"></ol>
    <p class="dim small">即時班次每 45 秒自動更新。🚌 按即時到站時間推算，每部巴士只標示一次，放在佢下一站；圖示並非 GPS 實時位置，實際位置可能相差一站。</p>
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

  const loadRouteEtas = async (silent) => {
    const status = document.getElementById("etastatus");
    if (status && !silent) status.textContent = "載入即時班次中…";
    let res;
    try { res = await liveRouteEtas(r); }
    catch { res = { state: "unavailable", bySeq: new Map() }; }
    if (state.view.name !== "route" || state.view.routeIdx !== r.idx) return;
    lastEtaResult = res;
    drawStopList(r, res, activeHighlightSeq, noticesForRoute(r));
    if (status) {
      status.textContent =
        res.state === "none"
          ? "嶼巴冇即時班次資料，請按上方服務時間（時間表）預早到站。"
          : res.state === "unavailable"
            ? "未能載入即時班次（網絡或營辦商數據暫時未能連接），唔代表冇車。"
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

  let mapShown = false, mapHandle = null;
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
    zone.innerHTML = `<div class="map" id="mapdiv"></div><p class="dim small">載入道路路線中…</p><div class="chips"><button class="btn2" id="resetmap">重設地圖</button></div><p class="dim small">編號圖釘係沿途車站（點圖釘睇站名，再點站名去嗰站班次表）；線沿道路行，攞唔到道路嘅路段用虛線直線。紅色圖釘＝暫停使用，虛線圖釘＝已遷移。</p>`;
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
          <span>${bbiOpen ? "收起 ▴" : "展開 ▾"}</span>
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
  loadNotices().then(() => {
    if (state.view.name !== "route" || state.view.routeIdx !== routeIdx) return;
    const notices = noticesForRoute(r);
    const zone = document.getElementById("routenotices");
    if (zone) zone.innerHTML = notices.map((n) => noticeHtml(n, true)).join("");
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
