#!/usr/bin/env node
// hk-bus TD Traffic Notices pre-fetcher (v4.0) — runs in GitHub Actions.
//
// Scrapes and parses official Transport Department (td.gov.hk) traffic notices
// server-side using the shared parser in ../src/notices-parser.js and writes a
// compact notices.json beside index.html. Phones then make 1 tiny same-origin
// request instead of 100+ HTML requests to td.gov.hk on every open.

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadBusNoticesFromTd } from "../src/notices-parser.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOTICES_JSON = join(ROOT, "notices.json");

const notices = await loadBusNoticesFromTd({
  "user-agent": "hk-bus-notices-builder/4.0 (GitHub Actions; official open data)",
});

const payload = {
  fetchedAt: new Date().toISOString(),
  notices,
};

writeFileSync(NOTICES_JSON, JSON.stringify(payload));
console.log(`notices.json written: fetchedAt=${payload.fetchedAt} notices=${notices.length}`);
