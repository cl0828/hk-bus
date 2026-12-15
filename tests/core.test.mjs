import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { computeBusMarks } from "../src/eta.js";
import { boardingFare, convertFare, legFare, setFareType, twoDollarExcluded } from "../src/fares.js";
import { indexNoticesByRoute, matchNoticesForRoute, noticeStatusAt, parseBusNotice, parseNoticePeriod, parseNoticeRoutes, suspendedSeqs } from "../src/notices-parser.js";
import { extractPhotoEvidence, matchQrStopCandidates, rankPhotoCandidates } from "../src/photo.js";
import { generateCandidates, legRideMin, nextDepartureFromBands, planCompareRisks, rankPlanOptions, resolveExactEndpoint, transferBuffers } from "../src/planner.js";
import { findPlaces, searchGroups, searchRoutes } from "../src/search.js";
import { annotateFirstLast, isPeakAt, normalizeServices, peakInputLabel, serviceHoursSummary } from "../src/services.js";
import { displayStopIdxs, findReverseRoute, groupRoutesText, initStore, nearestGroups, store } from "../src/store.js";
import { clockOf, createLruMap, flat, fold, haversineM, hktMidnight, hktParts, parseHktDateTimeLocal, validDataShape } from "../src/utils.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let rawData;

before(() => {
  rawData = JSON.parse(readFileSync(join(ROOT, "data.json"), "utf8"));
  initStore(rawData, "test");
});

describe("Data integrity & store indexing", () => {
  it("validates data.json shape and decodes quickly (O(N) boot)", () => {
    assert.equal(validDataShape(rawData), true);
    const t0 = performance.now();
    initStore(rawData, "bench");
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 1000, `initStore took ${elapsed.toFixed(1)} ms (expected < 1000 ms)`);
    assert.ok(store.ROUTES.length >= 2000);
    assert.ok(store.STOPS.length >= 9000);
    assert.ok(store.GROUPS.length >= 3000);
  });

  it("finds reverse routes in O(1) and fixes circular-mislabelled 720", () => {
    const r1a = store.ROUTES.find((r) => r.src === "kmb" && r.route === "1A" && r.bound === "O" && r.serviceType === 1);
    assert.ok(r1a);
    const rev = findReverseRoute(r1a);
    assert.ok(rev);
    assert.equal(rev.route, "1A");
    assert.equal(rev.bound, "I");

    const r720 = store.ROUTES.find((r) => r.src === "ctb" && r.route === "720" && r.bound === "O");
    if (r720) {
      assert.equal(r720.circular, false);
    }
  });

  it("normalises 恒 -> 恆 across stops and routes", () => {
    assert.equal(fold("恒安邨"), "恆安邨");
    assert.equal(store.STR.some((s) => typeof s === "string" && s.includes("恒")), false);
  });

  it("memoizes groupRoutesText and displayStopIdxs", () => {
    const g = store.GROUPS[0];
    const t1 = groupRoutesText(g);
    const t2 = groupRoutesText(g);
    assert.equal(t1, t2);
    const r = store.ROUTES[0];
    assert.strictEqual(displayStopIdxs(r), displayStopIdxs(r));
  });
});

