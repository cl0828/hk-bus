import { clearEtaCache } from "./eta.js";
import { invalidateFavouritesCache } from "./favourites.js";
import { runDataResetHooks, triggerRender } from "./state.js";
import { saveCachedBusData } from "./storage.js";
import { initStore, store } from "./store.js";
import { clockOf, hktParts, validDataShape } from "./utils.js";

let dataUpdating = false;
let toastTimer = 0;

export async function fetchSameOriginData({ background = false } = {}) {
  try {
    // Reuse early cold-start preload initiated in index.html <head> when available
    if (!background && typeof window !== "undefined" && window.__hkbusDataPromise) {
      const early = window.__hkbusDataPromise;
      window.__hkbusDataPromise = null;
      try {
        const res = await early;
        if (res && res.ok) {
          const d = await res.json();
          if (validDataShape(d) && d.builtAt) return d;
        }
      } catch { /* fall through to normal fetch */ }
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 25000);
    try {
      const res = await fetch("./data.json", {
        cache: background ? "no-cache" : "no-store",
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      const d = await res.json();
      return validDataShape(d) && d.builtAt ? d : null;
    } finally {
      clearTimeout(t);
    }
  } catch {
    return null;
  }
}

// Decide whether same-origin data.json should replace the currently loaded dataset:
// true if data.json is newer OR if it is a clean full build healing a partial cache.
export function shouldAdoptServerData(serverData, currentData) {
  if (!serverData || !validDataShape(serverData) || !serverData.builtAt) return false;
  if (!currentData || !currentData.builtAt) return true;
  if (serverData.builtAt > currentData.builtAt) return true;
  if (Boolean(currentData.partialNote) && !serverData.partialNote) return true;
  return false;
}

export function showUpdateToast(text) {
  let el = document.getElementById("updatetoast");
  if (!el) {
    el = document.createElement("button");
    el.id = "updatetoast";
    el.type = "button";
    el.setAttribute("role", "status");
    el.addEventListener("click", () => { el.style.display = "none"; });
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.setAttribute("aria-label", `更新資料狀態：${text}，點按關閉`);
  el.style.display = "block";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = "none"; }, 8000);
}

export function applyNewData(nextData, sourceNote) {
  clearEtaCache();
  invalidateFavouritesCache();
  runDataResetHooks();
  initStore(nextData, sourceNote);
  triggerRender();
}

export function bindDataUpdater() {
  document.addEventListener("click", async (e) => {
    if (!e.target.closest || !e.target.closest("#dataupdatebtn") || dataUpdating) return;
    dataUpdating = true;
    const btn = document.getElementById("dataupdatebtn");
    const say = (t) => {
      const el = document.getElementById("dataupdatestatus");
      if (el) el.textContent = t;
      showUpdateToast(t.trim());
    };
    say(" 更新資料中…檢查網站資料檔案中…");
    if (btn) { btn.disabled = true; btn.textContent = "更新中…"; }
    try {
      // Read same-origin data.json built server-side by GitHub Actions.
      // We intentionally do NOT call KMB bulk feeds directly from the browser
      // because KMB blocks browser bulk downloads (causing partial-update errors).
      const fileData = await fetchSameOriginData();
      if (!fileData) {
        say(" 未能下載網站資料檔案（請檢查網絡連線），已保留現有資料。");
        return;
      }
      const adopt = shouldAdoptServerData(fileData, store.DATA);
      const fileFresh = Date.now() - Date.parse(fileData.builtAt) < 48 * 3600 * 1000;
      const ymd = hktParts(Date.parse(fileData.builtAt)).ymd;
      const stamp = `${ymd.slice(8, 10)}/${ymd.slice(5, 7)} ${clockOf(fileData.builtAt)}`;

      if (!adopt) {
        say(
          fileFresh
            ? ` ✓ 資料已是最新 · ${stamp}`
            : ` 網站資料最後更新於 ${stamp}（請喺 GitHub Actions 執行 Update bus data）`,
        );
        return;
      }

      const saved = await saveCachedBusData(fileData);
      const partialNote = fileData.partialNote || "";
      const sourceNote = (saved ? "網站最新資料（本機快取）" : "網站最新資料（本次工作階段）")
        + (partialNote ? `，${partialNote}` : "");
      applyNewData(fileData, sourceNote);
      say(` ✓ 更新完成${partialNote ? `（${partialNote}）` : ""}：${fileData.routes.length} 個路線方向、${fileData.stops.length} 個車站（${stamp}）`);
    } catch (err) {
      const why = err && err.message ? err.message : "網絡問題";
      say(` 更新失敗：${why}，已保留現有資料，稍後再試。`);
    } finally {
      dataUpdating = false;
      const b = document.getElementById("dataupdatebtn");
      if (b) { b.disabled = false; b.textContent = "更新資料"; }
    }
  });
}
