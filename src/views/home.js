import { APP_VERSION, FAV_MAX } from "../constants.js";
import { clearEtaCache, fetchTramNotices, liveEtasAtStop, probeTramLiveStatuses } from "../eta.js";
import {
  autoFavCollection,
  bindFavStars,
  boardPinIdOf,
  FAV_COLLECTIONS,
  favColLabel,
  favColOf,
  favColTabLabel,
  favLabel,
  favNotFound,
  favStarHtml,
  isFavGroup,
  loadBoardPins,
  loadFavColNames,
  loadFavourites,
  moveFavouriteInCollection,
  orderFavouritesByDistance,
  pickFavStopUpcoming,
  resolveActiveFavCollection,
  resolveFavRouteStop,
  resolveFavStop,
  saveFavColNames,
  setFavouriteCollection,
  showFavModal,
} from "../favourites.js";
import { addLocListener, drawMap, getLocStatus, getUserLoc, locGuidanceHtml, startLocWatch } from "../map.js";
import {
  bindGroupCards,
  bindLiveSearch,
  bindRouteCards,
  findPlaces,
  groupCardHtml,
  keypadToggleBtnHtml,
  renderRouteKeypad,
  routeCardHtml,
  searchFieldHtml,
  searchGroups,
  searchRoutes,
  validKeypadChars,
} from "../search.js";
export { validKeypadChars };
import { annotateFirstLast, lastBusCountdownHtml, lastEtaHtml, peakNowBanner, serviceLabel, tramRouteServiceStatus } from "../services.js";
import { goBack, navigate, openBoard, openMtrLine, openMtrStation, openRoute, registerCleanup, setRefreshTimer, state, triggerRender } from "../state.js";
import { groupCode, groupRoutesText, nearestGroups, store } from "../store.js";
import { clockOf, coChips, countdownText, esc, flat, fmtMin, freshEtas, hktNow, mapLimit } from "../utils.js";
import { bindSignalDismiss, fetchTrafficNews, getWeatherHtml } from "../weather.js";
import { footerHtml } from "./about.js";

let ensureHomeLocWatch = null;
let photoModule = null;

function placeHasDistinctEn(p) {
  return Boolean(p?.nameEn && p.nameEn.trim().toLowerCase() !== String(p.nameTc || "").trim().toLowerCase());
}

function renderKeypadZone() {
  renderRouteKeypad(document.getElementById("keypadzone"), {
    open: state.keypadOpen,
    query: state.routeQuery,
    inputId: "rq",
    keypadId: "buskeypad",
    onChange: (next) => {
      state.routeQuery = next;
      state.routeLimit = 30;
      state.routeStopLimit = 15;
      const hasQ = Boolean(next.trim());
      const favzone = document.getElementById("favzone");
      if (favzone) favzone.style.display = hasQ ? "none" : "";
      const intro = document.getElementById("searchintro");
      if (intro) intro.style.display = hasQ ? "none" : "";
      updateRouteResults();
      renderKeypadZone();
    },
  });
}

function renderPhotoZone(zone) {
  if (!zone) return;
  if (!state.photoState.open) {
    if (photoModule) photoModule.renderPhotoSearch(zone, syncSearchBarButtons);
    else zone.innerHTML = "";
    return;
  }
  if (photoModule) {
    photoModule.renderPhotoSearch(zone, syncSearchBarButtons);
    return;
  }
  zone.innerHTML = `<div class="card"><h3 style="margin:0 0 6px">📷 影相搵站</h3><p class="dim small" style="margin:0" role="status">載入影相搵站功能中…</p></div>`;
  const pVer = typeof location !== "undefined" && /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
    ? `${encodeURIComponent(APP_VERSION)}-${Date.now()}`
    : encodeURIComponent(APP_VERSION);
  import(`../photo.js?v=${pVer}`)
    .then((mod) => {
      photoModule = mod;
      const z = document.getElementById("photozone");
      if (z && state.tab === "search" && state.view.name === "home") {
        mod.renderPhotoSearch(z, syncSearchBarButtons);
      }
    })
    .catch(() => {
      const z = document.getElementById("photozone");
      if (z && state.photoState.open) z.innerHTML = `<p class="dim small">未能載入影相搵站功能，請重試。</p>`;
    });
}

function syncSearchBarButtons() {
  const kb = document.getElementById("keypadbtn");
  if (kb) { kb.classList.toggle("on", state.keypadOpen); kb.setAttribute("aria-expanded", String(state.keypadOpen)); }
  const nb = document.getElementById("nearbybtn");
  if (nb) { nb.classList.toggle("on", state.nearbyOpen); nb.setAttribute("aria-expanded", String(state.nearbyOpen)); }
  const pb = document.getElementById("photobtn");
  if (pb) { pb.classList.toggle("on", state.photoState.open); pb.setAttribute("aria-expanded", String(state.photoState.open)); }
}

function favOrderedEntries(activeCol) {
  const all = loadFavourites();
  const inCol = [];
  all.forEach((fav, origIdx) => {
    if (favColOf(fav) === activeCol) inCol.push({ fav, origIdx, colIdx: inCol.length });
  });
  if (state.favSortByDist && !state.favReorderMode) {
    const loc = getUserLoc();
    if (loc && getLocStatus() === "ok") {
      return orderFavouritesByDistance(inCol.map((x) => x.fav), loc.lat, loc.lng)
        .map((x) => ({ fav: x.fav, origIdx: inCol[x.origIdx].origIdx, colIdx: inCol[x.origIdx].colIdx, dist: x.dist }));
    }
  }
  return inCol.map((x) => ({ ...x, dist: null }));
}