describe("HKT time & timezone utilities", () => {
  it("fast UTC+8 hktParts & clockOf match Intl Asia/Hong_Kong exactly", () => {
    const intlClock = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Hong_Kong",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const samples = [
      "2026-01-01T00:00:00Z", // 08:00 HKT, public holiday
      "2026-06-15T16:30:00Z", // 00:30 next day HKT
      "2026-12-14T11:45:00Z", // 19:45 HKT
      "2026-12-25T23:59:00Z", // 07:59 next day HKT
    ];
    for (const iso of samples) {
      assert.equal(clockOf(iso), intlClock.format(new Date(iso)));
    }
    const holiday = hktParts(Date.parse("2026-01-01T01:00:00Z"));
    assert.equal(holiday.ymd, "2026-01-01");
    assert.equal(holiday.serviceDay, 6); // holiday uses Sunday pattern
  });

  it("parseHktDateTimeLocal always interprets input in +08:00 regardless of host timezone", () => {
    const d = parseHktDateTimeLocal("2026-12-14T08:30");
    assert.equal(d.toISOString(), "2026-12-14T00:30:00.000Z");
    assert.equal(clockOf(d), "08:30");
  });

  it("detects peak hours correctly and excludes HK public holidays", () => {
    assert.equal(isPeakAt(parseHktDateTimeLocal("2026-12-14T08:00")), true); // Monday 08:00
    assert.equal(isPeakAt(parseHktDateTimeLocal("2026-12-14T12:00")), false); // Monday 12:00
    assert.equal(isPeakAt(parseHktDateTimeLocal("2026-12-25T08:00")), false); // Christmas Day holiday
    assert.equal(peakInputLabel("2026-12-14T18:00"), "星期一 18:00");
    assert.equal(peakInputLabel("2026-12-25T18:00"), null);
  });

  it("createLruMap evicts oldest entry beyond maxSize", () => {
    const cache = createLruMap(2);
    cache.set("a", 1).set("b", 2);
    assert.equal(cache.get("a"), 1);
    cache.set("c", 3); // evicts oldest ("a")
    assert.equal(cache.has("a"), false);
    assert.equal(cache.get("b"), 2);
    assert.equal(cache.get("c"), 3);
  });
});

describe("Fares & schedules", () => {
  it("converts adult, child, and elderly ($2 / 20% / excluded) fares accurately", () => {
    assert.equal(convertFare(8.5, "1A", "KMB", "adult"), 8.5);
    assert.equal(convertFare(8.5, "1A", "KMB", "child"), 4.3);
    assert.equal(convertFare(8.5, "1A", "KMB", "elderly"), 2);
    assert.equal(convertFare(15.0, "43X", "KMB", "elderly"), 3.0);
    assert.equal(convertFare(1.5, "1A", "KMB", "elderly"), 1.5);
    assert.equal(twoDollarExcluded("A21", "CTB"), true);
    assert.equal(convertFare(34.6, "A21", "CTB", "elderly"), 17.3);
    assert.equal(convertFare(14.6, "331", "KMB", "child"), 14.6); // resident route
    setFareType("adult");
  });

  it("computes sectional fares and normalises midnight-wrap services", () => {
    const r = store.ROUTES.find((x) => x.fareStages && x.stopIdxs.length > 5);
    assert.ok(r);
    const f = legFare(r, 1, r.stopIdxs.length);
    assert.ok(f && f.fare > 0);
    assert.ok(boardingFare(r, 1) > 0);

    const norm = normalizeServices(
      [{ days: "1111111", first: 15, last: 1440 }],
      [
        { days: "1111111", start: 15, end: 65, headwayMin: 15 },
        { days: "1111111", start: 330, end: 1440, headwayMin: 10 },
      ],
    );
    assert.equal(norm.length, 1);
    assert.equal(norm[0].first, 330);
    assert.equal(norm[0].specialLast, 1505);
    assert.ok(serviceHoursSummary(norm).includes("特別班次至 01:05"));
  });

  it("annotates at most one first and one last bus per ETA list", () => {
    const r = store.ROUTES.find((x) => x.services.length > 0);
    const flags = annotateFirstLast(r, 1, [
      { eta: "2026-12-14T15:58:00+08:00", rmk: "" },
      { eta: "2026-12-14T16:10:00+08:00", rmk: "最後班次" },
    ]);
    assert.equal(flags[0].isLast, false);
    assert.equal(flags[1].isLast, true);
  });

  it("infers bus marks without double-counting adjacent arriving stops", () => {
    const nowMs = Date.parse("2026-12-14T10:00:00+08:00");
    const bySeq = new Map([
      [1, { etas: [{ eta: "2026-12-14T10:00:30+08:00" }] }],
      [2, { etas: [{ eta: "2026-12-14T10:01:20+08:00" }] }],
      [5, { etas: [{ eta: "2026-12-14T10:08:00+08:00" }] }],
      [6, { etas: [{ eta: "2026-12-14T10:03:00+08:00" }] }],
    ]);
    const marks = computeBusMarks(bySeq, 6, nowMs);
    assert.equal(marks.has(1), true);
    assert.equal(marks.has(2), false); // same bus as stop 1
    assert.equal(marks.has(6), true); // inferred second bus (ETA drops by 5 min)
  });
});

