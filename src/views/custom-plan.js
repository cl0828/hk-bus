// Custom Transfer Planner UI (行程規劃 → 自訂轉車)
import { bindAlightButtons } from "../alight.js";
import { bbiBadgeHtml, evaluateJourneyBbi } from "../bbi.js";
import {
  computeCustomTransfer,
  connectingRoutesAtGroup,
  downstreamGroupsForRoutes,
  interchangeCandidatesAfter,
  leg1AlternativeRoutes,
  MAX_CUSTOM_LEG_ROUTES,
} from "../custom-planner.js";
import { clearEtaCache } from "../eta.js";
import { bindFareChips, fareChipRowHtml } from "../fares.js";
import { noticeHtml } from "../notices.js";
import { defaultPlanTime } from "../planner.js";
import { bindLiveSearch, bindRouteCards, searchFieldHtml, searchRoutes } from "../search.js";
import { peakBanner, peakInputLabel, peakNowBanner } from "../services.js";
import { setRefreshTimer, state, triggerRender } from "../state.js";
import { store } from "../store.js";
import { clockOf, coChips, esc, parseHktDateTimeLocal } from "../utils.js";
import { districtRainAt, fetchWeather, getWeatherCache, signalBannerHtml, thermalBannerHtml, trafficHtml } from "../weather.js";
import { footerHtml } from "./about.js";

function basisTag(basis) {
  return basis === "live" ? "即時班次" : "時間表預估";
}

function optionBbiSummary(opt, trip, meta) {
  const r1 = trip.r1 || meta.r1;
  const legs = [
    { r: r1, fare: opt.fare1?.fare, dep: trip.dep1, alightTc: meta.ic1NameTc, boardTc: trip.board1NameTc || meta.board1NameTc },
    { r: opt.leg2?.r, fare: opt.leg2?.fare?.fare, dep: opt.leg2?.dep, alightTc: opt.leg3 ? meta.ic2NameTc : (meta.finalAlightNameTc || ""), boardTc: meta.ic1NameTc },
    ...(opt.leg3 ? [{ r: opt.leg3.r, fare: opt.leg3.fare?.fare, dep: opt.leg3.dep, alightTc: meta.finalAlightNameTc || "", boardTc: meta.ic2NameTc }] : []),
  ];
  if (legs.some((l) => !l.r || l.fare == null)) return null;
  return evaluateJourneyBbi(legs);
}

function customWeatherHtml() {
  const cp = state.customPlan;
  const r1 = cp.leg1RouteIdx != null ? store.ROUTES[cp.leg1RouteIdx] : null;
  const cards = [];
  if (r1 && cp.leg1BoardSeq) {
    const st = store.STOPS[r1.stopIdxs[cp.leg1BoardSeq - 1]];
    if (st) cards.push({ role: "起點", nameTc: st.nameTc, lat: st.lat, lng: st.lng });
  }
  if (cp.interchange1GroupIdx != null) {
    const g1 = store.GROUPS[cp.interchange1GroupIdx];
    if (g1) cards.push({ role: cp.useLeg3 ? "轉車站 1" : "轉車站", nameTc: g1.nameTc, lat: g1.lat, lng: g1.lng });
  }
  if (cp.useLeg3 && cp.interchange2GroupIdx != null) {
    const g2 = store.GROUPS[cp.interchange2GroupIdx];
    if (g2) cards.push({ role: "轉車站 2", nameTc: g2.nameTc, lat: g2.lat, lng: g2.lng });
  }
  if (cp.alightGroupIdx != null) {
    const gf = store.GROUPS[cp.alightGroupIdx];
    if (gf) cards.push({ role: "目的地", nameTc: gf.nameTc, lat: gf.lat, lng: gf.lng });
  }
  if (!getWeatherCache()) {
    fetchWeather()
      .then(() => {
        const z = document.getElementById("customweather");
        if (z && state.tab === "plan" && state.planSubMode === "custom") z.innerHTML = customWeatherHtml();
      })
      .catch(() => {});
  }
  const wData = getWeatherCache()?.data;
  const signalHtml = signalBannerHtml(wData) + thermalBannerHtml(wData);
  if (!cards.length) return signalHtml;
  return `${signalHtml}<div aria-label="沿途天氣（起點、轉車站、目的地）" style="margin:14px 0"><p class="small bold" style="margin:0">🌦️ 沿途天氣（天文台地區雨量）</p>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px">
    ${cards.map((c) => {
      const r = districtRainAt(c.lat, c.lng);
      return `<div class="card" style="margin:0;padding:10px 12px"><p class="dim small bold" style="margin:0">${esc(c.role)}</p>
        <p class="bold" style="margin:2px 0;overflow-wrap:anywhere">${esc(c.nameTc)} ${r ? r.icon : ""}</p>
        <p class="dim small" style="margin:0">${r ? `${esc(r.district)} · ${esc(r.label)}` : "天氣資料載入中／未能取得"}</p></div>`;
    }).join("")}
    </div><p class="dim small">雨量係天文台地區數據，唔係逐個車站；轉車時可參考轉車站雨勢。</p></div>`;
}

