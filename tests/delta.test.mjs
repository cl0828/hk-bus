import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { APP_VERSION } from "../src/constants.js";
import { rebuildDataFromOfficial } from "../src/data-builder.js";
import { indexNoticesByRoute, matchNoticesForRoute, parseBusNotice } from "../src/notices-parser.js";
import { generateCandidates, resolveExactEndpoint } from "../src/planner.js";
import { searchGroups, searchRoutes } from "../src/search.js";
import { initStore, store } from "../src/store.js";
import { shouldAdoptServerData } from "../src/updater.js";
import { cleanName, fold, parseHktDateTimeLocal, validDataShape } from "../src/utils.js";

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
});
