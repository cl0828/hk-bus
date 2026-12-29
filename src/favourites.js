import { BOARD_PIN_KEY, FAV_COL_NAMES_KEY, FAV_KEY, FAV_MAX } from "./constants.js";
import { state } from "./state.js";
import { lsGet, lsSet } from "./storage.js";
import { groupRoutesText, store } from "./store.js";
import { cleanName, esc, haversineM, hktParts } from "./utils.js";

export const FAV_COLLECTIONS = [
  { id: "work", icon: "🌅", label: "🌅 返工", short: "返工", hours: "05:00–11:59" },
  { id: "home", icon: "🌆", label: "🌆 放工", short: "放工", hours: "16:00–22:59" },
  { id: "other", icon: "⭐", label: "⭐ 其他", short: "其他", hours: "其他時段" },
];
const VALID_COLS = new Set(["work", "home", "other"]);
let colNamesCache = null;

export function loadFavColNames() {
  if (colNamesCache) return colNamesCache;
  const defaults = { work: "返工", home: "放工", other: "其他" };
  try {
    const raw = JSON.parse(lsGet(FAV_COL_NAMES_KEY, "{}"));
    for (const id of VALID_COLS) {
      const v = typeof raw?.[id] === "string" ? raw[id].trim().slice(0, 8) : "";
      if (v) defaults[id] = v;
    }
  } catch { /* keep defaults */ }
  colNamesCache = defaults;
  return colNamesCache;
}

export function saveFavColNames(next) {
  const cur = loadFavColNames();
  const merged = { ...cur };
  const defaults = { work: "返工", home: "放工", other: "其他" };
  for (const id of VALID_COLS) {
    if (next && Object.prototype.hasOwnProperty.call(next, id)) {
      const v = String(next[id] ?? "").trim().slice(0, 8);
      merged[id] = v || defaults[id];
    }
  }
  colNamesCache = merged;
  lsSet(FAV_COL_NAMES_KEY, JSON.stringify(merged));
  return merged;
}

export function favColLabel(colId) {
  const names = loadFavColNames();
  return names[colId] || names.other || "其他";
}

export function favColTabLabel(colId) {
  const meta = FAV_COLLECTIONS.find((c) => c.id === colId) || FAV_COLLECTIONS[2];
  return `${meta.icon} ${favColLabel(meta.id)}`;
}

export function favColOf(f) {
  return f && VALID_COLS.has(f.col) ? f.col : "other";
}

export function autoFavCollection(nowMs = Date.now()) {
  const h = Math.floor(hktParts(nowMs).minutes / 60);
  if (h >= 5 && h < 12) return "work";
  if (h >= 16 && h < 23) return "home";
  return "other";
}

export function resolveActiveFavCollection(favs = loadFavourites(), nowMs = Date.now()) {
  if (state.favColManual && VALID_COLS.has(state.favCol)) return state.favCol;
  const auto = autoFavCollection(nowMs);
  if (favs.some((f) => favColOf(f) === auto)) return auto;
  for (const c of FAV_COLLECTIONS) {
    if (favs.some((f) => favColOf(f) === c.id)) return c.id;
  }
  return auto;
}

// In-memory cached favourites (fixes thousands of localStorage.getItem + JSON.parse calls inside sort/render loops!)
let favCache = null;
let favIdSetCache = null;
let favGroupSetCache = null;
let favRouteKeySetCache = null;

export function invalidateFavouritesCache() {
  favCache = null;
  favIdSetCache = null;
  favGroupSetCache = null;
  favRouteKeySetCache = null;
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key === FAV_KEY) invalidateFavouritesCache();
    if (e.key === FAV_COL_NAMES_KEY) colNamesCache = null;
  });
}

