import { APP_VERSION, APP_VERSION_LABEL, THEME_KEY } from "./constants.js";
import { loadNotices } from "./notices.js";
import { runViewCleanups, setRenderCallback, setTab, state } from "./state.js";
import { loadCachedBusData, lsGet, lsRemove, lsSet, saveCachedBusData } from "./storage.js";
import { initStore, store } from "./store.js";
import { applyNewData, bindDataUpdater, fetchSameOriginData, shouldAdoptServerData } from "./updater.js";
import { esc, fetchJson, fmtHktStamp } from "./utils.js";
import { footerHtml, renderAbout } from "./views/about.js";
import { renderBoard } from "./views/board.js";
import { renderNearby, renderPlaceNearby, renderSearch } from "./views/home.js";
import { renderPlan } from "./views/plan.js";
import { renderAlight } from "./views/remind.js";
import { renderRouteDetail } from "./views/route.js";
import { loadWeather } from "./weather.js";

const $app = document.getElementById("app");

// ---- Theme toggle ----
let themeMode = "dark";
{
  const v = lsGet(THEME_KEY);
  themeMode = v === "light" || v === "dark"
    ? v
    : (window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark");
}

function applyTheme() {
  document.documentElement.dataset.theme = themeMode;
  const btn = document.getElementById("themebtn");
  if (btn) {
    btn.textContent = themeMode === "dark" ? "☀️ 淺色模式" : "🌙 深色模式";
    btn.setAttribute("aria-label", themeMode === "dark" ? "切換至淺色模式" : "切換至深色模式");
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", themeMode === "light" ? "#f2f5f8" : "#101418");
}

document.getElementById("themebtn")?.addEventListener("click", () => {
  themeMode = themeMode === "dark" ? "light" : "dark";
  lsSet(THEME_KEY, themeMode);
  applyTheme();
});
applyTheme();

// ---- Offline detection & recovery probe ----
let offlineBackoffMs = 30000;
let offlineTimer = null;

function setOfflineMode(on) {
  const changed = state.offlineMode !== on;
  state.offlineMode = on;
  const bar = document.getElementById("offlinebar");
  if (bar) bar.style.display = on ? "block" : "none";
  if ($app) $app.style.paddingTop = on ? "16px" : "";
  const txt = document.getElementById("offlinetext");
  if (txt && store.DATA?.builtAt) {
    txt.textContent = `而家冇網絡，用緊已儲存嘅路線／車站資料（資料更新於 ${fmtHktStamp(store.DATA.builtAt)}），即時班次暫停更新，資料可能過時。網絡恢復後會自動重新整理。`;
  }
  if (changed && !on && store.DATA) {
    offlineBackoffMs = 30000;
    render();
    loadWeather();
  }
}

async function offlineProbe() {
  try {
    await fetchJson("https://data.weather.gov.hk/weatherAPI/opendata/weather.php?dataType=rhrread&lang=tc", 8000);
    setOfflineMode(false);
  } catch {
    setOfflineMode(true);
    clearTimeout(offlineTimer);
    offlineTimer = setTimeout(offlineProbe, offlineBackoffMs);
    offlineBackoffMs = Math.min(offlineBackoffMs * 2, 120000);
  }
}

window.addEventListener("offline", () => {
  setOfflineMode(true);
  clearTimeout(offlineTimer);
  offlineTimer = setTimeout(offlineProbe, offlineBackoffMs);
});
window.addEventListener("online", () => { clearTimeout(offlineTimer); offlineProbe(); });
if (state.offlineMode) { setOfflineMode(true); offlineTimer = setTimeout(offlineProbe, 1000); }

// ---- Back-to-top & virtual keyboard detection ----
function syncBackTop() {
  const btn = document.getElementById("backtop");
  if (!btn) return;
  const nearBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 240;
  btn.style.display =
    window.scrollY > 600
    && !nearBottom
    && !state.keyboardOpen
    && !document.querySelector(".comparebar")
    && !document.getElementById("plan-compare")
      ? "block"
      : "none";
}

function isEditableTarget(el) {
  if (!el) return false;
  if (el.isContentEditable) return true;
  if (el.tagName === "TEXTAREA") return true;
  if (el.tagName !== "INPUT") return false;
  return !["checkbox", "radio", "file", "button", "submit", "reset", "hidden", "range", "color"].includes((el.type || "text").toLowerCase());
}

(function watchKeyboard() {
  let timer = 0, wasShrunk = false, dismissed = false;
  const shrunkNow = () => (window.visualViewport ? window.visualViewport.height < window.innerHeight * 0.8 : false);
  const compute = (focused) => {
    const isFocused = focused ?? isEditableTarget(document.activeElement);
    state.keyboardOpen = isFocused && shrunkNow() && !dismissed;
    document.body.classList.toggle("kbopen", state.keyboardOpen);
    syncBackTop();
  };
  document.addEventListener("focusin", (e) => { clearTimeout(timer); dismissed = false; compute(isEditableTarget(e.target)); });
  document.addEventListener("focusout", () => { clearTimeout(timer); timer = setTimeout(() => compute(), 60); });
  const onViewport = () => {
    const shrunk = shrunkNow();
    if (shrunk) dismissed = false;
    else if (wasShrunk) dismissed = true;
    wasShrunk = shrunk;
    compute();
  };
  window.visualViewport?.addEventListener("resize", onViewport);
  window.addEventListener("orientationchange", onViewport);
  compute();
})();

const backTopBtn = document.getElementById("backtop");
if (backTopBtn) {
  window.addEventListener("scroll", syncBackTop, { passive: true });
  window.addEventListener("hkbus:layout", syncBackTop);
  backTopBtn.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
  syncBackTop();
}

// ---- Main view router ----
function render(opts) {
  const scrollTop = Boolean(opts?.scrollTop);
  const savedY = scrollTop ? 0 : window.scrollY;
  runViewCleanups();
  document.querySelectorAll("#tabbar button").forEach((b) => b.classList.toggle("on", b.dataset.tab === state.tab));
  if (scrollTop) window.scrollTo(0, 0);
  try {
    const v = state.view;
    if (v.name === "route") return renderRouteDetail($app, v.routeIdx, v.seq, v.backLabel);
    if (v.name === "board") return renderBoard($app, v.groupIdx, v.backLabel, v.mapOpen);
    if (v.name === "place") return renderPlaceNearby($app, v.placeId);
    if (v.name === "nearby") return renderNearby($app, v.groupIdx);
    if (state.tab === "search") return renderSearch($app);
    if (state.tab === "plan") return renderPlan($app);
    if (state.tab === "remind") return renderAlight($app);
    return renderAbout($app);
  } catch (err) {
    console.error(err);
    $app.innerHTML = `<div class="card" role="alert"><p class="bold" style="font-size:18px;margin:0">呢一頁暫時顯示唔到</p><p class="dim small">程式出咗少少問題，唔係冇車。撳下面返搜尋再試；如果成日出現，請更新到最新版本。</p><button type="button" class="btn" id="errback">返回搜尋</button></div>${footerHtml()}`;
    document.getElementById("errback")?.addEventListener("click", () => { state.view = { name: "home" }; state.tab = "search"; render({ scrollTop: true }); });
  } finally {
    if (!scrollTop && savedY > 0) window.scrollTo(0, savedY);
  }
}

setRenderCallback(render);

document.querySelectorAll("#tabbar button").forEach((b) => {
  b.addEventListener("click", () => setTab(b.dataset.tab));
});

window.addEventListener("popstate", (e) => {
  if (e.state && e.state.view) {
    state.tab = e.state.tab || "search";
    state.view = e.state.view;
    render({ scrollTop: true });
  }
});

// ---- Version update prompt (Range request against tiny index.html) ----
function startVersionUpdatePrompt() {
  if (!/^https?:$/.test(location.protocol)) return;
  lsRemove("hkbus-page-tag");
  const verNum = (v) => { const m = /^v(\d+)\.(\d+)$/.exec(v || ""); return m ? +m[1] * 1000 + +m[2] : null; };
  let checking = false;
  async function serverVersion() {
    try {
      const res = await fetch(location.pathname, { cache: "no-store", headers: { Range: "bytes=0-4096" } });
      if (!res.ok) return null;
      const head = await res.text();
      const meta = /name="hkbus-version" content="(v[\d.]+)"/.exec(head);
      return meta ? meta[1] : null;
    } catch { return null; }
  }
  async function check() {
    if (checking || document.getElementById("versionbar")) return;
    checking = true;
    try {
      const server = await serverVersion();
      const mine = verNum(APP_VERSION), theirs = verNum(server);
      if (server == null || mine == null || theirs == null || theirs <= mine) return;
      try { if (sessionStorage.getItem("hkbus-version-dismissed") === server) return; } catch { /* ignore */ }
      const bar = document.createElement("div");
      bar.id = "versionbar";
      bar.setAttribute("role", "alert");
      bar.style.cssText = "position:fixed;left:16px;right:16px;bottom:calc(76px + env(safe-area-inset-bottom));z-index:1500;max-width:448px;margin:0 auto;background:var(--surface);border:1px solid var(--accent);border-radius:14px;padding:12px 16px;font-size:14px;font-weight:700;box-shadow:0 8px 24px rgba(0,0,0,.5);display:flex;gap:10px;align-items:center";
      bar.innerHTML = `<span style="flex:1">網站有新版本 ${esc(server)}，撳「更新」載入最新版（而家顯示緊 ${esc(APP_VERSION_LABEL)}）。</span><button type="button" id="versionupdatebtn" style="background:var(--accent);color:var(--on-accent);border-radius:10px;padding:10px 16px;font-weight:800;min-height:44px">更新</button><button type="button" id="versiondismissbtn" aria-label="關閉更新提示" style="padding:10px;font-weight:800;color:var(--dim)">✕</button>`;
      document.body.appendChild(bar);
      document.getElementById("versionupdatebtn")?.addEventListener("click", () => {
        location.replace(`${location.pathname}?v=${Date.now()}`);
      });
      document.getElementById("versiondismissbtn")?.addEventListener("click", () => {
        try { sessionStorage.setItem("hkbus-version-dismissed", server); } catch { /* ignore */ }
        bar.remove();
      });
    } finally { checking = false; }
  }
  check();
  setTimeout(check, 4000);
  window.addEventListener("pageshow", check);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") check(); });
  setInterval(check, 5 * 60 * 1000);
}

// ---- Service Worker registration (PWA offline app shell) ----
function registerServiceWorker() {
  if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
}

// ---- Boot sequence: instant IndexedDB load + background freshness sync ----
async function boot() {
  try {
    const params = new URLSearchParams(location.search);
    if (params.has("v") && [...params.keys()].length === 1) {
      history.replaceState(history.state, "", location.pathname + location.hash);
    }
  } catch { /* ignore */ }
  bindDataUpdater();

  // 1. Try IndexedDB first (migrates & frees legacy localStorage blob if present)
  const cached = await loadCachedBusData();
  if (cached) {
    const note = "已儲存資料（本機快取）" + (cached.partialNote ? `，${cached.partialNote}` : "");
    initStore(cached, note);
    if (state.offlineMode) setOfflineMode(true);
    history.replaceState({ tab: state.tab, view: state.view }, "");
    render();
    loadWeather();
    // Defer notice check slightly so initial route/fav ETA fetches get full bandwidth
    setTimeout(() => loadNotices(), 800);
    // Background freshness check against same-origin data.json (also heals any old partial browser cache)
    if (!state.offlineMode) {
      fetchSameOriginData().then(async (fresh) => {
        if (shouldAdoptServerData(fresh, cached)) {
          await saveCachedBusData(fresh);
          const freshNote = "網站最新資料" + (fresh.partialNote ? `，${fresh.partialNote}` : "");
          applyNewData(fresh, freshNote);
        }
      });
    }
  } else {
    // 2. Cold first visit: fetch gzipped ./data.json and cache in IndexedDB
    const fresh = await fetchSameOriginData();
    if (!fresh) {
      $app.innerHTML = `<div class="card" role="alert">
        <p class="bold" style="font-size:18px;margin:0">未能載入巴士路線資料</p>
        <p class="dim small">第一次開啟需要網絡下載路線及車站資料（約 600 KB），下載後即可離線使用。請檢查網絡連線後再試。</p>
        <button type="button" class="btn" id="bootretry">重新載入</button>
      </div>`;
      document.getElementById("bootretry")?.addEventListener("click", () => location.reload());
      return;
    }
    await saveCachedBusData(fresh);
    const note = "網站資料" + (fresh.partialNote ? `，${fresh.partialNote}` : "");
    initStore(fresh, note);
    if (state.offlineMode) setOfflineMode(true);
    history.replaceState({ tab: state.tab, view: state.view }, "");
    render();
    loadWeather();
    setTimeout(() => loadNotices(), 800);
  }

  registerServiceWorker();
  startVersionUpdatePrompt();
}

boot();