describe("Search & photo stop recognition", () => {
  it("finds routes, places, and stops with token-boundary protection for route-like queries", () => {
    const rHits = searchRoutes("43X");
    assert.ok(rHits.some((r) => r.route === "43X"));

    const p = findPlaces("時代廣場");
    assert.ok(p.place);

    const gHits = searchGroups("尖沙咀");
    assert.ok(gHits.groups.length > 0);

    // Route-like query "1A" should not match "TERMINAL 1 (ALIGHTING STOP)" across boundary
    const g1a = searchGroups("1A");
    assert.equal(g1a.groups.some((g) => g.nameEn.includes("TERMINAL 1 (ALIGHTING")), false);
  });

  it("identifies stops from OCR route intersections and filters distant weak matches", () => {
    const ev = extractPhotoEvidence("KMB 289K 681P 981P MA341");
    assert.ok(ev.routes.includes("289K"));
    assert.ok(ev.routes.includes("681P"));
    assert.ok(ev.routes.includes("981P"));
    assert.ok(ev.poleCodes.includes("MA341"));

    const ranked = rankPhotoCandidates("289K 681P 981P", { lat: 22.408, lng: 114.222, accuracy: 30 });
    assert.ok(ranked.candidates.length > 0);
    assert.ok(ranked.candidates[0].matchedRoutes.length >= 2);

    // Stray single digit must not match NLB stop id "1"
    const noisy = rankPhotoCandidates("1 2 6", { lat: 22.408, lng: 114.222, accuracy: 30 });
    assert.equal(noisy.candidates.length, 0);

    // QR Code Stage 0 fast matching (KMB 16-hex stop ID & CTB 6-digit stop ID)
    const sampleKmbStop = store.STOPS.find((s) => s.co === "KMB" && /^[0-9A-F]{16}$/i.test(s.stopId));
    const sampleCtbStop = store.STOPS.find((s) => s.co === "CTB" && /^\d{6}$/.test(s.stopId));
    assert.ok(sampleKmbStop && sampleCtbStop);
    const qrKmb = matchQrStopCandidates([`https://app.kmb.hk/?stop=${sampleKmbStop.stopId}`]);
    assert.equal(qrKmb.length, 1);
    assert.equal(qrKmb[0].strong, true);
    const qrCtb = matchQrStopCandidates([sampleCtbStop.stopId]);
    assert.equal(qrCtb.length, 1);
    assert.equal(qrCtb[0].codeMatch, true);
  });
});

describe("TD Traffic Notices parser & route index", () => {
  it("parses routes, period, and matches affected stops via route index", () => {
    const routes = parseNoticeRoutes("九巴第92、96R號線（往西貢方向）及城巴第792M號線");
    assert.equal(routes.length, 3);
    assert.equal(routes[0].directionTc, "西貢");
    assert.equal(routes[2].co, "CTB");

    const period = parseNoticePeriod("由2026年12月10日至2026年12月20日，每日上午10時至下午4時", "2026-12-08");
    assert.ok(period);
    assert.equal(noticeStatusAt(period, parseHktDateTimeLocal("2026-12-14T11:00").getTime()), "active");
    assert.equal(noticeStatusAt(period, parseHktDateTimeLocal("2026-12-14T20:00").getTime()), "scheduled");
    assert.equal(noticeStatusAt(period, parseHktDateTimeLocal("2026-12-25T11:00").getTime()), "expired");

    const html = `<html><body><h1>運輸署交通通告</h1>
      <p>公眾人士請注意，由2026年12月10日至2026年12月31日，位於彌敦道近旺角奶路臣街的巴士站將暫停使用，受影響路線包括九巴第1A號線（往尖沙咀碼頭方向）。</p>
    </body></html>`;
    const parsed = parseBusNotice("99999", "臨時巴士站安排", "2026-12-09", html);
    assert.ok(parsed);
    const idx = indexNoticesByRoute([parsed]);
    const matched = matchNoticesForRoute(
      idx,
      { co: "KMB", route: "1A", origTc: "中秀茂坪", destTc: "尖沙咀碼頭" },
      [
        { seq: 1, nameTc: "中秀茂坪總站" },
        { seq: 18, nameTc: "旺角奶路臣街" },
        { seq: 25, nameTc: "尖沙咀碼頭" },
      ],
      parseHktDateTimeLocal("2026-12-14T12:00").getTime(),
    );
    assert.equal(matched.length, 1);
    assert.equal(matched[0].kind, "suspended");
    assert.equal(suspendedSeqs(matched).has(18), true);
  });
});