function customTripCardHtml(trip, meta) {
  const r1 = trip.r1 || meta.r1;
  const board1NameTc = trip.board1NameTc || meta.board1NameTc;
  const best = trip.best;

  if (!best) {
    return `<div class="card">
      ${trip.isLast1 ? `<div style="margin-bottom:4px"><span class="tag red">尾班車 · 錯過就冇車</span></div>` : ""}
      <div class="planhead">
        <span class="times"><span class="routeno" style="font-size:20px">${esc(r1.route)}</span> ${clockOf(trip.dep1)} 開出</span>
      </div>
      <p class="dim small" style="margin:4px 0">${esc(board1NameTc)} 上車（${basisTag(trip.basis1)}）${trip.board1WalkM > 0 ? ` · 步行約 ${trip.board1WalkM} 米` : ""} → 預計 ${clockOf(trip.arr1)} 到「${esc(meta.ic1NameTc)}」（車程約 ${trip.ride1} 分鐘）</p>
      <p class="small warn-text bold" style="margin:6px 0 0">到達「${esc(meta.ic1NameTc)}」後 2 小時內暫無已選路線可接駁（可能已過尾班車或當日無服務）。</p>
    </div>`;
  }

  const bestBbi = optionBbiSummary(best, trip, meta);
  const fareVal = bestBbi ? bestBbi.netTotal : null;
  const bestRouteChain = best.leg3
    ? `${r1.route} → ${best.leg2.r.route} → ${best.leg3.r.route}`
    : `${r1.route} → ${best.leg2.r.route}`;

  const leg2WaitBadge = best.leg2.tight
    ? `<span class="tag amber">⚠️ 轉車緊迫 · 等約 ${best.leg2.waitMin} 分鐘</span>`
    : `<span class="tag green">等約 ${best.leg2.waitMin} 分鐘</span>`;
  const leg3WaitBadge = best.leg3
    ? (best.leg3.tight
        ? `<span class="tag amber">⚠️ 第 2 次轉車緊迫 · 等約 ${best.leg3.waitMin} 分鐘</span>`
        : `<span class="tag green">第 2 次轉車等約 ${best.leg3.waitMin} 分鐘</span>`)
    : "";

  const topTags = [];
  if (trip.isOverallBest) {
    topTags.push(`<span class="tag accent">🏆 整體最佳${trip.overallBestReason ? ` · ${esc(trip.overallBestReason)}` : ""}</span>`);
  }
  if (trip.isLast1) topTags.push(`<span class="tag red">尾班車 · 錯過就冇車</span>`);
  if (best.late) topTags.push(`<span class="tag red">未能準時到達</span>`);

  const backupLineHtml = (leg) => {
    if (leg.isLast) {
      return `<div class="small red-text bold" style="margin-top:3px">⚠️ 此班為尾班車，此路線今日已無下一班車</div>`;
    }
    if (!leg.backup) return "";
    const diffMin = Math.max(1, Math.round((leg.backup.dep.getTime() - leg.dep.getTime()) / 60000));
    return `<div class="dim small" style="margin-top:3px">後備下一班 ${esc(leg.r.route)}：${clockOf(leg.backup.dep)} 開出（遲 ${diffMin} 分鐘${leg.backup.isLast ? " · 尾班車" : ""}）</div>`;
  };

  return `<div class="card">
    ${topTags.length ? `<div style="margin-bottom:4px">${topTags.join("")}</div>` : ""}
    <div class="planhead">
      <span class="times">${clockOf(trip.dep1)}${best.arrFinal ? ` → ${clockOf(best.arrFinal)}` : ""}</span>
      ${fareVal != null ? `<span class="fare">$${fareVal.toFixed(1)}</span>` : ""}
    </div>
    <p class="small" style="margin:4px 0">
      <button data-route="${r1.idx}" style="min-height:0"><span class="routeno" style="font-size:16px">${esc(r1.route)}</span></button>${coChips(r1.cos)}
      <span class="dim">${clockOf(trip.dep1)} 由「${esc(board1NameTc)}」開出（${basisTag(trip.basis1)}${trip.rmk1 ? ` · ${esc(trip.rmk1)}` : ""}）${trip.board1WalkM > 0 ? ` · 🚶 步行約 ${trip.board1WalkM} 米去上車` : ""}</span>
      <span class="dim" style="display:block">預計 ${clockOf(trip.arr1)} 到達「${esc(meta.ic1NameTc)}」（車程約 ${trip.ride1} 分鐘）${trip.alight1Seq ? ` <button type="button" class="btn2 alight-mini" data-alight="${r1.idx}|${trip.alight1Seq}" aria-label="設定 ${esc(r1.route)} 喺${esc(meta.ic1NameTc)}落車提醒">落車提醒</button>` : ""}</span>
      ${trip.isLast1 ? `<span class="red-text bold" style="display:block">⚠️ 此班 ${esc(r1.route)} 為尾班車，今日已無下一班車</span>` : ""}
    </p>

    <div class="custom-best">
      <div style="margin-bottom:4px"><span class="bold accent">🏆 最佳接駁：${esc(bestRouteChain)}</span></div>
      <div class="leg" style="margin:6px 0">
        <div>
          <button data-route="${best.leg2.r.idx}" style="min-height:0"><span class="routeno" style="font-size:17px">${esc(best.leg2.r.route)}</span></button>${coChips(best.leg2.r.cos)}
          <span class="bold">${clockOf(best.leg2.dep)} 開出</span>
          <span class="dim small">（${basisTag(best.leg2.basis)}${best.leg2.rmk ? ` · ${esc(best.leg2.rmk)}` : ""}）</span>
        </div>
        <div style="margin-top:4px">${leg2WaitBadge}${best.leg2.isLast ? `<span class="tag red">尾班車 · 錯過就冇車</span>` : ""}${best.leg2.walkM > 0 ? `<span class="tag">🚶 步行轉乘約 ${best.leg2.walkM} 米（${best.leg2.walkMin} 分鐘）</span>` : `<span class="tag">同站轉車</span>`}</div>
        ${backupLineHtml(best.leg2)}
        <div class="dim small" style="margin-top:3px">往 ${esc(best.leg2.r.destTc)}${best.leg2.arr ? ` · 預計 ${clockOf(best.leg2.arr)} 到「${esc(meta.ic2NameTc)}」（車程約 ${best.leg2.rideMin} 分鐘）` : best.arrFinal && !best.leg3 ? ` · 預計 ${clockOf(best.arrFinal)} 到「${esc(meta.finalAlightNameTc)}」（車程約 ${best.leg2.rideMin} 分鐘）` : ""}${best.leg2.alightSeq ? ` <button type="button" class="btn2 alight-mini" data-alight="${best.leg2.r.idx}|${best.leg2.alightSeq}" aria-label="設定 ${esc(best.leg2.r.route)} 喺${esc(best.leg3 ? meta.ic2NameTc : (meta.finalAlightNameTc || ""))}落車提醒">落車提醒</button>` : ""}</div>
      </div>
      ${best.leg3 ? `<div class="leg" style="margin:8px 0 2px;border-left-color:#38bdf8">
        <div>
          <button data-route="${best.leg3.r.idx}" style="min-height:0"><span class="routeno" style="font-size:17px">${esc(best.leg3.r.route)}</span></button>${coChips(best.leg3.r.cos)}
          <span class="bold">${clockOf(best.leg3.dep)} 開出</span>
          <span class="dim small">（${basisTag(best.leg3.basis)}${best.leg3.rmk ? ` · ${esc(best.leg3.rmk)}` : ""}）</span>
        </div>
        <div style="margin-top:4px">${leg3WaitBadge}${best.leg3.isLast ? `<span class="tag red">尾班車 · 錯過就冇車</span>` : ""}${best.leg3.walkM > 0 ? `<span class="tag">🚶 步行轉乘約 ${best.leg3.walkM} 米（${best.leg3.walkMin} 分鐘）</span>` : `<span class="tag">同站轉車</span>`}</div>
        ${backupLineHtml(best.leg3)}
        <div class="dim small" style="margin-top:3px">往 ${esc(best.leg3.r.destTc)}${best.arrFinal ? ` · 預計 ${clockOf(best.arrFinal)} 到「${esc(meta.finalAlightNameTc)}」（車程約 ${best.leg3.rideMin} 分鐘）` : ""}${best.leg3.alightSeq ? ` <button type="button" class="btn2 alight-mini" data-alight="${best.leg3.r.idx}|${best.leg3.alightSeq}" aria-label="設定 ${esc(best.leg3.r.route)} 喺${esc(meta.finalAlightNameTc || "")}落車提醒">落車提醒</button>` : ""}</div>
      </div>` : ""}
      ${best.totalMin != null ? `<p class="small bold" style="margin:6px 0 0">全程合共約 ${best.totalMin} 分鐘（轉車總計等約 ${best.totalWaitMin} 分鐘）</p>` : ""}
      ${bestBbi && bestBbi.totalSaved > 0
        ? bbiBadgeHtml(bestBbi)
        : best.bbiNote
          ? `<p class="dim small" style="margin:4px 0 0">同公司轉乘可能享有巴士轉乘優惠（BBI），實際折扣以營辦商公布為準。</p>`
          : ""}
    </div>

    ${trip.alternatives.length ? `<div class="custom-alts">
      <p class="dim small bold" style="margin:0 0 4px">其他已選候選路線</p>
      ${trip.alternatives.map((alt) => {
        const label = alt.leg3 ? `${alt.leg2.r.route} → ${alt.leg3.r.route}` : alt.leg2.r.route;
        const altBbi = optionBbiSummary(alt, trip, meta);
        const fAlt = altBbi ? altBbi.netTotal : null;
        return `<div class="custom-alt-row">
          <span class="bold accent">${esc(label)}</span>
          <span>${clockOf(alt.leg2.dep)} 開出${alt.leg3 ? ` → ${clockOf(alt.leg3.dep)}` : ""}</span>
          <span class="dim">等約 ${alt.totalWaitMin} 分鐘</span>
          ${alt.arrFinal ? `<span class="dim">→ ${clockOf(alt.arrFinal)} 到</span>` : ""}
          ${fAlt != null ? `<span class="dim">$${fAlt.toFixed(1)}${altBbi?.totalSaved > 0 ? `（已減 $${altBbi.totalSaved.toFixed(1)}）` : ""}</span>` : ""}
        </div>`;
      }).join("")}
    </div>` : ""}
  </div>`;
}