function enforcePerColCap(list) {
  const counts = { work: 0, home: 0, other: 0 };
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw.id !== "string" || (raw.kind !== "stop" && raw.kind !== "route-stop" && raw.kind !== "mtr-station")) continue;
    const col = favColOf(raw);
    if (counts[col] >= FAV_MAX) continue;
    counts[col]++;
    out.push(raw.col === col ? raw : { ...raw, col });
  }
  return out;
}

export function loadFavourites() {
  if (favCache) return favCache;
  try {
    const raw = lsGet(FAV_KEY, "[]");
    const arr = JSON.parse(raw.replace(/恒/g, "恆"));
    favCache = Array.isArray(arr) ? enforcePerColCap(arr) : [];
  } catch {
    favCache = [];
  }
  return favCache;
}

export function saveFavourites(next) {
  const trimmed = enforcePerColCap(Array.isArray(next) ? next : []);
  lsSet(FAV_KEY, JSON.stringify(trimmed));
  invalidateFavouritesCache();
  favCache = trimmed;
}

export function moveFavourite(index, delta) {
  const favs = [...loadFavourites()];
  const target = index + delta;
  if (index < 0 || index >= favs.length || target < 0 || target >= favs.length) return favs;
  const [item] = favs.splice(index, 1);
  favs.splice(target, 0, item);
  saveFavourites(favs);
  return favs;
}

export function moveFavouriteInCollection(col, colIdx, delta) {
  const favs = [...loadFavourites()];
  const indices = [];
  favs.forEach((f, i) => { if (favColOf(f) === col) indices.push(i); });
  const targetColIdx = colIdx + delta;
  if (colIdx < 0 || colIdx >= indices.length || targetColIdx < 0 || targetColIdx >= indices.length) return favs;
  const a = indices[colIdx], b = indices[targetColIdx];
  [favs[a], favs[b]] = [favs[b], favs[a]];
  saveFavourites(favs);
  return favs;
}

export function setFavouriteCollection(origIdx, nextCol) {
  if (!VALID_COLS.has(nextCol)) return { ok: false };
  const favs = [...loadFavourites()];
  const item = favs[origIdx];
  if (!item) return { ok: false };
  if (favColOf(item) === nextCol) return { ok: true };
  const targetCount = favs.filter((f) => favColOf(f) === nextCol).length;
  if (targetCount >= FAV_MAX) return { ok: false, full: true };
  favs[origIdx] = { ...item, col: nextCol };
  saveFavourites(favs);
  return { ok: true };
}

export function favCoordinates(f) {
  if (!f) return null;
  if (f.kind === "mtr-station") {
    return Number.isFinite(f.lat) && Number.isFinite(f.lng) ? { lat: f.lat, lng: f.lng } : null;
  }
  if (f.kind === "stop") {
    const g = resolveFavStop(f);
    return g ? { lat: g.lat, lng: g.lng } : null;
  }
  const target = resolveFavRouteStop(f);
  const r = target ? store.ROUTES[target.routeIdx] : null;
  const st = r ? store.STOPS[r.stopIdxs[target.seq - 1]] : null;
  return st ? { lat: st.lat, lng: st.lng } : null;
}

export function orderFavouritesByDistance(favs, lat, lng) {
  return favs
    .map((fav, origIdx) => {
      const c = favCoordinates(fav);
      const dist = c && lat != null && lng != null ? haversineM(lat, lng, c.lat, c.lng) : Infinity;
      return { fav, origIdx, dist };
    })
    .sort((a, b) => a.dist - b.dist || a.origIdx - b.origIdx);
}

export const favLabel = (f) =>
  f.kind === "mtr-station"
    ? `${f.nameTc}站（港鐵）`
    : f.kind === "stop"
      ? (f.dirTc ? `${f.nameTc} · ${f.dirTc}` : f.nameTc)
      : `${f.route} 往${f.destTc} · ${f.stopNameTc}`;

export function resolveFavStop(f) {
  const g = store.GROUPS[f.groupIdx];
  if (g && g.nameTc === f.nameTc) return g;
  const sameName = store.GROUPS.filter((x) => x.nameTc === f.nameTc);
  if (f.dirTc) {
    const byDir = sameName.find((x) => groupRoutesText(x) === f.dirTc);
    if (byDir) return byDir;
  }
  return sameName[0] || null;
}

