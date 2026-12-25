import { APP_VERSION, BOARD_PIN_KEY, CO_LABEL } from "../constants.js";
import { clearEtaCache, clocksHtml, etaStatusHtml, liveEtasAtStop } from "../eta.js";
import { bindFareChips, boardingFare, excludedNote, fareChipRowHtml, fareText, fareTypeLabel, getFareType } from "../fares.js";
import { bindFavStars, favStarHtml, updateStarButtonVisual } from "../favourites.js";
import { addLocListener, drawMap, locGuidanceHtml, startLocWatch } from "../map.js";
import { loadNotices, noticeHtml, noticesForRoute, suspendedSeqs } from "../notices.js";
import { bindLiveSearch, bindRouteCards, searchFieldHtml } from "../search.js";
import { lastEtaHtml, peakNowBanner, serviceLabel } from "../services.js";
import { goBack, navigate, openBoard, registerCleanup, setRefreshTimer, state, triggerRender } from "../state.js";
import { lsGet, lsSet } from "../storage.js";
import { effTotalStops, groupCode, groupRoutesText, nearestGroups, store } from "../store.js";
import { clockOf, coChips, countdownText, esc, flat, freshEtas, isArrivingEta, mapLimit, specialLabel } from "../utils.js";
import { footerHtml } from "./about.js";

const MAX_BOARD_PINS = 4;

function boardPinKeyOf(g) {
  return `${g.nameTc}|${Math.round(g.lat * 1000)}|${Math.round(g.lng * 1000)}`;
}

function loadBoardPins(g) {
  try {
    const raw = JSON.parse(lsGet(BOARD_PIN_KEY, "{}"));
    const arr = raw?.[boardPinKeyOf(g)];
    return Array.isArray(arr) ? arr.slice(0, MAX_BOARD_PINS) : [];
  } catch {
    return [];
  }
}

function saveBoardPins(g, pins) {
  try {
    const raw = JSON.parse(lsGet(BOARD_PIN_KEY, "{}")) || {};
    const k = boardPinKeyOf(g);
    if (pins.length) raw[k] = pins.slice(0, MAX_BOARD_PINS);
    else delete raw[k];
    const keys = Object.keys(raw);
    if (keys.length > 40) delete raw[keys[0]];
    lsSet(BOARD_PIN_KEY, JSON.stringify(raw));
  } catch { /* ignore */ }
}