function customResultsHtml() {
  const cp = state.customPlan;
  if (cp.pending) {
    return `<p class="dim small" style="text-align:center" role="status">正在查詢即時班次及計算轉車時間…</p>`;
  }
  if (cp.error) return `<p class="err" role="alert">${esc(cp.error)}</p>`;
  if (!cp.result) return "";
  if (cp.result.error) return `<p class="err" role="alert">${esc(cp.result.error)}</p>`;
  if (cp.result.messageTc) return `<p class="card bold" role="status">${esc(cp.result.messageTc)}</p>`;
  return `
    ${fareChipRowHtml()}
    ${cp.result.trafficAlerts?.length ? trafficHtml(cp.result.trafficAlerts) : ""}
    ${cp.result.noticeWarnings?.length ? cp.result.noticeWarnings.map((n) => noticeHtml(n, true)).join("") : ""}
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin:6px 0">
      <span class="dim small">已計算（${clockOf(new Date(cp.result.evaluatedAt))}）${cp.mode === "now" ? " · 每 30 秒自動更新" : ""}</span>
      <button type="button" class="refreshbtn" id="customrefresh" aria-label="重新計算轉車班次">↻ 重新整理</button>
    </div>
    ${cp.result.trips.map((t) => customTripCardHtml(t, cp.result.meta)).join("")}
    <p class="dim small">車程時間按運輸署資料及站距估算（繁忙時段調高約 18%），接駁班次優先採用即時到站時間，較後時段以時間表估算。</p>`;
}

export async function runCustomPlan(silent = false) {
  const cp = state.customPlan;
  const ready = cp.leg1RouteIdx != null
    && cp.leg1BoardSeq != null
    && cp.interchange1GroupIdx != null
    && cp.leg2RouteIdxs.length > 0
    && (!cp.useLeg3 || (cp.interchange2GroupIdx != null && cp.leg3RouteIdxs.length > 0));
  if (!ready) {
    cp.result = null;
    cp.error = "";
    const z = document.getElementById("customresults");
    if (z) z.innerHTML = "";
    return;
  }
  if (cp.mode !== "now") {
    const when = parseHktDateTimeLocal(cp.timeVal);
    if (Number.isNaN(when.getTime())) {
      cp.error = "時間格式不正確，請重新選擇時間。";
      updateCustomResultsZone();
      return;
    }
  }
  const seq = ++cp.runSeq;
  cp.error = "";
  if (!silent) {
    cp.pending = true;
    updateCustomResultsZone();
  }
  try {
    const res = await computeCustomTransfer(cp);
    if (seq !== cp.runSeq) return;
    cp.result = res;
  } catch (err) {
    console.error(err);
    if (seq === cp.runSeq) cp.error = "計算失敗，請稍後再試。";
  } finally {
    if (seq === cp.runSeq) {
      cp.pending = false;
      updateCustomResultsZone();
    }
  }
}

function updateCustomResultsZone() {
  const z = document.getElementById("customresults");
  if (!z) return;
  z.innerHTML = customResultsHtml();
  bindFareChips(() => updateCustomResultsZone());
  bindRouteCards(z, "返回自訂轉車");
  bindAlightButtons(z);
  document.getElementById("customrefresh")?.addEventListener("click", () => { clearEtaCache(); runCustomPlan(false); });
}

