import { RACECOURSE_ROUTES, RACE_NOTE, SPECIAL_EXACT_ROUTES, SPECIAL_SNAPSHOTS } from "./constants.js";
import { normalizeServices } from "./services.js";
import { createLruMap, flat, fold, haversineM } from "./utils.js";

export const store = {
  DATA: null,
  dataSourceNote: "網站資料",
  STR: [],
  STOPS: [],
  stopIdxByKey: new Map(),
  ROUTES: [],
  routeByKey: new Map(),
  routesBySrcNo: new Map(), // `${src}|${route}` -> Route[] for O(1) reverse lookup
  GROUPS: [],
  groupByStopIdx: new Map(),
  groupRoutes: [],
  stopRoutes: [],
  PLACES: [],
  groupGrid: new Map(),
  KNOWN_ROUTE_NOS: new Set(),
  groupRouteNos: [],
  routeGroupCount: new Map(),
};

let routeCumDistCache = [];
const nearbyGroupCache = createLruMap(600);
const groupRoutesTextCache = new Map();
let photoIndicesBuilt = false;

const RouteProto = {
  get bands() {
    const raw = this._rawBands;
    const masks = store.DATA?.masks || [];
    const value = raw
      ? raw.split(";").map((x) => {
          const p = x.split(",");
          return { days: masks[+p[0]], start: +p[1], end: +p[2], headwayMin: +p[3] };
        })
      : [];
    Object.defineProperty(this, "bands", { value, writable: true, configurable: true, enumerable: true });
    return value;
  },
  set bands(value) {
    Object.defineProperty(this, "bands", { value, writable: true, configurable: true, enumerable: true });
  },
  get services() {
    const raw = this._rawSvc;
    const parsed = raw
      ? raw.split(";").map((x) => {
          const p = x.split(",");
          const exact = p[3] ? p[3].split("/").map(Number).filter(Number.isFinite) : null;
          return exact?.length ? { days: p[0], first: +p[1], last: +p[2], exact } : { days: p[0], first: +p[1], last: +p[2] };
        })
      : [];
    const value = normalizeServices(parsed, this.bands);
    Object.defineProperty(this, "services", { value, writable: true, configurable: true, enumerable: true });
    return value;
  },
  set services(value) {
    Object.defineProperty(this, "services", { value, writable: true, configurable: true, enumerable: true });
  },
};