export function resolveFavRouteStop(f) {
  const ok = (r) =>
    r && r.route === f.route && r.destTc === f.destTc
    && r.stopIdxs.some((si) => store.STOPS[si].nameTc === f.stopNameTc);
  let r = store.ROUTES[f.routeIdx];
  if (!ok(r)) r = store.ROUTES.find(ok) || null;
  if (!r) return null;
  const seq = r.stopIdxs.findIndex((si) => store.STOPS[si].nameTc === f.stopNameTc) + 1;
  return { routeIdx: r.idx, seq: seq || f.seq || 1 };
}

export function favIdSet() {
  if (!favIdSetCache) favIdSetCache = new Set(loadFavourites().map((f) => f.id));
  return favIdSetCache;
}

export function favGroupIdxSet() {
  if (!favGroupSetCache) {
    const set = new Set();
    for (const f of loadFavourites()) {
      if (f.kind === "stop") {
        const g = resolveFavStop(f);
        if (g) set.add(g.idx);
      }
    }
    favGroupSetCache = set;
  }
  return favGroupSetCache;
}

export function favRouteKeySet() {
  if (!favRouteKeySetCache) {
    const set = new Set();
    for (const f of loadFavourites()) {
      if (f.kind === "route-stop") set.add(`${f.co}|${f.route}|${cleanName(f.destTc)}`);
    }
    favRouteKeySetCache = set;
  }
  return favRouteKeySetCache;
}

export const isFavGroup = (g) => favGroupIdxSet().has(g.idx);
export const isFavRoute = (r) => favRouteKeySet().has(`${r.co}|${r.route}|${cleanName(r.destTc)}`);
export const favBadgeHtml = () => `<span class="special" style="background:var(--accent);color:var(--on-accent)">★常用</span>`;

export function favStarHtml(fav) {
  const isFav = favIdSet().has(fav.id);
  return `<button type="button" class="favstar ${isFav ? "on" : ""}" data-fav='${esc(JSON.stringify(fav))}' aria-label="${isFav ? "移除常用" : "加入常用"} ${esc(favLabel(fav))}" title="${isFav ? "移除常用" : "加入常用"}" aria-pressed="${isFav}"><span aria-hidden="true">${isFav ? "★" : "☆"}</span></button>`;
}