describe("Journey planner core", () => {
  it("generates direct and transfer candidates between major HK stops", () => {
    const from = resolveExactEndpoint("沙田市中心");
    const to = resolveExactEndpoint("旺角站");
    assert.ok(from && !from.ambiguous);
    assert.ok(to && !to.ambiguous);
    const cands = generateCandidates(from, to);
    assert.ok(cands.length > 0, "expected candidates between 沙田市中心 and 旺角站");
    const direct = cands.filter((c) => c.legs.length === 1);
    assert.ok(direct.length > 0, "expected at least one direct candidate");
  });

  it("computes legRideMin, nextDepartureFromBands, transferBuffers, and compare risks", () => {
    const r = store.ROUTES.find((x) => x.bands.length > 0 && x.stopIdxs.length > 5);
    assert.ok(r);
    const ride = legRideMin(r, 1, r.stopIdxs.length);
    assert.ok(ride >= 2);
    const dep = nextDepartureFromBands(r, parseHktDateTimeLocal("2026-12-14T09:00"));
    assert.ok(dep === null || dep.dep instanceof Date);

    const opt = {
      legs: [
        { kind: "bus", r, dep: new Date("2026-12-14T01:00:00Z"), arr: new Date("2026-12-14T01:20:00Z"), isLast: false, fareKind: "sectional" },
        { kind: "bus", r, dep: new Date("2026-12-14T01:22:00Z"), arr: new Date("2026-12-14T01:40:00Z"), isLast: true, fareKind: "sectional" },
      ],
      transfers: 1,
      walkOnly: false,
      rainWalk: false,
      noticeWarnings: [],
      trafficAlerts: [],
      late: false,
      basis: "live",
      depart: new Date("2026-12-14T01:00:00Z"),
      arrive: new Date("2026-12-14T01:40:00Z"),
      totalMin: 40,
      totalFare: 12,
    };
    assert.deepEqual(transferBuffers(opt), [2]);
    const risks = planCompareRisks(opt, "方案 1", 12);
    assert.ok(risks.some((x) => x.includes("尾班車")));
    assert.ok(risks.some((x) => x.includes("時間緊迫")));
    assert.equal(rankPlanOptions([opt], "fastest", false).length, 1);
  });
});

describe("PWA & Service Worker shell consistency", () => {
  it("every file listed in sw.js SHELL_ASSETS exists on disk", () => {
    const sw = readFileSync(join(ROOT, "sw.js"), "utf8");
    const m = sw.match(/const SHELL_ASSETS = \[([\s\S]*?)\];/);
    assert.ok(m, "SHELL_ASSETS not found in sw.js");
    const assets = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    assert.ok(assets.length >= 20);
    for (const rel of assets) {
      if (rel === "./") continue;
      const full = join(ROOT, rel.replace(/^\.\//, ""));
      assert.ok(existsSync(full), `Missing SW shell asset: ${rel}`);
    }
  });

  it("spatial grid nearestGroups finds stops near Tsim Sha Tsui", () => {
    const near = nearestGroups(22.297, 114.172, 500, 10);
    assert.ok(near.length > 0);
    assert.ok(haversineM(22.297, 114.172, near[0].g.lat, near[0].g.lng) <= 550);
    assert.equal(flat("尖 沙 咀"), "尖沙咀");
  });
});