function favouritesHtml() {
  const allFavs = loadFavourites();
  const activeCol = resolveActiveFavCollection(allFavs);
  state.favCol = activeCol;
  const counts = { work: 0, home: 0, other: 0 };
  for (const f of allFavs) counts[favColOf(f)]++;
  const colFavsCount = counts[activeCol];

  const colTabs = `<div class="favcols" role="tablist" aria-label="常用時段分類">${FAV_COLLECTIONS.map((c) => {
    const isOn = c.id === activeCol;
    return `<button type="button" role="tab" class="favcolbtn${isOn ? " on" : ""}" data-favcoltab="${c.id}" aria-selected="${isOn}" title="${c.hours}">${esc(favColTabLabel(c.id))} <span style="opacity:.85;font-weight:600">(${counts[c.id]})</span></button>`;
  }).join("")}</div>`;

  const renameBar = state.favReorderMode
    ? `<div style="display:flex;justify-content:flex-end;margin:0 0 8px"><button type="button" id="favrenamebtn" class="btn2 small accent" style="min-height:32px;padding:4px 10px">✎ 更改分類名稱</button></div>`
    : "";

  if (!allFavs.length) {
    state.favSortByDist = false;
    const emptyHeader = `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin:6px 0 4px"><h2 style="font-size:16px;margin:0">★ 我的常用 <span class="dim small">（每分類最多 ${FAV_MAX} 個）</span></h2><button type="button" id="favreorderbtn" class="btn2 small${state.favReorderMode ? " on" : ""}" style="min-height:32px;padding:4px 10px" aria-pressed="${state.favReorderMode}">${state.favReorderMode ? "完成" : "編輯"}</button></div>${colTabs}${renameBar}`;
    return emptyHeader + `<div class="card"><p class="dim small" style="margin:0 0 10px">未有常用。喺車站班次表或路線沿途車站撳 ☆，加入車站或路線（每個時段分類最多 ${FAV_MAX} 個），系統會按時段自動切換並一眼睇下 3 班車。</p><button type="button" class="btn2 accent" id="favgobus">去「🚌 巴士」搜尋加入 →</button></div>`;
  }

  if (colFavsCount <= 1 && !state.favReorderMode) {
    state.favSortByDist = false;
  }
  const entries = favOrderedEntries(activeCol);
  const locStatus = getLocStatus();
  const distNote = state.favSortByDist && !state.favReorderMode
    ? (locStatus === "denied"
        ? `<p class="dim small" style="margin:2px 0 6px" role="status">未有開啟定位，未能按距離排序；改為顯示自訂次序。</p>`
        : locStatus === "unavailable"
          ? `<p class="dim small" style="margin:2px 0 6px" role="status">此裝置未能提供定位，改為顯示自訂次序。</p>`
          : locStatus !== "ok"
            ? `<p class="dim small" style="margin:2px 0 6px" role="status">正在取得你的位置以按距離排序…</p>`
            : "")
    : "";
  const controls = `<span style="display:inline-flex;gap:6px;align-items:center">
      ${colFavsCount > 1 ? `<button type="button" id="favsortdist" class="btn2 small${state.favSortByDist && !state.favReorderMode ? " on" : ""}" style="min-height:32px;padding:4px 10px" aria-pressed="${Boolean(state.favSortByDist && !state.favReorderMode)}">📍 最近優先</button>` : ""}
      <button type="button" id="favreorderbtn" class="btn2 small${state.favReorderMode ? " on" : ""}" style="min-height:32px;padding:4px 10px" aria-pressed="${state.favReorderMode}">${state.favReorderMode ? "完成" : "編輯"}</button>
    </span>`;
  const header = `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin:6px 0 4px"><h2 style="font-size:16px;margin:0">★ 我的常用 <span class="dim small">（${esc(favColLabel(activeCol))} ${colFavsCount}/${FAV_MAX}）</span></h2>${controls}</div>${colTabs}${renameBar}${distNote}${entries.length ? `<div class="dim" id="favlivestatus" style="font-size:12px;margin:0 0 6px;display:flex;align-items:center;gap:6px;flex-wrap:wrap"><span>載入即時班次中…</span></div>` : ""}`;

  if (!entries.length) {
    return header + `<p class="dim small" style="margin:6px 0">「${esc(favColLabel(activeCol))}」暫未有常用。可在此分頁直接加入車站／路線，或喺其他分頁撳「編輯」移動項目到此。</p>`;
  }

  return header + entries.map(({ fav: f, origIdx, colIdx, dist }, displayIdx) => {
    const resolved = f.kind === "stop" ? resolveFavStop(f) : null;
    const dir = f.kind === "stop" ? ((resolved ? groupRoutesText(resolved) : "") || f.dirTc || "") : "";
    const pins = f.kind === "stop" && resolved ? loadBoardPins(resolved) : [];
    const pinHint = pins.length
      ? `<span class="accent bold" style="display:block;font-size:11px;margin-top:2px">📌 只睇心水：${esc(pins.join("、"))}</span>`
      : "";
    const starFav = f.kind === "stop" && dir ? { ...f, dirTc: dir } : f;
    const distBadge = Number.isFinite(dist)
      ? `<span class="small accent bold" style="margin-left:6px">${dist >= 1000 ? `${(dist / 1000).toFixed(1)} 公里` : `${Math.round(dist)} 米`}</span>`
      : "";
    const main = f.kind === "mtr-station"
      ? `<span class="kindbadge">港鐵站</span><span class="stopname" style="font-size:15px">${esc(f.nameTc)}站</span><span class="tramcode" style="background:var(--surface2);color:var(--dim);border:1px solid var(--border)">${esc(f.staCode || "")}</span>${distBadge}<span class="enname" style="display:block;font-size:12px">${esc(f.nameEn || "")}</span>`
      : f.kind === "stop"
        ? `<span class="kindbadge">車站</span><span class="stopname" style="font-size:15px">${esc(f.nameTc)}</span>${distBadge}<span class="enname" style="display:block;font-size:12px">${esc(f.nameEn || "")}</span>${dir ? `<span class="dim" style="display:block;font-size:11px;line-height:1.35;overflow-wrap:anywhere">${esc(dir)}</span>` : ""}${pinHint}`
        : `<span class="kindbadge">路線</span><span class="routeno" style="font-size:17px">${esc(f.route)}</span> <span class="bold" style="font-size:15px">往${esc(f.destTc)}</span>${coChips([f.co])}${distBadge}<span class="dim" style="display:block;font-size:12px">喺 ${esc(f.stopNameTc)} 上車</span>`;
    const reorderBtns = state.favReorderMode && entries.length > 1
      ? `<div class="favreorder"><button type="button" class="btn2" data-favmove="${colIdx}|-1" ${colIdx === 0 ? "disabled" : ""} aria-label="將 ${esc(favLabel(starFav))} 移上" title="移上">↑</button><button type="button" class="btn2" data-favmove="${colIdx}|1" ${colIdx === entries.length - 1 ? "disabled" : ""} aria-label="將 ${esc(favLabel(starFav))} 移下" title="移下">↓</button></div>`
      : "";
    const colMover = state.favReorderMode
      ? `<div class="favmovecol"><span class="dim" style="font-size:11px;align-self:center">分類：</span>${FAV_COLLECTIONS.map((c) => `<button type="button" class="${c.id === activeCol ? "on" : ""}" data-favsetcol="${origIdx}|${c.id}">${esc(favColLabel(c.id))}</button>`).join("")}</div>`
      : "";
    return `<div class="card favcard"><div class="favrow">${favStarHtml(starFav)}<button class="tapblock" data-favopen="${origIdx}" aria-label="常用 ${esc(favLabel(starFav))}，查看即時班次">${main}<span class="dim" id="favlive-${displayIdx}" style="display:block;font-size:13px;line-height:1.4">載入下 3 班車…</span></button>${reorderBtns}</div>${colMover}</div>`;
  }).join("");
}

