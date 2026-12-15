import { acquireWakeLock, loadAlightSetting, releaseWakeLock, saveAlightSetting } from "../alight.js";
import { addLocListener, getLocStatus, getUserLoc, startLocWatch } from "../map.js";
import { legRideMin } from "../planner.js";
import { bindLiveSearch, searchFieldHtml, searchRoutes } from "../search.js";
import { registerCleanup, state, triggerRender } from "../state.js";
import { store } from "../store.js";
import { clockOf, coChips, esc, haversineM } from "../utils.js";
import { footerHtml } from "./about.js";

export function estimateAlightRemainingMin(r, curSeq, alightSeq, distM, now = new Date()) {
  if (!r || !alightSeq) return null;
  if (curSeq >= alightSeq) return distM != null && distM <= 120 ? 0 : 1;
  const ride = legRideMin(r, Math.max(1, curSeq), alightSeq, now);
  if (ride != null && ride > 0) return ride;
  if (distM != null && Number.isFinite(distM)) return Math.max(1, Math.round(distM / 350));
  return Math.max(1, (alightSeq - curSeq) * 2);
}

function renderAlightTracking($app, r) {
  const stops = r.stopIdxs.map((si, i) => ({ seq: i + 1, ...store.STOPS[si] }));
  const alight = stops[state.alightSeqSel - 1];
  const userLoc = getUserLoc();
  const locStatus = getLocStatus();

  const stopTracking = () => {
    state.alightTracking = false;
    releaseWakeLock();
    window.scrollTo(0, 0);
    triggerRender();
  };

  registerCleanup(addLocListener(() => {
    if (state.alightTracking && state.tab === "remind" && state.view.name === "home") {
      renderAlightTracking($app, r);
    }
  }));

  if (!userLoc || locStatus !== "ok") {
    $app.innerHTML = `<div style="position:fixed;inset:0;z-index:1500;overflow:auto;padding:40px 20px calc(24px + env(safe-area-inset-bottom));background:var(--bg)" role="alert" aria-live="polite">
      <p style="text-align:center;font-size:18px;font-weight:800;margin:0">${esc(r.route)} 往${esc(r.destTc)} · 落車提醒</p>
      <p class="dim small" style="text-align:center">只畫面提示，冇聲 · 請保持 app 開住、畫面亮住</p>
      <div class="card" style="text-align:center;padding:22px">
        <p class="dim small bold" style="margin:0">位置</p>
        <p style="font-size:38px;font-weight:900;line-height:1.2;margin:6px 0">位置不明</p>
        <p class="bold warn-text">未取得 GPS，唔會觸發提醒</p>
        ${locStatus === "denied" ? `<p class="dim small">未有開啟定位。請喺瀏覽器／電話設定允許定位，取得位置後會自動顯示而家／下一站。</p>` : ""}
        ${locStatus === "unavailable" ? `<p class="dim small">此裝置未能提供定位。</p>` : ""}
        ${locStatus === "locating" || locStatus === "idle" ? `<p class="dim small" role="status">正在取得 GPS 位置…</p>` : ""}
        <p class="dim small bold" style="margin:18px 0 0">目的地</p>
        <p class="accent" style="font-size:32px;font-weight:900;line-height:1.2;margin:6px 0;overflow-wrap:anywhere">${esc(alight.nameTc)}</p>
      </div>
      <button id="alightstop" aria-label="停止提醒" style="position:sticky;bottom:16px;width:100%;min-height:72px;border-radius:16px;background:#b3261e;color:#fff;font-size:26px;font-weight:900;margin:20px 0">⏹ 停止提醒</button>
    </div>`;
    document.getElementById("alightstop")?.addEventListener("click", stopTracking);
    return;
  }

  let best = null;
  for (const st of stops) {
    const d = haversineM(userLoc.lat, userLoc.lng, st.lat, st.lng);
    if (!best || d < best.d) best = { seq: st.seq, d };
  }
  if (best) state.alightProgressSeq = Math.min(state.alightSeqSel, Math.max(state.alightProgressSeq ?? best.seq, best.seq));

  const curSeq = state.alightProgressSeq ?? 1;
  const current = stops[curSeq - 1] || alight;
  const next = stops[curSeq] && stops[curSeq].seq <= state.alightSeqSel ? stops[curSeq] : alight;
  const remaining = Math.max(0, state.alightSeqSel - curSeq);
  const dist = Math.round(haversineM(userLoc.lat, userLoc.lng, alight.lat, alight.lng));
  const arrived = remaining === 0 && dist <= 120;
  const warn = !arrived && (remaining <= 2 || dist <= 400);
  const urgent = !arrived && (remaining <= 1 || dist <= 200);
  const etaMin = arrived ? 0 : estimateAlightRemainingMin(r, curSeq, state.alightSeqSel, dist);
  const etaClock = etaMin > 0 ? clockOf(new Date(Date.now() + etaMin * 60000)) : null;

  $app.innerHTML = `<div style="position:fixed;inset:0;z-index:1500;overflow:auto;padding:40px 20px calc(24px + env(safe-area-inset-bottom));background:var(--bg)" role="alert" aria-live="polite">${urgent || arrived ? `<div aria-hidden="true" class="alight-flash" style="position:fixed;inset:0;z-index:-1;pointer-events:none"></div>` : ""}
    <p style="text-align:center;font-size:18px;font-weight:800;margin:0">${esc(r.route)} 往${esc(r.destTc)} · 落車提醒</p>
    <p class="dim small" style="text-align:center">只畫面提示，冇聲 · 請保持 app 開住、畫面亮住</p>
    ${userLoc.accuracy > 100 ? `<p class="card bold small">GPS 精確度約 ${Math.round(userLoc.accuracy)} 米，較差 — 下一站只係估算，請同時睇車上顯示。</p>` : ""}
    ${arrived ? `<p style="text-align:center;font-size:48px;font-weight:900;line-height:1.2">到站喇！<span style="display:block;font-size:32px">${esc(alight.nameTc)}</span><span style="display:block;font-size:20px">請落車</span></p>`
      : warn ? `<p style="text-align:center;font-size:40px;font-weight:900;line-height:1.25">⚠️ 準備落車<span style="display:block;font-size:24px">仲有 ${remaining} 站 · ${esc(alight.nameTc)}</span></p>` : ""}
    <div class="card" style="text-align:center;padding:22px">
      <p class="dim small bold" style="margin:0">而家／接近緊</p>
      <p style="font-size:38px;font-weight:900;line-height:1.2;margin:6px 0;overflow-wrap:anywhere">${esc(current.nameTc)}</p>
      <p class="dim small bold" style="margin:14px 0 0">下一站</p>
      <p class="accent" style="font-size:32px;font-weight:900;line-height:1.2;margin:6px 0;overflow-wrap:anywhere">${esc(next.nameTc)}</p>
      <p class="bold" style="font-size:18px;margin-bottom:4px">去 ${esc(alight.nameTc)} 仲有 ${remaining} 站 · 約 ${dist} 米</p>
      ${etaMin > 0 ? `<p class="accent bold" style="font-size:18px;margin:0">預計約 ${etaMin} 分鐘到站（約 ${etaClock}）</p>` : ""}
    </div>
    <div>${stops.filter((st) => st.seq <= state.alightSeqSel).map((st) => `<div class="card" style="padding:8px 12px;margin:6px 0;${st.seq === curSeq ? "background:var(--accent);color:var(--on-accent);font-weight:900" : st.seq === state.alightSeqSel ? "border:2px solid var(--accent);font-weight:900" : st.seq < curSeq ? "color:var(--dim);text-decoration:line-through" : ""}">${st.seq}. ${esc(st.nameTc)}${st.seq === state.alightSeqSel ? " ← 落車站" : st.seq === curSeq ? " ← 而家" : ""}</div>`).join("")}</div>
    <button id="alightstop" aria-label="停止提醒" style="position:sticky;bottom:16px;width:100%;min-height:72px;border-radius:16px;background:#b3261e;color:#fff;font-size:26px;font-weight:900;margin:20px 0">⏹ 停止提醒</button>
  </div>`;
  document.getElementById("alightstop")?.addEventListener("click", stopTracking);
}

