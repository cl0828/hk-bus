import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { FAV_MAX } from "../src/constants.js";
import { APP_VERSION } from "../src/constants.js";
import { bbiBadgeHtml, evaluateJourneyBbi, findBbiRule, getBbiOffersForRoute, setBbiData } from "../src/bbi.js";
import {
  computeCustomTransfer,
  connectingRoutesAtGroup,
  downstreamGroupsForRoutes,
  interchangeCandidatesAfter,
  leg1AlternativeRoutes,
  pickOverallBestTrip,
  rankCustomOptions,
} from "../src/custom-planner.js";
import { applyTdGtfs, applyTdRouteXml, buildCompactFareStages, extractPoleCode, parseTdRouteXml, rebuildDataFromOfficial } from "../src/data-builder.js";
import { clocksHtml, liveEtasAtStop, parseNlbEtaTime } from "../src/eta.js";
import { boardingFare, fareStagesPrice } from "../src/fares.js";
import { loadFavourites, moveFavourite, orderFavouritesByDistance, saveFavourites } from "../src/favourites.js";
import { LEAFLET_CSS_SRI, LEAFLET_JS_SRI } from "../src/map.js";
import { noticeHtml } from "../src/notices.js";
import { indexNoticesByRoute, matchNoticesForRoute, parseBusNotice } from "../src/notices-parser.js";
import { extractPhotoEvidence, findSignRegionsFromRgba, isOcrConfusableRoute, JSQR_SRI, matchQrStopCandidates, rankPhotoCandidates } from "../src/photo.js";
import { aiEvidenceToText, clearAiApiKey, getAiApiKey, hasAiApiKey, parseAiSignResponse, saveAiApiKey } from "../src/photo-ai.js";
import { generateCandidates, gpsEndpoint, nextDepartureFromBands, resolveExactEndpoint } from "../src/planner.js";
import { searchGroups, searchRoutes } from "../src/search.js";
import { isStopServiceEnded, stopServiceStatus } from "../src/services.js";
import { findNearestRouteStop, initStore, store } from "../src/store.js";
import { shouldAdoptServerData } from "../src/updater.js";
import { cleanName, fold, parseHktDateTimeLocal, validDataShape } from "../src/utils.js";
import { estimateAlightRemainingMin } from "../src/views/remind.js";
import { isSevereHkoSignal, rainAtPoints, signalBannerHtml, thermalBannerHtml, walkWeatherAt } from "../src/weather.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let rawData;

function walkFiles(dir, extRe) {
  let out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walkFiles(full, extRe));
    else if (extRe.test(e.name)) out.push(full);
  }
  return out;
}

before(() => {
  rawData = JSON.parse(readFileSync(join(ROOT, "data.json"), "utf8"));
  initStore(rawData, "delta-test");
});

