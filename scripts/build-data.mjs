#!/usr/bin/env node
// hk-bus data builder (v4.0) — runs in GitHub Actions, never in a browser.
//
// Imports the shared official-feed merger from ../src/data-builder.js (same
// logic as the browser fallback updater, zero duplication), refreshes KMB /
// LWB / NLB / CTB routes (including newly added Citybus routes) and sequences
// over data.json, validates integrity, and writes the updated data.json.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rebuildDataFromOfficial } from "../src/data-builder.js";
import { validDataShape } from "../src/utils.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA_JSON = join(ROOT, "data.json");

if (!existsSync(DATA_JSON)) {
  throw new Error("data.json not found in repo root");
}
const base = JSON.parse(readFileSync(DATA_JSON, "utf8"));
if (!validDataShape(base)) {
  throw new Error("existing data.json failed shape validation");
}

console.log(`base: data.json builtAt=${base.builtAt} routes=${base.routes.length} stops=${base.stops.length}`);

const result = await rebuildDataFromOfficial(base, (t) => console.log(t), {
  headers: {
    "user-agent": "hk-bus-data-builder/4.3 (GitHub Actions; official open data)",
    accept: "application/json",
  },
  enrichTdXml: true,
  refreshExistingFares: true,
  enrichTdGtfs: true,
  enrichMtrBus: true,
  enrichTram: true,
});

writeFileSync(DATA_JSON, JSON.stringify(result.data));
console.log(
  `data.json written: builtAt=${result.data.builtAt} routes=${result.routeCount} stops=${result.stopCount}`
  + ` updatedSeqs=${result.updatedSeqs} addedRoutes=${result.addedRoutes}`
  + ` kmbSeq=${result.kmbSeqUpdated} nlb=${result.nlbUpdated} ctb=${result.ctbUpdated} mtrb=${result.mtrbUpdated} tram=${result.tramUpdated}`
  + ` tdFares=${result.tdEnrichedFares}(+${result.tdUpdatedFares}upd) tdTimes=${result.tdEnrichedTimes}`
  + ` gtfsFares=${result.gtfsFaresUpdated} gtfsStages=${result.gtfsStagesUpdated} gtfsSched=${result.gtfsSchedulesUpdated}`
  + (result.partialNote ? ` partial: ${result.partialNote}` : " full update"),
);
