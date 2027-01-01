// Hong Kong MTR Heavy Rail (港鐵) UI views (v7.0):
//  1) renderMtrBrowser: 🚇 港鐵 Home sub-tab (aligned 📍 附近, live RYG incident alerts, smart Last-Train banner,
//     10 colored line chips, 2-station Fare & East Rail First Class calculator)
//  2) renderMtrStation: Station Live Board (next 4 trains/dir, platform, branch dest, 頭班/尾班, 🛂 LOW/LMC border
//     cutoff, 🏇 RAC skip-Fo-Tan warning, 🌙 overnight buses, nearby Bus/Tram connections, map & ☆ favourite)
//  3) renderMtrLine: Official colored Line Spine (direction/branch switch, interchange dots, live station preview,
//     📍 最近車站 & 1-tap Hybrid MTR Alight Reminder)

import { bindFareChips, fareChipHtml, fareTypeLabel, getFareType } from "../fares.js";
import { bindFavStars, favStarHtml, updateStarButtonVisual } from "../favourites.js";
import { addLocListener, drawMap, getLocStatus, getUserLoc, startLocWatch } from "../map.js";
import {
  annotateMtrTrains,
  clearMtrCache,
  fetchMtrSchedule,
  fetchMtrStatus,
  loadMtr,
  MTR_LINE_ORDER,
  mtrCrossBorderStatus,
  mtrLine,
  mtrLineServiceStatus,
  mtrSpecialServiceNotice,
  mtrStation,
  mtrStore,
  nearestMtrStations,
  searchMtrStations,
} from "../mtr.js";
import { findMtrJourney } from "../mtr-router.js";
import { bindGroupCards, bindRouteCards, groupCardHtml, keypadToggleBtnHtml, renderRouteKeypad, routeCardHtml, searchFieldHtml } from "../search.js";
import { goBack, navigate, openMtrLine, openMtrStation, registerCleanup, setRefreshTimer, state, triggerRender } from "../state.js";
import { nearestGroups, store } from "../store.js";
import { clockOf, coChips, esc, flat, fmtMin, hktNow } from "../utils.js";
import { footerHtml } from "./about.js";

function linePillHtml(lineCode, clickable = false) {
  const lm = mtrLine(lineCode);
  if (!lm) return "";
  if (clickable) {
    return `<button type="button" class="mtr-pill" data-mtrline="${esc(lineCode)}" style="--mtr-c:${esc(lm.color)};min-height:26px;padding:2px 9px">${esc(lm.tc)}</button>`;
  }
  return `<span class="mtr-pill" style="--mtr-c:${esc(lm.color)}">${esc(lm.tc)}</span>`;
}

function mtrFareFmt(val) {
  return val != null ? `$${val.toFixed(1)}` : "—";
}

function mtrStationFavObj(st) {
  return {
    id: `mtr-station|${st.code}`,
    kind: "mtr-station",
    staCode: st.code,
    nameTc: st.tc,
    nameEn: st.en,
    lat: st.lat,
    lng: st.lng,
    lines: st.lines,
  };
}

function mtrStationCardHtml(st, extraHtml = "") {
  return `<div class="card"><div class="favrow">${favStarHtml(mtrStationFavObj(st))}<button type="button" class="tapblock" data-mtrsta="${esc(st.code)}" aria-label="查看港鐵 ${esc(st.tc)}站即時班次">
    <div><span class="kindbadge">港鐵站</span><span class="stopname" style="font-size:16px">${esc(st.tc)}</span><span class="tramcode" style="background:var(--surface2);color:var(--dim);border:1px solid var(--border)">${esc(st.code)}</span></div>
    <span class="enname" style="display:block">${esc(st.en)}</span>
    <div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:5px">${st.lines.map((lc) => linePillHtml(lc)).join("")}</div>
    ${extraHtml}
  </button></div></div>`;
}

function bindMtrNav(root, backLabel) {
  if (!root) return;
  root.querySelectorAll("[data-mtrsta]").forEach((b) => {
    b.addEventListener("click", () => openMtrStation(b.dataset.mtrsta, backLabel));
  });
  root.querySelectorAll("[data-mtrline]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      openMtrLine(b.dataset.mtrline, backLabel);
    });
  });
  bindFavStars(root, (fav, added, btn) => updateStarButtonVisual(btn, fav, added));
}

function findOvernightBusesNearStation(st, limit = 4) {
  if (!st?.lat || !st?.lng || !store.GROUPS?.length) return [];
  const near = nearestGroups(st.lat, st.lng, 450, 20);
  const hits = [];
  const seen = new Set();
  for (const { g, dist } of near) {
    if (g.cos.every((c) => c === "TRAM")) continue;
    for (const [ri, info] of store.groupRoutes[g.idx].entries()) {
      const r = store.ROUTES[ri];
      if (!r || !/^N[A-Z]?\d/.test(r.routeUp)) continue;
      if (r.stopIdxs.length > 1 && info.seq >= r.stopIdxs.length) continue;
      const dk = `${r.co}|${r.route}|${r.destFlatTc}`;
      if (seen.has(dk)) continue;
      seen.add(dk);
      hits.push({ r, seq: info.seq, stopNameTc: g.nameTc, dist: Math.round(dist) });
    }
  }
  return hits.sort((a, b) => a.dist - b.dist || a.r.route.localeCompare(b.r.route, "en", { numeric: true })).slice(0, limit);
}