function boardRowHtml(row, viaTc, g) {
  const r = row.r, nowMs = Date.now();
  const notices = noticesForRoute(r);
  const susp = suspendedSeqs(notices).has(row.seq);
  const reloc = notices.some((n) => n.kind === "relocated" && n.status === "active" && n.stopSeqs.includes(row.seq));
  const diversion = notices.find((n) => n.kind === "diversion" && n.status === "active");
  const fresh = freshEtas(row.eta.etas, nowMs);
  const first = susp ? null : fresh[0];
  const longLabel = !first && !susp && row.eta.ok ? (row.eta.remarks[0] || serviceLabel(r, undefined, row.seq)) : null;
  const fare = boardingFare(r, row.seq);
  const fareIsFull = fare == null && r.fare != null && r.fare > 0;
  const fareVal = fare != null && fare > 0 ? fare : r.fare != null && r.fare > 0 ? r.fare : null;
  const ft = getFareType();
  const ex = excludedNote(r.route, r.co);

  let countdown;
  if (susp) countdown = `<div class="countdown none">此站暫停使用</div>`;
  else if (row.eta.pending) countdown = `<div class="countdown none">載入中…</div>`;
  else if (row.eta.none) countdown = `<div class="countdown none">未有即時班次資料</div>`;
  else if (!row.eta.ok) countdown = `<div class="countdown none">未能載入班次</div>`;
  else if (first) countdown = `<div class="countdown">${countdownText(first.eta, nowMs)}</div>`;
  else countdown = `<div class="countdown none">${longLabel && longLabel.length > 8 ? "暫無班次" : esc(longLabel || "暫無班次")}</div>`;

  const relevantNotices = notices.filter((n) => n.status === "active" && (n.kind === "diversion" || n.stopSeqs.includes(row.seq)));
  return `<div class="card"><div class="favrow">${favStarHtml({ id: `route-stop|${r.idx}|${g ? g.idx : ""}`, kind: "route-stop", routeIdx: r.idx, route: r.route, co: r.co, destTc: r.destTc, groupIdx: g ? g.idx : null, stopNameTc: g ? g.nameTc : "", seq: row.seq })}<div style="flex:1;min-width:0">
    <button class="tapblock" data-route="${r.idx}" data-seq="${row.seq}" aria-label="路線 ${esc(r.route)} 往 ${esc(r.destTc)}，查看沿途車站">
      <span class="routeno">${esc(r.route)}</span>${r.co === "TRAM" ? `<span class="co co-TRAM">${r.bound === "E" ? "東行" : "西行"}</span>` : coChips(r.cos)}${specialLabel(r) ? `<span class="special">${specialLabel(r)}</span>` : ""}${susp ? `<span class="badge suspended">此站暫停使用</span>` : reloc ? `<span class="badge relocated">車站已遷移</span>` : diversion ? `<span class="badge diversion">沿途改道</span>` : ""}
      <span class="stopname ${first ? "pad-count" : "pad-none"}" style="display:block;text-decoration:none;margin-top:2px">往 ${esc(r.destTc)}</span>
      <span class="enname pad-count" style="display:block">to ${esc(r.destEn)}</span>
      ${longLabel && longLabel.length > 8 ? `<span class="small bold warn-text" style="display:block;margin-top:3px">${esc(longLabel)}</span>` : ""}
      ${viaTc ? `<span class="accent bold small" style="display:block">經 ${esc(viaTc)}</span>` : ""}
      ${lastEtaHtml(fresh, r, row.seq)}
      ${first && isArrivingEta(first.eta, nowMs) ? `<span class="accent bold small" style="display:block">${r.co === "TRAM" ? "🚋" : "🚌"} 即將到站</span>` : ""}
      ${fareVal != null ? `<span class="fareline" style="display:block">${r.src === "tram" ? "劃一車費" : fareIsFull ? "全程車費" : "上車車費"}${ft !== "adult" ? `（${fareTypeLabel()}）` : ""} ${fareText(fareVal, r.route, r.co)}${fareIsFull || r.src === "tram" ? "" : "（分段）"}${ex ? ` · <span class="warn-text bold">${ex}</span>` : ""}</span>` : `<span class="fareline" style="display:block">車費不詳</span>`}
      <span class="accent bold small" style="display:block;margin-top:3px">查看沿途車站 →</span>
    </button>
    ${relevantNotices.map((n) => noticeHtml(n, false)).join("")}
    ${first ? clocksHtml(fresh, r, row.seq) : ""}
    </div></div>
    ${countdown}
  </div>`;
}

function safeBoardRowHtml(row, viaTc, g) {
  try { return boardRowHtml(row, viaTc, g); }
  catch (err) {
    console.error(err);
    return `<div class="card"><span class="routeno">${esc(row.r.route)}</span> <span class="dim small">往${esc(row.r.destTc)} · 呢行暫時顯示唔到</span></div>`;
  }
}