export function ensurePhotoIndices() {
  if (photoIndicesBuilt) return;
  photoIndicesBuilt = true;
  const { ROUTES, GROUPS, groupRoutes } = store;
  for (const g of GROUPS) {
    if (g.cjkName !== undefined) continue;
    g.cjkName = fold(g.nameTc).replace(/[^\u4e00-\u9fff]/g, "");
    g.cjkCore = fold(g.nameTc.split(/[-,，(（]/)[0]).replace(/[^\u4e00-\u9fff]/g, "");
    g.upperEn = g.nameEn.toUpperCase();
    g.enWords = g.upperEn
      .split(/[^A-Z0-9]+/)
      .filter((w) => w.length >= 2 && !["STREET", "ROAD", "ESTATE", "CENTRE", "CENTER"].includes(w));
  }
  store.KNOWN_ROUTE_NOS = new Set(ROUTES.map((r) => r.routeUp));
  store.groupRouteNos = GROUPS.map((g) => new Set([...groupRoutes[g.idx].keys()].map((ri) => ROUTES[ri].routeUp)));
  const routeGroupCount = new Map();
  for (const set of store.groupRouteNos) {
    for (const n of set) routeGroupCount.set(n, (routeGroupCount.get(n) || 0) + 1);
  }
  store.routeGroupCount = routeGroupCount;
}

function specialSnapshot(r) {
  const route = String(r.route).toUpperCase();
  const hit = SPECIAL_SNAPSHOTS[`${r.co}|${route}|${r.bound}`] || SPECIAL_SNAPSHOTS[`${r.co}|${route}`];
  if (hit) return hit;
  if (/^(PB|PN)/.test(route)) return { fare: null, noteTc: "寵物巴士團，須預訂（一人一寵票價以公布為準）" };
  if (r.co === "KMB" && RACECOURSE_ROUTES.has(route)) return { fare: null, noteTc: RACE_NOTE };
  return null;
}

export function initStore(rawData, sourceNote = "網站資料") {
  store.DATA = rawData;
  store.dataSourceNote = sourceNote;
  nearbyGroupCache.clear();
  groupRoutesTextCache.clear();

  // Unify 恒/恆 -> 恆 once at decode time
  const STR = rawData.strings.map((x) => (typeof x === "string" ? x.replace(/恒/g, "恆") : x));
  store.STR = STR;

  const STOPS = rawData.stops.map((s) => {
    const co = rawData.cos[s[0]];
    const nameTc = STR[s[2]];
    const nameEn = STR[s[3]];
    return {
      co,
      stopId: s[1],
      nameTc,
      nameEn,
      flatTc: flat(nameTc),
      flatEn: flat(nameEn),
      lat: s[4],
      lng: s[5],
      poleCode: s[6] || null,
      key: `${co}|${s[1]}`,
    };
  });
  store.STOPS = STOPS;
  store.stopIdxByKey = new Map(STOPS.map((s, i) => [s.key, i]));

  const ROUTES = rawData.routes.map((r, i) => {
    const origTc = String(r[6] || "").replace(/恒/g, "恆");
    const destTc = String(r[8] || "").replace(/恒/g, "恆");
    const nlbMatch = r[14] === "nlb" ? /\|R(\d+)\|/.exec(r[0]) : null;
    const obj = Object.create(RouteProto);
    obj.idx = i;
    obj.key = r[0];
    obj.co = r[1];
    obj.cos = r[2].split("+");
    obj.route = r[3];
    obj.routeUp = String(r[3]).toUpperCase();
    obj.bound = r[4];
    obj.serviceType = r[5];
    obj.origTc = origTc;
    obj.origEn = r[7];
    obj.destTc = destTc;
    obj.destEn = r[9];
    obj.fare = r[10];
    obj.fareHoliday = r[11];
    obj.journeyMin = r[12];
    obj._rawSvc = r[13] || "";
    obj._rawBands = r[17] || "";
    obj.src = r[14];
    obj.nlbRouteId = nlbMatch ? nlbMatch[1] : null;
    obj.special = r[15];
    obj.fareStages = r[16];
    obj.stopIdxs = rawData.routeStops[i] || [];
    obj.nlbFares = (rawData.nlbFares && rawData.nlbFares[i]) || null;
    obj.nlbFaresHoliday = (rawData.nlbFaresHoliday && rawData.nlbFaresHoliday[i]) || null;
    return obj;
  });

  // O(N) grouping by src|route (fixes O(N^2) startup scan!)
  const routesBySrcNo = new Map();
  for (const r of ROUTES) {
    const k = `${r.src}|${r.route}`;
    let list = routesBySrcNo.get(k);
    if (!list) { list = []; routesBySrcNo.set(k, list); }
    list.push(r);
  }
  store.routesBySrcNo = routesBySrcNo;

  // Circular label & special fare snapshot pass (now O(N))
  for (const r of ROUTES) {
    const first = STOPS[r.stopIdxs[0]];
    const last = STOPS[r.stopIdxs[r.stopIdxs.length - 1]];
    const nameCirc = Boolean(
      r.origEn && r.destEn
      && r.origEn.toUpperCase().replace(/[^A-Z0-9]/g, "") === r.destEn.toUpperCase().replace(/[^A-Z0-9]/g, ""),
    );
    const trueCirc = Boolean(first && last && r.stopIdxs.length > 2 && first.nameTc === last.nameTc);
    const siblings = routesBySrcNo.get(`${r.src}|${r.route}`) || [];
    const reverse = siblings.find((x) => x !== r && x.bound !== r.bound);
    const reverseStartsAtLast = Boolean(reverse && last && reverse.origTc === last.nameTc);
    if (nameCirc && !trueCirc && reverseStartsAtLast && last) {
      r.circular = false;
      r.destTc = last.nameTc;
      r.destEn = last.nameEn;
    } else {
      r.circular = nameCirc || trueCirc || /循環線/.test(r.destTc);
    }

    // Precompute normalized search strings after destTc adjustment
    r.origFlatTc = flat(r.origTc);
    r.destFlatTc = flat(r.destTc);
    r.origFlatEn = flat(r.origEn);
    r.destFlatEn = flat(r.destEn);

    const sn = specialSnapshot(r);
    r.specialNoteTc = sn?.noteTc ? sn.noteTc : null;
    if (r.fare != null && r.fare <= 0) r.fare = null;
    if (r.fareHoliday != null && r.fareHoliday <= 0) r.fareHoliday = null;
    if (r.fare == null && sn?.fare != null) r.fare = sn.fare;
    if (r.journeyMin == null && sn?.journeyMin != null) r.journeyMin = sn.journeyMin;
    if (!r._rawSvc && sn?.rawSvc) r._rawSvc = sn.rawSvc;
    if (SPECIAL_EXACT_ROUTES.has(r.routeUp) || /^(PB|PN)/.test(r.routeUp) || RACECOURSE_ROUTES.has(r.routeUp)) {
      r.special = "special";
    }
  }
  store.ROUTES = ROUTES;
  store.routeByKey = new Map(ROUTES.map((r) => [r.key, r]));
  routeCumDistCache = new Array(ROUTES.length);

  // Decode grouped stops (photo-only OCR fields built lazily in ensurePhotoIndices())
  photoIndicesBuilt = false;
  const GROUPS = rawData.groups.map((g, i) => {
    const nameTc = STR[g[0]];
    const nameEn = STR[g[1]];
    const members = g[4];
    return {
      idx: i,
      nameTc,
      nameEn,
      flatTc: flat(nameTc),
      flatEn: flat(nameEn),
      qualifierTc: g[2] >= 0 ? STR[g[2]] : null,
      cos: g[3].split("+"),
      members,
      lat: g[5],
      lng: g[6],
      key: STOPS[members[0]].key,
    };
  });
  store.GROUPS = GROUPS;

  const groupByStopIdx = new Map();
  for (const g of GROUPS) {
    for (const m of g.members) {
      if (!groupByStopIdx.has(m)) groupByStopIdx.set(m, g);
    }
  }
  store.groupByStopIdx = groupByStopIdx;

  const groupRoutes = GROUPS.map(() => new Map());
  const stopRoutes = STOPS.map(() => []);
  ROUTES.forEach((r) => {
    r.stopIdxs.forEach((si, pos) => {
      stopRoutes[si].push({ routeIdx: r.idx, seq: pos + 1 });
      const g = groupByStopIdx.get(si);
      if (!g) return;
      const m = groupRoutes[g.idx];
      const prev = m.get(r.idx);
      if (!prev || pos + 1 < prev.seq) m.set(r.idx, { seq: pos + 1, stopIdx: si });
    });
  });
  store.groupRoutes = groupRoutes;
  store.stopRoutes = stopRoutes;

  // Spatial grid over grouped stops
  const groupGrid = new Map();
  for (const g of GROUPS) {
    const key = `${Math.floor(g.lat / 0.005)},${Math.floor(g.lng / 0.005)}`;
    let bucket = groupGrid.get(key);
    if (!bucket) { bucket = []; groupGrid.set(key, bucket); }
    bucket.push(g);
  }
  store.groupGrid = groupGrid;

  // Places with precomputed flat aliases
  store.PLACES = (rawData.places || []).map((p) => ({
    ...p,
    _flatNames: [p.nameTc, p.nameEn, ...(p.aliases || [])].map(flat).filter(Boolean),
  }));

  // Photo evidence indices are built lazily via ensurePhotoIndices() when Photo Search opens
  store.KNOWN_ROUTE_NOS = new Set();
  store.groupRouteNos = [];
  store.routeGroupCount = new Map();
}

// O(1) reverse route lookup (uses routesBySrcNo index)
export function findReverseRoute(r) {
  const siblings = store.routesBySrcNo.get(`${r.src}|${r.route}`) || [];
  return (
    siblings.find((x) => x !== r && x.serviceType === r.serviceType && x.bound !== r.bound)
    || siblings.find((x) => x !== r && x.bound !== r.bound)
    || null
  );
}

// Effective terminus: trailing duplicated terminus poles count once.
export function effTotalStops(r) {
  if (r._effTotal != null) return r._effTotal;
  let eff = r.stopIdxs.length;
  while (eff > 2 && store.STOPS[r.stopIdxs[eff - 1]]?.nameTc === store.STOPS[r.stopIdxs[eff - 2]]?.nameTc) eff--;
  r._effTotal = eff;
  return eff;
}

// Memoized displayStopIdxs: duplicate terminus/consecutive poles collapsed.
export function displayStopIdxs(r) {
  if (r._displayStopIdxs) return r._displayStopIdxs;
  const terminusBase = (name) => flat(String(name).replace(/[(（]落客站[)）]/g, "").replace(/巴士總站/g, "").replace(/總站/g, ""));
  r._displayStopIdxs = r.stopIdxs.filter((si, i) => {
    if (i === 0) return true;
    const prev = store.STOPS[r.stopIdxs[i - 1]];
    const cur = store.STOPS[si];
    if (prev.flatTc === cur.flatTc && haversineM(prev.lat, prev.lng, cur.lat, cur.lng) <= 100) return false;
    if (
      i >= r.stopIdxs.length - 2
      && terminusBase(prev.nameTc) !== ""
      && terminusBase(prev.nameTc) === terminusBase(cur.nameTc)
      && haversineM(prev.lat, prev.lng, cur.lat, cur.lng) <= 200
    ) return false;
    return true;
  });
  return r._displayStopIdxs;
}

// Lazy cumulative distance array per route (computed only when planner needs it)
export function getRouteCumDist(routeIdx) {
  let cum = routeCumDistCache[routeIdx];
  if (cum) return cum;
  const r = store.ROUTES[routeIdx];
  cum = [0];
  for (let i = 1; i < r.stopIdxs.length; i++) {
    const a = store.STOPS[r.stopIdxs[i - 1]];
    const b = store.STOPS[r.stopIdxs[i]];
    cum.push(cum[i - 1] + haversineM(a.lat, a.lng, b.lat, b.lng));
  }
  routeCumDistCache[routeIdx] = cum;
  return cum;
}

export function nearestGroups(lat, lng, radiusM, limit) {
  const dLat = radiusM / 111000 + 0.005;
  const dLng = radiusM / 100000 + 0.005;
  const out = [];
  for (let la = Math.floor((lat - dLat) / 0.005); la <= Math.floor((lat + dLat) / 0.005); la++) {
    for (let ln = Math.floor((lng - dLng) / 0.005); ln <= Math.floor((lng + dLng) / 0.005); ln++) {
      for (const g of store.groupGrid.get(`${la},${ln}`) || []) {
        if (haversineM(lat, lng, g.lat, g.lng) > radiusM + 400) continue;
        let dist = Infinity;
        for (const m of g.members) dist = Math.min(dist, haversineM(lat, lng, store.STOPS[m].lat, store.STOPS[m].lng));
        if (dist <= radiusM) out.push({ g, dist });
      }
    }
  }
  return out.sort((a, b) => a.dist - b.dist).slice(0, limit);
}

export function nearbyGroupsOf(g, radiusM) {
  const key = `${g.idx}|${radiusM}`;
  const hit = nearbyGroupCache.get(key);
  if (hit) return hit;
  const out = nearestGroups(g.lat, g.lng, radiusM, 60).filter((x) => x.g.idx !== g.idx);
  nearbyGroupCache.set(key, out);
  return out;
}

// Memoized direction summary for a stop group
export function groupRoutesText(g) {
  const hit = groupRoutesTextCache.get(g.idx);
  if (hit !== undefined) return hit;
  const all = [...store.groupRoutes[g.idx].keys()].map((i) => store.ROUTES[i]);
  if (!all.length) {
    groupRoutesTextCache.set(g.idx, "");
    return "";
  }
  const seen = new Set();
  const routes = all.filter((r) => {
    const k = `${r.co}|${r.route}|${flat(r.destTc.replace(/[(（]循環線[)）]$/, ""))}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const destCount = new Map();
  for (const r of routes) destCount.set(r.destTc, (destCount.get(r.destTc) || 0) + 1);
  const dests = [...destCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([d]) => d);
  const previewRoutes = [...new Set(routes.map((r) => r.route))];
  const preview = previewRoutes.slice(0, 4).join("、");
  const uniqueRoutes = new Set(routes.map((r) => `${r.co}|${r.route}`)).size;
  const text = `往${dests.join("／")}方向 · 共 ${uniqueRoutes} 條路線 · ${routes.length} 個方向（${preview}${previewRoutes.length > 4 ? "…" : ""}）`;
  groupRoutesTextCache.set(g.idx, text);
  return text;
}

export function groupCode(g) {
  if (g._code !== undefined) return g._code;
  const short = g.members.map((m) => store.STOPS[m]).find((s) => s.stopId.length <= 6);
  g._code = short ? short.stopId : null;
  return g._code;
}

export function findNearestRouteStop(r, lat, lng) {
  if (!r || lat == null || lng == null) return null;
  const displayIdxs = displayStopIdxs(r);
  let best = null;
  displayIdxs.forEach((si, di) => {
    const s = store.STOPS[si];
    if (!s) return;
    const seq = r.stopIdxs.indexOf(si, di) + 1;
    const dist = haversineM(lat, lng, s.lat, s.lng);
    if (!best || dist < best.dist) {
      best = { si, di, seq, stop: s, dist };
    }
  });
  return best;
}
