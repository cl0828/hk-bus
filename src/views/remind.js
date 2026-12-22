import {
  acquireWakeLock,
  confirmAlightOverwrite,
  hasDifferentAlightSetting,
  loadAlightSetting,
  releaseWakeLock,
  saveAlightSetting,
} from "../alight.js";
import { addLocListener, getLocStatus, getUserLoc, startLocWatch } from "../map.js";
import { legRideMin } from "../planner.js";
import { bindLiveSearch, keypadToggleBtnHtml, renderRouteKeypad, searchFieldHtml, searchRoutes } from "../search.js";
import { isStopServiceEnded, routeAlightStatus, serviceHoursSummary, stopServiceStatus } from "../services.js";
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

function showStopAlightModal(route, destTc, stopNameTc, inTracking, onConfirm) {
  if (typeof document === "undefined") { onConfirm(); return; }
  document.querySelector(".modalwrap")?.remove();
  const wrap = document.createElement("div");
  wrap.className = "modalwrap";
  wrap.innerHTML = `<div class="modal" role="alertdialog" aria-modal="true">
    <p class="bold" style="font-size:18px;margin:0">停止落車提醒？</p>
    <p class="dim small" style="margin:8px 0 4px">${esc(route)} 往${esc(destTc)} · 喺「${esc(stopNameTc)}」落車</p>
    <p class="dim small" style="margin:4px 0 0">停止後將會清除此落車提醒${inTracking ? "；如只想暫時返回，請撳左上角「← 返回」。" : "。"}</p>
    <div class="row">
      <button type="button" class="cancel" id="alightstopcancel">取消</button>
      <button type="button" class="remove" id="alightstopok">停止提醒</button>
    </div>
  </div>`;
  document.body.appendChild(wrap);
  wrap.querySelector("#alightstopcancel")?.addEventListener("click", () => wrap.remove());
  wrap.querySelector("#alightstopok")?.addEventListener("click", () => {
    wrap.remove();
    onConfirm();
  });
}

