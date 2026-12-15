// Browser TD notices loader with 3-tier caching:
// 1. Same-origin notices.json (pre-fetched by GitHub Actions — 1 tiny request instead of 100+!)
// 2. IndexedDB persistent cache (3 h TTL — avoids hammering td.gov.hk on every PWA open)
// 3. Direct browser scrape from td.gov.hk as fallback if notices.json is stale/missing.
import { indexNoticesByRoute, loadBusNoticesFromTd, matchNoticesForRoute, suspendedSeqs } from "./notices-parser.js";
import { loadCachedNotices, saveCachedNotices } from "./storage.js";
import { store } from "./store.js";
import { esc } from "./utils.js";

export { suspendedSeqs };

const NOTICE_CACHE_MS = 30 * 60 * 1000;
const STATIC_NOTICE_MAX_AGE_MS = 5 * 3600 * 1000;

let noticesData = null; // { notices, byRoute: Map, available, fetchedAt }
let noticesPromise = null;

function setNotices(notices, fetchedAt, available = true) {
  noticesData = {
    notices,
    byRoute: indexNoticesByRoute(notices),
    available,
    fetchedAt,
  };
  return noticesData;
}

async function fetchSameOriginNotices() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch("./notices.json", { cache: "no-cache", signal: ctrl.signal });
      if (!res.ok) return null;
      const d = await res.json();
      if (!d || !Array.isArray(d.notices) || !d.fetchedAt) return null;
      const at = Date.parse(d.fetchedAt);
      if (!Number.isFinite(at)) return null;
      return { notices: d.notices, at };
    } finally {
      clearTimeout(t);
    }
  } catch {
    return null;
  }
}

async function fetchNoticesInternal() {
  const now = Date.now();

  // 1. Check IndexedDB persistent cache first for instant startup
  const cached = await loadCachedNotices();
  if (cached && now - cached.at < NOTICE_CACHE_MS) {
    setNotices(cached.notices, cached.at, true);
    return noticesData;
  }

  // 2. Try same-origin pre-fetched notices.json (GitHub Actions)
  const staticFile = await fetchSameOriginNotices();
  if (staticFile && now - staticFile.at < STATIC_NOTICE_MAX_AGE_MS) {
    await saveCachedNotices({ at: staticFile.at, notices: staticFile.notices });
    return setNotices(staticFile.notices, staticFile.at, true);
  }

  // 3. Stale cache or stale static file can be served immediately while refreshing
  const bestStale = cached && staticFile
    ? (cached.at >= staticFile.at ? cached : staticFile)
    : (cached || staticFile);
  if (bestStale) {
    setNotices(bestStale.notices, bestStale.at, true);
    // Refresh in background without blocking the UI
    loadBusNoticesFromTd()
      .then((fresh) => {
        const at = Date.now();
        setNotices(fresh, at, true);
        return saveCachedNotices({ at, notices: fresh });
      })
      .catch(() => undefined);
    return noticesData;
  }

  // 4. Cold fallback: direct TD scrape with 20 s cap
  let timeoutId = null;
  try {
    const fresh = await Promise.race([
      loadBusNoticesFromTd(),
      new Promise((_, reject) => { timeoutId = setTimeout(() => reject(new Error("notice load timeout")), 20000); }),
    ]);
    const at = Date.now();
    await saveCachedNotices({ at, notices: fresh });
    return setNotices(fresh, at, true);
  } catch {
    return setNotices([], now, false);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export function loadNotices() {
  if (noticesData && Date.now() - noticesData.fetchedAt < NOTICE_CACHE_MS) {
    return Promise.resolve(noticesData);
  }
  if (!noticesPromise) {
    noticesPromise = fetchNoticesInternal().finally(() => {
      noticesPromise = null;
    });
  }
  return noticesPromise;
}

export function noticesForRoute(r, atMs) {
  if (!noticesData?.byRoute?.size) return [];
  if (!noticesData.byRoute.has(r.routeUp)) return [];
  return matchNoticesForRoute(
    noticesData.byRoute,
    { co: r.co, route: r.routeUp, origTc: r.origTc, destTc: r.destTc },
    r.stopIdxs.map((si, i) => ({ seq: i + 1, nameTc: store.STOPS[si].nameTc })),
    atMs ?? Date.now(),
  );
}

export function noticeBadgeLabel(n) {
  const base = n.kind === "suspended" ? "此站暫停使用" : n.kind === "relocated" ? "車站已遷移" : "沿途改道";
  return n.status === "scheduled" ? `${base}（指定時段）` : n.status === "future" ? `${base}（即將實施）` : base;
}

export function noticeHtml(n, showStop) {
  const safeUrl = typeof n.url === "string" && /^https:\/\//i.test(n.url.trim()) ? n.url.trim() : null;
  return `<div class="notice" role="alert">
    <p style="margin:2px 0"><span class="badge ${esc(n.kind)}">${esc(noticeBadgeLabel(n))}</span>${showStop && n.affectedStopTc ? ` <span class="bold">${esc(n.affectedStopTc)}</span>` : ""} <span class="dim small">${esc(n.periodLabel)}</span></p>
    <p style="margin:4px 0;overflow-wrap:anywhere">${esc(n.summaryTc)}</p>
    ${safeUrl ? `<p class="dim small" style="margin:2px 0">運輸署交通通告 · <a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer" class="bold">查看通告</a></p>` : ""}
  </div>`;
}