function drawBoard(g, rows) {
  const list = document.getElementById("boardlist");
  if (!list || !rows) return;
  const q = state.boardQuery.trim();
  const fq = flat(q);
  const viaOf = (row) => {
    if (!fq) return null;
    const r = row.r;
    for (let i = row.seq; i < r.stopIdxs.length; i++) {
      const s = store.STOPS[r.stopIdxs[i]];
      if (s.flatTc.includes(fq) || s.flatEn.includes(fq)) return s.nameTc;
    }
    return null;
  };
  const match = (row) => {
    if (!q) return { via: null };
    const r = row.r;
    const qUp = q.toUpperCase().replace(/\s+/g, "");
    if (/^[A-Z]*\d[A-Z0-9]*$/.test(qUp) || /^[A-Z]$/.test(qUp)) {
      return r.routeUp.startsWith(qUp) ? { via: null } : null;
    }
    if (
      r.destFlatTc.includes(fq) || r.destFlatEn.includes(fq)
      || r.cos.some((c) => (CO_LABEL[c] || "").includes(q) || c.toLowerCase() === q.toLowerCase())
    ) return { via: null };
    const via = viaOf(row);
    return via ? { via } : null;
  };
  const isSuspended = (row) => suspendedSeqs(noticesForRoute(row.r)).has(row.seq);
  const dedupRows = (() => {
    const by = new Map();
    for (const row of rows) {
      const k = `${row.r.co}|${row.r.route}|${row.r.destFlatTc}`;
      const prev = by.get(k);
      if (!prev) { by.set(k, row); continue; }
      const sc = (x) => (x.terminus ? 2 : x.eta.etas.length ? 0 : 1);
      if (sc(row) < sc(prev)) by.set(k, row);
    }
    return [...by.values()];
  })();
  const pins = loadBoardPins(g);
  const pinSet = new Set(pins);
  const pinIdOf = (r) => (r.co === "TRAM" ? r.destTc : r.routeUp);
  const allRouteNos = [...new Set(dedupRows.filter((r) => !r.terminus).map((r) => pinIdOf(r.r)))]
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));

  // Render #8 multi-route pin filter bar on stops serving >= 4 routes
  const pinBar = document.getElementById("boardpinbar");
  if (pinBar) {
    if (allRouteNos.length >= 4) {
      const orderedNos = [...pins.filter((p) => allRouteNos.includes(p)), ...allRouteNos.filter((n) => !pinSet.has(n))];
      const shownNos = state.boardPinExpanded ? orderedNos : orderedNos.slice(0, 10);
      pinBar.innerHTML = `<div class="pinbar" role="group" aria-label="只睇心水路線（最多 ${MAX_BOARD_PINS} 條）">
        <span class="dim small bold">📌 只睇心水（${pins.length}/${MAX_BOARD_PINS}）：</span>
        ${pins.length ? `<button type="button" class="pinchip" id="boardpinclear">全部</button>` : ""}
        ${shownNos.map((no) => `<button type="button" class="pinchip${pinSet.has(no) ? " on" : ""}" data-pinroute="${esc(no)}" aria-pressed="${pinSet.has(no)}">${esc(no)}</button>`).join("")}
        ${orderedNos.length > 10 ? `<button type="button" class="pinchip" id="boardpinmore">${state.boardPinExpanded ? "收起 ▴" : `更多（+${orderedNos.length - 10}）▾`}</button>` : ""}
      </div>`;
      pinBar.querySelectorAll("[data-pinroute]").forEach((b) => {
        b.addEventListener("click", () => {
          const no = b.dataset.pinroute;
          const cur = loadBoardPins(g);
          const next = cur.includes(no)
            ? cur.filter((x) => x !== no)
            : (cur.length >= MAX_BOARD_PINS ? [...cur.slice(1), no] : [...cur, no]);
          saveBoardPins(g, next);
          drawBoard(g, rows);
        });
      });
      pinBar.querySelector("#boardpinclear")?.addEventListener("click", () => {
        saveBoardPins(g, []);
        drawBoard(g, rows);
      });
      pinBar.querySelector("#boardpinmore")?.addEventListener("click", () => {
        state.boardPinExpanded = !state.boardPinExpanded;
        drawBoard(g, rows);
      });
    } else {
      pinBar.innerHTML = "";
    }
  }

  // Show weak-network stale banner (#13) if any route is serving stale cached ETAs
  const staleRows = dedupRows.filter((row) => row.eta?.stale);
  const staleZone = document.getElementById("boardstale");
  if (staleZone) {
    const maxStale = staleRows.reduce((m, r) => Math.max(m, r.eta.staleMin || 1), 0);
    staleZone.innerHTML = staleRows.length
      ? `<div class="stalebar" role="status">📡 訊號較弱，部分路線暫用 <strong>${maxStale} 分鐘前</strong> 估算（網絡恢復後自動更新）。</div>`
      : "";
  }

  const matched = dedupRows
    .filter((row) => !pinSet.size || pinSet.has(pinIdOf(row.r)))
    .map((row) => ({ row, m: match(row) }))
    .filter((x) => x.m);
  const live = matched
    .filter((x) => !x.row.terminus && x.row.eta.etas.length && !isSuspended(x.row))
    .sort((a, b) => a.row.eta.etas[0].eta.localeCompare(b.row.eta.etas[0].eta));
  const pending = matched
    .filter((x) => !x.row.terminus && x.row.eta.pending && !isSuspended(x.row))
    .sort((a, b) => a.row.r.route.localeCompare(b.row.r.route, "en", { numeric: true }));
  const terminus = matched
    .filter((x) => x.row.terminus)
    .sort((a, b) => a.row.r.route.localeCompare(b.row.r.route, "en", { numeric: true }));
  const noBus = matched
    .filter((x) => !x.row.terminus && !x.row.eta.pending && !(x.row.eta.etas.length && !isSuspended(x.row)))
    .sort((a, b) => a.row.r.route.localeCompare(b.row.r.route, "en", { numeric: true }));
  const searching = q.length > 0 || pinSet.size > 0;
  list.innerHTML = `
    ${searching
      ? `<p class="dim small">搵到 ${matched.length} 個方向${noBus.length ? `，${noBus.length} 個方向暫無班次／不設服務（已喺下面展開）` : ""}</p>`
      : `<p class="dim small">共 ${new Set(matched.map((x) => `${x.row.r.co}|${x.row.r.route}`)).size} 條路線 · ${matched.length} 個方向 · 即時班次 ${live.length} 個方向${pending.length ? ` · 載入中 ${pending.length} 個方向` : ""}${terminus.length ? ` · 終點站 ${terminus.length} 個方向` : ""}${noBus.length ? ` · 暫無班次／不設服務 ${noBus.length} 個方向` : ""}</p>`}
    ${live.map((x) => safeBoardRowHtml(x.row, x.m.via, g)).join("")}
    ${pending.map((x) => safeBoardRowHtml(x.row, x.m.via, g)).join("")}
    ${terminus.length ? `<div class="card"><p class="dim small bold" style="margin:0">終點站（${terminus.length} 個方向）</p>${terminus.map((x) => `<button class="tapblock" data-route="${x.row.r.idx}" data-seq="${x.row.seq}" aria-label="路線 ${esc(x.row.r.route)} 往 ${esc(x.row.r.destTc)}，終點站，查看沿途車站" style="padding:4px 0"><span class="routeno" style="font-size:16px">${esc(x.row.r.route)}</span> <span class="dim small">往${esc(x.row.r.destTc)}方向：終點站</span></button>`).join("")}</div>` : ""}
    ${noBus.length
      ? (searching
          ? `<h2>暫無班次 / 今日不設服務（符合搜尋 ${noBus.length} 條）</h2>` + noBus.map((x) => safeBoardRowHtml(x.row, x.m.via, g)).join("")
          : `<div class="card"><button class="collapsehead" id="expandnobus" aria-expanded="${state.boardExpanded}" aria-label="暫無班次或今日不設服務的路線，共 ${noBus.length} 條，${state.boardExpanded ? "收起" : "展開"}"><span>暫無班次 / 今日不設服務（${noBus.length} 條）</span><span class="expandlabel">${state.boardExpanded ? "收起 ▴" : "展開 ▾"}</span></button><div id="nobuslist" style="display:${state.boardExpanded ? "block" : "none"}">${state.boardExpanded ? noBus.map((x) => safeBoardRowHtml(x.row, x.m.via, g)).join("") : ""}</div></div>`)
      : ""}
    ${!matched.length ? `<p class="dim">冇路線符合「${esc(q)}」。</p>` : ""}`;
  bindRouteCards(list, "返回車站");
  bindFavStars(list, (fav, added, btn) => updateStarButtonVisual(btn, fav, added));
  document.getElementById("expandnobus")?.addEventListener("click", () => {
    state.boardExpanded = !state.boardExpanded;
    drawBoard(g, rows);
  });
}

