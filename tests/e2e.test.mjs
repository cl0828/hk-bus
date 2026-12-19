import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { APP_VERSION, APP_VERSION_LABEL } from "../src/constants.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---- Tree-structured lightweight DOM harness for full view E2E smoke testing ----
const VOID_TAGS = new Set(["INPUT", "IMG", "BR", "HR", "META", "LINK"]);

class MockElement {
  constructor(tag = "DIV") {
    this.tagName = tag.toUpperCase();
    this.id = "";
    this.className = "";
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.children = [];
    this.parentNode = null;
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this._html = "";
    this._text = "";
    this.classList = {
      add: (c) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(c); this.className = [...s].join(" "); },
      remove: (c) => { this.className = this.className.split(/\s+/).filter((x) => x && x !== c).join(" "); },
      toggle: (c, force) => {
        const has = this.className.split(/\s+/).includes(c);
        const on = force !== undefined ? !!force : !has;
        if (on) this.classList.add(c); else this.classList.remove(c);
        return on;
      },
      contains: (c) => this.className.split(/\s+/).includes(c),
    };
  }
  get innerHTML() { return this._html; }
  set innerHTML(v) {
    this._html = String(v ?? "");
    this._text = this._html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    this._parseTree();
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v ?? ""); this._html = this._text; this.children = []; }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      this.dataset[camel] = String(v);
    }
  }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatchEvent(ev) {
    for (const fn of this.listeners.get(ev.type) || []) fn(ev);
  }
  click() {
    this.dispatchEvent({ type: "click", target: this, stopPropagation() {}, preventDefault() {} });
  }
  blur() {}
  scrollIntoView() {}
  remove() {
    if (this.parentNode) {
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
    }
  }
  closest(sel) {
    let cur = this;
    while (cur) {
      if (cur._matches(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  appendChild(el) {
    el.parentNode = this;
    this.children.push(el);
    return el;
  }
  _matches(sel) {
    if (sel.startsWith("#")) return this.id === sel.slice(1);
    if (sel.startsWith(".")) return this.classList.contains(sel.slice(1));
    const attrM = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(sel);
    if (attrM) {
      const got = this.attributes.get(attrM[1]);
      return attrM[2] !== undefined ? got === attrM[2] : got !== undefined;
    }
    return this.tagName === sel.toUpperCase();
  }
  _parseTree() {
    this.children = [];
    const stack = [this];
    const tokRe = /<\/([a-zA-Z0-9]+)\s*>|<([a-zA-Z0-9]+)\b([^>]*?)(\/?)>/g;
    for (const m of this._html.matchAll(tokRe)) {
      if (m[1]) {
        const closeTag = m[1].toUpperCase();
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName === closeTag) { stack.length = i; break; }
        }
        continue;
      }
      const tag = m[2].toUpperCase();
      const attrs = m[3] || "";
      const selfClose = m[4] === "/" || VOID_TAGS.has(tag);
      const el = new MockElement(tag);
      for (const a of attrs.matchAll(/([a-zA-Z0-9_-]+)(?:=("([^"]*)"|'([^']*)'))?/g)) {
        const k = a[1];
        const val = (a[3] ?? a[4] ?? "").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
        if (k === "id") el.id = val;
        else if (k === "class") el.className = val;
        else if (k === "value") el.value = val;
        else if (k === "checked") el.checked = true;
        else if (k === "disabled") el.disabled = true;
        else el.setAttribute(k, val);
      }
      stack[stack.length - 1].appendChild(el);
      if (!selfClose) stack.push(el);
    }
  }
  _walk(out) {
    for (const c of this.children) {
      out.push(c);
      c._walk(out);
    }
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  querySelectorAll(sel) {
    const all = [];
    this._walk(all);
    return all.filter((e) => e._matches(sel));
  }
}

function setupMockBrowser() {
  const ls = new Map();
  const ss = new Map();
  const bodyEl = new MockElement("BODY");
  const appEl = new MockElement("DIV");
  appEl.id = "app";
  bodyEl.appendChild(appEl);
  const docEl = { dataset: {} };
  const docListeners = new Map();
  const winListeners = new Map();

  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, String(v)),
    removeItem: (k) => ls.delete(k),
    clear: () => ls.clear(),
  };
  globalThis.sessionStorage = {
    getItem: (k) => (ss.has(k) ? ss.get(k) : null),
    setItem: (k, v) => ss.set(k, String(v)),
    removeItem: (k) => ss.delete(k),
  };
  globalThis.document = {
    documentElement: docEl,
    body: bodyEl,
    visibilityState: "visible",
    getElementById(id) { return bodyEl.querySelector(`#${id}`); },
    querySelector(sel) { return bodyEl.querySelector(sel); },
    querySelectorAll(sel) { return bodyEl.querySelectorAll(sel); },
    createElement(tag) { return new MockElement(tag); },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };
  globalThis.window = {
    scrollY: 0,
    innerHeight: 844,
    scrollTo() {},
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      for (const fn of winListeners.get(ev.type) || []) fn(ev);
    },
    matchMedia: () => ({ matches: false }),
  };
  globalThis.history = {
    stack: [],
    pushState(s) { this.stack.push(s); },
    replaceState(s) { this.stack[Math.max(0, this.stack.length - 1)] = s; },
    back() { this.stack.pop(); },
  };
  return { appEl, bodyEl, ls };
}

