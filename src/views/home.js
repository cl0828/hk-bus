import { FAV_MAX } from "../constants.js";
import { liveEtasAtStop } from "../eta.js";
import {
  bindFavStars,
  favLabel,
  favNotFound,
  favStarHtml,
  isFavGroup,
  loadFavourites,
  moveFavourite,
  orderFavouritesByDistance,
  resolveFavRouteStop,
  resolveFavStop,
} from "../favourites.js";
import { addLocListener, drawMap, getLocStatus, getUserLoc, locGuidanceHtml, startLocWatch } from "../map.js";
import {
  bindGroupCards,
  bindLiveSearch,
  bindRouteCards,
  findPlaces,
  groupCardHtml,
  routeCardHtml,
  searchFieldHtml,
  searchGroups,
  searchRoutes,
} from "../search.js";
import { annotateFirstLast, lastBusCountdownHtml, lastEtaHtml, peakNowBanner, serviceLabel } from "../services.js";
import { goBack, navigate, openBoard, openRoute, registerCleanup, state } from "../state.js";
import { groupRoutesText, nearestGroups, store } from "../store.js";
import { clockOf, coChips, countdownText, esc, freshEtas, mapLimit } from "../utils.js";
import { bindSignalDismiss, getWeatherHtml } from "../weather.js";
import { footerHtml } from "./about.js";

let ensureHomeLocWatch = null;
let photoModule = null;

function placeHasDistinctEn(p) {
  return Boolean(p?.nameEn && p.nameEn.trim().toLowerCase() !== String(p.nameTc || "").trim().toLowerCase());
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
  import("../photo.js")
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
  const nb = document.getElementById("nearbybtn");
  if (nb) { nb.classList.toggle("on", state.nearbyOpen); nb.setAttribute("aria-expanded", String(state.nearbyOpen)); }
  const pb = document.getElementById("photobtn");
  if (pb) { pb.classList.toggle("on", state.photoState.open); pb.setAttribute("aria-expanded", String(state.photoState.open)); }
}

function favOrderedEntries() {
  const favs = loadFavourites();
  if (state.favSortByDist && !state.favReorderMode) {
    const loc = getUserLoc();
    if (loc && getLocStatus() === "ok") return orderFavouritesByDistance(favs, loc.lat, loc.lng);
  }
  return favs.map((fav, origIdx) => ({ fav, origIdx, dist: null }));
}