function dedupBoardEntries(rows) {
  const byKey = new Map();
  for (const row of rows) {
    const k = `${row.r.co}|${row.r.route}|${flat(row.r.destTc.replace(/[(（]循環線[)）]$/, ""))}`;
    const prev = byKey.get(k);
    const score = (x) => (x.terminus ? 10 : x.eta.etas.length ? 0 : x.eta.pending ? 1 : 2) + (x.r.serviceType === 1 ? 0 : 1);
    if (!prev || score(row) < score(prev)) byKey.set(k, row);
  }
  return [...byKey.values()];
}

async function loadBoardInner(g, status, silent) {
  const entries = [...store.groupRoutes[g.idx].entries()].map(([routeIdx, info]) => {
    const r = store.ROUTES[routeIdx];
    const terminus = r.stopIdxs.length > 1 && info.seq >= effTotalStops(r) && info.seq > 1;
    return {
      r,
      seq: info.seq,
      stopIdx: info.stopIdx,
      terminus,
      eta: terminus ? { etas: [], remarks: [], ok: true } : { etas: [], remarks: [], ok: true, pending: true },
    };
  });
  const progressive = !silent && !state.boardCache;
  // Fetch KMB/LWB first (shared single bulk stop-eta per stop -> ~200 ms), then CTB/NLB
  const fetchQueue = entries
    .filter((e) => !e.terminus)
    .sort((a, b) => Number(a.r.src !== "kmb") - Number(b.r.src !== "kmb"));

  if (progressive) {
    state.boardCache = dedupBoardEntries(entries);
    drawBoard(g, state.boardCache);
  }

  let done = 0;
  let flushTimer = null;
  const total = fetchQueue.length;
  const flushProgressive = () => {
    flushTimer = null;
    if (state.view.name !== "board" || state.view.groupIdx !== g.idx) return;
    state.boardCache = dedupBoardEntries(entries);
    drawBoard(g, state.boardCache);
    if (status && done < total) status.textContent = `載入即時班次中（${done}/${total}）…`;
  };
  const scheduleFlush = () => {
    if (!progressive || flushTimer) return;
    flushTimer = setTimeout(flushProgressive, 200);
  };

  try {
    await mapLimit(fetchQueue, 10, async (e) => {
      e.eta = await liveEtasAtStop(e.r, store.STOPS[e.stopIdx]);
      done++;
      scheduleFlush();
    });
  } finally {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  }
  if (state.view.name !== "board" || state.view.groupIdx !== g.idx) return;
  state.boardCache = dedupBoardEntries(entries);
  drawBoard(g, state.boardCache);
  if (status) status.textContent = `即時班次已更新（${clockOf(new Date())}）`;
}