// Static file responder matching GitHub Pages serving behavior (200/206/404 + MIME)
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
};

function serveStatic(reqPath, rangeHeader) {
  const rel = reqPath === "/" || reqPath === "./" ? "index.html" : reqPath.replace(/^\.?\//, "");
  const full = join(ROOT, rel);
  if (!existsSync(full) || statSync(full).isDirectory()) return { status: 404, headers: {}, body: Buffer.alloc(0) };
  const buf = readFileSync(full);
  const ct = MIME[extname(full)] || "application/octet-stream";
  if (rangeHeader) {
    const m = /bytes=(\d+)-(\d*)/.exec(rangeHeader);
    if (m) {
      const start = +m[1];
      const end = m[2] ? Math.min(+m[2], buf.length - 1) : buf.length - 1;
      return {
        status: 206,
        headers: { "content-type": ct, "content-range": `bytes ${start}-${end}/${buf.length}` },
        body: buf.subarray(start, end + 1),
      };
    }
  }
  return { status: 200, headers: { "content-type": ct }, body: buf };
}

describe("E2E Smoke Test 1: Static Asset, MIME & Range Delivery", () => {
  it("resolves every SW SHELL_ASSETS entry, data.json, notices.json, and sw.js with 200 OK & valid MIME types", () => {
    const swSrc = readFileSync(join(ROOT, "sw.js"), "utf8");
    const m = swSrc.match(/const SHELL_ASSETS = \[([\s\S]*?)\];/);
    const assets = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    for (const rel of [...assets, "./data.json", "./notices.json", "./bbi.json", "./sw.js"]) {
      const res = serveStatic(rel);
      assert.equal(res.status, 200, `Expected 200 for ${rel}`);
      assert.ok(res.body.byteLength > 0, `Empty asset ${rel}`);
      if (rel.endsWith(".js")) assert.match(res.headers["content-type"], /javascript/);
      if (rel.endsWith(".json")) assert.match(res.headers["content-type"], /json/);
      if (rel.endsWith(".css")) assert.match(res.headers["content-type"], /css/);
      if (rel.endsWith(".png")) assert.equal(res.headers["content-type"], "image/png");
    }
  });

  it("supports HTTP 206 Range probe on index.html for current version update prompt", () => {
    const res = serveStatic("/", "bytes=0-4096");
    assert.equal(res.status, 206);
    assert.ok(res.body.toString("utf8").includes(`name="hkbus-version" content="${APP_VERSION}"`));
  });
});

describe("E2E Smoke Test 2: Full UI Journeys Across All Views", () => {
  it("completes Home, Search, Route Detail, Stop Board (in-place star + filter + planner handoff), Compare, Alight Reminder, and About", async () => {
    const { appEl } = setupMockBrowser();

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      const okJson = (d) => ({ ok: true, status: 200, json: async () => d, text: async () => JSON.stringify(d) });
      if (u.includes("kmb/route-eta")) {
        const soon = new Date(Date.now() + 5 * 60000).toISOString();
        return okJson({ data: [{ dir: "O", seq: 1, eta: soon, rmk_tc: "" }, { dir: "O", seq: 2, eta: soon, rmk_tc: "" }] });
      }
      if (u.includes("kmb/stop-eta")) {
        const soon = new Date(Date.now() + 4 * 60000).toISOString();
        return okJson({ data: [{ route: "43X", dir: "O", service_type: 1, eta: soon, rmk_tc: "" }] });
      }
      if (u.includes("weather.php")) {
        return okJson({
          temperature: { data: [{ place: "香港天文台", value: 22 }] },
          rainfall: { data: [{ place: "油尖旺", max: 0 }, { place: "沙田", max: 0 }] },
          warningMessage: [],
        });
      }
      if (u.includes("notices.json")) return okJson({ fetchedAt: new Date().toISOString(), notices: [] });
      return okJson({ data: [], routes: [] });
    };

    try {
      const { initStore, store } = await import("../src/store.js");
      const { setRenderCallback, state, runViewCleanups } = await import("../src/state.js");
      const { renderSearch, renderPlaceNearby } = await import("../src/views/home.js");
      const { renderRouteDetail } = await import("../src/views/route.js");
      const { renderBoard } = await import("../src/views/board.js");
      const { renderPlan, runPlan } = await import("../src/views/plan.js");
      const { renderAlight } = await import("../src/views/remind.js");
      const { renderAbout } = await import("../src/views/about.js");
      const { loadFavourites, saveFavourites } = await import("../src/favourites.js");
      const { resolveExactEndpoint } = await import("../src/planner.js");

      const data = JSON.parse(readFileSync(join(ROOT, "data.json"), "utf8"));
      initStore(data, "e2e-test");

      let renderCount = 0;
      const doRender = () => {
        renderCount++;
        runViewCleanups();
        if (state.view.name === "route") return renderRouteDetail(appEl, state.view.routeIdx, state.view.seq, state.view.backLabel);
        if (state.view.name === "board") return renderBoard(appEl, state.view.groupIdx, state.view.backLabel, state.view.mapOpen);
        if (state.view.name === "place") return renderPlaceNearby(appEl, state.view.placeId);
        if (state.tab === "search") return renderSearch(appEl);
        if (state.tab === "plan") return renderPlan(appEl);
        if (state.tab === "remind") return renderAlight(appEl);
        return renderAbout(appEl);
      };
      setRenderCallback(doRender);

      // 1. Home view boots with v4.0 footer and search bar
      state.tab = "search";
      state.view = { name: "home" };
      doRender();
      assert.ok(appEl.innerHTML.includes("香港巴士路線及到站時間"));
      assert.ok(appEl.innerHTML.includes(APP_VERSION_LABEL));

      // Toggle photo & nearby buttons on sticky bar
      document.getElementById("photobtn").click();
      assert.equal(state.photoState.open, true);
      assert.ok(document.getElementById("photozone").innerHTML.includes("影相搵站"));
      document.getElementById("photobtn").click();
      assert.equal(state.photoState.open, false);

      // 2. Route Detail (43X) + in-place star on stop #1
      const r43x = store.ROUTES.find((r) => r.route === "43X" && r.bound === "O");
      assert.ok(r43x);
      state.view = { name: "route", routeIdx: r43x.idx, seq: null, backLabel: "返回" };
      await doRender();
      assert.ok(appEl.innerHTML.includes("43X"));
      assert.ok(appEl.innerHTML.includes("在地圖查看路線"));
      const routeStopStar = document.getElementById("stoplist").querySelector("[data-fav]");
      assert.ok(routeStopStar, "Expected star button in route stop list");
      const rendersBeforeRouteStar = renderCount;
      routeStopStar.click();
      assert.equal(renderCount, rendersBeforeRouteStar, "Route stop star must toggle in-place");
      assert.equal(loadFavourites().length, 1);

      // 3. Stop Board + in-place stop header star (no board reload!) + handoff to planner
      const tstGroup = store.GROUPS.find((g) => g.nameTc.includes("尖沙咀"));
      assert.ok(tstGroup);
      state.view = { name: "board", groupIdx: tstGroup.idx, backLabel: "返回搜尋", mapOpen: false };
      await doRender();
      assert.ok(appEl.innerHTML.includes(tstGroup.nameTc));
      const headStar = document.getElementById("boardhead").querySelector("[data-fav]");
      assert.ok(headStar, "Expected star button in #boardhead");
      const rendersBeforeBoardStar = renderCount;
      headStar.click();
      assert.equal(renderCount, rendersBeforeBoardStar, "Board header star must toggle in-place without re-fetching ETAs");
      assert.equal(headStar.classList.contains("on"), true);
      assert.equal(loadFavourites().length, 2);

      // Verify remove-favourite modal opens & removes cleanly
      headStar.click();
      const removeBtn = document.getElementById("favremove");
      assert.ok(removeBtn, "Expected confirmation modal with #favremove button");
      removeBtn.click();
      assert.equal(loadFavourites().length, 1);
      assert.equal(headStar.classList.contains("on"), false);

      // 4. Place Nearby subview
      const place = store.PLACES[0];
      state.view = { name: "place", placeId: place.id };
      doRender();
      assert.ok(appEl.innerHTML.includes(place.nameTc));

      // 5. Journey Planner end-to-end (沙田市中心 -> 旺角站) + sort + compare
      state.tab = "plan";
      state.view = { name: "home" };
      state.planFrom = resolveExactEndpoint("沙田市中心");
      state.planTo = resolveExactEndpoint("旺角站");
      state.planFromText = "沙田市中心";
      state.planToText = "旺角站";
      state.planMode = "leave";
      const tomorrowHkt = new Date(Date.now() + 86400000 + 8 * 3600000).toISOString().slice(0, 10);
      state.planTimeVal = `${tomorrowHkt}T09:00`;
      await runPlan();
      assert.ok(state.planResult && state.planResult.options.length >= 2, "Expected >= 2 journey options");
      assert.ok(appEl.innerHTML.includes("詳情（地圖、每程車費、轉乘、步行）"));

      // Sort switch updates #planresults in-place
      const rendersBeforeSort = renderCount;
      const cheapestBtn = appEl.querySelector('[data-sort="cheapest"]');
      assert.ok(cheapestBtn);
      cheapestBtn.click();
      assert.equal(state.planSort, "cheapest");
      assert.equal(renderCount, rendersBeforeSort, "Sort change should update #planresults in-place");

      // 5b. Custom Transfer Planner toggle, multi-route Leg 1 UI & 沿途天氣 weather cards
      const customModeBtn = appEl.querySelector('[data-plansubmode="custom"]');
      assert.ok(customModeBtn, "Expected 自訂轉車 toggle in 行程規劃");
      customModeBtn.click();
      assert.equal(state.planSubMode, "custom");
      assert.ok(appEl.innerHTML.includes("自訂轉車時間計算"));
      const r89c = store.ROUTES.find((r) => r.route === "89C" && r.bound === "O" && r.serviceType === 1);
      if (r89c) {
        state.customPlan.leg1RouteIdx = r89c.idx;
        state.customPlan.leg1BoardSeq = 1;
        const tateStopIdx = r89c.stopIdxs.find((si) => store.STOPS[si].nameTc.includes("大老山隧道"));
        if (tateStopIdx != null) state.customPlan.interchange1GroupIdx = store.groupByStopIdx.get(tateStopIdx)?.idx ?? null;
        const r89d = store.ROUTES.find((r) => r.route === "89D" && r.bound === "O" && r.serviceType === 1);
        if (r89d) state.customPlan.leg2RouteIdxs = [r89d.idx];
        state.customPlan.collapsed = false;
        doRender();
        assert.ok(appEl.innerHTML.includes("沿途天氣（天文台地區雨量）"), "Custom Transfer Planner must render 沿途天氣 cards");
        assert.ok(appEl.innerHTML.includes("第 1 程候選路線"), "Custom Transfer Planner must support multi-route Leg 1");
        assert.ok(appEl.innerHTML.includes("收起設定"), "Ready Custom Transfer Planner must offer collapse setup button");
        state.customPlan.collapsed = true;
        doRender();
        assert.ok(appEl.innerHTML.includes("修改設定"), "Collapsed Custom Transfer Planner must show ✎ 修改設定 button");
        assert.equal(appEl.innerHTML.includes("1. 第 1 程候選路線及上車站"), false, "Collapsed mode must hide full setup cards");
        state.customPlan.collapsed = false;
      }
      state.planSubMode = "auto";

      // 6. Alight Reminder setup (simplified button) + no-GPS safety screen
      state.tab = "remind";
      state.view = { name: "home" };
      state.alightRouteIdx = r43x.idx;
      state.alightSeqSel = 3;
      state.alightTracking = false;
      doRender();
      assert.ok(appEl.innerHTML.includes("▶ 開始提醒"), "Alight start button should use simplified label");
      assert.equal(appEl.innerHTML.includes("開始提醒（只畫面"), false, "Old wordy alight start button label must be gone");
      state.alightTracking = true;
      // Regression check: firing GPS error & position callbacks during tracking must not freeze/loop
      let geoOk = null, geoErr = null;
      const origGeo = globalThis.navigator.geolocation;
      Object.defineProperty(globalThis.navigator, "geolocation", {
        configurable: true,
        value: {
          watchPosition: (ok, err) => { geoOk = ok; geoErr = err; return 1; },
          clearWatch: () => {},
        },
      });
      const { startLocWatch } = await import("../src/map.js");
      doRender();
      const scrollElBefore = document.getElementById("alightscroll");
      assert.ok(scrollElBefore, "Tracking view must mount persistent #alightscroll container");
      startLocWatch();
      geoErr?.({ code: 1, PERMISSION_DENIED: 1 });
      assert.ok(document.getElementById("alighthero").innerHTML.includes("未有開啟定位"), "Denied GPS callback must update screen without hanging");
      const stop0 = store.STOPS[r43x.stopIdxs[0]];
      geoOk?.({ coords: { latitude: stop0.lat, longitude: stop0.lng, heading: 0, accuracy: 15 } });
      assert.ok(document.getElementById("alighthero").innerHTML.includes("預計約"), "Live GPS update during tracking must render ETA cleanly");
      assert.strictEqual(document.getElementById("alightscroll"), scrollElBefore, "GPS updates must update in-place without recreating #alightscroll (preserves scrollTop)");
      document.getElementById("alightstop").click();
      assert.ok(document.getElementById("alightstopcancel"), "Stop reminder button must show confirmation modal");
      document.getElementById("alightstopcancel").click();
      assert.equal(state.alightTracking, true, "Cancelling stop confirmation must keep tracking active");
      document.getElementById("alightstop").click();
      document.getElementById("alightstopok").click();
      assert.equal(state.alightTracking, false);
      const { loadAlightSetting, openAlightForLeg, saveAlightSetting } = await import("../src/alight.js");
      assert.equal(loadAlightSetting(), null, "Confirming stop reminder must also clear the saved reminder");
      Object.defineProperty(globalThis.navigator, "geolocation", { configurable: true, value: origGeo });

      // Overwrite warning modal when setting a different alight stop while one is saved
      saveAlightSetting({ routeIdx: r43x.idx, route: r43x.route, co: r43x.co, destTc: r43x.destTc, alightSeq: 2, alightNameTc: store.STOPS[r43x.stopIdxs[1]].nameTc, savedAt: Date.now() });
      openAlightForLeg(r43x.idx, 4);
      const ovCancel = document.getElementById("alightovcancel");
      assert.ok(ovCancel, "Overwrite confirmation modal must appear when a different reminder is already saved");
      ovCancel.click();
      assert.equal(loadAlightSetting().alightSeq, 2, "Cancelling overwrite must preserve existing reminder");
      openAlightForLeg(r43x.idx, 4);
      document.getElementById("alightovok").click();
      assert.equal(loadAlightSetting().alightSeq, 4, "Confirming overwrite must save the new reminder");
      openAlightForLeg(r43x.idx, 1);
      assert.equal(loadAlightSetting().alightSeq, 4, "Stop #1 (origin) must never be accepted as an alighting stop");
      saveAlightSetting(null);

      // 7. About tab (cleaned of version changelog bullets and outdated NLB disclaimer)
      state.tab = "about";
      state.view = { name: "home" };
      doRender();
      assert.ok(appEl.innerHTML.includes(APP_VERSION));
      assert.equal(appEl.innerHTML.includes("v3.8："), false, "Changelog bullets should be removed from About");
      assert.equal(appEl.innerHTML.includes("嶼巴冇即時到站時間"), false, "Outdated NLB disclaimer should be removed");

      saveFavourites([]);
    } finally {
      const { runViewCleanups } = await import("../src/state.js");
      runViewCleanups();
      globalThis.fetch = origFetch;
    }
  });
});