function favouritesHtml() {
  const favs = loadFavourites();
  if (!favs.length) {
    state.favReorderMode = false;
    state.favSortByDist = false;
    return `<h2 style="font-size:16px;margin:14px 0 6px">★ 我的常用 <span class="dim small">（0/${FAV_MAX}）</span></h2><p class="dim small">未有常用。喺車站班次表或路線沿途車站撳 ☆，加入車站或某條路線喺某個站（最多 ${FAV_MAX} 個），之後喺度一眼睇下 3 班車。</p>`;
  }
  if (favs.length <= 1) {
    state.favReorderMode = false;
    state.favSortByDist = false;
  }
  const entries = favOrderedEntries();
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
  const controls = favs.length > 1
    ? `<span style="display:inline-flex;gap:6px;align-items:center">
        <button type="button" id="favsortdist" class="btn2 small${state.favSortByDist && !state.favReorderMode ? " on" : ""}" style="min-height:32px;padding:4px 10px" aria-pressed="${Boolean(state.favSortByDist && !state.favReorderMode)}">📍 最近優先</button>
        <button type="button" id="favreorderbtn" class="btn2 small${state.favReorderMode ? " on" : ""}" style="min-height:32px;padding:4px 10px" aria-pressed="${state.favReorderMode}">${state.favReorderMode ? "完成" : "排序"}</button>
      </span>`
    : "";
  const header = `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin:14px 0 6px"><h2 style="font-size:16px;margin:0">★ 我的常用 <span class="dim small">（${favs.length}/${FAV_MAX}）</span></h2>${controls}</div>${distNote}`;
  return header + entries.map(({ fav: f, origIdx, dist }, displayIdx) => {
    const resolved = f.kind === "stop" ? resolveFavStop(f) : null;
    const dir = f.kind === "stop" ? ((resolved ? groupRoutesText(resolved) : "") || f.dirTc || "") : "";
    const starFav = f.kind === "stop" && dir ? { ...f, dirTc: dir } : f;
    const distBadge = Number.isFinite(dist)
      ? `<span class="small accent bold" style="margin-left:6px">${dist >= 1000 ? `${(dist / 1000).toFixed(1)} 公里` : `${Math.round(dist)} 米`}</span>`
      : "";
    const main = f.kind === "stop"
      ? `<span class="kindbadge">車站</span><span class="stopname" style="font-size:15px">${esc(f.nameTc)}</span>${distBadge}<span class="enname" style="display:block;font-size:12px">${esc(f.nameEn || "")}</span>${dir ? `<span class="dim" style="display:block;font-size:11px;line-height:1.35;overflow-wrap:anywhere">${esc(dir)}</span>` : ""}`
      : `<span class="kindbadge">路線</span><span class="routeno" style="font-size:17px">${esc(f.route)}</span> <span class="bold" style="font-size:15px">往${esc(f.destTc)}</span>${coChips([f.co])}${distBadge}<span class="dim" style="display:block;font-size:12px">喺 ${esc(f.stopNameTc)} 上車</span>`;
    const reorderBtns = state.favReorderMode
      ? `<div class="favreorder"><button type="button" class="btn2" data-favmove="${origIdx}|-1" ${origIdx === 0 ? "disabled" : ""} aria-label="將 ${esc(favLabel(starFav))} 移上" title="移上">↑</button><button type="button" class="btn2" data-favmove="${origIdx}|1" ${origIdx === favs.length - 1 ? "disabled" : ""} aria-label="將 ${esc(favLabel(starFav))} 移下" title="移下">↓</button></div>`
      : "";
    return `<div class="card favcard"><div class="favrow">${favStarHtml(starFav)}<button class="tapblock" data-favopen="${origIdx}" aria-label="常用 ${esc(favLabel(starFav))}，查看即時班次">${main}<span class="dim" id="favlive-${displayIdx}" style="display:block;font-size:13px;line-height:1.4">載入下 3 班車…</span></button>${reorderBtns}</div></div>`;
  }).join("");
}

async function loadFavouriteLive() {
  const entries = favOrderedEntries();
  await mapLimit(entries, 5, async ({ fav: f }, i) => {
    const zone = document.getElementById(`favlive-${i}`);
    if (!zone) return;
    try {
      if (f.kind === "route-stop") {
        const target = resolveFavRouteStop(f);
        const r = target ? store.ROUTES[target.routeIdx] : null;
        if (!r) { zone.textContent = "搵唔到呢條路線，請移除再加入。"; return; }
        const res = await liveEtasAtStop(r, store.STOPS[r.stopIdxs[target.seq - 1]]);
        const etas = freshEtas(res.etas, Date.now()).slice(0, 3);
        if (!etas.length) { zone.innerHTML = `${esc(res.remarks[0] || serviceLabel(r) || "暫無班次資料")} · 點按查看`; return; }
        const favFlags = annotateFirstLast(r, target.seq, etas);
        const nowMs = Date.now();
        zone.innerHTML = etas.map((e, idx) => `<span class="${idx === 0 ? "accent bold" : "dim"}" style="display:block">${idx === 0 ? "下一班" : "其後"} · ${countdownText(e.eta, nowMs)}（${clockOf(e.eta)}）${favFlags[idx]?.isLast ? `<span class="badge last">尾班車</span>` : ""}</span>`).join("")
          + lastEtaHtml(etas, r, target.seq);
      } else {
        const g = resolveFavStop(f);
        if (!g) { zone.textContent = "搵唔到呢個車站，請移除再加入。"; return; }
        const entries = [...store.groupRoutes[g.idx].entries()]
          .map(([routeIdx, info]) => ({ r: store.ROUTES[routeIdx], seq: info.seq, stopIdx: info.stopIdx }))
          .filter((e) => !(e.r.stopIdxs.length > 1 && e.seq >= e.r.stopIdxs.length));
        const results = await mapLimit(entries, 8, async (e) => ({ ...e, eta: await liveEtasAtStop(e.r, store.STOPS[e.stopIdx]) }));
        const nowMs = Date.now();
        const upcoming = results
          .flatMap((x) => {
            const list = freshEtas(x.eta.etas, nowMs);
            const fl = annotateFirstLast(x.r, x.seq, list);
            return list.map((e, idx) => ({ r: x.r, seq: x.seq, eta: e.eta, rmk: e.rmk, isLast: fl[idx]?.isLast }));
          })
          .sort((a, b) => a.eta.localeCompare(b.eta))
          .filter((x, idx, arr) => arr.findIndex((y) => y.r.route === x.r.route && y.eta.slice(0, 16) === x.eta.slice(0, 16)) === idx)
          .slice(0, 3);
        if (!upcoming.length) { zone.textContent = "暫無班次資料 · 點按查看"; return; }
        zone.innerHTML = upcoming.map((x, idx) => `<span class="${idx === 0 ? "accent bold" : "dim"}" style="display:block"><span class="routeno" style="font-size:15px;text-decoration:none">${esc(x.r.route)}</span> 往${esc(x.r.destTc)} · ${countdownText(x.eta, nowMs)}（${clockOf(x.eta)}）${x.isLast ? `<span class="badge last">尾班車</span>` : ""}</span>`).join("")
          + upcoming.filter((x) => x.isLast).map((x) => lastBusCountdownHtml(x.eta, true)).join("");
      }
    } catch {
      zone.textContent = "未能載入班次 · 點按查看";
    }
  });
}