async function loadBoard(g, silent) {
  const status = document.getElementById("boardstatus");
  if (status && !silent) status.textContent = "載入即時班次中…";
  try {
    await loadBoardInner(g, status, silent);
  } catch (err) {
    console.error(err);
    if (status) status.textContent = "未能載入即時班次（網絡或營辦商數據暫時未能連接），唔代表冇車。撳重新整理再試。";
  }
}

export async function renderBoard($app, groupIdx, backLabel, mapOpen) {
  const g = store.GROUPS[groupIdx];
  if (!g) throw new Error("stop not found: " + groupIdx);
  state.boardQuery = "";
  state.boardExpanded = false;
  state.boardCache = null;

  const code = groupCode(g);
  $app.innerHTML = `
    <button class="accent bold" id="back">← ${esc(backLabel || "返回")}</button>
    <div id="boardhead" style="display:flex;align-items:flex-start;gap:4px;margin-top:6px">${favStarHtml({ id: `stop|${g.idx}`, kind: "stop", groupIdx: g.idx, nameTc: g.nameTc, nameEn: g.nameEn, dirTc: groupRoutesText(g) || undefined })}<h2 style="flex:1;min-width:0;margin:8px 0 0">${esc(g.nameTc)}${code ? (g.cos.includes("TRAM") ? `<span class="tramcode" title="電車站編號">${esc(code)}</span>` : ` <span class="dim" style="font-size:14px">(${esc(code)})</span>`) : ""}${coChips(g.cos)}</h2></div>
    <p class="dim small" style="margin-top:2px">${esc(g.nameEn)}</p>
    <div style="display:flex;gap:8px;margin:8px 0"><button type="button" class="btn2" id="planfrom" style="flex:1" aria-label="由${esc(g.nameTc)}出發，喺行程規劃填做起點站">由呢度出發</button><button type="button" class="btn2" id="planto" style="flex:1" aria-label="去${esc(g.nameTc)}，喺行程規劃填做目的地站">去呢度</button></div>
    ${fareChipRowHtml()}
    ${peakNowBanner()}
    <div class="chips"><button class="btn2" id="mapbtn" aria-expanded="${!!mapOpen}">${mapOpen ? "收起地圖" : "在地圖查看位置"}</button></div>
    <div id="boardmap"></div>
    ${etaStatusHtml("boardstatus", 30)}
    <div class="searchrow">${searchFieldHtml("bq", "搜尋此站路線：編號或地點，例如 43X、尖沙咀", "", "搜尋此站路線")}</div>
    <div id="boardpinbar"></div>
    <div id="boardstale"></div>
    <div id="boardlist"></div>
    ${footerHtml()}`;

  document.getElementById("back").addEventListener("click", goBack);
  bindFareChips(() => {
    if (state.boardCache) drawBoard(g, state.boardCache);
    else triggerRender();
  });
  // In-place star toggle on stop header — preserves filter, map, and live ETAs!
  bindFavStars(document.getElementById("boardhead"), (fav, added, btn) => updateStarButtonVisual(btn, fav, added));

  const planWith = (side) => {
    const ep = { type: "group", idx: g.idx };
    if (side === "from") { state.planFrom = ep; state.planFromText = g.nameTc; }
    else { state.planTo = ep; state.planToText = g.nameTc; }
    state.planSubMode = "auto";
    state.planError = "";
    if (!(state.planFrom && state.planTo)) state.planResult = null;
    navigate({ name: "home" }, "plan");
    if (state.planFrom && state.planTo) {
      import(`./plan.js?v=${encodeURIComponent(APP_VERSION)}`).then((m) => m.runPlan());
    }
  };
  document.getElementById("planfrom")?.addEventListener("click", () => planWith("from"));
  document.getElementById("planto")?.addEventListener("click", () => planWith("to"));

  let mapShown = !!mapOpen, showNearby = false, mapHandle = null, removeGuideLoc = null;
  const disposeBoardMap = () => {
    if (mapHandle) { mapHandle.dispose(); mapHandle = null; }
    if (removeGuideLoc) { removeGuideLoc(); removeGuideLoc = null; }
  };
  registerCleanup(disposeBoardMap);

  const drawBoardMap = () => {
    const zone = document.getElementById("boardmap");
    disposeBoardMap();
    if (!mapShown) { zone.innerHTML = ""; return; }
    const nearby = showNearby ? nearestGroups(g.lat, g.lng, 500, 12).filter((x) => x.g.idx !== g.idx) : [];
    zone.innerHTML = `<div class="map" id="mapdiv"></div>
      <div class="chips"><button class="btn2" id="resetmap">重設地圖</button>
      <button class="btn2" id="nearbytoggle" aria-expanded="${showNearby}">${showNearby ? "收起附近車站" : "顯示附近車站"}</button></div>
      <p class="dim small">黃色大 🚌 圖釘係目標站（只得一個）；藍點係你嘅位置${showNearby ? "；小 🚌 圖釘係附近車站，點按睇站名、距離同班次" : ""}。</p>
      <div id="locguide"></div>`;
    const points = [{ lat: g.lat, lng: g.lng, label: "🚌", title: g.nameTc, big: true }];
    nearby.forEach(({ g: ng, dist }) =>
      points.push({
        lat: ng.lat, lng: ng.lng, label: "🚌",
        title: `${ng.nameTc} · ${Math.round(dist)} 米`,
        groupIdx: ng.idx,
        onTap: () => setTimeout(() => openBoard(ng.idx, "返回搜尋", true), 350),
      }),
    );
    mapHandle = drawMap("mapdiv", points, [], { alwaysLoc: true });
    document.getElementById("resetmap")?.addEventListener("click", () => mapHandle?.refit());
    document.getElementById("nearbytoggle")?.addEventListener("click", () => { showNearby = !showNearby; drawBoardMap(); });
    const guide = () => {
      const z = document.getElementById("locguide");
      if (z) z.innerHTML = locGuidanceHtml({ nameTc: g.nameTc, lat: g.lat, lng: g.lng });
    };
    startLocWatch();
    guide();
    removeGuideLoc = addLocListener(guide);
  };

  document.getElementById("mapbtn").addEventListener("click", (e) => {
    mapShown = !mapShown;
    e.target.textContent = mapShown ? "收起地圖" : "在地圖查看位置";
    e.target.setAttribute("aria-expanded", String(mapShown));
    drawBoardMap();
  });
  if (mapShown) drawBoardMap();

  document.getElementById("refreshbtn").addEventListener("click", () => { clearEtaCache(); loadBoard(g, false); });
  bindLiveSearch(document.getElementById("bq"), (value) => {
    state.boardQuery = value;
    drawBoard(g, state.boardCache);
  });
  loadBoard(g, false);
  loadNotices().then(() => {
    if (state.view.name === "board" && state.view.groupIdx === groupIdx) drawBoard(g, state.boardCache);
  });
  setRefreshTimer(() => {
    if (state.view.name === "board" && state.view.groupIdx === groupIdx) loadBoard(g, true);
  }, 30000);
}