export function showFavModal(html) {
  document.querySelector(".modalwrap")?.remove();
  const wrap = document.createElement("div");
  wrap.className = "modalwrap";
  wrap.innerHTML = `<div class="modal" role="alertdialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(wrap);
  return wrap;
}

export function favNotFound(f) {
  const wrap = showFavModal(`<p class="bold" style="font-size:18px;margin:0">搵唔到呢個常用</p><p class="dim small">${esc(favLabel(f))} 可能已經改名或者取消咗。請移除呢個常用，再重新加入。</p><button type="button" class="wide" id="favok">知道</button>`);
  wrap.querySelector("#favok").addEventListener("click", () => wrap.remove());
}

export function updateStarButtonVisual(btn, fav, isFav) {
  btn.classList.toggle("on", isFav);
  btn.setAttribute("aria-pressed", String(isFav));
  btn.setAttribute("aria-label", `${isFav ? "移除常用" : "加入常用"} ${favLabel(fav)}`);
  btn.setAttribute("title", isFav ? "移除常用" : "加入常用");
  const span = btn.querySelector("span");
  if (span) span.textContent = isFav ? "★" : "☆";
}

export const MAX_BOARD_PINS = 4;

export function boardPinKeyOf(g) {
  return `${g.nameTc}|${Math.round(g.lat * 1000)}|${Math.round(g.lng * 1000)}`;
}

export function boardPinIdOf(r) {
  return r.co === "TRAM" ? r.destTc : r.routeUp;
}

export function loadBoardPins(g) {
  if (!g) return [];
  try {
    const raw = JSON.parse(lsGet(BOARD_PIN_KEY, "{}"));
    const arr = raw?.[boardPinKeyOf(g)];
    return Array.isArray(arr) ? arr.slice(0, MAX_BOARD_PINS) : [];
  } catch {
    return [];
  }
}

export function saveBoardPins(g, pins) {
  if (!g) return;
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

// Select upcoming departures for a starred stop card on Home:
// • Without pins: soonest 3 departures across the stop (deduplicated per route + minute).
// • With Stop Board 📌 只睇心水 pins: guarantees at least the soonest departure of EACH pinned route
//   (so 1 frequent route never crowds out other pinned routes), filling up to Math.max(3, pins.length) rows.
export function pickFavStopUpcoming(items, pins = []) {
  const dedup = [...(items || [])]
    .sort((a, b) => a.eta.localeCompare(b.eta))
    .filter((x, idx, arr) => arr.findIndex((y) => y.r.route === x.r.route && y.r.destTc === x.r.destTc && y.eta.slice(0, 16) === x.eta.slice(0, 16)) === idx);
  if (!pins || !pins.length) return dedup.slice(0, 3);
  const limit = Math.max(3, Math.min(MAX_BOARD_PINS, pins.length));
  const picked = [];
  const seenPin = new Set();
  const rest = [];
  for (const item of dedup) {
    const pid = boardPinIdOf(item.r);
    if (!seenPin.has(pid)) {
      seenPin.add(pid);
      picked.push(item);
    } else {
      rest.push(item);
    }
  }
  while (picked.length < limit && rest.length) picked.push(rest.shift());
  return picked.sort((a, b) => a.eta.localeCompare(b.eta)).slice(0, limit);
}

// onChanged(fav, added, button) — if omitted, updates the button in-place!
export function bindFavStars(root, onChanged) {
  if (!root) return;
  root.querySelectorAll("[data-fav]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      let fav;
      try { fav = JSON.parse(b.dataset.fav); } catch { return; }
      const favs = loadFavourites();
      if (favs.some((f) => f.id === fav.id)) {
        const wrap = showFavModal(`<p class="bold" style="font-size:18px;margin:0">移除常用？</p><p class="dim small">${esc(favLabel(fav))}</p><div class="row"><button type="button" class="cancel" id="favcancel">取消</button><button type="button" class="remove" id="favremove">移除</button></div>`);
        wrap.querySelector("#favcancel").addEventListener("click", () => wrap.remove());
        wrap.querySelector("#favremove").addEventListener("click", () => {
          saveFavourites(loadFavourites().filter((f) => f.id !== fav.id));
          wrap.remove();
          if (onChanged) onChanged(fav, false, b);
          else updateStarButtonVisual(b, fav, false);
        });
        return;
      }
      const targetCol = state.favColManual && VALID_COLS.has(state.favCol) ? state.favCol : autoFavCollection();
      const targetCount = favs.filter((f) => favColOf(f) === targetCol).length;
      if (targetCount >= FAV_MAX) {
        const wrap = showFavModal(`<p class="bold" style="font-size:18px;margin:0">「${esc(favColLabel(targetCol))}」常用已滿（${FAV_MAX}/${FAV_MAX}）</p><p class="dim small">每個時段分類最多可存 ${FAV_MAX} 個常用。可先喺首頁切換到其他分類（返工／放工／其他）或移除舊常用後再加入。</p><button type="button" class="wide" id="favok">知道</button>`);
        wrap.querySelector("#favok").addEventListener("click", () => wrap.remove());
      } else {
        const nextFav = { ...fav, col: targetCol };
        saveFavourites([...favs, nextFav]);
        if (onChanged) onChanged(nextFav, true, b);
        else updateStarButtonVisual(b, nextFav, true);
      }
    });
  });
}