function renderFavZone() {
  const favzone = document.getElementById("favzone");
  if (!favzone) return;
  favzone.innerHTML = favouritesHtml();
  const favs = loadFavourites();
  favzone.querySelectorAll("[data-favopen]").forEach((b) => {
    b.addEventListener("click", () => {
      const f = favs[+b.dataset.favopen];
      if (!f) return;
      if (f.kind === "stop") {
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
      const [idx, delta] = b.dataset.favmove.split("|").map(Number);
      moveFavourite(idx, delta);
      renderFavZone();
    });
  });
  loadFavouriteLive();
}

function nearbyBodyHtml() {
  const locStatus = getLocStatus();
  const userLoc = getUserLoc();
  if (locStatus === "locating" || locStatus === "idle") return `<p class="dim" role="status">正在取得你的位置…</p>`;
  if (locStatus === "denied") return `<p class="dim" role="status">未有開啟定位，未能顯示附近車站。請喺瀏覽器／電話設定允許定位後再試；你亦可以用上面搜尋框打站名或地點。</p>`;
  if (locStatus === "unavailable" || !userLoc) return `<p class="dim" role="status">此裝置未能提供定位，未能顯示附近車站；你可以用上面搜尋框打站名或地點。</p>`;
  const near = nearestGroups(userLoc.lat, userLoc.lng, 800, 15);
  if (!near.length) return `<p class="dim" role="status">800 米內搵唔到巴士站（可能唔喺香港）。</p>`;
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
  bindGroupCards(zone, "返回搜尋", () => { updateNearbyZone(); renderFavZone(); });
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
        <span class="dim small" style="display:block">附近 ${near.length} 個巴士站${near.length ? `，最近 ${Math.round(near[0].dist)} 米（步行約 ${Math.max(1, Math.round(near[0].dist / 80))} 分鐘）` : ""} · 查看地圖及車站 →</span>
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
  bindGroupCards(zone, "返回", () => { updateRouteResults(); renderFavZone(); });
}

export function renderSearch($app) {
  $app.innerHTML = `
    <h1>香港巴士路線及到站時間</h1>
    <p class="sub">涵蓋九巴、龍運、城巴及嶼巴路線 · 即時班次來自運輸署及營辦商公開數據，開啟頁面後直接向官方數據源查詢。</p>
    <div id="weatherzone">${getWeatherHtml()}</div>${peakNowBanner()}
    <div class="stickysearch"><div class="searchrow">${searchFieldHtml("rq", "路線、車站或地點（如 1A、尖沙咀）", state.routeQuery, "搜尋路線、車站或地點")}<button type="button" class="iconbtn${state.nearbyOpen ? " on" : ""}" id="nearbybtn" aria-expanded="${state.nearbyOpen}" aria-label="附近車站"><span class="ic" aria-hidden="true">📍</span><span class="lb" aria-hidden="true">附近</span></button><button type="button" class="iconbtn${state.photoState.open ? " on" : ""}" id="photobtn" aria-expanded="${state.photoState.open}" aria-label="影相搵站"><span class="ic" aria-hidden="true">📷</span><span class="lb" aria-hidden="true">影相</span></button></div></div>
    <div id="nearbyzone"></div>
    <div id="photozone"></div>
    <div id="favzone" style="${state.routeQuery.trim() ? "display:none" : ""}"></div>
    <div id="rresults"></div>
    <p id="searchintro" class="dim" style="${state.routeQuery.trim() ? "display:none" : ""}">涵蓋九巴、龍運、城巴及嶼巴。輸入路線編號、車站或地點名稱，結果會標明「路線」定「車站 / 地點」；點選路線睇沿途各站即時班次，點選車站睇嗰站所有路線。</p>
    ${footerHtml()}`;

  bindSignalDismiss();
  renderPhotoZone(document.getElementById("photozone"));
  renderFavZone();
  updateNearbyZone();

  let removeNearbyLoc = null;
  const attachNearbyLoc = () => {
    if (removeNearbyLoc) return;
    const unsub = addLocListener(() => {
      if (state.tab !== "search" || state.view.name !== "home") {
        unsub();
        removeNearbyLoc = null;
        return;
      }
      if (state.nearbyOpen) updateNearbyZone();
      if (state.favSortByDist && !state.favReorderMode) renderFavZone();
    });
    removeNearbyLoc = unsub;
    registerCleanup(() => { if (removeNearbyLoc) { removeNearbyLoc(); removeNearbyLoc = null; } });
  };
  ensureHomeLocWatch = attachNearbyLoc;
  registerCleanup(() => { if (ensureHomeLocWatch === attachNearbyLoc) ensureHomeLocWatch = null; });
  if (state.nearbyOpen || state.favSortByDist) attachNearbyLoc();

  document.getElementById("nearbybtn").addEventListener("click", () => {
    state.nearbyOpen = !state.nearbyOpen;
    if (state.nearbyOpen) {
      startLocWatch();
      attachNearbyLoc();
    }
    syncSearchBarButtons();
    updateNearbyZone();
    if (state.nearbyOpen) document.getElementById("nearbyzone")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  document.getElementById("photobtn").addEventListener("click", () => {
    state.photoState.open = !state.photoState.open;
    if (state.photoState.open) startLocWatch();
    renderPhotoZone(document.getElementById("photozone"));
    syncSearchBarButtons();
    if (state.photoState.open) document.getElementById("photozone")?.scrollIntoView({ behavior: "smooth", block: "start" });
  });

  bindLiveSearch(document.getElementById("rq"), (value) => {
    state.routeQuery = value;
    state.routeLimit = 30;
    state.routeStopLimit = 15;
    const hasQ = Boolean(value.trim());
    const favzone = document.getElementById("favzone");
    if (favzone) favzone.style.display = hasQ ? "none" : "";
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
    <p class="dim small">${placeHasDistinctEn(place) ? `${esc(place.nameEn)} · ` : ""}800 米內的巴士站，按距離排序。點選車站查看即時班次。</p>
    <div class="map" id="mapdiv"></div>
    <div class="chips"><button class="btn2" id="resetmap">重設地圖</button></div>
    <div id="locguide"></div>
    ${near.map(({ g, dist }) => groupCardHtml(g, `<span class="small accent" style="display:block">${Math.round(dist)} 米 · 步行約 ${Math.max(1, Math.round(dist / 80))} 分鐘</span>`)).join("") || `<p class="dim">800 米內搵唔到巴士站。</p>`}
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
    <p class="dim small">800 米內的巴士站，按距離排序。</p>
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