export function renderAlight($app) {
  const setting = loadAlightSetting();
  if (state.alightRouteIdx == null && setting) {
    state.alightRouteIdx = setting.routeIdx;
    state.alightSeqSel = setting.alightSeq;
  }
  const r = state.alightRouteIdx != null ? store.ROUTES[state.alightRouteIdx] : null;
  if (state.alightTracking && r && state.alightSeqSel) {
    registerCleanup(() => releaseWakeLock());
    return renderAlightTracking($app, r);
  }
  releaseWakeLock();

  const hits = state.alightQuery.trim() ? searchRoutes(state.alightQuery).slice(0, 20) : [];
  $app.innerHTML = `
    <h2>落車提醒</h2>
    <p class="dim small" style="line-height:1.65">上車後揀路線同落車站，畫面會大字顯示而家／下一站，接近落車站時畫面閃爍警告（只畫面，冇聲）。請保持 app 開住、畫面亮住；閂咗再開，設定會還原，撳「繼續提醒」再開 GPS。位置只喺你部手機用。</p>
    ${setting ? `<div class="card" style="border:2px solid var(--accent)"><p class="bold" style="margin:0">${state.alightJustSet ? "已設定落車提醒" : "已還原上次設定"}</p>
      <p>${esc(setting.route)} 往${esc(setting.destTc)} · 喺「${esc(setting.alightNameTc)}」落車</p>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
        <button class="btn" id="alightresume" aria-label="繼續提醒（重新開啟 GPS）" style="justify-content:center">▶ 繼續提醒</button>
        <button class="btn2" id="alightclear" aria-label="清除落車提醒設定">清除設定</button>
      </div></div>` : ""}
    <div style="margin:14px 0"><label class="dim small bold" for="alight-q">1. 揀路線（打路線編號）</label>
      <div class="searchrow">${searchFieldHtml("alight-q", "例如 43X、85K、720", state.alightQuery, "搜尋落車提醒路線")}</div>
      <div id="alightroutes">${hits.map((x) => `<button class="card tapblock" data-alightroute="${x.idx}" aria-label="選擇路線 ${esc(x.route)} 往 ${esc(x.destTc)}" style="${state.alightRouteIdx === x.idx ? "border:2px solid var(--accent)" : ""}"><span class="routeno">${esc(x.route)}</span> ${esc(x.origTc)} → ${esc(x.destTc)}${coChips(x.cos)}</button>`).join("")}</div>
    </div>
    ${r ? `<p class="dim small bold">2. 揀落車站（${esc(r.route)} 往${esc(r.destTc)}）</p>
      <div>${r.stopIdxs.map((si, i) => {
        const st = store.STOPS[si];
        const seq = i + 1;
        return `<button class="card tapblock" data-alightstop="${seq}" aria-pressed="${state.alightSeqSel === seq}" aria-label="選擇落車站 ${esc(st.nameTc)}" style="padding:10px 14px;${state.alightSeqSel === seq ? "background:var(--accent);color:var(--on-accent);font-weight:800" : ""}">${seq}. ${esc(st.nameTc)} <span class="dim small">${esc(st.nameEn)}</span></button>`;
      }).join("")}</div>` : ""}
    <button class="btn" id="alightstart" ${r && state.alightSeqSel ? "" : "disabled"} aria-label="開始落車提醒" style="width:100%;justify-content:center;padding:18px;font-size:20px;margin-top:14px;${r && state.alightSeqSel ? "" : "opacity:.4"}">▶ 開始提醒${r && state.alightSeqSel ? ` · ${esc(store.STOPS[r.stopIdxs[state.alightSeqSel - 1]].nameTc)}` : ""}</button>
    ${footerHtml()}`;

  const bindAlightRouteButtons = () => {
    $app.querySelectorAll("[data-alightroute]").forEach((b) => {
      b.addEventListener("click", () => {
        state.alightRouteIdx = +b.dataset.alightroute;
        state.alightSeqSel = null;
        triggerRender();
      });
    });
  };
  const input = document.getElementById("alight-q");
  if (input) {
    bindLiveSearch(input, (v) => {
      state.alightQuery = v;
      const zone = document.getElementById("alightroutes");
      if (zone) {
        zone.innerHTML = (v.trim() ? searchRoutes(v).slice(0, 20) : [])
          .map((x) => `<button class="card tapblock" data-alightroute="${x.idx}" aria-label="選擇路線 ${esc(x.route)} 往 ${esc(x.destTc)}"><span class="routeno">${esc(x.route)}</span> ${esc(x.origTc)} → ${esc(x.destTc)}${coChips(x.cos)}</button>`)
          .join("");
        bindAlightRouteButtons();
      }
    });
  }
  bindAlightRouteButtons();
  $app.querySelectorAll("[data-alightstop]").forEach((b) => {
    b.addEventListener("click", () => { state.alightSeqSel = +b.dataset.alightstop; triggerRender(); });
  });
  document.getElementById("alightresume")?.addEventListener("click", () => {
    state.alightRouteIdx = setting.routeIdx;
    state.alightSeqSel = setting.alightSeq;
    state.alightTracking = true;
    state.alightProgressSeq = null;
    startLocWatch();
    acquireWakeLock();
    window.scrollTo(0, 0);
    triggerRender();
  });
  document.getElementById("alightclear")?.addEventListener("click", () => {
    saveAlightSetting(null);
    state.alightRouteIdx = null;
    state.alightSeqSel = null;
    state.alightTracking = false;
    releaseWakeLock();
    triggerRender();
  });
  document.getElementById("alightstart")?.addEventListener("click", () => {
    if (!r || !state.alightSeqSel) return;
    saveAlightSetting({
      routeIdx: r.idx, route: r.route, co: r.co, destTc: r.destTc,
      alightSeq: state.alightSeqSel, alightNameTc: store.STOPS[r.stopIdxs[state.alightSeqSel - 1]].nameTc,
      savedAt: Date.now(),
    });
    state.alightJustSet = true;
    state.alightTracking = true;
    state.alightProgressSeq = null;
    startLocWatch();
    acquireWakeLock();
    window.scrollTo(0, 0);
    triggerRender();
  });
}