describe("v3.8 -> v4.0 Delta Tests", () => {
  it("index.html is a lean shell with no inline DATA blob and consistent version", () => {
    const html = readFileSync(join(ROOT, "index.html"), "utf8");
    assert.ok(html.length < 4096, `index.html should be < 4 KB (got ${html.length} bytes)`);
    assert.equal(html.includes("const DATA ="), false, "DATA must not be inlined in index.html");
    assert.equal(html.includes("data:image/png;base64"), false, "base64 PNG must be extracted to icon-180.png");
    assert.ok(html.includes(`name="hkbus-version" content="${APP_VERSION}"`), "meta hkbus-version must match APP_VERSION");

    const sw = readFileSync(join(ROOT, "sw.js"), "utf8");
    assert.ok(sw.includes(`hkbus-shell-${APP_VERSION}`), "sw.js CACHE_NAME must match APP_VERSION");

    const manifest = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8"));
    assert.equal(manifest.start_url, "./");
    assert.equal(manifest.icons[0].src, "./icon-180.png");

    // Verify extracted icon-180.png has valid PNG signature
    const png = readFileSync(join(ROOT, "icon-180.png"));
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  });

  it("no hardcoded dark-only #ffd34d or #fca5a5 inline colors remain in src/ JS modules", () => {
    const jsFiles = walkFiles(join(ROOT, "src"), /\.js$/);
    for (const f of jsFiles) {
      const content = readFileSync(f, "utf8");
      assert.equal(/#ffd34d/i.test(content), false, `Found hardcoded #ffd34d in ${f}`);
      assert.equal(/#fca5a5/i.test(content), false, `Found hardcoded #fca5a5 in ${f}`);
    }
  });

  it("performance deltas: O(N) boot, fast indexed search, fast pruned planner", () => {
    const tBoot = performance.now();
    initStore(rawData, "perf");
    const bootMs = performance.now() - tBoot;
    assert.ok(bootMs < 500, `initStore took ${bootMs.toFixed(1)} ms (budget < 500 ms)`);

    const tSearchR = performance.now();
    const rHits = searchRoutes("43");
    const searchRMs = performance.now() - tSearchR;
    assert.ok(rHits.length > 0);
    assert.ok(searchRMs < 50, `searchRoutes took ${searchRMs.toFixed(1)} ms (budget < 50 ms)`);

    const tSearchG = performance.now();
    const gHits = searchGroups("尖沙咀");
    const searchGMs = performance.now() - tSearchG;
    assert.ok(gHits.groups.length > 0);
    assert.ok(searchGMs < 50, `searchGroups took ${searchGMs.toFixed(1)} ms (budget < 50 ms)`);

    const from = resolveExactEndpoint("沙田市中心");
    const to = resolveExactEndpoint("旺角站");
    const tPlan = performance.now();
    const cands = generateCandidates(from, to);
    const planMs = performance.now() - tPlan;
    assert.ok(cands.length > 0);
    assert.ok(planMs < 1000, `generateCandidates took ${planMs.toFixed(1)} ms (budget < 1000 ms)`);
  });

  it("route-indexed notice matching produces identical output to linear scan", () => {
    const html = `<html><body><h1>運輸署交通通告</h1>
      <p>公眾人士請注意，由2026年12月10日至2026年12月31日，位於彌敦道近旺角奶路臣街的巴士站將臨時遷移，受影響路線包括九巴第1A、2、6號線（往尖沙咀碼頭方向）。</p>
    </body></html>`;
    const notice = parseBusNotice("88888", "臨時遷移巴士站", "2026-12-09", html);
    assert.ok(notice);
    const route = { co: "KMB", route: "1A", origTc: "中秀茂坪", destTc: "尖沙咀碼頭" };
    const stops = [
      { seq: 1, nameTc: "中秀茂坪總站" },
      { seq: 18, nameTc: "旺角奶路臣街" },
      { seq: 25, nameTc: "尖沙咀碼頭" },
    ];
    const atMs = parseHktDateTimeLocal("2026-12-14T12:00").getTime();
    const linear = matchNoticesForRoute([notice], route, stops, atMs);
    const indexed = matchNoticesForRoute(indexNoticesByRoute([notice]), route, stops, atMs);
    assert.deepEqual(indexed, linear);
    assert.equal(indexed.length, 1);
    assert.equal(indexed[0].kind, "relocated");
  });

  it("data-builder normalises 恒 -> 恆 and discovers brand-new Citybus routes", async () => {
    assert.equal(fold("恒安"), "恆安");
    assert.equal(cleanName("恒安邨 <br> 總站"), "恆安邨 - 總站");

    // Mock global fetch to verify Citybus new-route discovery without external network
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      const okJson = (obj) => ({ ok: true, status: 200, json: async () => obj });
      if (u.endsWith("/citybus/route/CTB")) {
        return okJson({
          data: [
            // Joint KMB+CTB route 980A MUST be skipped (never duplicated!)
            { route: "980A", orig_tc: "碩門邨", orig_en: "SHEK MUN", dest_tc: "灣仔", dest_en: "WAN CHAI" },
            // Existing route check + brand-new synthetic route CTB 999Z
            ...Array.from({ length: 100 }, (_, i) => ({
              route: `SYN${i}`,
              orig_tc: "起點", orig_en: "ORIG", dest_tc: "終點", dest_en: "DEST",
            })),
            {
              route: "999Z",
              orig_tc: "恒安測試總站",
              orig_en: "HENG ON TEST",
              dest_tc: "中環測試碼頭",
              dest_en: "CENTRAL TEST PIER",
            },
          ],
        });
      }
      if (u.includes("/citybus/route-stop/CTB/999Z/outbound")) {
        return okJson({
          data: [
            { seq: 1, stop: "999001" },
            { seq: 2, stop: "999002" },
          ],
        });
      }
      if (u.includes("/citybus/stop/999001")) {
        return okJson({ data: { stop: "999001", name_tc: "恒安測試站", name_en: "Heng On Test", lat: "22.418", long: "114.228" } });
      }
      if (u.includes("/citybus/stop/999002")) {
        return okJson({ data: { stop: "999002", name_tc: "中環測試站", name_en: "Central Test", lat: "22.286", long: "114.158" } });
      }
      // Return 404 immediately for all other endpoints so test finishes fast
      return { ok: false, status: 404, json: async () => ({}) };
    };

    try {
      const res = await rebuildDataFromOfficial(rawData, () => {}, { maxRetries: 0 });
      assert.equal(validDataShape(res.data), true);
      const added = res.data.routes.find((r) => r[14] === "ctb" && r[3] === "999Z" && r[4] === "O");
      assert.ok(added, "Brand-new Citybus route 999Z should be discovered and added");
      assert.equal(added[6], "恆安測試總站", "恒 -> 恆 must be normalized in data-builder");
      const dup980a = res.data.routes.find((r) => r[14] === "ctb" && r[3] === "980A");
      assert.equal(dup980a, undefined, "Joint KMB+CTB route 980A must NOT be duplicated as blank CTB route");
      assert.ok(res.addedRoutes >= 1);
      const addedStop = res.data.stops.find((s) => s[1] === "999001");
      assert.ok(addedStop);
      assert.equal(res.data.strings[addedStop[2]], "恆安測試站");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("updater heals a partial cache from clean same-origin data.json and never hits KMB bulk feed in browser", () => {
    const cleanServer = { ...rawData, builtAt: "2026-12-13T23:55:32.615Z", partialNote: "" };
    const partialNewerCache = {
      ...rawData,
      builtAt: "2026-12-14T10:00:00.000Z",
      partialNote: "部分更新：九巴站序資料未能更新（網絡錯誤，沿用現有九巴站序，新增路線方向未加入）",
    };
    const cleanNewerCache = { ...rawData, builtAt: "2026-12-14T10:00:00.000Z", partialNote: "" };

    assert.equal(shouldAdoptServerData(cleanServer, partialNewerCache), true, "Clean server data.json must heal a newer partial cache");
    assert.equal(shouldAdoptServerData(cleanServer, cleanNewerCache), false, "Older server data must not overwrite a newer clean cache");

    const updaterSrc = readFileSync(join(ROOT, "src/updater.js"), "utf8");
    assert.equal(updaterSrc.includes("data-builder.js"), false, "Browser updater must not bundle/call KMB bulk feed downloader");
    assert.equal(updaterSrc.includes("data.etabus.gov.hk"), false, "Browser updater must not fetch KMB bulk endpoints directly");
  });

  it("v4.2: TD ROUTE_BUS.xml parser enriches missing fares and journey times", () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
      <dataroot generated="2026-12-14T08:00:00">
        <ROUTE>
          <COMPANY_CODE>CTB</COMPANY_CODE>
          <ROUTE_NAMEC>999Z</ROUTE_NAMEC>
          <SPECIAL_TYPE>0</SPECIAL_TYPE>
          <JOURNEY_TIME>52</JOURNEY_TIME>
          <LOC_START_NAMEC>恆安測試總站</LOC_START_NAMEC>
          <LOC_END_NAMEC>中環測試碼頭</LOC_END_NAMEC>
          <FULL_FARE>18.5</FULL_FARE>
        </ROUTE>
      </dataroot>`;
    const parsed = parseTdRouteXml(sampleXml);
    assert.equal(parsed.generatedDate, "2026-12-14");
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0].fare, 18.5);
    assert.equal(parsed.entries[0].journeyMin, 52);

    const routes = [
      ["CTB|999Z|O|1", "CTB", "CTB", "999Z", "O", 1, "恆安測試總站", "ORIG", "中環測試碼頭", "DEST", null, null, null, "", "ctb", null, null, ""],
    ];
    const res = applyTdRouteXml(routes, sampleXml);
    assert.equal(res.enrichedFares, 1);
    assert.equal(res.enrichedTimes, 1);
    assert.equal(routes[0][10], 18.5);
    assert.equal(routes[0][12], 52);
  });

  it("v4.2: NLB live ETAs parse cleanly and exact per-stop holiday fares apply on Sundays/holidays", async () => {
    assert.equal(parseNlbEtaTime("2026-12-14 22:15:00"), "2026-12-14T22:15:00+08:00");
    const nlbRoutes = store.ROUTES.filter((r) => r.src === "nlb");
    assert.ok(nlbRoutes.length >= 60);
    assert.equal(nlbRoutes.every((r) => Boolean(r.nlbRouteId)), true, "All NLB routes must decode nlbRouteId");

    const b12 = nlbRoutes.find((r) => r.route === "B12");
    assert.ok(b12 && b12.nlbRouteId);
    const origFetch = globalThis.fetch;
    const future = new Date(Date.now() + 8 * 60000);
    const pad = (n) => String(n).padStart(2, "0");
    const hkt = new Date(future.getTime() + 8 * 3600000);
    const nlbStamp = `${hkt.getUTCFullYear()}-${pad(hkt.getUTCMonth() + 1)}-${pad(hkt.getUTCDate())} ${pad(hkt.getUTCHours())}:${pad(hkt.getUTCMinutes())}:00`;
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        estimatedArrivals: [{ estimatedArrivalTime: nlbStamp, routeVariantName: "", noGPS: 1 }],
      }),
    });
    try {
      const res = await liveEtasAtStop(b12, store.STOPS[b12.stopIdxs[0]]);
      assert.equal(res.ok, true);
      assert.equal(res.etas.length, 1);
      assert.equal(res.etas[0].rmk, "預定班次");
    } finally {
      globalThis.fetch = origFetch;
    }

    // Exact per-stop holiday fare check
    const mockNlb = { ...b12, nlbFares: [10, 8, null], nlbFaresHoliday: [16.5, 12.5, null], stopIdxs: b12.stopIdxs.slice(0, 3) };
    const sunday = parseHktDateTimeLocal("2026-12-20T10:00");
    assert.equal(boardingFare(mockNlb, 2, sunday), 12.5);
  });

  it("v4.2: Custom Transfer Planner (89C -> 89D/74X @ 大老山隧道) ranks multi-route connections and supports 3 legs", async () => {
    const r89c = store.ROUTES.find((r) => r.route === "89C" && r.bound === "O" && r.serviceType === 1);
    assert.ok(r89c);
    const ic1 = interchangeCandidatesAfter(r89c.idx, 1);
    const tate = ic1.hubs.find((h) => h.nameTc.includes("大老山隧道"));
    assert.ok(tate, "大老山隧道 must be surfaced as a major interchange hub for 89C");

    const conn89d = connectingRoutesAtGroup(tate.groupIdx, ["89C"], "89D");
    const conn74x = connectingRoutesAtGroup(tate.groupIdx, ["89C"], "74X");
    assert.ok(conn89d.length > 0 && conn74x.length > 0);
    const r89dIdx = conn89d[0].routeIdx;
    const r74xIdx = conn74x[0].routeIdx;

    // 2-leg multi-route evaluation at a deterministic daytime schedule (no live fetch needed)
    const res2 = await computeCustomTransfer({
      leg1RouteIdx: r89c.idx,
      leg1BoardSeq: 1,
      interchange1GroupIdx: tate.groupIdx,
      leg2RouteIdxs: [r89dIdx, r74xIdx],
      useLeg3: false,
      mode: "leave",
      timeVal: "2026-12-15T09:00",
    });
    assert.equal(res2.error, null);
    assert.ok(res2.trips.length > 0);
    assert.ok(res2.trips[0].best, "Expected a best connecting route between 89D and 74X");
    assert.ok(res2.trips[0].alternatives.length >= 1, "Expected runner-up candidate route in alternatives");

    // 3-leg chain check
    const ic2List = downstreamGroupsForRoutes([r89dIdx], tate.groupIdx);
    const ic2 = ic2List.all.find((g) => connectingRoutesAtGroup(g.groupIdx, ["89C", "89D"], "").length > 0);
    assert.ok(ic2);
    const leg3Cands = connectingRoutesAtGroup(ic2.groupIdx, ["89C", "89D"], "");
    const res3 = await computeCustomTransfer({
      leg1RouteIdx: r89c.idx,
      leg1BoardSeq: 1,
      interchange1GroupIdx: tate.groupIdx,
      leg2RouteIdxs: [r89dIdx],
      useLeg3: true,
      interchange2GroupIdx: ic2.groupIdx,
      leg3RouteIdxs: [leg3Cands[0].routeIdx],
      mode: "leave",
      timeVal: "2026-12-15T09:00",
    });
    assert.equal(res3.error, null);
    assert.ok(res3.trips.length > 0);
    assert.ok(res3.trips[0].best?.leg3, "3-leg custom transfer must resolve leg 3 connection");
  });

  it("v4.3: Custom Transfer Planner supports multi-route Leg 1 (up to 5) and weather coordinates", async () => {
    const r89c = store.ROUTES.find((r) => r.route === "89C" && r.bound === "O" && r.serviceType === 1);
    assert.ok(r89c);
    const ic1 = interchangeCandidatesAfter(r89c.idx, 1);
    const tate = ic1.hubs.find((h) => h.nameTc.includes("大老山隧道"));
    assert.ok(tate);

    let chosenSeq = null;
    let alts = [];
    for (let seq = 1; seq < tate.seq; seq++) {
      const a = leg1AlternativeRoutes(r89c.idx, seq, tate.groupIdx, [], "");
      if (a.length > 0) { chosenSeq = seq; alts = a; break; }
    }
    assert.ok(chosenSeq != null && alts.length > 0, "Expected at least one alternative Leg 1 route heading to 大老山隧道");

    const conn89d = connectingRoutesAtGroup(tate.groupIdx, ["89C"], "89D");
    const conn74x = connectingRoutesAtGroup(tate.groupIdx, ["89C"], "74X");
    assert.ok(conn89d.length > 0 && conn74x.length > 0);

    const res = await computeCustomTransfer({
      leg1RouteIdx: r89c.idx,
      leg1ExtraRouteIdxs: [alts[0].routeIdx],
      leg1BoardSeq: chosenSeq,
      interchange1GroupIdx: tate.groupIdx,
      leg2RouteIdxs: [conn89d[0].routeIdx, conn74x[0].routeIdx],
      useLeg3: false,
      mode: "leave",
      timeVal: "2026-12-15T09:00",
    });
    assert.equal(res.error, null);
    assert.equal(res.meta.leg1Routes.length, 2);
    assert.ok(res.meta.board1?.lat && res.meta.ic1?.lat, "Weather coordinates must be returned in meta");
    assert.ok(res.trips.length > 0);
    assert.equal(res.trips.filter((t) => t.isOverallBest).length, 1, "Exactly one trip should be marked overall best when multi-route Leg 1 is used");
    assert.equal(res.trips[0].isOverallBest, true, "Overall best trip must always be shown first");
  });

  it("v4.3: Automated TD Fare Refresh updates changed fares (ROUTE_BUS.xml) and sectional fares/schedules (TD GTFS)", () => {
    const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
      <dataroot generated="2026-12-20T08:00:00">
        <ROUTE>
          <COMPANY_CODE>KMB</COMPANY_CODE>
          <ROUTE_NAMEC>1</ROUTE_NAMEC>
          <SPECIAL_TYPE>0</SPECIAL_TYPE>
          <JOURNEY_TIME>48</JOURNEY_TIME>
          <LOC_START_NAMEC>竹園邨</LOC_START_NAMEC>
          <LOC_END_NAMEC>尖沙咀碼頭</LOC_END_NAMEC>
          <FULL_FARE>7.2</FULL_FARE>
        </ROUTE>
      </dataroot>`;
    const routes = [
      ["KMB|1|O|1", "KMB", "KMB", "1", "O", 1, "竹園邨", "CHUK YUEN ESTATE", "尖沙咀碼頭", "STAR FERRY", 6.7, null, 46, "", "kmb", null, null, ""],
      ["KMB|1|O|2", "KMB", "KMB", "1", "O", 2, "竹園邨", "CHUK YUEN ESTATE", "尖沙咀碼頭", "STAR FERRY", 6.7, null, 46, "", "kmb", null, null, ""],
    ];
    const xmlRes = applyTdRouteXml(routes, sampleXml, { refreshExisting: true });
    assert.equal(xmlRes.updatedFares, 1);
    assert.equal(routes[0][10], 7.2, "Regular route full fare must refresh to new official TD price");
    assert.equal(routes[0][12], 48, "Regular route journey time must refresh");
    assert.equal(routes[1][10], 6.7, "Special serviceType > 1 must not be clobbered by regular route XML");

    const onMap = new Map([
      [1, new Map([[2, 4.0], [3, 4.0], [4, 7.2], [5, 7.2]])],
      [2, new Map([[3, 4.0], [4, 7.2], [5, 7.2]])],
      [3, new Map([[4, 5.8], [5, 5.8]])],
      [4, new Map([[5, 5.8]])],
    ]);
    const stages = buildCompactFareStages(onMap, 5);
    assert.ok(stages && stages.maxSeq === 5 && stages.groups.length === 2);
    const mockR = { stopIdxs: [0, 1, 2, 3, 4], fareStages: stages };
    assert.equal(fareStagesPrice(mockR, 1, 3), 4.0);
    assert.equal(fareStagesPrice(mockR, 2, 3), 4.0);
    assert.equal(fareStagesPrice(mockR, 2, 4), 7.2);
    assert.equal(fareStagesPrice(mockR, 3, 5), 5.8);
    assert.equal(fareStagesPrice(mockR, 4, 5), 5.8);

    const gtfsRoutes = [
      ["KMB|1|O|1", "KMB", "KMB", "1", "O", 1, "竹園邨", "CHUK YUEN ESTATE", "尖沙咀碼頭", "STAR FERRY", 6.7, null, 46, "", "kmb", null, null, ""],
      ["KMB|1|I|1", "KMB", "KMB", "1", "I", 1, "尖沙咀碼頭", "STAR FERRY", "竹園邨", "CHUK YUEN ESTATE", 6.7, null, 46, "", "kmb", null, null, ""],
    ];
    const gtfsRouteStops = [[1, 2, 3, 4, 5], [5, 4, 1]];
    const masks = ["1111100"];
    const gtfsRes = applyTdGtfs(gtfsRoutes, gtfsRouteStops, masks, {
      routes: "route_id,agency_id,route_short_name,route_long_name,route_type\n1001,KMB,1,CHUK YUEN ESTATE - STAR FERRY,3\n",
      fareAttributes: [
        "fare_id,price,currency_type,payment_method,transfers,agency_id",
        "1001-1-1-2,7.2,HKD,0,0,KMB",
        "1001-1-1-3,7.2,HKD,0,0,KMB",
        "1001-1-1-4,7.2,HKD,0,0,KMB",
        "1001-1-1-5,7.2,HKD,0,0,KMB",
        "1001-1-2-3,7.2,HKD,0,0,KMB",
        "1001-1-2-4,7.2,HKD,0,0,KMB",
        "1001-1-2-5,7.2,HKD,0,0,KMB",
        "1001-1-3-4,5.8,HKD,0,0,KMB",
        "1001-1-3-5,5.8,HKD,0,0,KMB",
        "1001-1-4-5,5.8,HKD,0,0,KMB",
        "1001-2-1-2,7.2,HKD,0,0,KMB",
        "1001-2-1-3,7.2,HKD,0,0,KMB",
        "1001-2-1-4,7.2,HKD,0,0,KMB",
        "1001-2-1-5,7.2,HKD,0,0,KMB",
      ].join("\n"),
      calendar: "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n287,1,1,1,1,1,0,0,20200101,20991231\n",
      trips: "route_id,service_id,trip_id\n1001,287,1001-1-287-0535\n",
      frequencies: "trip_id,start_time,end_time,headway_secs\n1001-1-287-0535,05:35:00,09:00:00,600\n",
    });
    assert.equal(gtfsRes.gtfsFaresUpdated, 2);
    assert.equal(gtfsRes.gtfsStagesUpdated, 1);
    assert.equal(gtfsRes.gtfsSchedulesUpdated, 1);
    assert.equal(gtfsRoutes[0][10], 7.2);
    assert.deepEqual(gtfsRoutes[0][16], {
      maxSeq: 5,
      groups: [
        { from: 1, to: 2, off: [[2, 7.2]] },
        { from: 3, to: 4, off: [[4, 5.8]] },
      ],
    });
    assert.equal(gtfsRoutes[0][13], "1111100,335,540");
    assert.equal(gtfsRoutes[0][17], "0,335,540,10");
    assert.equal(gtfsRoutes[1][10], 7.2);
    assert.equal(gtfsRoutes[1][16], null, "Mismatched stop count must skip fareStages safely");
  });

  it("v4.3: after-midnight band lookup finds late-night tail before next morning, and marks true last bus with no next-day backup", async () => {
    const r87d = store.ROUTES.find((r) => r.route === "87D" && r.destTc.includes("錦英"));
    assert.ok(r87d);
    // At 00:08 HKT, nextDepartureFromBands must find the after-midnight tail (<= 00:30), NOT wrap to 06:00!
    const afterMid = nextDepartureFromBands(r87d, parseHktDateTimeLocal("2026-12-15T00:08"));
    assert.ok(afterMid && afterMid.dep.getTime() < parseHktDateTimeLocal("2026-12-15T01:00").getTime(), "Expected after-midnight departure before 01:00");

    // On a true last-bus transfer (281A -> 87D at 海防道 around 00:25), 87D's last bus must be flagged isLast with backup=null
    const r281a = store.ROUTES.find((r) => r.route === "281A" && r.stopIdxs.some((si) => store.STOPS[si].nameTc.includes("海防道")));
    assert.ok(r281a);
    const haiphongStopIdx = r281a.stopIdxs.find((si) => store.STOPS[si].nameTc.includes("海防道"));
    const haiphongGroup = store.groupByStopIdx.get(haiphongStopIdx);
    const resLate = await computeCustomTransfer({
      leg1RouteIdx: r281a.idx,
      leg1BoardSeq: 1,
      interchange1GroupIdx: haiphongGroup.idx,
      leg2RouteIdxs: [r87d.idx],
      useLeg3: false,
      mode: "leave",
      timeVal: "2026-12-15T00:15",
    });
    assert.equal(resLate.error, null);
    const lastLeg2Trip = resLate.trips.find((t) => t.best?.leg2?.isLast);
    assert.ok(lastLeg2Trip, "Expected last 87D bus near 00:30 to be marked isLast");
    assert.equal(lastLeg2Trip.best.leg2.backup, null, "Last bus must not show next morning's 06:00 bus as a backup");
  });

  it("v4.3: KMB bulk route-stop HTTP 403 automatically falls back to per-route KMB route-stop cleanly", async () => {
    const kmbRoutesInBase = rawData.routes.filter((r) => r[14] === "kmb");
    const stopKeyByIdx = new Map(rawData.stops.map((s, i) => [i, s[1]]));
    const seqByUrl = new Map();
    for (let i = 0; i < rawData.routes.length; i++) {
      const r = rawData.routes[i];
      if (r[14] !== "kmb") continue;
      const dirWord = r[4] === "I" ? "inbound" : "outbound";
      const k = `/kmb/route-stop/${encodeURIComponent(r[3])}/${dirWord}/${encodeURIComponent(r[5])}`;
      seqByUrl.set(
        k,
        (rawData.routeStops[i] || []).map((si, idx) => ({
          route: r[3],
          bound: r[4],
          service_type: String(r[5]),
          seq: String(idx + 1),
          stop: stopKeyByIdx.get(si),
        })),
      );
    }
    const origFetch = globalThis.fetch;
    let perRouteHits = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/kmb/route-stop")) return { ok: false, status: 403, json: async () => ({}) };
      if (u.includes("/kmb/route-stop/")) {
        perRouteHits++;
        const pathPart = u.slice(u.indexOf("/kmb/route-stop/"));
        return { ok: true, status: 200, json: async () => ({ data: seqByUrl.get(pathPart) || [] }) };
      }
      if (u.endsWith("/kmb/route")) return { ok: false, status: 500, json: async () => ({}) };
      if (u.includes("/nlb/route.php")) return { ok: true, status: 200, json: async () => ({ routes: [] }) };
      if (u.includes("/citybus/route/CTB")) return { ok: true, status: 200, json: async () => ({ data: [] }) };
      return { ok: false, status: 404, json: async () => ({}) };
    };
    try {
      const res = await rebuildDataFromOfficial(rawData, () => {}, { maxRetries: 0 });
      assert.ok(perRouteHits >= kmbRoutesInBase.length * 0.9, "Must fall back to per-route KMB route-stop on HTTP 403");
      assert.ok(res.kmbSeqUpdated >= kmbRoutesInBase.length * 0.9);
      assert.equal(res.partialNote.includes("九巴站序"), false, "KMB route-stop partial warning must be cleared after per-route fallback");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("v4.4: Custom Transfer Planner prefers comfortable >=3 min transfer within 5 min arrival window and labels win reason", () => {
    const t0 = Date.parse("2026-12-15T14:00:00Z");
    const tightFast = {
      leg2: { tight: true, waitMin: 2 },
      leg3: null,
      late: false,
      sortKeyMs: t0,
      totalWaitMin: 2,
      totalFare: 28.5,
    };
    const safeNear = {
      leg2: { tight: false, waitMin: 5 },
      leg3: null,
      late: false,
      sortKeyMs: t0 + 3 * 60000, // 3 min later, within 5 min comfort window
      totalWaitMin: 5,
      totalFare: 28.5,
    };
    const safeMuchSlower = {
      leg2: { tight: false, waitMin: 12 },
      leg3: null,
      late: false,
      sortKeyMs: t0 + 12 * 60000, // 12 min later, outside 5 min comfort window
      totalWaitMin: 12,
      totalFare: 28.5,
    };

    const rankedNear = rankCustomOptions([tightFast, safeNear]);
    assert.equal(rankedNear[0], safeNear, "Comfortable transfer within 5 min must beat tight transfer");

    const rankedFar = rankCustomOptions([tightFast, safeMuchSlower]);
    assert.equal(rankedFar[0], tightFast, "Genuinely much faster tight transfer (>5 min faster) must still win");

    const { winner: w1, reason: r1 } = pickOverallBestTrip([
      { dep1: new Date(t0 - 20 * 60000), best: tightFast },
      { dep1: new Date(t0 - 18 * 60000), best: safeNear },
    ]);
    assert.equal(w1.best, safeNear);
    assert.equal(r1, "穩陣接駁");

    const { winner: w2, reason: r2 } = pickOverallBestTrip([
      { dep1: new Date(t0 - 20 * 60000), best: tightFast },
      { dep1: new Date(t0 - 18 * 60000), best: safeMuchSlower },
    ]);
    assert.equal(w2.best, tightFast);
    assert.equal(r2, "最快");
  });

  it("v4.5: BBI Transfer Discounts handles all 5 discount types, time windows, stop matching, 3-leg chains, Child/Elderly $2, and real bbi.json", () => {
    const bbiRaw = JSON.parse(readFileSync(join(ROOT, "bbi.json"), "utf8"));
    assert.ok(Object.keys(bbiRaw.rules).length > 500, "bbi.json must contain KMB/LWB BBI rules");
    setBbiData(bbiRaw);

    // 1. Real 43X -> 40X -> 263 commute from user's screenshot: $10.4 + $10.4 + $7.7 = $28.5 -> $18.1 (-$10.4)
    const r43x = store.ROUTES.find((r) => r.route === "43X" && r.destTc.includes("荃灣"));
    const r40x = store.ROUTES.find((r) => r.route === "40X" && r.destTc.includes("葵涌"));
    const r263 = store.ROUTES.find((r) => r.route === "263" && r.destTc.includes("屯門"));
    assert.ok(r43x && r40x && r263);
    const t0 = new Date("2026-12-15T13:46:00Z");
    const res3 = evaluateJourneyBbi(
      [
        { r: r43x, fare: 10.4, dep: t0, alightTc: "石門轉車站-新界鄉議局大樓", boardTc: "德信中學" },
        { r: r40x, fare: 10.4, dep: new Date(t0.getTime() + 15 * 60000), alightTc: "城門隧道轉車站", boardTc: "石門轉車站-新界鄉議局大樓" },
        { r: r263, fare: 7.7, dep: new Date(t0.getTime() + 44 * 60000), alightTc: "屯門公路轉車站", boardTc: "城門隧道轉車站" },
      ],
      "adult",
    );
    assert.equal(res3.origTotal, 28.5);
    assert.equal(res3.totalSaved, 10.4);
    assert.equal(res3.netTotal, 18.1);
    assert.ok(bbiBadgeHtml(res3).includes("-$10.4"));

    // 2. Elderly $2/20% scheme: free Leg 2 ($10.4 - $10.4 = $0) -> Elderly pays $0 on Leg 2 (not $2.0)!
    const res3Eld = evaluateJourneyBbi(
      [
        { r: r43x, fare: 10.4, dep: t0, alightTc: "石門轉車站-新界鄉議局大樓", boardTc: "德信中學" },
        { r: r40x, fare: 10.4, dep: new Date(t0.getTime() + 15 * 60000), alightTc: "城門隧道轉車站", boardTc: "石門轉車站-新界鄉議局大樓" },
      ],
      "elderly",
    );
    assert.equal(res3Eld.netTotal, 2.1, "Elderly 20% of $10.4 = $2.1 on Leg 1, $0 on free BBI Leg 2");

    // 3. Real 89C -> 89D at 大老山隧道 (-$7.7), AND expired time window (>150 min) yields no discount
    const r89c = store.ROUTES.find((r) => r.route === "89C" && r.destTc.includes("觀塘"));
    const r89d = store.ROUTES.find((r) => r.route === "89D" && r.destTc.includes("藍田"));
    assert.ok(r89c && r89d);
    const ruleOk = findBbiRule(r89c, r89d, "大老山隧道轉車站", 25, 10.4, 10.4);
    assert.ok(ruleOk && ruleOk.adult === 7.7);
    const ruleExpired = findBbiRule(r89c, r89d, "大老山隧道轉車站", 180, 10.4, 10.4);
    assert.equal(ruleExpired, null, "Transfer exceeding 150 min time limit must not receive BBI discount");

    // 4. Route Detail offers lookup for 89C
    const offers89c = getBbiOffersForRoute(r89c);
    assert.ok(offers89c.length >= 10, "89C must surface its BBI offers for Route Detail");

    // 5. Synthetic check for CTB total cap (TF), fixed 2nd leg (FF), free Leg 1 (L1), and joint KMB+CTB note
    setBbiData({
      builtAt: "2026-12-15T00:00:00Z",
      dests: ["", "機場", "銅鑼灣"],
      stops: ["", "青嶼幹線巴士轉乘站"],
      rules: {
        "CTB|A11|1": [["A10", 1, 2, 49.7, 120, 1, 1, 24.9, 24.9]],
        "CTB|1|2": [["A11", 1, 4, 0, 90, 1, 0]],
        "KMB|980A|2": [["89D", 2, 0, 0, 150, 1, 0]],
      },
    });
    const mA11 = { co: "CTB", cos: ["CTB"], route: "A11", routeUp: "A11", destTc: "機場" };
    const mA10 = { co: "CTB", cos: ["CTB"], route: "A10", routeUp: "A10", destTc: "機場" };
    const tfAdult = evaluateJourneyBbi([
      { r: mA11, fare: 41.9, dep: t0, alightTc: "青嶼幹線巴士轉乘站" },
      { r: mA10, fare: 49.7, dep: new Date(t0.getTime() + 40 * 60000), alightTc: "機場" },
    ], "adult");
    assert.equal(tfAdult.netTotal, 49.7);
    const tfChild = evaluateJourneyBbi([
      { r: mA11, fare: 41.9, dep: t0, alightTc: "青嶼幹線巴士轉乘站" },
      { r: mA10, fare: 49.7, dep: new Date(t0.getTime() + 40 * 60000), alightTc: "機場" },
    ], "child");
    assert.equal(tfChild.netTotal, 24.9, "CTB exact child total fare cap must apply");

    const m1 = { co: "CTB", cos: ["CTB"], route: "1", routeUp: "1", destTc: "銅鑼灣" };
    const l1Res = evaluateJourneyBbi([
      { r: m1, fare: 4.8, dep: t0, alightTc: "干諾道中" },
      { r: mA11, fare: 41.9, dep: new Date(t0.getTime() + 20 * 60000), alightTc: "機場" },
    ], "adult");
    assert.equal(l1Res.netTotal, 41.9, "CTB L1 must rebate full Leg 1 fare ($4.8)");

    const mJoint = { co: "KMB", cos: ["KMB", "CTB"], route: "980A", routeUp: "980A", destTc: "銅鑼灣" };
    const m89d = { co: "KMB", cos: ["KMB"], route: "89D", routeUp: "89D", destTc: "銅鑼灣" };
    const jointRes = evaluateJourneyBbi([
      { r: mJoint, fare: 24.4, dep: t0, alightTc: "大老山隧道" },
      { r: m89d, fare: 10.4, dep: new Date(t0.getTime() + 20 * 60000), alightTc: "銅鑼灣" },
    ], "adult");
    assert.equal(jointRes.netTotal, 24.4);
    assert.equal(jointRes.applied[0].jointNote, "只限乘搭九巴班次");

    // Restore real bbi.json for subsequent tests
    setBbiData(bbiRaw);
  });

  it("v4.6: nearest route stop, favourites ordering (max 5), HKO severe signal banner, and alight ETA", () => {
    // 1. Nearest stop along KMB 81C inbound
    const r81c = store.ROUTES.find((r) => r.co === "KMB" && r.route === "81C" && r.bound === "I" && r.serviceType === 1);
    assert.ok(r81c && r81c.stopIdxs.length >= 30);
    const midStop = store.STOPS[r81c.stopIdxs[10]];
    const nearest = findNearestRouteStop(r81c, midStop.lat + 0.0001, midStop.lng + 0.0001);
    assert.ok(nearest && nearest.seq === 11 && nearest.dist < 50);

    // 2. Favourites cap remains 5, manual reorder and non-destructive GPS ordering work
    assert.equal(FAV_MAX, 5);
    const g1 = store.GROUPS[0];
    const g2 = store.GROUPS[10];
    const g3 = store.GROUPS[20];
    const mockFavs = [
      { id: `stop|${g1.idx}`, kind: "stop", groupIdx: g1.idx, nameTc: g1.nameTc },
      { id: `stop|${g2.idx}`, kind: "stop", groupIdx: g2.idx, nameTc: g2.nameTc },
      { id: `stop|${g3.idx}`, kind: "stop", groupIdx: g3.idx, nameTc: g3.nameTc },
    ];
    saveFavourites(mockFavs);
    const moved = moveFavourite(2, -1);
    assert.deepEqual(moved.map((f) => f.id), [mockFavs[0].id, mockFavs[2].id, mockFavs[1].id]);
    const byDist = orderFavouritesByDistance(loadFavourites(), g2.lat, g2.lng);
    assert.equal(byDist[0].fav.id, mockFavs[1].id, "Closest favourite must sort first when GPS ordering is enabled");
    saveFavourites([]);

    // 3. HKO severe vs moderate signal banner formatting
    assert.equal(isSevereHkoSignal(["TC3", "WRAINA"]), false);
    assert.equal(isSevereHkoSignal(["TC8NE"]), true);
    assert.equal(isSevereHkoSignal(["WRAINB"]), true);
    const t3Html = signalBannerHtml({ signalTc: "三號強風信號", signalCodes: ["TC3"], severeSignal: false });
    assert.ok(t3Html.includes("signalbar") && !t3Html.includes("severe") && t3Html.includes("三號強風信號"));
    const t8Html = signalBannerHtml({ signalTc: "八號東北烈風或暴風信號", signalCodes: ["TC8NE"], severeSignal: true });
    assert.ok(t8Html.includes("signalbar severe") && t8Html.includes("大部分日間巴士路線"));

    // 4. Alight Reminder remaining arrival time estimate
    const etaMin = estimateAlightRemainingMin(r81c, 5, 20, 4500, new Date("2026-12-15T11:00:00+08:00"));
    assert.ok(etaMin != null && etaMin >= 5 && etaMin <= 90);
    assert.equal(estimateAlightRemainingMin(r81c, 20, 20, 50), 0);

    // 5. Security hardening: noticeHtml rejects non-HTTPS URLs & lazy Leaflet loader preserves SRI hashes
    const unsafeNotice = noticeHtml({ kind: "diversion", status: "active", periodLabel: "今日", summaryTc: "測試", url: "javascript:alert(1)" }, false);
    assert.ok(!unsafeNotice.includes("javascript:"), "noticeHtml must drop non-HTTPS URLs");
    const safeNotice = noticeHtml({ kind: "diversion", status: "active", periodLabel: "今日", summaryTc: "測試", url: "https://www.td.gov.hk/tc/traffic_notices/index.html" }, false);
    assert.ok(safeNotice.includes('href="https://www.td.gov.hk/tc/traffic_notices/index.html"'));
    assert.equal(LEAFLET_CSS_SRI, "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=");
    assert.equal(LEAFLET_JS_SRI, "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=");
  });

  it("v4.7: GPS origin endpoint works with journey planner candidate generation", () => {
    // Near Tsim Sha Tsui Star Ferry / Haiphong Road
    const ep = gpsEndpoint(22.2974, 114.1722);
    assert.ok(ep && ep.type === "place" && ep.place.id === "__gps__");
    assert.equal(ep.place.nameTc, "我的目前位置");
    assert.ok(ep.place.nameEn.includes("近「"), "GPS endpoint should display nearest bus stop hint");
    const dest = resolveExactEndpoint("沙田市中心");
    assert.ok(dest);
    const cands = generateCandidates(ep, dest);
    assert.ok(Array.isArray(cands) && cands.length > 0, "GPS origin must generate valid bus route candidates");

    // Deduplicate redundant '最後班次' remark when [尾班車] badge is already rendered
    const r87c = store.ROUTES.find((r) => r.route === "87C") || store.ROUTES[0];
    const htmlLast = clocksHtml([{ eta: "2026-12-16T22:32:00+08:00", rmk: "最後班次" }], r87c, 3);
    assert.ok(htmlLast.includes("尾班車") && !htmlLast.includes("最後班次"), "Redundant 最後班次 remark should be hidden when 尾班車 badge is shown");
    const htmlCombo = clocksHtml([{ eta: "2026-12-16T22:32:00+08:00", rmk: "原定班次 · 最後班次" }], r87c, 3);
    assert.ok(htmlCombo.includes("原定班次") && htmlCombo.includes("尾班車") && !htmlCombo.includes("最後班次"));

    // Service-hour validation (split AM/PM peak windows, before first bus, during ride, after last bus)
    const mockPeakRoute = {
      stopIdxs: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      journeyMin: 60,
      services: [
        { days: "1111100", first: 450, last: 510, specialLast: null }, // AM 07:30-08:30
        { days: "1111100", first: 1050, last: 1110, specialLast: null }, // PM 17:30-18:30
      ],
    };
    assert.equal(stopServiceStatus(mockPeakRoute, 5, { ymd: "2026-12-16", serviceDay: 2, weekdayMon0: 2, minutes: 6 * 60 }), "not_started", "Before AM first bus");
    assert.equal(stopServiceStatus(mockPeakRoute, 5, { ymd: "2026-12-16", serviceDay: 2, weekdayMon0: 2, minutes: 7 * 60 + 20 }), "active", "Within 20m pre-departure window");
    assert.equal(stopServiceStatus(mockPeakRoute, 5, { ymd: "2026-12-16", serviceDay: 2, weekdayMon0: 2, minutes: 13 * 60 }), "not_started", "Between AM and PM peak windows");
    assert.equal(stopServiceStatus(mockPeakRoute, 2, { ymd: "2026-12-16", serviceDay: 2, weekdayMon0: 2, minutes: 19 * 60 + 10 }), "ended", "After PM last bus at early stop");
    assert.equal(stopServiceStatus(mockPeakRoute, 10, { ymd: "2026-12-16", serviceDay: 2, weekdayMon0: 2, minutes: 19 * 60 + 10 }), "active", "Terminus still reachable on PM last bus");
    assert.equal(stopServiceStatus(mockPeakRoute, 5, { ymd: "2026-12-20", serviceDay: 6, weekdayMon0: 6, minutes: 8 * 60 }), "no_service", "Sunday no service for weekday-only route");
    assert.equal(isStopServiceEnded(mockPeakRoute, 5, { ymd: "2026-12-16", serviceDay: 2, weekdayMon0: 2, minutes: 13 * 60 }), true);
  });

  it("v4.8: lean 1st-load critical path (no render-blocking Leaflet, <=16 static boot modules, fast lazy initStore)", () => {
    const html = readFileSync(join(ROOT, "index.html"), "utf8");
    assert.ok(!html.includes("unpkg.com/leaflet"), "index.html must not block first paint on third-party Leaflet CDN");
    assert.ok(html.includes('rel="modulepreload"'), "index.html must modulepreload core boot modules in parallel");
    assert.ok(html.includes("__hkbusDataPromise"), "index.html must initiate parallel cold-start data.json fetch");

    // Verify static ES module graph from src/main.js stays lean (<= 16 modules, excluding heavy planner/photo/notices)
    const seen = new Set();
    const walk = (rel) => {
      const norm = join(ROOT, rel);
      if (seen.has(norm)) return;
      seen.add(norm);
      const src = readFileSync(norm, "utf8");
      for (const m of src.matchAll(/import\s+(?:[\s\S]*?from\s+)?['"](\.[^'"]+)['"]/g)) {
        const nextRel = join(dirname(rel), m[1]);
        walk(nextRel);
      }
    };
    walk("src/main.js");
    assert.ok(seen.size <= 16, `Expected <= 16 static boot modules, got ${seen.size}`);
    assert.ok(![...seen].some((p) => p.endsWith("planner.js") || p.endsWith("photo.js") || p.endsWith("bbi.js")),
      "Heavy planner/photo/bbi modules must not be statically imported at boot");

    // Verify lazy initStore() decodes quickly and still exposes exact r.services / r.bands on demand
    const t0 = performance.now();
    initStore(rawData, "bench-v4.8");
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 150, `Expected fast lazy initStore() (<150ms), took ${elapsed.toFixed(1)}ms`);
    const r43x = store.ROUTES.find((r) => r.route === "43X" && r.bound === "O" && r.serviceType === 1);
    assert.ok(r43x && Array.isArray(r43x.services) && r43x.services.length > 0, "Lazy r.services getter must decode seamlessly");
    assert.ok(Array.isArray(r43x.bands) && r43x.bands.length > 0, "Lazy r.bands getter must decode seamlessly");
  });

  it("rainAtPoints: checks start/end districts instead of territory-wide HK rain", () => {
    const central = { lat: 22.281, lng: 114.155 }; // 中西區
    const shatin = { lat: 22.382, lng: 114.188 }; // 沙田區
    const mockDryEndpoints = {
      raining: true, // raining heavily in Tuen Mun & Sai Kung, NOT at start/end
      districts: [
        { place: "中西區", rainMm: 0 },
        { place: "沙田", rainMm: 0 },
        { place: "屯門", rainMm: 18 },
        { place: "西貢", rainMm: 12 },
      ],
    };
    const resDry = rainAtPoints([central, shatin], mockDryEndpoints);
    assert.equal(resDry.raining, false, "Must not show rain warning when both start & end have 0 mm");
    assert.deepEqual(resDry.districts, []);

    const mockOriginRain = {
      raining: true,
      districts: [
        { place: "中西區", rainMm: 4 },
        { place: "沙田", rainMm: 0 },
      ],
    };
    const resOrigin = rainAtPoints([central, shatin], mockOriginRain);
    assert.equal(resOrigin.raining, true);
    assert.deepEqual(resOrigin.districts, ["中西區"]);

    const mockBothRain = {
      raining: true,
      districts: [
        { place: "中西區", rainMm: 1 },
        { place: "沙田", rainMm: 5 },
      ],
    };
    const resBoth = rainAtPoints([central, shatin], mockBothRain);
    assert.equal(resBoth.raining, true);
    assert.deepEqual(resBoth.districts, ["中西區", "沙田區"]);

    const resSame = rainAtPoints([shatin, { lat: 22.385, lng: 114.19 }], mockBothRain);
    assert.deepEqual(resSame.districts, ["沙田區"], "Same raining district should be deduplicated");

    const resFallback = rainAtPoints([central, shatin], { raining: true, districts: [] });
    assert.equal(resFallback.raining, true, "Fallback to territory-wide flag only when district array is absent");

    // Extreme heat (>=33°C / WHOT) & extreme cold (<=12°C / WCOLD) awareness for route planner
    const mild = walkWeatherAt([central, shatin], { tempC: 22, raining: true, districts: [{ place: "中西區", rainMm: 0 }, { place: "沙田", rainMm: 0 }, { place: "西貢", rainMm: 10 }] });
    assert.equal(mild.adverseWalk, false, "Mild 22°C with dry start/end must not trigger adverseWalk");

    const veryHot = walkWeatherAt([central, shatin], { tempC: 34, hotWarning: true, districts: [{ place: "中西區", rainMm: 0 }, { place: "沙田", rainMm: 0 }] });
    assert.equal(veryHot.adverseWalk, true);
    assert.equal(veryHot.hot, true);
    assert.equal(veryHot.kind, "hot");
    assert.equal(veryHot.walkTagTc, "酷熱需步行轉乘");
    assert.ok(veryHot.bannerTc.includes("34°C") && veryHot.bannerTc.includes("酷熱天氣警告生效"));
    assert.ok(thermalBannerHtml({ tempC: 34, hotWarning: true }).includes("天氣酷熱"));

    const veryCold = walkWeatherAt([central, shatin], { tempC: 11, coldWarning: true, districts: [{ place: "中西區", rainMm: 0 }, { place: "沙田", rainMm: 0 }] });
    assert.equal(veryCold.adverseWalk, true);
    assert.equal(veryCold.cold, true);
    assert.equal(veryCold.kind, "cold");
    assert.equal(veryCold.walkTagTc, "寒冷需步行轉乘");
    assert.ok(veryCold.bannerTc.includes("11°C") && veryCold.bannerTc.includes("寒冷天氣警告生效"));
    assert.ok(thermalBannerHtml({ tempC: 11, coldWarning: true }).includes("天氣寒冷"));

    const coldRain = walkWeatherAt([central, shatin], { tempC: 10, coldWarning: true, thunderstormWarning: true, districts: [{ place: "中西區", rainMm: 5 }, { place: "沙田", rainMm: 0 }] });
    assert.equal(coldRain.adverseWalk, true);
    assert.equal(coldRain.raining, true);
    assert.equal(coldRain.cold, true);
    assert.ok(coldRain.bannerTc.includes("中西區") && coldRain.bannerTc.includes("雷暴警告") && coldRain.bannerTc.includes("寒冷"));
  });

  it("Photo 2.1: sign ROI detector isolates KMB circular head, recovers 287D/274 OCR variants, and matches nearby stops", () => {
    // 1. Route OCR recovery preserves suffix letters & rejects 2-char noise / license plates
    const ev1 = extractPhotoEvidence("Z74 2B7D");
    assert.ok(ev1.routes.includes("274"), "Z74 must recover 274");
    assert.ok(ev1.routes.includes("287D"), "2B7D must recover 287D without corrupting trailing D");
    const ev2 = extractPhotoEvidence("2870");
    assert.ok(ev2.routes.includes("287D"), "4-digit condensed OCR 2870 must recover 287D");
    const evNoise = extractPhotoEvidence("UG 2389 1O I0 SLOW");
    assert.equal(evNoise.routes.length, 0, "License plate UG 2389 and 2-char noise 1O/I0 must not invent routes");

    // 2. Nearby single-route match (e.g. 恆泰路 274/287D at 10m) is no longer dropped by score < 30
    const hangTai = store.GROUPS.find((g) => g.nameTc.includes("恆泰路") && store.groupRouteNos[g.idx].has("287D"));
    assert.ok(hangTai, "Expected 恆泰路 group serving 287D in data.json");
    const singleHit = rankPhotoCandidates("287D", { lat: hangTai.lat, lng: hangTai.lng, accuracy: 15 });
    assert.ok(singleHit.candidates.length > 0 && singleHit.candidates[0].g.idx === hangTai.idx, "Single nearby route must match 恆泰路");
    assert.equal(singleHit.candidates[0].strong, true, "Clean nearby route hit within 80m should be strong");
    const bothHit = rankPhotoCandidates("274 287D", { lat: hangTai.lat, lng: hangTai.lng, accuracy: 15 });
    assert.equal(bothHit.candidates[0].g.idx, hangTai.idx);
    assert.equal(bothHit.candidates[0].strong, true);

    // 3. Synthetic street scene (grey sky + KMB crimson sign with white panel & black text + red timetable + yellow bus)
    const W = 160, H = 213;
    const rgba = new Uint8ClampedArray(W * H * 4);
    const fillRect = (x0, y0, x1, y1, r, g, b) => {
      for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) {
        for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
          const i = (y * W + x) * 4;
          rgba[i] = r; rgba[i + 1] = g; rgba[i + 2] = b; rgba[i + 3] = 255;
        }
      }
    };
    fillRect(0, 0, W, H, 185, 190, 195); // overcast sky
    fillRect(0, 110, W, H, 70, 72, 74); // road
    // Yellow school bus (middle-left)
    fillRect(24, 92, 82, 152, 200, 170, 40);
    fillRect(30, 102, 76, 120, 40, 40, 45);
    // Tall red timetable frame below sign
    fillRect(74, 88, 92, 175, 125, 38, 38);
    fillRect(78, 94, 88, 168, 175, 155, 115);
    // KMB circular sign head at top-center (x: 68..96, y: 24..64)
    fillRect(68, 24, 96, 64, 125, 35, 38); // crimson red head
    fillRect(71, 34, 93, 52, 225, 225, 225); // white route panel
    fillRect(74, 38, 80, 48, 25, 25, 25); // black digits "274"
    fillRect(83, 38, 91, 48, 25, 25, 25); // black digits "287D"

    const rois = findSignRegionsFromRgba(rgba, W, H);
    assert.ok(rois.length >= 1, "Must detect KMB sign head ROI");
    assert.equal(rois[0].kind, "red", "Top ROI must be the red KMB sign head (not yellow bus)");
    const cx = rois[0].x + rois[0].w / 2;
    const cy = rois[0].y + rois[0].h / 2;
    assert.ok(cx > 0.42 && cx < 0.62 && cy > 0.12 && cy < 0.32, `Top ROI center (${cx.toFixed(2)}, ${cy.toFixed(2)}) must target the KMB circular sign head`);

    // 4. Night-time KMB sign under warm streetlight (dark sky + maroon red head + dim warm-beige route panel)
    const nightRgba = new Uint8ClampedArray(W * H * 4);
    const fillNight = (x0, y0, x1, y1, r, g, b) => {
      for (let y = Math.max(0, y0); y < Math.min(H, y1); y++) {
        for (let x = Math.max(0, x0); x < Math.min(W, x1); x++) {
          const i = (y * W + x) * 4;
          nightRgba[i] = r; nightRgba[i + 1] = g; nightRgba[i + 2] = b; nightRgba[i + 3] = 255;
        }
      }
    };
    fillNight(0, 0, W, H, 28, 26, 24); // dark night sky & buildings
    fillNight(54, 48, 108, 92, 92, 36, 32); // night-lit maroon KMB circular sign head
    fillNight(60, 58, 102, 78, 128, 118, 96); // dim warm-beige route panel under streetlamp
    fillNight(64, 62, 74, 72, 32, 30, 28); // dark route text blocks
    fillNight(80, 62, 96, 72, 32, 30, 28);
    const nightRois = findSignRegionsFromRgba(nightRgba, W, H);
    assert.ok(nightRois.length >= 1 && nightRois[0].kind === "red", "Must detect night-lit maroon KMB sign head");
    const ncx = nightRois[0].x + nightRois[0].w / 2;
    const ncy = nightRois[0].y + nightRois[0].h / 2;
    assert.ok(ncx > 0.40 && ncx < 0.62 && ncy > 0.22 && ncy < 0.44, `Night ROI center (${ncx.toFixed(2)}, ${ncy.toFixed(2)}) must target the KMB sign head`);

    // 5. Pole-code extraction, jsQR SRI integrity, GPS-scoped fuzzy route + partial English name matching, and poleCode QR/OCR match
    assert.equal(extractPoleCode("德信中學 (MA133)", ""), "MA133");
    assert.equal(extractPoleCode("德信中學（ST204）", ""), "ST204");
    assert.equal(JSQR_SRI, "sha384-b5Ya4Bq3qCyz39m2ISh+4DxjAIljdeFwK/BsXLuj9gugaNwAcj/ia15fxNZL9Nlx");
    assert.equal(isOcrConfusableRoute("43K", "43X"), true);
    assert.equal(isOcrConfusableRoute("2860", "286D"), true);
    assert.equal(isOcrConfusableRoute("999", "43X"), false);

    const takSun = store.GROUPS.find((g) => g.nameTc === "德信中學");
    assert.ok(takSun, "Expected 德信中學 stop group");
    // Even with blurred route tokens ("43K" -> 43X, "2860" -> 286D) + partial English ("TAK SUN"), GPS-scoped match nails 德信中學
    const fuzzyHit = rankPhotoCandidates("43K 2860 TAK SUN", { lat: takSun.lat, lng: takSun.lng, accuracy: 20 });
    assert.ok(fuzzyHit.candidates.length > 0 && fuzzyHit.candidates[0].g.idx === takSun.idx, "GPS-scoped fuzzy match must identify 德信中學");
    assert.equal(fuzzyHit.candidates[0].strong, true);

    // Pole code exact match (OCR + QR) when poleCode is populated on a stop
    const firstKmbMember = store.STOPS[takSun.members[0]];
    const origPole = firstKmbMember.poleCode;
    firstKmbMember.poleCode = "MA133";
    try {
      const poleOcr = rankPhotoCandidates("MA133", null);
      assert.equal(poleOcr.candidates[0]?.g.idx, takSun.idx);
      assert.equal(poleOcr.candidates[0]?.codeMatch, true);
      const poleQr = matchQrStopCandidates(["https://app.kmb.hk/?bsi=MA133"]);
      assert.equal(poleQr.length, 1);
      assert.equal(poleQr[0].g.idx, takSun.idx);
    } finally {
      firstKmbMember.poleCode = origPole;
    }
  });

  it("Photo AI (BYOK OpenRouter): parses fenced/prose JSON cleanly, manages localStorage key, and feeds rankPhotoCandidates", () => {
    // 1. Clean + fenced + prose-wrapped JSON parsing
    const p1 = parseAiSignResponse('```json\n{"isBusStopSign":true,"operator":"KMB","stopNameTc":"恆泰路","stopNameEn":"HANG TAI ROAD","poleCode":"","routes":["274","287d","274"]}\n```');
    assert.ok(p1 && p1.isBusStopSign);
    assert.equal(p1.operator, "KMB");
    assert.equal(p1.stopNameTc, "恆泰路");
    assert.deepEqual(p1.routes, ["274", "287D"]);

    const p2 = parseAiSignResponse('Here is the result: {"isBusStopSign":true,"operator":"KMB","stopNameTc":"德信中學","stopNameEn":"TAK SUN SECONDARY SCHOOL","poleCode":"MA 133","routes":["43X","81C","289K","681P"]} done.');
    assert.ok(p2 && p2.poleCode === "MA133");
    assert.equal(parseAiSignResponse("not json at all"), null);

    // 2. AI extracted evidence matches real stops deterministically via rankPhotoCandidates()
    const hangTai = store.GROUPS.find((g) => g.nameTc.includes("恆泰路") && store.groupRouteNos[g.idx].has("287D"));
    const aiRanked1 = rankPhotoCandidates(aiEvidenceToText(p1), { lat: hangTai.lat, lng: hangTai.lng, accuracy: 20 });
    assert.equal(aiRanked1.candidates[0]?.g.idx, hangTai.idx);
    assert.equal(aiRanked1.candidates[0]?.strong, true);

    const takSun = store.GROUPS.find((g) => g.nameTc === "德信中學");
    const aiRanked2 = rankPhotoCandidates(aiEvidenceToText(p2), { lat: takSun.lat, lng: takSun.lng, accuracy: 20 });
    assert.equal(aiRanked2.candidates[0]?.g.idx, takSun.idx);
    assert.equal(aiRanked2.candidates[0]?.strong, true);

    // 3. Key storage round-trip in localStorage (uses mock/node localStorage if available)
    const prevLs = globalThis.localStorage;
    const mem = new Map();
    globalThis.localStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
    };
    try {
      assert.equal(hasAiApiKey(), false);
      saveAiApiKey("  sk-or-v1-testkey123456  ");
      assert.equal(getAiApiKey(), "sk-or-v1-testkey123456");
      assert.equal(hasAiApiKey(), true);
      clearAiApiKey();
      assert.equal(hasAiApiKey(), false);
    } finally {
      globalThis.localStorage = prevLs;
    }
  });
});