function connectingPickerListHtml(groupIdx, selectedIdxs, excludeRouteNos, query, legNum) {
  if (groupIdx == null) return "";
  const all = connectingRoutesAtGroup(groupIdx, excludeRouteNos, query);
  const selectedSet = new Set(selectedIdxs);
  const visible = all.filter((x) => !selectedSet.has(x.routeIdx)).slice(0, query.trim() ? 16 : 10);
  if (!visible.length) {
    return query.trim()
      ? `<p class="dim small">此轉車站搵唔到符合「${esc(query)}」嘅路線。</p>`
      : `<p class="dim small">已無其他可選路線。</p>`;
  }
  const maxReached = selectedIdxs.length >= MAX_CUSTOM_LEG_ROUTES;
  return `${!query.trim() ? `<p class="dim small" style="margin:4px 0">此轉車站可接駁路線（點按加入，最多 ${MAX_CUSTOM_LEG_ROUTES} 條，可上下捲動）：</p>` : ""}
    <div class="picklist picklist-scroll">${visible.map((x) => `<button type="button" data-addleg="${legNum}" data-ri="${x.routeIdx}" ${maxReached ? "disabled" : ""} style="${maxReached ? "opacity:.45" : ""}">
      <span class="routeno" style="font-size:17px">${esc(x.r.route)}</span>${coChips(x.r.cos)}
      <span class="bold">往 ${esc(x.r.destTc)}</span>
      ${x.viaTc ? `<span class="accent small bold"> · 經 ${esc(x.viaTc)}</span>` : ""}
      ${x.walkM > 0 ? `<span class="dim small" style="display:block">🚶 需步行約 ${x.walkM} 米轉乘</span>` : ""}
    </button>`).join("")}</div>`;
}

function leg1ExtraPickerListHtml(cp, ic1NameTc) {
  if (cp.leg1RouteIdx == null || !cp.leg1BoardSeq || cp.interchange1GroupIdx == null) return "";
  const totalSelected = 1 + cp.leg1ExtraRouteIdxs.length;
  const maxReached = totalSelected >= MAX_CUSTOM_LEG_ROUTES;
  const alts = leg1AlternativeRoutes(cp.leg1RouteIdx, cp.leg1BoardSeq, cp.interchange1GroupIdx, cp.leg1ExtraRouteIdxs, cp.leg1ExtraQuery);
  if (!alts.length) {
    return cp.leg1ExtraQuery.trim()
      ? `<p class="dim small">搵唔到同時經上車站同「${esc(ic1NameTc)}」且符合「${esc(cp.leg1ExtraQuery)}」嘅路線。</p>`
      : "";
  }
  const visible = alts.slice(0, cp.leg1ExtraQuery.trim() ? 12 : 8);
  return `<div class="chips" style="margin:6px 0 2px">${visible.map((x) => `<button type="button" class="chip" data-addleg="1" data-ri="${x.routeIdx}" ${maxReached ? "disabled" : ""} style="${maxReached ? "opacity:.45" : ""}">+ ${esc(x.r.route)} <span class="dim small">${x.walkM > 0 ? `(${x.walkM}米)` : `往${esc(x.r.destTc)}`}</span></button>`).join("")}</div>`;
}

