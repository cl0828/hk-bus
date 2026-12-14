import { rebuildDataFromOfficial } from "./data-builder.js";
import { clearEtaCache } from "./eta.js";
import { clearFareCache } from "./fares.js";
import { invalidateFavouritesCache } from "./favourites.js";
import { clearPlannerCache } from "./planner.js";
import { triggerRender } from "./state.js";
import { saveCachedBusData } from "./storage.js";
import { initStore, store } from "./store.js";
import { clockOf, hktParts, validDataShape } from "./utils.js";

let dataUpdating = false;
let toastTimer = 0;

export async function fetchSameOriginData() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 25000);
    try {
      const res = await fetch("./data.json", { cache: "no-store", signal: ctrl.signal });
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
  clearFareCache();
  clearEtaCache();
  clearPlannerCache();
  invalidateFavouritesCache();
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
      const fileData = await fetchSameOriginData();
      const fileFresh = fileData && Date.now() - Date.parse(fileData.builtAt) < 48 * 3600 * 1000;
      const fileNewer = fileData && (!store.DATA?.builtAt || fileData.builtAt > store.DATA.builtAt);
      if (fileFresh && !fileNewer) {
        const ymd = hktParts(Date.parse(fileData.builtAt)).ymd;
        const stamp = `${ymd.slice(8, 10)}/${ymd.slice(5, 7)} ${clockOf(fileData.builtAt)}`;
        say(` ✓ 資料已是最新 · ${stamp}`);
        return;
      }
      let result;
      if (fileFresh && fileNewer) {
        result = {
          data: fileData,
          routeCount: fileData.routes.length,
          stopCount: fileData.stops.length,
          partialNote: fileData.partialNote || "",
        };
      } else {
        try {
          result = await rebuildDataFromOfficial(store.DATA, (t) => say(` ${t}`));
        } catch (rebuildErr) {
          if (!fileNewer) throw rebuildErr;
          const staleNote = "網站資料檔案超過 48 小時未更新，直接下載亦失敗，暫用檔案資料";
          const mergedNote = [fileData.partialNote, staleNote].filter(Boolean).join("；");
          result = {
            data: { ...fileData, partialNote: mergedNote },
            routeCount: fileData.routes.length,
            stopCount: fileData.stops.length,
            partialNote: mergedNote,
          };
        }
      }
      const saved = await saveCachedBusData(result.data);
      const sourceNote = (saved ? "已更新資料（本機快取）" : "已更新資料（本次工作階段）")
        + (result.partialNote ? `，${result.partialNote}` : "");
      applyNewData(result.data, sourceNote);
      say(` ✓ 更新完成${result.partialNote ? `（${result.partialNote}）` : ""}：${result.routeCount} 個路線方向、${result.stopCount} 個車站`);
    } catch (err) {
      const why = err && err.message ? err.message : "網絡或官方數據源問題";
      say(` 更新失敗：${why}，已保留現有資料，稍後再試。`);
    } finally {
      dataUpdating = false;
      const b = document.getElementById("dataupdatebtn");
      if (b) { b.disabled = false; b.textContent = "更新資料"; }
    }
  });
}
