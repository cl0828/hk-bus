import { ALIGHT_KEY } from "./constants.js";
import { setTab, state } from "./state.js";
import { lsGet, lsRemove, lsSet } from "./storage.js";
import { store } from "./store.js";
import { esc } from "./utils.js";

let wakeLockSentinel = null;

export function loadAlightSetting() {
  try {
    const raw = lsGet(ALIGHT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    return v && typeof v.routeIdx === "number" ? v : null;
  } catch {
    return null;
  }
}

export function saveAlightSetting(v) {
  if (v) lsSet(ALIGHT_KEY, JSON.stringify(v));
  else lsRemove(ALIGHT_KEY);
}

export function hasDifferentAlightSetting(routeIdx, alightSeq) {
  const existing = loadAlightSetting();
  if (!existing) return null;
  if (existing.routeIdx === routeIdx && existing.alightSeq === alightSeq) return null;
  return existing;
}

export function confirmAlightOverwrite(existing, nextRoute, nextStopNameTc, confirmLabel, onConfirm) {
  if (!existing || typeof document === "undefined") {
    onConfirm();
    return;
  }
  document.querySelector(".modalwrap")?.remove();
  const wrap = document.createElement("div");
  wrap.className = "modalwrap";
  wrap.innerHTML = `<div class="modal" role="alertdialog" aria-modal="true">
    <p class="bold" style="font-size:18px;margin:0">覆蓋現有落車提醒？</p>
    <p class="dim small" style="margin:8px 0 4px">現有：<strong>${esc(existing.route)} 往${esc(existing.destTc)}</strong> · 喺「${esc(existing.alightNameTc)}」落車</p>
    <p class="small" style="margin:4px 0">新設定：<strong class="accent">${esc(nextRoute.route)} 往${esc(nextRoute.destTc)}</strong> · 喺「${esc(nextStopNameTc)}」落車</p>
    <p class="dim small" style="margin:6px 0 0">每次只可設定 1 個落車提醒。</p>
    <div class="row">
      <button type="button" class="cancel" id="alightovcancel">取消</button>
      <button type="button" class="confirm" id="alightovok">${esc(confirmLabel || "覆蓋")}</button>
    </div>
  </div>`;
  document.body.appendChild(wrap);
  wrap.querySelector("#alightovcancel")?.addEventListener("click", () => wrap.remove());
  wrap.querySelector("#alightovok")?.addEventListener("click", () => {
    wrap.remove();
    onConfirm();
  });
}

export function openAlightForLeg(routeIdx, alightSeq) {
  const rr = store.ROUTES[routeIdx];
  if (!rr || !alightSeq || alightSeq < 2 || alightSeq > rr.stopIdxs.length) return;
  const st = store.STOPS[rr.stopIdxs[alightSeq - 1]];
  if (!st) return;
  const apply = () => {
    saveAlightSetting({
      routeIdx,
      route: rr.route,
      co: rr.co,
      destTc: rr.destTc,
      alightSeq,
      alightNameTc: st.nameTc,
      savedAt: Date.now(),
    });
    state.alightJustSet = true;
    state.alightRouteIdx = null;
    state.alightSeqSel = null;
    state.alightQuery = "";
    state.alightTracking = false;
    setTab("remind");
  };
  const existing = hasDifferentAlightSetting(routeIdx, alightSeq);
  if (existing) confirmAlightOverwrite(existing, rr, st.nameTc, "覆蓋並設定", apply);
  else apply();
}

export function bindAlightButtons(root) {
  root?.querySelectorAll("[data-alight]").forEach((b) => {
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      const [ri, sq] = b.dataset.alight.split("|").map(Number);
      openAlightForLeg(ri, sq);
    });
  });
}

export async function acquireWakeLock() {
  if (typeof navigator === "undefined" || !navigator.wakeLock) return;
  if (wakeLockSentinel && !wakeLockSentinel.released) return;
  try {
    wakeLockSentinel = await navigator.wakeLock.request("screen");
    wakeLockSentinel.addEventListener("release", () => {
      wakeLockSentinel = null;
    });
  } catch { /* ignore unsupported / battery saver */ }
}

export async function releaseWakeLock() {
  if (!wakeLockSentinel) return;
  const sentinel = wakeLockSentinel;
  wakeLockSentinel = null;
  try {
    await sentinel.release();
  } catch { /* ignore */ }
}

// Per Screen Wake Lock spec, wake locks are automatically released when the tab becomes hidden;
// re-acquire when returning to the foreground if alight tracking is still active.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.alightTracking && state.tab === "remind") {
      acquireWakeLock();
    }
  });
}
