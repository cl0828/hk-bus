import { ALIGHT_KEY } from "./constants.js";
import { state } from "./state.js";
import { lsGet, lsRemove, lsSet } from "./storage.js";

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
