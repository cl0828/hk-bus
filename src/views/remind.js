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

function alightModeToggleHtml() {
  const m = state.alightMode || "bus";
  return `<div class="seg seg2" id="alightmodebar" role="group" aria-label="落車提醒交通模式" style="margin:8px 0 12px">
    <button type="button" data-almode="bus" class="${m === "bus" ? "on" : ""}" aria-pressed="${m === "bus"}">🚌 巴士／電車</button>
    <button type="button" data-almode="mtr" class="${m === "mtr" ? "on" : ""}" aria-pressed="${m === "mtr"}">🚇 港鐵（地底適用）</button>
  </div>`;
}

function bindAlightModeToggle($app) {
  $app.querySelectorAll("[data-almode]").forEach((b) => {
    b.addEventListener("click", () => {
      const next = b.dataset.almode;
      if (state.alightMode === next) return;
      state.alightMode = next;
      state.alightTracking = false;
      releaseWakeLock();
      triggerRender({ scrollTop: true });
    });
  });
}

async function renderMtrAlight($app) {
  $app.innerHTML = `<h2>落車提醒</h2>${alightModeToggleHtml()}<div class="card"><p class="dim small" style="margin:0">載入港鐵路綫資料中…</p></div>${footerHtml()}`;
  bindAlightModeToggle($app);
  const mtrMod = await import("../mtr.js");
  const loaded = await mtrMod.loadMtr();
  if (state.tab !== "remind" || state.view.name !== "home" || state.alightMode !== "mtr") return;
  if (!loaded) {
    $app.innerHTML = `<h2>落車提醒</h2>${alightModeToggleHtml()}<p class="err">未能載入港鐵資料。</p>${footerHtml()}`;
    bindAlightModeToggle($app);
    return;
  }

  const lc = state.alightMtrLine || "TWL";
  const lm = mtrMod.mtrLine(lc) || mtrMod.mtrLine("TWL");
  const baseSeq = lm?.dirs?.UT || Object.values(lm?.dirs || {})[0] || [];
  // Build full station list along line (incl. LMC/LHP branches if any)
  const allLineCodes = [];
  for (const arr of Object.values(lm?.dirs || {})) {
    for (const c of arr) {
      if (!allLineCodes.includes(c)) allLineCodes.push(c);
      if (lc === "EAL" && c === "FOT" && mtrMod.mtrStation("RAC") && !allLineCodes.includes("RAC")) {
        allLineCodes.push("RAC");
      }
    }
  }
  const fromCode = state.alightMtrFrom && allLineCodes.includes(state.alightMtrFrom) ? state.alightMtrFrom : baseSeq[0];
  const toCode = state.alightMtrTo && allLineCodes.includes(state.alightMtrTo) && state.alightMtrTo !== fromCode
    ? state.alightMtrTo
    : (baseSeq[baseSeq.length - 1] !== fromCode ? baseSeq[baseSeq.length - 1] : baseSeq[0]);

  // Compute exact ordered path along this line from fromCode -> toCode
  let legStops = [];
  for (const arr of Object.values(lm?.dirs || {})) {
    const fi = arr.indexOf(fromCode), ti = arr.indexOf(toCode);
    if (fi >= 0 && ti >= 0 && fi !== ti) {
      legStops = fi < ti ? arr.slice(fi, ti + 1) : arr.slice(ti, fi + 1).reverse();
      break;
    }
  }
  if (!legStops.length && fromCode && toCode && fromCode !== toCode) {
    const routerMod = await import("../mtr-router.js");
    const j = routerMod.findMtrJourney(fromCode, toCode);
    if (j?.legs?.length) legStops = j.legs.flatMap((l, i) => (i === 0 ? l.stops : l.stops.slice(1)));
  }

  const cumMin = [0];
  for (let i = 1; i < legStops.length; i++) {
    const step = mtrMod.mtrStore.edgeMap.get(`${lc}|${legStops[i - 1]}|${legStops[i]}`) ?? 3;
    cumMin.push(cumMin[i - 1] + step);
  }
  const totalMin = cumMin[cumMin.length - 1] || 0;

  if (state.alightTracking && legStops.length >= 2) {
    acquireWakeLock();
    startLocWatch();
    if (!state.alightMtrStartMs) state.alightMtrStartMs = Date.now();
    let delayNote = "";
    let gpsSynced = false;

    const paintMtrTrack = () => {
      const elapsedMin = Math.max(0, (Date.now() - state.alightMtrStartMs) / 60000);
      // Above-ground GPS auto-resync when accuracy <= 150m
      const loc = getUserLoc();
      if (loc && (loc.accuracy ?? 999) <= 150) {
        let bestI = -1, bestD = 280;
        legStops.forEach((c, i) => {
          const st = mtrMod.mtrStation(c);
          if (!st?.lat || !st?.lng) return;
          const d = haversineM(loc.lat, loc.lng, st.lat, st.lng);
          if (d < bestD) { bestD = d; bestI = i; }
        });
        if (bestI >= 0 && bestI >= (state.alightMtrCurIdx || 0)) {
          state.alightMtrCurIdx = bestI;
          state.alightMtrStartMs = Date.now() - cumMin[bestI] * 60000;
          gpsSynced = true;
        }
      }
      // Advance by elapsed official cumulative rideMin when underground / no GPS
      let curIdx = state.alightMtrCurIdx || 0;
      for (let i = curIdx; i < legStops.length; i++) {
        if (elapsedMin >= cumMin[i] - 0.25) curIdx = i;
      }
      state.alightMtrCurIdx = curIdx;

      const alightIdx = legStops.length - 1;
      const curSt = mtrMod.mtrStation(legStops[curIdx]);
      const nextSt = mtrMod.mtrStation(legStops[Math.min(alightIdx, curIdx + 1)]);
      const alightSt = mtrMod.mtrStation(legStops[alightIdx]);
      const stopsLeft = Math.max(0, alightIdx - curIdx);
      const remMin = Math.max(0, Math.round(totalMin - elapsedMin));
      const etaClock = clockOf(new Date(Date.now() + remMin * 60000));
      const arrived = stopsLeft === 0;
      const soon = stopsLeft === 1;
      const bannerHtml = arrived
        ? `<div class="flash">🔔 已到達「${esc(alightSt.tc)}站」，請落車！</div>`
        : soon
          ? `<div class="flash">⚠️ 準備落車！下一站就係「${esc(alightSt.tc)}站」</div>`
          : "";

      const root = document.getElementById("alighttrack");
      const scrollEl = document.getElementById("al-scroll");
      const prevScroll = scrollEl ? scrollEl.scrollTop : 0;
      if (!root) {
        $app.innerHTML = `<div id="alighttrack" style="position:fixed;inset:0;height:100dvh;z-index:1500;display:flex;flex-direction:column;background:var(--bg)" role="alert" aria-live="polite">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:calc(12px + env(safe-area-inset-top)) 20px 8px;border-bottom:1px solid var(--border);flex-shrink:0">
            <button type="button" class="accent bold" id="al-back" style="min-height:36px;padding:4px 8px">← 返回</button>
            <span class="mtr-pill" style="--mtr-c:${esc(lm.color)}">🚇 ${esc(lm.tc)}</span>
          </div>
          <div id="al-scroll" style="flex:1;min-height:0;overflow-y:auto;overflow-anchor:none;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;padding:10px 20px 16px">
            <div class="dim small" id="al-modebadge" style="margin-bottom:6px"></div>
            <div id="al-delay"></div>
            <div id="al-banner">${bannerHtml}</div>
            <div class="card" style="text-align:center;margin:8px 0;padding:18px 14px">
              <div class="dim small bold">估計而家車站</div>
              <div id="al-cur" style="font-size:36px;font-weight:900;line-height:1.2;margin:6px 0">${esc(curSt.tc)}站</div>
              <div class="dim small" style="margin-top:6px">下一站：<strong id="al-next" style="color:var(--fg)">${esc(nextSt.tc)}站</strong></div>
              <div class="accent bold" id="al-rem" style="font-size:20px;margin-top:8px"></div>
              <div class="dim small" id="al-eta" style="margin-top:3px"></div>
            </div>
            <p class="dim small" style="margin:8px 0 4px">點按任何車站即時校正（我而家喺呢個站）：</p>
            <div id="al-stops"></div>
          </div>
          <div style="flex-shrink:0;padding:10px 20px calc(14px + env(safe-area-inset-bottom));border-top:1px solid var(--border);background:var(--bg)">
            <button type="button" id="alightstop" aria-label="停止提醒" style="width:100%;min-height:60px;border-radius:14px;background:#b3261e;color:#fff;font-size:22px;font-weight:900">⏹ 停止提醒</button>
          </div>
        </div>`;
        document.getElementById("al-back")?.addEventListener("click", () => {
          state.alightTracking = false;
          releaseWakeLock();
          triggerRender({ scrollTop: true });
        });
        document.getElementById("alightstop")?.addEventListener("click", () => {
          showStopAlightModal(lm.tc, `${alightSt.tc}站`, `${alightSt.tc}站`, true, () => {
            state.alightTracking = false;
            state.alightMtrStartMs = null;
            state.alightMtrCurIdx = 0;
            releaseWakeLock();
            triggerRender({ scrollTop: true });
          });
        });
      }
      const modeEl = document.getElementById("al-modebadge");
      if (modeEl) modeEl.textContent = gpsSynced ? "📡 地面段 GPS 已校正 ＋ 官方站距倒數" : "⏱️ 地底行程推算（冇 GPS 時按官方站距倒數；可點車站校正）";
      const delayEl = document.getElementById("al-delay");
      if (delayEl) delayEl.innerHTML = delayNote ? `<div class="peak" style="margin:4px 0;font-size:13px">${esc(delayNote)}</div>` : "";
      const banEl = document.getElementById("al-banner");
      if (banEl && banEl.innerHTML !== bannerHtml) banEl.innerHTML = bannerHtml;
      const curEl = document.getElementById("al-cur");
      if (curEl) curEl.textContent = `${curSt.tc}站`;
      const nextEl = document.getElementById("al-next");
      if (nextEl) nextEl.textContent = `${nextSt.tc}站`;
      const remEl = document.getElementById("al-rem");
      if (remEl) remEl.textContent = arrived ? "已到落車站！" : `仲有 ${stopsLeft} 個站到達「${alightSt.tc}站」`;
      const etaEl = document.getElementById("al-eta");
      if (etaEl) etaEl.textContent = arrived ? "" : `預計仲需約 ${remMin} 分鐘（約 ${etaClock} 到達）`;
      const stopsEl = document.getElementById("al-stops");
      if (stopsEl && stopsEl.getAttribute("data-idx") !== String(curIdx)) {
        stopsEl.setAttribute("data-idx", String(curIdx));
        stopsEl.innerHTML = legStops.map((c, idx) => {
          const s = mtrMod.mtrStation(c);
          const extra = idx === curIdx
            ? "background:var(--accent);color:var(--on-accent);font-weight:900"
            : idx === alightIdx
              ? "border:2px solid var(--accent);font-weight:900"
              : idx < curIdx
                ? "color:var(--dim);text-decoration:line-through"
                : "";
          return `<button type="button" class="card tapblock" data-mtrresync="${idx}" style="padding:8px 12px;margin:6px 0;${extra}">${idx + 1}. ${esc(s?.tc || c)}站${idx === alightIdx ? " ← 落車站" : idx === curIdx ? " ← 而家" : `（+${cumMin[idx]} 分鐘）`}</button>`;
        }).join("");
        stopsEl.querySelectorAll("[data-mtrresync]").forEach((b) => {
          b.addEventListener("click", () => {
            const ni = +b.dataset.mtrresync;
            state.alightMtrCurIdx = ni;
            state.alightMtrStartMs = Date.now() - cumMin[ni] * 60000;
            paintMtrTrack();
          });
        });
      }
      if (scrollEl && prevScroll > 0) scrollEl.scrollTop = prevScroll;
    };

    // Live delay check once at start
    mtrMod.fetchMtrSchedule(lc, fromCode).then((sc) => {
      if (sc?.isdelay) {
        delayNote = `⚠️ ${lm.tc}現時延誤中，請同時留意車廂廣播，並可隨時點按車站手動校正。`;
        paintMtrTrack();
      }
    }).catch(() => {});

    const timer = setInterval(() => {
      if (state.alightTracking && state.tab === "remind" && state.alightMode === "mtr") paintMtrTrack();
    }, 2000);
    const unsub = addLocListener(() => {
      if (state.alightTracking && state.tab === "remind" && state.alightMode === "mtr") paintMtrTrack();
    });
    registerCleanup(() => { clearInterval(timer); unsub(); releaseWakeLock(); });
    paintMtrTrack();
    return;
  }

  releaseWakeLock();
  $app.innerHTML = `
    <h2>落車提醒</h2>
    ${alightModeToggleHtml()}
    <p class="dim small" style="line-height:1.65">專為港鐵地底無 GPS 環境設計：按官方站距自動倒數，駛至地面路段（東鐵／屯馬／東涌等）自動以 GPS 校正，亦可隨時點車站 1-tap 校正（只畫面閃爍，冇聲）。</p>
    <div class="card">
      <label class="dim small bold" for="mtr-al-line">1. 揀港鐵路綫</label>
      <select id="mtr-al-line" class="fullselect" style="margin-top:6px">
        ${mtrMod.MTR_LINE_ORDER.map((code) => `<option value="${esc(code)}"${code === lc ? " selected" : ""}>${esc(mtrMod.mtrLine(code)?.tc || code)}（${esc(mtrMod.mtrLine(code)?.en || code)}）</option>`).join("")}
      </select>
      <label class="dim small bold" for="mtr-al-from" style="display:block;margin-top:10px">2. 上車站</label>
      <select id="mtr-al-from" class="fullselect" style="margin-top:6px">
        ${allLineCodes.map((c) => {
          const s = mtrMod.mtrStation(c);
          return `<option value="${esc(c)}"${c === fromCode ? " selected" : ""}>${esc(s?.tc || c)}站（${esc(c)}${s?.racecourseOnly ? " · 賽馬日" : ""}）</option>`;
        }).join("")}
      </select>
      <label class="dim small bold" for="mtr-al-to" style="display:block;margin-top:10px">3. 落車站</label>
      <select id="mtr-al-to" class="fullselect" style="margin-top:6px">
        ${allLineCodes.filter((c) => c !== fromCode).map((c) => {
          const s = mtrMod.mtrStation(c);
          return `<option value="${esc(c)}"${c === toCode ? " selected" : ""}>${esc(s?.tc || c)}站（${esc(c)}${s?.racecourseOnly ? " · 賽馬日" : ""}）</option>`;
        }).join("")}
      </select>
      ${legStops.length >= 2 ? `<p class="small bold accent" style="margin:10px 0 4px">共 ${legStops.length - 1} 個站 · 預計車程約 ${totalMin} 分鐘（${esc(mtrMod.mtrStation(fromCode)?.tc || fromCode)} → ${esc(mtrMod.mtrStation(toCode)?.tc || toCode)}）</p>` : ""}
      <button type="button" class="wide" id="mtralightstart" ${legStops.length < 2 ? "disabled" : ""} style="margin-top:8px">▶ 已上車，開始港鐵落車提醒</button>
    </div>
    ${footerHtml()}`;

  bindAlightModeToggle($app);
  document.getElementById("mtr-al-line")?.addEventListener("change", (e) => {
    state.alightMtrLine = e.target.value;
    state.alightMtrFrom = null;
    state.alightMtrTo = null;
    triggerRender();
  });
  document.getElementById("mtr-al-from")?.addEventListener("change", (e) => {
    state.alightMtrFrom = e.target.value;
    triggerRender();
  });
  document.getElementById("mtr-al-to")?.addEventListener("change", (e) => {
    state.alightMtrTo = e.target.value;
    triggerRender();
  });
  document.getElementById("mtralightstart")?.addEventListener("click", () => {
    state.alightMtrLine = lc;
    state.alightMtrFrom = fromCode;
    state.alightMtrTo = toCode;
    state.alightMtrStartMs = Date.now();
    state.alightMtrCurIdx = 0;
    state.alightTracking = true;
    window.scrollTo(0, 0);
    triggerRender();
  });
}

export function renderAlight($app) {
  if (state.alightMode === "mtr") {
    renderMtrAlight($app);
    return;
  }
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
    ${alightModeToggleHtml()}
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
    bindAlightModeToggle($app);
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
    bindAlightModeToggle($app);
  renderAlightKeypad();
  });
  bindAlightModeToggle($app);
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