function searchMtrBusRoutes(q, limit = 16) {
  const s = flat(q);
  if (!s) return [];
  const all = (store.ROUTES || []).filter((r) => r.co === "MTRB");
  const scored = [];
  for (const r of all) {
    const rt = flat(r.route);
    let score = 0;
    if (rt === s) score = 100;
    else if (rt.startsWith(s)) score = 80;
    else if (flat(`${r.origTc} ${r.destTc} ${r.origEn} ${r.destEn}`).includes(s)) score = 50;
    if (score > 0) scored.push({ r, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.r.route.localeCompare(b.r.route, "en", { numeric: true }))
    .slice(0, limit)
    .map((x) => x.r);
}

// =========================================================================
// 1. Home 🚇 港鐵 Browser Sub-Tab
// =========================================================================
export async function renderMtrBrowser($app, { topChromeHtml, bindTopChrome }) {
  $app.innerHTML = `${topChromeHtml}<div class="card"><p class="dim small" style="margin:0">載入港鐵路線及車站資料中…</p></div>${footerHtml()}`;
  bindTopChrome();
  const loaded = await loadMtr();
  if (state.view.name !== "home" || state.searchSubMode !== "mtr") return;
  if (!loaded) {
    $app.innerHTML = `${topChromeHtml}<div class="card"><p class="err bold" style="margin:0">未能載入港鐵資料，請檢查網絡後重試。</p></div>${footerHtml()}`;
    bindTopChrome();
    return;
  }

  const nowParts = hktNow();
  const specialNotice = mtrSpecialServiceNotice(nowParts);
  const lineStatuses = MTR_LINE_ORDER.map((lc) => ({
    lc,
    lm: mtrLine(lc),
    st: mtrLineServiceStatus(lc, nowParts),
  }));
  const overnightLines = lineStatuses.filter((x) => x.st.state === "overnight");
  const closingLines = lineStatuses.filter((x) => x.st.state === "closing");
  const inTransitLines = lineStatuses.filter((x) => x.st.state === "in_transit");
  const endedLines = lineStatuses.filter((x) => x.st.state === "ended");
  const borderAlerts = mtrCrossBorderStatus("ADM", nowParts);

  let lastBannerHtml = "";
  if (specialNotice) {
    lastBannerHtml = `<div id="mtrlastbanner" class="peak" role="status" style="margin:8px 0 4px">🌙 <span class="accent">${esc(specialNotice.titleTc)}</span><div class="dim small" style="font-weight:400;margin-top:2px">${esc(specialNotice.detailTc)}</div></div>`;
  } else if (overnightLines.length) {
    lastBannerHtml = `<div id="mtrlastbanner" class="peak" role="status" style="margin:8px 0 4px">🌙 <span class="accent">${esc(overnightLines[0].st.label || "通宵服務進行中")}</span><div class="dim small" style="font-weight:400;margin-top:2px">市區路綫通宵行駛；機場快綫、迪士尼綫及過境羅湖／落馬洲維持正常尾班時間。</div></div>`;
  } else if (endedLines.length === lineStatuses.length) {
    lastBannerHtml = `<div id="mtrlastbanner" class="peak" role="status" style="margin:8px 0 4px">🌙 <span class="accent">今日港鐵各綫已收車</span><div class="dim small" style="font-weight:400;margin-top:2px">各綫頭班車約 05:30–06:20 陸續開出；點入車站可查看附近通宵巴士（N 線）建議。</div></div>`;
  } else if (closingLines.length || inTransitLines.length || endedLines.length || borderAlerts.length) {
    const bits = [
      closingLines.length ? `${closingLines.length} 條總站即將尾班` : "",
      inTransitLines.length ? `${inTransitLines.length} 條尾班行駛中` : "",
      endedLines.length ? `${endedLines.length} 條已收車` : "",
    ].filter(Boolean).join(" · ");
    const borderNote = borderAlerts.length ? `<div class="small" style="font-weight:600;margin-top:4px">${esc(borderAlerts[0].text)}</div>` : "";
    lastBannerHtml = `<details id="mtrlastbanner" class="favalert" style="margin:8px 0 4px">
      <summary><span>⏰ 港鐵尾班車提醒（${fmtMin(Math.floor(nowParts.minutes))}）${bits ? ` · ${esc(bits)}` : ""}</span><span class="dim small">查看 ▾</span></summary>
      ${borderNote}
      <div style="margin-top:6px;display:flex;flex-direction:column;gap:4px">
        ${lineStatuses.filter((x) => x.st.state !== "running").map((x) => {
          const tag = x.st.state === "closing"
            ? `<span class="badge last" style="margin:0">總站尾班 ${fmtMin(x.st.lastMin)}</span>`
            : x.st.state === "in_transit"
              ? `<span class="badge" style="margin:0;background:var(--warn-bg);color:var(--warn-text);border:1px solid var(--warn-border)">尾班行駛中</span>`
              : `<span class="badge" style="margin:0;background:var(--border);color:var(--dim)">已收車</span>`;
          return `<button type="button" class="tapblock" data-mtrline="${esc(x.lc)}" style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 0;border-top:1px solid var(--border)"><span>${linePillHtml(x.lc)}</span>${tag}</button>`;
        }).join("")}
      </div>
    </details>`;
  }

  const allStationsSorted = [...mtrStore.stations]
    .sort((a, b) => a.tc.localeCompare(b.tc, "zh-Hant"));
  const staOpts = (sel) => `<option value="">— 揀港鐵站 —</option>${allStationsSorted.map((s) => `<option value="${esc(s.code)}"${sel === s.code ? " selected" : ""}>${esc(s.tc)}（${esc(s.code)}${s.racecourseOnly ? " · 賽馬日" : ""}）</option>`).join("")}`;

  const allMtrBusRoutes = (store.ROUTES || [])
    .filter((r) => r.co === "MTRB")
    .sort((a, b) => a.route.localeCompare(b.route, "en", { numeric: true }) || (a.bound === "O" ? -1 : 1));
  const mtrBusRouteNos = new Set(allMtrBusRoutes.map((r) => r.route));
  const mtrBusRouteUps = [...new Set(allMtrBusRoutes.map((r) => r.routeUp))];

  $app.innerHTML = `
    ${topChromeHtml}
    <div class="stickysearch"><div class="searchrow">${searchFieldHtml("mtrq", "港鐵站名、編號或港鐵巴士（如 金鐘、ADM、K51）", state.mtrQuery, "搜尋港鐵站名、編號或港鐵巴士")}${keypadToggleBtnHtml("mtrkpbtn", state.mtrKeypadOpen, "港鐵巴士路線鍵盤")}<button type="button" class="iconbtn${state.mtrNearbyOpen ? " on" : ""}" id="mtrnearbybtn" aria-expanded="${state.mtrNearbyOpen}" aria-label="附近港鐵站"><span class="ic" aria-hidden="true">📍</span><span class="lb" aria-hidden="true">附近</span></button></div></div>
    <div id="mtrkeypadzone"></div>
    <div id="mtrnearzone"></div>
    <div id="mtrsearchresults"></div>
    <div id="mtrbrowsebody" style="${state.mtrQuery.trim() ? "display:none" : ""}">
      <div id="mtrstatusbanner"></div>
      ${lastBannerHtml}
      <h2 style="font-size:15px;margin:10px 0 4px">港鐵路綫（10 條重鐵）</h2>
      <div class="mtr-line-grid" id="mtrlinegrid">
        ${MTR_LINE_ORDER.map((lc) => {
          const lm = mtrLine(lc);
          return `<button type="button" class="mtr-line-btn" data-mtrline="${esc(lc)}" style="--mtr-c:${esc(lm.color)}">
            <div><span class="bold" style="display:block;font-size:15px">${esc(lm.tc)}</span><span class="dim" style="font-size:11px">${esc(lm.en)}</span></div>
            <span class="mtr-sdot green" id="mtrsdot-${esc(lc)}" title="服務正常"></span>
          </button>`;
        }).join("")}
      </div>
      ${allMtrBusRoutes.length ? `<details class="bbi-panel" id="mtrbusdrawer" style="margin:10px 0">
        <summary class="bold small" style="cursor:pointer;list-style:none;display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0">
          <span>🚌 港鐵接駁巴士（${mtrBusRouteNos.size} 條 K 線／506 · 免費轉乘港鐵）</span>
          <span class="dim small" id="mtrbustoggle" style="white-space:nowrap;flex-shrink:0">展開 ▾</span>
        </summary>
        <div id="mtrbuslist" style="margin-top:8px">
          ${allMtrBusRoutes.map((r) => routeCardHtml(r)).join("")}
        </div>
      </details>` : ""}
      <div class="card" id="mtrfarecalc">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px">
          <h2 style="font-size:15px;margin:0">💰 查詢兩站車費／車程</h2>
          ${fareChipHtml()}
        </div>
        <div style="display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);gap:6px;align-items:center">
          <select id="mtrfarefrom" aria-label="起點港鐵站" style="min-width:0;width:100%">${staOpts(state.mtrFareFrom)}</select>
          <button type="button" class="btn2" id="mtrfareswap" aria-label="交換起點及目的地" style="min-height:38px;padding:4px 8px">⇄</button>
          <select id="mtrfareto" aria-label="目的地港鐵站" style="min-width:0;width:100%">${staOpts(state.mtrFareTo)}</select>
        </div>
        <div id="mtrfareresult" style="margin-top:8px"></div>
      </div>
    </div>
    ${footerHtml()}`;

  bindTopChrome();
  bindMtrNav($app, "返回港鐵");
  const mtrBusDrawer = document.getElementById("mtrbusdrawer");
  if (mtrBusDrawer) {
    bindRouteCards(mtrBusDrawer, "返回港鐵");
    mtrBusDrawer.addEventListener("toggle", () => {
      const tg = document.getElementById("mtrbustoggle");
      if (tg) tg.textContent = mtrBusDrawer.open ? "收起 ▴" : "展開 ▾";
    });
  }
  bindFareChips(() => drawFareCalc());

  const drawFareCalc = () => {
    const out = document.getElementById("mtrfareresult");
    if (!out) return;
    if (!state.mtrFareFrom || !state.mtrFareTo) {
      out.innerHTML = `<p class="dim small" style="margin:0">揀起點同目的地站，即睇官方八達通車費、轉車站及東鐵頭等車費。</p>`;
      return;
    }
    if (state.mtrFareFrom === state.mtrFareTo) {
      out.innerHTML = `<p class="dim small" style="margin:0">起點同目的地相同，請揀另一個車站。</p>`;
      return;
    }
    const ft = getFareType();
    const j = findMtrJourney(state.mtrFareFrom, state.mtrFareTo, { fareType: ft, nowParts: hktNow() });
    if (!j) {
      out.innerHTML = `<p class="dim small" style="margin:0">暫未能計算此組合路綫。</p>`;
      return;
    }
    const fi = j.fareInfo;
    const fareHtml = fi?.originalFare != null
      ? `<span class="dim" style="text-decoration:line-through;margin-right:4px">${mtrFareFmt(fi.originalFare)}</span><span class="accent bold" style="font-size:20px">${mtrFareFmt(fi.fare)}</span>`
      : `<span class="accent bold" style="font-size:20px">${mtrFareFmt(j.fare)}</span>`;
    const legsHtml = j.legs.map((l, idx) =>
      `${idx > 0 ? `<span class="dim small"> → 轉乘（${esc(l.fromTc)}）→ </span>` : ""}${linePillHtml(l.lineCode)} <span class="small">${esc(l.fromTc)} → ${esc(l.toTc)}（${l.rideMin} 分鐘）</span>`,
    ).join("");
    const fcHtml = j.firstClass
      ? `<div class="mtr-firstclass small">
          <div class="bold" style="color:#38bdf8">🎫 東鐵綫頭等：${mtrFareFmt(j.firstClass.totalFare)} <span class="dim" style="font-weight:400">（普通 ${mtrFareFmt(j.firstClass.standardFare)} + 頭等額外費 ${mtrFareFmt(j.firstClass.premium)} · ${esc(j.firstClass.ealFromTc)}→${esc(j.firstClass.ealToTc)}）</span></div>
          <div class="dim" style="font-size:12px;margin-top:2px">${esc(j.firstClass.noteTc)}</div>
        </div>`
      : "";
    out.innerHTML = `
      <div style="display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <div>${fareHtml} <span class="dim small">（${esc(fareTypeLabel())}八達通）</span>${fi?.promoLabel ? `<span class="tag green" style="margin-left:4px">${esc(fi.promoLabel)}</span>` : ""}</div>
        <span class="bold small">約 ${j.totalMin} 分鐘${j.transfers ? ` · 轉車 ${j.transfers} 次` : " · 直達"}</span>
      </div>
      ${fi?.noTwoDollar && (ft === "elderly" || ft === "joyyou") ? `<p class="warn-text small bold" style="margin:4px 0 0">⚠️ 機場快綫／過境羅湖及落馬洲／馬場站不適用 $2 乘車優惠</p>` : ""}
      <div style="margin-top:6px;line-height:1.7">${legsHtml}</div>
      ${fcHtml}
      <div class="chips" style="margin-top:8px">
        <button type="button" class="btn2" id="mtrfareopenorig">查看 ${esc(j.fromTc)}站班次</button>
        <button type="button" class="btn2" id="mtrfareplan">行程規劃（對比巴士）→</button>
      </div>`;
    out.querySelector("#mtrfareopenorig")?.addEventListener("click", () => openMtrStation(j.fromCode, "返回港鐵"));
    out.querySelector("#mtrfareplan")?.addEventListener("click", () => {
      const origSt = mtrStation(j.fromCode), destSt = mtrStation(j.toCode);
      if (origSt && destSt) {
        state.planSubMode = "auto";
        state.planFrom = { type: "mtr", code: origSt.code, nameTc: `${origSt.tc}站`, lat: origSt.lat, lng: origSt.lng };
        state.planTo = { type: "mtr", code: destSt.code, nameTc: `${destSt.tc}站`, lat: destSt.lat, lng: destSt.lng };
        state.planFromText = `${origSt.tc}站`;
        state.planToText = `${destSt.tc}站`;
        state.planResult = null;
        navigate({ name: "home" }, "plan");
      }
    });
  };
  drawFareCalc();

  document.getElementById("mtrfarefrom")?.addEventListener("change", (e) => { state.mtrFareFrom = e.target.value; drawFareCalc(); });
  document.getElementById("mtrfareto")?.addEventListener("change", (e) => { state.mtrFareTo = e.target.value; drawFareCalc(); });
  document.getElementById("mtrfareswap")?.addEventListener("click", () => {
    [state.mtrFareFrom, state.mtrFareTo] = [state.mtrFareTo, state.mtrFareFrom];
    const fEl = document.getElementById("mtrfarefrom"), tEl = document.getElementById("mtrfareto");
    if (fEl) fEl.value = state.mtrFareFrom;
    if (tEl) tEl.value = state.mtrFareTo;
    drawFareCalc();
  });

  // Search box live filter
  const qInp = document.getElementById("mtrq");
  const qClear = document.getElementById("mtrq-clear");
  const resZone = document.getElementById("mtrsearchresults");
  const browseBody = document.getElementById("mtrbrowsebody");
  const drawSearch = () => {
    const q = state.mtrQuery.trim();
    if (qClear) qClear.style.display = q ? "inline-flex" : "none";
    if (!q) {
      if (resZone) resZone.innerHTML = "";
      if (browseBody) browseBody.style.display = "";
      return;
    }
    if (browseBody) browseBody.style.display = "none";
    const hits = searchMtrStations(q, 15);
    const busHits = searchMtrBusRoutes(q, 12);
    if (resZone) {
      if (!hits.length && !busHits.length) {
        resZone.innerHTML = `<p class="dim small">搵唔到「${esc(q)}」相關港鐵站或港鐵巴士。</p>`;
      } else {
        const parts = [];
        if (busHits.length) {
          parts.push(`<p class="dim small">港鐵接駁巴士（${busHits.length} 條）</p>${busHits.map((r) => routeCardHtml(r)).join("")}`);
        }
        if (hits.length) {
          parts.push(`<p class="dim small">港鐵站（${hits.length} 個）</p>${hits.map((st) => mtrStationCardHtml(st)).join("")}`);
        }
        resZone.innerHTML = parts.join("");
        bindMtrNav(resZone, "返回港鐵");
        bindRouteCards(resZone, "返回港鐵");
      }
    }
  };
  qInp?.addEventListener("input", () => { state.mtrQuery = qInp.value; drawSearch(); drawMtrKeypad(); });
  qClear?.addEventListener("click", () => { state.mtrQuery = ""; if (qInp) { qInp.value = ""; qInp.focus(); } drawSearch(); drawMtrKeypad(); });

  const drawMtrKeypad = () => {
    const kb = document.getElementById("mtrkpbtn");
    if (kb) {
      kb.classList.toggle("on", Boolean(state.mtrKeypadOpen));
      kb.setAttribute("aria-expanded", String(Boolean(state.mtrKeypadOpen)));
    }
    renderRouteKeypad(document.getElementById("mtrkeypadzone"), {
      open: Boolean(state.mtrKeypadOpen),
      query: state.mtrQuery,
      inputId: "mtrq",
      keypadId: "mtrkeypad",
      routeNos: mtrBusRouteUps,
      onChange: (next) => {
        state.mtrQuery = next;
        drawSearch();
        drawMtrKeypad();
      },
    });
  };
  document.getElementById("mtrkpbtn")?.addEventListener("click", () => {
    state.mtrKeypadOpen = !state.mtrKeypadOpen;
    if (state.mtrKeypadOpen) { state.mtrNearbyOpen = false; drawNear(); }
    drawMtrKeypad();
  });
  if (state.mtrQuery.trim()) drawSearch();
  if (state.mtrKeypadOpen) drawMtrKeypad();

  // Aligned 📍 附近 MTR Stations toggle
  const drawNear = () => {
    const nz = document.getElementById("mtrnearzone");
    const nb = document.getElementById("mtrnearbybtn");
    if (nb) {
      nb.classList.toggle("on", Boolean(state.mtrNearbyOpen));
      nb.setAttribute("aria-expanded", String(Boolean(state.mtrNearbyOpen)));
    }
    if (!nz) return;
    if (!state.mtrNearbyOpen) { nz.innerHTML = ""; return; }
    const status = getLocStatus(), loc = getUserLoc();
    if (status === "denied") {
      nz.innerHTML = `<div class="card"><p class="dim small" style="margin:0">未有開啟定位，未能搵附近港鐵站。請喺瀏覽器／電話設定允許定位後再試。</p></div>`;
      return;
    }
    if (status === "unavailable") {
      nz.innerHTML = `<div class="card"><p class="dim small" style="margin:0">此裝置未能提供定位，可直接搜尋港鐵站名或點選下面路綫。</p></div>`;
      return;
    }
    if (!loc || status !== "ok") {
      nz.innerHTML = `<div class="card"><p class="dim small" style="margin:0">正在取得你的位置，尋找附近港鐵站…</p></div>`;
      return;
    }
    const hits = nearestMtrStations(loc.lat, loc.lng, 2500, 5);
    if (!hits.length) {
      nz.innerHTML = `<div class="card"><p class="dim small" style="margin:0">📍 你目前 2.5 公里內未有港鐵站，可直接搜尋或點選下面路綫。</p></div>`;
      return;
    }
    nz.innerHTML = `<p class="small bold accent" style="margin:6px 0 4px">📍 附近港鐵站</p>${hits.map(({ st, dist }) =>
      mtrStationCardHtml(st, `<span class="small accent bold" style="display:block;margin-top:4px">距離你約 ${dist >= 1000 ? `${(dist / 1000).toFixed(1)} 公里` : `${Math.round(dist)} 米`}</span>`),
    ).join("")}`;
    bindMtrNav(nz, "返回港鐵");
  };
  document.getElementById("mtrnearbybtn")?.addEventListener("click", () => {
    state.mtrNearbyOpen = !state.mtrNearbyOpen;
    if (state.mtrNearbyOpen) {
      state.mtrKeypadOpen = false;
      drawMtrKeypad();
      startLocWatch();
    }
    drawNear();
  });
  const unsubLoc = addLocListener(() => { if (state.mtrNearbyOpen) drawNear(); });
  registerCleanup(unsubLoc);
  if (state.mtrNearbyOpen) { startLocWatch(); drawNear(); }

  // Async 3-layer live incident status (zero blocking)
  let statusCancelled = false;
  registerCleanup(() => { statusCancelled = true; });
  fetchMtrStatus().then((statusMap) => {
    if (statusCancelled || state.view.name !== "home" || state.searchSubMode !== "mtr") return;
    const alerts = [];
    for (const [lc, info] of statusMap.entries()) {
      const dot = document.getElementById(`mtrsdot-${lc}`);
      if (dot) {
        dot.className = `mtr-sdot ${info.severity === "red" ? "red" : "yellow"}`;
        dot.title = info.label;
      }
      alerts.push({ lc, ...info });
    }
    const sb = document.getElementById("mtrstatusbanner");
    if (sb && alerts.length) {
      sb.innerHTML = `<div class="peak" role="alert" style="margin:8px 0 4px;border-color:${alerts.some((a) => a.severity === "red") ? "#ef4444" : "var(--amber-border)"}">
        <div class="bold small">${alerts.some((a) => a.severity === "red") ? "🔴" : "🟡"} 港鐵服務消息（${alerts.length} 條路綫）</div>
        ${alerts.map((a) => `<div class="small" style="margin-top:4px">${linePillHtml(a.lc)} <span class="bold">${esc(a.label)}</span>：${esc(a.message)}</div>`).join("")}
      </div>`;
    }
  }).catch(() => {});
}

// =========================================================================
// 2. MTR Station Live Board (view: { name: "mtr-station", code })
// =========================================================================
export async function renderMtrStation($app, code, backLabel) {
  const loaded = await loadMtr();
  const st = loaded ? mtrStation(code) : null;
  if (!st) {
    $app.innerHTML = `<button class="accent bold" id="back">← 返回</button><p class="err">搵唔到港鐵站「${esc(code)}」。</p>${footerHtml()}`;
    document.getElementById("back")?.addEventListener("click", goBack);
    return;
  }

  const staSpecial = mtrSpecialServiceNotice(hktNow());
  const staHasOvernight = staSpecial && st.lines.some((lc) => !(staSpecial.excludeLines || []).includes(lc));

  $app.innerHTML = `
    <button class="accent bold" id="back">← ${esc(backLabel || "返回港鐵")}</button>
    <div class="favrow" style="margin-top:8px;align-items:center">
      ${favStarHtml(mtrStationFavObj(st))}
      <div style="flex:1;min-width:0">
        <h1 style="margin:0;font-size:24px">${esc(st.tc)}站 <span class="tramcode" style="background:var(--surface2);color:var(--dim);border:1px solid var(--border)">${esc(st.code)}</span></h1>
        <div class="enname">${esc(st.en)} Station</div>
      </div>
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:6px;margin:8px 0">${st.lines.map((lc) => linePillHtml(lc, true)).join("")}</div>
    ${staHasOvernight ? `<div class="peak" role="status" style="margin:6px 0">🌙 <span class="accent">${esc(staSpecial.titleTc)}</span><div class="dim small" style="font-weight:400;margin-top:2px">${esc(staSpecial.detailTc)}</div></div>` : ""}
    ${st.racecourseOnly ? `<div class="peak" role="status" style="margin:6px 0">🏇 <span class="accent">馬場站只於沙田賽馬日開放</span>；非賽馬日請改用「火炭站」。此站不適用 $2 乘車優惠。</div>` : ""}
    ${st.crossBorder ? `<div class="peak" role="status" style="margin:6px 0">🛂 <span class="accent">過境口岸車站</span>：不適用 $2 長者／樂悠咭優惠；請留意口岸開放時間及尾班車。</div>` : ""}
    <div class="chips" style="margin:8px 0">
      <button type="button" class="btn2" id="mtrplanfrom">由呢度出發</button>
      <button type="button" class="btn2" id="mtrplanto">去呢度</button>
      <button type="button" class="btn2" id="mtrmapbtn" aria-expanded="false">在地圖查看位置</button>
    </div>
    <div id="mtrstamap"></div>
    <div id="mtrstaalerts"></div>
    <div class="etastatus dim small" role="status"><span id="mtrstastatus">載入港鐵即時班次中…</span><button type="button" class="refreshbtn" id="mtrstarefresh">↻ 重新整理</button><span class="dim" style="font-size:12px">每 30 秒自動更新</span></div>
    <div id="mtrstalines"></div>
    <div id="mtrstanight"></div>
    <div id="mtrstanearbus"></div>
    ${footerHtml()}`;

  document.getElementById("back")?.addEventListener("click", goBack);
  bindMtrNav($app, `返回${st.tc}站`);

  document.getElementById("mtrplanfrom")?.addEventListener("click", () => {
    state.planSubMode = "auto";
    state.planFrom = { type: "mtr", code: st.code, nameTc: `${st.tc}站`, lat: st.lat, lng: st.lng };
    state.planFromText = `${st.tc}站`;
    state.planResult = null;
    navigate({ name: "home" }, "plan");
  });
  document.getElementById("mtrplanto")?.addEventListener("click", () => {
    state.planSubMode = "auto";
    state.planTo = { type: "mtr", code: st.code, nameTc: `${st.tc}站`, lat: st.lat, lng: st.lng };
    state.planToText = `${st.tc}站`;
    state.planResult = null;
    navigate({ name: "home" }, "plan");
  });

  let mapOpen = false;
  document.getElementById("mtrmapbtn")?.addEventListener("click", (ev) => {
    mapOpen = !mapOpen;
    ev.currentTarget.setAttribute("aria-expanded", String(mapOpen));
    ev.currentTarget.textContent = mapOpen ? "收起地圖" : "在地圖查看位置";
    const mz = document.getElementById("mtrstamap");
    if (!mz) return;
    if (!mapOpen) { mz.innerHTML = ""; return; }
    mz.innerHTML = `<div id="mtrstamapbox" class="mapbox" style="height:220px;margin:8px 0"></div>`;
    drawMap("mtrstamapbox", [{ lat: st.lat, lng: st.lng, label: `${st.tc}站 (${st.code})` }], { zoom: 16 }).catch(() => {});
  });

  // Nearby Bus/Tram connections (<= 300 m)
  const nearBusZone = document.getElementById("mtrstanearbus");
  if (nearBusZone && st.lat && st.lng && store.GROUPS?.length) {
    const nearGroups = nearestGroups(st.lat, st.lng, 300, 6);
    if (nearGroups.length) {
      nearBusZone.innerHTML = `<details class="bbi-panel" style="margin-top:12px">
        <summary class="bold small" style="cursor:pointer;list-style:none;display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0"><span>🚌 附近巴士／電車站（${nearGroups.length} 個 · 300 米內）</span><span class="dim small" style="white-space:nowrap;flex-shrink:0">展開 ▾</span></summary>
        <div style="margin-top:6px">${nearGroups.map(({ g, dist }) => groupCardHtml(g, `<span class="small accent" style="display:block">距離車站約 ${Math.round(dist)} 米</span>`)).join("")}</div>
      </details>`;
      bindGroupCards(nearBusZone, `返回${st.tc}站`);
    }
  }

  let destroyed = false;
  registerCleanup(() => { destroyed = true; });

  const renderDirBlock = (lineCode, dir, rawTrains, lm, nowParts) => {
    const trains = annotateMtrTrains(rawTrains, lineCode, st.code, dir, nowParts);
    const dirKey = dir === "DOWN" ? "DT" : "UT";
    const seq = lm?.dirs?.[dirKey] || [];
    const defaultDestCode = seq[seq.length - 1];
    const defaultDestTc = mtrStation(defaultDestCode)?.tc || (dir === "UP" ? "上行" : "下行");
    const heading = lineCode === "EAL" && dir === "UP"
      ? "往 羅湖 / 落馬洲 / 上水"
      : lineCode === "TKL" && dir === "UP"
        ? "往 寶琳 / 康城"
        : `往 ${defaultDestTc}`;

    if (!trains.length) {
      const lSt = mtrLineServiceStatus(lineCode, nowParts);
      const emptyLabel = lSt.state === "ended"
        ? `尾班車已過（頭班約 ${fmtMin(lSt.firstMin)}）`
        : lSt.state === "not_started"
          ? `未開出（頭班約 ${fmtMin(lSt.firstMin)}）`
          : "暫無即將開出列車";
      return `<div style="margin-top:8px"><div class="bold small dim">${esc(heading)}</div><p class="dim small" style="margin:4px 0 0">${esc(emptyLabel)}</p></div>`;
    }

    const lastTrain = trains.find((t) => t.isLast || t.isBorderLast);
    const lastWarn = lastTrain
      ? `<div class="lastcount" role="alert" style="margin:4px 0">⏰ ${lastTrain.isBorderLast ? `往${esc(lastTrain.destTc)}過境` : ""}尾班車倒數：${lastTrain.ttnt <= 0 ? "即將到達" : `仲有 ${lastTrain.ttnt} 分鐘`}（${clockOf(lastTrain.iso)}）· 錯過就冇車</div>`
      : "";

    return `<div style="margin-top:8px">
      <div class="bold small" style="margin-bottom:4px">${esc(heading)}</div>
      ${lastWarn}
      <div>${trains.slice(0, 4).map((t, idx) => `
        <div class="mtr-train-row">
          <div style="display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap">
            ${t.plat ? `<span class="mtr-plat" style="--mtr-c:${esc(lm.color)}" title="${esc(t.plat)}號月台">${esc(t.plat)}</span>` : ""}
            <span class="${idx === 0 ? "bold" : ""}">往 ${esc(t.destTc)}</span>
            ${t.isFirst ? `<span class="badge first" style="margin:0">頭班車</span>` : ""}
            ${t.isLast ? `<span class="badge last" style="margin:0">尾班車</span>` : ""}
            ${t.isBorderLast ? `<span class="badge last" style="margin:0">過境尾班</span>` : ""}
            ${t.viaRacecourse ? `<span class="badge" style="margin:0;background:#7c3aed;color:#fff">🏇 經馬場（不停火炭）</span>` : ""}
          </div>
          <div style="text-align:right;white-space:nowrap;flex-shrink:0">
            <span class="${idx === 0 ? "accent bold" : "bold"}" style="font-size:${idx === 0 ? "17px" : "14px"}">${t.ttnt <= 0 ? "即將到達" : `${t.ttnt} 分鐘`}</span>
            <span class="dim small" style="margin-left:4px">${clockOf(t.iso)}</span>
          </div>
        </div>`).join("")}
      </div>
    </div>`;
  };

  const loadLive = async (silent = false) => {
    const statusEl = document.getElementById("mtrstastatus");
    if (statusEl && !silent) statusEl.textContent = "載入港鐵即時班次中…";
    const [statusMap, ...scheds] = await Promise.all([
      fetchMtrStatus().catch(() => new Map()),
      ...st.lines.map((lc) => fetchMtrSchedule(lc, st.code)),
    ]);
    if (destroyed || state.view.name !== "mtr-station" || state.view.code !== st.code) return;

    const nowParts = hktNow();
    const linesEl = document.getElementById("mtrstalines");
    const alertsEl = document.getElementById("mtrstaalerts");
    const nightEl = document.getElementById("mtrstanight");

    const topAlerts = [];
    let anyTrainLive = false;
    let anyStale = false;
    let maxStale = 0;

    const cards = st.lines.map((lc, i) => {
      const lm = mtrLine(lc);
      const sc = scheds[i];
      const inc = statusMap.get(lc);
      const hasLive = Boolean(sc && (sc.UP.length || sc.DOWN.length));
      if (hasLive) anyTrainLive = true;
      if (sc?.stale) { anyStale = true; maxStale = Math.max(maxStale, sc.staleMin || 1); }

      if (sc?.suspended || inc?.severity === "red") {
        topAlerts.push(`🔴 <strong>${esc(lm.tc)}</strong>：${esc(sc?.statusMsg || inc?.message || "列車服務暫停或嚴重受阻")}`);
      } else if (sc?.isdelay || inc?.severity === "yellow") {
        topAlerts.push(`🟡 <strong>${esc(lm.tc)}</strong>：${esc(inc?.message || "列車延誤，車程可能較平常長")}`);
      }
      if (sc?.hasRacecourse) {
        topAlerts.push(`🏇 <strong>東鐵綫賽馬日特別班次</strong>：標有「經馬場」嘅列車將<strong>不停火炭站</strong>，往火炭請搭下一班常規列車。`);
      }

      const lSt = mtrLineServiceStatus(lc, nowParts, { hasLiveTrains: hasLive });
      const overnightBadge = lSt.state === "overnight"
        ? `<span class="tag green" style="margin-left:6px">🌙 ${esc(lSt.label || "通宵服務進行中")}</span>`
        : "";
      const borderHtml = lc === "EAL" && !st.crossBorder
        ? mtrCrossBorderStatus(st.code, nowParts, sc?.UP || []).map((b) => `<div class="peak" style="margin:6px 0;padding:7px 10px;font-size:13px">${esc(b.text)}</div>`).join("")
        : "";

      const bodyHtml = !sc
        ? `<p class="dim small" style="margin:6px 0 0">暫未能連接港鐵即時班次伺服器，請稍後重試。</p>`
        : sc.suspended
          ? `<p class="err bold small" style="margin:6px 0 0">🔴 ${esc(sc.statusMsg || "此綫現時暫停服務")}</p>`
          : `${renderDirBlock(lc, "UP", sc.UP, lm, nowParts)}${renderDirBlock(lc, "DOWN", sc.DOWN, lm, nowParts)}`;

      return `<div class="card" style="border-left:5px solid ${esc(lm.color)}">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <div>${linePillHtml(lc, true)}${overnightBadge}</div>
          <button type="button" class="btn2" data-mtrline="${esc(lc)}" style="min-height:30px;padding:3px 10px;font-size:12px">全綫車站 →</button>
        </div>
        ${borderHtml}
        ${bodyHtml}
      </div>`;
    });

    if (alertsEl) {
      alertsEl.innerHTML = [
        anyStale ? `<div class="stalebar" role="status">📡 訊號較弱，暫用 <strong>${maxStale} 分鐘前</strong> 班次資料。</div>` : "",
        ...topAlerts.map((a) => `<div class="peak" role="alert" style="margin:6px 0">${a}</div>`),
      ].join("");
    }
    if (linesEl) {
      linesEl.innerHTML = cards.join("");
      bindMtrNav(linesEl, `返回${st.tc}站`);
    }
    if (statusEl) {
      statusEl.textContent = `即時班次已更新（${clockOf(new Date())}）`;
    }

    // Post-last-train 🌙 overnight bus suggestions
    if (nightEl) {
      const allEnded = !anyTrainLive && st.lines.every((lc) => {
        const s = mtrLineServiceStatus(lc, nowParts).state;
        return s === "ended" || s === "in_transit";
      });
      if (allEnded) {
        const alts = findOvernightBusesNearStation(st, 4);
        nightEl.innerHTML = alts.length
          ? `<div class="nightbox" id="mtrnightalts">
              <div class="bold small" style="color:#a5b4fc;margin-bottom:6px">🌙 尾班車已過 · 附近通宵巴士建議</div>
              <div style="display:flex;flex-direction:column;gap:6px">
                ${alts.map((a) => `<button type="button" class="tapblock" data-route="${a.r.idx}" data-seq="${a.seq}" style="padding:6px 0;border-top:1px solid var(--border)"><span class="routeno" style="font-size:16px">${esc(a.r.route)}</span>${coChips(a.r.cos)} <span class="bold small">往${esc(a.r.destTc)}</span><span class="dim small" style="display:block">於「${esc(a.stopNameTc)}」（約 ${a.dist} 米）上車</span></button>`).join("")}
              </div>
            </div>`
          : "";
        if (alts.length) bindRouteCards(nightEl, `返回${st.tc}站`);
      } else {
        nightEl.innerHTML = "";
      }
    }
  };

  document.getElementById("mtrstarefresh")?.addEventListener("click", () => {
    clearMtrCache();
    loadLive(false);
  });
  await loadLive(false);
  setRefreshTimer(() => {
    if (state.view.name === "mtr-station" && state.view.code === st.code && !document.hidden) loadLive(true);
  }, 30000);
}

// =========================================================================
// 3. MTR Line Spine Detail View (view: { name: "mtr-line", lineCode })
// =========================================================================
export async function renderMtrLine($app, lineCode, backLabel) {
  const loaded = await loadMtr();
  const lc = String(lineCode || "").toUpperCase();
  const lm = loaded ? mtrLine(lc) : null;
  if (!lm) {
    $app.innerHTML = `<button class="accent bold" id="back">← 返回</button><p class="err">搵唔到港鐵路綫「${esc(lineCode)}」。</p>${footerHtml()}`;
    document.getElementById("back")?.addEventListener("click", goBack);
    return;
  }

  const dirKeys = Object.keys(lm.dirs || {});
  if (!dirKeys.includes(state.mtrLineDir)) state.mtrLineDir = dirKeys[0] || "UT";
  const dirLabel = (dk) => {
    const seq = lm.dirs[dk] || [];
    const firstTc = mtrStation(seq[0])?.tc || "";
    const lastTc = mtrStation(seq[seq.length - 1])?.tc || "";
    return `${firstTc} → ${lastTc}`;
  };

  const seq = lm.dirs[state.mtrLineDir] || [];
  let cumMin = 0;
  const rows = [];
  seq.forEach((sc, i) => {
    if (i > 0) cumMin += mtrStore.edgeMap.get(`${lc}|${seq[i - 1]}|${sc}`) ?? 3;
    const st = mtrStation(sc);
    if (!st) return;
    rows.push({ st, cumMin, idx: i, isBranch: false });
    // Parallel Racecourse (馬場 RAC) branch sits alongside Fo Tan (FOT) on East Rail Line
    if (lc === "EAL" && sc === "FOT") {
      const rac = mtrStation("RAC");
      if (rac) {
        const prevCode = seq[i - 1];
        const prevCum = i > 0 ? cumMin - (mtrStore.edgeMap.get(`${lc}|${prevCode}|FOT`) ?? 3) : 0;
        const racEdge = mtrStore.edgeMap.get(`${lc}|${prevCode}|RAC`) ?? 3;
        rows.push({ st: rac, cumMin: prevCum + racEdge, idx: i, isBranch: true });
      }
    }
  });

  const lineSpecial = mtrSpecialServiceNotice(hktNow());
  const lineHasOvernight = lineSpecial && !(lineSpecial.excludeLines || []).includes(lc);

  $app.innerHTML = `
    <button class="accent bold" id="back">← ${esc(backLabel || "返回港鐵")}</button>
    <div style="margin-top:8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <span class="mtr-pill" style="--mtr-c:${esc(lm.color)};font-size:15px;padding:4px 12px">${esc(lm.tc)}</span>
      <span class="dim small">${esc(lm.en)} · 全程約 ${cumMin} 分鐘 · 共 ${seq.length} 站${lc === "EAL" ? "（另設馬場支線）" : ""}</span>
    </div>
    ${lineHasOvernight ? `<div class="peak" role="status" style="margin:6px 0">🌙 <span class="accent">${esc(lineSpecial.titleTc)}</span><div class="dim small" style="font-weight:400;margin-top:2px">${esc(lineSpecial.detailTc)}</div></div>` : ""}
    ${lm.firstClass ? `<div class="mtr-firstclass small">🎫 <strong>東鐵綫設有頭等車廂</strong>（第 4／6 卡）：上車前須於月台「頭等核准器」拍卡，額外車費等同該段東鐵綫普通車費（不適用 $2 優惠）。</div>` : ""}
    ${lm.noTwoDollar ? `<div class="peak" style="margin:6px 0;font-size:13px">✈️ 機場快綫不適用 $2 長者／樂悠咭乘車優惠。</div>` : ""}
    <div id="mtrlinestatus"></div>
    <div class="seg ${dirKeys.length > 2 ? "seg2" : "seg2"}" id="mtrlinedirs" role="group" aria-label="行駛方向" style="margin:10px 0">
      ${dirKeys.map((dk) => `<button type="button" data-ldir="${esc(dk)}" class="${state.mtrLineDir === dk ? "on" : ""}" style="font-size:13px">${esc(dirLabel(dk))}</button>`).join("")}
    </div>
    <div class="chips" style="margin:4px 0 8px">
      <button type="button" class="btn2" id="mtrlinenearest">📍 最近車站</button>
      <button type="button" class="btn2" id="mtrlinealight">🔔 港鐵落車提醒</button>
    </div>
    <div id="mtrlinenearestmsg"></div>
    <ol class="mtr-spine" style="--mtr-c:${esc(lm.color)}" id="mtrlinespine">
      ${rows.map(({ st, cumMin: cm, idx, isBranch }) => {
        const others = st.lines.filter((o) => o !== lc);
        return `<li id="mtr-spine-${esc(st.code)}"${isBranch ? ` class="mtr-branch"` : ""}>
          <div class="card" style="margin:0;padding:10px 12px${isBranch ? ";border-style:dashed;border-color:#7c3aed" : ""}">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
              <button type="button" class="tapblock" data-mtrsta="${esc(st.code)}" style="flex:1;min-width:0">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <span class="stopname" style="font-size:16px">${esc(st.tc)}</span>
                  <span class="dim" style="font-size:11px">${esc(st.code)}</span>
                  ${st.racecourseOnly ? `<span class="badge" id="mtr-rac-badge" style="margin:0;background:#7c3aed;color:#fff;font-size:11px">🏇 賽馬日限定</span>` : ""}
                  ${others.map((o) => `<span class="mtr-dot" style="--mtr-c:${esc(mtrLine(o)?.color || "#888")}" title="轉乘 ${esc(mtrLine(o)?.tc || o)}"></span>`).join("")}
                </div>
                <span class="dim small" style="display:block">${esc(st.en)}${st.racecourseOnly ? ` · 沙田賽馬日特別支線（經此站不停火炭）· 約 ${cm} 分鐘` : `${idx === 0 ? " · 起點站" : ` · 約 ${cm} 分鐘`}${others.length ? ` · 可轉乘 ${others.map((o) => mtrLine(o)?.tc || o).join("、")}` : ""}`}</span>
              </button>
              <span class="accent small bold" style="white-space:nowrap">即時班次 →</span>
            </div>
          </div>
        </li>`;
      }).join("")}
    </ol>
    ${footerHtml()}`;

  document.getElementById("back")?.addEventListener("click", goBack);
  bindMtrNav($app, `返回${lm.tc}`);

  document.getElementById("mtrlinedirs")?.querySelectorAll("[data-ldir]").forEach((b) => {
    b.addEventListener("click", () => {
      state.mtrLineDir = b.dataset.ldir;
      triggerRender();
    });
  });

  document.getElementById("mtrlinealight")?.addEventListener("click", () => {
    state.alightMode = "mtr";
    state.alightMtrLine = lc;
    state.alightMtrFrom = seq[0] || null;
    state.alightMtrTo = seq[seq.length - 1] || null;
    navigate({ name: "home" }, "remind");
  });

  // 📍 最近車站 jump along this line
  document.getElementById("mtrlinenearest")?.addEventListener("click", () => {
    startLocWatch();
    const loc = getUserLoc();
    const msg = document.getElementById("mtrlinenearestmsg");
    if (!loc) {
      if (msg) msg.innerHTML = `<p class="dim small">正在取得你的位置…</p>`;
      return;
    }
    let best = null;
    for (const { st } of rows) {
      if (!st.lat || !st.lng) continue;
      const d = Math.hypot((st.lat - loc.lat) * 111000, (st.lng - loc.lng) * 102000);
      if (!best || d < best.d) best = { st, d };
    }
    if (!best) return;
    if (msg) msg.innerHTML = `<p class="small bold accent" style="margin:4px 0">📍 最近車站：${esc(best.st.tc)}站（約 ${best.d >= 1000 ? `${(best.d / 1000).toFixed(1)} 公里` : `${Math.round(best.d)} 米`}）</p>`;
    const el = document.getElementById(`mtr-spine-${best.st.code}`);
    if (el) {
      el.querySelector(".card")?.setAttribute("style", "margin:0;padding:10px 12px;outline:2px solid var(--accent)");
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  });

  // Live incident check for this line
  let lineCancelled = false;
  registerCleanup(() => { lineCancelled = true; });
  fetchMtrStatus().then((statusMap) => {
    if (lineCancelled) return;
    const inc = statusMap.get(lc);
    const sz = document.getElementById("mtrlinestatus");
    if (sz && inc) {
      sz.innerHTML = `<div class="peak" role="alert" style="margin:8px 0">${inc.severity === "red" ? "🔴" : "🟡"} <strong>${esc(inc.label)}</strong>：${esc(inc.message)}</div>`;
    }
  }).catch(() => {});

  // Live Racecourse (RAC) open/closed colour & dim state on East Rail Line
  if (lc === "EAL") {
    fetchMtrSchedule("EAL", "RAC").then((sc) => {
      if (lineCancelled) return;
      const li = document.getElementById("mtr-spine-RAC");
      const badge = document.getElementById("mtr-rac-badge");
      if (!li || !sc?.ok) return;
      const isOpen = !sc.suspended && ((sc.UP?.length || 0) > 0 || (sc.DOWN?.length || 0) > 0);
      li.classList.toggle("mtr-rac-open", isOpen);
      li.classList.toggle("mtr-rac-closed", !isOpen);
      if (badge) {
        badge.textContent = isOpen ? "🏇 今日開放" : "🏇 賽馬日限定 · 未開放";
        badge.style.background = isOpen ? "#16a34a" : "var(--surface2)";
        badge.style.color = isOpen ? "#fff" : "var(--dim)";
      }
    }).catch(() => {});
  }
}
