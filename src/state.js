// Centralized application state, view lifecycle cleanup, and history-backed navigation.

export const state = {
  tab: "search", // search | plan | remind | about
  view: { name: "home" }, // home | route | board | place | nearby
  navDepth: 0,
  refreshTimer: null,
  offlineMode: typeof navigator !== "undefined" ? !navigator.onLine : false,
  keyboardOpen: false,

  // Search tab state
  searchSubMode: null, // null (auto: fav if any saved, else bus) | "fav" | "bus" | "mtr" | "tram"
  tramDir: "E", // E | W
  tramStopQuery: "",
  tramNearbyOpen: false,
  mtrQuery: "",
  mtrNearbyOpen: false,
  mtrKeypadOpen: false,
  mtrFareFrom: "",
  mtrFareTo: "",
  mtrLineDir: "UT",
  routeQuery: "",
  routeLimit: 30,
  routeStopLimit: 15,
  nearbyOpen: false,
  keypadOpen: false,
  photoState: { open: false },
  favReorderMode: false,
  favSortByDist: false,
  favCol: null, // null = auto by time of day | "work" | "home" | "other"
  favColManual: false,

  // Board view state
  boardQuery: "",
  boardCache: null,
  boardExpanded: false,

  // Planner state (preserved across tab switches)
  planSubMode: "auto", // auto | custom
  planModes: { bus: true, mtr: true, tram: true },
  planFrom: null,
  planTo: null,
  planFromText: "",
  planToText: "",
  planSort: "fastest",
  planMode: "now",
  planTimeVal: "",
  planResult: null,
  compareKeys: [],
  compareOpen: false,
  planError: "",
  planPending: false,
  planRunSeq: 0,

  // Custom Transfer Planner state (preserved across tab switches)
  customPlan: {
    leg1RouteIdx: null,
    leg1ExtraRouteIdxs: [],
    leg1Query: "",
    leg1ExtraQuery: "",
    leg1BoardSeq: null,
    interchange1GroupIdx: null,
    leg2RouteIdxs: [],
    leg2Query: "",
    useLeg3: false,
    interchange2GroupIdx: null,
    leg3RouteIdxs: [],
    leg3Query: "",
    alightGroupIdx: null,
    modeFilter: "all", // all | bus | mtr | tram
    keypadField: null, // null | "leg1" | "leg2" | "leg3"
    collapsed: false,
    mode: "now",
    timeVal: "",
    result: null,
    pending: false,
    error: "",
    runSeq: 0,
  },

  // Alight reminder state
  alightMode: "bus", // bus | mtr
  alightRouteIdx: null,
  alightSeqSel: null,
  alightMtrLine: null,
  alightMtrFrom: null,
  alightMtrTo: null,
  alightMtrStartMs: null,
  alightMtrCurIdx: 0,
  alightTracking: false,
  alightProgressSeq: null,
  alightQuery: "",
  alightKeypadOpen: false,
  alightJustSet: false,
};

let renderCallback = null;
const viewCleanups = new Set();
const dataResetHooks = new Set();

export function registerDataResetHook(fn) {
  dataResetHooks.add(fn);
}

export function runDataResetHooks() {
  for (const fn of dataResetHooks) {
    try { fn(); } catch { /* ignore */ }
  }
}

export function setRenderCallback(fn) {
  renderCallback = fn;
}

export function triggerRender(opts) {
  if (renderCallback) renderCallback(opts);
}

export function registerCleanup(fn) {
  viewCleanups.add(fn);
  return () => viewCleanups.delete(fn);
}

export function runViewCleanups() {
  if (state.refreshTimer) {
    clearInterval(state.refreshTimer);
    state.refreshTimer = null;
  }
  for (const fn of viewCleanups) {
    try { fn(); } catch { /* ignore */ }
  }
  viewCleanups.clear();
}

export function setRefreshTimer(fn, ms) {
  if (state.refreshTimer) clearInterval(state.refreshTimer);
  state.refreshTimer = setInterval(fn, ms);
}

export function resetTabState() {
  state.routeQuery = "";
  state.routeLimit = 30;
  state.routeStopLimit = 15;
  state.photoState = { open: false };
  state.boardQuery = "";
  state.boardCache = null;
  state.boardExpanded = false;
  state.nearbyOpen = false;
  if (!state.alightTracking) {
    state.alightQuery = "";
    state.alightRouteIdx = null;
    state.alightSeqSel = null;
  }
}

export function navigate(nextView, nextTab, replace) {
  if (nextTab) state.tab = nextTab;
  state.view = nextView;
  const histState = { tab: state.tab, view: state.view };
  if (typeof history !== "undefined") {
    if (replace) history.replaceState(histState, "");
    else {
      history.pushState(histState, "");
      state.navDepth++;
    }
  }
  triggerRender({ scrollTop: true });
}

export function goBack() {
  if (state.navDepth > 0 && typeof history !== "undefined") {
    state.navDepth--;
    history.back();
  } else {
    navigate({ name: "home" }, state.tab, true);
  }
}

export function setTab(t) {
  resetTabState();
  navigate({ name: "home" }, t);
}

export const openRoute = (routeIdx, seq, backLabel, replace) =>
  navigate({ name: "route", routeIdx, seq: seq || null, backLabel: backLabel || "返回" }, null, replace);

export const openBoard = (groupIdx, backLabel, mapOpen) =>
  navigate({ name: "board", groupIdx, backLabel: backLabel || "返回", mapOpen: !!mapOpen });

export const openMtrStation = (code, backLabel, replace) =>
  navigate({ name: "mtr-station", code: String(code || "").toUpperCase(), backLabel: backLabel || "返回港鐵" }, null, replace);

export const openMtrLine = (lineCode, backLabel, replace) =>
  navigate({ name: "mtr-line", lineCode: String(lineCode || "").toUpperCase(), backLabel: backLabel || "返回港鐵" }, null, replace);