export function renderCustomPlan($app, subModeToggleHtml) {
  const cp = state.customPlan;
  if (!cp.timeVal) cp.timeVal = defaultPlanTime();

  const r1 = cp.leg1RouteIdx != null ? store.ROUTES[cp.leg1RouteIdx] : null;
  const leg1Extras = cp.leg1ExtraRouteIdxs.map((i) => store.ROUTES[i]).filter(Boolean);
  const leg1AllRouteNos = r1 ? [r1.route, ...leg1Extras.map((x) => x.route)] : [];
  const leg1Hits = !r1 && cp.leg1Query.trim() ? searchRoutes(cp.leg1Query).slice(0, 12) : [];
  const ic1Cands = r1 && cp.leg1BoardSeq ? interchangeCandidatesAfter(r1.idx, cp.leg1BoardSeq) : { hubs: [], all: [] };
  const ic1Group = cp.interchange1GroupIdx != null ? store.GROUPS[cp.interchange1GroupIdx] : null;
  const leg1AltPreview = r1 && cp.leg1BoardSeq && ic1Group
    ? leg1AlternativeRoutes(r1.idx, cp.leg1BoardSeq, cp.interchange1GroupIdx, cp.leg1ExtraRouteIdxs, "")
    : [];

  const leg2Routes = cp.leg2RouteIdxs.map((i) => store.ROUTES[i]).filter(Boolean);
  const ic2Cands = cp.useLeg3 && ic1Group && leg2Routes.length
    ? downstreamGroupsForRoutes(cp.leg2RouteIdxs, cp.interchange1GroupIdx)
    : { hubs: [], all: [] };
  const ic2Group = cp.interchange2GroupIdx != null ? store.GROUPS[cp.interchange2GroupIdx] : null;
  const leg3Routes = cp.leg3RouteIdxs.map((i) => store.ROUTES[i]).filter(Boolean);

  // Optional final alighting stop list based on last active leg
  const finalLegIdxs = cp.useLeg3 ? cp.leg3RouteIdxs : cp.leg2RouteIdxs;
  const lastIcGroupIdx = cp.useLeg3 ? cp.interchange2GroupIdx : cp.interchange1GroupIdx;
  const finalAlightCands = finalLegIdxs.length && lastIcGroupIdx != null
    ? downstreamGroupsForRoutes(finalLegIdxs, lastIcGroupIdx)
    : { hubs: [], all: [] };
  const alightGroup = cp.alightGroupIdx != null ? store.GROUPS[cp.alightGroupIdx] : null;
  const destStepNum = cp.useLeg3 ? 6 : 4;

  const crumbParts = [];
  if (r1) {
    const leg1Label = leg1AllRouteNos.join("/");
    crumbParts.push(`<span class="bold">${esc(leg1Label)}</span>`);
    crumbParts.push(ic1Group ? `<span>${esc(ic1Group.nameTc)}</span>` : `<span class="step-pending">揀轉車站 1</span>`);
    if (ic1Group) {
      crumbParts.push(leg2Routes.length ? `<span class="bold">${esc(leg2Routes.map((x) => x.route).join("/"))}</span>` : `<span class="step-pending">揀第 2 程</span>`);
    }
    if (cp.useLeg3 && ic1Group && leg2Routes.length) {
      crumbParts.push(ic2Group ? `<span>${esc(ic2Group.nameTc)}</span>` : `<span class="step-pending">揀轉車站 2</span>`);
      if (ic2Group) {
        crumbParts.push(leg3Routes.length ? `<span class="bold">${esc(leg3Routes.map((x) => x.route).join("/"))}</span>` : `<span class="step-pending">揀第 3 程</span>`);
      }
    }
    if (leg2Routes.length) {
      crumbParts.push(alightGroup ? `<span class="accent bold">${esc(alightGroup.nameTc)}</span>` : `<span class="dim">任何目的地</span>`);
    }
  }

  const isReady = Boolean(
    r1
    && cp.leg1BoardSeq
    && ic1Group
    && leg2Routes.length
    && (!cp.useLeg3 || (ic2Group && leg3Routes.length)),
  );
  if (!isReady) cp.collapsed = false;
  const timeModeSummary = cp.mode === "now"
    ? "現在出發"
    : `${cp.mode === "leave" ? "出發時間" : "到達時間"} ${String(cp.timeVal || "").replace("T", " ")}`;

  const peakLabel = cp.mode === "now" ? null : peakInputLabel(cp.timeVal);
  const peakHeading = peakLabel ? `${cp.mode === "leave" ? "出發時間" : "到達時間"} ${peakLabel} 屬繁忙時段` : null;

  const setupCardsHtml = `
    <div class="card">
      <div class="dim small bold">1. 第 1 程候選路線及上車站${r1 ? `（已選 ${1 + leg1Extras.length}/${MAX_CUSTOM_LEG_ROUTES}）` : ""}</div>
      ${r1 ? `
        <div style="display:flex;align-items:center;gap:10px;margin:6px 0">
          <div style="flex:1;min-width:0">
            <span class="routeno" style="font-size:20px">${esc(r1.route)}</span>${coChips(r1.cos)}
            <div class="bold small">${esc(r1.origTc)} → ${esc(r1.destTc)}</div>
          </div>
          <button type="button" class="btn2" id="c-leg1-clear">更改</button>
        </div>
        <label class="dim small bold" for="c-board1" style="display:block;margin-top:8px">上車站</label>
        <select id="c-board1" class="fullselect" aria-label="選擇第 1 程上車站">
          ${r1.stopIdxs.slice(0, -1).map((si, i) => `<option value="${i + 1}" ${cp.leg1BoardSeq === i + 1 ? "selected" : ""}>${i + 1}. ${esc(store.STOPS[si].nameTc)}</option>`).join("")}
        </select>
        ${ic1Group ? `
          <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border)">
            <div class="dim small bold">其他同站去「${esc(ic1Group.nameTc)}」嘅第 1 程候選路線（可多選 ${1 + leg1Extras.length}/${MAX_CUSTOM_LEG_ROUTES}）</div>
            ${leg1Extras.length ? `<div class="route-pills">${leg1Extras.map((r) => `<button type="button" class="route-pill" data-rmleg="1" data-ri="${r.idx}" aria-label="移除頭程 ${esc(r.route)}">${esc(r.route)} <span class="dim small" style="font-weight:400">往${esc(r.destTc)}</span> <span class="x">✕</span></button>`).join("")}</div>` : ""}
            ${1 + leg1Extras.length < MAX_CUSTOM_LEG_ROUTES ? (
              leg1AltPreview.length ? `
                ${leg1AltPreview.length > 6 ? `<div class="searchrow" style="margin:6px 0 4px">${searchFieldHtml("c-leg1x-q", "篩選其他第 1 程路線", cp.leg1ExtraQuery, "篩選其他第 1 程路線")}</div>` : ""}
                <div id="c-leg1x-list">${leg1ExtraPickerListHtml(cp, ic1Group.nameTc)}</div>
              ` : `<p class="dim small" style="margin:4px 0 0">此上車站暫無其他同往「${esc(ic1Group.nameTc)}」嘅路線。</p>`
            ) : `<p class="dim small" style="margin:6px 0 0">第 1 程已揀滿 ${MAX_CUSTOM_LEG_ROUTES} 條候選路線；點標籤可移除。</p>`}
          </div>
        ` : `<p class="dim small" style="margin:6px 0 0">揀好下面轉車站後，可在此加選其他同往該轉車站嘅第 1 程路線。</p>`}
      ` : `
        <div class="searchrow" style="margin:8px 0 0">${searchFieldHtml("c-leg1-q", "輸入第 1 程路線（例如 89C、43X）", cp.leg1Query, "搜尋第 1 程路線")}</div>
        <div id="c-leg1-list" class="picklist">${leg1Hits.map((x) => `<button type="button" data-pickleg1="${x.idx}"><span class="routeno" style="font-size:17px">${esc(x.route)}</span>${coChips(x.cos)} <span class="bold">${esc(x.origTc)} → ${esc(x.destTc)}</span></button>`).join("")}</div>
      `}
    </div>

    ${r1 && cp.leg1BoardSeq ? `<div class="card">
      <div class="dim small bold">2. 轉車站 1（${esc(r1.route)} 沿途落車轉乘）</div>
      ${ic1Cands.hubs.length ? `<div class="chips" style="margin:8px 0 4px">${ic1Cands.hubs.slice(0, 6).map((h) => `<button type="button" class="chip" data-pickic1="${h.groupIdx}" style="${cp.interchange1GroupIdx === h.groupIdx ? "border-color:var(--accent);color:var(--accent)" : ""}">${esc(h.nameTc)}</button>`).join("")}</div>` : ""}
      <select id="c-ic1" class="fullselect" aria-label="選擇轉車站 1">
        <option value="">— 請選擇轉車站 —</option>
        ${ic1Cands.all.map((s) => `<option value="${s.groupIdx}" ${cp.interchange1GroupIdx === s.groupIdx ? "selected" : ""}>${s.seq}. ${esc(s.nameTc)}${s.isHub ? " ★" : ""}</option>`).join("")}
      </select>
    </div>` : ""}

    ${ic1Group ? `<div class="card">
      <div class="dim small bold">3. 第 2 程候選路線（喺「${esc(ic1Group.nameTc)}」轉車，可多選 ${leg2Routes.length}/${MAX_CUSTOM_LEG_ROUTES}）</div>
      ${leg2Routes.length ? `<div class="route-pills">${leg2Routes.map((r) => `<button type="button" class="route-pill" data-rmleg="2" data-ri="${r.idx}" aria-label="移除 ${esc(r.route)}">${esc(r.route)} <span class="dim small" style="font-weight:400">往${esc(r.destTc)}</span> <span class="x">✕</span></button>`).join("")}</div>` : ""}
      ${leg2Routes.length < MAX_CUSTOM_LEG_ROUTES ? `
        <div class="searchrow" style="margin:8px 0 4px">${searchFieldHtml("c-leg2-q", "打路線或目的地（如 89D、74X、藍田）", cp.leg2Query, "搜尋第 2 程路線")}</div>
        <div id="c-leg2-list">${connectingPickerListHtml(cp.interchange1GroupIdx, cp.leg2RouteIdxs, leg1AllRouteNos, cp.leg2Query, 2)}</div>
      ` : `<p class="dim small" style="margin:6px 0 0">已揀滿 ${MAX_CUSTOM_LEG_ROUTES} 條候選路線；點標籤可移除。</p>`}
    </div>` : ""}

    ${ic1Group && leg2Routes.length ? `<div style="margin:10px 0">
      <button type="button" class="btn2" id="c-toggle-leg3">${cp.useLeg3 ? "✕ 移除第 3 程轉乘（改回 2 程）" : "+ 加入第 3 程轉乘（轉車兩次）"}</button>
    </div>` : ""}

    ${cp.useLeg3 && ic1Group && leg2Routes.length ? `<div class="card">
      <div class="dim small bold">4. 轉車站 2（第 2 程落車轉第 3 程）</div>
      ${ic2Cands.hubs.length ? `<div class="chips" style="margin:8px 0 4px">${ic2Cands.hubs.slice(0, 6).map((h) => `<button type="button" class="chip" data-pickic2="${h.groupIdx}" style="${cp.interchange2GroupIdx === h.groupIdx ? "border-color:var(--accent);color:var(--accent)" : ""}">${esc(h.nameTc)} (${h.routeNos.join("/")})</button>`).join("")}</div>` : ""}
      <select id="c-ic2" class="fullselect" aria-label="選擇轉車站 2">
        <option value="">— 請選擇第 2 個轉車站 —</option>
        ${ic2Cands.all.slice(0, 80).map((s) => `<option value="${s.groupIdx}" ${cp.interchange2GroupIdx === s.groupIdx ? "selected" : ""}>${esc(s.nameTc)}（${esc(s.routeNos.join("／"))}）</option>`).join("")}
      </select>
    </div>` : ""}

    ${cp.useLeg3 && ic2Group ? `<div class="card">
      <div class="dim small bold">5. 第 3 程候選路線（喺「${esc(ic2Group.nameTc)}」轉車，可多選 ${leg3Routes.length}/${MAX_CUSTOM_LEG_ROUTES}）</div>
      ${leg3Routes.length ? `<div class="route-pills">${leg3Routes.map((r) => `<button type="button" class="route-pill" data-rmleg="3" data-ri="${r.idx}" aria-label="移除 ${esc(r.route)}">${esc(r.route)} <span class="dim small" style="font-weight:400">往${esc(r.destTc)}</span> <span class="x">✕</span></button>`).join("")}</div>` : ""}
      ${leg3Routes.length < MAX_CUSTOM_LEG_ROUTES ? `
        <div class="searchrow" style="margin:8px 0 4px">${searchFieldHtml("c-leg3-q", "打第 3 程路線或目的地", cp.leg3Query, "搜尋第 3 程路線")}</div>
        <div id="c-leg3-list">${connectingPickerListHtml(cp.interchange2GroupIdx, cp.leg3RouteIdxs, [...leg1AllRouteNos, ...leg2Routes.map((x) => x.route)], cp.leg3Query, 3)}</div>
      ` : `<p class="dim small" style="margin:6px 0 0">已揀滿 ${MAX_CUSTOM_LEG_ROUTES} 條候選路線；點標籤可移除。</p>`}
    </div>` : ""}

    ${ic1Group && leg2Routes.length ? `<div class="card">
      <label class="dim small bold" for="c-alight">${destStepNum}. 目的地／最終落車站（可選 — 揀埋就會計預計到達時間同分段車費）</label>
      ${finalAlightCands.all.length ? `
        ${finalAlightCands.hubs.length ? `<div class="chips" style="margin:8px 0 4px">${finalAlightCands.hubs.slice(0, 6).map((h) => `<button type="button" class="chip" data-pickalight="${h.groupIdx}" style="${cp.alightGroupIdx === h.groupIdx ? "border-color:var(--accent);color:var(--accent)" : ""}">${esc(h.nameTc)}</button>`).join("")}</div>` : ""}
        <select id="c-alight" class="fullselect" aria-label="選擇目的地或落車站（可選）">
          <option value="">唔限（只計轉車站接駁及等車時間）</option>
          ${finalAlightCands.all.slice(0, 100).map((s) => `<option value="${s.groupIdx}" ${cp.alightGroupIdx === s.groupIdx ? "selected" : ""}>${esc(s.nameTc)}${finalLegIdxs.length > 1 ? `（${esc(s.routeNos.join("／"))}）` : ""}</option>`).join("")}
        </select>
      ` : `<p class="dim small" style="margin:6px 0 0">${cp.useLeg3 ? (!ic2Group ? "請先喺第 4 步揀轉車站 2，再於第 5 步揀第 3 程路線，即可喺呢度揀最終目的地。" : "請先喺第 5 步揀最少 1 條第 3 程路線，即可喺呢度揀最終目的地。") : "請先揀第 2 程路線。"}</p>`}
    </div>` : ""}

    <div class="seg seg3" role="group" aria-label="出發時間方式">
      ${[["now", "現在出發"], ["leave", "出發時間"], ["arrive", "到達時間"]].map(([m, label]) =>
        `<button data-ctimemode="${m}" class="${cp.mode === m ? "on" : ""}" aria-pressed="${cp.mode === m}">${label}</button>`).join("")}
    </div>
    ${cp.mode !== "now" ? `<input type="datetime-local" id="c-plantime" value="${esc(cp.timeVal)}" aria-label="${cp.mode === "leave" ? "出發時間" : "到達時間"}">` : ""}
    ${isReady ? `<div style="text-align:right;margin:4px 0 2px"><button type="button" class="btn2 accent" data-togglecollapse="1">▲ 收起設定，集中睇班次</button></div>` : ""}`;

  $app.innerHTML = `
    ${peakNowBanner()}
    ${subModeToggleHtml}
    <h2>自訂轉車時間計算</h2>
    ${cp.collapsed ? `
      <div class="card" style="border:1px solid var(--accent);padding:12px 14px">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px">
          <div style="flex:1;min-width:0">
            <div class="small" style="line-height:1.55">${crumbParts.join(` <span class="dim">→</span> `)}</div>
            <div class="dim small" style="margin-top:4px">${esc(store.STOPS[r1.stopIdxs[cp.leg1BoardSeq - 1]].nameTc)} 上車 · ${esc(timeModeSummary)}</div>
          </div>
          <button type="button" class="btn2 accent" data-togglecollapse="1" style="flex:none">✎ 修改設定</button>
        </div>
      </div>
    ` : `
      <p class="dim small">自選第 1／2／3 程候選路線（每程最多揀 ${MAX_CUSTOM_LEG_ROUTES} 條）同轉車站，系統會自動比較所有組合嘅即時班次，話你知搭邊班車、轉車等幾耐。</p>
      ${crumbParts.length ? `<div class="custom-crumb" aria-label="已選轉車步驟"><div style="flex:1;min-width:0">${crumbParts.join(` <span class="dim">→</span> `)}</div>${isReady ? `<button type="button" class="accent bold small" data-togglecollapse="1" style="min-height:32px;padding:0 6px;flex:none">▲ 收起</button>` : ""}</div>` : ""}
      ${setupCardsHtml}
    `}
    ${peakHeading ? peakBanner(peakHeading, true) : ""}

    <div id="customweather">${customWeatherHtml()}</div>
    <div id="customresults">${customResultsHtml()}</div>
    ${footerHtml()}`;

  // Bind Leg 1 picker
  if (!r1) {
    const bindLeg1Buttons = () => {
      document.getElementById("c-leg1-list")?.querySelectorAll("[data-pickleg1]").forEach((b) => {
        b.addEventListener("click", () => {
          cp.leg1RouteIdx = +b.dataset.pickleg1;
          cp.leg1ExtraRouteIdxs = [];
          cp.leg1ExtraQuery = "";
          cp.leg1BoardSeq = 1;
          cp.interchange1GroupIdx = null;
          cp.leg2RouteIdxs = [];
          cp.leg2Query = "";
          cp.useLeg3 = false;
          cp.interchange2GroupIdx = null;
          cp.leg3RouteIdxs = [];
          cp.leg3Query = "";
          cp.alightGroupIdx = null;
          cp.result = null;
          triggerRender();
        });
      });
    };
    const inp1 = document.getElementById("c-leg1-q");
    if (inp1) {
      bindLiveSearch(inp1, (val) => {
        cp.leg1Query = val;
        const zone = document.getElementById("c-leg1-list");
        if (zone) {
          const hits = val.trim() ? searchRoutes(val).slice(0, 12) : [];
          zone.innerHTML = hits.map((x) => `<button type="button" data-pickleg1="${x.idx}"><span class="routeno" style="font-size:17px">${esc(x.route)}</span>${coChips(x.cos)} <span class="bold">${esc(x.origTc)} → ${esc(x.destTc)}</span></button>`).join("");
          bindLeg1Buttons();
        }
      });
    }
    bindLeg1Buttons();
  } else {
    document.getElementById("c-leg1-clear")?.addEventListener("click", () => {
      cp.leg1RouteIdx = null;
      cp.leg1ExtraRouteIdxs = [];
      cp.leg1ExtraQuery = "";
      cp.leg1BoardSeq = null;
      cp.interchange1GroupIdx = null;
      cp.leg2RouteIdxs = [];
      cp.useLeg3 = false;
      cp.interchange2GroupIdx = null;
      cp.leg3RouteIdxs = [];
      cp.alightGroupIdx = null;
      cp.result = null;
      triggerRender();
    });
    document.getElementById("c-board1")?.addEventListener("change", (e) => {
      cp.leg1BoardSeq = +e.target.value;
      cp.leg1ExtraRouteIdxs = [];
      cp.leg1ExtraQuery = "";
      const validIc1 = interchangeCandidatesAfter(r1.idx, cp.leg1BoardSeq).all.some((x) => x.groupIdx === cp.interchange1GroupIdx);
      if (!validIc1) {
        cp.interchange1GroupIdx = null;
        cp.leg2RouteIdxs = [];
        cp.interchange2GroupIdx = null;
        cp.leg3RouteIdxs = [];
        cp.alightGroupIdx = null;
        cp.result = null;
      }
      triggerRender();
      runCustomPlan(false);
    });
  }

  // Bind Interchange 1
  const setIc1 = (gi) => {
    cp.interchange1GroupIdx = gi;
    cp.leg1ExtraRouteIdxs = [];
    cp.leg1ExtraQuery = "";
    cp.leg2RouteIdxs = [];
    cp.leg2Query = "";
    cp.interchange2GroupIdx = null;
    cp.leg3RouteIdxs = [];
    cp.leg3Query = "";
    cp.alightGroupIdx = null;
    cp.result = null;
    triggerRender();
  };
  $app.querySelectorAll("[data-pickic1]").forEach((b) => b.addEventListener("click", () => setIc1(+b.dataset.pickic1)));
  document.getElementById("c-ic1")?.addEventListener("change", (e) => setIc1(e.target.value ? +e.target.value : null));

  // Bind Leg 1 extra + Leg 2 & Leg 3 multi-route pickers
  const bindAddLegButtons = (zone, legNum) => {
    zone?.querySelectorAll(`[data-addleg="${legNum}"]`).forEach((b) => {
      b.addEventListener("click", () => {
        const ri = +b.dataset.ri;
        if (legNum === 1) {
          if (1 + cp.leg1ExtraRouteIdxs.length >= MAX_CUSTOM_LEG_ROUTES || ri === cp.leg1RouteIdx || cp.leg1ExtraRouteIdxs.includes(ri)) return;
          cp.leg1ExtraRouteIdxs.push(ri);
          cp.leg1ExtraQuery = "";
        } else {
          const arr = legNum === 2 ? cp.leg2RouteIdxs : cp.leg3RouteIdxs;
          if (arr.length >= MAX_CUSTOM_LEG_ROUTES || arr.includes(ri)) return;
          arr.push(ri);
          if (legNum === 2) cp.leg2Query = "";
          else cp.leg3Query = "";
        }
        triggerRender();
        runCustomPlan(false);
      });
    });
  };
  $app.querySelectorAll("[data-rmleg]").forEach((b) => {
    b.addEventListener("click", () => {
      const legNum = +b.dataset.rmleg;
      const ri = +b.dataset.ri;
      if (legNum === 1) {
        cp.leg1ExtraRouteIdxs = cp.leg1ExtraRouteIdxs.filter((x) => x !== ri);
      } else if (legNum === 2) {
        cp.leg2RouteIdxs = cp.leg2RouteIdxs.filter((x) => x !== ri);
        if (!cp.leg2RouteIdxs.length) { cp.interchange2GroupIdx = null; cp.leg3RouteIdxs = []; cp.alightGroupIdx = null; }
      } else {
        cp.leg3RouteIdxs = cp.leg3RouteIdxs.filter((x) => x !== ri);
        if (!cp.leg3RouteIdxs.length) cp.alightGroupIdx = null;
      }
      cp.result = null;
      triggerRender();
      runCustomPlan(false);
    });
  });

  const inp1x = document.getElementById("c-leg1x-q");
  if (inp1x && r1 && ic1Group) {
    bindLiveSearch(inp1x, (val) => {
      cp.leg1ExtraQuery = val;
      const zone = document.getElementById("c-leg1x-list");
      if (zone) {
        zone.innerHTML = leg1ExtraPickerListHtml(cp, ic1Group.nameTc);
        bindAddLegButtons(zone, 1);
      }
    });
  }
  bindAddLegButtons(document.getElementById("c-leg1x-list"), 1);

  const inp2 = document.getElementById("c-leg2-q");
  if (inp2 && r1) {
    bindLiveSearch(inp2, (val) => {
      cp.leg2Query = val;
      const zone = document.getElementById("c-leg2-list");
      if (zone) {
        zone.innerHTML = connectingPickerListHtml(cp.interchange1GroupIdx, cp.leg2RouteIdxs, leg1AllRouteNos, val, 2);
        bindAddLegButtons(zone, 2);
      }
    });
  }
  bindAddLegButtons(document.getElementById("c-leg2-list"), 2);

  // Toggle Leg 3
  document.getElementById("c-toggle-leg3")?.addEventListener("click", () => {
    cp.useLeg3 = !cp.useLeg3;
    cp.interchange2GroupIdx = null;
    cp.leg3RouteIdxs = [];
    cp.leg3Query = "";
    cp.alightGroupIdx = null;
    cp.result = null;
    triggerRender();
    if (!cp.useLeg3) runCustomPlan(false);
  });

  // Bind Interchange 2 & Leg 3
  const setIc2 = (gi) => {
    cp.interchange2GroupIdx = gi;
    cp.leg3RouteIdxs = [];
    cp.leg3Query = "";
    cp.alightGroupIdx = null;
    cp.result = null;
    triggerRender();
  };
  $app.querySelectorAll("[data-pickic2]").forEach((b) => b.addEventListener("click", () => setIc2(+b.dataset.pickic2)));
  document.getElementById("c-ic2")?.addEventListener("change", (e) => setIc2(e.target.value ? +e.target.value : null));

  const inp3 = document.getElementById("c-leg3-q");
  if (inp3 && r1) {
    bindLiveSearch(inp3, (val) => {
      cp.leg3Query = val;
      const zone = document.getElementById("c-leg3-list");
      if (zone) {
        zone.innerHTML = connectingPickerListHtml(cp.interchange2GroupIdx, cp.leg3RouteIdxs, [...leg1AllRouteNos, ...leg2Routes.map((x) => x.route)], val, 3);
        bindAddLegButtons(zone, 3);
      }
    });
  }
  bindAddLegButtons(document.getElementById("c-leg3-list"), 3);

  // Optional final alighting stop (dropdown + quick hub chips)
  const setAlight = (gi) => {
    cp.alightGroupIdx = gi;
    triggerRender();
    runCustomPlan(false);
  };
  $app.querySelectorAll("[data-pickalight]").forEach((b) => {
    b.addEventListener("click", () => setAlight(cp.alightGroupIdx === +b.dataset.pickalight ? null : +b.dataset.pickalight));
  });
  document.getElementById("c-alight")?.addEventListener("change", (e) => {
    setAlight(e.target.value ? +e.target.value : null);
  });

  // Time mode & time input
  $app.querySelectorAll("[data-ctimemode]").forEach((b) => {
    b.addEventListener("click", () => {
      cp.mode = b.dataset.ctimemode;
      triggerRender();
      runCustomPlan(false);
    });
  });
  document.getElementById("c-plantime")?.addEventListener("change", (e) => {
    cp.timeVal = e.target.value;
    runCustomPlan(false);
  });

  // Collapse / expand setup panel
  $app.querySelectorAll("[data-togglecollapse]").forEach((b) => {
    b.addEventListener("click", () => {
      cp.collapsed = !cp.collapsed;
      triggerRender({ scrollTop: true });
    });
  });

  bindFareChips(() => updateCustomResultsZone());
  bindRouteCards(document.getElementById("customresults"), "返回自訂轉車");
  document.getElementById("customrefresh")?.addEventListener("click", () => { clearEtaCache(); runCustomPlan(false); });

  if (cp.mode === "now" && cp.result?.trips?.length) {
    setRefreshTimer(() => {
      if (state.tab === "plan" && state.view.name === "home" && state.planSubMode === "custom") runCustomPlan(true);
    }, 30000);
  }
}
