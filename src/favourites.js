import { FAV_KEY, FAV_MAX } from "./constants.js";
import { lsGet, lsSet } from "./storage.js";
import { groupRoutesText, store } from "./store.js";
import { cleanName, esc, haversineM } from "./utils.js";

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
  });
}

export function loadFavourites() {
  if (favCache) return favCache;
  try {
    const raw = lsGet(FAV_KEY, "[]");
    const arr = JSON.parse(raw.replace(/恒/g, "恆"));
    favCache = Array.isArray(arr)
      ? arr.filter((f) => f && typeof f.id === "string" && (f.kind === "stop" || f.kind === "route-stop")).slice(0, FAV_MAX)
      : [];
  } catch {
    favCache = [];
  }
  return favCache;
}

export function saveFavourites(next) {
  const trimmed = next.slice(0, FAV_MAX);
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

export function favCoordinates(f) {
  if (!f) return null;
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
  f.kind === "stop"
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
      } else if (favs.length >= FAV_MAX) {
        const wrap = showFavModal(`<p class="bold" style="font-size:18px;margin:0">我的常用最多 ${FAV_MAX} 個</p><p class="dim small">已經有 ${FAV_MAX} 個常用，請先喺「搜尋」頁移除一個，再加入呢個。</p><button type="button" class="wide" id="favok">知道</button>`);
        wrap.querySelector("#favok").addEventListener("click", () => wrap.remove());
      } else {
        saveFavourites([...favs, fav]);
        if (onChanged) onChanged(fav, true, b);
        else updateStarButtonVisual(b, fav, true);
      }
    });
  });
}