function paintAlightTracking($app, r) {
  const stops = r.stopIdxs.map((si, i) => ({ seq: i + 1, ...store.STOPS[si] }));
  const alight = stops[state.alightSeqSel - 1];
  const userLoc = getUserLoc();
  const locStatus = getLocStatus();

  const pauseTracking = () => {
    state.alightTracking = false;
    state.alightRouteIdx = null;
    state.alightSeqSel = null;
    state.alightQuery = "";
    releaseWakeLock();
    window.scrollTo(0, 0);
    triggerRender();
  };

  const stopTracking = () => {
    saveAlightSetting(null);
    state.alightJustSet = false;
    pauseTracking();
  };

  const confirmStopTracking = () => {
    showStopAlightModal(r.route, r.destTc, alight.nameTc, true, stopTracking);
  };

  const trackKey = `${r.idx}|${state.alightSeqSel}`;
  let trackEl = document.getElementById("alighttrack");
  if (!trackEl || trackEl.getAttribute("data-key") !== trackKey) {
    $app.innerHTML = `<div id="alighttrack" data-key="${trackKey}" style="position:fixed;inset:0;height:100dvh;z-index:1500;display:flex;flex-direction:column;background:var(--bg)" role="alert" aria-live="polite">
      <div id="alightflash" aria-hidden="true" style="position:absolute;inset:0;z-index:0;pointer-events:none"></div>
      <div id="alightscroll" style="position:relative;z-index:1;flex:1;min-height:0;overflow-y:auto;overflow-anchor:none;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding:calc(14px + env(safe-area-inset-top)) 20px 18px">
        <button type="button" class="accent bold" id="alightback" aria-label="返回落車提醒" style="margin-bottom:8px">← 返回</button>
        <p style="text-align:center;font-size:18px;font-weight:800;margin:0">${esc(r.route)} 往${esc(r.destTc)} · 落車提醒</p>
        <p class="dim small" style="text-align:center">只畫面提示，冇聲 · 請保持 app 開住、畫面亮住</p>
        <div id="alighthero"></div>
        <div id="alightstops"></div>
      </div>
      <div style="position:relative;z-index:1;flex:none;padding:10px 20px calc(14px + env(safe-area-inset-bottom));border-top:1px solid var(--border);background:var(--bg)">
        <button type="button" id="alightstop" aria-label="停止提醒" style="width:100%;min-height:60px;border-radius:14px;background:#b3261e;color:#fff;font-size:22px;font-weight:900">⏹ 停止提醒</button>
      </div>
    </div>`;
    document.getElementById("alightback")?.addEventListener("click", pauseTracking);
    document.getElementById("alightstop")?.addEventListener("click", confirmStopTracking);
    trackEl = document.getElementById("alighttrack");
  }

  const scrollEl = document.getElementById("alightscroll");
  const prevScrollTop = scrollEl ? scrollEl.scrollTop : 0;
  const flashEl = document.getElementById("alightflash");
  const heroEl = document.getElementById("alighthero");
  const stopsEl = document.getElementById("alightstops");

  if (!userLoc || locStatus !== "ok") {
    if (flashEl) flashEl.className = "";
    const noGpsHtml = `<div class="card" style="text-align:center;padding:22px">
      <p class="dim small bold" style="margin:0">位置</p>
      <p style="font-size:38px;font-weight:900;line-height:1.2;margin:6px 0">位置不明</p>
      <p class="bold warn-text">未取得 GPS，唔會觸發提醒</p>
      ${locStatus === "denied" ? `<p class="dim small">未有開啟定位。請喺瀏覽器／電話設定允許定位，取得位置後會自動顯示而家／下一站。</p>` : ""}
      ${locStatus === "unavailable" ? `<p class="dim small">此裝置未能提供定位。</p>` : ""}
      ${locStatus === "locating" || locStatus === "idle" ? `<p class="dim small" role="status">正在取得 GPS 位置…</p>` : ""}
      <p class="dim small bold" style="margin:18px 0 0">目的地</p>
      <p class="accent" style="font-size:32px;font-weight:900;line-height:1.2;margin:6px 0;overflow-wrap:anywhere">${esc(alight.nameTc)}</p>
    </div>`;
    if (heroEl && (heroEl.getAttribute("data-mode") !== "nogps" || heroEl.innerHTML !== noGpsHtml)) {
      heroEl.setAttribute("data-mode", "nogps");
      heroEl.innerHTML = noGpsHtml;
    }
    if (stopsEl && stopsEl.innerHTML !== "") {
      stopsEl.innerHTML = "";
      stopsEl.setAttribute("data-seq", "");
    }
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

  if (flashEl) flashEl.className = urgent || arrived ? "alight-flash" : "";

  const accText = userLoc.accuracy > 100
    ? `GPS 精確度約 ${Math.round(userLoc.accuracy)} 米，較差 — 下一站只係估算，請同時睇車上顯示。`
    : "";
  const bannerHtml = arrived
    ? `<p style="text-align:center;font-size:48px;font-weight:900;line-height:1.2">到站喇！<span style="display:block;font-size:32px">${esc(alight.nameTc)}</span><span style="display:block;font-size:20px">請落車</span></p>`
    : warn
      ? `<p style="text-align:center;font-size:40px;font-weight:900;line-height:1.25">⚠️ 準備落車<span style="display:block;font-size:24px">仲有 ${remaining} 站 · ${esc(alight.nameTc)}</span></p>`
      : "";
  const remText = `去 ${alight.nameTc} 仲有 ${remaining} 站 · 約 ${dist} 米`;
  const etaText = etaMin > 0 ? `預計約 ${etaMin} 分鐘到站（約 ${etaClock}）` : "";

  if (heroEl && heroEl.getAttribute("data-mode") !== "live") {
    heroEl.setAttribute("data-mode", "live");
    heroEl.innerHTML = `<p id="al-acc" class="card bold small" style="${accText ? "" : "display:none"}">${esc(accText)}</p>
      <div id="al-banner">${bannerHtml}</div>
      <div class="card" style="text-align:center;padding:22px">
        <p class="dim small bold" style="margin:0">而家／接近緊</p>
        <p id="al-cur" style="font-size:38px;font-weight:900;line-height:1.2;margin:6px 0;overflow-wrap:anywhere">${esc(current.nameTc)}</p>
        <p class="dim small bold" style="margin:14px 0 0">下一站</p>
        <p id="al-next" class="accent" style="font-size:32px;font-weight:900;line-height:1.2;margin:6px 0;overflow-wrap:anywhere">${esc(next.nameTc)}</p>
        <p id="al-rem" class="bold" style="font-size:18px;margin-bottom:4px">${esc(remText)}</p>
        <p id="al-eta" class="accent bold" style="font-size:18px;margin:0;${etaText ? "" : "display:none"}">${esc(etaText)}</p>
      </div>`;
  } else if (heroEl) {
    const accEl = document.getElementById("al-acc");
    if (accEl) { accEl.textContent = accText; accEl.style.display = accText ? "" : "none"; }
    const banEl = document.getElementById("al-banner");
    if (banEl && banEl.innerHTML !== bannerHtml) banEl.innerHTML = bannerHtml;
    const curEl = document.getElementById("al-cur");
    if (curEl && curEl.textContent !== current.nameTc) curEl.textContent = current.nameTc;
    const nextEl = document.getElementById("al-next");
    if (nextEl && nextEl.textContent !== next.nameTc) nextEl.textContent = next.nameTc;
    const remEl = document.getElementById("al-rem");
    if (remEl && remEl.textContent !== remText) remEl.textContent = remText;
    const etaEl = document.getElementById("al-eta");
    if (etaEl) { etaEl.textContent = etaText; etaEl.style.display = etaText ? "" : "none"; }
  }

  const seqSig = `${curSeq}|${state.alightSeqSel}`;
  if (stopsEl && stopsEl.getAttribute("data-seq") !== seqSig) {
    const visibleStops = stops.filter((st) => st.seq <= state.alightSeqSel);
    const existingCards = stopsEl.children;
    if (existingCards && existingCards.length === visibleStops.length) {
      // Update stop progress cards in-place so the scroll container never shrinks or resets scrollTop
      visibleStops.forEach((st, idx) => {
        const card = existingCards[idx];
        if (!card) return;
        const extra = st.seq === curSeq
          ? "background:var(--accent);color:var(--on-accent);font-weight:900"
          : st.seq === state.alightSeqSel
            ? "border:2px solid var(--accent);font-weight:900"
            : st.seq < curSeq
              ? "color:var(--dim);text-decoration:line-through"
              : "";
        card.setAttribute("style", `padding:8px 12px;margin:6px 0;${extra}`);
        card.textContent = `${st.seq}. ${st.nameTc}${st.seq === state.alightSeqSel ? " ← 落車站" : st.seq === curSeq ? " ← 而家" : ""}`;
      });
    } else {
      stopsEl.innerHTML = visibleStops.map((st) => `<div class="card" style="padding:8px 12px;margin:6px 0;${st.seq === curSeq ? "background:var(--accent);color:var(--on-accent);font-weight:900" : st.seq === state.alightSeqSel ? "border:2px solid var(--accent);font-weight:900" : st.seq < curSeq ? "color:var(--dim);text-decoration:line-through" : ""}">${st.seq}. ${esc(st.nameTc)}${st.seq === state.alightSeqSel ? " ← 落車站" : st.seq === curSeq ? " ← 而家" : ""}</div>`).join("");
    }
    stopsEl.setAttribute("data-seq", seqSig);
  }
  if (scrollEl && prevScrollTop > 0 && scrollEl.scrollTop !== prevScrollTop) {
    scrollEl.scrollTop = prevScrollTop;
  }
}

function alightRouteCardHtml(x) {
  const rs = routeAlightStatus(x);
  const badge = x.co === "TRAM" ? `<span class="co co-TRAM">${x.bound === "E" ? "東行" : "西行"}</span>` : coChips(x.cos);
  if (!rs.active) {
    const svc = serviceHoursSummary(x.services);
    return `<button type="button" class="card tapblock" disabled aria-disabled="true" style="opacity:.5;cursor:not-allowed"><span class="routeno">${esc(x.route)}</span> ${esc(x.origTc)} → ${esc(x.destTc)}${badge}<span class="dim small" style="display:block;margin-top:3px">${esc(rs.reason)}${svc ? `（${esc(svc)}）` : ""} · 暫不可設提醒</span></button>`;
  }
  return `<button type="button" class="card tapblock" data-alightroute="${x.idx}" aria-label="選擇路線 ${esc(x.route)} 往 ${esc(x.destTc)}" style="${state.alightRouteIdx === x.idx ? "border:2px solid var(--accent)" : ""}"><span class="routeno">${esc(x.route)}</span> ${esc(x.origTc)} → ${esc(x.destTc)}${badge}</button>`;
}

export function renderAlight($app) {
  const setting = loadAlightSetting();
  const r = state.alightRouteIdx != null ? store.ROUTES[state.alightRouteIdx] : null;
  if (r && state.alightSeqSel != null && (state.alightSeqSel < 2 || (!state.alightTracking && isStopServiceEnded(r, state.alightSeqSel)))) {
    state.alightSeqSel = null;
  }
  if (state.alightTracking && r && state.alightSeqSel) {
    registerCleanup(() => releaseWakeLock());
    registerCleanup(addLocListener(() => {
      if (state.alightTracking && state.tab === "remind" && state.view.name === "home") {
        paintAlightTracking($app, r);
      }
    }));
    return paintAlightTracking($app, r);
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
        <button class="btn2" id="alightclear" aria-label="停止落車提醒">⏹ 停止提醒</button>
      </div></div>` : ""}
    <div style="margin:14px 0"><label class="dim small bold" for="alight-q">1. 揀路線（打路線編號或「電車」）</label>
      <div class="searchrow">${searchFieldHtml("alight-q", "例如 43X、K51、電車", state.alightQuery, "搜尋落車提醒路線")}${keypadToggleBtnHtml("alight-kp-btn", state.alightKeypadOpen, "落車提醒路線鍵盤")}</div>
      <div id="alight-kp-zone"></div>
      <div id="alightroutes">${hits.map(alightRouteCardHtml).join("")}</div>
    </div>
    ${r ? (() => {
      const statuses = r.stopIdxs.map((_, i) => stopServiceStatus(r, i + 1));
      const allOut = statuses.slice(1).length > 0 && statuses.slice(1).every((st) => st !== "active");
      const svcText = serviceHoursSummary(r.services);
      const outReason = statuses.slice(1).every((st) => st === "no_service")
        ? "今日不設服務"
        : statuses.slice(1).every((st) => st === "ended")
          ? "今日尾班車已過"
          : "現時非服務時間";
      return `<p class="dim small bold">2. 揀落車站（${esc(r.route)} 往${esc(r.destTc)}）</p>
      ${allOut ? `<p class="small bold warn-text" role="status" style="margin:6px 0">⚠️ 此路線${outReason}${svcText ? `（服務時間：${esc(svcText)}）` : ""}，暫不可設定落車提醒。</p>` : ""}
      <div>${r.stopIdxs.map((si, i) => {
        const st = store.STOPS[si];
        const seq = i + 1;
        if (seq === 1) {
          return `<button type="button" class="card tapblock" disabled aria-disabled="true" style="padding:10px 14px;opacity:.5;cursor:not-allowed">1. ${esc(st.nameTc)} <span class="dim small">（起點站，不可設為落車站）</span></button>`;
        }
        const stStatus = statuses[i];
        if (stStatus !== "active") {
          const reason = stStatus === "no_service" ? "今日不設服務" : stStatus === "not_started" ? "非服務時間" : "尾班車已過";
          return `<button type="button" class="card tapblock" disabled aria-disabled="true" style="padding:10px 14px;opacity:.5;cursor:not-allowed">${seq}. ${esc(st.nameTc)} <span class="dim small">（${reason}）</span></button>`;
        }
        return `<button type="button" class="card tapblock" data-alightstop="${seq}" aria-pressed="${state.alightSeqSel === seq}" aria-label="選擇落車站 ${esc(st.nameTc)}" style="padding:10px 14px;${state.alightSeqSel === seq ? "background:var(--accent);color:var(--on-accent);font-weight:800" : ""}">${seq}. ${esc(st.nameTc)} <span class="dim small">${esc(st.nameEn)}</span></button>`;
      }).join("")}</div>`;
    })() : ""}
    ${r && state.alightSeqSel && setting && (setting.routeIdx !== r.idx || setting.alightSeq !== state.alightSeqSel)
      ? `<p class="small bold warn-text" style="margin:12px 0 0" role="status">⚠️ 已設定「${esc(setting.route)} · ${esc(setting.alightNameTc)}」落車提醒；開始新提醒將會覆蓋現有設定（每次只可設 1 個）。</p>`
      : ""}
    <button class="btn" id="alightstart" ${r && state.alightSeqSel ? "" : "disabled"} aria-label="開始落車提醒" style="width:100%;justify-content:center;padding:18px;font-size:20px;margin-top:14px;${r && state.alightSeqSel ? "" : "opacity:.4"}">▶ 開始提醒${r && state.alightSeqSel ? ` · ${esc(store.STOPS[r.stopIdxs[state.alightSeqSel - 1]].nameTc)}` : ""}</button>
    ${footerHtml()}`;

  const bindAlightRouteButtons = () => {
    $app.querySelectorAll("[data-alightroute]").forEach((b) => {
      b.addEventListener("click", () => {
        state.alightRouteIdx = +b.dataset.alightroute;
        state.alightSeqSel = null;
        state.alightKeypadOpen = false;
        triggerRender();
      });
    });
  };
  const applyAlightQuery = (v, fromKeypad = false) => {
    state.alightQuery = v;
    if (!v.trim() && (state.alightRouteIdx != null || state.alightSeqSel != null)) {
      state.alightRouteIdx = null;
      state.alightSeqSel = null;
      triggerRender();
      if (!fromKeypad) document.getElementById("alight-q")?.focus();
      return;
    }
    const zone = document.getElementById("alightroutes");
    if (zone) {
      zone.innerHTML = (v.trim() ? searchRoutes(v).slice(0, 20) : [])
        .map(alightRouteCardHtml)
        .join("");
      bindAlightRouteButtons();
    }
    renderAlightKeypad();
  };
  const renderAlightKeypad = () => {
    renderRouteKeypad(document.getElementById("alight-kp-zone"), {
      open: state.alightKeypadOpen,
      query: state.alightQuery,
      inputId: "alight-q",
      keypadId: "alightkeypad",
      onChange: (next) => applyAlightQuery(next, true),
    });
  };
  document.getElementById("alight-kp-btn")?.addEventListener("click", (ev) => {
    state.alightKeypadOpen = !state.alightKeypadOpen;
    ev.currentTarget.classList.toggle("on", state.alightKeypadOpen);
    ev.currentTarget.setAttribute("aria-expanded", String(state.alightKeypadOpen));
    renderAlightKeypad();
  });
  renderAlightKeypad();
  const input = document.getElementById("alight-q");
  if (input) {
    bindLiveSearch(input, (v) => applyAlightQuery(v, false));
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
    if (!setting) return;
    showStopAlightModal(setting.route, setting.destTc, setting.alightNameTc, false, () => {
      saveAlightSetting(null);
      state.alightRouteIdx = null;
      state.alightSeqSel = null;
      state.alightQuery = "";
      state.alightJustSet = false;
      state.alightTracking = false;
      releaseWakeLock();
      triggerRender();
    });
  });
  document.getElementById("alightstart")?.addEventListener("click", () => {
    if (!r || !state.alightSeqSel || state.alightSeqSel < 2) return;
    const stopNameTc = store.STOPS[r.stopIdxs[state.alightSeqSel - 1]].nameTc;
    const startNow = () => {
      saveAlightSetting({
        routeIdx: r.idx, route: r.route, co: r.co, destTc: r.destTc,
        alightSeq: state.alightSeqSel, alightNameTc: stopNameTc,
        savedAt: Date.now(),
      });
      state.alightJustSet = true;
      state.alightTracking = true;
      state.alightProgressSeq = null;
      startLocWatch();
      acquireWakeLock();
      window.scrollTo(0, 0);
      triggerRender();
    };
    const existing = hasDifferentAlightSetting(r.idx, state.alightSeqSel);
    if (existing) confirmAlightOverwrite(existing, r, stopNameTc, "覆蓋並開始", startNow);
    else startNow();
  });
}