// #4: Cross-check live TD special traffic news & TD stop notices against saved favourites
async function loadFavouriteAlerts() {
  const zone = document.getElementById("favalerts");
  const allFavs = loadFavourites();
  if (!zone || !allFavs.length) return;
  try {
    const [traffic, noticesMod] = await Promise.all([
      fetchTrafficNews().catch(() => []),
      import("../notices.js").catch(() => null),
    ]);
    if (noticesMod) await noticesMod.loadNotices().catch(() => {});
    const liveZone = document.getElementById("favalerts");
    if (!liveZone || state.tab !== "search" || state.view.name !== "home") return;

    const alerts = [];
    const seen = new Set();
    const favRouteMap = new Map(); // routeUp -> Route
    const favStopNames = [];

    for (const f of allFavs) {
      if (f.kind === "route-stop") {
        const target = resolveFavRouteStop(f);
        const r = target ? store.ROUTES[target.routeIdx] : null;
        if (r && !favRouteMap.has(r.routeUp)) favRouteMap.set(r.routeUp, r);
        if (f.stopNameTc) favStopNames.push(f.stopNameTc);
      } else {
        const g = resolveFavStop(f);
        if (g) {
          favStopNames.push(g.nameTc);
          const gPins = loadBoardPins(g);
          const gPinSet = new Set(gPins);
          for (const ri of store.groupRoutes[g.idx].keys()) {
            const r = store.ROUTES[ri];
            if (!r) continue;
            if (gPinSet.size && !gPinSet.has(boardPinIdOf(r))) continue;
            if (!favRouteMap.has(r.routeUp)) favRouteMap.set(r.routeUp, r);
          }
        }
      }
    }

    // 1. Check live TD special traffic news first (highest priority) mentioning favourite routes
    for (const item of traffic || []) {
      const body = [item?.headingTc, item?.detailTc, item?.contentTc].filter(Boolean).join(" · ");
      if (!body) continue;
      for (const [rt, r] of favRouteMap.entries()) {
        const re = new RegExp(`(?:^|[^A-Z0-9])${rt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[^A-Z0-9]|$)`, "i");
        if (re.test(body)) {
          const k = `t|${rt}|${body.slice(0, 40)}`;
          if (!seen.has(k)) {
            seen.add(k);
            alerts.push({ routeIdx: r.idx, badge: rt, title: body.slice(0, 90), kind: "即時交通" });
          }
        }
      }
    }

    // 2. Check active TD bus notices for favourite routes
    if (noticesMod) {
      for (const r of favRouteMap.values()) {
        const ns = noticesMod.noticesForRoute(r).filter((n) => n.status === "active");
        for (const n of ns) {
          const k = `n|${r.routeUp}|${n.title}`;
          if (seen.has(k)) continue;
          seen.add(k);
          alerts.push({
            routeIdx: r.idx,
            badge: r.route,
            title: n.title || n.summary || "特別交通通告",
            kind: "通告",
          });
        }
      }
    }

    // 3. Check live HK Tramways service notices when any favourite involves TRAM
    const hasTramFav = [...favRouteMap.values()].some((r) => r.co === "TRAM");
    if (hasTramFav) {
      const tramNotices = await fetchTramNotices().catch(() => []);
      const firstTram = [...favRouteMap.values()].find((r) => r.co === "TRAM");
      for (const tn of tramNotices || []) {
        const title = String(tn?.t_chinese_title || tn?.t_chinese_content || tn?.english_title || "").trim();
        if (!title) continue;
        const k = `tram|${title.slice(0, 40)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        alerts.push({ routeIdx: firstTram.idx, badge: "電車", title: title.slice(0, 90), kind: "電車通告" });
      }
    }

    // 4. Check live MTR 3-layer incident status when any favourite is an MTR station
    const mtrFavs = allFavs.filter((f) => f.kind === "mtr-station");
    if (mtrFavs.length) {
      try {
        const mtrMod = await import("../mtr.js");
        await mtrMod.loadMtr();
        const statusMap = await mtrMod.fetchMtrStatus();
        const wantedLines = new Set(mtrFavs.flatMap((f) => f.lines || mtrMod.mtrStation(f.staCode)?.lines || []));
        for (const lc of wantedLines) {
          const inc = statusMap.get(lc);
          if (!inc) continue;
          const lm = mtrMod.mtrLine(lc);
          const k = `mtr|${lc}|${inc.message.slice(0, 30)}`;
          if (seen.has(k)) continue;
          seen.add(k);
          alerts.push({ mtrLine: lc, badge: lm?.tc || lc, title: inc.message, kind: inc.label });
        }
      } catch { /* non-fatal */ }
    }

    if (!alerts.length) {
      liveZone.innerHTML = "";
      return;
    }
    const topRoutes = [...new Set(alerts.map((a) => a.badge))].slice(0, 3).join("、");
    const openByDefault = alerts.length <= 2 ? " open" : "";
    liveZone.innerHTML = `<details class="favalert"${openByDefault}>
      <summary><span>⚠️ 常用路線交通提醒（${esc(topRoutes)}${alerts.length > 1 ? ` 等 ${alerts.length} 項` : ""}）</span><span class="dim small">查看 ▾</span></summary>
      <div style="margin-top:6px;display:flex;flex-direction:column;gap:6px">
        ${alerts.slice(0, 6).map((a) => a.mtrLine
          ? `<button type="button" class="tapblock" data-favmtrline="${esc(a.mtrLine)}" style="padding:4px 0;border-top:1px solid var(--border)"><span class="routeno" style="font-size:14px">${esc(a.badge)}</span> <span class="badge" style="background:var(--surface2);color:var(--accent)">${esc(a.kind)}</span> <span class="small">${esc(a.title)}</span></button>`
          : `<button type="button" class="tapblock" data-route="${a.routeIdx}" style="padding:4px 0;border-top:1px solid var(--border)"><span class="routeno" style="font-size:14px">${esc(a.badge)}</span> <span class="badge" style="background:var(--surface2);color:var(--accent)">${esc(a.kind)}</span> <span class="small">${esc(a.title)}</span></button>`).join("")}
      </div>
    </details>`;
    bindRouteCards(liveZone, "返回搜尋");
    liveZone.querySelectorAll("[data-favmtrline]").forEach((b) => {
      b.addEventListener("click", () => openMtrLine(b.dataset.favmtrline, "返回搜尋"));
    });
  } catch { /* non-fatal */ }
}

let favLiveGen = 0;
let lastFavRefreshMs = 0;

function updateFavLiveStatus(activeCol, refreshing = false) {
  const statusEl = document.getElementById("favlivestatus");
  if (!statusEl) return;
  if (refreshing) {
    statusEl.innerHTML = `<span>更新即時班次中…</span>`;
    return;
  }
  const stamp = clockOf(new Date());
  statusEl.innerHTML = `<span>即時班次已更新（${stamp}）</span><button type="button" id="favrefreshbtn" class="accent bold" style="min-height:24px;padding:0 4px;font-size:12px" aria-label="重新整理常用車站即時班次">↻ 重新整理</button><span>· 每 30 秒自動更新</span>`;
  statusEl.querySelector("#favrefreshbtn")?.addEventListener("click", () => {
    clearEtaCache();
    loadFavouriteLive(activeCol, { silent: false, force: true });
  });
}

async function loadFavouriteLive(activeCol, { silent = false, force = false } = {}) {
  const gen = ++favLiveGen;
  const entries = favOrderedEntries(activeCol);
  if (!entries.length) return;
  if (!silent || force) updateFavLiveStatus(activeCol, true);
  await mapLimit(entries, 5, async ({ fav: f }, i) => {
    const zone = document.getElementById(`favlive-${i}`);
    if (!zone || gen !== favLiveGen) return;
    try {
      if (f.kind === "mtr-station") {
        const mtrMod = await import("../mtr.js");
        await mtrMod.loadMtr();
        const st = mtrMod.mtrStation(f.staCode);
        if (!st) { zone.textContent = "搵唔到呢個港鐵站，請移除再加入。"; return; }
        const scheds = await Promise.all(st.lines.map((lc) => mtrMod.fetchMtrSchedule(lc, st.code)));
        if (gen !== favLiveGen || !document.getElementById(`favlive-${i}`)) return;
        const nowParts = hktNow();
        const trains = [];
        st.lines.forEach((lc, idx) => {
          const sc = scheds[idx];
          if (!sc || sc.suspended) return;
          const lm = mtrMod.mtrLine(lc);
          for (const dir of ["UP", "DOWN"]) {
            const ann = mtrMod.annotateMtrTrains(sc[dir] || [], lc, st.code, dir, nowParts);
            if (ann[0]) trains.push({ ...ann[0], lineCode: lc, lineTc: lm?.tc || lc, color: lm?.color || "#53B7E8" });
          }
        });
        trains.sort((a, b) => a.ttnt - b.ttnt);
        const top = trains.slice(0, 3);
        if (!top.length) { zone.textContent = "暫無即將開出列車 · 點按查看"; return; }
        zone.innerHTML = top.map((t, idx) =>
          `<span class="${idx === 0 ? "accent bold" : "dim"}" style="display:block"><span class="mtr-pill" style="--mtr-c:${esc(t.color)};font-size:11px;padding:1px 6px">${esc(t.lineTc)}</span> 往${esc(t.destTc)}${t.plat ? `（${esc(t.plat)}月台）` : ""} · ${t.ttnt <= 0 ? "即將到達" : `${t.ttnt} 分鐘`}${t.isLast || t.isBorderLast ? `<span class="badge last">尾班車</span>` : ""}${t.viaRacecourse ? `<span class="badge" style="background:#7c3aed;color:#fff">經馬場</span>` : ""}</span>`,
        ).join("");
      } else if (f.kind === "route-stop") {
        const target = resolveFavRouteStop(f);
        const r = target ? store.ROUTES[target.routeIdx] : null;
        if (!r) { zone.textContent = "搵唔到呢條路線，請移除再加入。"; return; }
        const res = await liveEtasAtStop(r, store.STOPS[r.stopIdxs[target.seq - 1]]);
        if (gen !== favLiveGen || !document.getElementById(`favlive-${i}`)) return;
        const etas = freshEtas(res.etas, Date.now()).slice(0, 3);
        if (!etas.length) { zone.innerHTML = `${esc(res.remarks[0] || serviceLabel(r, undefined, target.seq) || "暫無班次資料")} · 點按查看`; return; }
        const favFlags = annotateFirstLast(r, target.seq, etas);
        const nowMs = Date.now();
        const staleTag = res.stale ? `<span class="dim" style="font-size:11px"> · 暫用 ${res.staleMin} 分鐘前估算</span>` : "";
        zone.innerHTML = etas.map((e, idx) => `<span class="${idx === 0 ? "accent bold" : "dim"}" style="display:block">${idx === 0 ? "下一班" : "其後"} · ${countdownText(e.eta, nowMs)}（${clockOf(e.eta)}）${favFlags[idx]?.isLast ? `<span class="badge last">尾班車</span>` : ""}${idx === 0 ? staleTag : ""}</span>`).join("")
          + lastEtaHtml(etas, r, target.seq);
      } else {
        const g = resolveFavStop(f);
        if (!g) { zone.textContent = "搵唔到呢個車站，請移除再加入。"; return; }
        const allStopEntries = [...store.groupRoutes[g.idx].entries()]
          .map(([routeIdx, info]) => ({ r: store.ROUTES[routeIdx], seq: info.seq, stopIdx: info.stopIdx }))
          .filter((e) => !(e.r.stopIdxs.length > 1 && e.seq >= e.r.stopIdxs.length));
        const pins = loadBoardPins(g);
        const pinSet = new Set(pins);
        const pinnedEntries = pinSet.size
          ? allStopEntries.filter((e) => pinSet.has(boardPinIdOf(e.r)))
          : [];
        const activePins = pinnedEntries.length ? pins : [];
        const stopEntries = pinnedEntries.length ? pinnedEntries : allStopEntries;
        const results = await mapLimit(stopEntries, 8, async (e) => ({ ...e, eta: await liveEtasAtStop(e.r, store.STOPS[e.stopIdx]) }));
        if (gen !== favLiveGen || !document.getElementById(`favlive-${i}`)) return;
        const nowMs = Date.now();
        const flatItems = results.flatMap((x) => {
          const list = freshEtas(x.eta.etas, nowMs);
          const fl = annotateFirstLast(x.r, x.seq, list);
          return list.map((e, idx) => ({ r: x.r, seq: x.seq, eta: e.eta, rmk: e.rmk, isLast: fl[idx]?.isLast }));
        });
        const upcoming = pickFavStopUpcoming(flatItems, activePins);
        if (!upcoming.length) {
          zone.textContent = activePins.length
            ? `心水路線（${activePins.join("、")}）暫無班次 · 點按查看`
            : "暫無班次資料 · 點按查看";
          return;
        }
        zone.innerHTML = upcoming.map((x, idx) =>
          `<span class="${idx === 0 ? "accent bold" : "dim"}" style="display:block"><span class="routeno" style="font-size:15px;text-decoration:none">${esc(x.r.route)}</span> 往${esc(x.r.destTc)} · ${countdownText(x.eta, nowMs)}（${clockOf(x.eta)}）${x.isLast ? `<span class="badge last">尾班車</span>` : ""}</span>`
          + (x.isLast ? lastBusCountdownHtml(x.eta, true, undefined, x.r.route) : ""),
        ).join("");
      }
    } catch {
      if (!silent) zone.textContent = "未能載入班次 · 點按查看";
    }
  });
  if (gen === favLiveGen && state.tab === "search" && state.view.name === "home") {
    lastFavRefreshMs = Date.now();
    updateFavLiveStatus(activeCol, false);
  }
}

function resolveSearchSubMode() {
  if (state.searchSubMode) return state.searchSubMode;
  return loadFavourites().length > 0 ? "fav" : "bus";
}

function scheduleFavAutoRefresh(activeCol) {
  const entries = favOrderedEntries(activeCol);
  if (!entries.length) {
    if (state.refreshTimer) { clearInterval(state.refreshTimer); state.refreshTimer = null; }
    return;
  }
  setRefreshTimer(() => {
    if (state.tab !== "search" || state.view.name !== "home" || resolveSearchSubMode() !== "fav" || document.hidden) return;
    const curCol = state.favCol || resolveActiveFavCollection(loadFavourites());
    loadFavouriteLive(curCol, { silent: true });
  }, 30000);
}

function renderFavZone() {
  const favzone = document.getElementById("favzone");
  if (!favzone) return;
  favzone.innerHTML = favouritesHtml();
  const favs = loadFavourites();
  const activeCol = state.favCol || resolveActiveFavCollection(favs);

  favzone.querySelector("#favgobus")?.addEventListener("click", () => {
    state.searchSubMode = "bus";
    triggerRender({ scrollTop: true });
  });

  favzone.querySelectorAll("[data-favcoltab]").forEach((b) => {
    b.addEventListener("click", () => {
      state.favCol = b.dataset.favcoltab;
      state.favColManual = true;
      state.favReorderMode = false;
      renderFavZone();
    });
  });
  favzone.querySelectorAll("[data-favopen]").forEach((b) => {
    b.addEventListener("click", () => {
      const f = favs[+b.dataset.favopen];
      if (!f) return;
      if (f.kind === "mtr-station") {
        openMtrStation(f.staCode, "返回搜尋");
      } else if (f.kind === "stop") {
        const g = resolveFavStop(f);
        if (g) openBoard(g.idx, "返回搜尋", true);
        else favNotFound(f);
      } else {
        const target = resolveFavRouteStop(f);
        if (target) openRoute(target.routeIdx, target.seq, "返回搜尋");
        else favNotFound(f);
      }
    });
  });
  bindFavStars(favzone, () => renderFavZone());
  favzone.querySelector("#favreorderbtn")?.addEventListener("click", () => {
    state.favReorderMode = !state.favReorderMode;
    if (state.favReorderMode) state.favSortByDist = false;
    renderFavZone();
  });
  favzone.querySelector("#favrenamebtn")?.addEventListener("click", () => {
    const names = loadFavColNames();
    const wrap = showFavModal(`
      <p class="bold" style="font-size:18px;margin:0 0 4px">更改常用分類名稱</p>
      <p class="dim small" style="margin:0 0 10px">自訂 3 個時段分類名稱（最多 8 字，留空會恢復預設）。</p>
      ${FAV_COLLECTIONS.map((c) => `<label class="dim small" style="display:block;margin-bottom:8px">${c.icon} ${c.hours}<input type="text" id="favcolinp-${c.id}" maxlength="8" value="${esc(names[c.id])}" placeholder="${esc(c.short)}" style="width:100%;margin-top:4px;padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:var(--surface2);color:var(--text)"></label>`).join("")}
      <div style="display:flex;justify-content:flex-end;margin:4px 0 8px"><button type="button" class="dim small" id="favrenamereset" style="text-decoration:underline;min-height:28px">恢復預設名稱</button></div>
      <div class="row">
        <button type="button" class="cancel" id="favrenamecancel">取消</button>
        <button type="button" class="confirm" id="favrenamesave">儲存</button>
      </div>
    `);
    wrap.querySelector("#favrenamecancel")?.addEventListener("click", () => wrap.remove());
    wrap.querySelector("#favrenamereset")?.addEventListener("click", () => {
      saveFavColNames({ work: "", home: "", other: "" });
      wrap.remove();
      renderFavZone();
    });
    wrap.querySelector("#favrenamesave")?.addEventListener("click", () => {
      saveFavColNames({
        work: wrap.querySelector("#favcolinp-work")?.value ?? "",
        home: wrap.querySelector("#favcolinp-home")?.value ?? "",
        other: wrap.querySelector("#favcolinp-other")?.value ?? "",
      });
      wrap.remove();
      renderFavZone();
    });
  });
  favzone.querySelector("#favsortdist")?.addEventListener("click", () => {
    state.favSortByDist = !state.favSortByDist;
    if (state.favSortByDist) {
      state.favReorderMode = false;
      startLocWatch();
      ensureHomeLocWatch?.();
    }
    renderFavZone();
  });
  favzone.querySelectorAll("[data-favmove]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      const [colIdx, delta] = b.dataset.favmove.split("|").map(Number);
      moveFavouriteInCollection(activeCol, colIdx, delta);
      renderFavZone();
    });
  });
  favzone.querySelectorAll("[data-favsetcol]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      const [origIdxStr, nextCol] = b.dataset.favsetcol.split("|");
      const res = setFavouriteCollection(+origIdxStr, nextCol);
      if (res.full) {
        const wrap = showFavModal(`<p class="bold" style="font-size:18px;margin:0">「${esc(favColLabel(nextCol))}」已滿（${FAV_MAX}/${FAV_MAX}）</p><p class="dim small">請先喺該分類移除一個常用再移動。</p><button type="button" class="wide" id="favok">知道</button>`);
        wrap.querySelector("#favok").addEventListener("click", () => wrap.remove());
      } else {
        renderFavZone();
      }
    });
  });
  loadFavouriteLive(activeCol);
  scheduleFavAutoRefresh(activeCol);
  loadFavouriteAlerts();
}

function nearbyBodyHtml() {
  const locStatus = getLocStatus();
  const userLoc = getUserLoc();
  if (locStatus === "locating" || locStatus === "idle") return `<p class="dim" role="status">正在取得你的位置…</p>`;
  if (locStatus === "denied") return `<p class="dim" role="status">未有開啟定位，未能顯示附近車站。請喺瀏覽器／電話設定允許定位後再試；你亦可以用上面搜尋框打站名或地點。</p>`;
  if (locStatus === "unavailable" || !userLoc) return `<p class="dim" role="status">此裝置未能提供定位，未能顯示附近車站；你可以用上面搜尋框打站名或地點。</p>`;
  const near = nearestGroups(userLoc.lat, userLoc.lng, 800, 15);
  if (!near.length) return `<p class="dim" role="status">800 米內搵唔到車站（可能唔喺香港）。</p>`;
  return `<p class="dim small">你附近 800 米內嘅車站，按距離排序；位置只喺你部手機用。</p>`
    + near.map(({ g, dist }) => groupCardHtml(g, `<span class="small accent" style="display:block">${Math.round(dist)} 米 · 步行約 ${Math.max(1, Math.round(dist / 80))} 分鐘</span>`)).join("");
}

function nearbyHtml() {
  if (!state.nearbyOpen) return "";
  return `<h2 style="font-size:16px;margin:14px 0 6px">📍 附近車站</h2>${nearbyBodyHtml()}`;
}

function updateNearbyZone() {
  const zone = document.getElementById("nearbyzone");
  if (!zone) return;
  zone.innerHTML = nearbyHtml();
  bindGroupCards(zone, "返回搜尋", () => { updateNearbyZone(); renderFavZone(); loadFavouriteAlerts(); });
}

function routeResultsHtml(q) {
  if (!q) return "";
  const hits = searchRoutes(q);
  const { place, candidates } = findPlaces(q);
  const stopSearch = searchGroups(q);
  const near = place
    ? nearestGroups(place.lat, place.lng, 800, 15).sort((a, b) => Number(isFavGroup(b.g)) - Number(isFavGroup(a.g)))
    : [];
  const nearIdx = new Set(near.map((x) => x.g.idx));
  const nameStops = stopSearch.groups.filter((g) => !nearIdx.has(g.idx));
  const hasRoutes = hits.length > 0;
  const hasLoc = !!(place || candidates.length || nameStops.length);
  let resultsHtml = "";
  if (hasRoutes) {
    resultsHtml += `${hasLoc ? `<h2>路線</h2>` : ""}<p class="dim small">搵到 ${hits.length} 個方向，顯示首 ${Math.min(state.routeLimit, hits.length)} 個</p>`
      + hits.slice(0, state.routeLimit).map(routeCardHtml).join("")
      + (hits.length > state.routeLimit ? `<button class="btn2" id="moreroutes">顯示更多</button>` : "");
  }
  if (hasLoc) {
    resultsHtml += `<h2>車站 / 地點</h2>`;
    if (candidates.length) {
      resultsHtml += `<p class="dim small">「${esc(q)}」可以指以下地點，請選擇：</p><div class="chips">`
        + candidates.map((p) => `<button class="chip" data-place="${esc(p.id)}" aria-label="查看 ${esc(p.nameTc)} 附近車站">📍 ${esc(p.nameTc)}</button>`).join("")
        + `</div>`;
    }
    if (place) {
      resultsHtml += `<div class="card"><button class="tapblock" data-place="${esc(place.id)}" aria-label="查看 ${esc(place.nameTc)} 附近車站及地圖">
        <span class="bold">📍 ${esc(place.nameTc)}${placeHasDistinctEn(place) ? ` · ${esc(place.nameEn)}` : ""}</span>
        <span class="dim small" style="display:block">附近 ${near.length} 個車站${near.length ? `，最近 ${Math.round(near[0].dist)} 米（步行約 ${Math.max(1, Math.round(near[0].dist / 80))} 分鐘）` : ""} · 查看地圖及車站 →</span>
      </button></div>`
        + near.map(({ g, dist }) => groupCardHtml(g, `<span class="small accent" style="display:block">約 ${Math.round(dist)} 米 · 步行約 ${Math.max(1, Math.round(dist / 80))} 分鐘</span>`)).join("");
    }
    if (stopSearch.fuzzy && nameStops.length) resultsHtml += `<p class="dim small">找不到完全相同名稱，以下係相近名稱嘅車站：</p>`;
    resultsHtml += nameStops.slice(0, state.routeStopLimit).map((g) => groupCardHtml(g)).join("");
    if (nameStops.length > state.routeStopLimit) {
      resultsHtml += `<div style="display:flex;gap:12px;align-items:center"><span class="dim small">共 ${nameStops.length} 個相關車站，顯示首 ${state.routeStopLimit} 個</span><button class="accent bold" id="morestops">顯示更多車站</button></div>`;
    }
  }
  if (!hasRoutes && !hasLoc) {
    resultsHtml = `<p class="dim">找不到相關路線、車站或地點，請試其他路線編號、車站或地點名稱。</p>`;
  }
  return resultsHtml;
}

function updateRouteResults() {
  const zone = document.getElementById("rresults");
  if (!zone) return;
  zone.innerHTML = routeResultsHtml(state.routeQuery.trim());
  document.getElementById("moreroutes")?.addEventListener("click", () => { state.routeLimit += 60; updateRouteResults(); });
  document.getElementById("morestops")?.addEventListener("click", () => { state.routeStopLimit += 30; updateRouteResults(); });
  zone.querySelectorAll("[data-place]").forEach((b) =>
    b.addEventListener("click", () => navigate({ name: "place", placeId: b.dataset.place })),
  );
  bindRouteCards(zone, "返回");
  bindGroupCards(zone, "返回", () => { updateRouteResults(); renderFavZone(); loadFavouriteAlerts(); });
}

function searchSubModeToggleHtml(mode) {
  return `<div class="seg seg4" role="group" aria-label="搜尋模式" style="margin:8px 0 10px">
    <button type="button" data-searchmode="fav" class="${mode === "fav" ? "on" : ""}" aria-pressed="${mode === "fav"}">★ 常用</button>
    <button type="button" data-searchmode="bus" class="${mode === "bus" ? "on" : ""}" aria-pressed="${mode === "bus"}">🚌 巴士</button>
    <button type="button" data-searchmode="mtr" class="${mode === "mtr" ? "on" : ""}" aria-pressed="${mode === "mtr"}">🚇 港鐵</button>
    <button type="button" data-searchmode="tram" class="${mode === "tram" ? "on" : ""}" aria-pressed="${mode === "tram"}">🚋 電車</button>
  </div>`;
}

function homeTopChromeHtml(mode) {
  return `
    <h1>香港巴士、港鐵及電車到站時間</h1>
    <p class="sub">涵蓋九巴、龍運、城巴、嶼巴、港鐵、港鐵巴士及香港電車 · 即時班次來自運輸署及營辦商公開數據。</p>
    <div id="weatherzone">${getWeatherHtml()}</div>${peakNowBanner()}
    <div id="favalerts"></div>
    ${searchSubModeToggleHtml(mode)}`;
}

function bindSearchSubModeToggle($app, curMode) {
  $app.querySelectorAll("[data-searchmode]").forEach((b) => {
    b.addEventListener("click", () => {
      const next = b.dataset.searchmode;
      if (curMode === next) return;
      state.searchSubMode = next;
      triggerRender({ scrollTop: true });
    });
  });
}

function tramDirOfGroup(g) {
  const code = (groupCode(g) || "").toUpperCase();
  if (code.endsWith("E")) return "E";
  if (code.endsWith("W")) return "W";
  const routes = [...(store.groupRoutes[g.idx]?.keys() || [])].map((i) => store.ROUTES[i]);
  if (routes.some((r) => r.bound === "E") && !routes.some((r) => r.bound === "W")) return "E";
  if (routes.some((r) => r.bound === "W") && !routes.some((r) => r.bound === "E")) return "W";
  return null;
}

function renderFavTab($app) {
  $app.innerHTML = `
    ${homeTopChromeHtml("fav")}
    <div id="favzone"></div>
    ${footerHtml()}`;

  bindSearchSubModeToggle($app, "fav");
  bindSignalDismiss();

  let removeFavLoc = null;
  const attachFavLoc = () => {
    if (removeFavLoc) return;
    const unsub = addLocListener(() => {
      if (state.tab !== "search" || state.view.name !== "home" || resolveSearchSubMode() !== "fav") {
        unsub();
        removeFavLoc = null;
        return;
      }
      if (state.favSortByDist && !state.favReorderMode) renderFavZone();
    });
    removeFavLoc = unsub;
    registerCleanup(() => { if (removeFavLoc) { removeFavLoc(); removeFavLoc = null; } });
  };
  ensureHomeLocWatch = attachFavLoc;
  registerCleanup(() => { if (ensureHomeLocWatch === attachFavLoc) ensureHomeLocWatch = null; });
  if (state.favSortByDist) attachFavLoc();

  renderFavZone();

  const onFavResume = () => {
    if (document.hidden || state.tab !== "search" || state.view.name !== "home" || resolveSearchSubMode() !== "fav") return;
    if (Date.now() - lastFavRefreshMs < 10000) return;
    const curCol = state.favCol || resolveActiveFavCollection(loadFavourites());
    if (!favOrderedEntries(curCol).length) return;
    clearEtaCache();
    loadFavouriteLive(curCol, { silent: true });
  };
  document.addEventListener("visibilitychange", onFavResume);
  window.addEventListener("focus", onFavResume);
  registerCleanup(() => {
    document.removeEventListener("visibilitychange", onFavResume);
    window.removeEventListener("focus", onFavResume);
  });
}

function renderTramBrowser($app) {
  const nowParts = hktNow();
  const baseTramRoutes = store.ROUTES.filter((r) => r.co === "TRAM").map((r) => ({
    r,
    st: tramRouteServiceStatus(r, nowParts),
  }));
  let liveOverrides = new Map();
  const isActiveState = (s) => s === "running" || s === "closing" || s === "in_transit";
  const stateRank = (s) => (s === "closing" ? 0 : s === "in_transit" ? 1 : s === "running" ? 2 : s === "not_started" ? 3 : 4);
  const sortTrams = (arr) => arr.sort(
    (a, b) => stateRank(a.st.state) - stateRank(b.st.state) || b.r.stopIdxs.length - a.r.stopIdxs.length,
  );
  const computeTramView = () => {
    const allTramRoutes = baseTramRoutes.map(({ r, st }) => ({ r, st: liveOverrides.get(r.key) || st }));
    const byDir = {
      E: sortTrams(allTramRoutes.filter((x) => x.r.bound === "E")),
      W: sortTrams(allTramRoutes.filter((x) => x.r.bound === "W")),
    };
    const closingCount = allTramRoutes.filter((x) => x.st.state === "closing").length;
    const inTransitCount = allTramRoutes.filter((x) => x.st.state === "in_transit").length;
    const endedCount = allTramRoutes.filter((x) => x.st.state === "ended").length;
    const liveChecked = allTramRoutes.some((x) => x.st.liveVerified);
    const activeE = byDir.E.filter((x) => isActiveState(x.st.state)).length;
    const activeW = byDir.W.filter((x) => isActiveState(x.st.state)).length;
    const someInactive = endedCount > 0 || allTramRoutes.some((x) => x.st.state === "not_started");
    const dirLabel = (arrow, name, total, active) =>
      `${arrow} ${name}（${someInactive ? `${active} 條仍有車` : `${total} 條`}）`;
    let lastBannerHtml = "";
    if (endedCount === allTramRoutes.length && allTramRoutes.length > 0) {
      lastBannerHtml = `<div id="tramlastbanner" class="peak" role="status" style="margin:8px 0 4px">🌙 <span class="accent">今日電車已全部收車</span><div class="dim small" style="font-weight:400;margin-top:2px">各綫首班車約 05:00–07:30 陸續開出${liveChecked ? "（已按實時班次核實）" : "；收車時間按運輸署官方時間表計算"}。</div></div>`;
    } else if (closingCount > 0 || inTransitCount > 0 || endedCount > 0) {
      const bits = [
        closingCount ? `${closingCount} 條總站即將尾班` : "",
        inTransitCount ? `${inTransitCount} 條尾班行駛中` : "",
        endedCount ? `${endedCount} 條已收車` : "",
      ].filter(Boolean).join(" · ");
      const subNote = inTransitCount > 0
        ? `「尾班行駛中」代表總站已開出尾班車，但中途站仍有班次${liveChecked ? "（已按實時班次核實）" : ""}；點入路線可睇各站實時到站時間。`
        : "仍運行路綫已自動排喺最前；收車時間按運輸署官方時間表計算。";
      lastBannerHtml = `<div id="tramlastbanner" class="peak" role="status" style="margin:8px 0 4px">⏰ <span class="accent">電車尾班車提醒（${fmtMin(Math.floor(nowParts.minutes))}）</span> · ${esc(bits)}<div class="dim small" style="font-weight:400;margin-top:2px">${subNote}</div></div>`;
    }
    return {
      byDir,
      lastBannerHtml,
      labelE: dirLabel("→", "東行", byDir.E.length, activeE),
      labelW: dirLabel("←", "西行", byDir.W.length, activeW),
    };
  };

  let curView = computeTramView();
  const allTramGroups = store.GROUPS.filter((g) => g.cos.includes("TRAM"));

  $app.innerHTML = `
    ${homeTopChromeHtml("tram")}
    <div class="stickysearch"><div class="searchrow">${searchFieldHtml("tramq", "電車站名或站編號（如 76W、百德新街）", state.tramStopQuery, "搜尋電車站或站編號")}<button type="button" class="iconbtn${state.tramNearbyOpen ? " on" : ""}" id="tramnearbybtn" aria-expanded="${state.tramNearbyOpen}" aria-label="附近電車站"><span class="ic" aria-hidden="true">📍</span><span class="lb" aria-hidden="true">附近</span></button></div></div>
    <div id="tramnearzone"></div>
    <div id="tramstopresults"></div>
    <div id="trambrowsebody" style="${state.tramStopQuery.trim() ? "display:none" : ""}">
      <div id="tramlastbannerzone">${curView.lastBannerHtml}</div>
      <div class="seg seg2" id="tramdirbar" role="group" aria-label="電車行駛方向" style="margin:10px 0">
        <button type="button" data-tramdir="E" class="${state.tramDir === "E" ? "on" : ""}" aria-pressed="${state.tramDir === "E"}">${curView.labelE}</button>
        <button type="button" data-tramdir="W" class="${state.tramDir === "W" ? "on" : ""}" aria-pressed="${state.tramDir === "W"}">${curView.labelW}</button>
      </div>
      <p class="dim small" style="margin:2px 0 8px">劃一車費：成人 $3.3 · 小童 $1.6 · 65歲或以上長者 $1.5（60–64歲樂悠咭 $2.0，落車付款）</p>
      <div id="tramroutelist"></div>
    </div>
    ${footerHtml()}`;

  bindSearchSubModeToggle($app, "tram");
  bindSignalDismiss();
  loadFavouriteAlerts();

  const syncTramNearBtn = () => {
    const nb = document.getElementById("tramnearbybtn");
    if (!nb) return;
    nb.classList.toggle("on", Boolean(state.tramNearbyOpen));
    nb.setAttribute("aria-expanded", String(Boolean(state.tramNearbyOpen)));
  };

  const tramStatusOpts = (st) => {
    if (st.state === "closing") {
      const m = Math.max(1, Math.round(st.minsLeft));
      return { statusBadge: `<span class="badge last" style="margin:0;white-space:nowrap;flex:none">總站尾班 ${fmtMin(st.lastMin)}（${m} 分鐘）</span>` };
    }
    if (st.state === "in_transit") {
      return { statusBadge: `<span class="badge" style="margin:0;background:var(--warn-bg);color:var(--warn-text);border:1px solid var(--warn-border);white-space:nowrap;flex:none">尾班行駛中</span>` };
    }
    if (st.state === "ended") {
      return { dimmed: true, statusBadge: `<span class="badge" style="margin:0;background:var(--border);color:var(--dim);white-space:nowrap;flex:none">今日已收車</span>` };
    }
    if (st.state === "not_started") {
      return { dimmed: true, statusBadge: `<span class="badge" style="margin:0;background:var(--border);color:var(--dim);white-space:nowrap;flex:none">首班 ${fmtMin(st.firstMin)}</span>` };
    }
    return null;
  };

  const drawTramRoutes = () => {
    const list = document.getElementById("tramroutelist");
    if (!list) return;
    const items = curView.byDir[state.tramDir] || curView.byDir.E;
    list.innerHTML = items.map(({ r, st }) => routeCardHtml(r, tramStatusOpts(st))).join("");
    bindRouteCards(list, "返回電車");
  };

  let tramProbeCancelled = false;
  registerCleanup(() => { tramProbeCancelled = true; });
  probeTramLiveStatuses(baseTramRoutes, nowParts).then((overrides) => {
    if (tramProbeCancelled || !overrides.size || state.view.name !== "home" || state.searchSubMode !== "tram") return;
    liveOverrides = overrides;
    curView = computeTramView();
    const bz = document.getElementById("tramlastbannerzone");
    if (bz) bz.innerHTML = curView.lastBannerHtml;
    const btnE = document.querySelector('#tramdirbar [data-tramdir="E"]');
    const btnW = document.querySelector('#tramdirbar [data-tramdir="W"]');
    if (btnE) btnE.textContent = curView.labelE;
    if (btnW) btnW.textContent = curView.labelW;
    drawTramRoutes();
  }).catch(() => {});

  const drawTramNear = () => {
    const zone = document.getElementById("tramnearzone");
    if (!zone) return;
    if (!state.tramNearbyOpen) { zone.innerHTML = ""; return; }
    const status = getLocStatus();
    const loc = getUserLoc();
    if (status === "denied") {
      zone.innerHTML = `<div class="card"><p class="dim small" style="margin:0">未有開啟定位，未能搵附近電車站。請喺瀏覽器／電話設定允許定位，或直接喺上面輸入電車站編號（如 76W）。</p></div>`;
      return;
    }
    if (status === "unavailable") {
      zone.innerHTML = `<div class="card"><p class="dim small" style="margin:0">此裝置未能提供定位，可直接瀏覽下面路線或輸入車站編號。</p></div>`;
      return;
    }
    if (!loc || status !== "ok") {
      zone.innerHTML = `<div class="card"><p class="dim small" style="margin:0">正在取得你的位置，尋找附近電車站…</p></div>`;
      return;
    }
    const nearTram = nearestGroups(loc.lat, loc.lng, 1500, 40).filter((x) => x.g.cos.includes("TRAM"));
    if (!nearTram.length) {
      zone.innerHTML = `<div class="card"><p class="dim small" style="margin:0">📍 你目前未喺香港島電車沿線 1.5 公里內，可直接瀏覽下面東行／西行路線或輸入站編號。</p></div>`;
      return;
    }
    let bestE = null, bestW = null, fallback = [];
    for (const item of nearTram) {
      const dir = tramDirOfGroup(item.g);
      if (dir === "E" && !bestE) bestE = item;
      else if (dir === "W" && !bestW) bestW = item;
      else if (fallback.length < 2) fallback.push(item);
    }
    const picks = [bestE, bestW].filter(Boolean);
    if (!picks.length) picks.push(...fallback.slice(0, 2));
    zone.innerHTML = `<div style="margin:6px 0 2px"><span class="dim small bold">📍 最近電車站（點擊查看即時班次）</span></div>`
      + picks.map(({ g, dist }) => {
        const dir = tramDirOfGroup(g);
        const dirTag = dir === "E" ? "東行 · " : dir === "W" ? "西行 · " : "";
        return groupCardHtml(g, `<span class="small accent" style="display:block">${dirTag}約 ${Math.round(dist)} 米 · 步行約 ${Math.max(1, Math.round(dist / 80))} 分鐘</span>`);
      }).join("");
    bindGroupCards(zone, "返回電車");
  };

  const drawTramStopSearch = () => {
    const out = document.getElementById("tramstopresults");
    const body = document.getElementById("trambrowsebody");
    if (!out) return;
    const q = state.tramStopQuery.trim();
    if (body) body.style.display = q ? "none" : "";
    if (!q) { out.innerHTML = ""; return; }
    const qUp = q.toUpperCase().replace(/\s+/g, "");
    const fq = flat(q);
    const matches = allTramGroups
      .map((g) => {
        const code = (groupCode(g) || "").toUpperCase();
        if (code === qUp) return { g, rank: 0 };
        if (code && code.startsWith(qUp)) return { g, rank: 1 };
        if (g.flatTc.includes(fq) || g.flatEn.includes(fq)) return { g, rank: 2 };
        return null;
      })
      .filter(Boolean)
      .sort((a, b) => a.rank - b.rank || a.g.nameTc.localeCompare(b.g.nameTc, "zh-Hant"))
      .slice(0, 25);
    if (!matches.length) {
      out.innerHTML = `<p class="dim small">找不到符合「${esc(q)}」嘅電車站，請試車站名（如 銅鑼灣、百德新街）或站編號（如 76W、01E）。</p>`;
      return;
    }
    out.innerHTML = `<p class="dim small">搵到 ${matches.length} 個電車站</p>`
      + matches.map(({ g }) => groupCardHtml(g)).join("");
    bindGroupCards(out, "返回電車");
  };

  document.getElementById("tramnearbybtn")?.addEventListener("click", () => {
    state.tramNearbyOpen = !state.tramNearbyOpen;
    if (state.tramNearbyOpen) startLocWatch();
    syncTramNearBtn();
    drawTramNear();
    if (state.tramNearbyOpen) document.getElementById("tramnearzone")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  document.getElementById("tramdirbar")?.querySelectorAll("[data-tramdir]").forEach((b) => {
    b.addEventListener("click", () => {
      state.tramDir = b.dataset.tramdir;
      document.getElementById("tramdirbar")?.querySelectorAll("[data-tramdir]").forEach((btn) => {
        const on = btn.dataset.tramdir === state.tramDir;
        btn.classList.toggle("on", on);
        btn.setAttribute("aria-pressed", String(on));
      });
      drawTramRoutes();
    });
  });

  bindLiveSearch(document.getElementById("tramq"), (value) => {
    state.tramStopQuery = value;
    if (value.trim() && state.tramNearbyOpen) {
      state.tramNearbyOpen = false;
      syncTramNearBtn();
      drawTramNear();
    }
    drawTramStopSearch();
  });

  const unsubTramLoc = addLocListener(() => {
    if (state.tab === "search" && state.view.name === "home" && resolveSearchSubMode() === "tram" && state.tramNearbyOpen) {
      drawTramNear();
    }
  });
  registerCleanup(unsubTramLoc);

  if (state.tramNearbyOpen) startLocWatch();
  drawTramNear();
  drawTramRoutes();
  drawTramStopSearch();
}

export function renderSearch($app) {
  const mode = resolveSearchSubMode();
  if (mode === "fav") {
    renderFavTab($app);
    return;
  }
  if (mode === "mtr") {
    const topChromeHtml = homeTopChromeHtml("mtr");
    const bindTopChrome = () => {
      bindSearchSubModeToggle($app, "mtr");
      bindSignalDismiss();
      loadFavouriteAlerts();
    };
    $app.innerHTML = `${topChromeHtml}<div class="card"><p class="dim small" style="margin:0">載入港鐵頁面中…</p></div>${footerHtml()}`;
    bindTopChrome();
    const ver = typeof location !== "undefined" && /^(localhost|127\.0\.0\.1)$/.test(location.hostname)
      ? `${encodeURIComponent(APP_VERSION)}-${Date.now()}`
      : encodeURIComponent(APP_VERSION);
    import(`./mtr.js?v=${ver}`).then((m) => {
      if (state.view.name === "home" && state.searchSubMode === "mtr") {
        m.renderMtrBrowser($app, { topChromeHtml, bindTopChrome });
      }
    }).catch(() => {});
    return;
  }
  if (mode === "tram") {
    renderTramBrowser($app);
    return;
  }
  const hasQ = Boolean(state.routeQuery.trim());
  $app.innerHTML = `
    ${homeTopChromeHtml("bus")}
    <div class="stickysearch"><div class="searchrow">${searchFieldHtml("rq", "路線、車站或地點（如 1A、K51）", state.routeQuery, "搜尋路線、車站或地點")}${keypadToggleBtnHtml("keypadbtn", state.keypadOpen, "巴士路線鍵盤")}<button type="button" class="iconbtn${state.nearbyOpen ? " on" : ""}" id="nearbybtn" aria-expanded="${state.nearbyOpen}" aria-label="附近車站"><span class="ic" aria-hidden="true">📍</span><span class="lb" aria-hidden="true">附近</span></button><button type="button" class="iconbtn${state.photoState.open ? " on" : ""}" id="photobtn" aria-expanded="${state.photoState.open}" aria-label="影相搵站"><span class="ic" aria-hidden="true">📷</span><span class="lb" aria-hidden="true">影相</span></button></div></div>
    <div id="keypadzone"></div>
    <div id="nearbyzone"></div>
    <div id="photozone"></div>
    <div id="rresults"></div>
    <p id="searchintro" class="dim" style="${hasQ ? "display:none" : ""}">涵蓋九巴、龍運、城巴、嶼巴、港鐵巴士及香港電車。輸入路線編號、車站或地點名稱，結果會標明「路線」定「車站 / 地點」；點選路線睇沿途各站即時班次，點選車站睇嗰站所有路線。</p>
    ${footerHtml()}`;

  bindSearchSubModeToggle($app, "bus");
  bindSignalDismiss();
  loadFavouriteAlerts();
  renderKeypadZone();
  renderPhotoZone(document.getElementById("photozone"));
  updateNearbyZone();

  let removeNearbyLoc = null;
  const attachNearbyLoc = () => {
    if (removeNearbyLoc) return;
    const unsub = addLocListener(() => {
      if (state.tab !== "search" || state.view.name !== "home" || resolveSearchSubMode() !== "bus") {
        unsub();
        removeNearbyLoc = null;
        return;
      }
      if (state.nearbyOpen) updateNearbyZone();
    });
    removeNearbyLoc = unsub;
    registerCleanup(() => { if (removeNearbyLoc) { removeNearbyLoc(); removeNearbyLoc = null; } });
  };
  ensureHomeLocWatch = attachNearbyLoc;
  registerCleanup(() => { if (ensureHomeLocWatch === attachNearbyLoc) ensureHomeLocWatch = null; });
  if (state.nearbyOpen) attachNearbyLoc();

  document.getElementById("keypadbtn").addEventListener("click", () => {
    state.keypadOpen = !state.keypadOpen;
    if (state.keypadOpen) {
      state.nearbyOpen = false;
      state.photoState.open = false;
      updateNearbyZone();
      renderPhotoZone(document.getElementById("photozone"));
    }
    syncSearchBarButtons();
    renderKeypadZone();
  });

  document.getElementById("nearbybtn").addEventListener("click", () => {
    state.nearbyOpen = !state.nearbyOpen;
    if (state.nearbyOpen) {
      state.keypadOpen = false;
      renderKeypadZone();
      startLocWatch();
      attachNearbyLoc();
    }
    syncSearchBarButtons();
    updateNearbyZone();
    if (state.nearbyOpen) document.getElementById("nearbyzone")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  document.getElementById("photobtn").addEventListener("click", () => {
    state.photoState.open = !state.photoState.open;
    if (state.photoState.open) {
      state.keypadOpen = false;
      renderKeypadZone();
      startLocWatch();
    }
    renderPhotoZone(document.getElementById("photozone"));
    syncSearchBarButtons();
    if (state.photoState.open) document.getElementById("photozone")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  const liveSearchCtrl = bindLiveSearch(document.getElementById("rq"), (value) => {
    state.routeQuery = value;
    state.routeLimit = 30;
    state.routeStopLimit = 15;
    const hasQ = Boolean(value.trim());
    const intro = document.getElementById("searchintro");
    if (intro) intro.style.display = hasQ ? "none" : "";
    if (hasQ && state.nearbyOpen) {
      state.nearbyOpen = false;
      updateNearbyZone();
    }
    if (hasQ && state.photoState.open) {
      state.photoState.open = false;
      renderPhotoZone(document.getElementById("photozone"));
    }
    syncSearchBarButtons();
    if (state.keypadOpen) renderKeypadZone();
    updateRouteResults();
  });

  updateRouteResults();
}

export function renderPlaceNearby($app, placeId) {
  const place = store.PLACES.find((p) => p.id === placeId);
  if (!place) { navigate({ name: "home" }, state.tab, true); return; }
  const near = nearestGroups(place.lat, place.lng, 800, 15);
  $app.innerHTML = `
    <button class="accent bold" id="back">← 返回搜尋</button>
    <h2>📍 ${esc(place.nameTc)} 附近</h2>
    <p class="dim small">${placeHasDistinctEn(place) ? `${esc(place.nameEn)} · ` : ""}800 米內的車站，按距離排序。點選車站查看即時班次。</p>
    <div class="map" id="mapdiv"></div>
    <div class="chips"><button class="btn2" id="resetmap">重設地圖</button></div>
    <div id="locguide"></div>
    ${near.map(({ g, dist }) => groupCardHtml(g, `<span class="small accent" style="display:block">${Math.round(dist)} 米 · 步行約 ${Math.max(1, Math.round(dist / 80))} 分鐘</span>`)).join("") || `<p class="dim">800 米內搵唔到車站。</p>`}
    ${footerHtml()}`;
  document.getElementById("back").addEventListener("click", goBack);
  bindGroupCards($app, "返回搜尋");
  const handle = drawMap(
    "mapdiv",
    [
      { lat: place.lat, lng: place.lng, label: "📍", title: place.nameTc, big: true },
      ...near.map(({ g, dist }) => ({
        lat: g.lat, lng: g.lng, label: "🚌",
        title: `${g.nameTc} · ${Math.round(dist)} 米 · 步行約 ${Math.max(1, Math.round(dist / 80))} 分鐘`,
        groupIdx: g.idx,
        onTap: () => setTimeout(() => openBoard(g.idx, "返回搜尋", true), 350),
      })),
    ],
    [],
    { alwaysLoc: true },
  );
  document.getElementById("resetmap")?.addEventListener("click", () => handle?.refit());
  const guide = () => {
    const z = document.getElementById("locguide");
    if (z) z.innerHTML = locGuidanceHtml({ nameTc: place.nameTc, lat: place.lat, lng: place.lng });
  };
  startLocWatch();
  guide();
  registerCleanup(addLocListener(guide));
}

export function renderNearby($app, groupIdx) {
  const anchor = store.GROUPS[groupIdx];
  if (!anchor) { navigate({ name: "home" }, state.tab, true); return; }
  const near = nearestGroups(anchor.lat, anchor.lng, 800, 15);
  $app.innerHTML = `
    <button class="accent bold" id="back">← 返回搜尋</button>
    <h2>${esc(anchor.nameTc)} 附近</h2>
    <p class="dim small">800 米內的車站，按距離排序。</p>
    <div class="map" id="mapdiv"></div>
    <div class="chips"><button class="btn2" id="resetmap">重設地圖</button></div>
    ${near.map(({ g, dist }) => groupCardHtml(g, `<span class="small accent" style="display:block">${Math.round(dist)} 米 · 步行約 ${Math.max(1, Math.round(dist / 80))} 分鐘</span>`)).join("")}
    ${footerHtml()}`;
  document.getElementById("back").addEventListener("click", goBack);
  bindGroupCards($app, "返回搜尋");
  const handle = drawMap(
    "mapdiv",
    near.map(({ g, dist }) => ({
      lat: g.lat, lng: g.lng, label: "🚌",
      title: `${g.nameTc} · ${Math.round(dist)} 米`,
      big: g.idx === groupIdx,
      groupIdx: g.idx,
      onTap: () => setTimeout(() => openBoard(g.idx, "返回搜尋", true), 350),
    })),
    [],
    { alwaysLoc: true },
  );
  document.getElementById("resetmap")?.addEventListener("click", () => handle?.refit());
}
